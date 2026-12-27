import test from "node:test";
import assert from "node:assert/strict";
import {
  allocateLineSources, buildDeliveryLine, closeInstructionDocument, confirmedProjectTotals,
  executedQuantityOf, mergeDeliveryLines, openInstructionSources, purposeProjection,
  reservationBalance, returnableQuantityOf, splitDeliveryLine, transferInstructionRemainder,
  validateDeliveryFacts,
} from "../plugin/src/domain/delivery.ts";
import {
  closeInstruction, confirmDeliveryDraft, confirmEditedDeliveryDraft, currentPlanItems, issueEditedInstruction, issueInstruction, registerDelivery, saveDeliveryDraft,
  transferInstruction, updateDeliveryDraft, deliveryFactsFromRows,
} from "../plugin/src/delivery-writes.ts";

/**
 * 交付行为测试（纯领域 + 命令计划；宿主最终校验/真实 WPF 集成依赖上游 #560）。
 * 单价 10.2215、税率 0（免税）保持金额链路精确；数量最多 3 位小数。
 */

const REFS = {
  obligations: [{ id: "obl_o" }, { id: "obl_o2" }],
  planItems: [{ id: "pli_1" }, { id: "pli_2" }],
  columnBatches: [{ id: "col_b1" }],
  materials: [{ id: "mat_a" }],
  packages: [{ id: "pkg_p" }, { id: "pkg_q" }],
  agreements: [{ id: "agr_c" }],
};

function instructionDoc(overrides = {}) {
  return { id: "dld_ins", phase: "instruction_open", documentNo: "INS-1", date: "2026-01-05", agreementId: "agr_c", note: null, closedDate: null, closedReason: null, transferredTo: null, ...overrides };
}
let lineSeq = 0, sourceSeq = 0;
function line(documentId, overrides = {}) {
  return buildDeliveryLine({
    id: "ln_x" + (++lineSeq), documentId: documentId, order: overrides.order ?? 1,
    packageId: overrides.packageId ?? "pkg_p", projectId: overrides.projectId ?? "prj_a",
    materialId: "mat_a", unit: "件", purpose: overrides.purpose ?? "normal",
    quantity: overrides.quantity ?? "10", priceVersionId: null, priceNote: null,
    unitPrice: overrides.unitPrice === undefined ? "10.2215" : overrides.unitPrice,
    currency: "CNY", taxBasis: "exclusive", taxRate: "0", originalLineId: overrides.originalLineId ?? null,
  });
}
function withSources(aLine, shares) {
  const allocation = allocateLineSources(aLine, shares.map(share => ({
    obligationId: share.obligationId ?? "obl_o", planItemId: share.planItemId ?? null,
    columnBatchId: share.columnBatchId ?? null, quantity: share.quantity,
  })), () => "dls_x" + (++sourceSeq));
  return { facts: { documents: [], lines: [aLine], sources: allocation.sources }, unallocated: allocation.unallocated };
}
function actualDoc(no, date) {
  return { id: "dld_doc_" + no.toLowerCase(), phase: "delivery_confirmed", documentNo: no, date, agreementId: "agr_c", note: null, closedDate: null, closedReason: null, transferredTo: null };
}

test("开放指令按单据、行、来源顺序返回，多个实际行精确归集，草稿不消耗余量", () => {
  const first = instructionDoc(), second = instructionDoc({ id: "dld_s", documentNo: "S-1" });
  const a = withSources(line(first.id), [{ quantity: "3.125" }, { quantity: "6.875" }]).facts;
  const b = withSources(line(second.id), [{ quantity: "10" }]).facts;
  const actual = actualDoc("ACK", "2026-02-01"), draft = { ...actualDoc("D", "2026-02-02"), phase: "delivery_draft" };
  const record = (document, quantity, source) => {
    const f = withSources(line(document.id, { quantity }), [{ quantity }]).facts;
    f.sources[0].instructionSourceId = source.id;
    return f;
  };
  const x = record(actual, "0.001", a.sources[0]);
  const y = record(actual, "1.124", a.sources[0]);
  y.lines[0].order = 2;
  const d = record(draft, "10", b.sources[0]);
  const parts = [x, b, d, y, a];
  const facts = { documents: [first, actual, second, draft], lines: parts.flatMap(p => p.lines), sources: parts.flatMap(p => p.sources) };
  validateDeliveryFacts(facts, REFS);
  assert.deepEqual(openInstructionSources(facts).map(s => [s.source.id, s.executedQuantity, s.remainingQuantity]), [
    [a.sources[0].id, "1.125", "2"], [a.sources[1].id, "0", "6.875"], [b.sources[0].id, "0", "10"],
  ]);
  assert.throws(() => validateDeliveryFacts({ ...facts, lines: [...facts.lines, { ...a.lines[0], documentId: second.id, order: 2 }] }, REFS),
    error => error.code === "delivery_line_duplicate");
  const over = record(actual, "2.001", a.sources[0]);
  assert.throws(() => openInstructionSources({ ...facts, lines: [...facts.lines, ...over.lines], sources: [...facts.sources, ...over.sources] }),
    error => error.code === "undertaking_overexecuted");
});

test("10→8→2：指令 Q 不改小、余量仅推导、两个实际日期各自保留", () => {
  const open = instructionDoc();
  const { facts: instructionFacts } = withSources(line("dld_ins", { quantity: "10" }), [{ planItemId: "pli_1", quantity: "10" }]);
  const facts = { documents: [open], lines: instructionFacts.lines, sources: instructionFacts.sources };
  validateDeliveryFacts(facts, REFS);
  const instructionSource = facts.sources[0];
  assert.equal(executedQuantityOf(facts, instructionSource.id), "0");
  assert.equal(openInstructionSources(facts)[0].remainingQuantity, "10");

  // 第一批实际 8（2026-01-10），第二批 2（2026-02-01）；原指令源 Q 保持 10。
  const first = withSources(line("dld_doc_d1", { quantity: "8" }), [{ planItemId: null, quantity: "8" }]);
  for (const source of first.facts.sources) source.instructionSourceId = instructionSource.id;
  const second = withSources(line("dld_doc_d2", { quantity: "2" }), [{ planItemId: null, quantity: "2" }]);
  for (const source of second.facts.sources) source.instructionSourceId = instructionSource.id;
  const updated = {
    documents: [open, actualDoc("D1", "2026-01-10"), actualDoc("D2", "2026-02-01")],
    lines: [...facts.lines, ...first.facts.lines, ...second.facts.lines],
    sources: [...facts.sources, ...first.facts.sources, ...second.facts.sources],
  };
  validateDeliveryFacts(updated, REFS);
  assert.equal(updated.sources.find(item => item.id === instructionSource.id).quantity, "10");
  assert.equal(executedQuantityOf(updated, instructionSource.id), "10");
  assert.deepEqual(updated.documents.filter(document => document.phase === "delivery_confirmed").map(document => document.date), ["2026-01-10", "2026-02-01"]);
  assert.equal(openInstructionSources(updated)[0].remainingQuantity, "0", "10 已全部执行，余量归零（仅推导，不持久化；指令本身仍待关闭/转移）");
});

test("102.22 vs 102.21：A10 一行与 A2+A8 两行独立舍入，来源分配守恒", () => {
  const one = withSources(line("dld_a", { quantity: "10" }), [{ planItemId: "pli_1", quantity: "6" }, { planItemId: "pli_2", quantity: "4" }]);
  const single = one.facts.lines[0];
  assert.deepEqual([single.netAmount, single.taxAmount, single.grossAmount], ["10222", "0", "10222"]);
  const money = one.facts.sources.map(source => Number(source.netAmount));
  assert.equal(money.reduce((a, b) => a + b, 0), 10222, "整行金额按数量权重守恒分摊（6/4）");
  assert.deepEqual(one.unallocated.quantity, "0");

  const twoA = withSources(line("dld_doc_d2", { quantity: "2" }), [{ planItemId: "pli_1", quantity: "2" }]);
  const twoB = withSources(line("dld_c", { quantity: "8" }), [{ planItemId: "pli_2", quantity: "8" }]);
  assert.deepEqual([twoA.facts.lines[0].netAmount, twoB.facts.lines[0].netAmount], ["2044", "8177"]);
  assert.equal(Number(twoA.facts.lines[0].netAmount) + Number(twoB.facts.lines[0].netAmount), 10221, "两行独立舍入合计 102.21，不与一行 102.22 混淆");
  assert.deepEqual([twoA.facts.sources[0].netAmount, twoB.facts.sources[0].netAmount], ["2044", "8177"]);
});

test("用途投影：normal−salesReturn 才是正常净交付；gift/afterSales/repairRecycle 各自保留", () => {
  const normal = withSources(line("dld_doc_n", { quantity: "8" }), [{ quantity: "8" }]);
  const gift = withSources(line("dld_doc_g", { quantity: "1", purpose: "gift" }), [{ quantity: "1" }]);
  const after = withSources(line("dld_doc_s", { quantity: "2", purpose: "afterSales" }), [{ quantity: "2" }]);
  const repair = withSources(line("dld_doc_r", { quantity: "1", purpose: "repairRecycle" }), [{ quantity: "1" }]);
  const original = normal.facts.lines[0];
  const returnLine = line("dld_doc_b", { quantity: "3", purpose: "salesReturn", originalLineId: original.id });
  const back = withSources(returnLine, [{ quantity: "3" }]);
  const facts = {
    documents: [actualDoc("N", "2026-01-10"), actualDoc("G", "2026-01-10"), actualDoc("S", "2026-01-11"), actualDoc("R", "2026-01-11"), actualDoc("B", "2026-02-01")],
    lines: [normal.facts.lines[0], gift.facts.lines[0], after.facts.lines[0], repair.facts.lines[0], back.facts.lines[0]],
    sources: [...normal.facts.sources, ...gift.facts.sources, ...after.facts.sources, ...repair.facts.sources, ...back.facts.sources],
  };
  validateDeliveryFacts(facts, REFS);
  const projection = purposeProjection(facts);
  assert.equal(projection.normalNetQuantity, "5");
  const per = Object.fromEntries(projection.perPurpose.map(item => [item.purpose, item.quantity]));
  assert.deepEqual(per, { normal: "8", gift: "1", afterSales: "2", repairRecycle: "1", salesReturn: "3" });
  assert.equal(returnableQuantityOf(facts, original.id), "5", "原行可退余量 = 原量 − 已退");
});

test("退回关联与限额：不兼容/超量拒绝；补发是新事实；退回不重开原指令余量", () => {
  const original = line("dld_doc_n", { quantity: "8" });
  const facts = { documents: [actualDoc("N", "2026-01-10")], lines: [original], sources: withSources(original, [{ quantity: "8" }]).facts.sources };
  const instruction = instructionDoc();
  const { facts: instructionFacts } = withSources(line("dld_ins", { quantity: "10" }), [{ quantity: "10" }]);
  const consumed = withSources(line("dld_doc_e", { quantity: "8" }), [{ quantity: "8" }]);
  for (const source of consumed.facts.sources) source.instructionSourceId = instructionFacts.sources[0].id;
  const combined = {
    documents: [instruction, ...facts.documents, actualDoc("E", "2026-01-10")],
    lines: [...instructionFacts.lines, ...facts.lines, ...consumed.facts.lines],
    sources: [...instructionFacts.sources, ...facts.sources, ...consumed.facts.sources],
  };
  validateDeliveryFacts(combined, REFS);
  assert.equal(openInstructionSources(combined)[0].remainingQuantity, "2");

  // 退回 3：不消耗指令、不重开原源（余量仍 2）；原执行量不减。
  const back = withSources(line("dld_doc_b", { quantity: "3", purpose: "salesReturn", originalLineId: original.id }), [{ quantity: "3" }]);
  const withReturn = { ...combined, documents: [...combined.documents, actualDoc("B", "2026-02-01")], lines: [...combined.lines, back.facts.lines[0]], sources: [...combined.sources, ...back.facts.sources] };
  validateDeliveryFacts(withReturn, REFS);
  assert.equal(openInstructionSources(withReturn)[0].remainingQuantity, "2", "退回不自动重开原来源");
  assert.equal(executedQuantityOf(withReturn, instructionFacts.sources[0].id), "8");

  // 超过原行可退量：拒绝（补发请另记正常交付）。
  const excess = withSources(line("dld_doc_b2", { quantity: "9", purpose: "salesReturn", originalLineId: original.id }), [{ quantity: "9" }]);
  const excessDoc = actualDoc("B2", "2026-02-02");
  assert.throws(() => validateDeliveryFacts({ ...withReturn, documents: [...withReturn.documents, excessDoc], lines: [...withReturn.lines, excess.facts.lines[0]], sources: [...withReturn.sources, ...excess.facts.sources] }, REFS), /超过原行数量/);
  // 币种/物料不兼容拒绝；未关联原行拒绝。
  const orphanDoc = actualDoc("B3", "2026-02-03");
  assert.throws(() => validateDeliveryFacts({ ...combined, documents: [...combined.documents, orphanDoc], lines: [...combined.lines, line("dld_doc_b3", { quantity: "1", purpose: "salesReturn" })] }, REFS), /必须关联原已确认/);
});

