import { DeskError } from '../episode/inputs.js';
import { cueText } from '../episode/track.js';
import type { AlignmentGroup } from '../alignment/match.js';
import { finding, type Finding } from './findings.js';
import type { Profile, Term } from './profile.js';
import { PhraseIndex, Segmenter } from './segment.js';

interface RuleReference {
  term: Term;
  text: string;
  tokens: string[];
}

interface TargetReference extends RuleReference {
  kind: 'allowed' | 'forbidden';
}

export class Dictionary {
  private readonly sources: RuleReference[] = [];
  private readonly targets: TargetReference[] = [];
  private readonly sourceIndex: PhraseIndex;
  private readonly targetIndex: PhraseIndex;
  private readonly source: Segmenter;
  private readonly target: Segmenter;

  constructor(sourceLocale: string, profile: Profile, scenes: ReadonlySet<string>) {
    this.source = new Segmenter(sourceLocale);
    this.target = new Segmenter(profile.locale);
    const scopes = new Map<string, string>();
    for (const term of profile.terms) {
      if (term.scene !== undefined && !scenes.has(term.scene)) {
        throw new DeskError('unknown_scene', '术语 ' + term.id + ' 引用了剧本外的场景');
      }
      for (const text of term.source) {
        const tokens = this.source.phrase(text, term.id);
        const scope = JSON.stringify([term.scene ?? null, tokens]);
        if (scopes.has(scope)) {
          throw new DeskError('term_collision', '同一作用域的术语原文归属不唯一');
        }
        scopes.set(scope, term.id);
        this.sources.push({ term, text, tokens });
      }
      const recognized = new Set<string>();
      for (const kind of ['allowed', 'forbidden'] as const) {
        for (const text of term[kind]) {
          const tokens = this.target.phrase(text, term.id);
          const key = JSON.stringify(tokens);
          if (recognized.has(key)) {
            throw new DeskError('term_collision', '术语 ' + term.id + ' 有重复或矛盾的译法');
          }
          recognized.add(key);
          this.targets.push({ kind, term, text, tokens });
        }
      }
    }
    this.sourceIndex = new PhraseIndex(this.sources.map(ref => ref.tokens));
    this.targetIndex = new PhraseIndex(this.targets.map(ref => ref.tokens));
  }

  private applicable(group: AlignmentGroup): Map<string, Set<string>> {
    const applicable = new Map<string, Set<string>>();
    for (const line of group.utterances) {
      const tokens = this.source.tokens(line.source);
      const best = new Map<string, RuleReference>();
      for (const hit of this.sourceIndex.search(tokens)) {
        const ref = this.sources[hit.phrase]!;
        if (ref.term.scene !== undefined && ref.term.scene !== line.scene) {
          continue;
        }
        const signature = hit.tokenStart + ':' + hit.tokenEnd;
        const previous = best.get(signature);
        if (!previous || ref.term.scene !== undefined) {
          best.set(signature, ref);
        }
      }
      for (const ref of best.values()) {
        const occurrences = applicable.get(ref.term.id) ?? new Set<string>();
        occurrences.add(line.id);
        applicable.set(ref.term.id, occurrences);
      }
    }
    return applicable;
  }

  inspect(group: AlignmentGroup): Finding[] {
    if (!group.cues.length || !group.utterances.length) {
      return [];
    }
    const applicable = this.applicable(group);
    if (!applicable.size) {
      return [];
    }
    const target = new Map<string, { term: Term; allowed: boolean; forbidden: Set<string> }>();
    for (const ref of this.targets) {
      if (applicable.has(ref.term.id) && !target.has(ref.term.id)) {
        target.set(ref.term.id, { term: ref.term, allowed: false, forbidden: new Set() });
      }
    }
    const tokens = this.target.tokens(group.cues.map(cueText).join(' '));
    for (const hit of this.targetIndex.search(tokens)) {
      const ref = this.targets[hit.phrase]!;
      const result = target.get(ref.term.id);
      if (!result) {
        continue;
      }
      if (ref.kind === 'allowed') {
        result.allowed = true;
      } else {
        result.forbidden.add(ref.text);
      }
    }
    const findings: Finding[] = [];
    for (const { term, allowed, forbidden } of target.values()) {
      const input = {
        severity: term.level,
        scene: group.utterances[0]!.scene,
        cues: group.cues.map(cue => cue.id),
        utterances: [...applicable.get(term.id)!],
      };
      if (forbidden.size) {
        findings.push(finding({
          ...input,
          code: 'forbidden_term',
          evidence: { term: term.id, seen: [...forbidden].sort() },
          message: '字幕出现了当前场景不允许的译法',
        }));
      }
      if (!allowed && !forbidden.size) {
        findings.push(finding({
          ...input,
          code: 'missing_term',
          evidence: { term: term.id, expected: term.allowed },
          message: '对齐的字幕中没有找到允许的译法',
        }));
      }
    }
    return findings;
  }
}
