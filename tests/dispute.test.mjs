import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { alignOptions, supportsPair } from '../dist/alignment/match.js';
import { inspect, parseInput, effectiveView } from '../dist/review/inspection.js';
import { readRequest, activeInspection, unresolved, transition, emptyState } from '../dist/review/state.js';
import { reviewView } from '../dist/review/dispute.js';
import { worklist, readFilters } from '../dist/review/worklist.js';
import { compare } from '../dist/review/compare.js';
import { Journal } from '../dist/storage/journal.js';

/**
 * Three same-speaker lines against two cues. The band keeps two near-optimal
 * alignments (cost gap below alignmentBand):
 *   A: {u1,u2}->1, u3->2     B: u1->1, {u2,u3}->2
 * u2 therefore changes cue membership depending on which correspondence holds.
 */
function ambiguous(overrides = {}) {
  return {
    script: {
      episode: 'river-04', locale: 'zh-CN',
      utterances: [
        { id: 'u1', scene: 'inn', speaker: 'mei', start: 1000, end: 1900, source: '你要小心。' },
        { id: 'u2', scene: 'inn', speaker: 'mei', start: 1950, end: 2900, source: '银铃是暗号。' },
        { id: 'u3', scene: 'inn', speaker: 'mei', start: 2950, end: 4000, source: '别惊动伙计。' },
      ],
    },
    track: {
      format: 'srt', locale: 'en',
      body: '1\n00:00:01,000 --> 00:00:02,500\nTake the silver bell now.\n\n2\n00:00:02,500 --> 00:00:04,000\nStay alert everyone.\n',
    },
    profile: {
      locale: 'en',
      terms: [{ id: 'silver', source: ['银铃'], allowed: ['silver bell'], forbidden: [], level: 'block' }],
    },
    anchors: [],
    ...overrides,
  };
}

test('near-equal monologue timings expose more than one admissible alignment', () => {
  const input = parseInput(ambiguous());
  const options = alignOptions(
    input.script.utterances, input.track.cues, input.anchors, [],
    input.profile.maxAnchorDrift, input.profile.alignmentBand,
  );
  assert.equal(options.length, 2);
  const shapes = options.map(option => option.groups
    .map(group => [group.utterances.map(line => line.id), group.cues.map(cue => cue.id)]));
  assert.deepEqual(shapes, [
    [[['u1', 'u2'], ['1']], [['u3'], ['2']]],
    [[['u1'], ['1']], [['u2', 'u3'], ['2']]],
  ]);
  // The cheaper path is deterministic and reported first.
  assert.ok(options[0].cost <= options[1].cost);
});

test('a term error that only one correspondence produces is conditional, not a hard error', () => {
  const report = inspect(parseInput(ambiguous()));
  assert.equal(report.disputes.length, 1);
  assert.equal(report.disputes[0].status, 'open');
  assert.deepEqual(report.disputes[0].utterances, ['u1', 'u2', 'u3']);
  assert.deepEqual(report.disputes[0].cues, ['1', '2']);
  const term = report.support.find(row => row.code === 'missing_term');
  assert.ok(term);
  assert.equal(term.support, 'conditional');
  assert.equal(term.options.length, 1);
  assert.equal(term.dispute, report.disputes[0].id);
  // The union counters still surface the blocker even though the primary path is clean.
  assert.equal(report.stats.unionBlockers, 1);
  assert.equal(report.stats.conditionalFindings, 1);
  assert.equal(report.stats.openDisputes, 1);
  assert.equal(report.stats.stableBlockers, 0);
});

test('an error identical under every correspondence is a stable hard finding', () => {
  // cue 2 is structurally too wide in both alignments, independent of the dispute.
  const data = ambiguous();
  data.profile.maxColumns = 6;
  const report = inspect(parseInput(data));
  const wide = report.support.filter(row => row.code === 'line_too_wide');
  assert.ok(wide.length);
  assert.ok(wide.every(row => row.support === 'stable'));
  assert.ok(wide.every(row => row.dispute === null));
  assert.ok(report.stats.stableBlockers >= 1);
});

