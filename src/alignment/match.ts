import { DeskError } from '../episode/inputs.js';
import type { Anchor, Cue, Utterance } from '../episode/track.js';
import { extent, overlapQuality } from '../episode/time.js';

export interface AlignmentGroup {
  utterances: Utterance[];
  cues: Cue[];
  quality: number;
  anchored: boolean;
}

interface Step {
  lines: number;
  cues: number;
  quality: number;
  cost: number;
}

const UNMATCHED_COST = 680;
const GROUP_COST = 185;
const MAX_GROUP_GAP = 600;
const MAX_WINDOW_CELLS = 1600000;
const patterns = [[1, 1], [1, 2], [2, 1]] as const;

function pairedStep(utterances: Utterance[], cues: Cue[]): Step | undefined {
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
  };
}

function matchWindow(lines: Utterance[], cues: Cue[]): AlignmentGroup[] {
  const columns = cues.length + 1;
  const cells = (lines.length + 1) * columns;
  if (cells > MAX_WINDOW_CELLS) {
    throw new DeskError('alignment_window', '对齐窗口过大，请提供能分隔该段的已核准锚点');
  }
  const cost = new Float64Array(cells);
  cost.fill(Infinity);
  cost[0] = 0;
  const trace = new Uint8Array(cells);
  const quality = new Uint16Array(cells);

  for (let i = 0; i <= lines.length; i++) {
    for (let j = 0; j <= cues.length; j++) {
      if (i === 0 && j === 0) {
        continue;
      }
      const key = i * columns + j;
      const admit = (step: Step, code: number) => {
        const prior = (i - step.lines) * columns + j - step.cues;
        const score = cost[prior]! + step.cost;
        if (score < cost[key]!) {
          cost[key] = score;
          trace[key] = code;
          quality[key] = step.quality;
        }
      };
      for (const [kind, [lineCount, cueCount]] of patterns.entries()) {
        if (i < lineCount || j < cueCount) {
          continue;
        }
        const step = pairedStep(lines.slice(i - lineCount, i), cues.slice(j - cueCount, j));
        if (step) {
          admit(step, kind + 1);
        }
      }
      if (i) {
        admit({ lines: 1, cues: 0, quality: 0, cost: UNMATCHED_COST }, 4);
      }
      if (j) {
        admit({ lines: 0, cues: 1, quality: 0, cost: UNMATCHED_COST }, 5);
      }
    }
  }

  const groups: AlignmentGroup[] = [];
  let i = lines.length;
  let j = cues.length;
  while (i || j) {
    const key = i * columns + j;
    const step = trace[key]!;
    const [lineCount, cueCount] = patterns[step - 1] ?? (step === 4 ? [1, 0] : [0, 1]);
    groups.push({
      utterances: lines.slice(i - lineCount, i),
      cues: cues.slice(j - cueCount, j),
      quality: quality[key]!,
      anchored: false,
    });
    i -= lineCount;
    j -= cueCount;
  }
  return groups.reverse();
}

interface ResolvedAnchor {
  line: number;
  cue: number;
}

function resolveAnchors(lines: Utterance[], cues: Cue[], anchors: Anchor[], maxDrift: number): ResolvedAnchor[] {
  const linePositions = new Map(lines.map((line, index) => [line.id, index]));
  const cuePositions = new Map(cues.map((cue, index) => [cue.id, index]));
  const positions = anchors.map(anchor => {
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
  positions.sort((a, b) => a.line - b.line);
  for (const [index, current] of positions.entries()) {
    const previous = positions[index - 1];
    if (previous && (current.cue <= previous.cue || current.line === previous.line)) {
      throw new DeskError('anchor_order', '人工锚点必须按剧本与字幕原顺序一对一对应');
    }
  }
  return positions;
}

export function align(lines: Utterance[], cues: Cue[], anchors: Anchor[], maxDrift: number): AlignmentGroup[] {
  const result: AlignmentGroup[] = [];
  let lineIndex = 0;
  let cueIndex = 0;
  for (const anchor of resolveAnchors(lines, cues, anchors, maxDrift)) {
    result.push(...matchWindow(lines.slice(lineIndex, anchor.line), cues.slice(cueIndex, anchor.cue)));
    const line = lines[anchor.line]!;
    const cue = cues[anchor.cue]!;
    result.push({
      utterances: [line],
      cues: [cue],
      quality: overlapQuality(line, cue),
      anchored: true,
    });
    lineIndex = anchor.line + 1;
    cueIndex = anchor.cue + 1;
  }
  result.push(...matchWindow(lines.slice(lineIndex), cues.slice(cueIndex)));
  return result;
}
