import { containsPair, type AlignmentGroup, type AlignmentOption } from '../alignment/match.js';
import { sha } from '../episode/inputs.js';
import type { Anchor } from '../episode/track.js';
import { Dictionary } from '../language/dictionary.js';
import type { Finding, FindingCode, FindingInput, Severity } from '../language/findings.js';
import { rankFindings } from '../language/findings.js';
import type { Profile } from '../language/profile.js';
import { Readability } from '../language/readability.js';
import type { Input } from './inspection.js';

export type FindingSupport = 'stable' | 'conditional';
export type DisputeStatus = 'open' | 'resolved' | 'conflicting';
export type ConfirmationState = 'active' | 'stale' | 'conflicting';

export interface FindingSupportRow {
  id: string;
  signature: string;
  support: FindingSupport;
  severity: Severity;
  code: FindingCode;
  options: string[];
  dispute: string | null;
}

export interface DisputeRegion {
  id: string;
  utterances: string[];
  cues: string[];
  options: string[];
  status: DisputeStatus;
}

export interface AlignmentOptionView {
  id: string;
  cost: number;
  quality: number;
  truncated: boolean;
  alignment: { utterances: string[]; cues: string[]; quality: number; anchored: boolean; confirmed: boolean }[];
  findings: string[];
}

export interface OptionAnalysis {
  options: AlignmentOptionView[];
  primary: string;
  truncated: boolean;
  support: FindingSupportRow[];
  disputes: DisputeRegion[];
  /** Findings of the primary alignment, in canonical worklist order. */
  findings: Finding[];
}

export interface ReviewView extends OptionAnalysis {
  activeConfirmations: Anchor[];
  confirmationStatus: { confirmation: Anchor; state: ConfirmationState; reason: string }[];
}

/**
 * Identifies the "same" logical issue across alignments. Readability issues are
 * intrinsic to a cue, so they key on cue plus measured evidence; coverage and
 * terminology issues are alignment-dependent and key on the affected lines and
 * cues. Two issues sharing a signature can still carry different finding ids
 * because the id hashes the exact (alignment-specific) line/cue membership.
 */
export function findingSignature(finding: Finding): string {
  const base = { code: finding.code, severity: finding.severity, scene: finding.scene };
  switch (finding.code) {
    case 'too_many_lines':
    case 'line_too_wide':
    case 'fast_reading':
    case 'short_visibility':
    case 'long_visibility':
      return sha({ ...base, cue: finding.cues[0] ?? null, evidence: finding.evidence });
    case 'missing_cue':
    case 'unmatched_cue':
    case 'weak_alignment':
      return sha({ ...base, utterances: finding.utterances, cues: finding.cues });
    case 'missing_term':
    case 'forbidden_term':
      return sha({ ...base, term: finding.evidence.term, evidence: finding.evidence });
  }
}

function regionId(utterances: string[], cues: string[]): string {
  return sha({ utterances, cues });
}

function optionFindings(option: AlignmentOption, dictionary: Dictionary, readability: Readability, minimum: number): Finding[] {
  const findings: Finding[] = [];
  for (const group of option.groups) {
    const row = {
      scene: group.utterances[0]?.scene ?? null,
      utterances: group.utterances.map(line => line.id),
      cues: group.cues.map(cue => cue.id),
      quality: group.quality,
      anchored: group.anchored,
      confirmed: group.confirmed,
    };
    if (!group.cues.length) {
      findings.push({
        id: '',
        code: 'missing_cue',
        severity: 'block',
        scene: row.scene,
        cues: [],
        utterances: row.utterances,
        evidence: { utterances: row.utterances },
        message: '剧本台词没有对应字幕',
      });
      continue;
    }
    if (!group.utterances.length) {
      findings.push({
        id: '',
        code: 'unmatched_cue',
        severity: 'review',
        scene: null,
        cues: row.cues,
        utterances: [],
        evidence: { cues: row.cues },
        message: '字幕没有找到对应台词',
      });
      continue;
    }
    if (row.quality < minimum && !row.anchored && !row.confirmed) {
      findings.push({
        id: '',
        code: 'weak_alignment',
        severity: 'review',
        scene: row.scene,
        cues: row.cues,
        utterances: row.utterances,
        evidence: { score: row.quality, minimum },
        message: '台词与字幕的时间重合度偏低',
      });
    }
    findings.push(...dictionary.inspect(group), ...readability.inspect(group));
  }
  return findings;
}

function assignIds(findings: FindingInput[]): Finding[] {
  // Mirror finding(): the id hashes every field except the human message.
  return findings.map(({ message: _message, ...evidence }) => ({
    ...evidence,
    id: sha(evidence),
    message: _message,
  }));
}

function differingRegions(options: AlignmentOption[]): { utterances: Set<string>; cues: Set<string> }[] {
  const lineOwners = new Map<string, Set<string>>();
  const cueOwners = new Map<string, Set<string>>();
  for (const option of options) {
    for (const group of option.groups) {
      const key = JSON.stringify({
        u: group.utterances.map(line => line.id),
        c: group.cues.map(cue => cue.id),
      });
      for (const line of group.utterances) {
        const owners = lineOwners.get(line.id) ?? new Set<string>();
        owners.add(key);
        lineOwners.set(line.id, owners);
      }
      for (const cue of group.cues) {
        const owners = cueOwners.get(cue.id) ?? new Set<string>();
        owners.add(key);
        cueOwners.set(cue.id, owners);
      }
    }
  }
  const disputedLines = [...lineOwners].filter(([, owners]) => owners.size > 1).map(([id]) => id).sort();
  const disputedCues = [...cueOwners].filter(([, owners]) => owners.size > 1).map(([id]) => id).sort();
  if (!disputedLines.length && !disputedCues.length) {
    return [];
  }
  return [{
    utterances: new Set(disputedLines),
    cues: new Set(disputedCues),
  }];
}

