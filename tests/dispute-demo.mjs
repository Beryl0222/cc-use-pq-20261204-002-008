import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const folder = mkdtempSync(join(tmpdir(), 'caption-dispute-'));
const root = join(folder, 'workspace');
const scope = [root, 'river-04', 'en'];

// Three close monologue lines versus two cues: two near-optimal alignments.
// u2 carries the proper noun; cue 1 has the approved term, cue 2 does not.
const data = {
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
};

function cli(command, args, status = 0) {
  const result = spawnSync(process.execPath, ['dist/cli.js', command, ...args], { encoding: 'utf8' });
  assert.equal(result.status, status, result.stderr);
  return JSON.parse(status === 0 ? result.stdout : result.stderr);
}

function apply(request, expected, operation, status = 0) {
  const file = join(folder, request + '.json');
  writeFileSync(file, JSON.stringify({ request, expected, operation }));
  return cli('apply', [...scope, file], status);
}

try {
  const imported = apply('import', null, { kind: 'replace', data });

  // The dispute is visible up front and blocks an early release.
  const disputes = cli('disputes', scope);
  assert.equal(disputes.disputes.length, 1);
  assert.equal(disputes.disputes[0].status, 'open');
  const conditional = disputes.support.find(row => row.code === 'missing_term');
  assert.equal(conditional.support, 'conditional');
  assert.equal(apply('too-early', imported.generation, { kind: 'deliver', format: 'vtt' }, 1).error, 'delivery_blocked');

  // Confirming the correspondence that keeps the term inside cue 1 settles it.
  const confirmed = apply('confirm-term-side', imported.generation, {
    kind: 'confirm',
    confirmation: { anchor: { utterance: 'u2', cue: '1' }, reviewer: 'market-editor', reason: '已按停顿确认' },
  });
  const after = cli('disputes', scope);
  assert.equal(after.disputes.every(region => region.status === 'resolved'), true);
  assert.equal(after.stats.openDisputes, 0);
  assert.equal(after.findings.length, 0);

  const release = apply('publish', confirmed.generation, { kind: 'deliver', format: 'vtt' });
  const exports = join(folder, 'exports');
  const delivered = cli('export', [...scope, release.delivery, exports]);
  const received = cli('verify', [delivered.output]);
  assert.equal(received.cues, 2);

  // A supplier retiming can invalidate the old confirmation without crashing the desk.
  const retimed = structuredClone(data);
  retimed.track.body = '1\n00:00:01,000 --> 00:00:01,600\nTake the silver bell now.\n\n2\n00:00:01,600 --> 00:00:04,000\nStay alert everyone.\n';
  const revised = apply('retime', release.generation, { kind: 'replace', data: retimed });
  const refreshed = cli('disputes', scope);
  assert.ok(refreshed.confirmationStatus.some(row => row.state === 'stale'));
  writeFileSync(join(folder, 'confirmations.json'), JSON.stringify({
    confirmations: [{ utterance: 'u2', cue: '1' }],
  }));
  const report = cli('compare', [...scope, imported.revision, revised.revision, join(folder, 'confirmations.json')]);
  assert.equal(report.confirmations[0].stillApplies, false);
  console.log(JSON.stringify({
    disputes: after.disputes.map(region => region.status),
    verifiedDelivery: received.manifest.delivery,
    staleAfterRetime: refreshed.confirmationStatus.map(row => row.state),
  }));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
