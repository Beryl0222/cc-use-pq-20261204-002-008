import { choice, exactKeys, fields, identifier, integer, list } from '../episode/inputs.js';
import type { Finding, FindingCode, Severity } from '../language/findings.js';
import { activeInspection, current, type Decision, type DeskState } from './state.js';
import type { FindingSupportRow } from './dispute.js';

export const FINDING_CODES = [
  'missing_cue', 'unmatched_cue', 'weak_alignment', 'too_many_lines', 'line_too_wide',
  'fast_reading', 'short_visibility', 'long_visibility', 'missing_term', 'forbidden_term',
] as const satisfies readonly FindingCode[];

type Status = 'open' | 'waived';

export interface WorkFilter {
  scene?: string;
  cue?: string;
  statuses: Status[];
  levels: Severity[];
  codes: FindingCode[];
  limit: number;
  offset: number;
}

export function readFilters(value: unknown): WorkFilter {
  const data = fields(value, '审核筛选条件');
  exactKeys(data, ['scene', 'cue', 'statuses', 'levels', 'codes', 'offset', 'limit'], '审核筛选条件');
  const statuses = list(data.statuses ?? ['open', 'waived'], '处理状态', 2, 1)
    .map(value => choice<Status>(value, ['open', 'waived'], '处理状态'));
  const levels = list(data.levels ?? ['block', 'review'], '问题级别', 2, 1)
    .map(value => choice<Severity>(value, ['block', 'review'], '问题级别'));
  const codes = list(data.codes ?? [...FINDING_CODES], '问题类型', FINDING_CODES.length, 1)
    .map(value => choice(value, FINDING_CODES, '问题类型'));
  return {
    statuses,
    levels,
    codes,
    offset: integer(data.offset ?? 0, 0, 100000, '偏移'),
    limit: integer(data.limit ?? 50, 1, 1000, '页大小'),
    ...(data.scene === undefined ? {} : { scene: identifier(data.scene, '场景') }),
    ...(data.cue === undefined ? {} : { cue: identifier(data.cue, '字幕编号') }),
  };
}

export interface WorkItem {
  issue: Finding;
  status: Status;
  decision: Decision | null;
  support: FindingSupportRow['support'];
  dispute: string | null;
  disputeStatus: 'open' | 'resolved' | 'conflicting' | null;
  cueText: string[][];
  original: string[];
  time: number | null;
}

export interface DisputeItem {
  id: string;
  status: 'open' | 'resolved' | 'conflicting';
  utterances: string[];
  cues: string[];
  options: string[];
  conditionalFindings: string[];
}

export interface Worklist {
  generation: string | null;
  revision: string;
  open: number;
  waived: number;
  selected: number;
  next: number | null;
  stableBlockers: number;
  openDisputes: number;
  disputes: DisputeItem[];
  confirmationStatus: ReturnType<typeof activeInspection>['confirmationStatus'];
  sceneCounts: { scene: string | null; open: number; waived: number }[];
  items: WorkItem[];
}

export function worklist(state: DeskState, filter: WorkFilter): Worklist {
  const revision = current(state);
  const inspection = activeInspection(state);
  const decisions = new Map(state.decisions.map(value => [value.finding, value]));
  const lines = new Map(revision.input.script.utterances.map(value => [value.id, value]));
  const cues = new Map(revision.input.track.cues.map(value => [value.id, value]));
  const supportById = new Map(inspection.support.map(row => [row.id, row]));
  const disputeById = new Map(inspection.disputes.map(region => [region.id, region]));
  const sceneCounts = new Map<string | null, { scene: string | null; open: number; waived: number }>();
  const selected: WorkItem[] = [];
  let open = 0;
  let waived = 0;
  for (const issue of inspection.findings) {
    const decision = decisions.get(issue.id) ?? null;
    const status = decision?.outcome === 'waive' ? 'waived' : 'open';
    const tally = sceneCounts.get(issue.scene) ?? { scene: issue.scene, open: 0, waived: 0 };
    tally[status]++;
    sceneCounts.set(issue.scene, tally);
    if (status === 'open') {
      open++;
    } else {
      waived++;
    }
    if ((filter.scene !== undefined && issue.scene !== filter.scene)
        || (filter.cue !== undefined && !issue.cues.includes(filter.cue))
        || !filter.levels.includes(issue.severity) || !filter.statuses.includes(status)
        || !filter.codes.includes(issue.code)) {
      continue;
    }
    const subtitle = issue.cues.map(id => cues.get(id)!);
    const original = issue.utterances.map(id => lines.get(id)!);
    const support = supportById.get(issue.id);
    const dispute = support?.dispute ?? null;
    selected.push({
      issue,
      status,
      decision,
      support: support?.support ?? 'stable',
      dispute,
      disputeStatus: dispute ? (disputeById.get(dispute)?.status ?? null) : null,
      cueText: subtitle.map(cue => cue.lines),
      original: original.map(line => line.source),
      time: subtitle[0]?.start ?? original[0]?.start ?? null,
    });
  }
  selected.sort((a, b) => (a.time ?? Infinity) - (b.time ?? Infinity)
    || a.issue.severity.localeCompare(b.issue.severity, 'en')
    || a.issue.id.localeCompare(b.issue.id, 'en'));
  const boundary = filter.offset + filter.limit;
  const conditionalByDispute = new Map<string, Set<string>>();
  for (const row of inspection.support) {
    if (row.support === 'conditional' && row.dispute) {
      const set = conditionalByDispute.get(row.dispute) ?? new Set<string>();
      set.add(row.id);
      conditionalByDispute.set(row.dispute, set);
    }
  }
  const disputes: DisputeItem[] = inspection.disputes.map(region => ({
    id: region.id,
    status: region.status,
    utterances: region.utterances,
    cues: region.cues,
    options: region.options,
    conditionalFindings: [...(conditionalByDispute.get(region.id) ?? [])].sort(),
  }));
  return {
    generation: state.generation,
    revision: revision.id,
    open,
    waived,
    selected: selected.length,
    next: selected.length > boundary ? boundary : null,
    stableBlockers: inspection.stats.stableBlockers,
    openDisputes: inspection.stats.openDisputes,
    disputes,
    confirmationStatus: inspection.confirmationStatus,
    sceneCounts: [...sceneCounts.values()],
    items: selected.slice(filter.offset, boundary),
  };
}
