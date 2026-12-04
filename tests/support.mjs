import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../dist/storage/journal.js';
import { readRequest } from '../dist/review/state.js';

export function sample() {
  return JSON.parse(readFileSync(new URL('../fixtures/river-04.json', import.meta.url), 'utf8'));
}

export function temporary(test) {
  const folder = mkdtempSync(join(tmpdir(), 'captions-'));
  test.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

export function desk(test) {
  const root = temporary(test);
  const store = new Journal(join(root, 'workspace'), 'river-04', 'en', true);
  return { root, store };
}

export function submit(store, request, operation) {
  return store.commit(readRequest({ request, expected: store.load().generation, operation }));
}

export function importTrack(store, data = sample(), request = 'import') {
  return submit(store, request, { kind: 'replace', data });
}

export function waive(store, finding, request = 'waive') {
  return submit(store, request, {
    kind: 'decide',
    decision: { finding, outcome: 'waive', reviewer: 'translator', reason: '口播字幕保持预告片的既定措辞' },
  });
}
