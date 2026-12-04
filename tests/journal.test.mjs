import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bundle, materialize } from '../dist/delivery/bundle.js';
import { verifyBundle } from '../dist/delivery/verify.js';
import { compare } from '../dist/review/compare.js';
import { current, readRequest, unresolved } from '../dist/review/state.js';
import { timeline } from '../dist/review/timeline.js';
import { readFilters, worklist } from '../dist/review/worklist.js';
import { Journal } from '../dist/storage/journal.js';
import { desk, importTrack, sample, submit, waive } from './support.mjs';

test('fresh process replays from disk and reuses the exact receipt for a retry', t => {
  const { root, store } = desk(t);
  const request = readRequest({ request: 'initial', expected: null, operation: { kind: 'replace', data: sample() } });
  const first = store.commit(request);
  const reopened = new Journal(join(root, 'workspace'), 'river-04', 'en');
  assert.equal(current(reopened.load()).id, first.receipt.revision);
  const replay = reopened.commit(request);
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.receipt, first.receipt);
  const changed = structuredClone(request);
  changed.operation.data.track.body = changed.operation.data.track.body.replace('quiet', 'still');
  assert.throws(() => reopened.commit(changed), { code: 'reused_request' });
  assert.equal(reopened.load().receipts.length, 1);
});

test('invalid replacements neither publish a revision nor consume their request ID', t => {
  const { store } = desk(t);
  const initial = importTrack(store);
  const invalid = sample();
  invalid.script.episode = 'other';
  assert.throws(() => importTrack(store, invalid, 'correction'), { code: 'desk_mismatch' });
  assert.equal(store.load().generation, initial.receipt.generation);
  assert.equal(store.load().receipts.length, 1);
  const corrected = sample();
  corrected.track.body = corrected.track.body.replace('quiet', 'still');
  const result = importTrack(store, corrected, 'correction');
  assert.equal(result.state.revisions[1].prior, initial.receipt.revision);
  assert.equal(result.state.receipts.length, 2);
});

test('unchanged import retains its decisions while changed source resets the current review', t => {
  const { store } = desk(t);
  const input = sample();
  input.profile.maxCps = 8;
  const initial = importTrack(store, input);
  const selected = current(initial.state).inspection.findings.find(row => row.code === 'fast_reading');
  assert.ok(selected);
  const approved = waive(store, selected.id);
  assert.equal(approved.state.decisions.length, 1);
  const repeated = importTrack(store, structuredClone(input), 'repeat');
  assert.equal(repeated.receipt.revision, initial.receipt.revision);
  assert.notEqual(repeated.receipt.generation, approved.receipt.generation);
  assert.equal(repeated.state.decisions[0].finding, selected.id);
  input.track.body = input.track.body.replace('quiet', 'still');
  const edited = importTrack(store, input, 'edited');
  assert.deepEqual(edited.state.decisions, []);
  assert.notEqual(edited.receipt.revision, initial.receipt.revision);
  assert.equal(edited.state.revisions[1].prior, initial.receipt.revision);
  assert.equal(edited.state.receipts.length, 4);
});

test('a stale review cannot waive a finding of identical ID on a newer revision', t => {
  const { store } = desk(t);
  const input = sample();
  input.profile.maxCps = 7;
  const first = importTrack(store, input);
  const issue = current(first.state).inspection.findings.find(row => row.code === 'fast_reading');
  const stale = readRequest({
    request: 'offline-review',
    expected: first.receipt.generation,
    operation: {
      kind: 'decide',
      decision: { finding: issue.id, outcome: 'waive', reviewer: 'old', reason: '已听原声' },
    },
  });
  input.track.body = input.track.body.replace('quiet', 'still');
  const newState = importTrack(store, input, 'edited').state;
  assert.ok(current(newState).inspection.findings.some(row => row.id === issue.id));
  assert.throws(() => store.commit(stale), { code: 'stale_version' });
  assert.equal(unresolved(store.load()).includes(issue.id), true);
  assert.ok(waive(store, issue.id, 'new-review').receipt.generation);
});

