import type {Entity, Unit, View} from '../core/store.js';
import {canonical} from '../core/store.js';
import {digest} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {choice, fail, id, text, version} from '../core/input.js';
import type {Json} from '../core/input.js';
import type {AgreementVersion} from '../commission/agreement.js';
import type {Artwork} from '../commission/artwork.js';
import type {Filing} from '../commission/filing.js';
import type {Inspection} from '../plant/clearance.js';
import type {PackagingProof, Lot} from '../plant/lots.js';
import type {Dispatch} from '../market/dispatch.js';
import {countySide} from './case.js';
import {requireOpen} from './model.js';
import type {Inquiry} from './model.js';

/**
 * 协查资料披露条目：每条绑定一个不可变的台账记录版本并冻结快照。
 * 对某一条目的确认只对该版本负责；补送新版会产生新条目，
 * 旧条目上的确认不会自动迁移或变成同意新版。
 */

export type MaterialRefKind =
  | 'agreement-version'
  | 'inspection'
  | 'packaging-proof'
  | 'artwork'
  | 'lot'
  | 'filing'
  | 'dispatch'
  | 'document';

export type MaterialCheckResult = 'confirmed' | 'returned';

export interface MaterialCheck {
  id: string;
  result: MaterialCheckResult;
  note: string;
  reference: string;
  at: string;
  by: string;
  actorOrg: string;
}

export interface InquiryMaterial extends Entity {
  inquiry: string;
  side: 'sales' | 'production';
  category: string;
  refKind: MaterialRefKind;
  refId: string;
  candidate: string;
  lot?: string;
  plant?: string;
  purpose: string;
  fingerprint: string;
  /** 披露当时冻结的记录原样快照，后续委托变更/补报不影响回查 */
  snapshot: unknown;
  disclosedAt: string;
  disclosedBy: string;
  disclosedOrg: string;
  supplement?: string;
  checks: MaterialCheck[];
}

function snapshotFor(tx: Unit, kind: MaterialRefKind, refId: string, item: Inquiry, candidateRef: string, body: Json):
  {snapshot: unknown; lot?: string; plant?: string; category: string} {
  const candidate = item.candidates.find(entry => entry.ref === candidateRef);
  if (!candidate) {
    fail('candidate_missing', '资料必须挂到协查单上的候选指针', 422);
  }
  const candidateLot = candidate.lot ? tx.require<Lot>('lot', candidate.lot) : undefined;
  const requireCandidateLot = () => {
    if (!candidateLot) {
      fail('material_scope', '该资料需要候选已补齐工厂批号', 422);
    }
    return candidateLot;
  };
  switch (kind) {
    case 'agreement-version': {
      const contract = tx.require<AgreementVersion>('agreementVersion', refId);
      const lot = requireCandidateLot();
      // 候选批次生产时使用的旧版本必须属于同一委托；协查期间补报的修订新版
      // （同 agreementId 的其他版本）可作为新资料条目披露，但核验各自独立。
      if (contract.agreementId !== lot.agreementId) {
        fail('material_scope', '披露的委托版本与该候选批次不属于同一委托关系');
      }
      return {snapshot: contract, lot: lot.id, plant: contract.plant, category: '委托版本'};
    }
    case 'inspection': {
      const inspection = tx.require<Inspection>('inspection', refId);
      const lot = requireCandidateLot();
      if (inspection.lot !== lot.id) {
        fail('material_scope', '原检验记录不属于该候选批次');
      }
      return {snapshot: inspection, lot: lot.id, plant: lot.plant, category: '原检验记录'};
    }
    case 'packaging-proof': {
      const proof = tx.require<PackagingProof>('packaging', refId);
      const lot = requireCandidateLot();
      if (proof.lot !== lot.id) {
        fail('material_scope', '包装清点记录不属于该候选批次');
      }
      return {snapshot: proof, lot: lot.id, plant: lot.plant, category: '实贴清点'};
    }
    case 'artwork': {
      const artwork = tx.require<Artwork>('artwork', refId);
      const lot = requireCandidateLot();
      if (artwork.id !== lot.artwork) {
        fail('material_scope', '标签核准记录与该候选批次实贴标签不符');
      }
      return {snapshot: artwork, lot: lot.id, plant: artwork.plant, category: '标签核准'};
    }
    case 'lot': {
      const lot = tx.require<Lot>('lot', refId);
      const target = requireCandidateLot();
      if (lot.id !== target.id) {
        fail('material_scope', '批次记录与候选批次不一致');
      }
      return {snapshot: lot, lot: lot.id, plant: lot.plant, category: '批次台账'};
    }
    case 'filing': {
      const filing = tx.require<Filing>('filing', refId);
      const lot = requireCandidateLot();
      const filedContract = tx.require<AgreementVersion>('agreementVersion', filing.agreementVersion);
      if (filedContract.agreementId !== lot.agreementId) {
        fail('material_scope', '属地申报对应的委托与候选批次不属于同一委托关系');
      }
      return {snapshot: filing, lot: lot.id, plant: filedContract.plant, category: '属地申报'};
    }
    case 'dispatch': {
      const dispatch = tx.require<Dispatch>('dispatch', refId);
      const lot = requireCandidateLot();
      if (!dispatch.lines.some(line => line.lot === lot.id)) {
        fail('material_scope', '发货单不含该候选批次行');
      }
      return {snapshot: dispatch, lot: lot.id, plant: dispatch.plant, category: '分拨签收'};
    }
    case 'document': {
      // 合成资料：正文给出单据标题与说明，编号即 refId，同样冻结。
      return {
        snapshot: {
          kind: 'synthetic-document', reference: refId,
          title: text(body, 'title', 120),
          note: typeof body.note === 'string' && body.note.trim() ? text(body, 'note', 400) : '',
        },
        category: '合成资料',
      };
    }
  }
}