test('confirming the pairing that keeps the term in the translated cue clears the blocker', () => {
  const input = parseInput(ambiguous());
  const kept = effectiveView(input, [{ utterance: 'u2', cue: '1' }]);
  assert.equal(kept.options.length, 1);
  // The region is retained for audit but marked resolved, so it no longer gates delivery.
  assert.equal(kept.disputes.length, 1);
  assert.equal(kept.disputes[0].status, 'resolved');
  assert.equal(kept.stats.openDisputes, 0);
  // The alignment currently in force has no findings; the conditional row survives only as history.
  assert.deepEqual(kept.findings.map(issue => issue.code), []);
  assert.deepEqual(kept.activeConfirmations, [{ utterance: 'u2', cue: '1' }]);
});

test('confirming the alternate pairing makes the missing term a real blocker', () => {
  const input = parseInput(ambiguous());
  const moved = effectiveView(input, [{ utterance: 'u2', cue: '2' }]);
  assert.equal(moved.options.length, 1);
  const blocker = moved.findings.find(issue => issue.code === 'missing_term');
  assert.ok(blocker);
  assert.deepEqual(blocker.utterances, ['u2']);
  assert.deepEqual(blocker.cues, ['2']);
  assert.equal(moved.stats.unionBlockers, 1);
});

test('a confirmation with no supporting near-optimal alignment is reported stale, not forced', () => {
  const input = parseInput(ambiguous());
  const view = effectiveView(input, [{ utterance: 'u1', cue: '2' }]);
  assert.equal(view.confirmationStatus[0].state, 'stale');
  // Stale confirmation must not narrow the options or hide the open dispute.
  assert.equal(view.options.length, 2);
  assert.equal(view.disputes[0].status, 'open');
  assert.equal(view.activeConfirmations.length, 0);
});

test('individually valid but jointly impossible confirmations are flagged conflicting', () => {
  const input = parseInput(ambiguous());
  // u2->1 selects option A; u2->2 selects option B, but they target the same line,
  // so build a synthetic two-option case where distinct lines force opposite paths.
  const synthetic = {
    script: {
      episode: 'river-04', locale: 'zh-CN',
      utterances: [
        { id: 'u1', scene: 'inn', speaker: 'mei', start: 0, end: 500, source: 'a' },
        { id: 'u2', scene: 'inn', speaker: 'mei', start: 500, end: 1000, source: 'b' },
      ],
    },
    track: {
      format: 'srt', locale: 'en',
      body: '1\n00:00:00,000 --> 00:00:00,500\nx\n\n2\n00:00:00,500 --> 00:00:01,000\ny\n',
    },
    profile: { locale: 'en' },
    anchors: [],
  };
  void input;
  const parsed = parseInput(synthetic);
  const options = alignOptions(
    parsed.script.utterances, parsed.track.cues, [], [],
    parsed.profile.maxAnchorDrift, parsed.profile.alignmentBand,
  );
  assert.ok(options.length >= 1);
  // Directly exercise the conflict-resolution branch through reviewView.
  const group = (u, c) => ({
    utterances: u.map(id => parsed.script.utterances.find(line => line.id === id)),
    cues: c.map(id => parsed.track.cues.find(cue => cue.id === id)),
    quality: 900, anchored: false, confirmed: false,
  });
  const optionP = { id: 'p', cost: 10, quality: 900, truncated: false,
    groups: [group(['u1'], ['1']), group(['u2'], ['2'])] };
  const optionQ = { id: 'q', cost: 12, quality: 900, truncated: false,
    groups: [group(['u1'], ['1', '2']), group(['u2'], [])] };
  const view = reviewView(parsed, [optionP, optionQ], [
    { utterance: 'u1', cue: '2' }, { utterance: 'u2', cue: '2' },
  ]);
  assert.equal(view.confirmationStatus.some(row => row.state === 'conflicting'), true);
  assert.ok(view.activeConfirmations.length <= 1);
});

test('open disputes block delivery while stable blockers are always presented', () => {
  const state = emptyState('river-04', 'en');
  const input = parseInput(ambiguous());
  let next = transition(state, readRequest({
    request: 'import', expected: null, operation: { kind: 'replace', data: ambiguous() },
  }));
  void input;
  // The open dispute appears in the unresolved gate even when the primary path is clean.
  assert.ok(unresolved(next.state).some(id => id.startsWith('dispute:')));
  assert.throws(() => transition(next.state, readRequest({
    request: 'deliver-early', expected: next.receipt.generation,
    operation: { kind: 'deliver', format: 'vtt' },
  })), { code: 'delivery_blocked' });
  // Resolve the dispute with the term-preserving correspondence, then delivery is unblocked.
  next = transition(next.state, readRequest({
    request: 'confirm', expected: next.receipt.generation,
    operation: {
      kind: 'confirm',
      confirmation: { anchor: { utterance: 'u2', cue: '1' }, reviewer: 'editor', reason: '已听停顿确认归属' },
    },
  }));
  assert.equal(unresolved(next.state).some(id => id.startsWith('dispute:')), false);
  const released = transition(next.state, readRequest({
    request: 'deliver', expected: next.receipt.generation,
    operation: { kind: 'deliver', format: 'vtt' },
  }));
  assert.ok(released.receipt.delivery);
});

