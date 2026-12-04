import type { Cue } from '../episode/track.js';
import type { Profile } from './profile.js';
import { Segmenter } from './segment.js';

interface Word {
  plain: string;
  space: boolean;
  width: number;
  asciiWord: boolean;
  opening: boolean;
  closing: boolean;
}

interface Breakpoint {
  end: number;
  width: number;
  penalty: number;
}

export interface WrapAdvice {
  cue: string;
  currentWidths: number[];
  proposed: string[] | null;
  reason: 'fits' | 'wrapped' | 'styled' | 'cannot_wrap';
}

function parts(cue: Cue, shape: Segmenter): Word[] {
  const line = cue.lines.map(value => value.trim()).join(' ');
  const tokens = shape.clusters(line);
  return tokens.map(token => ({
    plain: token,
    space: /^\p{White_Space}+$/u.test(token),
    width: shape.measure(token).columns,
    asciiWord: /^[A-Za-z0-9\p{Mark}'’-]+$/u.test(token),
    opening: /^[（「『【《(\[{“‘]$/u.test(token),
    closing: /^[，。！？、：；」』】）》)\]}!?,.:;”’]$/u.test(token),
  }));
}

function skipSpaces(tokens: Word[], start: number): number {
  let index = start;
  while (tokens[index]?.space) {
    index++;
  }
  return index;
}

function breakpoints(tokens: Word[], start: number, limit: number): Breakpoint[] {
  const options: Breakpoint[] = [];
  let width = 0;
  for (let index = start; index < tokens.length; index++) {
    const token = tokens[index]!;
    width += token.width;
    if (width > limit) {
      break;
    }
    if (token.space) {
      continue;
    }
    const direct = tokens[index + 1];
    const end = skipSpaces(tokens, index + 1);
    const following = tokens[end];
    if (!following) {
      options.push({ end: index + 1, width, penalty: 0 });
      break;
    }
    if (token.opening || following.closing || (token.asciiWord && following.asciiWord && !direct?.space)) {
      continue;
    }
    const margin = limit - width;
    options.push({ end: index + 1, width, penalty: margin * margin + (direct?.space ? 0 : 4) });
  }
  return options;
}

interface Candidate {
  lines: string[];
  cost: number;
}

function findLayout(tokens: Word[], limit: number, lines: number): Candidate | undefined {
  const plans = new Map<number, Candidate | undefined>();
  function best(begin: number, remaining: number): Candidate | undefined {
    const start = skipSpaces(tokens, begin);
    if (start === tokens.length) {
      return { lines: [], cost: 0 };
    }
    if (remaining === 0) {
      return undefined;
    }
    const key = start * (lines + 1) + remaining;
    if (plans.has(key)) {
      return plans.get(key);
    }
    let result: Candidate | undefined;
    for (const option of breakpoints(tokens, start, limit)) {
      const suffix = best(option.end, remaining - 1);
      if (!suffix) {
        continue;
      }
      const cost = option.penalty + suffix.cost;
      if (!result || cost < result.cost) {
        result = {
          lines: [tokens.slice(start, option.end).map(token => token.plain).join(''), ...suffix.lines],
          cost,
        };
      }
    }
    plans.set(key, result);
    return result;
  }
  return best(0, lines);
}

export class WrapAdvisor {
  private readonly shape: Segmenter;

  constructor(private readonly profile: Profile) {
    this.shape = new Segmenter(profile.locale);
  }

  suggest(cue: Cue): WrapAdvice {
    const { maxColumns, maxLines } = this.profile;
    const currentWidths = cue.lines.map(line => this.shape.measure(line.replace(/<\/?(?:b|i|u)>/gu, '')).columns);
    if (currentWidths.every(width => width <= maxColumns) && currentWidths.length <= maxLines) {
      return { cue: cue.id, currentWidths, proposed: null, reason: 'fits' };
    }
    if (cue.lines.some(line => /<\/?(?:b|i|u)>/u.test(line))) {
      return { cue: cue.id, currentWidths, proposed: null, reason: 'styled' };
    }
    const tokens = parts(cue, this.shape);
    for (let count = 1; count <= maxLines; count++) {
      const layout = findLayout(tokens, maxColumns, count);
      if (layout) {
        return { cue: cue.id, currentWidths, proposed: layout.lines, reason: 'wrapped' };
      }
    }
    return { cue: cue.id, currentWidths, proposed: null, reason: 'cannot_wrap' };
  }
}
