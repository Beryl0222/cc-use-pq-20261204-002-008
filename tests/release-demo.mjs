import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sample } from './support.mjs';

const folder = mkdtempSync(join(tmpdir(), 'caption-release-'));
const root = join(folder, 'workspace');
const exports = join(folder, 'exports');
const scope = [root, 'river-04', 'en'];
const input = sample();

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
  input.track.body = input.track.body.replace('waybell', 'silver bell');
  input.profile.minDuration = 1200;
  const first = apply('editor-import', null, { kind: 'replace', data: input });
  const work = cli('worklist', scope);
  const issue = work.items.find(item => item.issue.code === 'forbidden_term');
  assert.ok(issue);
  assert.deepEqual(issue.issue.cues, ['2', '3']);
  assert.equal(cli('timeline', [...scope, 'inn']).scenes[0].blocks, 1);
  const stopped = apply('release-too-early', first.generation, { kind: 'deliver', format: 'vtt' }, 1);
  assert.equal(stopped.error, 'delivery_blocked');
  input.track.body = input.track.body.replace('the silver bell.\n\n4', 'the waybell.\n\n4');
  const fixed = apply('editor-correction', first.generation, { kind: 'replace', data: input });
  const review = cli('worklist', scope);
  assert.equal(review.items.length, 1);
  assert.equal(review.items[0].issue.code, 'short_visibility');
  const decision = {
    outcome: 'waive',
    finding: review.items[0].issue.id,
    reviewer: 'market-editor',
    reason: '对白很短，已在入点附近核对可读性',
  };
  const reviewed = apply('confirm-short', fixed.generation, { kind: 'decide', decision });
  const release = apply('publish-copy', reviewed.generation, { kind: 'deliver', format: 'vtt' });
  assert.equal(apply('publish-copy', reviewed.generation, { kind: 'deliver', format: 'vtt' }).replay, true);
  const delivered = cli('export', [...scope, release.delivery, exports]);
  const received = cli('verify', [delivered.output]);
  assert.equal(received.cues, 4);
  assert.equal(received.decisions, 1);
  assert.equal(received.manifest.delivery, release.delivery);
  assert.equal(received.manifest.revision, fixed.revision);
  const changes = cli('compare', [...scope, first.revision, fixed.revision]);
  assert.equal(changes.cues.length, 1);
  assert.equal(changes.cues[0].after.id, '3');
  assert.ok(changes.findings.some(change => change.before?.code === 'forbidden_term'));
  console.log(JSON.stringify({ episode: received.manifest.episode, captions: received.cues,
    trackedFindings: received.findings, verifiedDelivery: received.manifest.delivery }));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