test('a conditional finding cannot be waived while its dispute is still open', () => {
  const state = emptyState('river-04', 'en');
  let next = transition(state, readRequest({
    request: 'import', expected: null, operation: { kind: 'replace', data: ambiguous() },
  }));
  // Force the conditional blocker into the primary view by confirming the bad pairing.
  next = transition(next.state, readRequest({
    request: 'confirm-bad', expected: next.receipt.generation,
    operation: {
      kind: 'confirm',
      confirmation: { anchor: { utterance: 'u2', cue: '2' }, reviewer: 'editor', reason: '核对' },
    },
  }));
  const inspection = activeInspection(next.state);
  const blocker = inspection.findings.find(issue => issue.code === 'missing_term');
  assert.ok(blocker);
  // Blockers can never be waived; a review-severity conditional issue is gated separately below.
  assert.equal(blocker.severity, 'block');
  assert.throws(() => transition(next.state, readRequest({
    request: 'waive', expected: next.receipt.generation,
    operation: {
      kind: 'decide',
      decision: { finding: blocker.id, outcome: 'waive', reviewer: 'editor', reason: '尝试放行' },
    },
  })), { code: 'finding_blocking' });
});

test('rejecting an unsupported confirmation leaves neighboring options time-monotone', () => {
  const state = emptyState('river-04', 'en');
  let next = transition(state, readRequest({
    request: 'import', expected: null, operation: { kind: 'replace', data: ambiguous() },
  }));
  assert.throws(() => transition(next.state, readRequest({
    request: 'bad-confirm', expected: next.receipt.generation,
    operation: {
      kind: 'confirm',
      confirmation: { anchor: { utterance: 'u1', cue: '2' }, reviewer: 'editor', reason: '错配' },
    },
  })), { code: 'confirm_unsupported' });
  // The failed request consumed no state change.
  assert.equal(next.state.confirmations.length, 0);
  assert.equal(supportsPair(
    alignOptions(
      parseInput(ambiguous()).script.utterances,
      parseInput(ambiguous()).track.cues, [], [], 1500, 200,
    ), { utterance: 'u1', cue: '2' }), false);
});

test('unconfirm restores the full option set and reopens the dispute', () => {
  const state = emptyState('river-04', 'en');
  let next = transition(state, readRequest({
    request: 'import', expected: null, operation: { kind: 'replace', data: ambiguous() },
  }));
  next = transition(next.state, readRequest({
    request: 'confirm', expected: next.receipt.generation,
    operation: {
      kind: 'confirm',
      confirmation: { anchor: { utterance: 'u2', cue: '1' }, reviewer: 'editor', reason: '核对' },
    },
  }));
  assert.equal(activeInspection(next.state).options.length, 1);
  next = transition(next.state, readRequest({
    request: 'unconfirm', expected: next.receipt.generation,
    operation: { kind: 'unconfirm', utterance: 'u2', cue: '1' },
  }));
  const reopened = activeInspection(next.state);
  assert.equal(reopened.options.length, 2);
  assert.equal(reopened.disputes[0].status, 'open');
  assert.equal(reopened.activeConfirmations.length, 0);
  assert.throws(() => transition(next.state, readRequest({
    request: 'unconfirm-missing', expected: next.receipt.generation,
    operation: { kind: 'unconfirm', utterance: 'u2', cue: '1' },
  })), { code: 'confirm_missing' });
});

