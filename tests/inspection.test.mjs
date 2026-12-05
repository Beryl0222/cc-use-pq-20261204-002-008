import assert from 'node:assert/strict';
import test from 'node:test';
import { align } from '../dist/alignment/match.js';
import { inspect, parseInput } from '../dist/review/inspection.js';
import { PhraseIndex, Segmenter } from '../dist/language/segment.js';
import { WrapAdvisor } from '../dist/language/wrap.js';
import { sample } from './support.mjs';

test('alignment, scoped dictionary and readability cooperate on the edited episode', () => {
  const result = inspect(parseInput(sample()));
  assert.deepEqual(result.alignment.map(row => [row.utterances, row.cues, row.anchored]), [
    [['u1', 'u2'], ['1'], false],
    [['u3'], ['2', '3'], false],
    [['u4'], ['4'], true],
  ]);
  assert.deepEqual(result.stats, {
    utterances: 4,
    cues: 4,
    matchedUtterances: 4,
    matchedCues: 4,
    anchors: 1,
    blocking: 0,
    reviewing: 0,
    unionBlockers: 0,
    unionReviews: 0,
    stableBlockers: 0,
    conditionalFindings: 0,
    openDisputes: 0,
  });
  assert.deepEqual(result.findings, []);
  assert.equal(result.options.length >= 1, true);
  assert.equal(result.primary, result.options[0].id);
});

test('the same translation accepted at the dock blocks delivery inside the inn', () => {
  const source = sample();
  source.track.body = source.track.body.replace('the waybell.', 'the silver bell.');
  const report = inspect(parseInput(source));
  const term = report.findings.find(row => row.code === 'forbidden_term');
  assert.ok(term);
  assert.equal(term.severity, 'block');
  assert.deepEqual(term.cues, ['2', '3']);
  assert.deepEqual(term.utterances, ['u3']);
  assert.deepEqual(term.evidence, { term: 'inn-signal', seen: ['silver bell'] });
  assert.equal(report.findings.some(row => row.scene === 'dock'), false);
});

test('a translation spanning adjacent subtitles is treated as one phrase in the matched line', () => {
  const data = sample();
  data.profile.terms[1].allowed = ['signal bell'];
  data.track.body = data.track.body.replace('The inn uses', 'Use the signal').replace('the waybell.', 'bell.');
  const report = inspect(parseInput(data));
  assert.deepEqual(report.findings, []);
  assert.equal(report.alignment.find(row => row.utterances.includes('u3')).cues.length, 2);
});

test('a nearby cue cannot absorb a line spoken by a different person', () => {
  const data = sample();
  data.script.utterances[1].speaker = 'guard';
  const input = parseInput(data);
  const groups = align(input.script.utterances, input.track.cues, input.anchors, input.profile.maxAnchorDrift);
  assert.equal(groups.some(group => group.utterances.length > 1), false);
  const report = inspect(input);
  const missing = report.findings.filter(row => row.code === 'missing_cue');
  assert.equal(missing.length, 1);
  assert.deepEqual(missing[0].utterances, ['u2']);
  assert.deepEqual(missing[0].cues, []);
});

test('non-monotone, repeated and stale anchors are reported explicitly', () => {
  const data = sample();
  data.profile.maxAnchorDrift = 10000;
  data.anchors = [{ utterance: 'u1', cue: '3' }, { utterance: 'u3', cue: '2' }];
  assert.throws(() => inspect(parseInput(data)), { code: 'anchor_order' });
  data.anchors[1].cue = '3';
  assert.throws(() => inspect(parseInput(data)), { code: 'duplicate_id' });
  data.anchors = [{ utterance: 'u9', cue: '4' }];
  assert.throws(() => inspect(parseInput(data)), { code: 'anchor_reference' });
  data.anchors = [{ utterance: 'u1', cue: '4' }];
  data.profile.maxAnchorDrift = 500;
  assert.throws(() => inspect(parseInput(data)), { code: 'anchor_drift' });
});