test('hard lexical blockers cannot be waived and stop all formats from being committed', t => {
  const { store } = desk(t);
  const input = sample();
  input.track.body = input.track.body.replace('waybell', 'silver bell');
  const initial = importTrack(store, input);
  const [issue] = current(initial.state).inspection.findings;
  assert.equal(issue.code, 'forbidden_term');
  assert.throws(() => waive(store, issue.id), { code: 'finding_blocking' });
  for (const format of ['vtt', 'srt']) {
    assert.throws(() => submit(store, format, { kind: 'deliver', format }), { code: 'delivery_blocked' });
  }
  assert.equal(store.load().deliveries.length, 0);
  assert.equal(store.load().generation, initial.receipt.generation);
});

test('waivers, reopen and a historical delivery stay bound to their original generation', t => {
  const { store } = desk(t);
  const input = sample();
  input.profile.minDuration = 1200;
  const initial = importTrack(store, input);
  const [issue] = current(initial.state).inspection.findings;
  assert.equal(issue.code, 'short_visibility');
  waive(store, issue.id);
  assert.deepEqual(unresolved(store.load()), []);
  const first = submit(store, 'issue', { kind: 'deliver', format: 'srt' });
  const saved = bundle(first.state, first.receipt.delivery);
  submit(store, 'reopen', {
    kind: 'decide',
    decision: { finding: issue.id, outcome: 'reopen', reviewer: 'editor', reason: '以最新发行标准复查' },
  });
  assert.deepEqual(unresolved(store.load()), [issue.id]);
  assert.throws(() => submit(store, 'second', { kind: 'deliver', format: 'srt' }), { code: 'delivery_blocked' });
  assert.deepEqual(bundle(store.load(), saved.release.id).files, saved.files);
});

test('worklist and scene timeline present the same unresolved issue after a scoped review', t => {
  const { store } = desk(t);
  const input = sample();
  input.profile.maxCps = 8;
  const initial = importTrack(store, input);
  const issues = current(initial.state).inspection.findings.filter(row => row.code === 'fast_reading');
  assert.ok(issues.length > 1);
  waive(store, issues.find(row => row.scene === 'dock').id);
  const state = store.load();
  const page = worklist(state, readFilters({ statuses: ['open'], codes: ['fast_reading'], limit: 1 }));
  const accepted = worklist(state, readFilters({ statuses: ['waived'], scene: 'dock' }));
  assert.equal(accepted.items.length, 1);
  assert.equal(accepted.items[0].decision.reviewer, 'translator');
  assert.ok(accepted.items[0].original.length);
  assert.equal(page.items[0].status, 'open');
  const { scenes } = timeline(state);
  assert.equal(scenes[0].scene, 'dock');
  assert.equal(scenes[0].distinctCues, 1);
  assert.equal(scenes[0].dialogueMillis, scenes[0].coveredMillis);
  assert.equal(scenes[0].openIssues, 0);
  assert.equal(scenes[1].openIssues, page.selected);
  assert.equal(timeline(state, 'inn').scenes.length, 1);
});

test('revision diff separates retiming, wording and changes to editorial profile', t => {
  const { store } = desk(t);
  const first = importTrack(store);
  const input = sample();
  input.track.body = input.track.body.replace('Keep quiet.', 'Speak softly.');
  input.profile.maxColumns = 25;
  input.track.timeOffset = 60;
  const edited = importTrack(store, input, 'edited');
  const report = compare(store.load(), first.receipt.revision, edited.receipt.revision);
  assert.equal(report.utterances.length, 0);
  assert.equal(report.cues.length, 4);
  assert.equal(report.profileChanged, true);
  assert.equal(report.timingChanged, true);
  assert.equal(report.anchorsChanged, false);
  assert.ok(report.cues.every(value => value.kind === 'changed'));
  const last = report.cues.find(value => value.id === '4');
  assert.deepEqual(last.after.lines, ['Speak softly.']);
  assert.equal(last.after.start, last.before.start + 60);
});