export function analyzeOptions(input: Input, options: AlignmentOption[]): OptionAnalysis {
  const { script, track, profile } = input;
  const dictionary = new Dictionary(script.locale, profile, new Set(script.utterances.map(row => row.scene)));
  const readability = new Readability(profile);
  const cueOrder = new Map(track.cues.map((cue, index) => [cue.id, index]));

  const perOption = options.map(option => ({
    option,
    findings: rankFindings(assignIds(optionFindings(option, dictionary, readability, profile.minAlignment)), cueOrder),
  }));
  const primary = perOption[0]!;

  // Group every issue across options by its cross-option signature.
  const signatures = new Map<string, { finding: Finding; options: Set<string> }>();
  for (const { option, findings } of perOption) {
    for (const issue of findings) {
      const signature = findingSignature(issue);
      const row = signatures.get(signature) ?? { finding: issue, options: new Set<string>() };
      row.options.add(option.id);
      if (option.id === primary.option.id) {
        row.finding = issue;
      }
      signatures.set(signature, row);
    }
  }

  const regions = differingRegions(options);
  const disputes: DisputeRegion[] = regions.map(region => {
    const utterances = [...region.utterances].sort();
    const cues = [...region.cues].sort();
    return {
      id: regionId(utterances, cues),
      utterances,
      cues,
      options: options.map(option => option.id),
      status: 'open',
    };
  });
  const disputeFor = (issue: Finding): string | null => {
    const region = regions.find(area =>
      issue.utterances.some(id => area.utterances.has(id)) || issue.cues.some(id => area.cues.has(id)));
    if (!region) {
      return null;
    }
    return regionId([...region.utterances].sort(), [...region.cues].sort());
  };

  const support: FindingSupportRow[] = [];
  for (const [signature, row] of signatures) {
    const stable = row.options.size === options.length;
    support.push({
      id: row.finding.id,
      signature,
      support: stable ? 'stable' : 'conditional',
      severity: row.finding.severity,
      code: row.finding.code,
      options: [...row.options].sort(),
      dispute: stable ? null : disputeFor(row.finding),
    });
  }
  support.sort((a, b) => a.id.localeCompare(b.id, 'en'));

  const views: AlignmentOptionView[] = perOption.map(({ option, findings }) => ({
    id: option.id,
    cost: option.cost,
    quality: option.quality,
    truncated: option.truncated,
    alignment: option.groups.map(group => ({
      utterances: group.utterances.map(line => line.id),
      cues: group.cues.map(cue => cue.id),
      quality: group.quality,
      anchored: group.anchored,
      confirmed: group.confirmed,
    })),
    findings: findings.map(issue => issue.id),
  }));

  return {
    options: views,
    primary: primary.option.id,
    truncated: options.some(option => option.truncated),
    support,
    disputes,
    findings: primary.findings,
  };
}

/**
 * Narrows the full option set with the manual confirmations that still describe
 * a legal monotone pairing. Stale or mutually conflicting confirmations are
 * reported rather than silently suppressing the issues they would hide.
 */
export function reviewView(input: Input, options: AlignmentOption[], confirmations: Anchor[]): ReviewView {
  const confirmationStatus: ReviewView['confirmationStatus'] = [];
  // A confirmation is stale when no near-optimal alignment even contains its pair.
  const viable = confirmations.filter(anchor => {
    const supported = options.some(option => containsPair(option.groups, anchor));
    if (!supported) {
      confirmationStatus.push({
        confirmation: anchor,
        state: 'stale',
        reason: '当前材料下没有任何合理对齐包含该归属，原确认不再适用',
      });
    }
    return supported;
  });

  // Greedily keep a maximal ordered set of jointly-satisfiable confirmations; any
  // confirmation that cannot coexist with the ones already kept is conflicting.
  const active: Anchor[] = [];
  const conflicting: Anchor[] = [];
  for (const anchor of viable) {
    const trial = active.concat(anchor);
    const joint = options.filter(option => trial.every(pair => containsPair(option.groups, pair)));
    if (joint.length) {
      active.push(anchor);
    } else {
      conflicting.push(anchor);
      confirmationStatus.push({
        confirmation: anchor,
        state: 'conflicting',
        reason: '该确认与其他已确认归属无法同时满足合法时间顺序',
      });
    }
  }

  const filtered = options.filter(option => active.every(anchor => containsPair(option.groups, anchor)));
  const effective = filtered.length ? filtered : options;
  // Full-set analysis keeps every dispute region and the union support rows; the
  // filtered analysis supplies the findings of the alignment currently in force.
  const full = analyzeOptions(input, options);
  const analysis = analyzeOptions(input, effective);
  const disputes: (DisputeRegion & { status: DisputeStatus })[] = full.disputes.map(region => {
    const settled = active.some(anchor =>
      region.utterances.includes(anchor.utterance) && region.cues.includes(anchor.cue));
    const clash = conflicting.some(anchor =>
      region.utterances.includes(anchor.utterance) || region.cues.includes(anchor.cue));
    const status: DisputeStatus = clash
      ? 'conflicting'
      : settled || effective.length === 1
        ? 'resolved'
        : 'open';
    return { ...region, status };
  });

  return {
    ...analysis,
    support: full.support,
    disputes,
    activeConfirmations: active,
    confirmationStatus,
  };
}
