import { DeskError, sha } from '../episode/inputs.js';
import type { Anchor, Cue, Utterance } from '../episode/track.js';
import { extent, overlapQuality } from '../episode/time.js';

export interface AlignmentGroup {
  utterances: Utterance[];
  cues: Cue[];
  quality: number;
  anchored: boolean;
  confirmed: boolean;
}

export interface AlignmentOption {
  id: string;
  groups: AlignmentGroup[];
  cost: number;
  quality: number;
  truncated: boolean;
}

interface Step {
  lines: number;
  cues: number;
  quality: number;
  cost: number;
  code: number;
}

const UNMATCHED_COST = 680;
const GROUP_COST = 185;
const MAX_GROUP_GAP = 600;
const MAX_WINDOW_CELLS = 1600000;
/** Windows larger than this are solved for the single best path only. */
const ENUMERATE_CELL_LIMIT = 2500;
/** Near-optimal paths retained inside one anchor-delimited window. */
const WINDOW_OPTION_LIMIT = 24;
/** Combined alignment options exposed for a whole episode. */
const EPISODE_OPTION_LIMIT = 64;
const patterns = [[1, 1], [1, 2], [2, 1]] as const;

function pairedStep(utterances: Utterance[], cues: Cue[], code: number): Step | undefined {
  const first = utterances[0]!;
  const last = utterances[utterances.length - 1]!;
  if (first.scene !== last.scene || first.speaker !== last.speaker) {
    return undefined;
  }
  if (utterances.length === 2 && last.start - first.end > MAX_GROUP_GAP) {
    return undefined;
  }
  if (cues.length === 2 && cues[1]!.start - cues[0]!.end > MAX_GROUP_GAP) {
    return undefined;
  }
  const quality = overlapQuality(extent(utterances), extent(cues));
  if (quality < 60) {
    return undefined;
  }
  if (utterances.length === 2 && utterances.some(line => overlapQuality(line, cues[0]!) === 0)) {
    return undefined;
  }
  if (cues.length === 2 && cues.some(cue => overlapQuality(first, cue) === 0)) {
    return undefined;
  }
  return {
    lines: utterances.length,
    cues: cues.length,
    quality,
    cost: 1000 - quality + GROUP_COST * (utterances.length + cues.length - 2),
    code,
  };
}

/**
 * Steps that can arrive at cell (i, j) from a predecessor. Utterance/cue slices
 * end at the cell, so the guards require the consumed counts to fit behind it.
 */
function incomingEdges(i: number, j: number, lines: Utterance[], cues: Cue[]): Step[] {
  const edges: Step[] = [];
  for (const [kind, [lineCount, cueCount]] of patterns.entries()) {
    if (i < lineCount || j < cueCount) {
      continue;
    }
    const step = pairedStep(lines.slice(i - lineCount, i), cues.slice(j - cueCount, j), kind + 1);
    if (step) {
      edges.push(step);
    }
  }
  if (i) {
    edges.push({ lines: 1, cues: 0, quality: 0, cost: UNMATCHED_COST, code: 4 });
  }
  if (j) {
    edges.push({ lines: 0, cues: 1, quality: 0, cost: UNMATCHED_COST, code: 5 });
  }
  return edges.sort((a, b) => (a.cost - b.cost) || (a.code - b.code));
}

/**
 * Steps that can leave cell (i, j) toward a successor. Slices start at the cell,
 * so the guards require the consumed counts to still fit ahead of it.
 */
function outgoingEdges(i: number, j: number, lines: Utterance[], cues: Cue[]): Step[] {
  const edges: Step[] = [];
  for (const [kind, [lineCount, cueCount]] of patterns.entries()) {
    if (i + lineCount > lines.length || j + cueCount > cues.length) {
      continue;
    }
    const step = pairedStep(lines.slice(i, i + lineCount), cues.slice(j, j + cueCount), kind + 1);
    if (step) {
      edges.push(step);
    }
  }
  if (i < lines.length) {
    edges.push({ lines: 1, cues: 0, quality: 0, cost: UNMATCHED_COST, code: 4 });
  }
  if (j < cues.length) {
    edges.push({ lines: 0, cues: 1, quality: 0, cost: UNMATCHED_COST, code: 5 });
  }
  return edges.sort((a, b) => (a.cost - b.cost) || (a.code - b.code));
}

interface WindowResult {
  paths: Step[][];
  truncated: boolean;
}

function forwardCosts(lines: Utterance[], cues: Cue[]): { cost: Float64Array; columns: number } {
  const columns = cues.length + 1;
  const cells = (lines.length + 1) * columns;
  if (cells > MAX_WINDOW_CELLS) {
    throw new DeskError('alignment_window', '对齐窗口过大，请提供能分隔该段的已核准锚点');
  }
  const cost = new Float64Array(cells);
  cost.fill(Infinity);
  cost[0] = 0;
  for (let i = 0; i <= lines.length; i++) {
    for (let j = 0; j <= cues.length; j++) {
      if (i === 0 && j === 0) {
        continue;
      }
      const key = i * columns + j;
      for (const edge of incomingEdges(i, j, lines, cues)) {
        const prior = (i - edge.lines) * columns + j - edge.cues;
        const score = cost[prior]! + edge.cost;
        if (score < cost[key]!) {
          cost[key] = score;
        }
      }
    }
  }
  return { cost, columns };
}

