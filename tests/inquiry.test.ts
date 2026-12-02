import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bench, loadBody, ready, receiver, release, terms,
} from './harness.js';
import type {Bench} from './harness.js';
import type {Inquiry} from '../src/inquiry/model.js';
import type {CaseBalance, InquiryDetention, Sample} from '../src/inquiry/physical.js';
import type {InquiryMaterial} from '../src/inquiry/materials.js';
import type {Agreement} from '../src/commission/agreement.js';
import type {Dispatch} from '../src/market/dispatch.js';
import type {Lot} from '../src/plant/lots.js';

interface InquiryViewBody {
  access: 'county' | 'store' | 'scoped';
  inquiry: Inquiry;
  balance: CaseBalance | null;
  candidateStates: Array<{ref: string; lot?: string; latestDecision?: {verdict: string}}>;
  samples: Sample[];
  detentions: InquiryDetention[];
  materials: Array<InquiryMaterial & {reviewState: string}>;
  scope?: {visibleLots: string[]; visibleCandidates: string[]};
}

const view = (h: Bench, actor: string, id = 'XQ1') =>
  h.get<InquiryViewBody>('/desk/inquiry/' + id, actor as never);

test('跨县协查主流程：外箱先登记、批号后补齐、两候选范围披露、逐版确认不迁移、封样去向可追', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const l1 = await release(h, seed, 'L1', 'S1');
  const l2 = await release(h, seed, 'L2', 'S2');
  await receiver(h);
  await h.command<Dispatch>('warehouse', 'dispatch', loadBody(l1, 40, 'D1'));

  // 销售地收件台按门店收货凭据开单，此时只有外箱号码与现场标签指认。
  const opened = await h.command<Inquiry>('north', 'open-inquiry', {
    inquiry: 'XQ1', plantCounty: 'south-county', store: 'market',
    storeName: '示范门店收货台', cartonNo: 'OUTER-77', goodsUnits: 40,
    goodsDescription: '外箱内为零售装谷物脆片', receivedAt: h.at(),
    receipt: {kind: 'document', reference: 'SHOP-REC-01', document: 'SYN-RECEIPT-01'},
    observed: {product: '演示谷物脆片', labelCode: 'MARK-?', producerText: '标签标注示范谷物工厂'},
  });
  assert.equal(opened.state, 'registered');
  assert.equal(opened.candidates.length, 0);

  // 门店当场封存部分零售包装；封样记录里保留的是封存当时的号码。
  h.advance();
  const s1 = await h.command<Sample>('recipient', 'seal-sample', {
    inquiry: 'XQ1', sample: 'SMP1', seq: 'SEAL-01', units: 4, sealedAt: h.at(),
    sealReference: 'FENG-TIAO-01', description: '外箱内封存零售包装 4 袋',
    registeredLot: '外箱喷码 OUTER-77',
  });
  assert.equal(s1.custodianOrg, 'market');

  // 几天后门店补齐工厂批号：认定落在协查单上，封样记录不得被改写。
  h.advance(60 * 24 * 3);
  const identified = await h.command<Inquiry>('recipient', 'identify-lot', {
    inquiry: 'XQ1', version: opened.revision, identification: 'ID1', ref: 'C1',
    lot: 'L1', basis: '补拆内包装见工厂批号 L1', identifiedAt: h.at(),
  });
  assert.equal(identified.identifications[0]?.lot, 'L1');
  assert.equal(identified.candidates[0]?.ref, 'C1');

  // 生产地接件，并把比对到的第二批加入候选：证据同时指向两批货。
  h.advance();
  const accepted = await h.command<Inquiry>('south', 'accept-inquiry', {
    inquiry: 'XQ1', version: identified.revision, note: '南县收件台接件',
  });
  h.advance();
  const c2 = await h.command<Inquiry>('south', 'add-candidate', {
    inquiry: 'XQ1', version: accepted.revision, ref: 'C2', kind: 'lot', lot: 'L2',
    basis: '同一核准标签 mark-1 在 L2 同期使用，外箱号码无法唯一区分',
  });
  assert.equal(c2.candidates.length, 2);

  // 本次协查范围决定的临时留置：两个候选各一份，整箱剩余一份。
  const detentionVersion = c2.revision;
  const hd1 = await h.command<InquiryDetention>('north', 'place-detention', {
    inquiry: 'XQ1', version: detentionVersion, detention: 'HD1', scope: 'candidate',
    candidate: 'C1', units: 6, reason: '候选 C1 对应部分待核验留置',
  });
  const hd2 = await h.command<InquiryDetention>('north', 'place-detention', {
    inquiry: 'XQ1', version: detentionVersion, detention: 'HD2', scope: 'candidate',
    candidate: 'C2', units: 6, reason: '候选 C2 对应部分待核验留置',
  });
  const hd0 = await h.command<InquiryDetention>('north', 'place-detention', {
    inquiry: 'XQ1', version: detentionVersion, detention: 'HD0', scope: 'carton',
    units: 10, reason: '整箱剩余货临时保留',
  });
  assert.equal(hd1.state, 'active');
  assert.equal(hd0.scope, 'carton');

  // 封样交接链：门店 → 南县收件台 → 示范工厂库房 → 厂内实验室抽检样。
  h.advance();
  const ho1 = await h.command<Sample>('recipient', 'transfer-sample', {
    sample: 'SMP1', version: s1.revision, handover: 'HO1', toOrg: 'south-county',
    handedAt: h.at(), reference: 'HANDOVER-01', condition: 'intact',
  });
  assert.equal(ho1.inTransitTo, 'south-county');
  h.advance();
  const rc1 = await h.command<Sample>('south', 'receive-sample', {
    sample: 'SMP1', version: ho1.revision, receivedAt: h.at(), condition: 'intact',
  });
  assert.equal(rc1.custodianOrg, 'south-county');
  h.advance();
  const ho2 = await h.command<Sample>('south', 'transfer-sample', {
    sample: 'SMP1', version: rc1.revision, handover: 'HO2', toOrg: 'mill',
    handedAt: h.at(), reference: 'HANDOVER-02',
  });
  h.advance();
  const rc2 = await h.command<Sample>('warehouse', 'receive-sample', {
    sample: 'SMP1', version: ho2.revision, receivedAt: h.at(),
  });
  assert.equal(rc2.custodianOrg, 'mill');
  h.advance();
  const withdrawn = await h.command<Sample>('lab', 'withdraw-sample', {
    sample: 'SMP1', version: rc2.revision, withdrawal: 'W1', units: 2, takenAt: h.at(),
    purpose: '封样检样：标签与净含量核验',
    examination: {exam: 'EX1', result: 'mismatch', document: 'SYN-EXAM-01',
      note: '检样标签厂名与外箱指认不一致（合成记录）'},
  });
  assert.equal(withdrawn.state, 'sampled');
  assert.equal(withdrawn.withdrawals[0]?.units, 2);

  // 门店当前可流转量按明文规则扣除检样与有效留置；保管分布可区分。
  const balanceView = await view(h, 'north');
  assert.equal(balanceView.balance?.goodsUnits, 40);
  assert.equal(balanceView.balance?.sampledUnits, 2);
  assert.equal(balanceView.balance?.activeDetainedUnits, 22);
  assert.equal(balanceView.balance?.flowableUnits, 16);
  assert.deepEqual(balanceView.balance?.custody, [{org: 'mill', samples: 1, heldUnits: 2}]);
  const sampleAfter = balanceView.samples.find(item => item.id === 'SMP1')!;
  assert.equal(sampleAfter.registeredLot, '外箱喷码 OUTER-77');
  assert.deepEqual(sampleAfter.candidateRefs, []);
  assert.equal(sampleAfter.custody.length, 2);
  assert.equal(balanceView.inquiry.identifications[0]?.candidate, 'C1');

  // 生产地只拿到确认两候选来件所需的资料范围：旧委托与原检验冻结快照。
  const m1 = await h.command<InquiryMaterial>('south', 'disclose-material', {
    material: 'M1', inquiry: 'XQ1', candidate: 'C1', refKind: 'agreement-version',
    refId: seed.contract.id, purpose: '回查发起协查时指向的旧委托版本',
  });
  const m2 = await h.command<InquiryMaterial>('south', 'disclose-material', {
    material: 'M2', inquiry: 'XQ1', candidate: 'C1', refKind: 'inspection',
    refId: 'lab-L1', purpose: '原出厂检验记录照原样回查',
  });
  const m3 = await h.command<InquiryMaterial>('south', 'disclose-material', {
    material: 'M3', inquiry: 'XQ1', candidate: 'C1', refKind: 'packaging-proof',
    refId: 'proof-L1', purpose: '实贴清点与标签指纹',
  });
  const m4 = await h.command<InquiryMaterial>('south', 'disclose-material', {
    material: 'M4', inquiry: 'XQ1', candidate: 'C1', refKind: 'artwork',
    refId: 'mark-1', purpose: '核准标签面板',
  });
  await h.command<InquiryMaterial>('south', 'disclose-material', {
    material: 'M5', inquiry: 'XQ1', candidate: 'C2', refKind: 'inspection',
    refId: 'lab-L2', purpose: 'C2 原检验记录',
  });
  await h.command<InquiryMaterial>('south', 'disclose-material', {
    material: 'M6', inquiry: 'XQ1', candidate: 'C2', refKind: 'packaging-proof',
    refId: 'proof-L2', purpose: 'C2 实贴清点',
  });
  assert.equal((m1.snapshot as {id: string}).id, 'A1.2');
  assert.equal((m2.snapshot as {id: string; readings: unknown[]}).readings.length, 2);

  // 部分材料确认、部分退回；确认锚定具体版本条目。
  await h.command<InquiryMaterial>('south', 'verify-material', {
    material: 'M1', version: m1.revision, check: 'CHK1', result: 'confirmed',
    reference: 'VERIFY-01', note: '旧委托 A1.2 双签与期限齐备',
  });
  await h.command<InquiryMaterial>('lab', 'verify-material', {
    material: 'M2', version: m2.revision, check: 'CHK2', result: 'confirmed',
    reference: 'VERIFY-02', note: '原检验读数符合委托口径',
  });
  await h.command<InquiryMaterial>('south', 'verify-material', {
    material: 'M4', version: m4.revision, check: 'CHK3', result: 'confirmed',
    reference: 'VERIFY-03', note: '标签指纹与批次锁定一致',
  });
  await h.command<InquiryMaterial>('south', 'verify-material', {
    material: 'M3', version: m3.revision, check: 'CHK4', result: 'returned',
    reference: 'VERIFY-04', note: '清点见证时间需补充说明',
  });

  // 退请补证 → 销售地补送批次；期间品牌修订委托并由工厂签署新版本 A1.4。
  const returned = await h.command<Inquiry>('south', 'return-inquiry', {
    inquiry: 'XQ1', version: c2.revision, return: 'RT1', reference: 'RET-01',
    note: '请补报最新委托版本与标签变更说明', needed: ['最新委托签署版本', '标签变更说明'],
  });
  assert.equal(returned.state, 'returned');
  const supplemented = await h.command<Inquiry>('north', 'supplement-inquiry', {
    inquiry: 'XQ1', version: returned.revision, supplement: 'SUP1',
    note: '补报协查期间修订的委托版本（合成）', documents: ['SYN-SUPP-DOC-01'],
  });
  assert.equal(supplemented.state, 'reviewing');
  const amended = await h.command<Agreement>('brand', 'amend-agreement', {
    agreement: 'A1', version: 2, terms: {...terms, maxUnits: 400}, reason: '协查期间补报标签口径',
  });
  const newVersion = await h.command<{id: string; revision: number}>('plant', 'sign-agreement', {
    agreement: 'A1', version: amended.revision, fingerprint: amended.fingerprint,
  });
  assert.equal(newVersion.id, 'A1.4');

  // 新版本作为新资料条目披露；旧条目的确认不得自动变成同意新版。
  const m7 = await h.command<InquiryMaterial>('north', 'disclose-material', {
    material: 'M7', inquiry: 'XQ1', candidate: 'C1', refKind: 'agreement-version',
    refId: 'A1.4', supplement: 'SUP1', purpose: '补送的委托新版本，需单独核验',
  });
  const mid = await view(h, 'south');
  const oldMaterial = mid.materials.find(item => item.id === 'M1')!;
  const newMaterial = mid.materials.find(item => item.id === 'M7')!;
  assert.equal(oldMaterial.reviewState, 'confirmed');
  assert.equal(oldMaterial.checks.map(check => check.id).join(','), 'CHK1');
  assert.equal(newMaterial.reviewState, 'unverified');
  assert.deepEqual(newMaterial.checks, []);
  assert.notEqual(oldMaterial.fingerprint, newMaterial.fingerprint);
  const m7Verified = await h.command<InquiryMaterial>('south', 'verify-material', {
    material: 'M7', version: m7.revision, check: 'CHK7', result: 'confirmed',
    reference: 'VERIFY-07', note: '新版本另行核验通过',
  });
  assert.equal(m7Verified.checks.length, 1);
  const afterVerify = await view(h, 'north');
  assert.equal(afterVerify.materials.find(item => item.id === 'M1')!.checks.map(c => c.id).join(','), 'CHK1');
  assert.equal(afterVerify.materials.find(item => item.id === 'M7')!.checks[0]?.id, 'CHK7');
  assert.equal((afterVerify.materials.find(item => item.id === 'M1')!.snapshot as {id: string}).id, 'A1.2');

  // 排除 C1 自动解除其对应留置；C2 确认并出具认定、归档。
  const excluded = await h.command<Inquiry>('south', 'decide-candidate', {
    inquiry: 'XQ1', version: supplemented.revision, decision: 'D1', candidate: 'C1',
    verdict: 'excluded', document: 'SYN-DEC-01',
    note: '封样检样 EX1 与 A1.2/lab-L1 资料不能互证，排除 C1',
  });
  assert.equal(excluded.decisions.at(-1)?.verdict, 'excluded');
  const hd1After = await h.get<InquiryDetention>('/desk/detention/HD1', 'north');
  assert.equal(hd1After.state, 'lifted');
  assert.equal(hd1After.lifted?.auto, true);
  const hd2After = await h.get<InquiryDetention>('/desk/detention/HD2', 'north');
  assert.equal(hd2After.state, 'active');
  const balanceAfterExclude = (await view(h, 'north')).balance!;
  assert.equal(balanceAfterExclude.activeDetainedUnits, 16);
  assert.equal(balanceAfterExclude.flowableUnits, 22);
  assert.deepEqual(balanceAfterExclude.candidateDetained, {C2: 6});

  const confirmed = await h.command<Inquiry>('south', 'decide-candidate', {
    inquiry: 'XQ1', version: excluded.revision, decision: 'D2', candidate: 'C2',
    verdict: 'confirmed', document: 'SYN-DEC-02', note: '历次披露、封样交接与 L2 认定指向同一件货',
  });
  const resolved = await h.command<Inquiry>('south', 'conclude-inquiry', {
    inquiry: 'XQ1', version: confirmed.revision, conclusion: 'same-goods',
    targetCandidate: 'C2', document: 'SYN-CONCLUDE-01', note: '认定来件为 C2=L2',
  });
  assert.equal(resolved.state, 'resolved');
  const closed = await h.command<Inquiry>('north', 'close-inquiry', {
    inquiry: 'XQ1', version: resolved.revision, document: 'SYN-CLOSE-01', note: '两地核对一致，归档',
  });
  assert.equal(closed.state, 'closed');
  await h.rejected('recipient', 'seal-sample', {
    inquiry: 'XQ1', sample: 'SMP9', seq: 'SEAL-09', units: 1, sealedAt: h.at(),
    sealReference: 'X', description: '归档后不能再登记',
  }, 409, 'inquiry_closed');

  // 受限核验方只能看到本厂候选范围；无关主体 404。
  const labView = await view(h, 'lab');
  assert.equal(labView.access, 'scoped');
  assert.equal(labView.balance, null);
  assert.ok(labView.candidateStates.every(state => ['C1', 'C2'].includes(state.ref)));
  assert.equal(labView.materials.length, 7);
  assert.ok(labView.samples.some(sample => sample.id === 'SMP1'));
  assert.equal((await h.call('/desk/inquiry/XQ1', 'outside')).status, 404);
  assert.equal((await h.call('/desk/inquiry/XQ1', 'otherPlant')).status, 404);
  assert.equal((await h.call('/desk/inquiry/XQ1', 'recipient')).status, 200);

  // 重启后协查单、快照、确认与保管链原样保留。
  await h.reboot();
  const reopened = await h.get<InquiryViewBody>('/desk/inquiry/XQ1', 'south');
  assert.equal(reopened.inquiry.state, 'closed');
  assert.equal(reopened.materials.length, 7);
  assert.equal(reopened.materials.find(item => item.id === 'M1')?.checks[0]?.result, 'confirmed');
  assert.equal(reopened.samples[0]?.custody.length, 2);
  const history = await h.get<{events: Array<{kind: string}>}>(
    '/desk/inquiry-history/XQ1?limit=100', 'north');
  const kinds = new Set(history.events.map(event => event.kind));
  for (const kind of ['inquiry.opened', 'inquiry.lot-identified', 'inquiry.accepted',
    'inquiry.material-disclosed', 'inquiry.material-verified', 'inquiry.sample-handover',
    'inquiry.sample-withdrawn', 'inquiry.candidate-decided', 'inquiry.closed']) {
    assert.ok(kinds.has(kind), '缺少时间线事件 ' + kind);
  }
});