test("草稿不占用不计实际：instruction_draft/delivery_draft 与导出/重印都不改变实际与余量", () => {
  const { facts: instructionFacts } = withSources(line("dld_ins", { quantity: "10" }), [{ planItemId: "pli_1", quantity: "10" }]);
  const open = instructionDoc();
  const draftInstruction = instructionDoc({ id: "dld_d1", phase: "instruction_draft", documentNo: "INS-D" });
  const draftDelivery = actualDoc("DD", "2026-01-10");
  draftDelivery.phase = "delivery_draft";
  const draftLines = [line("dld_d1", { quantity: "5" }), line("dld_doc_dd", { quantity: "5" })];
  const facts = {
    documents: [open, draftInstruction, draftDelivery],
    lines: [...instructionFacts.lines, ...draftLines],
    sources: [...instructionFacts.sources, ...withSources(draftLines[0], [{ quantity: "5" }]).facts.sources, ...withSources(draftLines[1], [{ quantity: "5" }]).facts.sources],
  };
  validateDeliveryFacts(facts, REFS);
  assert.equal(purposeProjection(facts).perPurpose.find(item => item.purpose === "normal").quantity, "0", "草稿不计实际");
  assert.equal(openInstructionSources(facts).length, 1, "草稿指令不占用开放余量");
  assert.equal(openInstructionSources(facts)[0].remainingQuantity, "10");
  const report = reservationBalance({ obligation: { id: "obl_o", quantity: "10" }, planItems: [{ id: "pli_1", logicalItemId: "lg1", share: 1, seriesId: "s1", obligationId: "obl_o", current: true, quantity: "10" }], facts });
  assert.equal(report.totalOccupied, "10", "只有开放指令占用");
});

test("转移余量按原行与来源顺序承接，倒序返回不改变等份的分币尾差", () => {
  const first = withSources(line("dld_ins", { order: 1, quantity: "2", unitPrice: "0.005" }), [
    { obligationId: "obl_o", quantity: "1" }, { obligationId: "obl_o2", quantity: "1" },
  ]).facts;
  const second = line("dld_ins", { order: 2, quantity: "3" });
  const facts = { documents: [instructionDoc()], lines: [second, ...first.lines], sources: [...first.sources].reverse() };
  const before = structuredClone(facts);
  const [a, b] = first.sources;
  assert.deepEqual([a.netAmount, b.netAmount], ["1", "0"]);
  let sequence = 0;
  const moved = transferInstructionRemainder(facts, "dld_ins", { id: "dld_next", documentNo: "INS-NEXT", date: "2026-01-06" },
    () => "ln_next" + ++sequence, REFS);
  assert.deepEqual(moved.lines.map(row => [row.order, row.quantity]), [[1, "2"], [2, "3"]]);
  assert.deepEqual(moved.sources.map(row => [row.order, row.transferredFrom, row.netAmount]), [[1, a.id, "1"], [2, b.id, "0"]]);
  assert.deepEqual(openInstructionSources(facts).map(entry => entry.source.id), [a.id, b.id]);
  assert.deepEqual(facts, before);
});

test("转移余量：Q−X 精确承接、不造零源、不制造额外占用；关闭释放余量且不动实际", () => {
  const { facts: instructionFacts } = withSources(line("dld_ins", { quantity: "10" }), [{ planItemId: "pli_1", quantity: "10" }]);
  const consumed = withSources(line("dld_doc_e", { quantity: "8" }), [{ quantity: "8" }]);
  for (const source of consumed.facts.sources) source.instructionSourceId = instructionFacts.sources[0].id;
  const facts = {
    documents: [instructionDoc(), actualDoc("E", "2026-01-10")],
    lines: [...instructionFacts.lines, ...consumed.facts.lines],
    sources: [...instructionFacts.sources, ...consumed.facts.sources],
  };
  validateDeliveryFacts(facts, REFS);
  const planItems = [{ id: "pli_1", logicalItemId: "lg1", share: 1, seriesId: "s1", obligationId: "obl_o", current: true, quantity: "10" }];
  const before = reservationBalance({ obligation: { id: "obl_o", quantity: "10" }, planItems, facts });
  assert.equal(before.totalOccupied, "10");

  const transfer = transferInstructionRemainder(facts, "dld_ins", { id: "dld_new", documentNo: "INS-2", date: "2026-02-02" }, () => "ln_new", REFS, () => "prj_a");
  assert.equal(transfer.newDocument.phase, "instruction_open");
  assert.equal(transfer.sources.length, 1);
  assert.equal(transfer.sources[0].quantity, "2", "余源 Q−X = 10−8 = 2");
  assert.equal(transfer.sources[0].transferredFrom, facts.sources[0].id);
  assert.equal(transfer.closedDocument.transferredTo, transfer.newDocument.id);
  const afterTransfer = { documents: transfer.closedDocument === facts.documents[0] ? [transfer.closedDocument, facts.documents[1], transfer.newDocument] : [transfer.closedDocument, facts.documents[1], transfer.newDocument], lines: [...facts.lines, ...transfer.lines], sources: [...facts.sources, ...transfer.sources] };
  validateDeliveryFacts(afterTransfer, REFS);
  const after = reservationBalance({ obligation: { id: "obl_o", quantity: "10" }, planItems, facts: afterTransfer });
  assert.equal(after.totalOccupied, "10", "转移不制造额外占用（E+R 恒定）");

  const closed = closeInstructionDocument(afterTransfer, transfer.newDocument.id, "2026-02-05", "客户改期取消");
  assert.equal(closed.phase, "instruction_closed");
  const afterClose = { documents: afterTransfer.documents.map(item => item.id === closed.id ? closed : item), lines: afterTransfer.lines, sources: afterTransfer.sources };
  validateDeliveryFacts(afterClose, REFS);
  const final = reservationBalance({ obligation: { id: "obl_o", quantity: "10" }, planItems, facts: afterClose });
  assert.equal(final.totalOccupied, "10", "关闭后剩余回到当前计划的未承接（占用=P）");
  assert.equal(purposeProjection(afterClose).perPurpose.find(item => item.purpose === "normal").quantity, "8", "关闭不删实际");
});

test("转移保留未分配量：10/源8 承接 10/源8；部分执行后未分配残余仍保留；全已执行拒绝；无源行整行承接", () => {
  const instruction = (shares, overrides = {}) => {
    const built = shares.length
      ? withSources(line("dld_ins", { quantity: overrides.quantity ?? "10", ...overrides }), shares)
      : { facts: { documents: [], lines: [line("dld_ins", { quantity: overrides.quantity ?? "10", ...overrides })], sources: [] } };
    return { documents: [instructionDoc()], lines: built.facts.lines, sources: built.facts.sources };
  };
  const consumed = (facts, quantity) => {
    const actual = withSources(line("dld_doc_x", { quantity }), [{ quantity }]);
    for (const source of actual.facts.sources) source.instructionSourceId = facts.sources[0].id;
    return { documents: [...facts.documents, actualDoc("X", "2026-01-10")], lines: [...facts.lines, ...actual.facts.lines], sources: [...facts.sources, ...actual.facts.sources] };
  };
  const merged = (facts, transfer) => ({
    documents: [transfer.closedDocument, ...facts.documents.slice(1), transfer.newDocument],
    lines: [...facts.lines, ...transfer.lines],
    sources: [...facts.sources, ...transfer.sources],
  });

  // 1) 合法指令 10/源8 未执行：新行承接 10（含未分配 2），源只承接正余量 8，未分配不当已执行。
  const partial = instruction([{ quantity: "8" }]);
  validateDeliveryFacts(partial, REFS);
  const carried = transferInstructionRemainder(partial, "dld_ins", { id: "dld_new_p", documentNo: "INS-P", date: "2026-02-02" }, () => "ln_new_p", REFS);
  assert.equal(carried.lines.length, 1);
  assert.equal(carried.lines[0].quantity, "10", "新行余量 = 原行数量（未分配 2 未被当作已执行）");
  assert.equal(carried.sources.length, 1);
  assert.equal(carried.sources[0].quantity, "8");
  assert.equal(carried.sources[0].transferredFrom, partial.sources[0].id, "保留 transferredFrom 与旧 Q/X 追溯");
  assert.equal(partial.sources[0].quantity, "8", "原源 Q 不改小");
  assert.equal(carried.closedDocument.transferredTo, carried.newDocument.id, "原单 transferredTo 指向新单可追溯");
  validateDeliveryFacts(merged(partial, carried), REFS);

  // 2) 部分执行后未分配残余仍保留：10/源8 已执行 3 → 新行 7（源余量 5 + 未分配 2）。
  const executed = consumed(instruction([{ quantity: "8" }]), "3");
  validateDeliveryFacts(executed, REFS);
  const carriedExecuted = transferInstructionRemainder(executed, "dld_ins", { id: "dld_new_e", documentNo: "INS-E", date: "2026-02-03" }, () => "ln_new_e", REFS);
  assert.equal(carriedExecuted.lines[0].quantity, "7", "新行余量 = 10 − 已执行 3 = 7（源余 5 + 未分配 2）");
  assert.deepEqual(carriedExecuted.sources.map(source => source.quantity), ["5"]);
  validateDeliveryFacts(merged(executed, carriedExecuted), REFS);

  // 2b) 源全部执行后仅剩未分配残余：10/源8 已执行 8 → 新行 2 无来源（不凭空制造来源）。
  const residualOnly = consumed(instruction([{ quantity: "8" }]), "8");
  const carriedResidual = transferInstructionRemainder(residualOnly, "dld_ins", { id: "dld_new_r", documentNo: "INS-R", date: "2026-02-04" }, () => "ln_new_r", REFS);
  assert.equal(carriedResidual.lines[0].quantity, "2");
  assert.equal(carriedResidual.sources.length, 0, "余源为 0 不造零源，未分配残余作为新行未分配保留");
  validateDeliveryFacts(merged(residualOnly, carriedResidual), REFS);

  // 3) 全已执行拒绝：10/源10 已执行 10 → 没有可转移余量。
  const exhausted = consumed(instruction([{ quantity: "10" }]), "10");
  assert.throws(() => transferInstructionRemainder(exhausted, "dld_ins", { id: "dld_new_x", documentNo: "INS-X", date: "2026-02-05" }, () => "ln_new_x", REFS),
    /已全部执行|delivery_transfer_empty/);

  // 4) 无来源指令行整行承接：10 → 新行 10、无来源（未分配就是全部余量）。
  const unallocated = instruction([]);
  validateDeliveryFacts(unallocated, REFS);
  const carriedWhole = transferInstructionRemainder(unallocated, "dld_ins", { id: "dld_new_n", documentNo: "INS-N", date: "2026-02-06" }, () => "ln_new_n", REFS);
  assert.equal(carriedWhole.lines.length, 1);
  assert.equal(carriedWhole.lines[0].quantity, "10");
  assert.equal(carriedWhole.sources.length, 0);
  validateDeliveryFacts(merged(unallocated, carriedWhole), REFS);

  // 5) 既有全分配路径不变：10/源10 未执行 → 新行 10、源 10 原样承接，金额从新行金额守恒分摊。
  const full = instruction([{ quantity: "10" }]);
  validateDeliveryFacts(full, REFS);
  const carriedFull = transferInstructionRemainder(full, "dld_ins", { id: "dld_new_f", documentNo: "INS-F", date: "2026-02-07" }, () => "ln_new_f", REFS);
  assert.equal(carriedFull.lines[0].quantity, "10");
  assert.deepEqual(carriedFull.sources.map(source => source.quantity), ["10"]);
  assert.equal(carriedFull.sources[0].netAmount, "10222");
  assert.equal(carriedFull.sources[0].transferredFrom, full.sources[0].id);
  validateDeliveryFacts(merged(full, carriedFull), REFS);
});

test("null 价格 ≠ 0：未知保留 null 不伪造金额，免费为 0；来源金额同步", () => {
  const unknown = withSources(line("dld_u", { unitPrice: null, quantity: "4" }), [{ quantity: "4" }]);
  assert.equal(unknown.facts.lines[0].netAmount, null);
  assert.equal(unknown.facts.lines[0].unitPrice, null);
  assert.equal(unknown.facts.sources[0].netAmount, null, "未知金额不分配伪金额");
  assert.equal(unknown.unallocated.netAmount, null);
  const free = withSources(line("dld_f", { unitPrice: "0", quantity: "4" }), [{ quantity: "4" }]);
  assert.deepEqual([free.facts.lines[0].unitPrice, free.facts.lines[0].netAmount], ["0", "0"]);
  assert.equal(free.facts.sources[0].netAmount, "0");
  assert.notEqual(unknown.facts.lines[0].netAmount, free.facts.lines[0].netAmount, "null 与 0 语义不同");
});