test('coverage threshold does not turn a confirmed anchor into an automatic warning', () => {
  const data = sample();
  data.profile.minAlignment = 990;
  data.track.body = data.track.body.replace('00:00:09,200', '00:00:09,500');
  const report = inspect(parseInput(data));
  const final = report.alignment.find(row => row.cues.includes('4'));
  assert.equal(final.anchored, true);
  assert.ok(final.quality < 990);
  assert.equal(report.findings.some(row => row.cues.includes('4') && row.code === 'weak_alignment'), false);
});

test('language segmenter distinguishes Latin word boundaries, East Asian text and visual widths', () => {
  const locale = new Segmenter('en');
  const tokens = locale.tokens('ＢＥＬＬ bells, silver bell.');
  const hits = new PhraseIndex([['bell'], ['silver', 'bell']]).search(tokens);
  assert.deepEqual(tokens, ['bell', 'bells', 'silver', 'bell']);
  assert.deepEqual(hits.map(hit => [hit.phrase, hit.tokenStart, hit.tokenEnd]), [
    [0, 0, 1],
    [1, 2, 4],
    [0, 3, 4],
  ]);
  assert.deepEqual(locale.measure('e\u0301 𠮷👩‍🔬🇨🇳'), { characters: 4, columns: 8 });
  assert.deepEqual(new Segmenter('zh').tokens('客栈的银铃'), ['客', '栈', '的', '银', '铃']);
});

test('conflicting normalized translations and unknown term scopes stop the import', () => {
  const data = sample();
  data.profile.terms[1].scene = 'other';
  assert.throws(() => inspect(parseInput(data)), { code: 'unknown_scene' });
  data.profile.terms[1].scene = 'inn';
  data.profile.terms[1].forbidden.push('ＷＡＹＢＥＬＬ');
  assert.throws(() => inspect(parseInput(data)), { code: 'term_collision' });
  data.profile.terms[1].forbidden.pop();
  data.profile.terms[1].source = ['!'];
  assert.throws(() => inspect(parseInput(data)), { code: 'empty_phrase' });
});

test('line limits and speed produce different severity and evidence in the same cue', () => {
  const data = sample();
  data.profile.maxColumns = 14;
  data.profile.maxCps = 6;
  const report = inspect(parseInput(data));
  const over = report.findings.find(row => row.code === 'line_too_wide' && row.cues.includes('1'));
  assert.equal(over.evidence.line, 1);
  assert.equal(over.evidence.limit, 14);
  assert.equal(over.severity, 'block');
  const speed = report.findings.find(row => row.code === 'fast_reading' && row.cues.includes('1'));
  assert.equal(speed.severity, 'review');
  assert.ok(speed.evidence.actual > 6);
  assert.notEqual(over.id, speed.id);
});

test('wrap advice keeps tokens, respects line boundaries and preserves styled cues', () => {
  const profile = parseInput(sample()).profile;
  const advisor = new WrapAdvisor({ ...profile, maxColumns: 11 });
  const cue = { id: '9', start: 1000, end: 2000, lines: ['Wait at the inn'] };
  const result = advisor.suggest(cue);
  assert.equal(result.reason, 'wrapped');
  assert.equal(result.proposed.join(' '), cue.lines[0]);
  assert.ok(result.proposed.every(line => line.length <= 11));
  const longWord = advisor.suggest({ ...cue, lines: ['abcdefghijklm'] });
  assert.equal(longWord.reason, 'cannot_wrap');
  const styled = advisor.suggest({ ...cue, lines: ['<i>Wait at the inn</i>'] });
  assert.equal(styled.reason, 'styled');
  const chinese = advisor.suggest({ ...cue, lines: ['他说：“小心门外！”'] });
  assert.equal(chinese.reason, 'wrapped');
  assert.ok(chinese.proposed.every(line => !/^[”！”]/u.test(line)));
});
