import type {Entity, View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {fail} from '../core/input.js';
import type {Instant} from '../core/input.js';
import type {Lot} from '../plant/lots.js';

/**
 * 跨县协查：销售地收件台发起协查单，生产地收件台接件核验。
 * 协查单是跨县通道里的唯一聚合根；候选批次、批次认定、历次决定、
 * 交接与补报都以追加记录或版本化快照保留，旧结论不被后续认定改写。
 */

export type InquiryState = 'registered' | 'reviewing' | 'returned' | 'resolved' | 'closed';
export type CandidateKind = 'lot' | 'carton' | 'label';
export type CandidateVerdict = 'confirmed' | 'excluded' | 'other-plant';

export interface Candidate {
  /** 协查单内的候选编号，如 C1 */
  ref: string;
  kind: CandidateKind;
  /** 外箱号码、包装印刷批号或标签号等现场原始指认 */
  code?: string;
  /** 补齐工厂批号后对应的台账批次 */
  lot?: string;
  labelProduct?: string;
  labelProducer?: string;
  basis: string;
  addedAt: Instant;
  addedBy: string;
  addedOrg: string;
}

export interface CandidateDecision {
  id: string;
  candidate: string;
  verdict: CandidateVerdict;
  at: Instant;
  by: string;
  actorOrg: string;
  note: string;
  document?: string;
  /** verdict=other-plant 时指认的实际生产厂 */
  plant?: string;
}

export interface LotIdentification {
  id: string;
  lot: string;
  /** 本次认定补齐的原始候选指针；无则为新增候选 */
  candidate?: string;
  basis: string;
  at: Instant;
  by: string;
  actorOrg: string;
}

export interface ReceiptEvidence {
  kind: 'dispatch-receipt' | 'document';
  /** 实际收货凭据编号（签收回执号或合成单据号） */
  reference: string;
  dispatch?: string;
  /** 关联发货行对应的批次 */
  lot?: string;
  code?: string;
  document?: string;
  receivedAt: Instant;
  /** 登记移交时凭据指向的货量（零售包装数） */
  registeredUnits: number;
}

export interface ReceiptAdjustment {
  id: string;
  at: Instant;
  by: string;
  actorOrg: string;
  beforeUnits: number;
  afterUnits: number;
  reason: string;
  reference: string;
}

export interface CountyTransfer {
  id: string;
  at: Instant;
  by: string;
  actorOrg: string;
  fromCounty: string;
  toCounty: string;
  reason: string;
}

export interface PlantAttribution {
  id: string;
  at: Instant;
  by: string;
  actorOrg: string;
  plant: string;
  county: string;
  basis: string;
  document: string;
}

export interface ReturnRequest {
  id: string;
  at: Instant;
  by: string;
  actorOrg: string;
  note: string;
  needed: string[];
  reference: string;
}

export interface Supplement {
  id: string;
  at: Instant;
  by: string;
  actorOrg: string;
  note: string;
  documents: string[];
}

export interface InquiryVerdict {
  at: Instant;
  by: string;
  actorOrg: string;
  conclusion: 'same-goods' | 'different-goods' | 'other-producer' | 'unresolved';
  targetCandidate?: string;
  note: string;
  document: string;
}

export interface Inquiry extends Entity {
  id: string;
  revision: number;
  /** 销售地县编号（发起方属地账号机构号） */
  salesCounty: string;
  /** 当前承办的生产地县编号；转办后变化 */
  plantCounty: string;
  /** 最初受理的生产地县，转办后仍保留查档权限 */
  originalPlantCounty: string;
  /** 现场门店机构号（warehouse 岗位账号） */
  store: string;
  storeName: string;
  /** 门店最先登记的外箱号码 */
  cartonNo: string;
  observed?: {product?: string; labelCode?: string; producerText?: string};
  receipt: ReceiptEvidence;
  /** 本次协查覆盖的现场货量（零售包装单位） */
  goodsUnits: number;
  goodsDescription: string;
  state: InquiryState;
  openedAt: Instant;
  openedBy: string;
  candidates: Candidate[];
  decisions: CandidateDecision[];
  identifications: LotIdentification[];
  receiptAdjustments: ReceiptAdjustment[];
  transfers: CountyTransfer[];
  attributions: PlantAttribution[];
  returnRequests: ReturnRequest[];
  supplements: Supplement[];
  acceptance?: {at: Instant; by: string; note?: string};
  verdict?: InquiryVerdict;
  closed?: {at: Instant; by: string; document: string; note: string};
  /** 参与协查的生产厂机构号（候选批次厂 + 指认厂） */
  plants: string[];
}

/** 协查单事件需要投递到的全部机构，保证两地与门店可核对同一时间线。 */
export function caseOrgs(item: Inquiry): string[] {
  return [...new Set([
    item.salesCounty,
    item.originalPlantCounty,
    item.plantCounty,
    item.store,
    ...item.plants,
  ])];
}

export type CaseAccess = 'county' | 'store' | 'scoped';

/**
 * 访问范围：两县收件台与门店可见整张协查单；
 * 候选批次涉及的生产厂/品牌只开放确认来件所需的候选与资料范围。
 */
export function caseAccess(view: View, actor: Actor, item: Inquiry): CaseAccess | null {
  if (actor.role === 'regulator' &&
      [item.salesCounty, item.plantCounty, item.originalPlantCounty].includes(actor.org)) {
    return 'county';
  }
  if (actor.role === 'warehouse' && actor.org === item.store) {
    return 'store';
  }
  if (actor.role === 'plant' || actor.role === 'lab' || actor.role === 'warehouse') {
    if (item.plants.includes(actor.org)) {
      return 'scoped';
    }
  }
  if (actor.role === 'brand') {
    const lotIds = new Set(item.candidates.map(candidate => candidate.lot).filter((lot): lot is string => Boolean(lot)));
    for (const lotId of lotIds) {
      const lot = view.find<Lot>('lot', lotId);
      if (lot?.brand === actor.org) {
        return 'scoped';
      }
    }
  }
  return null;
}

export function requireCaseAccess(view: View, actor: Actor, item: Inquiry): CaseAccess {
  const access = caseAccess(view, actor, item);
  if (!access) {
    fail('not_found', '协查单不存在', 404);
  }
  return access;
}

export function requireOpen(item: Inquiry): void {
  if (item.state === 'closed') {
    fail('inquiry_closed', '协查单已办结归档，不能再登记新的办理事实');
  }
}

/** 候选批次涉及的全部台账批次号。 */
export function candidateLotIds(item: Inquiry): string[] {
  return [...new Set(item.candidates.map(candidate => candidate.lot).filter((lot): lot is string => Boolean(lot)))];
}
