import { alignOptions, type AlignmentOption } from '../alignment/match.js';
import { DeskError, exactKeys, fields, sha } from '../episode/inputs.js';
import {
  readAnchors, readScript, readTrack, type Anchor, type Script, type Track,
} from '../episode/track.js';
import type { Finding } from '../language/findings.js';
import { readProfile, type Profile } from '../language/profile.js';
import { analyzeOptions, reviewView, type OptionAnalysis, type ReviewView } from './dispute.js';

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
  confirmed: boolean;
}

export interface InspectionStats {
  utterances: number;
  cues: number;
  matchedUtterances: number;
  matchedCues: number;
  anchors: number;
  blocking: number;
  reviewing: number;
  unionBlockers: number;
  unionReviews: number;
  stableBlockers: number;
  conditionalFindings: number;
  openDisputes: number;
}

export interface Inspection {
  alignment: AlignmentRow[];
  findings: Finding[];
  /** All near-optimal alignments, per-option findings, support rows and disputes. */
  options: ReviewView['options'];
  primary: string;
  truncated: boolean;
  support: ReviewView['support'];
  disputes: ReviewView['disputes'];
  confirmationStatus: ReviewView['confirmationStatus'];
  activeConfirmations: Anchor[];
  stats: InspectionStats;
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

function buildOptions(input: Input, confirmations: Anchor[]): AlignmentOption[] {
  const { script, track, profile, anchors } = input;
  return alignOptions(
    script.utterances,
    track.cues,
    anchors,
    confirmations,
    profile.maxAnchorDrift,
    profile.alignmentBand,
  );
}

function summarize(view: OptionAnalysis): AlignmentRow[] {
  const primary = view.options.find(option => option.id === view.primary) ?? view.options[0]!;
  return primary.alignment.map(row => ({
    scene: null,
    utterances: row.utterances,
    cues: row.cues,
    quality: row.quality,
    anchored: row.anchored,
    confirmed: row.confirmed,
  }));
}

/** Annotates the light alignment rows with the scene of their first utterance. */
function withScenes(rows: AlignmentRow[], input: Input): AlignmentRow[] {
  const sceneOf = new Map(input.script.utterances.map(line => [line.id, line.scene]));
  return rows.map(row => ({
    ...row,
    scene: row.utterances.map(id => sceneOf.get(id)).find(scene => scene) ?? null,
  }));
}

function stats(input: Input, view: OptionAnalysis): InspectionStats {
  const primary = view.options.find(option => option.id === view.primary) ?? view.options[0]!;
  let matchedUtterances = 0;
  let matchedCues = 0;
  for (const row of primary.alignment) {
    if (row.cues.length && row.utterances.length) {
      matchedUtterances += row.utterances.length;
      matchedCues += row.cues.length;
    }
  }
  // Legacy blocking/reviewing count the primary alignment's findings, keeping the
  // worklist tallies stable. The union counters below additionally cover issues
  // that exist only in a non-primary near-optimal alignment.
  let blocking = 0;
  let reviewing = 0;
  for (const issue of view.findings) {
    if (issue.severity === 'block') {
      blocking++;
    } else {
      reviewing++;
    }
  }
  let unionBlockers = 0;
  let unionReviews = 0;
  let stableBlockers = 0;
  let conditionalFindings = 0;
  for (const row of view.support) {
    if (row.severity === 'block') {
      unionBlockers++;
    } else {
      unionReviews++;
    }
    if (row.support === 'conditional') {
      conditionalFindings++;
    }
    if (row.severity === 'block' && row.support === 'stable') {
      stableBlockers++;
    }
  }
  return {
    utterances: input.script.utterances.length,
    cues: input.track.cues.length,
    matchedUtterances,
    matchedCues,
    anchors: input.anchors.length,
    blocking,
    reviewing,
    unionBlockers,
    unionReviews,
    stableBlockers,
    conditionalFindings,
    openDisputes: view.disputes.filter(region => region.status !== 'resolved').length,
  };
}

function toInspection(input: Input, view: OptionAnalysis, extras?: Pick<ReviewView, 'activeConfirmations' | 'confirmationStatus'>): Inspection {
  return {
    alignment: withScenes(summarize(view), input),
    findings: view.findings,
    options: view.options,
    primary: view.primary,
    truncated: view.truncated,
    support: view.support,
    disputes: view.disputes,
    confirmationStatus: extras?.confirmationStatus ?? [],
    activeConfirmations: extras?.activeConfirmations ?? [],
    stats: stats(input, view),
  };
}

/** Base inspection uses only the import-time anchors, never stored confirmations. */
export function inspect(input: Input): Inspection {
  return toInspection(input, analyzeOptions(input, buildOptions(input, [])));
}

/** Effective review after applying the editor's still-valid pairing confirmations. */
export function effectiveView(input: Input, confirmations: Anchor[]): Inspection {
  const view = reviewView(input, buildOptions(input, confirmations), confirmations);
  return toInspection(input, view, {
    activeConfirmations: view.activeConfirmations,
    confirmationStatus: view.confirmationStatus,
  });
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
