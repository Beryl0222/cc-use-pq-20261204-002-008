import {
  DeskError, choice, exactKeys, fields, identifier, sha, text,
} from '../episode/inputs.js';
import type { Anchor } from '../episode/track.js';
import { alignOptions, supportsPair } from '../alignment/match.js';
import { effectiveView, parseInput, revision, type Inspection, type Revision } from './inspection.js';

export interface Decision {
  finding: string;
  outcome: 'waive' | 'reopen';
  reviewer: string;
  reason: string;
}

export interface Confirmation {
  anchor: Anchor;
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
  | { kind: 'confirm'; confirmation: Confirmation }
  | { kind: 'unconfirm'; utterance: string; cue: string }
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
  confirmations: Anchor[];
  request: string;
}

export interface DeskState {
  schema: 1;
  episode: string;
  locale: string;
  generation: string | null;
  revisions: Revision[];
  decisions: Decision[];
  confirmations: Confirmation[];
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
    confirmations: [],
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

function readConfirmation(value: unknown): Confirmation {
  const row = fields(value, '归属确认');
  exactKeys(row, ['anchor', 'reviewer', 'reason'], '归属确认');
  const anchorRow = fields(row.anchor, '归属锚点');
  exactKeys(anchorRow, ['utterance', 'cue'], '归属锚点');
  return {
    anchor: {
      utterance: identifier(anchorRow.utterance, '归属锚点 台词'),
      cue: identifier(anchorRow.cue, '归属锚点 字幕'),
    },
    reviewer: identifier(row.reviewer, '审核人'),
    reason: text(row.reason, '确认理由', 400),
  };
}

export function readRequest(value: unknown): Request {
  const row = fields(value, '请求');
  exactKeys(row, ['request', 'expected', 'operation'], '请求');
  const request = identifier(row.request, '请求标识');
  const expected = row.expected === null ? null : hexdigest(row.expected, '预期版本');
  const operation = fields(row.operation, '动作');
  const kind = choice(
    operation.kind,
    ['replace', 'decide', 'confirm', 'unconfirm', 'deliver'],
    '动作类型',
  );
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
    case 'confirm':
      exactKeys(operation, ['kind', 'confirmation'], '归属确认');
      return { request, expected, operation: { kind, confirmation: readConfirmation(operation.confirmation) } };
    case 'unconfirm': {
      exactKeys(operation, ['kind', 'utterance', 'cue'], '撤销归属');
      return {
        request,
        expected,
        operation: {
          kind,
          utterance: identifier(operation.utterance, '归属锚点 台词'),
          cue: identifier(operation.cue, '归属锚点 字幕'),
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

/**
 * The review that actually governs the workspace: base findings recomputed under
 * the confirmations that remain legal for the current material. Confirmations are
 * retained across imports, so a retiming can reveal that an old decision is stale.
 */
export function activeInspection(state: DeskState): Inspection {
  const version = current(state);
  const anchors = state.confirmations.map(item => item.anchor);
  return anchors.length ? effectiveView(version.input, anchors) : version.inspection;
}

export function unresolved(state: DeskState): string[] {
  const inspection = activeInspection(state);
  const waived = new Set(state.decisions.filter(item => item.outcome === 'waive').map(item => item.finding));
  const issueIds = inspection.findings
    .filter(issue => issue.severity === 'block' || !waived.has(issue.id))
    .map(issue => issue.id);
  const openDisputes = inspection.disputes
    .filter(region => region.status !== 'resolved')
    .map(region => 'dispute:' + region.id);
  return [...issueIds, ...openDisputes];
}

export function putDecision(state: DeskState, decision: Decision): void {
  const inspection = activeInspection(state);
  const item = inspection.findings.find(issue => issue.id === decision.finding);
  if (!item) {
    throw new DeskError('finding_missing', '当前台词与字幕版本中找不到该问题');
  }
  if (item.severity === 'block') {
    throw new DeskError('finding_blocking', '该问题需要更正字幕或发行材料');
  }
  const support = inspection.support.find(row => row.id === item.id);
  if (support?.support === 'conditional' && support.dispute
      && inspection.disputes.some(region => region.id === support.dispute && region.status !== 'resolved')) {
    throw new DeskError('finding_disputed', '该问题取决于尚未确认的对齐归属，请先解决对齐分歧');
  }
  const previous = state.decisions.find(record => record.finding === item.id);
  if (decision.outcome === 'reopen' && previous?.outcome !== 'waive') {
    throw new DeskError('not_waived', '只能重新打开已经放行的问题');
  }
  state.decisions = state.decisions.filter(record => record.finding !== item.id);
  state.decisions.push(decision);
  state.decisions.sort((a, b) => a.finding.localeCompare(b.finding, 'en'));
}

function putConfirmation(state: DeskState, confirmation: Confirmation): void {
  const version = current(state);
  const { script, track, profile, anchors } = version.input;
  const utterance = script.utterances.find(line => line.id === confirmation.anchor.utterance);
  const cue = track.cues.find(item => item.id === confirmation.anchor.cue);
  if (!utterance || !cue) {
    throw new DeskError('confirm_missing', '确认归属引用的台词或字幕在当前版本中不存在');
  }
  // Enumerate without the new confirmation, then require at least one near-optimal
  // alignment to contain the pair. This keeps neighboring choices time-monotone.
  const existing = state.confirmations
    .filter(item => item.anchor.utterance !== confirmation.anchor.utterance)
    .map(item => item.anchor);
  const options = alignOptions(
    script.utterances, track.cues, anchors, existing,
    profile.maxAnchorDrift, profile.alignmentBand,
  );
  if (!supportsPair(options, confirmation.anchor)) {
    throw new DeskError('confirm_unsupported', '没有任何合理对齐支持该归属，请先核对时间或相邻字幕');
  }
  state.confirmations = state.confirmations
    .filter(item => item.anchor.utterance !== confirmation.anchor.utterance)
    .concat(confirmation);
  state.confirmations.sort((a, b) =>
    a.anchor.utterance.localeCompare(b.anchor.utterance, 'en') || a.anchor.cue.localeCompare(b.anchor.cue, 'en'));
}

function removeConfirmation(state: DeskState, utterance: string, cue: string): void {
  const before = state.confirmations.length;
  state.confirmations = state.confirmations.filter(item =>
    !(item.anchor.utterance === utterance && item.anchor.cue === cue));
  if (state.confirmations.length === before) {
    throw new DeskError('confirm_missing', '当前没有对应的归属确认可撤销');
  }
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
  // Waivers are bound to a specific material version; confirmations carry over
  // and are re-validated against the new timeline on the next review view.
  state.decisions = [];
}

function putDelivery(state: DeskState, request: string, format: Delivery['format']): Delivery {
  const version = current(state);
  const pending = unresolved(state);
  if (pending.length) {
    throw new DeskError('delivery_blocked', '还有 ' + pending.length + ' 个问题或对齐分歧待处理');
  }
  const payload = {
    revision: version.id,
    format,
    decisions: state.decisions,
    confirmations: state.confirmations.map(item => item.anchor),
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
    case 'confirm':
      putConfirmation(state, operation.confirmation);
      break;
    case 'unconfirm':
      removeConfirmation(state, operation.utterance, operation.cue);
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
