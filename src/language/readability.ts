import type { AlignmentGroup } from '../alignment/match.js';
import type { Cue } from '../episode/track.js';
import { finding, type Finding, type FindingCode, type Severity } from './findings.js';
import { type Profile } from './profile.js';
import { Segmenter } from './segment.js';

interface Issue {
  code: FindingCode;
  actual: number;
  limit: number;
  message: string;
  severity: Severity;
  line?: number;
}

function present(cue: Cue, group: AlignmentGroup, issue: Issue): Finding {
  return finding({
    code: issue.code,
    severity: issue.severity,
    scene: group.utterances[0]?.scene ?? null,
    cues: [cue.id],
    utterances: group.utterances.map(line => line.id),
    evidence: {
      actual: issue.actual,
      limit: issue.limit,
      ...(issue.line === undefined ? {} : { line: issue.line }),
    },
    message: issue.message,
  });
}

export class Readability {
  private readonly segmenter: Segmenter;

  constructor(private readonly profile: Profile) {
    this.segmenter = new Segmenter(profile.locale);
  }

  inspect(group: AlignmentGroup): Finding[] {
    return group.cues.flatMap(cue => this.inspectCue(cue).map(issue => present(cue, group, issue)));
  }

  private inspectCue(cue: Cue): Issue[] {
    const result: Issue[] = [];
    const { maxLines, maxColumns, maxCps, minDuration, maxDuration } = this.profile;
    if (cue.lines.length > maxLines) {
      result.push({
        code: 'too_many_lines',
        actual: cue.lines.length,
        limit: maxLines,
        severity: 'block',
        message: '字幕行数超过发行规格',
      });
    }
    let characters = 0;
    for (const [line, raw] of cue.lines.entries()) {
      const value = raw.replace(/<\/?(?:b|i|u)>/gu, '');
      const count = this.segmenter.measure(value);
      characters += count.characters;
      if (count.columns > maxColumns) {
        result.push({
          code: 'line_too_wide',
          actual: count.columns,
          limit: maxColumns,
          severity: 'block',
          line: line + 1,
          message: '字幕行显示宽度超过发行规格',
        });
      }
    }
    const duration = cue.end - cue.start;
    if (characters * 1000 > maxCps * duration) {
      result.push({
        code: 'fast_reading',
        actual: Math.ceil(characters * 10000 / duration) / 10,
        limit: maxCps,
        severity: 'review',
        message: '字幕阅读速度超过当前市场的建议上限',
      });
    }
    if (duration < minDuration) {
      result.push({
        code: 'short_visibility',
        actual: duration,
        limit: minDuration,
        severity: 'review',
        message: '字幕可见时间过短',
      });
    }
    if (duration > maxDuration) {
      result.push({
        code: 'long_visibility',
        actual: duration,
        limit: maxDuration,
        severity: 'review',
        message: '字幕可见时间过长',
      });
    }
    return result;
  }
}