test("显式合拆：兼容性含项目快照/退回关联；金额按行重算并从新行重新守恒；来源显式份额归属", () => {
  const first = line("dld_d", { quantity: "5", order: 1 });
  const second = line("dld_d", { quantity: "7", order: 2 });
  const shares = withSources(second, [{ quantity: "3", planItemId: "pli_1" }, { quantity: "4", planItemId: "pli_2" }]).facts.sources;
  const facts = { documents: [instructionDoc({ id: "dld_d", phase: "instruction_draft" })], lines: [first, second], sources: shares };
  validateDeliveryFacts(facts, REFS);
  const merged = mergeDeliveryLines(facts, "dld_d", [first.id, second.id], "ln_m");
  assert.equal(merged.lines.length, 1);
  assert.equal(merged.lines[0].quantity, "12");
  assert.equal(merged.lines[0].netAmount, "12266");
  assert.equal(merged.lines[0].packageId, "pkg_p");
  assert.equal(merged.recomputeDelta.net, 0n, "5+7 各自舍入 5111+7155 与合并 12266 恰好相等");
  assert.equal(merged.sources.length, 2, "来源随行合并");
  assert.deepEqual(merged.sources.map(source => source.order), [1, 2]);
  // 项目快照不同不能合并；用途不同不能合并。
  const otherProject = line("dld_d", { quantity: "1", order: 3, projectId: "prj_b" });
  assert.throws(() => mergeDeliveryLines({ ...facts, lines: [...facts.lines, otherProject] }, "dld_d", [first.id, otherProject.id], "ln_m2"), /project_differs/);
  const otherPurpose = line("dld_d", { quantity: "1", order: 3, purpose: "gift" });
  assert.throws(() => mergeDeliveryLines({ ...facts, lines: [...facts.lines, otherPurpose] }, "dld_d", [first.id, otherPurpose.id], "ln_m3"), /purpose_differs/);

  const sourceIds = (() => { let n = 0; return () => "dls_new_" + (++n); })();
  const split = splitDeliveryLine(facts, "dld_d", second.id, [{ quantity: "3", sources: [{ sourceId: shares[0].id, quantity: "3" }] }, { quantity: "4", sources: [{ sourceId: shares[1].id, quantity: "4" }] }], ["ln_s1", "ln_s2"], sourceIds);
  assert.deepEqual(split.lines.map(item => [item.id, item.quantity, item.netAmount]), [[first.id, "5", "5111"], ["ln_s1", "3", "3066"], ["ln_s2", "4", "4089"]]);
  assert.equal(Number(split.lines[1].netAmount) + Number(split.lines[2].netAmount), 7155, "两份独立舍入 3066+4089 与原 7155 相等");
  assert.deepEqual(split.totalDelta, { net: 0n, tax: 0n, gross: 0n });
  assert.throws(() => splitDeliveryLine(facts, "dld_d", second.id, [{ quantity: "7", sources: [{ sourceId: shares[0].id, quantity: "3" }] }], ["ln_s3"], sourceIds), /份额累计/);
  assert.throws(() => splitDeliveryLine(facts, "dld_d", second.id, [{ quantity: "6", sources: [{ sourceId: shares[0].id, quantity: "3" }] }, { quantity: "4", sources: [{ sourceId: shares[1].id, quantity: "4" }] }], ["ln_s4", "ln_s5"], sourceIds), /精确等于原行数量/);
});

test("跨包件合行：同项目同合同 A2+A8 → A10 单行 102.22，来源金额从新行重新守恒、保留义务追溯", () => {
  // 两个包件同项目同合同（同单据头）：各一行 A2/A8，来源分别为不同义务。
  const a2 = line("dld_d", { quantity: "2", order: 1, packageId: "pkg_p" });
  const a8 = line("dld_d", { quantity: "8", order: 2, packageId: "pkg_q" });
  const s2 = withSources(a2, [{ obligationId: "obl_o", quantity: "2" }]).facts.sources;
  const s8 = withSources(a8, [{ obligationId: "obl_o2", quantity: "8" }]).facts.sources;
  const facts = { documents: [instructionDoc({ id: "dld_d", phase: "instruction_draft" })], lines: [a2, a8], sources: [...s2, ...s8] };
  validateDeliveryFacts(facts, REFS);
  assert.deepEqual([a2.netAmount, a8.netAmount], ["2044", "8177"], "两行独立舍入合计 10221");
  const merged = mergeDeliveryLines(facts, "dld_d", [a2.id, a8.id], "ln_mp");
  assert.equal(merged.lines[0].quantity, "10");
  assert.equal(merged.lines[0].netAmount, "10222", "合并后单行独立舍入 102.22");
  assert.equal(merged.lines[0].packageId, null, "跨包件合行不再属于单一包件");
  assert.equal(merged.lines[0].projectId, "prj_a", "项目快照保留");
  assert.equal(merged.recomputeDelta.net, 1n, "结构变化 +1 分显式呈现");
  assert.deepEqual(merged.sources.map(source => source.quantity), ["2", "8"]);
  assert.deepEqual(merged.sources.map(source => source.obligationId), ["obl_o", "obl_o2"], "来源保留各自义务/包件追溯");
  assert.equal(Number(merged.sources[0].netAmount) + Number(merged.sources[1].netAmount), 10222, "来源金额从新行 10222 重新守恒分摊（2044+8178），不是旧源合计 10221");
  validateDeliveryFacts({ documents: facts.documents, lines: merged.lines, sources: merged.sources }, REFS);
});

test("同来源拆多行：单源 10 拆 2+8，份额累计恰等原源量，各行量/钱守恒", () => {
  const single = line("dld_d", { quantity: "10", order: 1 });
  const source = withSources(single, [{ quantity: "10" }]).facts.sources[0];
  const facts = { documents: [instructionDoc({ id: "dld_d", phase: "instruction_draft" })], lines: [single], sources: [source] };
  validateDeliveryFacts(facts, REFS);
  let n = 0;
  const split = splitDeliveryLine(facts, "dld_d", single.id, [
    { quantity: "2", sources: [{ sourceId: source.id, quantity: "2" }] },
    { quantity: "8", sources: [{ sourceId: source.id, quantity: "8" }] },
  ], ["ln_a2", "ln_a8"], () => "dls_split_" + (++n));
  assert.deepEqual(split.lines.map(item => [item.id, item.quantity, item.netAmount]), [["ln_a2", "2", "2044"], ["ln_a8", "8", "8177"]]);
  assert.equal(split.sources.length, 2, "同一来源拆到两个真实行，各留份额");
  assert.deepEqual(split.sources.map(item => [item.quantity, item.obligationId]), [["2", "obl_o"], ["8", "obl_o"]]);
  assert.equal(Number(split.sources[0].netAmount) + Number(split.sources[1].netAmount), 10221, "各行金额从各行金额分摊，合计 2044+8177");
  validateDeliveryFacts({ documents: facts.documents, lines: split.lines, sources: split.sources }, REFS);
  // 份额累计不等原源量：拒绝。
  assert.throws(() => splitDeliveryLine(facts, "dld_d", single.id, [
    { quantity: "2", sources: [{ sourceId: source.id, quantity: "2" }] },
    { quantity: "8", sources: [{ sourceId: source.id, quantity: "7" }] },
  ], ["ln_x1", "ln_x2"], () => "dls_bad"), /份额累计/);
});

test("项目快照回归：包件改项目后旧实际不漂移，新登记捕获新项目，历史不做 sameTarget 校验", () => {
  const rows = {
    packages: [{ id: "pkg_p", digest: "g-p", values: { code: "P", project: "prj_a" } }],
    projects: [{ id: "prj_a", digest: "g-a", values: { code: "A" } }, { id: "prj_b", digest: "g-b", values: { code: "B" } }],
    materials: [{ id: "mat_a", digest: "g-m", values: { code: "A", unit: "件" } }],
    obligations: [{ id: "obl_o", digest: "g-o", values: { package: "pkg_p", material: "mat_a", quantity: "10", unit: "件" } }],
    delivery_series: [{ id: "s1", digest: "g-s", values: { package: "pkg_p", current_version: "plv_1" } }],
    delivery_plan_versions: [{ id: "plv_1", digest: "g-v", values: { series: "s1", version: 1 } }],
    delivery_plan_logical_items: [{ id: "lg1", digest: "g-l", values: { series: "s1", obligation: "obl_o" } }],
    delivery_plan_items: [{ id: "pli_1", digest: "g-i", values: { plan_version: "plv_1", logical_item: "lg1", share: 1, quantity: "10", plan_date: "2026-01-31" } }],
    column_batches: [], agreements: [{ id: "agr_c", digest: "g-c", values: { code: "C" } }],
    delivery_documents: [], delivery_lines: [], delivery_sources: [],
  };
  const first = registerDelivery(rows, { documents: [], lines: [], sources: [] }, {
    documentNo: "D1", date: "2026-01-10", lines: [{
      packageId: "pkg_p", material: "mat_a", purpose: "normal", quantity: "8", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl_o", planItem: "pli_1", quantity: "8" }],
    }],
  });
  assert.ok(first.operations.some(op => op.entity === "delivery_documents" && op.values.phase === "delivery_confirmed"));

  // 模拟宿主已应用第一笔：权威行回到 rows/facts。
  const appliedDoc = { id: "dld_d1", digest: "g-d1", values: { phase: "delivery_confirmed", document_no: "D1", date: "2026-01-10", agreement: "agr_c", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } };
  const appliedLine = { id: "ln_d1", digest: "g-l1", values: { document: "dld_d1", order: 1, package: "pkg_p", project: "prj_a", material: "mat_a", unit: "件", purpose: "normal", quantity: "8", price_version: null, price_note: null, unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "8177", tax_amount: "0", gross_amount: "8177", original_line: null } };
  const appliedSource = { id: "dls_d1", digest: "g-s1", values: { owner_line: "ln_d1", order: 1, obligation: "obl_o", plan_item: "pli_1", column_batch: null, instruction_source: null, transferred_from: null, quantity: "8", net_amount: "8177", tax_amount: "0", gross_amount: "8177" } };
  rows.delivery_documents = [appliedDoc]; rows.delivery_lines = [appliedLine]; rows.delivery_sources = [appliedSource];
  const factsBefore = deliveryFactsFromRows(rows);
  assert.equal(factsBefore.lines[0].projectId, "prj_a");
  assert.deepEqual(confirmedProjectTotals(factsBefore), [{ projectId: "prj_a", quantity: "8" }]);

  // 包件改项目：旧实际快照不漂移；历史一致性不与包件当前项目比对（不判坏、不阻塞重绑）。
  rows.packages[0].values.project = "prj_b";
  const factsAfter = deliveryFactsFromRows(rows);
  assert.equal(factsAfter.lines[0].projectId, "prj_a", "旧实际项目快照不随包件漂移");
  assert.deepEqual(confirmedProjectTotals(factsAfter), [{ projectId: "prj_a", quantity: "8" }]);

  // 新登记按当时关系封存新项目快照。
  const second = registerDelivery(rows, factsAfter, {
    documentNo: "D2", date: "2026-02-01", lines: [{
      packageId: "pkg_p", material: "mat_a", purpose: "normal", quantity: "2", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl_o", planItem: "pli_1", quantity: "2" }],
    }],
  });
  assert.equal(second.operations.find(op => op.entity === "delivery_lines").values.project, "prj_b", "新登记捕获当前项目快照");

  // 退回沿原交付项目快照：包件已改项目 prj_b，退回 D1 原行仍封存 prj_a，不随重绑漂移。
  const back = registerDelivery(rows, factsAfter, {
    documentNo: "B1", date: "2026-02-10", lines: [{
      packageId: "pkg_p", material: "mat_a", purpose: "salesReturn", quantity: "1", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0", originalLine: factsAfter.lines[0].id,
      sources: [{ obligation: "obl_o", quantity: "1" }],
    }],
  });
  assert.equal(back.operations.find(op => op.entity === "delivery_lines").values.project, "prj_a", "退回沿原交付项目快照，不随包件重绑漂移");
});

