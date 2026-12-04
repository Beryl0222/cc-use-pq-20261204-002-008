import { align } from '../alignment/match.js';
import type { AlignmentGroup } from '../alignment/match.js';
import { DeskError, exactKeys, fields, sha } from '../episode/inputs.js';
import {
  readAnchors, readScript, readTrack, type Anchor, type Script, type Track,
} from '../episode/track.js';
import { Dictionary } from '../language/dictionary.js';
import { finding, rankFindings, type Finding } from '../language/findings.js';
import { readProfile, type Profile } from '../language/profile.js';
import { Readability } from '../language/readability.js';

export interface Input {
  script: Script;
  track: Track;
  profile: Profile;
  anchors: Anchor[];
}

export interface AlignmentRow {
  scene: string | null;
  utterances: string[];
  cues: string[];
  quality: number;
  anchored: boolean;
}

export interface Inspection {
  alignment: AlignmentRow[];
  findings: Finding[];
  stats: {
    utterances: number;
    cues: number;
    matchedUtterances: number;
    matchedCues: number;
    anchors: number;
    blocking: number;
    reviewing: number;
  };
}

export interface Revision {
  id: string;
  prior: string | null;
  input: Input;
  inspection: Inspection;
}

export function parseInput(value: unknown): Input {
  const row = fields(value, '审核材料');
  exactKeys(row, ['script', 'track', 'profile', 'anchors'], '审核材料');
  const script = readScript(row.script);
  const track = readTrack(row.track);
  const profile = readProfile(row.profile);
  const anchors = readAnchors(row.anchors ?? []);
  if (profile.locale !== track.locale) {
    throw new DeskError('locale_mismatch', '发行配置语种与字幕轨不相符');
  }
  anchors.sort((a, b) => a.utterance.localeCompare(b.utterance, 'en') || a.cue.localeCompare(b.cue, 'en'));
  return { script, track, profile, anchors };
}

function alignmentFinding(row: AlignmentRow, minimum: number): Finding | undefined {
  if (!row.cues.length) {
    return finding({
      ...row,
      code: 'missing_cue',
      severity: 'block',
      evidence: { utterances: row.utterances },
      message: '剧本台词没有对应字幕',
    });
  }
  if (!row.utterances.length) {
    return finding({
      ...row,
      code: 'unmatched_cue',
      severity: 'review',
      evidence: { cues: row.cues },
      message: '字幕没有找到对应台词',
    });
  }
  if (row.quality < minimum && !row.anchored) {
    return finding({
      ...row,
      code: 'weak_alignment',
      severity: 'review',
      evidence: { score: row.quality, minimum },
      message: '台词与字幕的时间重合度偏低',
    });
  }
  return undefined;
}

function summarize(group: AlignmentGroup): AlignmentRow {
  return {
    scene: group.utterances[0]?.scene ?? null,
    utterances: group.utterances.map(line => line.id),
    cues: group.cues.map(cue => cue.id),
    anchored: group.anchored,
    quality: group.quality,
  };
}

export function inspect(input: Input): Inspection {
  const { script, track, profile, anchors } = input;
  const groups = align(script.utterances, track.cues, anchors, profile.maxAnchorDrift);
  const dictionary = new Dictionary(script.locale, profile, new Set(script.utterances.map(row => row.scene)));
  const readability = new Readability(profile);
  const alignment: AlignmentRow[] = [];
  const findings: Finding[] = [];
  let matchedUtterances = 0;
  let matchedCues = 0;
  let blocking = 0;
  let reviewing = 0;
  for (const group of groups) {
    const row = summarize(group);
    alignment.push(row);
    if (row.cues.length && row.utterances.length) {
      matchedUtterances += row.utterances.length;
      matchedCues += row.cues.length;
    }
    const alignmentIssue = alignmentFinding(row, profile.minAlignment);
    const issues = dictionary.inspect(group).concat(readability.inspect(group));
    if (alignmentIssue) {
      issues.unshift(alignmentIssue);
    }
    for (const issue of issues) {
      findings.push(issue);
      if (issue.severity === 'block') {
        blocking++;
      } else {
        reviewing++;
      }
    }
  }
  return {
    alignment,
    findings: rankFindings(findings, new Map(track.cues.map((cue, index) => [cue.id, index]))),
    stats: {
      utterances: script.utterances.length,
      cues: track.cues.length,
      matchedUtterances,
      matchedCues,
      anchors: anchors.length,
      blocking,
      reviewing,
    },
  };
}

export function revision(input: Input, prior: string | null): Revision {
  const inspection = inspect(input);
  return {
    id: sha({ input, prior, inspection }),
    prior,
    input,
    inspection,
  };
}