function child(args) {
  return new Promise((resolve, reject) => {
    const worker = spawn(process.execPath, ['dist/cli.js', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    worker.stdout.on('data', chunk => { out += chunk.toString(); });
    worker.stderr.on('data', chunk => { err += chunk.toString(); });
    worker.once('error', reject);
    worker.once('close', code => resolve({ code, body: JSON.parse(code === 0 ? out : err) }));
  });
}

test('concurrent editors sharing an expected generation yield one durable winner', async t => {
  const { root, store } = desk(t);
  const initial = importTrack(store);
  const parent = initial.receipt.generation;
  const inputs = [
    ['edit-a', 'Stay quiet.'],
    ['edit-b', 'Do not speak.'],
  ].map(([request, sentence]) => {
    const data = sample();
    data.track.body = data.track.body.replace('Keep quiet.', sentence);
    const file = join(root, request + '.json');
    writeFileSync(file, JSON.stringify({ request, expected: parent, operation: { kind: 'replace', data } }));
    return file;
  });
  const results = await Promise.all(inputs.map(file => child(['apply', join(root, 'workspace'), 'river-04', 'en', file])));
  const winner = results.find(item => item.code === 0);
  const loser = results.find(item => item.code === 1);
  assert.ok(winner);
  assert.equal(loser.body.error, 'stale_version');
  const final = store.load();
  assert.equal(final.receipts.length, 2);
  assert.equal(final.revisions.length, 2);
  assert.equal(final.generation, winner.body.generation);
  assert.equal(current(final).prior, initial.receipt.revision);
});

test('a staged crash file is ignored while a corrupt published record fails closed', t => {
  const { root, store } = desk(t);
  const first = importTrack(store);
  const records = join(root, 'workspace', 'river-04', 'en', 'records');
  writeFileSync(join(records, '.pending-stopped'), '{"content":');
  assert.equal(store.load().generation, first.receipt.generation);
  const file = join(records, 'first.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(record.content.revision, first.receipt.revision);
  record.content.decisions = [{}];
  writeFileSync(file, JSON.stringify(record));
  assert.throws(() => store.load(), { code: 'journal_corrupt' });
});

test('publishing into an occupied directory preserves existing material and can retry elsewhere', t => {
  const { root, store } = desk(t);
  importTrack(store);
  const delivered = submit(store, 'issue', { kind: 'deliver', format: 'vtt' });
  const artifact = bundle(delivered.state, delivered.receipt.delivery);
  const out = join(root, 'exports');
  mkdirSync(join(out, artifact.release.id), { recursive: true });
  writeFileSync(join(out, artifact.release.id, 'manifest.json'), '{}');
  assert.throws(() => materialize(out, artifact), { code: 'delivery_exists' });
  assert.equal(readFileSync(join(out, artifact.release.id, 'manifest.json'), 'utf8'), '{}');
  assert.deepEqual(readdirSync(out), [artifact.release.id]);
  const path = materialize(join(root, 'retry'), artifact);
  const verified = verifyBundle(path);
  assert.equal(verified.manifest.revision, delivered.receipt.revision);
  assert.equal(verified.cues, 4);
  assert.equal(materialize(join(root, 'retry'), artifact), path);
  assert.throws(() => verifyBundle(path, '0'.repeat(64)), { code: 'release_manifest_hash' });
});

test('verification rejects byte changes and extra files at the receiving end', t => {
  const { root, store } = desk(t);
  importTrack(store);
  const delivered = submit(store, 'issue', { kind: 'deliver', format: 'srt' });
  const artifact = bundle(delivered.state, delivered.receipt.delivery);
  const path = materialize(join(root, 'exports'), artifact);
  const file = join(path, 'subtitles.srt');
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, original.replace('Keep', 'Stay'));
  assert.throws(() => verifyBundle(path), { code: 'release_file_hash' });
  writeFileSync(file, original);
  writeFileSync(join(path, 'extra.txt'), 'untracked');
  assert.throws(() => verifyBundle(path), { code: 'release_contents' });
});
