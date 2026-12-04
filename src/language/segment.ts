import { DeskError } from '../episode/inputs.js';

const eastAsian = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u;
const fullWidth = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6]/u;
const spaces = /^\p{White_Space}+$/u;
const invisible = /^[\p{M}\p{Cf}]+$/u;

export class Segmenter {
  private readonly words: Intl.Segmenter;
  private readonly graphemes: Intl.Segmenter;

  constructor(readonly locale: string) {
    this.words = new Intl.Segmenter(locale, { granularity: 'word' });
    this.graphemes = new Intl.Segmenter(locale, { granularity: 'grapheme' });
  }

  clusters(value: string): string[] {
    return Array.from(this.graphemes.segment(value), item => item.segment);
  }

  tokens(value: string): string[] {
    const normalized = value.normalize('NFKC').toLocaleLowerCase(this.locale);
    const result: string[] = [];
    for (const entry of this.words.segment(normalized)) {
      if (!entry.isWordLike) {
        continue;
      }
      if (eastAsian.test(entry.segment)) {
        result.push(...this.clusters(entry.segment));
      } else {
        result.push(entry.segment);
      }
    }
    return result;
  }

  phrase(value: string, label: string): string[] {
    const tokens = this.tokens(value);
    if (!tokens.length) {
      throw new DeskError('empty_phrase', label + ' 没有可匹配的词');
    }
    return tokens;
  }

  measure(value: string): { columns: number; characters: number } {
    let columns = 0;
    let characters = 0;
    for (const cluster of this.clusters(value)) {
      if (invisible.test(cluster)) {
        continue;
      }
      columns += eastAsian.test(cluster) || fullWidth.test(cluster) || /\p{Regional_Indicator}/u.test(cluster) ? 2 : 1;
      if (!spaces.test(cluster)) {
        characters++;
      }
    }
    return { columns, characters };
  }
}

export interface SearchHit {
  phrase: number;
  tokenStart: number;
  tokenEnd: number;
}

interface Trie {
  next: Map<string, Trie>;
  terminal: number[];
}

export class PhraseIndex {
  private readonly trie: Trie = { next: new Map(), terminal: [] };

  constructor(phrases: readonly (readonly string[])[]) {
    phrases.forEach((tokens, phrase) => {
      let node = this.trie;
      for (const token of tokens) {
        let child = node.next.get(token);
        if (!child) {
          child = { next: new Map(), terminal: [] };
          node.next.set(token, child);
        }
        node = child;
      }
      node.terminal.push(phrase);
    });
  }

  search(tokens: readonly string[]): SearchHit[] {
    const hits: SearchHit[] = [];
    for (const [start, token] of tokens.entries()) {
      let node = this.trie.next.get(token);
      let end = start + 1;
      while (node) {
        for (const phrase of node.terminal) {
          hits.push({ phrase, tokenStart: start, tokenEnd: end });
        }
        if (end === tokens.length) {
          break;
        }
        node = node.next.get(tokens[end]!);
        end++;
      }
    }
    return hits;
  }
}
