import assert from 'node:assert/strict';
import test from 'node:test';
import { canonical, identifier, integer, language, sha, text } from '../dist/episode/inputs.js';
import { formatTime, offset, overlapQuality, parseTime } from '../dist/episode/time.js';
import { parseSrt, readAnchors, readScript, readTrack, renderTrack } from '../dist/episode/track.js';
import { readProfile } from '../dist/language/profile.js';
import { parseInput, revision } from '../dist/review/inspection.js';
import { sample } from './support.mjs';

test('SRT normalization handles BOM, CRLF, sparse numbers and inline style', () => {
  const body = '\uFEFF10\r\n00:00:01,500 --> 00:00:03,000\r\n<i>A café</i>\r\n\r\n22\r\n00:00:03,000 --> 00:00:04,500\r\nFine\r\n';
  const cues = parseSrt(body, -500);
  assert.deepEqual(cues, [
    { id: '10', start: 1000, end: 2500, lines: ['<i>A café</i>'] },
    { id: '22', start: 2500, end: 4000, lines: ['Fine'] },
  ]);
  const vtt = renderTrack(cues, 'vtt');
  assert.match(vtt, /^WEBVTT\n\n10\n00:00:01\.000 --> 00:00:02\.500/u);
  assert.deepEqual(parseSrt(vtt.slice(8), 0), cues);
  assert.doesNotMatch(renderTrack(cues, 'srt'), /WEBVTT/u);
});

test('recognized subtitle style may span a line but cannot cross cue boundaries', () => {
  const valid = '1\n00:00:00,000 --> 00:00:01,000\n<i>Hello\nworld</i>';
  const [cue] = parseSrt(valid, 0);
  assert.deepEqual(cue.lines, ['<i>Hello', 'world</i>']);
  const invalid = valid.replace('world</i>', 'world') + '\n\n2\n00:00:02,000 --> 00:00:03,000\nAgain</i>';
  assert.throws(() => parseSrt(invalid, 0), { code: 'subtitle_markup' });
  assert.throws(() => parseSrt(valid.replace('<i>', '<i><b>').replace('</i>', '</i></b>'), 0), {
    code: 'subtitle_markup',
  });
});

test('rejects timestamps outside admissible range even after offset correction', () => {
  assert.throws(() => parseTime('00:00:60,000', '字幕'), { code: 'bad_timestamp' });
  assert.throws(() => parseTime('24:00:00,000', '字幕'), { code: 'bad_timestamp' });
  assert.equal(parseTime('23:59:59.999', '字幕'), 86399999);
  assert.equal(formatTime(86399999, ','), '23:59:59,999');
  assert.throws(() => offset({ start: 100, end: 900 }, -200), { code: 'out_of_range' });
  assert.throws(() => offset({ start: 86399000, end: 86399950 }, 99), { code: 'out_of_range' });
  assert.deepEqual(offset({ start: 100, end: 900 }, -100), { start: 0, end: 800 });
});

test('timeline validation distinguishes adjacency, overlap, backward order and reused IDs', () => {
  const first = '1\n00:00:01,000 --> 00:00:02,000\nOne\n\n';
  const next = '2\n00:00:02,000 --> 00:00:03,000\nTwo';
  assert.equal(parseSrt(first + next, 0).length, 2);
  assert.throws(() => parseSrt(first + next.replace('02,000', '01,999'), 0), { code: 'overlap' });
  assert.throws(() => parseSrt(next + '\n\n' + first, 0), { code: 'overlap' });
  assert.throws(() => parseSrt(first + next.replace(/^2/u, '1'), 0), { code: 'duplicate_id' });
  assert.equal(overlapQuality({ start: 1000, end: 2000 }, { start: 2000, end: 3000 }), 0);
  assert.equal(overlapQuality({ start: 1000, end: 2000 }, { start: 1500, end: 2500 }), 333);
});

test('intake validates the script independently of subtitle order', () => {
  const data = sample().script;
  const result = readScript(data);
  assert.deepEqual(result.utterances.map(row => row.scene), ['dock', 'dock', 'inn', 'inn']);
  data.utterances[3].scene = 'dock';
  assert.throws(() => readScript(data), { code: 'split_scene' });
  data.utterances[3].scene = 'inn';
  data.utterances[1].start = 2550;
  assert.throws(() => readScript(data), { code: 'overlap' });
  data.utterances[1].start = 2650;
  data.utterances[1].debug = false;
  assert.throws(() => readScript(data), { code: 'unknown_field' });
});

test('inputs distinguish text, finite integer and localizable language labels', () => {
  assert.equal(language('en-us', '语言'), 'en-US');
  assert.throws(() => language('bad_locale', '语言'), { code: 'invalid_locale' });
  assert.equal(text('Cafe\u0301', '台词'), 'Café');
  assert.throws(() => text('line\0suffix', '台词'), { code: 'invalid_text' });
  assert.throws(() => text('\ud800', '台词'), { code: 'invalid_text' });
  assert.throws(() => text('   ', '台词'), { code: 'invalid_text' });
  assert.throws(() => integer(4.5, 0, 9, '速率'), { code: 'invalid_integer' });
  assert.throws(() => integer(Infinity, 0, 9, '速率'), { code: 'invalid_integer' });
  assert.throws(() => identifier('../outside', '集号'), { code: 'invalid_id' });
});

test('release locale is checked against track before any inspection', () => {
  const data = sample();
  data.profile.locale = 'en-US';
  assert.throws(() => parseInput(data), { code: 'locale_mismatch' });
  data.track.locale = 'en-us';
  const input = parseInput(data);
  assert.equal(input.profile.locale, 'en-US');
  assert.equal(input.track.locale, 'en-US');
  assert.equal(input.script.locale, 'zh-CN');
});

test('profile applies stable defaults and rejects an inverted duration window', () => {
  const profile = readProfile({ locale: 'fr' });
  assert.equal(profile.minDuration, 650);
  assert.equal(profile.maxDuration, 7000);
  assert.equal(profile.maxLines, 2);
  assert.deepEqual(profile.terms, []);
  assert.throws(() => readProfile({ locale: 'fr', minDuration: 8000 }), { code: 'invalid_integer' });
  assert.throws(() => readTrack({ ...sample().track, format: 'ass' }), { code: 'invalid_choice' });
});

test('anchors are validated independently of the order in which editors list them', () => {
  const left = sample();
  left.anchors.push({ utterance: 'u1', cue: '1' });
  const right = structuredClone(left);
  right.anchors.reverse();
  assert.equal(revision(parseInput(left), null).id, revision(parseInput(right), null).id);
  assert.throws(() => readAnchors([{ utterance: 'u3', cue: '../../foo' }]), { code: 'invalid_id' });
  assert.throws(() => readAnchors([{ utterance: 'u3', cue: '2', precision: 100 }]), { code: 'unknown_field' });
});

test('fingerprints ignore key order while preserving meaningful sequence changes', () => {
  assert.equal(canonical({ y: [1, 2], x: { b: 3, a: true } }), '{"x":{"a":true,"b":3},"y":[1,2]}');
  assert.equal(sha({ y: 12, x: 3 }), sha({ x: 3, y: 12 }));
  assert.notEqual(sha({ phrases: ['a', 'b'] }), sha({ phrases: ['b', 'a'] }));
  const data = sample();
  const original = revision(parseInput(data), null);
  data.track.body = data.track.body.replace('Keep quiet.', 'Speak softly.');
  const next = revision(parseInput(data), original.id);
  assert.equal(next.prior, original.id);
  assert.notEqual(next.id, original.id);
});
