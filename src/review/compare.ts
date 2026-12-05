import { DeskError, sha } from '../episode/inputs.js';
import type { Cue, Utterance } from '../episode/track.js';
import type { Finding } from '../language/findings.js';
import { effectiveView } from './inspection.js';
import type { AlignmentRow, Revision } from './inspection.js';
import type { Anchor } from '../episode/track.js';
import type { DeskState } from './state.js';

type Difference<T> =
  | { id: string; kind: 'added'; after: T }
  | { id: string; kind: 'removed'; before: T }
  | { id: string; kind: 'changed'; before: T; after: T };

export interface ChangeReport {
  from: string;
  to: string;
  utterances: Difference<Utterance>[];
  cues: Difference<Cue>[];
  findings: Difference<Finding>[];
  moves: {
    utterance: string;
    before: string[];
    after: string[];
  }[];
  profileChanged: boolean;
  timingChanged: boolean;
  anchorsChanged: boolean;
  disputes: {
    id: string;
    before: 'open' | 'resolved' | 'conflicting' | undefined;
    after: 'open' | 'resolved' | 'conflicting' | undefined;
  }[];
  confirmations: {
    anchor: Anchor;
    stillApplies: boolean;
    state: 'active' | 'stale' | 'conflicting';
  }[];
}

function difference<T extends { id: string }>(before: T[], after: T[]): Difference<T>[] {
  const old = new Map(before.map(value => [value.id, value]));
  const fresh = new Map(after.map(value => [value.id, value]));
  const differences: Difference<T>[] = [];
  for (const value of before) {
    const next = fresh.get(value.id);
    if (next === undefined) {
      differences.push({ id: value.id, kind: 'removed', before: value });
    } else if (sha(value) !== sha(next)) {
      differences.push({ id: value.id, kind: 'changed', before: value, after: next });
    }
  }
  for (const value of after) {
    if (!old.has(value.id)) {
      differences.push({ id: value.id, kind: 'added', after: value });
    }
  }
  return differences;
}

function cuePositions(rows: AlignmentRow[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const row of rows) {
    for (const line of row.utterances) {
      result.set(line, row.cues);
    }
  }
  return result;
}

function compareMoves(from: Revision, to: Revision): ChangeReport['moves'] {
  const oldPositions = cuePositions(from.inspection.alignment);
  const newPositions = cuePositions(to.inspection.alignment);
  const moves: ChangeReport['moves'] = [];
  for (const [utterance, before] of oldPositions) {
    const after = newPositions.get(utterance);
    if (after && (after.length !== before.length || after.some((id, index) => before[index] !== id))) {
      moves.push({ utterance, before, after });
    }
  }
  return moves;
}

function getRevision(state: DeskState, id: string): Revision {
  const value = state.revisions.find(item => item.id === id);
  if (!value) {
    throw new DeskError('revision_missing', '审核版本不存在');
  }
  return value;
}

export function compare(state: DeskState, from: string, to: string, confirmations: Anchor[] = []): ChangeReport {
  const before = getRevision(state, from);
  const after = getRevision(state, to);
  const beforeView = confirmations.length ? effectiveView(before.input, confirmations) : before.inspection;
  const afterView = confirmations.length ? effectiveView(after.input, confirmations) : after.inspection;
  const beforeDisputes = new Map(beforeView.disputes.map(region => [region.id, region.status]));
  const afterDisputes = new Map(afterView.disputes.map(region => [region.id, region.status]));
  const disputeIds = [...new Set([...beforeDisputes.keys(), ...afterDisputes.keys()])].sort();
  const statusAfter = new Map(afterView.confirmationStatus.map(row => [
    row.confirmation.utterance + ' ' + row.confirmation.cue, row.state,
  ]));
  return {
    from,
    to,
    utterances: difference(before.input.script.utterances, after.input.script.utterances),
    cues: difference(before.input.track.cues, after.input.track.cues),
    findings: difference(before.inspection.findings, after.inspection.findings),
    moves: compareMoves(before, after),
    profileChanged: sha(before.input.profile) !== sha(after.input.profile),
    timingChanged: before.input.track.timeOffset !== after.input.track.timeOffset,
    anchorsChanged: sha(before.input.anchors) !== sha(after.input.anchors),
    disputes: disputeIds.map(id => ({
      id,
      before: beforeDisputes.get(id),
      after: afterDisputes.get(id),
    })),
    confirmations: confirmations.map(anchor => ({
      anchor,
      stillApplies: (statusAfter.get(anchor.utterance + ' ' + anchor.cue) ?? 'active') === 'active',
      state: statusAfter.get(anchor.utterance + ' ' + anchor.cue) ?? 'active',
    })),
  };
}
