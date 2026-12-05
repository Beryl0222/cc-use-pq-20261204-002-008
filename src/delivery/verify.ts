import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical, DeskError, exactKeys, fields, fileSha, identifier, integer, language, list, sha } from '../episode/inputs.js';
import { parseSrt } from '../episode/track.js';
import type { Manifest } from './bundle.js';

const MAX_FILE_BYTES = 16 * 1024 * 1024;

function checkedRead(path: string, size?: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_FILE_BYTES || (size !== undefined && size !== info.size)) {
      throw new DeskError('release_size', '交付文件长度不符');
    }
    const encoded = readFileSync(fd);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(encoded);
    if (Buffer.byteLength(text) !== encoded.length) {
      throw new DeskError('release_encoding', '交付文件必须使用无 BOM 的 UTF-8');
    }
    return text;
  } finally {
    closeSync(fd);
  }
}

function hash(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new DeskError('release_hash', name + ' 缺少有效 SHA-256');
  }
  return value;
}

function parseJson(content: string, label: string): unknown {
  try {
    return JSON.parse(content) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DeskError('release_json', label + ' 不是合法 JSON');
    }
    throw error;
  }
}

function readManifest(content: string): Manifest {
  const root = fields(parseJson(content, '发行清单'), '发行清单');
  exactKeys(root, ['schema', 'episode', 'locale', 'revision', 'delivery', 'files'], '发行清单');
  if (root.schema !== 1) {
    throw new DeskError('release_schema', '不支持此发行清单版本');
  }
  const data = fields(root.files, '发行文件');
  const names = Object.keys(data);
  if (names.length !== 2 || !names.includes('inspection.json')
      || !names.some(name => name === 'subtitles.vtt' || name === 'subtitles.srt')) {
    throw new DeskError('release_files', '发行清单须包含一份字幕和对应的审核报告');
  }
  const files: Manifest['files'] = {};
  for (const [name, value] of Object.entries(data)) {
    const meta = fields(value, name);
    exactKeys(meta, ['hash', 'bytes'], name);
    files[name] = {
      hash: hash(meta.hash, name),
      bytes: integer(meta.bytes, 1, MAX_FILE_BYTES, name),
    };
  }
  const manifest = {
    schema: 1 as const,
    episode: identifier(root.episode, '发行集号'),
    locale: language(root.locale, '发行语种'),
    revision: hash(root.revision, '审核版本'),
    delivery: hash(root.delivery, '交付版本'),
    files,
  };
  if (canonical(manifest) + '\n' !== content) {
    throw new DeskError('release_manifest', '发行清单并非交付时的标准编码');
  }
  return manifest;
}

export interface VerifiedBundle {
  manifest: Manifest;
  manifestHash: string;
  cues: number;
  findings: number;
  decisions: number;
}

export function verifyBundle(path: string, expected?: string): VerifiedBundle {
  const root = resolve(path);
  if (!lstatSync(root).isDirectory() || root !== realpathSync(root)) {
    throw new DeskError('release_directory', '交付目录必须是普通目录');
  }
  const original = checkedRead(join(root, 'manifest.json'));
  const manifestHash = fileSha(original);
  if (expected !== undefined && manifestHash !== hash(expected, '发行清单')) {
    throw new DeskError('release_manifest_hash', '交付清单与另外收到的指纹不符');
  }
  const manifest = readManifest(original);
  const expectedNames = ['manifest.json', ...Object.keys(manifest.files)].sort();
  const diskNames = readdirSync(root).sort();
  if (canonical(expectedNames) !== canonical(diskNames)) {
    throw new DeskError('release_contents', '发行目录的实际文件集合与清单不一致');
  }
  const verified = new Map<string, string>();
  for (const [name, metadata] of Object.entries(manifest.files)) {
    const text = checkedRead(join(root, name), metadata.bytes);
    if (fileSha(text) !== metadata.hash) {
      throw new DeskError('release_file_hash', '文件指纹不符 ' + name);
    }
    verified.set(name, text);
  }
  const report = fields(parseJson(verified.get('inspection.json')!, '审核报告'), '审核报告');
  if (report.revision !== manifest.revision) {
    throw new DeskError('release_revision', '报告引用了其他审核版本');
  }
  const format = verified.has('subtitles.vtt') ? 'vtt' : 'srt';
  const subtitles = verified.get('subtitles.' + format)!;
  if (format === 'vtt' && !subtitles.startsWith('WEBVTT\n\n')) {
    throw new DeskError('release_vtt', 'WebVTT 缺少文本头');
  }
  const cues = parseSrt(format === 'vtt' ? subtitles.slice(8) : subtitles, 0);
  const decisions = list(report.decisions, '发行审核决定', 4000);
  const confirmations = list(report.confirmations ?? [], '归属确认', 1200);
  const request = identifier(report.request, '发行请求');
  const derivedId = sha({ revision: manifest.revision, format, decisions, confirmations, request });
  if (derivedId !== manifest.delivery) {
    throw new DeskError('release_identity', '报告与交付标识不符');
  }
  const inspection = report;
  const stats = fields(inspection.stats, '诊断汇总');
  if (cues.length !== stats.cues) {
    throw new DeskError('release_cues', '审核报告的字幕数量与交付文件不符');
  }
  const disputes = Array.isArray(inspection.disputes) ? inspection.disputes : [];
  const openDisputes = disputes.filter((region: { status?: string }) => region.status !== 'resolved').length;
  if (openDisputes) {
    throw new DeskError('release_disputes', '交付材料仍含未解决的对齐分歧');
  }
  return {
    manifest,
    manifestHash,
    cues: cues.length,
    findings: list(inspection.findings, '诊断条目', 200000).length,
    decisions: decisions.length,
  };
}
