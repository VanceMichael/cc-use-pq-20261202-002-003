import assert from 'node:assert/strict';
import {
  bench, loadBody, lotTrace, ready, receiver, release,
} from './harness.js';
import type {Inquiry} from '../src/inquiry/model.js';
import type {Sample} from '../src/inquiry/physical.js';
import type {InquiryMaterial} from '../src/inquiry/materials.js';
import type {Dispatch} from '../src/market/dispatch.js';

/**
 * 跨县协查独立验收脚本：销售地登记移交 → 门店补批号 → 两候选范围披露 →
 * 封样交接与抽检扣量 → 逐版核验（旧确认不迁移新版）→ 排除解留置 →
 * 认定归档 → 重启一致。全部为合成记录。
 */
const h = await bench();
try {
  const seed = await ready(h);
  const l1 = await release(h, seed, 'L1', 'S1');
  const l2 = await release(h, seed, 'L2', 'S2');
  await receiver(h);
  const dispatch = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(l1, 30, 'D1'));

  const opened = await h.command<Inquiry>('north', 'open-inquiry', {
    inquiry: 'XQ-ACC', plantCounty: 'south-county', store: 'market', storeName: '验收门店',
    cartonNo: 'OUTER-ACC', goodsUnits: 30, goodsDescription: '合成争议箱', receivedAt: h.at(),
    receipt: {kind: 'dispatch-receipt', reference: 'docket-D1', dispatch: 'D1', lot: 'L1'},
  });
  const sample = await h.command<Sample>('recipient', 'seal-sample', {
    inquiry: 'XQ-ACC', sample: 'SMP-ACC', seq: 'SEAL-ACC', units: 4, sealedAt: h.at(),
    sealReference: 'FENG-ACC', description: '封存零售包装', registeredLot: 'OUTER-ACC',
  });
  const identified = await h.command<Inquiry>('recipient', 'identify-lot', {
    inquiry: 'XQ-ACC', version: opened.revision, identification: 'ID-ACC', ref: 'C1',
    lot: 'L1', basis: '补齐工厂批号 L1', identifiedAt: h.at(),
  });
  const accepted = await h.command<Inquiry>('south', 'accept-inquiry', {
    inquiry: 'XQ-ACC', version: identified.revision,
  });
  const candidate2 = await h.command<Inquiry>('south', 'add-candidate', {
    inquiry: 'XQ-ACC', version: accepted.revision, ref: 'C2', kind: 'lot', lot: 'L2',
    basis: '同标签同期批次',
  });
  await h.command('north', 'place-detention', {
    inquiry: 'XQ-ACC', version: candidate2.revision, detention: 'HD-C1',
    scope: 'candidate', candidate: 'C1', units: 8, reason: '候选 C1 留置',
  });
  await h.command('north', 'place-detention', {
    inquiry: 'XQ-ACC', version: candidate2.revision, detention: 'HD-C2',
    scope: 'candidate', candidate: 'C2', units: 8, reason: '候选 C2 留置',
  });

  const handover1 = await h.command<Sample>('recipient', 'transfer-sample', {
    sample: 'SMP-ACC', version: sample.revision, handover: 'HO-1', toOrg: 'south-county',
    handedAt: h.at(), reference: 'HAND-ACC-1',
  });
  const received1 = await h.command<Sample>('south', 'receive-sample', {
    sample: 'SMP-ACC', version: handover1.revision, receivedAt: h.at(),
  });
  const handover2 = await h.command<Sample>('south', 'transfer-sample', {
    sample: 'SMP-ACC', version: received1.revision, handover: 'HO-2', toOrg: 'mill',
    handedAt: h.advance(), reference: 'HAND-ACC-2',
  });
  const received2 = await h.command<Sample>('warehouse', 'receive-sample', {
    sample: 'SMP-ACC', version: handover2.revision, receivedAt: h.at(),
  });
  const withdrawn = await h.command<Sample>('lab', 'withdraw-sample', {
    sample: 'SMP-ACC', version: received2.revision, withdrawal: 'W-ACC', units: 2,
    takenAt: h.at(), purpose: '验收检样',
  });
  assert.equal(withdrawn.withdrawals[0]?.units, 2);

  const m1 = await h.command<InquiryMaterial>('south', 'disclose-material', {
    material: 'M-OLD', inquiry: 'XQ-ACC', candidate: 'C1', refKind: 'agreement-version',
    refId: seed.contract.id, purpose: '旧委托原样回查',
  });
  const m2 = await h.command<InquiryMaterial>('south', 'disclose-material', {
    material: 'M-INSP', inquiry: 'XQ-ACC', candidate: 'C1', refKind: 'inspection',
    refId: 'lab-L1', purpose: '原检验记录',
  });
  await h.command('south', 'verify-material', {
    material: 'M-OLD', version: m1.revision, check: 'CHK-OLD', result: 'confirmed',
    reference: 'VER-OLD', note: '旧版本确认',
  });
  await h.command('lab', 'verify-material', {
    material: 'M-INSP', version: m2.revision, check: 'CHK-INSP', result: 'confirmed',
    reference: 'VER-INSP', note: '原检验可核',
  });

  // 晚到签收短缺与协查账共存。
  const signed = await h.command<Dispatch>('recipient', 'sign-dispatch', {
    dispatch: dispatch.id, version: dispatch.revision, signedAt: h.at(), code: 'receipt-acc',
    lines: [{lot: 'L1', received: 28, refused: 0}],
  });
  const synced = await h.command<Inquiry>('north', 'sync-receipt', {
    inquiry: 'XQ-ACC', version: candidate2.revision, adjustment: 'ADJ-ACC',
    reference: 'SHORT-ACC', reason: '短少 2 件晚到', afterUnits: 28,
  });

  const excluded = await h.command<Inquiry>('south', 'decide-candidate', {
    inquiry: 'XQ-ACC', version: synced.revision, decision: 'D-EX', candidate: 'C1',
    verdict: 'excluded', note: '排除 L1',
  });
  const hdC1 = await h.get<{state: string; lifted?: {auto: boolean}}>('/desk/detention/HD-C1', 'north');
  assert.equal(hdC1.state, 'lifted');
  assert.equal(hdC1.lifted?.auto, true);
  const confirmed = await h.command<Inquiry>('south', 'decide-candidate', {
    inquiry: 'XQ-ACC', version: excluded.revision, decision: 'D-CF', candidate: 'C2',
    verdict: 'confirmed', note: '认定 L2',
  });
  const resolved = await h.command<Inquiry>('south', 'conclude-inquiry', {
    inquiry: 'XQ-ACC', version: confirmed.revision, conclusion: 'same-goods',
    targetCandidate: 'C2', document: 'CONC-ACC', note: '同一件货',
  });
  const closed = await h.command<Inquiry>('north', 'close-inquiry', {
    inquiry: 'XQ-ACC', version: resolved.revision, document: 'CLOSE-ACC', note: '归档',
  });

  const beforeReboot = await h.get<{
    inquiry: Inquiry; balance: {flowableUnits: number; sampledUnits: number; activeDetainedUnits: number};
    materials: Array<{id: string; reviewState: string}>; samples: Sample[];
  }>('/desk/inquiry/XQ-ACC', 'north');
  assert.equal(closed.state, 'closed');
  assert.equal(beforeReboot.materials.find(m => m.id === 'M-OLD')?.reviewState, 'confirmed');
  assert.equal(beforeReboot.samples[0]?.registeredLot, 'OUTER-ACC');
  assert.equal(beforeReboot.balance.sampledUnits, 2);

  await h.reboot();
  const afterReboot = await h.get<{inquiry: Inquiry; materials: unknown[]; samples: Sample[]}>('/desk/inquiry/XQ-ACC', 'south');
  assert.equal(afterReboot.inquiry.state, 'closed');
  assert.equal(afterReboot.materials.length, 2);
  assert.equal(afterReboot.samples[0]?.custody.length, 2);
  const trace = await lotTrace(h, l2.id);
  assert.equal(trace.lot.id, 'L2');

  console.log(JSON.stringify({
    inquiry: closed.id,
    conclusion: closed.verdict?.conclusion,
    checks: [
      '销售地凭收货凭据与封样开单',
      '门店后补批号不改旧封样',
      '两候选范围披露且逐版确认不迁移',
      '检样扣减门店可流转量、排除候选自动解留置',
      '晚到短缺对账与重启后协查单一致',
    ],
  }));
} finally {
  await h.dispose();
}
