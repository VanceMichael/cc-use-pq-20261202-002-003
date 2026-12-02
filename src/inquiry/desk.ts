import type {View} from '../core/store.js';
import type {Actor} from '../core/access.js';
import {pageArguments} from '../core/http.js';
import {fail} from '../core/input.js';
import {inquiryList} from './case.js';
import {materialsFor, materialReviewState} from './materials.js';
import type {InquiryMaterial} from './materials.js';
import {caseBalance, detentionsFor, samplesFor} from './physical.js';
import type {InquiryDetention, Sample} from './physical.js';
import {caseAccess, requireCaseAccess} from './model.js';
import type {Inquiry} from './model.js';
import type {Lot} from '../plant/lots.js';

interface CandidateState {
  ref: string;
  kind: string;
  lot?: string;
  code?: string;
  basis: string;
  addedAt: string;
  latestDecision?: Inquiry['decisions'][number];
  decisions: Inquiry['decisions'];
  identification?: Inquiry['identifications'][number];
}

function candidateStates(item: Inquiry): CandidateState[] {
  return item.candidates.map(candidate => {
    const decisions = item.decisions.filter(decision => decision.candidate === candidate.ref);
    const identification = item.identifications
      .filter(entry => entry.candidate === candidate.ref)
      .at(-1);
    return {
      ref: candidate.ref, kind: candidate.kind, lot: candidate.lot, code: candidate.code,
      basis: candidate.basis, addedAt: candidate.addedAt,
      latestDecision: decisions.at(-1), decisions, identification,
    };
  });
}

/** 协查单查件：两县/门店看全量；厂方与品牌只看确认来件所需的范围。 */
export function inquiryView(view: View, actor: Actor, inquiryId: string) {
  const item = view.require<Inquiry>('inquiry', inquiryId);
  const access = requireCaseAccess(view, actor, item);
  const allSamples = samplesFor(view, inquiryId);
  const allDetentions = detentionsFor(view, inquiryId);
  const allMaterials = materialsFor(view, inquiryId);
  const balance = caseBalance(view, item);
  const states = candidateStates(item);

  if (access === 'county' || access === 'store') {
    return {
      access,
      inquiry: item,
      balance,
      candidateStates: states,
      samples: allSamples,
      detentions: allDetentions,
      materials: allMaterials.map(withReview),
    };
  }

  // 厂方/品牌的受限投影：只开放其候选批次对应的资料、留置与本机构保管的封样。
  const visibleLotIds = new Set<string>();
  for (const candidate of item.candidates) {
    if (!candidate.lot) {
      continue;
    }
    const lot = view.find<Lot>('lot', candidate.lot);
    if (!lot) {
      continue;
    }
    if ((actor.role === 'brand' && lot.brand === actor.org) ||
        ((actor.role === 'plant' || actor.role === 'lab' || actor.role === 'warehouse') &&
          lot.plant === actor.org)) {
      visibleLotIds.add(lot.id);
    }
  }
  const visibleCandidateRefs = new Set(
    states.filter(state => state.lot && visibleLotIds.has(state.lot)).map(state => state.ref),
  );
  for (const decision of item.decisions) {
    if (decision.plant === actor.org) {
      visibleCandidateRefs.add(decision.candidate);
    }
  }
  const samples = allSamples.filter(sample =>
    sample.custodianOrg === actor.org ||
    sample.inTransitTo === actor.org ||
    sample.custody.some(entry => entry.fromOrg === actor.org || entry.toOrg === actor.org) ||
    sample.candidateRefs.some(ref => visibleCandidateRefs.has(ref)));
  const detentions = allDetentions.filter(detention =>
    (detention.lot && visibleLotIds.has(detention.lot)) ||
    (detention.candidate && visibleCandidateRefs.has(detention.candidate)));
  const materials = allMaterials.filter(material =>
    (material.lot && visibleLotIds.has(material.lot)) ||
    material.plant === actor.org ||
    (material.candidate && visibleCandidateRefs.has(material.candidate))).map(withReview);
  return {
    access,
    inquiry: item,
    balance: null,
    scope: {visibleLots: [...visibleLotIds], visibleCandidates: [...visibleCandidateRefs]},
    candidateStates: states.filter(state => visibleCandidateRefs.has(state.ref)),
    samples,
    detentions,
    materials,
  };
}

function withReview(material: InquiryMaterial) {
  return {...material, reviewState: materialReviewState(material)};
}

/** 协查单队列：按账号参与的县、门店或生产厂过滤。 */
export function inquiryQueue(view: View, actor: Actor) {
  return inquiryList(view, actor).map(item => {
    const access = caseAccess(view, actor, item);
    const materials = materialsFor(view, item.id);
    const detentions = detentionsFor(view, item.id);
    const balance = caseBalance(view, item);
    return {
      id: item.id,
      access,
      state: item.state,
      salesCounty: item.salesCounty,
      plantCounty: item.plantCounty,
      store: item.store,
      storeName: item.storeName,
      cartonNo: item.cartonNo,
      openedAt: item.openedAt,
      goodsUnits: item.goodsUnits,
      candidateCount: item.candidates.length,
      decidedCount: item.decisions.length,
      materialCount: materials.length,
      unverifiedMaterials: materials.filter(material => materialReviewState(material) === 'unverified').length,
      activeDetentionUnits: balance.activeDetainedUnits,
      sampledUnits: balance.sampledUnits,
      flowableUnits: balance.flowableUnits,
      verdict: item.verdict?.conclusion ?? null,
    };
  }).sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id));
}

/** 协查单时间线分页：事件按机构投递，两县与门店可核对历次办理。 */
export function inquiryHistory(view: View, actor: Actor, inquiryId: string, search: URLSearchParams) {
  const item = view.require<Inquiry>('inquiry', inquiryId);
  requireCaseAccess(view, actor, item);
  const {after, limit} = pageArguments(search);
  const events = view.activity(item.id, after, limit + 1, actor.org);
  const shown = events.slice(0, limit);
  return {events: shown, next: events.length > limit ? shown.at(-1)?.sequence ?? null : null};
}

/** 单条封样查件（参与方可按保管链核对）。 */
export function sampleView(view: View, actor: Actor, sampleId: string): Sample {
  const sample = view.require<Sample>('inquirySample', sampleId);
  const item = view.require<Inquiry>('inquiry', sample.inquiry);
  const access = requireCaseAccess(view, actor, item);
  if (access === 'scoped') {
    const involved = sample.custodianOrg === actor.org || sample.inTransitTo === actor.org ||
      sample.custody.some(entry => entry.fromOrg === actor.org || entry.toOrg === actor.org) ||
      item.plants.includes(actor.org);
    if (!involved) {
      fail('not_found', '封样记录不存在', 404);
    }
  }
  return sample;
}

/** 单条留置查件。 */
export function detentionView(view: View, actor: Actor, detentionId: string): InquiryDetention {
  const detention = view.require<InquiryDetention>('inquiryDetention', detentionId);
  const item = view.require<Inquiry>('inquiry', detention.inquiry);
  const access = requireCaseAccess(view, actor, item);
  if (access === 'scoped' && detention.lot) {
    const lot = view.find<Lot>('lot', detention.lot);
    if (!lot || lot.plant !== actor.org) {
      fail('not_found', '留置记录不存在', 404);
    }
  }
  return detention;
}