export function materialsFor(view: View, inquiryId: string): InquiryMaterial[] {
  return view.all<InquiryMaterial>('inquiryMaterial')
    .filter(row => row.inquiry === inquiryId)
    .sort((a, b) => a.disclosedAt.localeCompare(b.disclosedAt) || a.id.localeCompare(b.id));
}

/** 把一份生产资料的特定版本披露进协查单，冻结快照并限定在候选范围内。 */
export function discloseMaterial(tx: Unit, body: Json): InquiryMaterial {
  const item = tx.require<Inquiry>('inquiry', id(body, 'inquiry'));
  requireOpen(item);
  const materialId = id(body, 'material');
  if (tx.find<InquiryMaterial>('inquiryMaterial', materialId)) {
    fail('already_exists', '资料条目编号已登记');
  }
  const candidateRef = id(body, 'candidate');
  const kind = choiceKind(body, 'refKind');
  const refId = id(body, 'refId');
  const purpose = text(body, 'purpose', 300);
  const actor = tx.actor;
  const side = body.side === undefined
    ? (countySide(actor, item) === 'sales' || (actor.role === 'warehouse' && actor.org === item.store) ? 'sales' : 'production')
    : choice(body, 'side', ['sales', 'production'] as const);
  // 权限：两县台、门店、候选批次的厂方/品牌均可披露其有权的记录；
  // 快照范围校验保证只能打开确认来件所需的候选资料。
  const sideCounty = countySide(actor, item);
  const isStore = actor.role === 'warehouse' && actor.org === item.store;
  if (!sideCounty && !isStore && actor.role !== 'plant' && actor.role !== 'lab' && actor.role !== 'brand') {
    fail('not_found', '协查单不存在', 404);
  }
  const resolved = snapshotFor(tx, kind, refId, item, candidateRef, body);
  const candidate = item.candidates.find(entry => entry.ref === candidateRef)!;
  if (resolved.lot) {
    const lot = tx.require<Lot>('lot', resolved.lot);
    if (actor.role === 'plant' || actor.role === 'lab' || actor.role === 'warehouse') {
      if (actor.org !== lot.plant && !sideCounty && !isStore) {
        fail('not_found', '协查单不存在', 404);
      }
    }
    if (actor.role === 'brand' && actor.org !== lot.brand && !sideCounty) {
      fail('not_found', '协查单不存在', 404);
    }
  }
  const fingerprint = digest(canonical({refKind: kind, refId, snapshot: resolved.snapshot}));
  const material: InquiryMaterial = {
    id: materialId, revision: 1, inquiry: item.id, side, category: resolved.category,
    refKind: kind, refId, candidate: candidateRef, purpose, fingerprint,
    snapshot: resolved.snapshot, disclosedAt: tx.at, disclosedBy: actor.id,
    disclosedOrg: actor.org, checks: [],
    ...(resolved.lot ? {lot: resolved.lot} : {}),
    ...(resolved.plant ? {plant: resolved.plant} : {}),
    ...(body.supplement === undefined ? {} : {supplement: id(body, 'supplement')}),
  };
  tx.insert<InquiryMaterial>('inquiryMaterial', material);
  tx.audit({
    kind: 'inquiry.material-disclosed', subject: item.id,
    orgs: [...new Set([...requireCaseOrgs(item), actor.org])],
    detail: {material: materialId, candidate: candidateRef, refKind: kind, refId,
      category: resolved.category, fingerprint, side},
  });
  return material;
}