test('排除候选只解除协查留置，独立召回保持原处置；晚到短缺与损坏换样各自留痕', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const lot = await release(h, seed, 'L1', 'S1');
  await receiver(h);
  const dispatch = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 30, 'D1'));

  // 开单时关联在途发货单与候选 L1，货量按凭据 30 登记。
  const opened = await h.command<Inquiry>('north', 'open-inquiry', {
    inquiry: 'XQ2', plantCounty: 'south-county', store: 'market', storeName: '示范门店',
    cartonNo: 'OUTER-88', goodsUnits: 30, goodsDescription: '一箱零售装', receivedAt: h.at(),
    receipt: {kind: 'dispatch-receipt', reference: 'docket-D1', dispatch: 'D1', lot: 'L1'},
    candidates: [{ref: 'C1', kind: 'lot', lot: 'L1', basis: '外箱号码对应 D1 发货行'}],
  });
  assert.deepEqual(opened.plants, ['mill']);

  // 生产地接件后进入核验中。
  const accepted2 = await h.command<Inquiry>('south', 'accept-inquiry', {
    inquiry: 'XQ2', version: opened.revision, note: '接件',
  });

  // 独立召回先行立案；协查留置放置时记录命中的召回。
  await h.command('brand', 'raise-recall', {
    recall: 'RC1', scope: {kind: 'lot', ref: 'L1'}, reason: '独立召回：L1 原料线索',
  });
  const hd1 = await h.command<InquiryDetention>('north', 'place-detention', {
    inquiry: 'XQ2', version: accepted2.revision, detention: 'HD1', scope: 'candidate',
    candidate: 'C1', units: 10, reason: '协查临时留置',
  });
  assert.deepEqual(hd1.independentRecalls, ['RC1']);

  // 封样抽检 2 件并完成交接链。
  h.advance();
  const s2 = await h.command<Sample>('recipient', 'seal-sample', {
    inquiry: 'XQ2', sample: 'SMP2', seq: 'SEAL-02', units: 5, sealedAt: h.at(),
    sealReference: 'FENG-02', description: '封存 5 袋',
  });
  const t1 = await h.command<Sample>('recipient', 'transfer-sample', {
    sample: 'SMP2', version: s2.revision, handover: 'HO1', toOrg: 'south-county',
    handedAt: h.at(), reference: 'H-2-1',
  });
  const r1 = await h.command<Sample>('south', 'receive-sample', {
    sample: 'SMP2', version: t1.revision, receivedAt: h.at(),
  });
  const t2 = await h.command<Sample>('south', 'transfer-sample', {
    sample: 'SMP2', version: r1.revision, handover: 'HO2', toOrg: 'mill',
    handedAt: h.advance(), reference: 'H-2-2',
  });
  await h.command<Sample>('warehouse', 'receive-sample', {
    sample: 'SMP2', version: t2.revision, receivedAt: h.at(),
  });
  const labView0 = await view(h, 'lab', 'XQ2');
  const s2AtMill = labView0.samples.find(sample => sample.id === 'SMP2')!;
  await h.command<Sample>('lab', 'withdraw-sample', {
    sample: 'SMP2', version: s2AtMill.revision, withdrawal: 'W2', units: 2,
    takenAt: h.at(), purpose: '检样',
  });

  // 晚到的签收短缺：30 发、27 收、短 3；对账把货量调到 27 并保留调整前 30。
  h.advance();
  const signed = await h.command<Dispatch>('recipient', 'sign-dispatch', {
    dispatch: dispatch.id, version: dispatch.revision, signedAt: h.at(), code: 'receipt-D1-X2',
    lines: [{lot: 'L1', received: 27, refused: 0}],
  });
  assert.equal(signed.arrival?.lines[0]?.short, 3);
  const synced = await h.command<Inquiry>('north', 'sync-receipt', {
    inquiry: 'XQ2', version: accepted2.revision, adjustment: 'ADJ1',
    reference: 'SHORT-REC-01', reason: '晚到签收短缺 3 件', afterUnits: 27,
  });
  assert.equal(synced.goodsUnits, 27);
  assert.equal(synced.receiptAdjustments[0]?.beforeUnits, 30);
  // 短缺后货量不能低于已抽检 2 + 已留置 10。
  await h.rejected('north', 'sync-receipt', {
    inquiry: 'XQ2', version: synced.revision, adjustment: 'ADJ2',
    reference: 'SHORT-REC-02', reason: '错误对账', afterUnits: 5,
  }, 409, 'receipt_shortage_conflict');

  // 损坏封样更换：旧样保留完整链，新样记录替换关系，数量账只算链头。
  h.advance();
  const s3 = await h.command<Sample>('recipient', 'seal-sample', {
    inquiry: 'XQ2', sample: 'SMP3', seq: 'SEAL-03', units: 3, sealedAt: h.at(),
    sealReference: 'FENG-03', description: '另一封样 3 袋',
  });
  const t3 = await h.command<Sample>('recipient', 'transfer-sample', {
    sample: 'SMP3', version: s3.revision, handover: 'HO3', toOrg: 'south-county',
    handedAt: h.at(), reference: 'H-3-1',
  });
  const r3 = await h.command<Sample>('south', 'receive-sample', {
    sample: 'SMP3', version: t3.revision, receivedAt: h.at(),
  });
  const replaced = await h.command<Sample>('south', 'replace-sample', {
    sample: 'SMP3', version: r3.revision, replacement: 'SMP3R', seq: 'SEAL-03R',
    units: 3, sealedAt: h.at(), sealReference: 'FENG-03R',
    reason: '封条破损、包装受潮', document: 'SYN-DAMAGE-01',
  });
  assert.equal(replaced.replacement?.replaces, 'SMP3');
  const oldSample = await h.get<Sample>('/desk/sample/SMP3', 'south');
  assert.equal(oldSample.state, 'replaced');
  assert.equal(oldSample.replacedBy?.sample, 'SMP3R');
  assert.equal(oldSample.custody.length, 1);
  const balance2 = (await view(h, 'north', 'XQ2')).balance!;
  assert.equal(balance2.sealedHeadUnits, 8); // SMP2 5 + 替换件 SMP3R 3
  assert.equal(balance2.sampledUnits, 2);
  assert.equal(balance2.activeDetainedUnits, 10);
  assert.equal(balance2.flowableUnits, 27 - 2 - 10);

  // 排除 C1：协查留置自动解除；独立召回 RC1 仍在，按原召回流程结清。
  const excluded = await h.command<Inquiry>('south', 'decide-candidate', {
    inquiry: 'XQ2', version: synced.revision, decision: 'D1', candidate: 'C1',
    verdict: 'excluded', note: '协查来件排除 L1；L1 的独立召回另行处置',
  });
  const hd1Lifted = await h.get<InquiryDetention>('/desk/detention/HD1', 'north');
  assert.equal(hd1Lifted.state, 'lifted');
  assert.equal(hd1Lifted.lifted?.auto, true);
  const balance3 = (await view(h, 'north', 'XQ2')).balance!;
  assert.equal(balance3.activeDetainedUnits, 0);
  assert.deepEqual(balance3.recallLots, [{lot: 'L1', recalls: ['RC1']}]);

  const lotTrace = await h.get<{lot: Lot}>('/desk/lot/L1', 'brand');
  await h.command('warehouse', 'confirm-containment', {
    recall: 'RC1', lot: 'L1', version: lotTrace.lot.revision, containment: 'P-C1',
    units: 30, manifest: 'SYN-CONTAIN-01',
  });
  await h.command('recipient', 'file-recovery', {
    recovery: 'RC-DEST', dispatch: 'D1', lot: 'L1', version: signed.revision,
    location: 'destination', action: 'secured', units: 27, occurredAt: h.at(),
    reference: 'RC-DEST-REF',
  });
  await h.command('warehouse', 'file-recovery', {
    recovery: 'RC-PLANT', dispatch: 'D1', lot: 'L1', version: signed.revision + 1,
    location: 'plant', action: 'secured', units: 3, occurredAt: h.advance(),
    reference: 'RC-PLANT-REF',
  });
  const recallClosed = await h.command<{status: string}>('brand', 'close-recall', {
    recall: 'RC1', version: 1, document: 'SYN-RC-CLOSE',
  });
  assert.equal(recallClosed.status, 'closed');
  const recallView = await h.get<{recall: {status: string}}>('/desk/recall/RC1', 'brand');
  assert.equal(recallView.recall.status, 'closed');

  // 协查单本身也走完认定归档，两条处置线互不覆盖。
  const resolved2 = await h.command<Inquiry>('south', 'conclude-inquiry', {
    inquiry: 'XQ2', version: excluded.revision, conclusion: 'different-goods',
    targetCandidate: 'C1', document: 'SYN-CONCLUDE-02', note: '来件不是 L1',
  });
  const closed2 = await h.command<Inquiry>('north', 'close-inquiry', {
    inquiry: 'XQ2', version: resolved2.revision, document: 'SYN-CLOSE-02', note: '归档',
  });
  assert.equal(closed2.state, 'closed');
  assert.equal((await h.get<{recall: {status: string}}>('/desk/recall/RC1', 'brand')).recall.status, 'closed');
});