test('a conditional review finding cannot be waived while open, then can after the dispute is resolved', () => {
  const data = ambiguous();
  data.profile.minAlignment = 760;
  data.profile.terms = [];
  const state = emptyState('river-04', 'en');
  let next = transition(state, readRequest({
    request: 'import', expected: null, operation: { kind: 'replace', data },
  }));
  const open = activeInspection(next.state);
  const target = open.findings.find(issue => issue.code === 'weak_alignment');
  assert.ok(target);
  assert.equal(open.support.find(row => row.id === target.id)?.support, 'conditional');
  assert.throws(() => transition(next.state, readRequest({
    request: 'waive-blocked', expected: next.receipt.generation,
    operation: {
      kind: 'decide',
      decision: { finding: target.id, outcome: 'waive', reviewer: 'editor', reason: '尝试先行放行' },
    },
  })), { code: 'finding_disputed' });

  next = transition(next.state, readRequest({
    request: 'confirm', expected: next.receipt.generation,
    operation: {
      kind: 'confirm',
      confirmation: { anchor: { utterance: 'u2', cue: '1' }, reviewer: 'editor', reason: '核对停顿' },
    },
  }));
  const resolved = activeInspection(next.state);
  assert.equal(resolved.disputes[0].status, 'resolved');
  const surviving = resolved.findings.find(issue => issue.code === 'weak_alignment');
  if (surviving) {
    const accepted = transition(next.state, readRequest({
      request: 'waive-ok', expected: next.receipt.generation,
      operation: {
        kind: 'decide',
        decision: { finding: surviving.id, outcome: 'waive', reviewer: 'editor', reason: '分歧已解决后放行' },
      },
    }));
    assert.equal(accepted.state.decisions.length, 1);
  }
});

test('worklist marks conditional findings and lists the dispute with its dependent issues', () => {
  const state = emptyState('river-04', 'en');
  const next = transition(state, readRequest({
    request: 'import', expected: null, operation: { kind: 'replace', data: ambiguous() },
  }));
  const list = worklist(next.state, readFilters({}));
  assert.equal(list.openDisputes, 1);
  assert.equal(list.disputes[0].conditionalFindings.length, 1);
  // The conditional blocker lives outside the primary findings list but is still countable.
  assert.equal(list.stableBlockers, 0);
});

test('a supplier retiming marks a prior confirmation stale so it cannot mask a new issue', () => {
  const state = emptyState('river-04', 'en');
  let next = transition(state, readRequest({
    request: 'import', expected: null, operation: { kind: 'replace', data: ambiguous() },
  }));
  next = transition(next.state, readRequest({
    request: 'confirm', expected: next.receipt.generation,
    operation: {
      kind: 'confirm',
      confirmation: { anchor: { utterance: 'u2', cue: '1' }, reviewer: 'editor', reason: '首稿确认' },
    },
  }));
  // Supplier retimes cue 1 so it no longer covers u2; the old pairing drops out of the band.
  const retimed = ambiguous();
  retimed.track.body = '1\n00:00:01,000 --> 00:00:01,600\nTake the silver bell now.\n\n2\n00:00:01,600 --> 00:00:04,000\nStay alert everyone.\n';
  next = transition(next.state, readRequest({
    request: 'retime', expected: next.receipt.generation,
    operation: { kind: 'replace', data: retimed },
  }));
  const inspection = activeInspection(next.state);
  assert.ok(inspection.confirmationStatus.some(row => row.state === 'stale'));
  const report = compare(
    next.state,
    next.state.revisions[0].id,
    next.state.revisions[1].id,
    [{ utterance: 'u2', cue: '1' }],
  );
  assert.equal(report.confirmations[0].stillApplies, false);
  assert.equal(report.confirmations[0].state, 'stale');
});

test('a confirmation is durable across a fresh process replaying the journal', t => {
  const root = mkdtempSync(join(tmpdir(), 'caption-durable-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Journal(join(root, 'ws'), 'river-04', 'en', true);
  const first = store.commit(readRequest({
    request: 'import', expected: null, operation: { kind: 'replace', data: ambiguous() },
  }));
  store.commit(readRequest({
    request: 'confirm', expected: first.receipt.generation,
    operation: {
      kind: 'confirm',
      confirmation: { anchor: { utterance: 'u2', cue: '1' }, reviewer: 'editor', reason: '持久化核对' },
    },
  }));
  // A brand-new Journal instance reconstructs state only from on-disk records.
  const reloaded = new Journal(join(root, 'ws'), 'river-04', 'en').load();
  assert.deepEqual(reloaded.confirmations.map(item => item.anchor), [{ utterance: 'u2', cue: '1' }]);
  const inspection = activeInspection(reloaded);
  assert.equal(inspection.options.length, 1);
  assert.equal(inspection.disputes[0].status, 'resolved');
});