function requireCaseOrgs(item: Inquiry): string[] {
  return [item.salesCounty, item.plantCounty, item.originalPlantCounty, item.store, ...item.plants];
}

function choiceKind(row: Json, field: string): MaterialRefKind {
  const value = row[field];
  const allowed: readonly MaterialRefKind[] = [
    'agreement-version', 'inspection', 'packaging-proof', 'artwork', 'lot', 'filing', 'dispatch', 'document',
  ];
  if (typeof value !== 'string' || !allowed.includes(value as MaterialRefKind)) {
    fail('invalid_choice', '选项无效：' + field, 422);
  }
  return value as MaterialRefKind;
}

/**
 * 生产地核验方对某一版资料登记确认或退回。
 * 确认记录锚定具体资料条目（即具体版本快照）；新版资料是新条目，
 * 不会继承也不会覆盖旧条目的结论。
 */
export function verifyMaterial(tx: Unit, body: Json): InquiryMaterial {
  const material = tx.require<InquiryMaterial>('inquiryMaterial', id(body, 'material'));
  tx.assertVersion(material, version(body));
  const item = tx.require<Inquiry>('inquiry', material.inquiry);
  requireOpen(item);
  const actor = tx.actor;
  const county = countySide(actor, item);
  const plantVerifier = (actor.role === 'plant' || actor.role === 'lab' || actor.role === 'warehouse') &&
    material.plant === actor.org;
  if (county !== 'plant' && !plantVerifier) {
    fail('not_found', '资料条目不存在或不由生产地核验', 404);
  }
  const result = choice(body, 'result', ['confirmed', 'returned'] as const);
  const check: MaterialCheck = {
    id: id(body, 'check'), result,
    note: text(body, 'note', 400), reference: id(body, 'reference'),
    at: tx.at, by: actor.id, actorOrg: actor.org,
  };
  if (material.checks.some(existing => existing.id === check.id)) {
    fail('check_exists', '核验记录编号已使用', 422);
  }
  const next = tx.change<InquiryMaterial>('inquiryMaterial', material, {checks: [...material.checks, check]});
  tx.audit({
    kind: 'inquiry.material-verified', subject: item.id,
    orgs: [...new Set([...requireCaseOrgs(item), actor.org])],
    detail: {material: material.id, refId: material.refId, check: check.id, result},
  });
  return next;
}

/** 资料条目的当前核验状态（取最近一次核验结论；无记录为未核验）。 */
export function materialReviewState(material: InquiryMaterial): MaterialCheckResult | 'unverified' {
  return material.checks.at(-1)?.result ?? 'unverified';
}

// 供 desk 层判断 Actor 访问，避免重复实现。
export function materialVisibleTo(material: InquiryMaterial, actor: Actor, visibleLotIds: Set<string>): boolean {
  if (actor.role === 'regulator') {
    return true;
  }
  if (actor.role === 'warehouse' && actor.org === material.disclosedOrg) {
    return true;
  }
  if (material.lot && visibleLotIds.has(material.lot)) {
    return true;
  }
  if (material.plant === actor.org) {
    return true;
  }
  return false;
}
