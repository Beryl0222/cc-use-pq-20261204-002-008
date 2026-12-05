import { constants, closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical, DeskError, fileSha, sha } from '../episode/inputs.js';
import { renderTrack } from '../episode/track.js';
import { effectiveView } from '../review/inspection.js';
import { activeInspection, type DeskState, type Delivery } from '../review/state.js';

export interface Bundle {
  release: Delivery;
  files: Map<string, string>;
  manifest: Manifest;
}

export interface Manifest {
  schema: 1;
  episode: string;
  locale: string;
  revision: string;
  delivery: string;
  files: Record<string, { hash: string; bytes: number }>;
}

export function bundle(state: DeskState, id: string): Bundle {
  if (!/^[0-9a-f]{64}$/u.test(id)) {
    throw new DeskError('invalid_delivery', '交付标识须为完整的 SHA-256');
  }
  const release = state.deliveries.find(item => item.id === id);
  if (!release) {
    throw new DeskError('delivery_missing', '工作区中没有该交付版本');
  }
  const revision = state.revisions.find(item => item.id === release.revision);
  if (!revision) {
    throw new DeskError('delivery_revision', '交付记录引用的审核版本不可用');
  }
  // Re-derive the review under the confirmations frozen into this delivery so the
  // shipped report reflects the resolved alignment, not the unconstrained base view.
  const inspection = release.confirmations.length
    ? effectiveView(revision.input, release.confirmations)
    : activeInspection(state);
  const files = new Map([
    ['subtitles.' + release.format, renderTrack(revision.input.track.cues, release.format)],
    ['inspection.json', canonical({
      revision: revision.id,
      request: release.request,
      scriptFingerprint: sha(revision.input.script),
      profileFingerprint: sha(revision.input.profile),
      stats: inspection.stats,
      alignment: inspection.alignment,
      findings: inspection.findings,
      support: inspection.support,
      disputes: inspection.disputes,
      options: inspection.options,
      confirmations: release.confirmations,
      decisions: release.decisions,
    }) + '\n'],
  ]);
  const manifest: Manifest = {
    schema: 1,
    episode: state.episode,
    locale: state.locale,
    revision: revision.id,
    delivery: release.id,
    files: Object.fromEntries([...files].map(([filename, content]) => [
      filename,
      { hash: fileSha(content), bytes: Buffer.byteLength(content) },
    ])),
  };
  files.set('manifest.json', canonical(manifest) + '\n');
  return { release, files, manifest };
}

function same(path: string, files: Map<string, string>): boolean {
  try {
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
      return false;
    }
    return [...files].every(([filename, content]) => {
      const file = join(path, filename);
      const info = lstatSync(file);
      return info.isFile() && info.size === Buffer.byteLength(content)
        && fileSha(readFileSync(file)) === fileSha(content);
    });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function syncPath(path: string, directory: boolean): void {
  const fd = openSync(path, constants.O_RDONLY | (directory ? constants.O_DIRECTORY : 0));
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function materialize(output: string, value: Bundle): string {
  const root = resolve(output);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory() || root !== realpathSync(root)) {
    throw new DeskError('delivery_path', '交付路径必须是普通目录');
  }
  const destination = join(root, value.release.id);
  if (same(destination, value.files)) {
    return destination;
  }
  const temp = mkdtempSync(join(root, '.delivery-'));
  const created: string[] = [];
  let published = false;
  try {
    for (const [name, content] of value.files) {
      const path = join(temp, name);
      writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
      created.push(path);
      syncPath(path, false);
    }
    syncPath(temp, true);
    try {
      lstatSync(destination);
      if (same(destination, value.files)) {
        return destination;
      }
      throw new DeskError('delivery_exists', '目标目录已有不同的发行文件');
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
    try {
      renameSync(temp, destination);
      published = true;
      syncPath(root, true);
    } catch (error) {
      if (same(destination, value.files)) {
        return destination;
      }
      throw error;
    }
    return destination;
  } finally {
    if (!published) {
      for (const path of created) {
        unlinkSync(path);
      }
      rmdirSync(temp);
    }
  }
}
