import {
  choice, exactKeys, fields, identifier, integer, language, list, text, unique,
} from '../episode/inputs.js';

export interface Term {
  id: string;
  scene?: string;
  source: string[];
  allowed: string[];
  forbidden: string[];
  level: 'block' | 'review';
}

export interface Profile {
  locale: string;
  maxLines: number;
  maxColumns: number;
  maxCps: number;
  minDuration: number;
  maxDuration: number;
  maxAnchorDrift: number;
  minAlignment: number;
  alignmentBand: number;
  terms: Term[];
}

export const PROFILE_DEFAULTS = {
  maxLines: 2,
  maxColumns: 34,
  maxCps: 17,
  minDuration: 650,
  maxDuration: 7000,
  maxAnchorDrift: 1500,
  minAlignment: 400,
  alignmentBand: 200,
} as const;

function phrases(value: unknown, label: string, minimum = 0): string[] {
  const values = list(value, label, 30, minimum).map(item => text(item, label, 120));
  unique(values, phrase => phrase.toLocaleLowerCase(), label);
  return values;
}

export function readProfile(input: unknown): Profile {
  const value = fields(input, '发行配置');
  exactKeys(value, ['locale', 'terms', ...Object.keys(PROFILE_DEFAULTS)], '发行配置');
  const terms = list(value.terms ?? [], '术语表', 250).map((item, index): Term => {
    const label = '术语 ' + (index + 1);
    const row = fields(item, label);
    exactKeys(row, ['id', 'scene', 'source', 'allowed', 'forbidden', 'level'], label);
    return {
      id: identifier(row.id, label + ' ID'),
      ...(row.scene === undefined ? {} : { scene: identifier(row.scene, label + ' 场景') }),
      source: phrases(row.source, label + ' 原文', 1),
      allowed: phrases(row.allowed, label + ' 译文', 1),
      forbidden: phrases(row.forbidden ?? [], label + ' 禁用译文'),
      level: choice(row.level ?? 'review', ['block', 'review'], label + ' 级别'),
    };
  });
  unique(terms, rule => rule.id, '术语表');
  const get = (key: keyof typeof PROFILE_DEFAULTS, minimum: number, maximum: number): number => {
    return integer(value[key] ?? PROFILE_DEFAULTS[key], minimum, maximum, key);
  };
  const minDuration = get('minDuration', 1, 10000);
  return {
    locale: language(value.locale, '发行语种'),
    maxLines: get('maxLines', 1, 8),
    maxColumns: get('maxColumns', 4, 120),
    maxCps: get('maxCps', 1, 80),
    minDuration,
    maxDuration: get('maxDuration', minDuration, 30000),
    maxAnchorDrift: get('maxAnchorDrift', 0, 10000),
    minAlignment: get('minAlignment', 0, 1000),
    alignmentBand: get('alignmentBand', 0, 2000),
    terms,
  };
}