test('协查入口鉴权与范围、请求幂等、转县后新县可见、重启复读回执', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const lot = await release(h, seed, 'L1');

  assert.equal((await h.call('/desk/inquiries')).status, 401);
  assert.equal((await h.call('/commands/seal-sample', undefined, {})).status, 401);

  const body = {
    inquiry: 'XQ9', plantCounty: 'south-county', store: 'market', storeName: '示范门店',
    cartonNo: 'OUT-9', goodsUnits: 10, goodsDescription: '测试箱', receivedAt: h.at(),
    receipt: {kind: 'document', reference: 'R9', document: 'D9'},
  };
  const first = await h.post('north', 'open-inquiry', body, 'open-xq9-key');
  assert.equal(first.status, 200);
  const replay = await h.post('north', 'open-inquiry', body, 'open-xq9-key');
  assert.deepEqual(replay.body, first.body);
  await h.rejected('north', 'open-inquiry', body, 409, 'already_exists', 'open-xq9-dup');
  await h.rejected('recipient', 'open-inquiry', body, 403, 'forbidden', 'open-xq9-store');

  assert.equal((await h.call('/desk/inquiry/XQ9', 'plant')).status, 404);
  assert.equal((await h.call('/desk/inquiry/XQ9', 'otherPlant')).status, 404);
  await h.command<Inquiry>('north', 'add-candidate', {
    inquiry: 'XQ9', version: (first.body as Inquiry).revision, ref: 'C1', kind: 'lot',
    lot: lot.id, basis: '补齐批号',
  });
  assert.equal((await h.call('/desk/inquiry/XQ9', 'plant')).status, 200);
  assert.equal((await h.call('/desk/inquiry/XQ9', 'brand')).status, 200);
  assert.equal((await h.call('/desk/inquiry/XQ9', 'otherPlant')).status, 404);

  const queueSouth = await h.get<Array<{id: string; access: string}>>('/desk/inquiries', 'south');
  assert.ok(queueSouth.some(item => item.id === 'XQ9' && item.access === 'county'));
  const queueStore = await h.get<Array<{id: string; access: string}>>('/desk/inquiries', 'recipient');
  assert.ok(queueStore.some(item => item.id === 'XQ9' && item.access === 'store'));
  const queuePlant = await h.get<Array<{id: string; access: string}>>('/desk/inquiries', 'plant');
  assert.ok(queuePlant.some(item => item.id === 'XQ9' && item.access === 'scoped'));

  // 只有当前承办县可以转办；不能转回销售县；转办后东县可见、南县保留查档。
  const added = await h.get<InquiryViewBody>('/desk/inquiry/XQ9', 'north');
  const transferred = await h.command<Inquiry>('south', 'transfer-inquiry', {
    inquiry: 'XQ9', version: added.inquiry.revision, transfer: 'TR1',
    toCounty: 'east-county', reason: '实际生产厂位于东县（合成）',
  });
  assert.equal(transferred.plantCounty, 'east-county');
  assert.equal((await h.call('/desk/inquiry/XQ9', 'east')).status, 200);
  assert.equal((await h.call('/desk/inquiry/XQ9', 'south')).status, 200);
  await h.rejected('east', 'transfer-inquiry', {
    inquiry: 'XQ9', version: transferred.revision, transfer: 'TR2',
    toCounty: 'north-county', reason: '当前承办县试图转回发起县',
  }, 422, 'transfer_county');
  await h.rejected('north', 'transfer-inquiry', {
    inquiry: 'XQ9', version: transferred.revision, transfer: 'TR3',
    toCounty: 'south-county', reason: '销售县无权转办',
  }, 404, 'not_found');

  // 封样登记使用固定请求编号，重启后重放返回原回执，记录仍在。
  const sealBody = {
    inquiry: 'XQ9', sample: 'SMP9', seq: 'SEAL-09', units: 2, sealedAt: h.at(),
    sealReference: 'FENG-09', description: '重启持久化封样',
  };
  const sealed = await h.command<Sample>('recipient', 'seal-sample', sealBody, 'seal-xq9-key');
  await h.reboot();
  const sealReplay = await h.post('recipient', 'seal-sample', sealBody, 'seal-xq9-key');
  assert.equal(sealReplay.status, 200);
  assert.deepEqual(sealReplay.body, sealed);
  const afterReboot = await h.get<InquiryViewBody>('/desk/inquiry/XQ9', 'east');
  assert.equal(afterReboot.inquiry.plantCounty, 'east-county');
  assert.equal(afterReboot.samples[0]?.id, 'SMP9');
  const eastHistory = await h.get<{events: Array<{kind: string}>}>(
    '/desk/inquiry-history/XQ9?limit=50', 'east');
  assert.ok(eastHistory.events.some(event => event.kind === 'inquiry.transferred'));
  const northHistory = await h.get<{events: Array<{kind: string}>}>(
    '/desk/inquiry-history/XQ9?limit=50', 'north');
  const kinds = northHistory.events.map(event => event.kind);
  assert.ok(kinds.includes('inquiry.opened'));
  assert.ok(kinds.includes('inquiry.sample-sealed'));
});
