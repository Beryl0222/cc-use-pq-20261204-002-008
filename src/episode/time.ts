import { DeskError } from './inputs.js';

export const MAX_TIME = 24 * 60 * 60 * 1000 - 1;

export interface Interval {
  start: number;
  end: number;
}

export function parseTime(value: string, path: string): number {
  const result = /^(\d{2}):([0-5]\d):([0-5]\d)[,.](\d{3})$/u.exec(value);
  if (!result) {
    throw new DeskError('bad_timestamp', path + ' 的时间格式无效');
  }
  const hours = Number(result[1]);
  const minutes = Number(result[2]);
  const seconds = Number(result[3]);
  const millis = Number(result[4]);
  const duration = (((hours * 60) + minutes) * 60 + seconds) * 1000 + millis;
  if (duration > MAX_TIME) {
    throw new DeskError('bad_timestamp', path + ' 的时间超出 24 小时');
  }
  return duration;
}

export function formatTime(value: number, separator: ',' | '.'): string {
  const hours = Math.floor(value / 3600000);
  const minutes = Math.floor(value / 60000) % 60;
  const seconds = Math.floor(value / 1000) % 60;
  const millis = value % 1000;
  const clock = [hours, minutes, seconds].map(part => String(part).padStart(2, '0'));
  return clock.join(':') + separator + String(millis).padStart(3, '0');
}

export function overlapMillis(first: Interval, second: Interval): number {
  return Math.max(0, Math.min(first.end, second.end) - Math.max(first.start, second.start));
}

export function overlapQuality(first: Interval, second: Interval): number {
  const span = Math.max(first.end, second.end) - Math.min(first.start, second.start);
  return Math.round(1000 * overlapMillis(first, second) / span);
}

export function offset(interval: Interval, correction: number): Interval {
  const start = interval.start + correction;
  const end = interval.end + correction;
  if (start < 0 || end > MAX_TIME || end <= start) {
    throw new DeskError('out_of_range', '字幕偏移后超出可播放时间范围');
  }
  return { start, end };
}

export function extent<T extends Interval>(values: readonly T[]): Interval {
  const first = values[0];
  const last = values[values.length - 1];
  if (!first || !last) {
    throw new DeskError('empty_group', '时间组为空');
  }
  return {
    start: first.start,
    end: last.end,
  };
}