const instructionRowsFixture = () => ({
  // 真实宿主风格 canonical ID（15 位小写字母数字，无品牌前缀）：领域侧经可逆适配进入，写回去前缀。
  packages: [{ id: "pkg000000000001", digest: "g-p", values: { code: "P", project: "prj0000000001aa" } }],
  projects: [{ id: "prj0000000001aa", digest: "g-a", values: { code: "A" } }, { id: "prj0000000002bb", digest: "g-a2", values: { code: "B" } }],
  materials: [{ id: "mat000000000001", digest: "g-m", values: { code: "A", unit: "件" } }, { id: "mat000000000002", digest: "g-m2", values: { code: "B件", unit: "套" } }],
  obligations: [{ id: "obl000000000001", digest: "g-o", values: { package: "pkg000000000001", material: "mat000000000001", quantity: "10", unit: "件", source_key: "S1" } },
    { id: "obl000000000002", digest: "g-o2", values: { package: "pkg000000000001", material: "mat000000000002", quantity: "6", unit: "套", source_key: "S2" } }],
  delivery_series: [{ id: "ser000000000001", digest: "g-s", values: { package: "pkg000000000001", current_version: "plv000000000001" } }],
  delivery_plan_versions: [{ id: "plv000000000001", digest: "g-v", values: { series: "ser000000000001", version: 1 } }],
  delivery_plan_logical_items: [{ id: "lg0000000000001", digest: "g-l", values: { series: "ser000000000001", obligation: "obl000000000001" } }],
  delivery_plan_items: [{ id: "pli000000000001", digest: "g-i", values: { plan_version: "plv000000000001", logical_item: "lg0000000000001", share: 1, obligation: "obl000000000001", quantity: "10", plan_date: "2026-01-31" } }],
  column_batches: [], agreements: [{ id: "agr000000000001", digest: "g-c", values: { code: "C" } }],
  delivery_documents: [{ id: "doc0000000000ins", digest: "guard-ins", values: { phase: "instruction_open", document_no: "INS-1", date: "2026-01-05", agreement: "agr000000000001", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: 0 } }],
  delivery_lines: [{ id: "lin0000000000ins", digest: "g-li", values: { document: "doc0000000000ins", order: 1, package: "pkg000000000001", project: "prj0000000001aa", material: "mat000000000001", unit: "件", purpose: "normal", quantity: "10", price_version: "pxv000000000001", price_note: "合同价", unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "10222", tax_amount: "0", gross_amount: "10222", original_line: null } }],
  delivery_sources: [{ id: "src0000000000ins", digest: "g-si", values: { owner_line: "lin0000000000ins", order: 1, obligation: "obl000000000001", plan_item: "pli000000000001", column_batch: null, instruction_source: null, transferred_from: null, quantity: "10", net_amount: "10222", tax_amount: "0", gross_amount: "10222" } }],
});

test("指令承接按本次行核对原项目和包件，草稿可读但重绑后不可直接确认或新登记", () => {
  const rows = instructionRowsFixture();
  const saved = (id, row, extra) => ({ id, digest: "g-" + id, values: { ...row.values, ...extra } });
  rows.delivery_documents.push(saved("draft", rows.delivery_documents[0], { phase: "delivery_draft", document_no: "COLD" }));
  rows.delivery_lines.push(saved("draft_line", rows.delivery_lines[0], { document: "draft" }));
  rows.delivery_sources.push(saved("draft_src", rows.delivery_sources[0], { owner_line: "draft_line", instruction_source: rows.delivery_sources[0].id }));
  rows.packages[0].values.project = rows.projects[1].id;
  const facts = deliveryFactsFromRows(rows);
  const draftId = facts.documents.find(doc => doc.phase === "delivery_draft").id;
  assert.equal(facts.lines.find(line => line.documentId === draftId).projectId, rows.projects[0].id);
  assert.throws(() => confirmDeliveryDraft(rows, facts, draftId, "2026-01-10"), /项目/);
  const input = {
    documentNo: "NEXT", date: "2026-01-10", lines: [{
      packageId: rows.packages[0].id, material: rows.materials[0].id, purpose: "normal", quantity: "2",
      unitPrice: "10.2215", currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: rows.obligations[0].id, instructionSource: facts.sources[0].id, quantity: "2" }],
    }],
  };
  assert.throws(() => registerDelivery(rows, facts, input), /项目/);
  assert.throws(() => saveDeliveryDraft(rows, facts, { ...input, phase: "delivery_draft" }), /项目/);
  rows.packages[0].values.project = rows.projects[0].id;
  rows.package_agreement_bindings = [saved("other", rows.packages[0], { package: rows.packages[0].id, agreement: "unrelated" })];
  assert.throws(() => confirmDeliveryDraft(rows, facts, draftId, "2026-01-10"), /合同/);
});

test("canonical 冷读与写回：真实无前缀 15 位 ID 可逆适配，不报 id_format；操作 recordId/FK 全为 canonical 或同事务 temp", () => {
  const rows = instructionRowsFixture();
  const facts = deliveryFactsFromRows(rows);
  // 领域侧带品牌前缀（可逆），引用关系闭合通过 validateDeliveryFacts（含身份核验）。
  assert.equal(facts.documents[0].id, "dld_doc0000000000ins");
  assert.equal(facts.lines[0].documentId, "dld_doc0000000000ins");
  assert.equal(facts.sources[0].ownerLineId, "ln_lin0000000000ins");
  const plan = registerDelivery(rows, facts, {
    documentNo: "D1", date: "2026-01-10", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "8", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", instructionSource: facts.sources[0].id, quantity: "8" }],
    }],
  });
  for (const op of plan.operations) {
    if (op.recordId !== undefined) assert.match(op.recordId, /^[a-z0-9]{10,20}$/, `recordId 必须是 canonical：${op.recordId}`);
    if (op.entity === "delivery_sources" && op.kind === "create")
      assert.equal(op.values.instruction_source, "src0000000000ins", "承接指令源写 canonical，不写带前缀伪 ID");
  }
  const guard = plan.operations.find(op => op.kind === "update");
  assert.equal(guard.recordId, "doc0000000000ins");
});

test("命令层：草稿不占用（保存允许）、下达按占用拒绝；直接登记含 guard；余量不足/超发处理", () => {
  const rows = instructionRowsFixture();
  const facts = deliveryFactsFromRows(rows);
  const draft = saveDeliveryDraft(rows, { documents: [], lines: [], sources: [] }, {
    documentNo: "INS-D", date: "2026-01-06", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "3", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0", sources: [{ obligation: "obl000000000001", planItem: "pli000000000001", quantity: "3" }],
    }],
  });
  assert.deepEqual(draft.operations.map(op => op.entity), ["delivery_documents", "delivery_lines", "delivery_sources"], "头+行+源一笔原子事务");
  assert.equal(draft.operations[0].values.phase, "instruction_draft");
  // 回归（旧实现错误地拒绝）：已有开放指令占 10 时保存草稿 3 仍允许——草稿不占用。
  const draft2 = saveDeliveryDraft(rows, facts, {
    documentNo: "INS-D2", date: "2026-01-06", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "3", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0", sources: [{ obligation: "obl000000000001", planItem: "pli000000000001", quantity: "3" }],
    }],
  });
  assert.equal(draft2.operations[0].values.phase, "instruction_draft", "草稿保存不做占用检查");
  // 下达才检查占用：开放指令已占 10，草稿 3 下达被拒（同口径提前报错）。
  const draftRows = structuredClone(rows);
  draftRows.delivery_documents.push({ id: "doc0000000000dft", digest: "g-dft", values: { phase: "instruction_draft", document_no: "INS-D2", date: "2026-01-06", agreement: "agr000000000001", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  draftRows.delivery_lines.push({ id: "lin0000000000dft", digest: "g-lft", values: { document: "doc0000000000dft", order: 1, package: "pkg000000000001", project: "prj0000000001aa", material: "mat000000000001", unit: "件", purpose: "normal", quantity: "3", price_version: null, price_note: null, unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "3066", tax_amount: "0", gross_amount: "3066", original_line: null } });
  draftRows.delivery_sources.push({ id: "src0000000000dft", digest: "g-sft", values: { owner_line: "lin0000000000dft", order: 1, obligation: "obl000000000001", plan_item: "pli000000000001", column_batch: null, instruction_source: null, transferred_from: null, quantity: "3", net_amount: "3066", tax_amount: "0", gross_amount: "3066" } });
  const draftFacts = deliveryFactsFromRows(draftRows);
  const draftDomainId = draftFacts.documents.find(d => d.phase === "instruction_draft").id;
  // 下达开放新指令会与既有开放指令共同超计划：由计划桶/义务 scope 校验拒绝。
  assert.throws(() => issueInstruction(draftRows, draftFacts, draftDomainId, "2026-01-07"), /占用|超过/);

  const registration = registerDelivery(rows, facts, {
    documentNo: "D1", date: "2026-01-10", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "8", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", instructionSource: facts.sources[0].id, quantity: "8" }],
    }],
  });
  assert.ok(registration.operations.some(op => op.entity === "delivery_documents" && op.values.phase === "delivery_confirmed"));
  const guard = registration.operations.find(op => op.kind === "update" && op.recordId === "doc0000000000ins");
  assert.deepEqual([guard.expectedDigest, guard.values.source_revision], ["guard-ins", 1], "实际登记写指令并发守卫（source_revision+1）");

  assert.throws(() => registerDelivery(rows, facts, {
    documentNo: "D2", date: "2026-01-11", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "11", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", instructionSource: facts.sources[0].id, quantity: "11" }],
    }],
  }), /余量不足/);

  const over = registerDelivery(rows, facts, {
    documentNo: "D3", date: "2026-01-12", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "5", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", instructionSource: facts.sources[0].id, quantity: "2" }],
    }],
  });
  assert.equal(over.operations.find(op => op.entity === "delivery_lines").values.quantity, "5", "超发数量完整保存不截断");

  const close = closeInstruction(rows, facts, facts.documents[0].id, "2026-02-05", "客户取消剩余");
  assert.deepEqual(close.operations, [{ kind: "update", entity: "delivery_documents", recordId: "doc0000000000ins", expectedDigest: "guard-ins", values: { phase: "instruction_closed", closed_date: "2026-02-05", closed_reason: "客户取消剩余" } }]);

  const transfer = transferInstruction(rows, facts, facts.documents[0].id, { documentNo: "INS-2", date: "2026-02-02" });
  const transferred = transfer.operations.find(op => op.kind === "update" && op.recordId === "doc0000000000ins");
  assert.equal(transferred.values.phase, "instruction_transferred");
  assert.equal(transfer.operations.find(op => op.entity === "delivery_documents" && op.kind === "create").values.phase, "instruction_open");
  const transferSource = transfer.operations.find(op => op.entity === "delivery_sources");
  assert.equal(transferSource.values.quantity, "10");
  assert.equal(transferSource.values.transferred_from, "src0000000000ins", "转移承接写 canonical 原源");
});

test("来源身份：B 物料行不能借 A 物料义务/指令源；义务/计划/列批归属一致才通过", () => {
  const rows = instructionRowsFixture();
  const facts = deliveryFactsFromRows(rows);
  // 回归（旧实现只查存在）：行选 B 物料 + A 物料义务 → 拒绝。
  assert.throws(() => registerDelivery(rows, facts, {
    documentNo: "DX", date: "2026-01-10", lines: [{
      packageId: "pkg000000000001", material: "mat000000000002", purpose: "normal", quantity: "2", unitPrice: "1",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", quantity: "2" }],
    }],
  }), /物料不一致/);
  // B 物料行借 A 物料的开放指令源同样拒绝。
  assert.throws(() => registerDelivery(rows, facts, {
    documentNo: "DY", date: "2026-01-10", lines: [{
      packageId: "pkg000000000001", material: "mat000000000002", purpose: "normal", quantity: "2", unitPrice: "1",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", instructionSource: facts.sources[0].id, quantity: "2" }],
    }],
  }), /物料|义务/);
  // 计划项属于另一义务 → 拒绝。
  const otherPlan = { id: "pli000000000002", digest: "g-i2", values: { plan_version: "plv000000000001", logical_item: "lg0000000000001", share: 1, obligation: "obl000000000002", quantity: "6", plan_date: "2026-01-31" } };
  rows.delivery_plan_items.push(otherPlan);
  const facts2 = deliveryFactsFromRows(rows);
  assert.throws(() => saveDeliveryDraft(rows, facts2, {
    documentNo: "DZ", date: "2026-01-10", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "1", unitPrice: "1",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", planItem: "pli000000000002", quantity: "1" }],
    }],
  }), /另一义务/);
});

