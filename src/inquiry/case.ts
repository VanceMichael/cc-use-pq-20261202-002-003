import type {Unit, View} from '../core/store.js';
import {member, role} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {choice, fail, id, instant, integer, list, object, text, unique, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import type {Dispatch} from '../market/dispatch.js';
import type {Receiver} from '../market/receivers.js';
import type {Party} from '../commission/registry.js';
import type {Lot} from '../plant/lots.js';
import {caseBalance, liftCandidateDetentions} from './physical.js';
import {caseAccess, caseOrgs, requireOpen} from './model.js';
import type {
  Candidate,
  CandidateDecision,
  Inquiry,
  LotIdentification,
  ReceiptEvidence,
  ReturnRequest,
  Supplement,
} from './model.js';

const MAX_CANDIDATES = 6;

function optionalText(row: Json, key: string, max = 180): string | undefined {
  const value = row[key];
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  return text(row, key, max);
}

function optionalIdList(row: Json, key: string, max = 20): string[] | undefined {
  const value = row[key];
  if (value === undefined) {
    return undefined;
  }
  return unique(list(row, key, max).map(entry => id({value: entry}, 'value')), entry => entry);
}

function readObserved(value: unknown): Inquiry['observed'] {
  const row = object(value);
  return {
    product: optionalText(row, 'product', 130),
    labelCode: optionalText(row, 'labelCode', 80),
    producerText: optionalText(row, 'producerText', 180),
  };
}

function readReceipt(tx: Unit, value: unknown, receivedAt: Instant, registeredUnits: number): ReceiptEvidence {
  const row = object(value);
  const kind = choice(row, 'kind', ['dispatch-receipt', 'document'] as const);
  const reference = id(row, 'reference');
  if (kind === 'document') {
    return {kind, reference, receivedAt, registeredUnits, document: id(row, 'document')};
  }
  const dispatchId = id(row, 'dispatch');
  const dispatch = tx.require<Dispatch>('dispatch', dispatchId);
  const lot = optionalText(row, 'lot', 80);
  if (lot && !dispatch.lines.some(line => line.lot === lot)) {
    fail('receipt_line_missing', '收货凭据关联的批次不在发货行中', 422);
  }
  const code = optionalText(row, 'code', 80);
  if (code && dispatch.arrival && dispatch.arrival.code !== code) {
    fail('receipt_code_mismatch', '回执编号与发货单签收记录不一致', 422);
  }
  return {
    kind, reference, dispatch: dispatchId, lot: lot ?? dispatch.lines[0]?.lot,
    code, receivedAt, registeredUnits,
  };
}

function readCandidate(value: unknown, at: Instant, actorId: string, actorOrg: string): Candidate {
  const row = object(value);
  const ref = id(row, 'ref');
  const kind = choice(row, 'kind', ['lot', 'carton', 'label'] as const);
  const basis = text(row, 'basis', 300);
  const candidate: Candidate = {ref, kind, basis, addedAt: at, addedBy: actorId, addedOrg: actorOrg};
  const code = optionalText(row, 'code', 80);
  if (code) {
    candidate.code = code;
  }
  if (kind === 'lot') {
    candidate.lot = id(row, 'lot');
  }
  const product = optionalText(row, 'labelProduct', 130);
  const producer = optionalText(row, 'labelProducer', 180);
  if (product) {
    candidate.labelProduct = product;
  }
  if (producer) {
    candidate.labelProducer = producer;
  }
  return candidate;
}

/** 当前账号在协查单两县中的身份；非县账号返回 null。 */
export function countySide(actor: Actor, item: Inquiry): 'sales' | 'plant' | 'original' | null {
  if (actor.role !== 'regulator') {
    return null;
  }
  if (actor.org === item.salesCounty) {
    return 'sales';
  }
  if (actor.org === item.plantCounty) {
    return 'plant';
  }
  if (actor.org === item.originalPlantCounty) {
    return 'original';
  }
  return null;
}

function requireCounty(actor: Actor, item: Inquiry, ...sides: Array<'sales' | 'plant' | 'original'>): 'sales' | 'plant' | 'original' {
  role(actor, 'regulator');
  const side = countySide(actor, item);
  if (!side || !sides.includes(side)) {
    fail('not_found', '协查单不存在', 404);
  }
  return side;
}

function isStore(actor: Actor, item: Inquiry): boolean {
  return actor.role === 'warehouse' && actor.org === item.store;
}

/** 销售地收件台按门店实际收货凭据与封样情况登记移交。 */
export function openInquiry(tx: Unit, body: Json): Inquiry {
  role(tx.actor, 'regulator');
  const salesCounty = tx.actor.org;
  const plantCounty = id(body, 'plantCounty');
  if (plantCounty === salesCounty) {
    fail('cross_county_required', '跨县协查的生产地县必须与销售地县不同', 422);
  }
  const inquiryId = id(body, 'inquiry');
  if (tx.find<Inquiry>('inquiry', inquiryId)) {
    fail('already_exists', '协查单编号已登记');
  }
  const store = id(body, 'store');
  const storeName = text(body, 'storeName', 120);
  const knownStore = tx.all<Receiver>('receiver').some(receiver => receiver.destination === store);
  if (!knownStore && storeName.trim().length === 0) {
    fail('store_unknown', '门店须为已登记接收方或填写门店名称', 422);
  }
  const cartonNo = id(body, 'cartonNo');
  const goodsUnits = integer(body, 'goodsUnits', 1, 1_000_000);
  const goodsDescription = text(body, 'goodsDescription', 200);
  const receivedAt = instant(body.receivedAt);
  if (receivedAt > tx.at) {
    fail('time_window', '收货时间不能晚于登记时间', 422);
  }
  const receipt = readReceipt(tx, body.receipt, receivedAt, goodsUnits);
  const observed = body.observed === undefined ? undefined : readObserved(body.observed);
  const rawCandidates = body.candidates === undefined ? [] : list(body, 'candidates', MAX_CANDIDATES);
  const candidates = unique(
    rawCandidates.map(value => readCandidate(value, tx.at, tx.actor.id, tx.actor.org)),
    candidate => candidate.ref,
  );
  const plants: string[] = [];
  for (const candidate of candidates) {
    if (candidate.kind === 'lot') {
      const lot = tx.require<Lot>('lot', candidate.lot!);
      if (!candidate.code) {
        candidate.code = lot.id;
      }
      if (!plants.includes(lot.plant)) {
        plants.push(lot.plant);
      }
    }
  }
  const item: Inquiry = {
    id: inquiryId, revision: 1, salesCounty, plantCounty, originalPlantCounty: plantCounty,
    store, storeName, cartonNo, observed, receipt, goodsUnits, goodsDescription,
    state: 'registered', openedAt: tx.at, openedBy: tx.actor.id,
    candidates, decisions: [], identifications: [], receiptAdjustments: [],
    transfers: [], attributions: [], returnRequests: [], supplements: [], plants,
  };
  tx.insert<Inquiry>('inquiry', item);
  tx.audit({
    kind: 'inquiry.opened', subject: item.id, orgs: caseOrgs(item),
    detail: {
      salesCounty, plantCounty, store, cartonNo, goodsUnits,
      receipt: receipt.kind, candidates: candidates.map(candidate => candidate.ref),
    },
  });
  return item;
}

/** 补充现场指认的候选指针（生产地核验时也可加入其比对到的批次）。 */
export function addCandidate(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireOpen(item);
  const candidate = readCandidate(body, tx.at, tx.actor.id, tx.actor.org);
  if (item.candidates.some(existing => existing.ref === candidate.ref)) {
    fail('candidate_exists', '候选编号已存在', 422);
  }
  if (item.candidates.length >= MAX_CANDIDATES) {
    fail('candidate_limit', '同一协查单的候选指针过多', 422);
  }
  const side = countySide(tx.actor, item);
  const store = isStore(tx.actor, item);
  let lotPlant: string | undefined;
  if (candidate.kind === 'lot') {
    const lot = tx.require<Lot>('lot', candidate.lot!);
    lotPlant = lot.plant;
    if (tx.actor.role === 'plant' || tx.actor.role === 'lab' || tx.actor.role === 'warehouse') {
      member(tx.actor, lot.plant);
    }
  }
  const plantActor = Boolean(lotPlant && tx.actor.org === lotPlant &&
    (tx.actor.role === 'plant' || tx.actor.role === 'lab' || tx.actor.role === 'warehouse'));
  if (!side && !store && !plantActor) {
    fail('not_found', '协查单不存在', 404);
  }
  const plants = lotPlant && !item.plants.includes(lotPlant) ? [...item.plants, lotPlant] : item.plants;
  const next = tx.change('inquiry', item, {candidates: [...item.candidates, candidate], plants});
  tx.audit({
    kind: 'inquiry.candidate-added', subject: item.id, orgs: caseOrgs(next),
    detail: {candidate: candidate.ref, kind: candidate.kind, lot: candidate.lot},
  });
  return next;
}

/**
 * 门店过几天补齐工厂批号：只在协查单上新增批次认定，
 * 绝不回写或改写此前交出的封样记录。
 */
export function identifyLot(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireOpen(item);
  const side = countySide(tx.actor, item);
  if (side !== 'sales' && !isStore(tx.actor, item)) {
    fail('forbidden', '只有销售地收件台或现场门店可以补齐工厂批号', 403);
  }
  const lotId = id(body, 'lot');
  const lot = tx.require<Lot>('lot', lotId);
  const basis = text(body, 'basis', 300);
  const at = instant(body.identifiedAt ?? tx.at);
  if (at > tx.at) {
    fail('time_window', '批次认定时间不能晚于登记时间', 422);
  }
  const resolvesRef = optionalText(body, 'candidate', 80);
  let candidates = item.candidates;
  let candidateRef: string;
  if (resolvesRef) {
    const target = candidates.find(candidate => candidate.ref === resolvesRef);
    if (!target) {
      fail('candidate_missing', '要补齐的候选指针不存在', 422);
    }
    candidateRef = resolvesRef;
    candidates = candidates.map(candidate => candidate.ref === resolvesRef
      ? {...candidate, kind: 'lot' as const, lot: lotId, code: candidate.code ?? lotId}
      : candidate);
  } else {
    candidateRef = id(body, 'ref');
    if (candidates.some(candidate => candidate.ref === candidateRef)) {
      fail('candidate_exists', '候选编号已存在', 422);
    }
    const candidate: Candidate = {
      ref: candidateRef, kind: 'lot', lot: lotId, code: lotId, basis,
      addedAt: tx.at, addedBy: tx.actor.id, addedOrg: tx.actor.org,
    };
    candidates = [...candidates, candidate];
  }
  const identification: LotIdentification = {
    id: id(body, 'identification'), lot: lotId, candidate: candidateRef, basis,
    at, by: tx.actor.id, actorOrg: tx.actor.org,
  };
  const plants = item.plants.includes(lot.plant) ? item.plants : [...item.plants, lot.plant];
  const next = tx.change('inquiry', item, {
    candidates, identifications: [...item.identifications, identification], plants,
  });
  tx.audit({
    kind: 'inquiry.lot-identified', subject: item.id, orgs: caseOrgs(next),
    detail: {identification: identification.id, lot: lotId, candidate: candidateRef},
  });
  return next;
}

/** 生产地收件台接件。 */
export function acceptInquiry(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireCounty(tx.actor, item, 'plant');
  if (item.state !== 'registered') {
    fail('inquiry_state', '协查单当前状态不能接件');
  }
  const acceptance = {at: tx.at, by: tx.actor.id, note: optionalText(body, 'note', 300)};
  const next = tx.change('inquiry', item, {state: 'reviewing', acceptance});
  tx.audit({kind: 'inquiry.accepted', subject: item.id, orgs: caseOrgs(next), detail: acceptance});
  return next;
}

/** 生产地退请补证：列明还需哪些资料，协查单回到待补状态。 */
export function returnInquiry(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireCounty(tx.actor, item, 'plant');
  if (item.state !== 'reviewing') {
    fail('inquiry_state', '只有核验中的协查单可以退请补证');
  }
  const needed = unique(
    list(body, 'needed', 20).map(entry => text({value: entry}, 'value', 200)),
    value => value,
  );
  const request: ReturnRequest = {
    id: id(body, 'return'), at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org,
    note: text(body, 'note', 400), needed, reference: id(body, 'reference'),
  };
  const next = tx.change('inquiry', item, {state: 'returned', returnRequests: [...item.returnRequests, request]});
  tx.audit({kind: 'inquiry.returned', subject: item.id, orgs: caseOrgs(next), detail: request});
  return next;
}

/** 销售地补送资料批次；资料本身以新版本披露条目另行登记，旧确认不迁移。 */
export function supplementInquiry(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireOpen(item);
  const side = countySide(tx.actor, item);
  if (side !== 'sales' && !isStore(tx.actor, item)) {
    fail('forbidden', '只有销售地收件台或门店可以补送资料', 403);
  }
  if (item.state !== 'returned') {
    fail('inquiry_state', '只有退请补证后的协查单需要补送');
  }
  const supplement: Supplement = {
    id: id(body, 'supplement'), at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org,
    note: text(body, 'note', 400), documents: optionalIdList(body, 'documents', 40) ?? [],
  };
  if (item.supplements.some(existing => existing.id === supplement.id)) {
    fail('supplement_exists', '补送批次编号已使用', 422);
  }
  const next = tx.change('inquiry', item, {
    state: 'reviewing', supplements: [...item.supplements, supplement],
  });
  tx.audit({kind: 'inquiry.supplemented', subject: item.id, orgs: caseOrgs(next), detail: supplement});
  return next;
}

/** 生产地收件台把协查单转办给另一个县（如实际生产厂在外地）。 */
export function transferInquiry(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireOpen(item);
  requireCounty(tx.actor, item, 'plant');
  const toCounty = id(body, 'toCounty');
  if (toCounty === item.plantCounty) {
    fail('transfer_county', '转办县必须与当前承办县不同', 422);
  }
  if (toCounty === item.salesCounty) {
    fail('transfer_county', '不能把协查单转回发起销售县充当生产地协查', 422);
  }
  const transfer = {
    id: id(body, 'transfer'), at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org,
    fromCounty: item.plantCounty, toCounty, reason: text(body, 'reason', 300),
  };
  const next = tx.change('inquiry', item, {
    plantCounty: toCounty, transfers: [...item.transfers, transfer],
  });
  tx.audit({kind: 'inquiry.transferred', subject: item.id, orgs: caseOrgs(next), detail: transfer});
  return next;
}

/** 指认实际由另一厂生产，并把该厂纳入协查范围。 */
export function attributeOtherPlant(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireOpen(item);
  const side = countySide(tx.actor, item);
  const plantId = id(body, 'plant');
  const plant = tx.require<Party>('party', plantId);
  if (plant.type !== 'plant') {
    fail('wrong_party_kind', '实际生产方必须是已登记的生产厂', 422);
  }
  const plantActor = (tx.actor.role === 'plant' || tx.actor.role === 'lab' || tx.actor.role === 'warehouse') &&
    tx.actor.org === plantId;
  if (!side && !plantActor) {
    fail('not_found', '协查单不存在', 404);
  }
  const attribution = {
    id: id(body, 'attribution'), at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org,
    plant: plantId, county: plant.county, basis: text(body, 'basis', 400),
    document: id(body, 'document'),
  };
  if (item.attributions.some(existing => existing.id === attribution.id)) {
    fail('attribution_exists', '指认记录编号已使用', 422);
  }
  const plants = item.plants.includes(plantId) ? item.plants : [...item.plants, plantId];
  const next = tx.change('inquiry', item, {attributions: [...item.attributions, attribution], plants});
  tx.audit({kind: 'inquiry.plant-attributed', subject: item.id, orgs: caseOrgs(next), detail: attribution});
  return next;
}

/**
 * 对候选批次作出核验决定：确认 / 排除 / 指认另一厂。
 * 排除候选时自动解除对该候选的协查临时留置；独立召回不动。
 */
export function decideCandidate(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireOpen(item);
  if (item.state !== 'reviewing') {
    fail('inquiry_state', '只有核验中的协查单可以登记候选认定');
  }
  const ref = id(body, 'candidate');
  const candidate = item.candidates.find(entry => entry.ref === ref);
  if (!candidate) {
    fail('candidate_missing', '候选指针不存在', 422);
  }
  const verdict = choice(body, 'verdict', ['confirmed', 'excluded', 'other-plant'] as const);
  const note = text(body, 'note', 400);
  const document = optionalText(body, 'document', 80);
  const side = countySide(tx.actor, item);
  let plantId: string | undefined;
  if (verdict === 'other-plant') {
    plantId = id(body, 'plant');
    const plant = tx.require<Party>('party', plantId);
    if (plant.type !== 'plant') {
      fail('wrong_party_kind', '指认的实际生产方必须是生产厂', 422);
    }
  } else if (candidate.lot) {
    const lot = tx.require<Lot>('lot', candidate.lot);
    const plantVerifier = tx.actor.org === lot.plant &&
      (tx.actor.role === 'plant' || tx.actor.role === 'lab' || tx.actor.role === 'warehouse');
    if (!side && !plantVerifier) {
      fail('not_found', '协查单不存在', 404);
    }
  } else if (!side) {
    fail('not_found', '协查单不存在', 404);
  }
  const decision: CandidateDecision = {
    id: id(body, 'decision'), candidate: ref, verdict, at: tx.at,
    by: tx.actor.id, actorOrg: tx.actor.org, note,
  };
  if (document) {
    decision.document = document;
  }
  if (plantId) {
    decision.plant = plantId;
  }
  const patch: Partial<Inquiry> = {decisions: [...item.decisions, decision]};
  if (plantId && !item.plants.includes(plantId)) {
    patch.plants = [...item.plants, plantId];
    const plant = tx.require<Party>('party', plantId);
    patch.attributions = [...item.attributions, {
      id: 'ATTR-' + decision.id, at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org,
      plant: plantId, county: plant.county, basis: note, document: document ?? decision.id,
    }];
  }
  const next = tx.change('inquiry', item, patch);
  tx.audit({
    kind: 'inquiry.candidate-decided', subject: item.id, orgs: caseOrgs(next),
    detail: {decision: decision.id, candidate: ref, verdict, plant: plantId},
  });
  if (verdict === 'excluded') {
    liftCandidateDetentions(tx, next, ref, `候选 ${ref} 已被核验排除，解除对应临时留置`);
  }
  return next;
}

/** 生产地出具协查最终认定。 */
export function concludeInquiry(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireCounty(tx.actor, item, 'plant');
  if (item.state !== 'reviewing') {
    fail('inquiry_state', '只有核验中的协查单可以出具认定');
  }
  const conclusion = choice(body, 'conclusion',
    ['same-goods', 'different-goods', 'other-producer', 'unresolved'] as const);
  const targetCandidate = optionalText(body, 'targetCandidate', 80);
  if (targetCandidate && !item.candidates.some(candidate => candidate.ref === targetCandidate)) {
    fail('candidate_missing', '认定指向的候选不存在', 422);
  }
  if (!item.decisions.length && conclusion !== 'unresolved') {
    fail('conclusion_without_decision', '出具认定前须先对候选批次作出核验决定');
  }
  const verdict: Inquiry['verdict'] = {
    at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org, conclusion,
    targetCandidate, note: text(body, 'note', 500), document: id(body, 'document'),
  };
  const next = tx.change('inquiry', item, {state: 'resolved', verdict});
  tx.audit({kind: 'inquiry.concluded', subject: item.id, orgs: caseOrgs(next), detail: verdict});
  return next;
}

/** 销售地核对历次披露、认定与交接后归档。 */
export function closeInquiry(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireCounty(tx.actor, item, 'sales');
  if (item.state !== 'resolved' || !item.verdict) {
    fail('inquiry_state', '生产地尚未出具最终认定，不能归档');
  }
  const closed = {at: tx.at, by: tx.actor.id, document: id(body, 'document'), note: text(body, 'note', 400)};
  const next = tx.change('inquiry', item, {state: 'closed', closed});
  tx.audit({kind: 'inquiry.closed', subject: item.id, orgs: caseOrgs(next), detail: closed});
  return next;
}

/**
 * 晚到的签收短缺对账：把发货单上后确认的实收数量并入协查货量，
 * 保留调整前数量与凭据；不能覆盖已抽检、已留置的数量。
 */
export function syncReceipt(tx: Unit, body: Json): Inquiry {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  tx.assertVersion(item, version(body));
  requireOpen(item);
  const side = countySide(tx.actor, item);
  if (side !== 'sales' && !isStore(tx.actor, item)) {
    fail('forbidden', '只有销售地收件台或门店可以对账签收数量', 403);
  }
  const dispatchId = optionalText(body, 'dispatch', 80) ?? item.receipt.dispatch;
  if (!dispatchId) {
    fail('receipt_not_linked', '协查单未关联发货单，无法读取签收短缺', 422);
  }
  const dispatch = tx.require<Dispatch>('dispatch', dispatchId);
  if (!dispatch.arrival) {
    fail('receipt_not_signed', '发货单尚未签收，没有晚到的实收记录');
  }
  const lineLot = item.receipt.lot ?? dispatch.lines[0]?.lot;
  const line = dispatch.arrival.lines.find(entry => entry.lot === lineLot);
  if (!line) {
    fail('receipt_line_missing', '签收行找不到协查关联批次', 422);
  }
  const requested = body.afterUnits === undefined ? line.received : integer(body, 'afterUnits', 0, 10_000_000);
  const balance = caseBalance(tx, item);
  const committed = balance.sampledUnits + balance.activeDetainedUnits;
  if (requested < committed) {
    fail('receipt_shortage_conflict', '签收短缺后的货量少于已抽检与已留置数量，需先核对实物去向');
  }
  const adjustment = {
    id: id(body, 'adjustment'), at: tx.at, by: tx.actor.id, actorOrg: tx.actor.org,
    beforeUnits: item.goodsUnits, afterUnits: requested,
    reason: text(body, 'reason', 300), reference: id(body, 'reference'),
  };
  const next = tx.change('inquiry', item, {
    goodsUnits: requested,
    receiptAdjustments: [...item.receiptAdjustments, adjustment],
    receipt: {...item.receipt, code: dispatch.arrival.code},
  });
  tx.audit({kind: 'inquiry.receipt-reconciled', subject: item.id, orgs: caseOrgs(next), detail: adjustment});
  return next;
}

export function inquiryList(view: View, actor: Actor): Inquiry[] {
  return view.all<Inquiry>('inquiry')
    .filter(item => caseAccess(view, actor, item) !== null)
    .sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id));
}
