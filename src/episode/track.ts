import {
  choice, DeskError, exactKeys, fields, identifier, integer, language, list, ordered, text, unique,
} from './inputs.js';
import { extent, formatTime, MAX_TIME, offset, parseTime } from './time.js';

export interface Utterance {
  id: string;
  scene: string;
  speaker: string;
  start: number;
  end: number;
  source: string;
}

export interface Script {
  episode: string;
  locale: string;
  utterances: Utterance[];
}

export interface Cue {
  id: string;
  start: number;
  end: number;
  lines: string[];
}

export interface Track {
  locale: string;
  timeOffset: number;
  cues: Cue[];
}

export interface Anchor {
  utterance: string;
  cue: string;
}

export function readScript(value: unknown): Script {
  const data = fields(value, '剧本');
  exactKeys(data, ['episode', 'locale', 'utterances'], '剧本');
  const utterances = list(data.utterances, '台词', 1200, 1).map((value, index): Utterance => {
    const label = '台词 ' + (index + 1);
    const row = fields(value, label);
    exactKeys(row, ['id', 'scene', 'speaker', 'start', 'end', 'source'], label);
    const start = integer(row.start, 0, MAX_TIME - 1, label + ' 起点');
    return {
      id: identifier(row.id, label + ' ID'),
      scene: identifier(row.scene, label + ' 场景'),
      speaker: identifier(row.speaker, label + ' 角色'),
      start,
      end: integer(row.end, start + 1, MAX_TIME, label + ' 终点'),
      source: text(row.source, label + ' 文本', 900),
    };
  });
  unique(utterances, row => row.id, '台词');
  ordered(utterances, '台词');
  const endedScenes = new Set<string>();
  let scene: string | undefined;
  for (const row of utterances) {
    if (scene === row.scene) {
      continue;
    }
    if (endedScenes.has(row.scene)) {
      throw new DeskError('split_scene', '同一场景须在剧本中连续出现');
    }
    if (scene !== undefined) {
      endedScenes.add(scene);
    }
    scene = row.scene;
  }
  return {
    episode: identifier(data.episode, '集号'),
    locale: language(data.locale, '剧本语种'),
    utterances,
  };
}

function markup(value: string, label: string): string {
  const literal = value.replace(/<\/?(?:b|i|u)>/gu, '');
  if (literal.includes('<') || literal.includes('>') || value.includes('-->')) {
    throw new DeskError('subtitle_markup', label + ' 含无效的字幕标记');
  }
  return value;
}

function cueLines(lines: string[], label: string): string[] {
  const stack: string[] = [];
  const normalized = lines.map((line, index) => {
    const value = markup(text(line, label + ' 行 ' + (index + 1), 600), label);
    for (const tag of value.matchAll(/<(\/?)(b|i|u)>/gu)) {
      const name = tag[2]!;
      if (tag[1] === '/') {
        if (stack.pop() !== name) {
          throw new DeskError('subtitle_markup', label + ' 的字幕标记未正确闭合');
        }
      } else {
        stack.push(name);
      }
    }
    if (!value.replace(/<\/?(?:b|i|u)>/gu, '').trim()) {
      throw new DeskError('subtitle_markup', label + ' 含空白的字幕行');
    }
    return value;
  });
  if (stack.length) {
    throw new DeskError('subtitle_markup', label + ' 的字幕标记未闭合');
  }
  return normalized;
}

export function parseSrt(value: unknown, correction: number): Cue[] {
  const source = text(
    typeof value === 'string' ? value.replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n') : value,
    'SRT', 1000000, true,
  ).trimEnd();
  const blocks = source.split(/\n[ \t]*\n+/u);
  const cues = list(blocks, '字幕块', 1200, 1).map((block, index): Cue => {
    const label = '字幕块 ' + (index + 1);
    const [number, bounds, ...lines] = String(block).split('\n');
    if (!number || !/^[1-9]\d{0,8}$/u.test(number) || !bounds) {
      throw new DeskError('srt_header', label + ' 缺少有效编号或时间范围');
    }
    const pair = /^(\S+) --> (\S+)$/u.exec(bounds);
    if (!pair) {
      throw new DeskError('srt_header', label + ' 的时间范围格式错误');
    }
    const start = parseTime(pair[1]!, label);
    const end = parseTime(pair[2]!, label);
    if (end <= start) {
      throw new DeskError('srt_length', label + ' 的结束时间须晚于开始时间');
    }
    list(lines, label + ' 文本行', 8, 1);
    return {
      id: number,
      ...offset({ start, end }, correction),
      lines: cueLines(lines, label),
    };
  });
  unique(cues, cue => cue.id, '字幕块');
  ordered(cues, '字幕块');
  return cues;
}

export function readTrack(value: unknown): Track {
  const data = fields(value, '字幕轨');
  exactKeys(data, ['format', 'locale', 'timeOffset', 'body'], '字幕轨');
  choice(data.format, ['srt'], '字幕格式');
  const correction = integer(data.timeOffset ?? 0, -30000, 30000, '字幕偏移');
  return {
    locale: language(data.locale, '字幕语种'),
    timeOffset: correction,
    cues: parseSrt(data.body, correction),
  };
}

export function readAnchors(value: unknown): Anchor[] {
  const rows = list(value, '人工锚点', 1200).map((value, index) => {
    const label = '人工锚点 ' + (index + 1);
    const row = fields(value, label);
    exactKeys(row, ['utterance', 'cue'], label);
    return {
      utterance: identifier(row.utterance, label + ' 台词'),
      cue: identifier(row.cue, label + ' 字幕'),
    };
  });
  unique(rows, row => row.utterance, '人工锚点台词');
  unique(rows, row => row.cue, '人工锚点字幕');
  return rows;
}

export function cueText(cue: Cue): string {
  return cue.lines.map(line => line.replace(/<\/?(?:b|i|u)>/gu, '')).join(' ');
}

export function renderTrack(cues: readonly Cue[], format: 'srt' | 'vtt'): string {
  extent(cues);
  const separator = format === 'srt' ? ',' : '.';
  const blocks = cues.map(cue => [
    cue.id,
    formatTime(cue.start, separator) + ' --> ' + formatTime(cue.end, separator),
    ...cue.lines,
  ].join('\n'));
  return (format === 'vtt' ? 'WEBVTT\n\n' : '') + blocks.join('\n\n') + '\n';
}