test("占用 scope 与历史计划桶：双义务不串桶；换版后旧计划项解析到同一稳定桶不落 direct 双计", () => {
  const rows = instructionRowsFixture();
  // 义务 A 计划 10 已由开放指令占 10；义务 B（另一物料）计划 6：不得混入 A 的 scope（旧实现 total=20+）。
  const facts = deliveryFactsFromRows(rows);
  const reportA = reservationBalance({
    obligation: { id: "obl000000000001", quantity: "10" },
    planItems: currentPlanItems(rows), facts,
  });
  assert.equal(reportA.totalOccupied, "10", "A 义务只看 A 的计划/指令/实际");
  // 历史桶：pli1(v1) 已执行 10；发布 v2 同 logical/share 的 pli2 P=10 → 桶归并解析，不再 direct 双计。
  rows.delivery_series[0].values.current_version = "plv000000000002";
  rows.delivery_plan_versions.push({ id: "plv000000000002", digest: "g-v2", values: { series: "ser000000000001", version: 2 } });
  rows.delivery_plan_items.push({ id: "pli000000000003", digest: "g-i3", values: { plan_version: "plv000000000002", logical_item: "lg0000000000001", share: 1, obligation: "obl000000000001", quantity: "10", plan_date: "2026-02-28" } });
  rows.delivery_documents.push({ id: "doc0000000000da1", digest: "g-da1", values: { phase: "delivery_confirmed", document_no: "DA", date: "2026-01-10", agreement: "agr000000000001", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  rows.delivery_lines.push({ id: "lin0000000000da1", digest: "g-la1", values: { document: "doc0000000000da1", order: 1, package: "pkg000000000001", project: "prj0000000001aa", material: "mat000000000001", unit: "件", purpose: "normal", quantity: "8", price_version: null, price_note: null, unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "8177", tax_amount: "0", gross_amount: "8177", original_line: null } });
  rows.delivery_sources.push({ id: "src0000000000da1", digest: "g-sa1", values: { owner_line: "lin0000000000da1", order: 1, obligation: "obl000000000001", plan_item: null, column_batch: null, instruction_source: "src0000000000ins", transferred_from: null, quantity: "8", net_amount: "8177", tax_amount: "0", gross_amount: "8177" } });
  rows.delivery_documents[0].values.source_revision = 1;
  const refreshed = deliveryFactsFromRows(rows);
  const report = reservationBalance({
    obligation: { id: "obl000000000001", quantity: "10" },
    planItems: currentPlanItems(rows), facts: refreshed,
  });
  // v1 项已执行 8（经指令源归桶 pli1→同 logical/share 稳定桶）；开放指令余量 2；v2 P=10 同桶 → 占用 10 不双计。
  assert.equal(report.directOccupied, "0", "历史计划项解析到稳定桶，不落无计划直接占用");
  assert.equal(report.totalOccupied, "10");
  assert.equal(report.buckets.length, 1, "同 logical/share 换版归同一桶");
});

test("下达快照在事务内刷新：草稿包件改项目后下达，行项目快照随当时关系提交；退回行不刷", () => {
  const rows = instructionRowsFixture();
  rows.delivery_documents[0].values.phase = "instruction_draft";
  // 草稿保存时包件在项目 A；下达前包件改到项目 B：下达事务把行快照刷为 B（旧实现只改内存仍封 A）。
  rows.packages[0].values.project = "prj0000000002bb";
  const facts = deliveryFactsFromRows(rows);
  const issued = issueInstruction(rows, facts, facts.documents[0].id, "2026-01-06");
  const lineUpdate = issued.operations.find(op => op.entity === "delivery_lines");
  assert.equal(lineUpdate.values.project, "prj0000000002bb", "下达事务提交行项目快照刷新");
  assert.equal(lineUpdate.recordId, "lin0000000000ins");
});


test("编辑中的交付草稿与确认同一原子事务：所见数量即确认数量（10→8 不再用旧 facts 提交 10）", () => {
  const rows = instructionRowsFixture();
  rows.delivery_documents.push({ id: "doc0000000000dd1", digest: "g-dd1", values: { phase: "delivery_draft", document_no: "DD", date: "2026-01-08", agreement: "agr000000000001", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  rows.delivery_lines.push({ id: "lin0000000000dd1", digest: "g-ld1", values: { document: "doc0000000000dd1", order: 1, package: "pkg000000000001", project: "prj0000000001aa", material: "mat000000000001", unit: "件", purpose: "normal", quantity: "10", price_version: "pxv000000000001", price_note: "合同价", unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "10222", tax_amount: "0", gross_amount: "10222", original_line: null } });
  rows.delivery_sources.push({ id: "src0000000000dd1", digest: "g-sd1", values: { owner_line: "lin0000000000dd1", order: 1, obligation: "obl000000000001", plan_item: "pli000000000001", column_batch: null, instruction_source: "src0000000000ins", transferred_from: null, quantity: "10", net_amount: "10222", tax_amount: "0", gross_amount: "10222" } });
  const facts = deliveryFactsFromRows(rows);
  const draftDomainId = facts.documents.find(d => d.phase === "delivery_draft").id;
  // 用户把行 10 改 8、源 10 改 8 后直接确认：同一笔事务替换行/源 + 置 confirmed + guard。
  const plan = confirmEditedDeliveryDraft(rows, facts, draftDomainId,withDraftIds(rows, draftDomainId, {
    documentNo: "DD", date: "2026-01-08", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "8", unitPrice: "10.2215",
      priceVersion: "pxv000000001", priceNote: "合同价", currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", planItem: "pli000000000001", instructionSource: facts.sources.find(s => s.id.endsWith("src0000000000ins")).id, quantity: "8" }],
    }],
  }), "2026-01-09");
  const kinds = plan.operations.map(op => op.kind);
  assert.deepEqual(kinds, ["update", "update", "update", "update", "update"], "替换行/源+确认+指令与项目快照守卫一笔事务");
  const head = plan.operations[0];
  assert.equal(head.recordId, "doc0000000000dd1");
  assert.deepEqual([head.values.phase, head.values.date], ["delivery_confirmed", "2026-01-09"]);
  const created = plan.operations.find(op => op.entity === "delivery_lines" && op.kind === "update");
  assert.equal(created.values.quantity, "8", "确认数量取当前编辑值 8，不是旧 facts 的 10");
  assert.equal(created.values.document, "doc0000000000dd1", "既存单据行引用 canonical 头（非 temp 悬空引用）");
  assert.equal(created.values.price_version, "pxv000000001", "编辑往返保留价格版本追溯");
  const guard = plan.operations.find(op => op.values && op.values.source_revision === 1);
  assert.equal(guard.recordId, "doc0000000000ins", "同事务写指令守卫");
});

test("双窗口竞争同一余量：两笔计划携带同一 expectedDigest；刷新后重建则业务拒绝", () => {
  const rows = instructionRowsFixture();
  const facts = deliveryFactsFromRows(rows);
  const input = (no, date) => ({
    documentNo: no, date, lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "8", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", instructionSource: facts.sources[0].id, quantity: "8" }],
    }],
  });
  const windowA = registerDelivery(rows, facts, input("DA", "2026-01-10"));
  const windowB = registerDelivery(rows, facts, input("DB", "2026-01-10"));
  const guardA = windowA.operations.find(op => op.kind === "update");
  const guardB = windowB.operations.find(op => op.kind === "update");
  assert.equal(guardA.expectedDigest, guardB.expectedDigest, "同一快照构建的两笔计划携带同一并发守卫；宿主对第二笔整事务拒绝");

  rows.delivery_documents[0].values.source_revision = 1;
  rows.delivery_documents[0].digest = "guard-v2";
  rows.delivery_documents.push({ id: "doc0000000000da2", digest: "g-da2", values: { phase: "delivery_confirmed", document_no: "DA", date: "2026-01-10", agreement: "agr000000000001", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  rows.delivery_lines.push({ id: "lin0000000000da2", digest: "g-la2", values: { document: "doc0000000000da2", order: 1, package: "pkg000000000001", project: "prj0000000001aa", material: "mat000000000001", unit: "件", purpose: "normal", quantity: "8", price_version: null, price_note: null, unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "8177", tax_amount: "0", gross_amount: "8177", original_line: null } });
  rows.delivery_sources.push({ id: "src0000000000da2", digest: "g-sa2", values: { owner_line: "lin0000000000da2", order: 1, obligation: "obl000000000001", plan_item: null, column_batch: null, instruction_source: "src0000000000ins", transferred_from: null, quantity: "8", net_amount: "8177", tax_amount: "0", gross_amount: "8177" } });
  const refreshed = deliveryFactsFromRows(rows);
  assert.equal(openInstructionSources(refreshed)[0].remainingQuantity, "2");
  assert.throws(() => registerDelivery(rows, refreshed, input("DB", "2026-01-11")), /余量不足/);
});

test("未编辑确认与更新草稿：canonical recordId/引用闭合；阶段迁移受控", () => {
  const rows = instructionRowsFixture();
  rows.delivery_documents.push({ id: "doc0000000000dd2", digest: "g-dd2", values: { phase: "delivery_draft", document_no: "DD", date: "2026-01-08", agreement: "agr000000000001", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  rows.delivery_lines.push({ id: "lin0000000000dd2", digest: "g-ld2", values: { document: "doc0000000000dd2", order: 1, package: "pkg000000000001", project: "prj0000000001aa", material: "mat000000000001", unit: "件", purpose: "normal", quantity: "2", price_version: null, price_note: null, unit_price: null, currency: "CNY", tax_basis: "exclusive", tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null, original_line: null } });
  rows.delivery_sources.push({ id: "src0000000000dd2", digest: "g-sd2", values: { owner_line: "lin0000000000dd2", order: 1, obligation: "obl000000000001", plan_item: null, column_batch: null, instruction_source: "src0000000000ins", transferred_from: null, quantity: "2", net_amount: null, tax_amount: null, gross_amount: null } });
  const facts = deliveryFactsFromRows(rows);
  const draftDomainId = facts.documents.find(d => d.phase === "delivery_draft").id;
  const confirmed = confirmDeliveryDraft(rows, facts, draftDomainId, "2026-01-09");
  const head = confirmed.operations.find(op => op.recordId === "doc0000000000dd2" && op.entity === "delivery_documents");
  assert.deepEqual([head.values.phase, head.values.date], ["delivery_confirmed", "2026-01-09"]);
  assert.ok(confirmed.operations.some(op => op.recordId === "doc0000000000ins" && op.values.source_revision === 1), "确认草稿同样写指令守卫");

  const update = updateDeliveryDraft(rows, facts, draftDomainId,withDraftIds(rows, draftDomainId, {
    documentNo: "DD", date: "2026-01-08", lines: [{
      packageId: "pkg000000000001", material: "mat000000000001", purpose: "normal", quantity: "2", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0",
      sources: [{ obligation: "obl000000000001", instructionSource: facts.sources[0].id, quantity: "2" }],
    }],
  }));
  assert.deepEqual(update.operations.map(op => op.kind), ["update", "update", "update"], "更新草稿同一事务替换头与行/源");
  const createdLine = update.operations.find(op => op.entity === "delivery_lines" && op.kind === "update");
  assert.equal(createdLine.values.unit_price, "10.2215");
  assert.equal(createdLine.values.document, "doc0000000000dd2", "既存单据行用 canonical 头引用（无 create 配对的 temp 引用被消除）");

  const insRows = instructionRowsFixture();
  insRows.delivery_documents[0].values.phase = "instruction_draft";
  const insFacts = deliveryFactsFromRows(insRows);
  const issued = issueInstruction(insRows, insFacts, insFacts.documents[0].id, "2026-01-06");
  assert.deepEqual(issued.operations[0].values, { phase: "instruction_open", date: "2026-01-06" });
  assert.throws(() => issueInstruction(rows, facts, draftDomainId, "2026-01-09"), /阶段迁移|只能/);
});

test("新建行/源的临时引用必须闭合，承接指令继承原计划份额", () => {
  const rows = instructionRowsFixture(), facts = deliveryFactsFromRows(rows);
  const plan = registerDelivery(rows, facts, { documentNo: "CLOSED-REFS", date: "2026-01-10", lines: [{
    packageId: rows.packages[0].id, material: rows.materials[0].id, purpose: "normal", quantity: "2",
    unitPrice: null, currency: "CNY", taxBasis: "exclusive", taxRate: null,
    sources: [{ obligation: rows.obligations[0].id, instructionSource: facts.sources[0].id, quantity: "2" }],
  }] });
  const created = new Set(plan.operations.filter(op => op.kind === "create").map(op => `${op.entity}/${op.tempId}`));
  for (const op of plan.operations) for (const value of Object.values(op.values ?? {})) {
    if (value && typeof value === "object" && "tempId" in value) assert.ok(created.has(`${value.entity}/${value.tempId}`));
  }
  const source = plan.operations.find(op => op.entity === "delivery_sources");
  assert.deepEqual(source.values.owner_line, { entity: "delivery_lines", tempId: "line_0" });
  assert.equal(source.values.plan_item, rows.delivery_sources[0].values.plan_item);
  const snapshotGuard = plan.operations.find(op => op.entity === "packages");
  assert.deepEqual(snapshotGuard, { kind: "update", entity: "packages", recordId: rows.packages[0].id, expectedDigest: rows.packages[0].digest, values: { project: rows.packages[0].values.project } });
});

test("三用途指令分别执行8转2，gift/afterSales不占正常额度，多源转移保持唯一身份", () => {
  const facts = { documents: [], lines: [], sources: [] };
  for (const [index, purpose] of ["normal", "gift", "afterSales"].entries()) {
    const doc = instructionDoc({ id: "dld_purpose_" + index, documentNo: "P" + index });
    const instructionLine = line(doc.id, { purpose, quantity: "10" });
    const parts = withSources(instructionLine, [{ quantity: "4", obligationId: "obl_o" }, { quantity: "6", obligationId: "obl_o2" }]);
    const actual = actualDoc("PURPOSE" + index, "2026-01-10");
    const actualLine = line(actual.id, { purpose, quantity: "8" });
    const allocations = allocateLineSources(actualLine, parts.facts.sources.map((source, i) => ({ obligationId: source.obligationId, instructionSourceId: source.id, quantity: i === 0 ? "3" : "5" })), () => "dls_purpose_" + (++sourceSeq));
    facts.documents.push(doc, actual); facts.lines.push(instructionLine, actualLine); facts.sources.push(...parts.facts.sources, ...allocations.sources);
    let lineIndex = 0;
    const moved = transferInstructionRemainder(facts, doc.id, { id: "dld_moved_" + index, documentNo: "MOVED" + index, date: "2026-01-11" }, () => "ln_move_" + index + "_" + (++lineIndex), REFS);
    assert.equal(new Set(moved.sources.map(source => source.id)).size, 2, "多来源转移不能复用 pending 身份");
    assert.deepEqual(moved.sources.map(source => source.quantity), ["1", "1"]);
    assert.equal(moved.lines[0].purpose, purpose);
    facts.documents = facts.documents.map(document => document.id === doc.id ? moved.closedDocument : document);
    facts.documents.push(moved.newDocument); facts.lines.push(...moved.lines); facts.sources.push(...moved.sources);
    validateDeliveryFacts(facts, REFS);
  }
  const report = reservationBalance({ obligation: { id: "obl_o", quantity: "4" }, planItems: [], facts });
  assert.equal(report.totalOccupied, "4", "normal的执行3+余量1；gift与售后有独立Q/X/R但不占正常额度");
  assert.deepEqual(report.violations, []);
  const normalSource = facts.sources.find(source => source.ownerLineId === facts.lines.find(line => line.purpose === "normal").id);
  const giftLine = facts.lines.find(line => line.purpose === "gift" && facts.documents.find(doc => doc.id === line.documentId).phase === "delivery_confirmed");
  const wrongSource = facts.sources.find(source => source.ownerLineId === giftLine.id);
  const normalLine = facts.lines.find(line => line.id === normalSource.ownerLineId);
  const normalDoc = facts.documents.find(document => document.id === normalLine.documentId);
  const giftDoc = facts.documents.find(document => document.id === giftLine.documentId);
  assert.throws(() => validateDeliveryFacts({ documents: [{ ...normalDoc, phase: "instruction_open", transferredTo: null }, giftDoc], lines: [normalLine, giftLine], sources: [normalSource, { ...wrongSource, order: 1, instructionSourceId: normalSource.id }] }, REFS), /用途/);
});

test("跨包件新来源必须同项目同合同；草稿下达时重新封存当前项目", async () => {
  const { issueEditedInstruction } = await import("../plugin/src/delivery-writes.ts");
  const rows = instructionRowsFixture(); rows.delivery_documents[0].values.phase = "instruction_draft";
  rows.packages[0].values.project = "prj0000000002bb";
  const facts = deliveryFactsFromRows(rows);
  const input = { documentNo: "EDITED-INS", date: "2026-01-07", lines: [{ packageId: rows.packages[0].id,
    project: "prj0000000001aa", material: rows.materials[0].id, purpose: "normal", quantity: "8", unitPrice: null,
    currency: "CNY", taxBasis: "exclusive", taxRate: null, sources: [{ obligation: rows.obligations[0].id, planItem: rows.delivery_plan_items[0].id, quantity: "8" }] }] };
  const issued = issueEditedInstruction(rows, facts, facts.documents[0].id,withDraftIds(rows, facts.documents[0].id, input), "2026-01-08");
  const actualLine = issued.operations.find(op => op.entity === "delivery_lines" && op.kind === "update");
  assert.equal(actualLine.values.quantity, "8"); assert.equal(actualLine.values.project, "prj0000000002bb");
  const wrong = { ...input, lines: [{ ...input.lines[0], packageId: null, project: "other-project" }] };
  assert.throws(() => registerDelivery(rows, { documents: [], lines: [], sources: [] }, wrong), /同一项目/);
});

test("权威冷读诊断错误金额与分配：不把原生不一致输入当作完成事实", () => {
  const rows = instructionRowsFixture();
  rows.delivery_lines[0].values.net_amount = "10221"; rows.delivery_lines[0].values.gross_amount = "10221";
  assert.throws(() => deliveryFactsFromRows(rows), { code: "delivery_amount_mismatch" });
  const other = instructionRowsFixture(); other.delivery_sources[0].values.net_amount = "10221"; other.delivery_sources[0].values.gross_amount = "10221";
  assert.throws(() => deliveryFactsFromRows(other), { code: "delivery_source_amount_mismatch" });
});

function confirmedRowsForReturn() {
  const rows = instructionRowsFixture();
  rows.delivery_documents[0].values.phase = "delivery_confirmed";
  rows.delivery_documents[0].values.document_no = "ORIGINAL-10";
  return rows;
}
function returnInputFor(rows, facts, quantity = "6") {
  return { documentNo: "RETURN", date: "2026-03-01", lines: [{ packageId: rows.packages[0].id, material: rows.materials[0].id,
    purpose: "salesReturn", quantity, unitPrice: null, currency: "CNY", taxBasis: "exclusive", taxRate: null,
    originalLine: facts.lines[0].id, sources: [] }] };
}
function withReturnDraft(rows) {
  rows.delivery_documents.push({ id: "return000000001", digest: "g-return", values: { ...rows.delivery_documents[0].values, phase: "delivery_draft", document_no: "RETURN", date: "2026-03-01" } });
  rows.delivery_lines.push({ id: "returnline00001", digest: "g-return-line", values: { ...rows.delivery_lines[0].values, document: "return000000001", purpose: "salesReturn", quantity: "6", unit_price: null, tax_rate: null,
    net_amount: null, tax_amount: null, gross_amount: null, original_line: rows.delivery_lines[0].id } });
  return rows;
}

test("退回直登、草稿确认与编辑确认均守卫原交付行读取时digest", () => {
  const rows = withReturnDraft(confirmedRowsForReturn()), facts = deliveryFactsFromRows(rows);
  const draft = facts.documents.find(document => document.phase === "delivery_draft");
  for (const plan of [registerDelivery(rows, facts, { ...returnInputFor(rows, facts), lines: Array.from({ length: 2 }, () => ({ ...returnInputFor(rows, facts).lines[0], quantity: "2" })) }),
    confirmDeliveryDraft(rows, facts, draft.id, "2026-03-01"),
    confirmEditedDeliveryDraft(rows, facts, draft.id,withDraftIds(rows, draft.id, { ...returnInputFor(rows, facts), phase: "delivery_draft" }), "2026-03-01")]) {
    const guard = plan.operations.find(op => op.kind === "update" && op.entity === "delivery_lines" && op.recordId === rows.delivery_lines[0].id);
    assert.ok(guard, "原行同事务读守卫不能省略；B在A提交后才preview也须拒绝旧表单");
    assert.equal(guard.expectedDigest, rows.delivery_lines[0].digest);
    assert.deepEqual(guard.values, { quantity: "10" });
    assert.equal(plan.operations.filter(op => op.kind === "update" && op.entity === "delivery_lines" && op.recordId === rows.delivery_lines[0].id).length, 1, "同行多次退回分配只提交一份原行守卫");
  }
});

test("主数据单位改件为箱后，退回和历史指令消费沿原行件，不放宽无指令新来源兼容", () => {
  const returnedRows = confirmedRowsForReturn(); returnedRows.materials[0].values.unit = "箱";
  const returnedFacts = deliveryFactsFromRows(returnedRows);
  const back = registerDelivery(returnedRows, returnedFacts, returnInputFor(returnedRows, returnedFacts, "1"));
  assert.equal(back.operations.find(op => op.entity === "delivery_lines" && op.kind === "create").values.unit, "件");
  const rows = instructionRowsFixture(); rows.materials[0].values.unit = "箱";
  const facts = deliveryFactsFromRows(rows);
  const input = { documentNo: "HISTORICAL-UNIT", date: "2026-03-02", lines: [{ packageId: rows.packages[0].id, material: rows.materials[0].id, purpose: "normal", quantity: "2", unitPrice: null,
    currency: "CNY", taxBasis: "exclusive", taxRate: null, sources: [{ obligation: rows.obligations[0].id, instructionSource: facts.sources[0].id, quantity: "2" }] }] };
  const actual = registerDelivery(rows, facts, input);
  assert.equal(actual.operations.find(op => op.entity === "delivery_lines" && op.kind === "create").values.unit, "件");
  assert.throws(() => registerDelivery(rows, facts, { ...input, lines: [{ ...input.lines[0], sources: [{ obligation: rows.obligations[0].id, quantity: "2" }] }] }), /单位/);
  rows.delivery_sources[0].values.plan_item = null;
  rows.delivery_series = []; rows.delivery_plan_versions = []; rows.delivery_plan_items = []; rows.delivery_plan_logical_items = [];
  rows.obligations[1].values = { ...rows.obligations[0].values, unit: "箱" };
  rows.delivery_documents.push({ id: "doc000000000002", digest: "g-doc2", values: { ...rows.delivery_documents[0].values, document_no: "INS-BOX" } });
  rows.delivery_lines.push({ id: "lin000000000002", digest: "g-line2", values: { ...rows.delivery_lines[0].values, document: "doc000000000002", unit: "箱" } });
  rows.delivery_sources.push({ id: "src000000000002", digest: "g-source2", values: { ...rows.delivery_sources[0].values, owner_line: "lin000000000002", obligation: rows.obligations[1].id } });
  const mixed = deliveryFactsFromRows(rows);
  assert.throws(() => registerDelivery(rows, mixed, { ...input, lines: [{ ...input.lines[0], sources: mixed.sources.map(source => ({ obligation: source.obligationId, instructionSource: source.id, quantity: "1" })) }] }), /单位不一致/);
});

function multiPackageRows(phase) {
  const rows = instructionRowsFixture();
  rows.delivery_documents[0].values.phase = phase;
  rows.packages.push({ id: "pkg000000000002", digest: "g-p2", values: { project: rows.packages[0].values.project, code: "Q" } });
  rows.obligations[1].values = { ...rows.obligations[0].values, package: rows.packages[1].id, quantity: "10" };
  rows.delivery_lines[0].values = { ...rows.delivery_lines[0].values, package: null, unit_price: null, tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null };
  const source = rows.delivery_sources[0];
  rows.delivery_sources = [
    { ...source, values: { ...source.values, plan_item: null, quantity: "2", net_amount: null, tax_amount: null, gross_amount: null } },
    { id: "src000000000002", digest: "g-source2", values: { ...source.values, order: 2, obligation: rows.obligations[1].id, plan_item: null, quantity: "8", net_amount: null, tax_amount: null, gross_amount: null } },
  ];
  rows.delivery_series = []; rows.delivery_plan_versions = []; rows.delivery_plan_items = []; rows.delivery_plan_logical_items = [];
  return rows;
}
function multiPackageInput(rows) {
  return { documentNo: "MULTI-PACKAGE", date: "2026-03-03", phase: "delivery_draft", lines: [{ packageId: null, project: "prj0000000001aa", material: rows.materials[0].id, purpose: "normal", quantity: "10",
    unitPrice: null, currency: "CNY", taxBasis: "exclusive", taxRate: null, sources: [{ obligation: rows.obligations[0].id, quantity: "2" }, { obligation: rows.obligations[1].id, quantity: "8" }] }] };
}

test("跨包件整体改A到B后，新确认和转入捕获共同B；旧事实不漂移", () => {
  for (const phase of ["delivery_draft", "instruction_open"]) {
    const rows = multiPackageRows(phase); rows.packages.forEach(pkg => pkg.values.project = "prj0000000002bb");
    const facts = deliveryFactsFromRows(rows), original = facts.lines[0].projectId;
    const plans = phase === "instruction_open" ? [transferInstruction(rows, facts, facts.documents[0].id, { documentNo: "TRANSFER-B", date: "2026-03-03" })] : [
      confirmDeliveryDraft(rows, facts, facts.documents[0].id, "2026-03-03"),
      confirmEditedDeliveryDraft(rows, facts, facts.documents[0].id,withDraftIds(rows, facts.documents[0].id, multiPackageInput(rows)), "2026-03-03"),
    ];
    for (const plan of plans) {
      const line = plan.operations.find(op => op.entity === "delivery_lines" && (op.kind === "create" || op.kind === "update"));
      assert.equal(line.values.project, "prj0000000002bb");
      assert.equal(plan.operations.filter(op => op.entity === "packages").length, 2);
    }
    assert.equal(facts.lines[0].projectId, original, "原facts快照不可被新动作修改");
  }
});

test("来源只部分改项目仍拒绝，已确认及其退回沿原A快照", () => {
  for (const phase of ["delivery_draft", "instruction_open"]) {
    const rows = multiPackageRows(phase); rows.packages[0].values.project = "prj0000000002bb";
    const facts = deliveryFactsFromRows(rows);
    assert.throws(() => phase === "instruction_open" ? transferInstruction(rows, facts, facts.documents[0].id, { documentNo: "MIXED", date: "2026-03-03" })
      : confirmDeliveryDraft(rows, facts, facts.documents[0].id, "2026-03-03"), /项目/);
  }
  const rows = multiPackageRows("delivery_confirmed"); rows.packages.forEach(pkg => pkg.values.project = "prj0000000002bb");
  const facts = deliveryFactsFromRows(rows);
  const back = registerDelivery(rows, facts, { ...returnInputFor(rows, facts, "1"), lines: [{ ...returnInputFor(rows, facts, "1").lines[0], packageId: null }] });
  assert.equal(back.operations.find(op => op.entity === "delivery_lines" && op.kind === "create").values.project, "prj0000000001aa");
});

test("缺原行退回草稿可冷读保存编辑，确认和下达必须补全", () => {
  const rows = withReturnDraft(confirmedRowsForReturn());
  rows.delivery_lines[1].values.original_line = null;
  const facts = deliveryFactsFromRows(rows), draft = facts.documents.find(d => d.phase === "delivery_draft");
  const input = { ...returnInputFor(rows, facts), phase: "delivery_draft", lines: [{ ...returnInputFor(rows, facts).lines[0], originalLine: null }] };
  assert.ok(saveDeliveryDraft(rows, facts, input));
  assert.ok(updateDeliveryDraft(rows, facts, draft.id,withDraftIds(rows, draft.id, input)));
  assert.throws(() => confirmDeliveryDraft(rows, facts, draft.id, "2026-03-01"), /关联原已确认/);
  assert.throws(() => registerDelivery(rows, facts, input), /关联原已确认/);
  const instruction = structuredClone(rows); instruction.delivery_documents[1].values.phase = "instruction_draft";
  const insFacts = deliveryFactsFromRows(instruction);
  assert.throws(() => issueInstruction(instruction, insFacts, draft.id, "2026-03-01"), /关联原已确认/);
  rows.delivery_documents[1].values.phase = "delivery_confirmed";
  assert.throws(() => deliveryFactsFromRows(rows), /关联原已确认/);
});

test("退回合同快照严格区分null与非null，双方null兼容", () => {
  const rows = withReturnDraft(confirmedRowsForReturn()); rows.delivery_documents[0].values.agreement = null;
  rows.delivery_documents[1].values.phase = "delivery_confirmed";
  assert.throws(() => deliveryFactsFromRows(rows), /合同快照不一致/);
  rows.delivery_documents[1].values.agreement = null;
  assert.equal(deliveryFactsFromRows(rows).lines.length, 2);
});

function unallocatedPackages(sameAgreement = false) {
  const rows = multiPackageRows("delivery_draft");
  rows.agreements = [...rows.agreements, { id: "agreementA", digest: "a", values: {} }, { id: "agreementB", digest: "b", values: {} }];
  rows.package_agreement_bindings = rows.packages.map((pkg, i) => ({ id: "binding" + i, digest: "binding-guard" + i, values: { package: pkg.id, agreement: i && !sameAgreement ? "agreementB" : "agreementA" } }));
  const line = { ...multiPackageInput(rows).lines[0], sources: [] };
  return { rows, input: { documentNo: "UNALLOCATED", date: "2026-03-02", agreement: sameAgreement ? "agreementA" : "agreementB", lines: rows.packages.map((pkg, i) => ({ ...line, packageId: pkg.id, quantity: i ? "8" : "2" })) } };
}

test("直接命令无来源不同合同包件逐行拒绝，同合同仍可登记", () => {
  for (const same of [false, true]) {
    const { rows, input } = unallocatedPackages(same), facts = deliveryFactsFromRows(rows);
    if (!same) assert.throws(() => registerDelivery(rows, facts, input), /合同/);
    else assert.equal(registerDelivery(rows, facts, input).operations.filter(op => op.entity === "delivery_lines" && op.kind === "create").length, 2);
  }
});

test("跨包无来源合行携本次scope，异合同拒绝，同合同守卫全部包件及合同绑定", () => {
  for (const same of [false, true]) {
    const { rows, input } = unallocatedPackages(same), facts = deliveryFactsFromRows(rows);
    const merged = { ...input, lines: [{ ...input.lines[0], packageId: null, quantity: "10", scopePackages: rows.packages.map(p => p.id) }] };
    if (!same) assert.throws(() => registerDelivery(rows, facts, merged), /合同/);
    else {
      const plan = registerDelivery(rows, facts, merged);
      for (const entity of ["packages", "package_agreement_bindings"]) {
        assert.equal(plan.operations.filter(op => op.entity === entity).length, 2);
        assert.ok(plan.operations.filter(op => op.entity === entity).every(op => op.expectedDigest));
      }
      rows.packages[1].values.project = "prj0000000002bb";
      assert.throws(() => registerDelivery(rows, facts, merged), /项目/);
    }
  }
});

test("退回草稿阶段：已有original未确认仍可冷读保存修订，下达确认时拒绝", () => {
  for (const phase of ["delivery_draft", "instruction_draft"]) {
    const rows = withReturnDraft(confirmedRowsForReturn());
    rows.delivery_documents[0].values.phase = "delivery_draft";
    rows.delivery_documents[1].values.phase = phase;
    const facts = deliveryFactsFromRows(rows), draft = facts.documents[1];
    const input = { ...returnInputFor(rows, facts, "2"), phase };
    assert.ok(saveDeliveryDraft(rows, facts, input));
    assert.ok(updateDeliveryDraft(rows, facts, draft.id,withDraftIds(rows, draft.id, input)));
    assert.equal(purposeProjection(facts).normalNetQuantity, "0", "未确认原单和退回草稿均不计实际");
    assert.throws(() => phase === "delivery_draft" ? confirmDeliveryDraft(rows, facts, draft.id, "2026-03-01") : issueInstruction(rows, facts, draft.id, "2026-03-01"), /只能退回已确认/);
  }
});

test("退回草稿阶段：原10退11可保存冷读，不放宽FK/物料项目/数量格式，改4可确认", () => {
  const rows = withReturnDraft(confirmedRowsForReturn()); rows.delivery_lines[1].values.quantity = "11";
  const facts = deliveryFactsFromRows(rows), draft = facts.documents[1];
  const input = { ...returnInputFor(rows, facts, "11"), phase: "delivery_draft" };
  assert.ok(saveDeliveryDraft(rows, facts, input));
  assert.ok(updateDeliveryDraft(rows, facts, draft.id,withDraftIds(rows, draft.id, input)));
  assert.equal(purposeProjection(facts).normalNetQuantity, "10");
  assert.throws(() => confirmDeliveryDraft(rows, facts, draft.id, "2026-03-01"), /退回数量超过原行数量/);
  assert.throws(() => confirmEditedDeliveryDraft(rows, facts, draft.id,withDraftIds(rows, draft.id, input), "2026-03-01"), /超过原交付行可退余量/);
  assert.equal(input.lines[0].quantity, "11", "拒绝不改输入");
  const valid = confirmEditedDeliveryDraft(rows, facts, draft.id,withDraftIds(rows, draft.id, { ...input, lines: [{ ...input.lines[0], quantity: "4" }] }), "2026-03-01");
  assert.equal(valid.operations.find(op => op.entity === "delivery_lines" && op.kind === "update").values.quantity, "4");
  for (const [field, value, problem] of [["original_line", "missing_original", /原行不存在/], ["material", rows.materials[1].id, /物料/], ["project", "prj0000000002bb", /项目/], ["quantity", "0", /大于|正/]]) {
    const bad = structuredClone(rows); bad.delivery_lines[1].values[field] = value;
    assert.throws(() => deliveryFactsFromRows(bad), problem, `${field}仍执行真实FK/sameTarget/数量结构约束`);
  }
  for (const [field, value] of [["unit", "箱"], ["currency", "USD"], ["package", null], ["agreement", null]]) {
    const pending = structuredClone(rows); pending.delivery_lines[1].values.quantity = "1";
    if (field === "agreement") pending.delivery_documents[1].values.agreement = value;
    else pending.delivery_lines[1].values[field] = value;
    const pendingFacts = deliveryFactsFromRows(pending);
    assert.throws(() => confirmDeliveryDraft(pending, pendingFacts, draft.id, "2026-03-01"), /不一致/, `${field}身份语义可留草稿，确认时仍拒绝`);
  }
});

function editableDraftInput(rows, documentId = rows.delivery_documents[0].id) {
  const facts = deliveryFactsFromRows(rows), document = facts.documents.find(d => d.id === "dld_" + documentId);
  return { phase: document.phase, documentNo: document.documentNo, date: document.date, agreement: document.agreementId,
    lines: facts.lines.filter(l => l.documentId === document.id).map(l => ({ recordId: l.id.slice(3), packageId: l.packageId, project: l.projectId,
      material: l.materialId, purpose: l.purpose, quantity: l.quantity, priceVersion: l.priceVersionId, priceNote: l.priceNote,
      unitPrice: l.unitPrice, currency: l.currency, taxBasis: l.taxBasis, taxRate: l.taxRate, originalLine: l.originalLineId,
      sources: facts.sources.filter(s => s.ownerLineId === l.id).map(s => ({ recordId: s.id.slice(4), obligation: s.obligationId,
        planItem: s.planItemId, columnBatch: s.columnBatchId, instructionSource: s.instructionSourceId, quantity: s.quantity })) })) };
}
for (const phase of ["instruction_draft", "delivery_draft"]) {
  test(`${phase} 更新与正式确认均拒绝错类输入，省略阶段仍沿用原单`, () => {
    const rows = instructionRowsFixture();
    const doc = rows.delivery_documents[0];
    doc.values.phase = phase;
    const facts = deliveryFactsFromRows(rows), id = facts.documents[0].id;
    const instruction = phase === "instruction_draft";
    const confirm = instruction ? issueEditedInstruction : confirmEditedDeliveryDraft;
    const input = editableDraftInput(rows);
    const wrong = { ...input, phase: instruction ? "delivery_draft" : "instruction_draft", date: "2026-05-01" };
    assert.throws(() => updateDeliveryDraft(rows, facts, id, wrong), /草稿类型/);
    assert.throws(() => confirm(rows, facts, id, wrong, wrong.date), /草稿类型/);
    delete input.phase;
    const head = updateDeliveryDraft(rows, facts, id, input).operations[0];
    assert.deepEqual([head.kind, head.recordId, head.expectedDigest, head.values.phase], ["update", doc.id, doc.digest, phase]);
  });
}

function coreApply(rows, plan) {
  const result = structuredClone(rows), ids = new Map(); let sequence = 0;
  for (const op of plan.operations) if (op.kind === "create") ids.set(op.entity + ":" + op.tempId, "newrecord" + (++sequence));
  for (const op of plan.operations) {
    const list = result[op.entity] ??= [], index = list.findIndex(r => r.id === op.recordId);
    if (op.kind === "delete") { assert.ok(index >= 0); list.splice(index, 1); continue; }
    const values = Object.fromEntries(Object.entries(op.values).map(([key, value]) => [key, value && typeof value === "object" ? ids.get(value.entity + ":" + value.tempId) : value]));
    if (op.kind === "create") list.push({ id: ids.get(op.entity + ":" + op.tempId), digest: "new", values });
    else { assert.ok(index >= 0); Object.assign(list[index].values, values); }
  }
  return result;
}

test("保留草稿行源canonical和不透明扩展，update与edited-confirm不重建且保留头note", () => {
  for (const confirm of [false, true]) for (const note of ["原生头备注", ""]) {
    const rows = instructionRowsFixture(); rows.delivery_documents[0].values.phase = "delivery_draft";
    rows.delivery_documents[0].values.note = note;
    rows.delivery_lines[0].values.user_extension = "原生行扩展"; rows.delivery_sources[0].values.user_extension = "原生源扩展";
    const facts = deliveryFactsFromRows(rows), input = editableDraftInput(rows);
    input.lines[0].quantity = "8"; input.lines[0].sources[0].quantity = "8";
    const plan = confirm ? confirmEditedDeliveryDraft(rows, facts, facts.documents[0].id, input, "2026-03-01") : updateDeliveryDraft(rows, facts, facts.documents[0].id, input);
    assert.ok(!plan.operations.some(op => ["delivery_lines", "delivery_sources"].includes(op.entity) && op.kind !== "update"));
    for (const entity of ["delivery_lines", "delivery_sources"]) {
      const op = plan.operations.find(op => op.entity === entity && op.recordId === rows[entity][0].id);
      assert.ok(op); assert.equal(op.expectedDigest, rows[entity][0].digest); assert.equal(op.values.quantity, "8");
      assert.ok(!Object.hasOwn(op.values, "user_extension"), "只更新已声明核心字段，不读取复制未知扩展");
      assert.equal(coreApply(rows, plan)[entity][0].values.user_extension, rows[entity][0].values.user_extension);
    }
    assert.equal(plan.operations.find(op => op.entity === "delivery_documents").values.note, note);
  }
});

test("被退回草稿引用的N可编辑保存及确认，R保留原canonical随后确认", () => {
  let rows = withReturnDraft(confirmedRowsForReturn()); rows.delivery_documents[0].values.phase = "delivery_draft";
  let facts = deliveryFactsFromRows(rows), input = editableDraftInput(rows); input.lines[0].quantity = "8"; input.lines[0].sources[0].quantity = "8";
  assert.throws(() => updateDeliveryDraft(rows, facts, facts.documents[0].id, { ...input,
    removedLineIds: [rows.delivery_lines[0].id], lines: [{ ...input.lines[0], recordId: undefined, sources: [] }] }), /原行不存在/, "不能删除被R引用的原行再自动重绑R");
  rows = coreApply(rows, updateDeliveryDraft(rows, facts, facts.documents[0].id, input));
  facts = deliveryFactsFromRows(rows); input = editableDraftInput(rows);
  rows = coreApply(rows, confirmEditedDeliveryDraft(rows, facts, facts.documents[0].id, input, "2026-03-01"));
  facts = deliveryFactsFromRows(rows);
  assert.equal(rows.delivery_lines[1].values.original_line, rows.delivery_lines[0].id);
  assert.ok(confirmEditedDeliveryDraft(rows, facts, facts.documents[1].id, editableDraftInput(rows, rows.delivery_documents[1].id), "2026-03-02"));
});

test("草稿身份拒绝跨单/跨owner及重复，遗漏不等于显式删除", () => {
  const rows = withReturnDraft(confirmedRowsForReturn()); rows.delivery_documents[0].values.phase = "delivery_draft";
  const facts = deliveryFactsFromRows(rows), input = editableDraftInput(rows), id = facts.documents[0].id;
  assert.throws(() => updateDeliveryDraft(rows, facts, id, { ...input, lines: [{ ...input.lines[0], recordId: rows.delivery_lines[1].id }] }), /身份|归属/);
  assert.throws(() => updateDeliveryDraft(rows, facts, id, { ...input, lines: [input.lines[0], input.lines[0]] }), /重复/);
  assert.throws(() => updateDeliveryDraft(rows, facts, id, { ...input, lines: [{ ...input.lines[0], sources: [input.lines[0].sources[0], input.lines[0].sources[0]] }] }), /重复/);
  assert.throws(() => updateDeliveryDraft(rows, facts, id, { ...input, lines: [{ ...input.lines[0], recordId: undefined }] }), /身份|显式/);
  assert.throws(() => updateDeliveryDraft(rows, facts, id, { ...input, lines: [{ ...input.lines[0], sources: [] }] }), /显式/);
  assert.throws(() => saveDeliveryDraft(rows, facts, input), /身份/);
  const emptyInput = editableDraftInput(rows, rows.delivery_documents[1].id);
  emptyInput.lines[0].sources = [{ ...input.lines[0].sources[0] }];
  assert.throws(() => updateDeliveryDraft(rows, facts, facts.documents[1].id, emptyInput), /身份|归属/);
  const sameDocument = structuredClone(rows);
  sameDocument.delivery_lines.push({ id: "same-document-2", digest: "g-second", values: { ...sameDocument.delivery_lines[0].values, order: 2 } });
  const sameFacts = deliveryFactsFromRows(sameDocument), moved = editableDraftInput(sameDocument);
  moved.lines[1].sources = moved.lines[0].sources; moved.lines[0].sources = [];
  assert.throws(() => updateDeliveryDraft(sameDocument, sameFacts, id, moved), /不属于当前草稿明细/, "同一document内也不能把既有source换owner行");
});

test("保留/新增/显式删除混合草稿计划引用闭合，受引用原行不能被隐式替换", () => {
  const rows = instructionRowsFixture(); rows.delivery_documents[0].values.phase = "delivery_draft";
  rows.delivery_lines.push({ id: "explicitremove1", digest: "delete-line", values: { ...rows.delivery_lines[0].values, order: 2 } });
  const facts = deliveryFactsFromRows(rows), input = editableDraftInput(rows);
  input.lines = [input.lines[0], { ...input.lines[0], recordId: undefined, quantity: "1", sources: [] }];
  input.lines[0].sources = []; input.removedSourceIds = [rows.delivery_sources[0].id]; input.removedLineIds = ["explicitremove1"];
  const plan = updateDeliveryDraft(rows, facts, facts.documents[0].id, input);
  assert.deepEqual(plan.operations.filter(op => op.kind === "delete").map(op => op.recordId), [rows.delivery_sources[0].id, "explicitremove1"]);
  assert.equal(plan.operations.find(op => op.entity === "delivery_lines" && op.kind === "update").recordId, rows.delivery_lines[0].id);
  assert.equal(plan.operations.find(op => op.entity === "delivery_lines" && op.kind === "create").values.document, rows.delivery_documents[0].id);
  assert.doesNotThrow(() => deliveryFactsFromRows(coreApply(rows, plan)));
});

function withDraftIds(rows, domainId, input) {
  const existing = editableDraftInput(rows, domainId.slice(4));
  return { ...input, lines: input.lines.map((line, i) => ({ ...line, recordId: existing.lines[i].recordId, sources: line.sources.map((source, j) => ({ ...source, recordId: existing.lines[i].sources[j]?.recordId })) })) };
}

test("新来源可加入保留行或新行，owner引用分别为canonical和闭合temp", () => {
  const rows = instructionRowsFixture(); rows.delivery_documents[0].values.phase = "delivery_draft";
  const facts = deliveryFactsFromRows(rows), input = editableDraftInput(rows);
  input.lines[0].sources[0].quantity = "8";
  input.lines[0].sources.push({ ...input.lines[0].sources[0], recordId: undefined, quantity: "2" });
  input.lines.push({ ...input.lines[0], recordId: undefined, quantity: "1", sources: [{ ...input.lines[0].sources[0], recordId: undefined, quantity: "1" }] });
  const plan = updateDeliveryDraft(rows, facts, facts.documents[0].id, input);
  const sources = plan.operations.filter(op => op.entity === "delivery_sources" && op.kind === "create");
  assert.equal(sources[0].values.owner_line, rows.delivery_lines[0].id);
  assert.deepEqual(sources[1].values.owner_line, { entity: "delivery_lines", tempId: "line_1" });
  assert.doesNotThrow(() => deliveryFactsFromRows(coreApply(rows, plan)));
});

test("正式Go桥入口执行真实TS差量命令，不接受未知动作", async () => {
  const { deliveryEditProbePlan } = await import("./delivery-edit-plan.mjs");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const rows = instructionRowsFixture(); rows.delivery_documents[0].values.phase = "delivery_draft";
  for (const action of ["update", "confirm"]) {
    const plan = deliveryEditProbePlan({ rows, documentId: rows.delivery_documents[0].id, action, quantity: "8" });
    assert.equal(plan.operations.find(op => op.entity === "delivery_lines").recordId, rows.delivery_lines[0].id);
    assert.ok(plan.operations.filter(op => ["delivery_lines", "delivery_sources"].includes(op.entity)).every(op => op.kind === "update"));
  }
  const processResult = spawnSync(process.execPath, [fileURLToPath(new URL("./delivery-edit-plan.mjs", import.meta.url))], {
    input: JSON.stringify({ rows, documentId: rows.delivery_documents[0].id, action: "update", quantity: "8" }), encoding: "utf8",
  });
  assert.equal(processResult.status, 0, processResult.stderr);
  assert.equal(JSON.parse(processResult.stdout).operations.find(op => op.entity === "delivery_lines").recordId, rows.delivery_lines[0].id);
  assert.throws(() => deliveryEditProbePlan({ rows, documentId: rows.delivery_documents[0].id, action: "delete" }), /Unknown probe command/);
});

test("保留物料的已存草稿沿原单位，update/edited-confirm/issue一致且不自动换算", () => {
  for (const action of ["update", "confirm", "issue"]) {
    const rows = instructionRowsFixture(); rows.delivery_documents[0].values.phase = action === "issue" ? "instruction_draft" : "delivery_draft";
    rows.delivery_sources = []; rows.materials[0].values.unit = "箱";
    const facts = deliveryFactsFromRows(rows), input = editableDraftInput(rows); input.lines[0].quantity = "8";
    const plan = action === "update" ? updateDeliveryDraft(rows, facts, facts.documents[0].id, input) : action === "confirm"
      ? confirmEditedDeliveryDraft(rows, facts, facts.documents[0].id, input, "2026-03-01")
      : issueEditedInstruction(rows, facts, facts.documents[0].id, input, "2026-03-01");
    const op = plan.operations.find(op => op.entity === "delivery_lines");
    assert.deepEqual([op.recordId, op.values.unit, op.values.unit_price, op.values.net_amount], [rows.delivery_lines[0].id, "件", "10.2215", "8177"]);
    const changed = { ...input, lines: [{ ...input.lines[0], material: rows.materials[1].id }] };
    assert.equal(updateDeliveryDraft(rows, facts, facts.documents[0].id, changed).operations.find(op => op.entity === "delivery_lines").values.unit, rows.materials[1].values.unit, "显式换物料捕获新物料单位");
    const fresh = { ...input, documentNo: "NEW-UNIT", lines: [{ ...input.lines[0], recordId: undefined }] };
    assert.equal(saveDeliveryDraft(rows, facts, fresh).operations.find(op => op.entity === "delivery_lines").values.unit, "箱", "新行捕获当前单位");
  }
});

test("项目正常净交付按normal减return，其他用途和草稿不混入", () => {
  const rows = withReturnDraft(confirmedRowsForReturn()); rows.delivery_documents[1].values.phase = "delivery_confirmed"; rows.delivery_lines[1].values.quantity = "2";
  const original = rows.delivery_lines[0];
  for (const [purpose, quantity] of [["gift", "7"], ["afterSales", "3"], ["repairRecycle", "4"]]) {
    rows.delivery_lines.push({ id: "special-" + purpose.toLowerCase(), digest: "g", values: { ...rows.delivery_lines[1].values, document: original.values.document, order: rows.delivery_lines.length,
      purpose, quantity, original_line: null } });
  }
  rows.delivery_documents.push({ id: "draft-only", digest: "g", values: { ...rows.delivery_documents[0].values, document_no: "DRAFT", phase: "delivery_draft" } });
  rows.delivery_lines.push({ id: "draft-line", digest: "g", values: { ...original.values, document: "draft-only", quantity: "9", unit_price: null, tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null } });
  const facts = deliveryFactsFromRows(rows);
  assert.deepEqual(confirmedProjectTotals(facts), [{ projectId: original.values.project, quantity: "8" }]);
  assert.equal(purposeProjection(facts).normalNetQuantity, "8");
  assert.deepEqual(Object.fromEntries(purposeProjection(facts).perPurpose.map(item => [item.purpose, item.quantity])), { normal: "10", gift: "7", afterSales: "3", repairRecycle: "4", salesReturn: "2" });
  const another = structuredClone(rows);
  another.delivery_lines.push({ id: "project-b-normal", digest: "g", values: { ...rows.delivery_lines[1].values,
    document: original.values.document, order: 5, purpose: "normal", quantity: "4", original_line: null, project: rows.projects[1].id } });
  assert.deepEqual(confirmedProjectTotals(deliveryFactsFromRows(another)), [{ projectId: original.values.project, quantity: "8" }, { projectId: rows.projects[1].id, quantity: "4" }]);
});

test("已存单位与承接指令不一致必须拒绝，不用指令单位悄悄替换旧口径", () => {
  const rows = instructionRowsFixture();
  rows.delivery_documents.push({ id: "retained-draft", digest: "g", values: { ...rows.delivery_documents[0].values, document_no: "RETAINED-BOX", phase: "delivery_draft" } });
  rows.delivery_lines.push({ id: "retained-box", digest: "g", values: { ...rows.delivery_lines[0].values, document: "retained-draft", unit: "箱", quantity: "2",
    unit_price: null, tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null } });
  rows.materials[0].values.unit = "箱";
  const facts = deliveryFactsFromRows(rows), input = editableDraftInput(rows, "retained-draft");
  input.lines[0].sources = [{ obligation: rows.obligations[0].id, instructionSource: facts.sources[0].id, quantity: "2" }];
  assert.throws(() => confirmEditedDeliveryDraft(rows, facts, "dld_retained-draft", input, "2026-03-01"), /单位/);
  assert.equal(rows.delivery_lines[1].values.unit, "箱");
});
