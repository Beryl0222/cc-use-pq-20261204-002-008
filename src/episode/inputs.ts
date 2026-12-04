import { createHash } from 'node:crypto';

export type Fields = Record<string, unknown>;

export class DeskError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function fields(value: unknown, path: string): Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DeskError('invalid_input', path + ' 须为对象');
  }
  return value as Fields;
}

export function exactKeys(value: Fields, keys: readonly string[], path: string): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw new DeskError('unknown_field', path + ' 含未知字段 ' + key);
    }
  }
}

export function list(value: unknown, path: string, maximum: number, minimum = 0): unknown[] {
  if (!Array.isArray(value) || value.length > maximum || value.length < minimum) {
    throw new DeskError('invalid_length', path + ' 的条目数须在 ' + minimum + ' 至 ' + maximum + ' 之间');
  }
  return value;
}

export function text(value: unknown, path: string, maximum = 500, multiline = false): string {
  if (typeof value !== 'string' || value.length > maximum || !value.trim() || !value.isWellFormed()) {
    throw new DeskError('invalid_text', path + ' 须为非空、长度合规的文本');
  }
  const flat = multiline ? value.replaceAll('\n', '') : value;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(flat)) {
    throw new DeskError('invalid_text', path + ' 含控制字符');
  }
  return value.normalize('NFC');
}

export function identifier(value: unknown, path: string): string {
  const id = text(value, path, 64);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(id)) {
    throw new DeskError('invalid_id', path + ' 须由 ASCII 字母、数字、横线或下划线组成');
  }
  return id;
}

export function language(value: unknown, path: string): string {
  const raw = text(value, path, 40);
  try {
    return new Intl.Locale(raw).baseName;
  } catch {
    throw new DeskError('invalid_locale', path + ' 不是有效的语言标记');
  }
}

export function integer(value: unknown, minimum: number, maximum: number, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new DeskError('invalid_integer', path + ' 须为 ' + minimum + ' 至 ' + maximum + ' 的整数');
  }
  return value;
}

export function choice<T extends string>(value: unknown, values: readonly T[], path: string): T {
  if (!values.includes(value as T)) {
    throw new DeskError('invalid_choice', path + ' 须为 ' + values.join('、') + ' 中的一项');
  }
  return value as T;
}

export function unique<T>(values: readonly T[], keyOf: (value: T) => string, path: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    const key = keyOf(value);
    if (seen.has(key)) {
      throw new DeskError('duplicate_id', path + ' 含重复标识 ' + key);
    }
    seen.add(key);
  }
}

export function ordered<T extends { start: number; end: number; id: string }>(
  values: readonly T[], path: string,
): void {
  let end = 0;
  for (const value of values) {
    if (value.start < end) {
      throw new DeskError('overlap', path + ' 在 ' + value.id + ' 处出现重叠或逆序');
    }
    end = value.end;
  }
}

export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
      throw new TypeError('无法编码非 JSON 值');
    }
    return encoded;
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonical).join(',') + ']';
  }
  const obj = value as Fields;
  return '{' + Object.keys(obj).sort().map(key => JSON.stringify(key) + ':' + canonical(obj[key])).join(',') + '}';
}

export function sha(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function fileSha(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function within(index: number, start: number, end: number): boolean {
  return index >= start && index < end;
}

export function requireRecord<T>(map: ReadonlyMap<string, T>, id: string, label: string): T {
  const entry = map.get(id);
  if (entry === undefined) {
    throw new DeskError('unknown_id', label + '不存在 ' + id);
  }
  return entry;
}
