import {
  DeskError, choice, exactKeys, fields, identifier, sha, text,
} from '../episode/inputs.js';
import { parseInput, revision, type Revision } from './inspection.js';

export interface Decision {
  finding: string;
  outcome: 'waive' | 'reopen';
  reviewer: string;
  reason: string;
}

export interface Request {
  request: string;
  expected: string | null;
  operation: Operation;
}

export type Operation =
  | { kind: 'replace'; data: unknown }
  | { kind: 'decide'; decision: Decision }
  | { kind: 'deliver'; format: 'srt' | 'vtt' };

export interface Receipt {
  request: string;
  digest: string;
  generation: string;
  revision: string;
  kind: Operation['kind'];
  delivery?: string;
}

export interface Delivery {
  id: string;
  revision: string;
  format: 'srt' | 'vtt';
  decisions: Decision[];
  request: string;
}

export interface DeskState {
  schema: 1;
  episode: string;
  locale: string;
  generation: string | null;
  revisions: Revision[];
  decisions: Decision[];
  deliveries: Delivery[];
  receipts: Receipt[];
}

export function emptyState(episode: string, locale: string): DeskState {
  return {
    schema: 1,
    episode,
    locale,
    generation: null,
    revisions: [],
    decisions: [],
    deliveries: [],
    receipts: [],
  };
}

function hexdigest(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new DeskError('invalid_fingerprint', label + ' 需要完整的 SHA-256');
  }
  return value;
}

export function readRequest(value: unknown): Request {
  const row = fields(value, '请求');
  exactKeys(row, ['request', 'expected', 'operation'], '请求');
  const request = identifier(row.request, '请求标识');
  const expected = row.expected === null ? null : hexdigest(row.expected, '预期版本');
  const operation = fields(row.operation, '动作');
  const kind = choice(operation.kind, ['replace', 'decide', 'deliver'], '动作类型');
  switch (kind) {
    case 'replace':
      exactKeys(operation, ['kind', 'data'], '导入');
      return { request, expected, operation: { kind, data: operation.data } };
    case 'decide': {
      exactKeys(operation, ['kind', 'decision'], '审核');
      const decision = fields(operation.decision, '审核决定');
      exactKeys(decision, ['finding', 'outcome', 'reviewer', 'reason'], '审核决定');
      return {
        request,
        expected,
        operation: {
          kind,
          decision: {
            finding: hexdigest(decision.finding, '问题标识'),
            outcome: choice(decision.outcome, ['waive', 'reopen'], '审核决定'),
            reviewer: identifier(decision.reviewer, '审核人'),
            reason: text(decision.reason, '审核理由', 400),
          },
        },
      };
    }
    case 'deliver':
      exactKeys(operation, ['kind', 'format'], '交付');
      return { request, expected, operation: { kind, format: choice(operation.format, ['srt', 'vtt'], '交付格式') } };
  }
}

export function current(state: DeskState): Revision {
  const version = state.revisions.at(-1);
  if (!version) {
    throw new DeskError('empty_desk', '尚未导入审核材料');
  }
  return version;
}

export function unresolved(state: DeskState): string[] {
  const version = current(state);
  const waived = new Set(state.decisions.filter(item => item.outcome === 'waive').map(item => item.finding));
  return version.inspection.findings.filter(issue => issue.severity === 'block' || !waived.has(issue.id))
    .map(issue => issue.id);
}

export function putDecision(state: DeskState, decision: Decision): void {
  const version = current(state);
  const item = version.inspection.findings.find(issue => issue.id === decision.finding);
  if (!item) {
    throw new DeskError('finding_missing', '当前台词与字幕版本中找不到该问题');
  }
  if (item.severity === 'block') {
    throw new DeskError('finding_blocking', '该问题需要更正字幕或发行材料');
  }
  const previous = state.decisions.find(record => record.finding === item.id);
  if (decision.outcome === 'reopen' && previous?.outcome !== 'waive') {
    throw new DeskError('not_waived', '只能重新打开已经放行的问题');
  }
  state.decisions = state.decisions.filter(record => record.finding !== item.id);
  state.decisions.push(decision);
  state.decisions.sort((a, b) => a.finding.localeCompare(b.finding, 'en'));
}

function putRevision(state: DeskState, data: unknown): void {
  const input = parseInput(data);
  if (input.script.episode !== state.episode || input.track.locale !== state.locale) {
    throw new DeskError('desk_mismatch', '剧本集号或发行语言与当前工作区不一致');
  }
  const prior = state.revisions.at(-1);
  if (prior && sha(prior.input) === sha(input)) {
    return;
  }
  if (state.revisions.length >= 50) {
    throw new DeskError('revision_capacity', '已达到单集审核版本上限');
  }
  state.revisions.push(revision(input, prior?.id ?? null));
  state.decisions = [];
}

function putDelivery(state: DeskState, request: string, format: Delivery['format']): Delivery {
  const version = current(state);
  const pending = unresolved(state);
  if (pending.length) {
    throw new DeskError('delivery_blocked', '还有 ' + pending.length + ' 个问题待处理');
  }
  const payload = {
    revision: version.id,
    format,
    decisions: state.decisions,
    request,
  };
  const delivery: Delivery = {
    ...payload,
    id: sha(payload),
  };
  state.deliveries.push(delivery);
  return delivery;
}

export interface Transition {
  state: DeskState;
  receipt: Receipt;
  replay: boolean;
}

export function transition(previous: DeskState, request: Request): Transition {
  const digest = sha(request);
  const seen = previous.receipts.find(record => record.request === request.request);
  if (seen) {
    if (seen.digest !== digest) {
      throw new DeskError('reused_request', '同一请求标识已经对应另一项操作');
    }
    return { state: previous, receipt: seen, replay: true };
  }
  if (request.expected !== previous.generation) {
    throw new DeskError('stale_version', '审核状态已经改变，请根据最新工作区重新提交');
  }
  if (previous.receipts.length >= 4000) {
    throw new DeskError('request_capacity', '已达到单集操作上限');
  }
  const state = structuredClone(previous);
  let delivery: Delivery | undefined;
  const { operation } = request;
  switch (operation.kind) {
    case 'replace':
      putRevision(state, operation.data);
      break;
    case 'decide':
      putDecision(state, operation.decision);
      break;
    case 'deliver':
      delivery = putDelivery(state, request.request, operation.format);
      break;
  }
  state.generation = sha({ parent: previous.generation, digest });
  const receipt: Receipt = {
    request: request.request,
    digest,
    generation: state.generation,
    revision: current(state).id,
    kind: operation.kind,
    ...(delivery ? { delivery: delivery.id } : {}),
  };
  state.receipts.push(receipt);
  return { state, receipt, replay: false };
}
