import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical, DeskError, identifier, language, sha } from '../episode/inputs.js';
import type { Revision } from '../review/inspection.js';
import { current, emptyState, transition, type Confirmation, type Decision, type Delivery, type DeskState, type Receipt, type Request, type Transition } from '../review/state.js';

interface JournalRecord {
  parent: string | null;
  receipt: Receipt;
  revision: string;
  decisions: Decision[];
  confirmations: Confirmation[];
  delivery: Delivery | null;
}

function errno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function syncDirectory(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function directory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!errno(error, 'EEXIST')) {
      throw error;
    }
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
    throw new DeskError('directory_path', '工作区路径必须是普通目录');
  }
}

function hex(value: string): string {
  if (!/^[0-9a-f]{64}$/u.test(value)) {
    throw new DeskError('journal_corrupt', '工作区记录含无效指纹');
  }
  return value;
}

function persist(dir: string, filename: string, value: unknown): boolean {
  const path = join(dir, filename);
  const temp = join(dir, '.pending-' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, canonical(value) + '\n', 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, path);
    } catch (error) {
      if (errno(error, 'EEXIST')) {
        return false;
      }
      throw error;
    }
    syncDirectory(dir);
    return true;
  } finally {
    unlinkSync(temp);
  }
}

function read<T>(path: string, maxBytes: number): T | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errno(error, 'ENOENT')) {
      return undefined;
    }
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
      throw new DeskError('journal_corrupt', '工作区记录类型或长度无效');
    }
    return JSON.parse(readFileSync(fd, 'utf8')) as T;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DeskError('journal_corrupt', '工作区记录不可解析');
    }
    throw error;
  } finally {
    closeSync(fd);
  }
}

export class Journal {
  readonly episode: string;
  readonly locale: string;
  private readonly path: string;
  private readonly records: string;
  private readonly revisions: string;

  constructor(root: string, episode: string, locale: string, create = false) {
    this.episode = identifier(episode, '集号');
    this.locale = language(locale, '发行语种');
    const base = resolve(root);
    this.path = join(base, this.episode, this.locale);
    this.records = join(this.path, 'records');
    this.revisions = join(this.path, 'revisions');
    if (create) {
      directory(base);
      const episodePath = join(base, this.episode);
      directory(episodePath);
      directory(this.path);
      directory(this.records);
      directory(this.revisions);
      for (const dir of [this.path, episodePath, base]) {
        syncDirectory(dir);
      }
    } else if (existsSync(this.path)) {
      for (const dir of [base, join(base, this.episode), this.path, this.records, this.revisions]) {
        if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
          throw new DeskError('directory_path', '工作区路径必须是普通目录');
        }
      }
    }
  }

  private version(id: string): Revision {
    const value = read<Revision>(join(this.revisions, hex(id) + '.json'), 20 * 1024 * 1024);
    if (!value || value.id !== id || sha({ prior: value.prior, input: value.input, inspection: value.inspection }) !== id) {
      throw new DeskError('journal_corrupt', '审核版本不可用或内容指纹不符');
    }
    if (value.input.script.episode !== this.episode || value.input.track.locale !== this.locale) {
      throw new DeskError('journal_corrupt', '审核版本不属于当前工作区');
    }
    return value;
  }

  private next(generation: string | null): JournalRecord | undefined {
    const key = generation === null ? 'first' : hex(generation);
    const row = read<{ content: JournalRecord; checksum: string }>(join(this.records, key + '.json'), 8 * 1024 * 1024);
    if (!row) {
      return undefined;
    }
    if (row.checksum !== sha(row.content) || row.content.parent !== generation) {
      throw new DeskError('journal_corrupt', '工作区版本链不连续');
    }
    return row.content;
  }

  load(): DeskState {
    const state = emptyState(this.episode, this.locale);
    const seen = new Set<string>();
    while (true) {
      const row = this.next(state.generation);
      if (!row) {
        return state;
      }
      const { receipt, revision, delivery, decisions, confirmations } = row;
      if (receipt.generation !== sha({ parent: row.parent, digest: receipt.digest })
          || receipt.revision !== revision || seen.has(receipt.request) || seen.size >= 4000) {
        throw new DeskError('journal_corrupt', '工作区版本链含重复请求或无效回执');
      }
      if (revision !== state.revisions.at(-1)?.id) {
        const item = this.version(revision);
        if (item.prior !== (state.revisions.at(-1)?.id ?? null)) {
          throw new DeskError('journal_corrupt', '审核版本前序记录不一致');
        }
        state.revisions.push(item);
      }
      if (delivery) {
        const { id, ...body } = delivery;
        if (receipt.delivery !== id || sha(body) !== id || delivery.revision !== revision) {
          throw new DeskError('journal_corrupt', '交付版本与回执不一致');
        }
        state.deliveries.push(delivery);
      }
      seen.add(receipt.request);
      state.decisions = decisions;
      state.confirmations = confirmations ?? [];
      state.generation = receipt.generation;
      state.receipts.push(receipt);
    }
  }

  commit(request: Request): Transition {
    const before = this.load();
    const result = transition(before, request);
    if (result.replay) {
      return result;
    }
    const version = current(result.state);
    if (before.revisions.at(-1)?.id !== version.id) {
      persist(this.revisions, hex(version.id) + '.json', version);
      this.version(version.id);
    }
    const content: JournalRecord = {
      parent: before.generation,
      receipt: result.receipt,
      revision: version.id,
      decisions: result.state.decisions,
      confirmations: result.state.confirmations,
      delivery: result.state.deliveries.find(item => item.id === result.receipt.delivery) ?? null,
    };
    const key = before.generation ?? 'first';
    if (persist(this.records, key + '.json', { content, checksum: sha(content) })) {
      return result;
    }
    const winner = this.load();
    return transition(winner, request);
  }
}