/** Minimum remaining cost from every cell to the (lines.length, cues.length) corner. */
function backwardCosts(lines: Utterance[], cues: Cue[], columns: number): Float64Array {
  const rows = lines.length + 1;
  const cells = rows * columns;
  const remaining = new Float64Array(cells);
  remaining.fill(Infinity);
  remaining[cells - 1] = 0;
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      if (i === rows - 1 && j === columns - 1) {
        continue;
      }
      const key = i * columns + j;
      for (const edge of outgoingEdges(i, j, lines, cues)) {
        const next = (i + edge.lines) * columns + j + edge.cues;
        const score = edge.cost + remaining[next]!;
        if (score < remaining[key]!) {
          remaining[key] = score;
        }
      }
    }
  }
  return remaining;
}

function backtrace(forward: Float64Array, columns: number, lines: Utterance[], cues: Cue[]): Step[] {
  const path: Step[] = [];
  let i = lines.length;
  let j = cues.length;
  while (i || j) {
    let chosen: Step | undefined;
    for (const edge of incomingEdges(i, j, lines, cues)) {
      const prior = (i - edge.lines) * columns + j - edge.cues;
      if (forward[prior]! + edge.cost === forward[i * columns + j]!) {
        chosen = edge;
        break;
      }
    }
    if (!chosen) {
      throw new DeskError('alignment_window', '重建最优对齐路径失败');
    }
    path.unshift(chosen);
    i -= chosen.lines;
    j -= chosen.cues;
  }
  return path;
}

function buildGroups(path: Step[], lines: Utterance[], cues: Cue[]): AlignmentGroup[] {
  const groups: AlignmentGroup[] = [];
  let i = 0;
  let j = 0;
  for (const edge of path) {
    groups.push({
      utterances: lines.slice(i, i + edge.lines),
      cues: cues.slice(j, j + edge.cues),
      quality: edge.quality,
      anchored: false,
      confirmed: false,
    });
    i += edge.lines;
    j += edge.cues;
  }
  return groups;
}

/**
 * Enumerates legal near-optimal paths. The forward/backward tables bound the
 * cost of every partial route, so routes outside the best-plus-band window are
 * pruned without dropping any path that belongs to the band.
 */
function matchWindow(lines: Utterance[], cues: Cue[], band: number): WindowResult {
  const { cost: forward, columns } = forwardCosts(lines, cues);
  const cells = (lines.length + 1) * columns;
  if (!lines.length && !cues.length) {
    return { paths: [[]], truncated: false };
  }
  const best = forward[cells - 1]!;
  if (cells > ENUMERATE_CELL_LIMIT) {
    return { paths: [backtrace(forward, columns, lines, cues)], truncated: false };
  }
  const remaining = backwardCosts(lines, cues, columns);
  const paths: Step[][] = [];
  let truncated = false;
  const explore = (i: number, j: number, partial: Step[], spent: number): void => {
    if (i === lines.length && j === cues.length) {
      paths.push(partial);
      return;
    }
    for (const edge of outgoingEdges(i, j, lines, cues)) {
      if (paths.length >= WINDOW_OPTION_LIMIT) {
        truncated = true;
        return;
      }
      const nextI = i + edge.lines;
      const nextJ = j + edge.cues;
      const lowerBound = spent + edge.cost + remaining[nextI * columns + nextJ]!;
      if (lowerBound > best + band) {
        continue;
      }
      explore(nextI, nextJ, [...partial, edge], spent + edge.cost);
    }
  };
  explore(0, 0, [], 0);
  if (!paths.length) {
    paths.push(backtrace(forward, columns, lines, cues));
  }
  return { paths, truncated };
}

interface ResolvedAnchor {
  line: number;
  cue: number;
}

/** Input anchors are hard: validated for drift/order and used to split windows. */
function resolveAnchors(lines: Utterance[], cues: Cue[], anchors: Anchor[], maxDrift: number): ResolvedAnchor[] {
  const linePositions = new Map(lines.map((line, index) => [line.id, index]));
  const cuePositions = new Map(cues.map((cue, index) => [cue.id, index]));
  const positions = anchors.map((anchor): ResolvedAnchor => {
    const line = linePositions.get(anchor.utterance);
    const cue = cuePositions.get(anchor.cue);
    if (line === undefined || cue === undefined) {
      throw new DeskError('anchor_reference', '锚点引用的台词或字幕不存在');
    }
    const utterance = lines[line]!;
    const subtitle = cues[cue]!;
    if (Math.abs(subtitle.start - utterance.start) > maxDrift || Math.abs(subtitle.end - utterance.end) > maxDrift) {
      throw new DeskError('anchor_drift', '人工锚点字幕超过允许的时间偏差');
    }
    return { line, cue };
  });
  positions.sort((a, b) => a.line - b.line || a.cue - b.cue);
  for (const [index, current] of positions.entries()) {
    const previous = positions[index - 1];
    if (previous && (current.cue <= previous.cue || current.line === previous.line)) {
      throw new DeskError('anchor_order', '人工锚点必须按剧本与字幕原顺序一对一对应');
    }
  }
  return positions;
}

