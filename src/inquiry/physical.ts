import type {Entity, Unit, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {choice, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import {recallsFor} from '../market/recallScope.js';
import type {Lot} from '../plant/lots.js';
import {caseOrgs, requireOpen} from './model.js';
import type {Inquiry} from './model.js';

/**
 * 封样实物与协查临时留置。
 * 封样有独立保管链：现场封存 → 县台交接 → 生产地/实验室接收 → 抽走检样。
 * 数量账以协查单货量为池：检样抽走与有效留置从门店当前可流转量中扣除。
 */

export type SampleState = 'sealed' | 'in-custody' | 'received' | 'sampled' | 'damaged' | 'replaced';

export interface CustodyEntry {
  id: string;
  handedAt: Instant;
  fromOrg: string;
  toOrg: string;
  by: string;
  reference: string;
  condition: 'intact' | 'damaged';
  note?: string;
  received?: {at: Instant; by: string};
}

export interface SampleExam {
  id: string;
  at: Instant;
  by: string;
  actorOrg: string;
  result: 'match' | 'mismatch' | 'inconclusive';
  document: string;
  note: string;
}

export interface SampleWithdrawal {
  id: string;
  at: Instant;
  takenAt: Instant;
  by: string;
  actorOrg: string;
  units: number;
  purpose: string;
  exam?: SampleExam;
}

export interface SampleReplacement {
  replaces: string;
  reason: string;
  at: Instant;
  by: string;
  document: string;
}

export interface Sample extends Entity {
  inquiry: string;
  /** 封样编号/封条号 */
  seq: string;
  cartonNo: string;
  description: string;
  /** 本封样包含的零售包装数 */
  units: number;
  sealedAt: Instant;
  sealedBy: string;
  sealedOrg: string;
  sealReference: string;
  /** 封存时关联的候选指针，之后不随批次认定改写 */
  candidateRefs: string[];
  /** 封存时包装上可见的批号/号码，原样保留 */
  registeredLot?: string;
  state: SampleState;
  /** 当前实际保管机构（接收确认后更新） */
  custodianOrg: string;
  /** 已登记移交、等待接收方确认的目标机构 */
  inTransitTo?: string;
  custody: CustodyEntry[];
  withdrawals: SampleWithdrawal[];
  examinations: SampleExam[];
  /** 本封样是损坏封样的替换件 */
  replacement?: SampleReplacement;
  /** 本封样已被新封样替换 */
  replacedBy?: {sample: string; reason: string; at: Instant; by: string; document: string};
  damage?: {at: Instant; by: string; note: string; document: string};
}

export interface InquiryDetention extends Entity {
  inquiry: string;
  scope: 'carton' | 'candidate';
  candidate?: string;
  lot?: string;
  units: number;
  reason: string;
  placedAt: Instant;
  placedBy: string;
  actorOrg: string;
  state: 'active' | 'lifted';
  lifted?: {at: Instant; by: string; reason: string; auto: boolean};
  /** 放置时命中的独立有效召回；协查留置解除不影响这些召回处置 */
  independentRecalls?: string[];
}

export interface CustodyBucket {
  org: string;
  samples: number;
  /** 该保管方手里封样剩余的零售包装数（扣除已抽检样） */
  heldUnits: number;
}

export interface CaseBalance {
  goodsUnits: number;
  /** 当前封样链头部（未被替换）的封装数量 */
  sealedHeadUnits: number;
  /** 累计抽走的检样数量 */
  sampledUnits: number;
  /** 有效临时留置数量 */
  activeDetainedUnits: number;
  /** 门店当前可流转数量 = 登记货量 - 抽走检样 - 有效留置 */
  flowableUnits: number;
  custody: CustodyBucket[];
  candidateDetained: Record<string, number>;
  recallLots: Array<{lot: string; recalls: string[]}>;
}

export function samplesFor(view: View, inquiryId: string): Sample[] {
  return view.all<Sample>('inquirySample')
    .filter(row => row.inquiry === inquiryId)
    .sort((a, b) => a.sealedAt.localeCompare(b.sealedAt) || a.id.localeCompare(b.id));
}

export function detentionsFor(view: View, inquiryId: string): InquiryDetention[] {
  return view.all<InquiryDetention>('inquiryDetention')
    .filter(row => row.inquiry === inquiryId)
    .sort((a, b) => a.placedAt.localeCompare(b.placedAt) || a.id.localeCompare(b.id));
}

export function caseBalance(view: View, item: Inquiry): CaseBalance {
  const samples = samplesFor(view, item.id);
  const detentions = detentionsFor(view, item.id);
  const heads = samples.filter(sample => !sample.replacedBy);
  const sealedHeadUnits = heads.reduce((sum, sample) => sum + sample.units, 0);
  const sampledUnits = samples.reduce((sum, sample) =>
    sum + sample.withdrawals.reduce((n, withdrawal) => n + withdrawal.units, 0), 0);
  const active = detentions.filter(detention => detention.state === 'active');
  const activeDetainedUnits = active.reduce((sum, detention) => sum + detention.units, 0);
  const candidateDetained: Record<string, number> = {};
  for (const detention of active) {
    if (detention.scope === 'candidate' && detention.candidate) {
      candidateDetained[detention.candidate] =
        (candidateDetained[detention.candidate] ?? 0) + detention.units;
    }
  }
  const custodyMap = new Map<string, CustodyBucket>();
  for (const sample of heads) {
    const withdrawn = sample.withdrawals.reduce((n, withdrawal) => n + withdrawal.units, 0);
    const held = Math.max(0, sample.units - withdrawn);
    const bucket = custodyMap.get(sample.custodianOrg) ?? {org: sample.custodianOrg, samples: 0, heldUnits: 0};
    bucket.samples += 1;
    bucket.heldUnits += held;
    custodyMap.set(sample.custodianOrg, bucket);
  }
  const recallLots = item.candidates
    .map(candidate => candidate.lot)
    .filter((lot): lot is string => Boolean(lot))
    .filter((lot, index, all) => all.indexOf(lot) === index)
    .map(lot => ({lot, recalls: recallsFor(view, view.require<Lot>('lot', lot)).filter(r => r.status === 'active').map(r => r.id)}))
    .filter(entry => entry.recalls.length > 0);
  return {
    goodsUnits: item.goodsUnits,
    sealedHeadUnits,
    sampledUnits,
    activeDetainedUnits,
    flowableUnits: Math.max(0, item.goodsUnits - sampledUnits - activeDetainedUnits),
    custody: [...custodyMap.values()].sort((a, b) => a.org.localeCompare(b.org)),
    candidateDetained,
    recallLots,
  };
}

function sampleActorAllowed(actor: Actor, sample: Sample): boolean {
  return actor.org === sample.custodianOrg &&
    (actor.role === 'warehouse' || actor.role === 'regulator' ||
      actor.role === 'plant' || actor.role === 'lab');
}

function casePartyActor(actor: Actor, item: Inquiry): boolean {
  return actor.role === 'regulator' &&
    [item.salesCounty, item.plantCounty, item.originalPlantCounty].includes(actor.org);
}

function requireSampleCase(tx: Unit, sampleId: string): {sample: Sample; item: Inquiry} {
  const sample = tx.require<Sample>('inquirySample', sampleId);
  const item = tx.require<Inquiry>('inquiry', sample.inquiry);
  return {sample, item};
}

/** 门店或销售地台登记现场封存的封样；封样事实此后不可被批次认定改写。 */
export function sealSample(tx: Unit, body: Json): Sample {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  requireOpen(item);
  const isStore = tx.actor.role === 'warehouse' && tx.actor.org === item.store;
  if (!isStore && !casePartyActor(tx.actor, item)) {
    fail('not_found', '协查单不存在', 404);
  }
  const sampleId = id(body, 'sample');
  if (tx.find<Sample>('inquirySample', sampleId)) {
    fail('already_exists', '封样编号已登记');
  }
  const seq = id(body, 'seq');
  if (samplesFor(tx, item.id).some(sample => sample.seq === seq)) {
    fail('sample_seq_used', '该协查单内封条编号已使用');
  }
  const units = integer(body, 'units', 1, item.goodsUnits);
  const sealedAt = instant(body.sealedAt);
  if (sealedAt > tx.at || sealedAt < item.receipt.receivedAt) {
    fail('time_window', '封存时间应在收货之后、登记之前/当时');
  }
  const sealReference = id(body, 'sealReference');
  const description = text(body, 'description', 300);
  const cartonNo = typeof body.cartonNo === 'string' && body.cartonNo.trim()
    ? id({cartonNo: body.cartonNo}, 'cartonNo') : item.cartonNo;
  const registeredLot = body.registeredLot === undefined || body.registeredLot === ''
    ? undefined : text(body, 'registeredLot', 80);
  const candidateRefs = body.candidateRefs === undefined ? [] :
    unique((list(body, 'candidateRefs', 20).map(value => id({value}, 'value'))), value => value);
  for (const ref of candidateRefs) {
    if (!item.candidates.some(candidate => candidate.ref === ref)) {
      fail('candidate_missing', '封样关联的候选指针不存在', 422);
    }
  }
  const sample: Sample = {
    id: sampleId, revision: 1, inquiry: item.id, seq, cartonNo, description, units,
    sealedAt, sealedBy: tx.actor.id, sealedOrg: tx.actor.org, sealReference,
    candidateRefs, registeredLot, state: 'sealed', custodianOrg: item.store,
    custody: [], withdrawals: [], examinations: [],
  };
  tx.insert<Sample>('inquirySample', sample);
  tx.audit({
    kind: 'inquiry.sample-sealed', subject: item.id, orgs: caseOrgs(item),
    detail: {sample: sampleId, seq, units, sealReference, custodian: item.store, candidateRefs},
  });
  return sample;
}

/** 保管方登记封样移交（交接凭据），等待接收方确认。 */
export function transferSample(tx: Unit, body: Json): Sample {
  const {sample, item} = requireSampleCase(tx, id(body, 'sample'));
  tx.assertVersion(sample, version(body));
  requireOpen(item);
  if (sample.state === 'replaced') {
    fail('sample_replaced', '损坏封样已被替换件取代，不能再交接');
  }
  if (sample.inTransitTo) {
    fail('sample_in_transit', '该封样已有待确认的移交');
  }
  if (!sampleActorAllowed(tx.actor, sample)) {
    fail('not_found', '封样不存在或不由本机构保管', 404);
  }
  const toOrg = id(body, 'toOrg');
  if (!caseOrgs(item).includes(toOrg)) {
    fail('transfer_target', '封样只能交接给协查单参与机构', 422);
  }
  if (toOrg === sample.custodianOrg) {
    fail('transfer_target', '交接目标与当前保管方相同', 422);
  }
  const handedAt = instant(body.handedAt);
  const anchor = sample.custody.at(-1)?.handedAt ?? sample.sealedAt;
  if (handedAt < anchor || handedAt > tx.at) {
    fail('time_window', '交接时间超出可登记区间', 422);
  }
  const entry: CustodyEntry = {
    id: id(body, 'handover'), handedAt, fromOrg: sample.custodianOrg, toOrg,
    by: tx.actor.id, reference: id(body, 'reference'),
    condition: body.condition === undefined ? 'intact' : choiceCondition(body.condition),
    note: body.note === undefined ? undefined : text(body, 'note', 300),
  };
  const next = tx.change<Sample>('inquirySample', sample, {
    custody: [...sample.custody, entry], inTransitTo: toOrg, state: 'in-custody',
  });
  tx.audit({
    kind: 'inquiry.sample-handover', subject: item.id, orgs: caseOrgs(item),
    detail: {sample: sample.id, handover: entry.id, from: entry.fromOrg, to: toOrg, reference: entry.reference},
  });
  return next;
}

function choiceCondition(value: unknown): 'intact' | 'damaged' {
  if (value === 'intact' || value === 'damaged') {
    return value;
  }
  fail('invalid_choice', '选项无效：condition', 422);
}

/** 接收方确认收到封样，保管责任随之转移。 */
export function receiveSample(tx: Unit, body: Json): Sample {
  const {sample, item} = requireSampleCase(tx, id(body, 'sample'));
  tx.assertVersion(sample, version(body));
  requireOpen(item);
  if (!sample.inTransitTo || tx.actor.org !== sample.inTransitTo) {
    fail('not_found', '没有待本机构接收的封样', 404);
  }
  if (tx.actor.role !== 'warehouse' && tx.actor.role !== 'regulator' &&
      tx.actor.role !== 'plant' && tx.actor.role !== 'lab') {
    fail('forbidden', '该岗位不能接收封样', 403);
  }
  const receivedAt = instant(body.receivedAt ?? tx.at);
  const last = sample.custody.at(-1);
  if (!last || receivedAt < last.handedAt || receivedAt > tx.at) {
    fail('time_window', '接收时间超出可登记区间', 422);
  }
  const custody = sample.custody.map((entry, index) => index === sample.custody.length - 1
    ? {...entry, received: {at: receivedAt, by: tx.actor.id},
      condition: body.condition === undefined ? entry.condition : choiceCondition(body.condition),
      note: body.note === undefined ? entry.note : text(body, 'note', 300)}
    : entry);
  const next = tx.change<Sample>('inquirySample', sample, {
    custody, inTransitTo: undefined, custodianOrg: tx.actor.org,
    state: sample.withdrawals.length ? 'sampled' : 'received',
  });
  tx.audit({
    kind: 'inquiry.sample-received', subject: item.id, orgs: caseOrgs(item),
    detail: {sample: sample.id, custodian: tx.actor.org, receivedAt},
  });
  return next;
}

/** 保管方（实验室/生产地核验方）抽走检样；数量从门店可流转账中扣除。 */
export function withdrawSample(tx: Unit, body: Json): Sample {
  const {sample, item} = requireSampleCase(tx, id(body, 'sample'));
  tx.assertVersion(sample, version(body));
  requireOpen(item);
  if (!sampleActorAllowed(tx.actor, sample) ||
      (tx.actor.role !== 'lab' && tx.actor.role !== 'plant' && tx.actor.role !== 'regulator')) {
    fail('not_found', '封样不存在或不由本核验机构保管', 404);
  }
  const withdrawalId = id(body, 'withdrawal');
  if (sample.withdrawals.some(entry => entry.id === withdrawalId)) {
    fail('withdrawal_exists', '检样抽走记录编号已使用', 422);
  }
  const already = sample.withdrawals.reduce((sum, entry) => sum + entry.units, 0);
  const remaining = sample.units - already;
  if (remaining < 1) {
    fail('sample_exhausted', '该封样已无可抽检样');
  }
  const units = integer(body, 'units', 1, remaining);
  const takenAt = instant(body.takenAt);
  const anchor = sample.custody.at(-1)?.received?.at ?? sample.custody.at(-1)?.handedAt ?? sample.sealedAt;
  if (takenAt < anchor || takenAt > tx.at) {
    fail('time_window', '取样时间超出可登记区间', 422);
  }
  const withdrawal: SampleWithdrawal = {
    id: withdrawalId, at: tx.at, takenAt, by: tx.actor.id, actorOrg: tx.actor.org,
    units, purpose: text(body, 'purpose', 300),
  };
  if (body.examination !== undefined) {
    const examRow = object(body.examination);
    withdrawal.exam = {
      id: id(examRow, 'exam'), at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org,
      result: choice(examRow, 'result', ['match', 'mismatch', 'inconclusive'] as const),
      document: id(examRow, 'document'), note: text(examRow, 'note', 400),
    };
  }
  const next = tx.change<Sample>('inquirySample', sample, {
    withdrawals: [...sample.withdrawals, withdrawal], state: 'sampled',
    examinations: withdrawal.exam ? [...sample.examinations, withdrawal.exam] : sample.examinations,
  });
  tx.audit({
    kind: 'inquiry.sample-withdrawn', subject: item.id, orgs: caseOrgs(item),
    detail: {sample: sample.id, withdrawal: withdrawalId, units, takenAt,
      exam: withdrawal.exam?.result},
  });
  return next;
}

/** 对封样另行登记核验结论（可与抽样分开办理）。 */
export function recordSampleExam(tx: Unit, body: Json): Sample {
  const {sample, item} = requireSampleCase(tx, id(body, 'sample'));
  tx.assertVersion(sample, version(body));
  requireOpen(item);
  if (!sampleActorAllowed(tx.actor, sample) ||
      (tx.actor.role !== 'lab' && tx.actor.role !== 'plant' && tx.actor.role !== 'regulator')) {
    fail('not_found', '封样不存在或不由本核验机构保管', 404);
  }
  const exam: SampleExam = {
    id: id(body, 'exam'), at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org,
    result: choice(body, 'result', ['match', 'mismatch', 'inconclusive'] as const),
    document: id(body, 'document'), note: text(body, 'note', 400),
  };
  if (sample.examinations.some(entry => entry.id === exam.id)) {
    fail('exam_exists', '封样核验记录编号已使用', 422);
  }
  const next = tx.change<Sample>('inquirySample', sample, {examinations: [...sample.examinations, exam]});
  tx.audit({
    kind: 'inquiry.sample-examined', subject: item.id, orgs: caseOrgs(item),
    detail: {sample: sample.id, exam: exam.id, result: exam.result, document: exam.document},
  });
  return next;
}

/** 损坏封样更换：旧封样与全部交接/抽样记录原样保留，新封样链接替换关系。 */
export function replaceSample(tx: Unit, body: Json): Sample {
  const {sample: old, item} = requireSampleCase(tx, id(body, 'sample'));
  tx.assertVersion(old, version(body));
  requireOpen(item);
  if (old.state === 'replaced') {
    fail('sample_replaced', '该封样已经更换过');
  }
  const actorAllowed = sampleActorAllowed(tx.actor, old) ||
    (tx.actor.role === 'warehouse' && tx.actor.org === item.store) || casePartyActor(tx.actor, item);
  if (!actorAllowed) {
    fail('not_found', '封样不存在', 404);
  }
  const newId = id(body, 'replacement');
  if (tx.find<Sample>('inquirySample', newId)) {
    fail('already_exists', '替换封样编号已登记');
  }
  const seq = id(body, 'seq');
  if (samplesFor(tx, item.id).some(sample => sample.seq === seq)) {
    fail('sample_seq_used', '该协查单内封条编号已使用');
  }
  const units = integer(body, 'units', 1, item.goodsUnits);
  const sealedAt = instant(body.sealedAt);
  if (sealedAt > tx.at || sealedAt < item.receipt.receivedAt) {
    fail('time_window', '更换封存时间超出可登记区间', 422);
  }
  const reason = text(body, 'reason', 300);
  const document = id(body, 'document');
  const damage = {at: tx.at, by: tx.actor.id, note: reason, document};
  const replacement: Sample = {
    id: newId, revision: 1, inquiry: item.id, seq,
    cartonNo: typeof body.cartonNo === 'string' && body.cartonNo.trim()
      ? id({cartonNo: body.cartonNo}, 'cartonNo') : old.cartonNo,
    description: body.description === undefined ? old.description : text(body, 'description', 300),
    units, sealedAt, sealedBy: tx.actor.id, sealedOrg: tx.actor.org,
    sealReference: id(body, 'sealReference'),
    candidateRefs: [...old.candidateRefs], registeredLot: old.registeredLot,
    state: 'sealed', custodianOrg: old.custodianOrg,
    custody: [], withdrawals: [], examinations: [],
    replacement: {replaces: old.id, reason, at: tx.at, by: tx.actor.id, document},
  };
  tx.insert<Sample>('inquirySample', replacement);
  const replacedBy = {sample: newId, reason, at: tx.at, by: tx.actor.id, document};
  tx.change<Sample>('inquirySample', old, {state: 'replaced', replacedBy, damage});
  tx.audit({
    kind: 'inquiry.sample-replaced', subject: item.id, orgs: caseOrgs(item),
    detail: {old: old.id, replacement: newId, reason, document},
  });
  return replacement;
}

/** 登记协查临时留置；范围可挂整箱或某个候选批次。 */
export function placeDetention(tx: Unit, body: Json): InquiryDetention {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireOpen(item);
  const isStore = tx.actor.role === 'warehouse' && tx.actor.org === item.store;
  if (!isStore && !casePartyActor(tx.actor, item)) {
    fail('not_found', '协查单不存在', 404);
  }
  const detentionId = id(body, 'detention');
  if (tx.find<InquiryDetention>('inquiryDetention', detentionId)) {
    fail('already_exists', '留置记录编号已登记');
  }
  const scope = choice(body, 'scope', ['carton', 'candidate'] as const);
  let candidate: string | undefined;
  let lot: string | undefined;
  const independentRecalls: string[] = [];
  if (scope === 'candidate') {
    candidate = id(body, 'candidate');
    const target = item.candidates.find(entry => entry.ref === candidate);
    if (!target) {
      fail('candidate_missing', '留置指向的候选不存在', 422);
    }
    lot = target.lot;
    if (lot) {
      for (const recall of recallsFor(tx, tx.require<Lot>('lot', lot))) {
        if (recall.status === 'active') {
          independentRecalls.push(recall.id);
        }
      }
    }
  }
  const units = integer(body, 'units', 1, item.goodsUnits);
  const balance = caseBalance(tx, item);
  if (balance.activeDetainedUnits + units + balance.sampledUnits > item.goodsUnits) {
    fail('detention_exceeds_goods', '留置与已抽检样数量超过协查货量');
  }
  const detention: InquiryDetention = {
    id: detentionId, revision: 1, inquiry: item.id, scope, candidate, lot, units,
    reason: text(body, 'reason', 300), placedAt: tx.at, placedBy: tx.actor.id,
    actorOrg: tx.actor.org, state: 'active',
    ...(independentRecalls.length ? {independentRecalls} : {}),
  };
  tx.insert<InquiryDetention>('inquiryDetention', detention);
  tx.audit({
    kind: 'inquiry.detention-placed', subject: item.id, orgs: caseOrgs(item),
    detail: {detention: detentionId, scope, candidate, lot, units, independentRecalls},
  });
  return detention;
}

/** 解除一条临时留置（人工解除）。 */
export function liftDetention(tx: Unit, body: Json): InquiryDetention {
  const detention = tx.require<InquiryDetention>('inquiryDetention', id(body, 'detention'));
  tx.assertVersion(detention, version(body));
  const item = tx.require<Inquiry>('inquiry', detention.inquiry);
  const isStore = tx.actor.role === 'warehouse' && tx.actor.org === item.store;
  if (!isStore && !casePartyActor(tx.actor, item)) {
    fail('not_found', '留置记录不存在', 404);
  }
  if (detention.state === 'lifted' || detention.lifted) {
    fail('detention_lifted', '该临时留置已经解除');
  }
  const lifted = {at: tx.at, by: tx.actor.id, reason: text(body, 'reason', 300), auto: false};
  const next = tx.change<InquiryDetention>('inquiryDetention', detention, {state: 'lifted', lifted});
  tx.audit({
    kind: 'inquiry.detention-lifted', subject: item.id, orgs: caseOrgs(item),
    detail: {detention: detention.id, ...lifted},
  });
  return next;
}

/** 候选被核验排除时，自动解除挂在该候选上的协查留置。 */
export function liftCandidateDetentions(tx: Unit, item: Inquiry, candidateRef: string, reason: string): void {
  const rows = detentionsFor(tx, item.id)
    .filter(detention => detention.state === 'active' &&
      detention.scope === 'candidate' && detention.candidate === candidateRef);
  for (const detention of rows) {
    const lifted = {at: tx.at, by: tx.actor.id, reason, auto: true};
    tx.change<InquiryDetention>('inquiryDetention', detention, {state: 'lifted', lifted});
    tx.audit({
      kind: 'inquiry.detention-lifted', subject: item.id, orgs: caseOrgs(item),
      detail: {detention: detention.id, candidate: candidateRef, ...lifted},
    });
  }
}