interface WindowChoice {
  paths: Step[][];
  truncated: boolean;
  lines: Utterance[];
  cues: Cue[];
}

function optionId(groups: AlignmentGroup[]): string {
  return sha(groups.map(group => ({
    utterances: group.utterances.map(line => line.id),
    cues: group.cues.map(cue => cue.id),
  })));
}

function averageQuality(groups: AlignmentGroup[]): number {
  const matched = groups.filter(group => group.utterances.length && group.cues.length);
  if (!matched.length) {
    return 0;
  }
  return Math.round(matched.reduce((total, group) => total + group.quality, 0) / matched.length);
}

export function containsPair(groups: AlignmentGroup[], anchor: Anchor): boolean {
  return groups.some(group =>
    group.utterances.some(line => line.id === anchor.utterance)
    && group.cues.some(cue => cue.id === anchor.cue));
}

/**
 * Enumerates every admissible near-optimal alignment. Input anchors split the
 * timeline into independent windows and their pairing cells are pinned. Manual
 * confirmations are soft editorial choices: every near-optimal path is still
 * enumerated, then paths that contain a confirmed pairing are marked, so an
 * unsupported confirmation can be reported instead of corrupting the alignment.
 */
export function alignOptions(
  lines: Utterance[],
  cues: Cue[],
  anchors: Anchor[],
  confirmations: Anchor[],
  maxDrift: number,
  band: number,
): AlignmentOption[] {
  const resolved = resolveAnchors(lines, cues, anchors, maxDrift);
  const choices: WindowChoice[] = [];
  let lineIndex = 0;
  let cueIndex = 0;
  for (const anchor of resolved) {
    const windowLines = lines.slice(lineIndex, anchor.line);
    const windowCues = cues.slice(cueIndex, anchor.cue);
    const window = matchWindow(windowLines, windowCues, band);
    choices.push({ ...window, lines: windowLines, cues: windowCues });
    lineIndex = anchor.line + 1;
    cueIndex = anchor.cue + 1;
  }
  const tailLines = lines.slice(lineIndex);
  const tailCues = cues.slice(cueIndex);
  const tail = matchWindow(tailLines, tailCues, band);
  choices.push({ ...tail, lines: tailLines, cues: tailCues });

  let bundles: { indices: number[]; truncated: boolean }[] = [{ indices: [], truncated: false }];
  for (const choice of choices) {
    const expanded: { indices: number[]; truncated: boolean }[] = [];
    for (const bundle of bundles) {
      choice.paths.forEach((_, pathIndex) => {
        expanded.push({
          indices: bundle.indices.concat(pathIndex),
          truncated: bundle.truncated || choice.truncated,
        });
      });
    }
    bundles = expanded;
  }

  let truncated = false;
  const options: AlignmentOption[] = [];
  const seen = new Set<string>();
  for (const bundle of bundles) {
    const groups: AlignmentGroup[] = [];
    let cost = 0;
    for (const [choiceIndex, choice] of choices.entries()) {
      const path = choice.paths[bundle.indices[choiceIndex]!]!;
      for (const edge of path) {
        cost += edge.cost;
      }
      groups.push(...buildGroups(path, choice.lines, choice.cues));
      const anchor = resolved[choiceIndex];
      if (anchor) {
        const line = lines[anchor.line]!;
        const cue = cues[anchor.cue]!;
        const quality = overlapQuality(line, cue);
        cost += 1000 - quality;
        groups.push({
          utterances: [line],
          cues: [cue],
          quality,
          anchored: true,
          confirmed: false,
        });
      }
    }
    for (const anchor of confirmations) {
      for (const group of groups) {
        if (group.utterances.some(line => line.id === anchor.utterance)
          && group.cues.some(cue => cue.id === anchor.cue)) {
          group.confirmed = true;
        }
      }
    }
    const id = optionId(groups);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    truncated = truncated || bundle.truncated;
    options.push({ id, groups, cost, quality: averageQuality(groups), truncated: bundle.truncated });
    if (options.length >= EPISODE_OPTION_LIMIT) {
      truncated = true;
      break;
    }
  }
  options.sort((a, b) => (a.cost - b.cost) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const option of options) {
    option.truncated = truncated;
  }
  return options;
}

/** Whether any enumerated near-optimal alignment contains this exact pairing. */
export function supportsPair(options: AlignmentOption[], anchor: Anchor): boolean {
  return options.some(option => containsPair(option.groups, anchor));
}

/** Backwards-compatible single best alignment for callers that need one path. */
export function align(lines: Utterance[], cues: Cue[], anchors: Anchor[], maxDrift: number, band = 200): AlignmentGroup[] {
  return alignOptions(lines, cues, anchors, [], maxDrift, band)[0]!.groups;
}
