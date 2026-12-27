import test from "node:test";
import assert from "node:assert/strict";
import { redLineEffects, classifyOutstanding } from "../plugin/src/domain/invoice.ts";
import * as invoiceModule from "../plugin/src/domain/invoice.ts";
import { validateInvoiceAdjustment } from "../plugin/src/domain/invoice-model.ts";

test("价格折让：数量效果恒 0，金额取负", () => {
  const effect = redLineEffects("priceDiscount", "0", "500");
  assert.equal(effect.quantityEffect, "0");
  assert.equal(effect.amountEffect, "-500");
});

test("实物退回：数量与金额分别取负；-0 归一化；未知类型拒绝", () => {
  const effect = redLineEffects("physicalReturn", "2", "4088");
  assert.equal(effect.quantityEffect, "-2");
  assert.equal(effect.amountEffect, "-4088");
  // 数量 0 的退回不产生数量效果；金额 -0 归一为 0
  const zero = redLineEffects("physicalReturn", "0", "0");
  assert.equal(zero.quantityEffect, "0");
  assert.equal(zero.amountEffect, "0");
  // 未知红字类型拒绝
  assert.throws(() => redLineEffects("mystery", "1", "1"), { code: "red_kind" });
});

test("交付与开票两账各自独立：同一退回净交付只 -2、净开只 -2，无跨账合并指标", () => {
  // 同一实物退回：交付账登记退回 -2，开票账开对应红票（数量/金额效果各 -2/-4088）。
  const returnRegistration = { quantity: "-2", amountMinor: "-4088" }; // 交付账：退回登记事实
  const red = redLineEffects("physicalReturn", "2", "4088"); // 开票账：红票效果
  assert.equal(red.quantityEffect, "-2");
  assert.equal(red.amountEffect, "-4088");
  // 净交付变化只取交付账：退回登记 -2（红票效果不属于交付账）。
  const netDeliveredQuantityDelta = returnRegistration.quantity;
  assert.equal(netDeliveredQuantityDelta, "-2");
  // 净开数量变化只取开票账：红票数量效果 -2（退回登记不属于开票账）。
  const netInvoicedQuantityDelta = red.quantityEffect;
  assert.equal(netInvoicedQuantityDelta, "-2");
  // 跨账相加会得 -4/-8176 的双重计减指标：模块不得提供这种合并 API。
  assert.equal("combineReturnEffects" in invoiceModule, false, "跨账合并 API 已按合同删除；指标必须分账计算");
});

test("数量已完金额分差：呈现为待核对差异而非欠开", () => {
  const result = classifyOutstanding({ expectedQuantity: "10", invoicedQuantity: "10", expectedGrossMinor: "10222", invoicedGrossMinor: "10221" });
  assert.equal(result.owedQuantity, "0");
  assert.equal(result.amountDifferenceMinor, "1");
  assert.equal(result.isAmountOnlyDifference, true);
});

test("数量未完才产生欠开；金额超出不倒扣", () => {
  const owed = classifyOutstanding({ expectedQuantity: "10", invoicedQuantity: "8", expectedGrossMinor: "10222", invoicedGrossMinor: "8177" });
  assert.equal(owed.owedQuantity, "2");
  assert.equal(owed.isAmountOnlyDifference, false);
  const over = classifyOutstanding({ expectedQuantity: "10", invoicedQuantity: "10", expectedGrossMinor: "10221", invoicedGrossMinor: "10230" });
  assert.equal(over.owedQuantity, "0");
  assert.equal(over.isAmountOnlyDifference, false); // 多开是超开差异，不是 amount-only 欠差异
  assert.equal(over.amountDifferenceMinor, "-9"); // 金额差异无论方向都显式呈现且不欠开
});

// ============================== Task6 自然七实体：单元行为（结构与规范转换） ==============================

import {
  emptyInvoiceFacts,
  registerInvoiceRequest,
  confirmRequest,
  allocateRequestSources,
  registerActualInvoice,
  actualLineEffects,
  validateInvoiceFacts,
} from "../plugin/src/domain/invoice.ts";

const applicationDocuments = [{ kind: "application", documentId: "app_1", lineIds: ["ln_app1"] }];
const seedFacts = () => ({ ...emptyInvoiceFacts(), documents: applicationDocuments });

function requestQuantityLine(overrides = {}) {
  return {
    id: "ln_r1",
    order: 1,
    basis: "quantity",
    quantity: "10",
    expectedNetAmount: "10000",
    expectedTaxAmount: "0",
    expectedGrossAmount: "10000",
    currency: "CNY",
    materialId: "mat_a",
    customerMaterialCode: "C-A",
    materialName: "轴承",
    materialUnit: "件",
    priceSnapshot: { taxBasis: "exclusive", unitPrice: "10", inclusiveUnitPrice: null, taxRate: "0" },
    ...overrides,
  };
}

function actualFaceLine(overrides = {}) {
  return {
    id: "ln_i1",
    order: 1,
    faceName: "轴承 6204",
    faceSpec: "6204-2RS",
    faceUnit: "件",
    materialId: "mat_a",
    redKind: null,
    quantity: "10",
    unitPrice: "9.99",
    taxRate: "0",
    netAmount: "9990",
    taxAmount: "0",
    grossAmount: "9990",
    ...overrides,
  };
}

test("actualLineEffects：signed 原值保留；magnitude 红票取负一次；已负红额拒绝；priceDiscount qtyEffect 恒 0 且票面保留", () => {
  // signed 蓝票原样
  assert.deepEqual(
    actualLineEffects({ direction: "blue", signConvention: "signed" }, actualFaceLine()),
    { quantityEffect: "10", netEffect: "9990", taxEffect: "0", grossEffect: "9990" },
  );
  // signed 红票（已负）原样保留，不再取负
  assert.deepEqual(
    actualLineEffects({ direction: "red", signConvention: "signed" }, actualFaceLine({ redKind: "physicalReturn", quantity: "-6", netAmount: "-9000", grossAmount: "-9000" })),
    { quantityEffect: "-6", netEffect: "-9000", taxEffect: "0", grossEffect: "-9000" },
  );
  // magnitude 红票取负一次；红 0 归一为 "0"
  assert.deepEqual(
    actualLineEffects({ direction: "red", signConvention: "magnitude" }, actualFaceLine({ redKind: "physicalReturn", quantity: "6", unitPrice: null, netAmount: "9000", grossAmount: "9000" })),
    { quantityEffect: "-6", netEffect: "-9000", taxEffect: "0", grossEffect: "-9000" },
  );
  // priceDiscount：数量效果恒 0，真实票面数量保留在载体上（不被改写）
  const carrier = actualFaceLine({ redKind: "priceDiscount", quantity: "3", netAmount: "-500", grossAmount: "-500" });
  assert.deepEqual(
    actualLineEffects({ direction: "red", signConvention: "signed" }, carrier),
    { quantityEffect: "0", netEffect: "-500", taxEffect: "0", grossEffect: "-500" },
  );
  assert.equal(carrier.quantity, "3", "票面数量原样保留");
  // 已负红额不能再取负：magnitude 载体携带负数 → 明确拒绝
  assert.throws(() => actualLineEffects({ direction: "red", signConvention: "magnitude" }, actualFaceLine({ redKind: "physicalReturn", quantity: "6", netAmount: "-9000", grossAmount: "-9000" })), { code: "magnitude_negative" });
});

test("registerActualInvoice：唯一性=号码+代码组合；缺原蓝/未映射仍可登记且不造通知/项目/物料；异常 signed 红票登记待核对", () => {
  let facts = seedFacts();
  facts = registerActualInvoice(facts, {
    id: "inv_b1", direction: "blue", invoiceNo: "B-001", invoiceCode: "SYN-INV-0001", date: "2025-07-05",
    currency: "CNY", signConvention: "signed", agreementId: "agr_1", packageId: "pkg_1",
    lines: [actualFaceLine()],
  });
  assert.ok(facts.invoices.some((invoice) => invoice.id === "inv_b1"));
  // 不造通知/项目/物料：只新增票据/票面行/文档索引
  assert.equal(facts.requests.length, 0);
  assert.equal(facts.requestLines.length, 0);
  assert.equal(facts.requestSources.length, 0);
  assert.equal(facts.allocations.length, 0);
  // 同号码+代码组合重复拒绝；同号码不同代码合法；无代码与有代码互不冲突
  assert.throws(
    () => registerActualInvoice(facts, { id: "inv_b2", direction: "blue", invoiceNo: "B-001", invoiceCode: "SYN-INV-0001", date: "2025-07-06", currency: "CNY", signConvention: "signed", lines: [actualFaceLine({ id: "ln_i2" })] }),
    { code: "invoice_duplicate_identity" },
  );
  facts = registerActualInvoice(facts, { id: "inv_b2", direction: "blue", invoiceNo: "B-001", invoiceCode: "SYN-INV-0002", date: "2025-07-06", currency: "CNY", signConvention: "signed", lines: [actualFaceLine({ id: "ln_i2" })] });
  facts = registerActualInvoice(facts, { id: "inv_b3", direction: "blue", invoiceNo: "B-001", invoiceCode: null, date: "2025-07-07", currency: "CNY", signConvention: "signed", lines: [actualFaceLine({ id: "ln_i3" })] });
  assert.throws(
    () => registerActualInvoice(facts, { id: "inv_b4", direction: "blue", invoiceNo: "B-001", invoiceCode: null, date: "2025-07-08", currency: "CNY", signConvention: "signed", lines: [actualFaceLine({ id: "ln_i4" })] }),
    { code: "invoice_duplicate_identity" },
  );
  // 缺原蓝红票 + 未映射物料：仍可唯一登记（待核对），不造事实
  facts = registerActualInvoice(facts, {
    id: "inv_r1", direction: "red", invoiceNo: "R-001", invoiceCode: "SYN-INV-0001", date: "2025-07-20",
    currency: "CNY", signConvention: "signed", originalInvoiceId: null,
    lines: [actualFaceLine({ id: "ln_ir1", redKind: "physicalReturn", quantity: "-2", netAmount: "-1998", grossAmount: "-1998", materialId: null, unitPrice: null })],
  });
  assert.ok(facts.invoiceLines.some((line) => line.id === "ln_ir1" && line.materialId === null));
  // 异常 signed 红票（金额为正）：登记待核对，不拦截
  facts = registerActualInvoice(facts, {
    id: "inv_r2", direction: "red", invoiceNo: "R-002", invoiceCode: null, date: "2025-07-21",
    currency: "CNY", signConvention: "signed", originalInvoiceId: null,
    lines: [actualFaceLine({ id: "ln_ir2", redKind: "physicalReturn", quantity: "2", netAmount: "100", grossAmount: "100", unitPrice: null })],
  });
  validateInvoiceFacts(facts); // 仅异常 raw 票（未归属）不失败
  // magnitude 载体携带负数 → 声明违约拒绝（已经负的红额不能再取负）
  assert.throws(
    () => registerActualInvoice(facts, { id: "inv_r3", direction: "red", invoiceNo: "R-003", invoiceCode: null, date: "2025-07-22", currency: "CNY", signConvention: "magnitude", originalInvoiceId: null, lines: [actualFaceLine({ id: "ln_ir3", redKind: "physicalReturn", quantity: "2", netAmount: "-100", grossAmount: "-100", unitPrice: null })] }),
    { code: "magnitude_negative" },
  );
  // 红票引用不存在的原蓝 → 拒绝（broken FK 不是待核对状态）
  assert.throws(
    () => registerActualInvoice(facts, { id: "inv_r4", direction: "red", invoiceNo: "R-004", invoiceCode: null, date: "2025-07-23", currency: "CNY", signConvention: "signed", originalInvoiceId: "inv_nope", lines: [actualFaceLine({ id: "ln_ir4", redKind: "physicalReturn", quantity: "-1", netAmount: "-50", grossAmount: "-50", unitPrice: null })] }),
    { code: "invoice_original_missing" },
  );
});

test("申请 draft：数量已知三金额全 null 合法；部分缺失拒绝；确认事件补齐后可执行", () => {
  let facts = seedFacts();
  facts = registerInvoiceRequest(facts, {
    id: "req_d1", direction: "blue", requestNo: "REQ-D1", date: "2025-07-01", currency: "CNY",
    projectId: "prj_1", packageId: "pkg_1", agreementId: "agr_1", customerCode: null, status: "draft",
    lines: [requestQuantityLine({ expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null, customerMaterialCode: null, priceSnapshot: { taxBasis: "exclusive", unitPrice: null, inclusiveUnitPrice: null, taxRate: null } })],
  });
  const draftLine = facts.requestLines[0];
  assert.equal(draftLine.quantity, "10");
  assert.equal(draftLine.expectedNetAmount, null, "draft 金额未知为 null，不当 0");
  // 部分金额缺失拒绝
  assert.throws(
    () => registerInvoiceRequest(facts, { id: "req_d2", direction: "blue", requestNo: "REQ-D2", date: "2025-07-01", currency: "CNY", status: "draft", lines: [requestQuantityLine({ id: "ln_r2", expectedNetAmount: null, expectedTaxAmount: "0", expectedGrossAmount: null })] }),
    { code: "request_amount_partial" },
  );
  // 金额型（priceDiscount）：draft 未录数量（null）合法；正式（金额齐全）必须显式 quantity "0"（basis 已区分类型）
  facts = registerInvoiceRequest(facts, {
    id: "req_d3", direction: "blue", requestNo: "REQ-D3", date: "2025-07-01", currency: "CNY", status: "draft",
    lines: [requestQuantityLine({ id: "ln_r3", basis: "amount", quantity: null, expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null })],
  });
  assert.equal(facts.requestLines.find((line) => line.id === "ln_r3").quantity, null, "draft 金额型未录数量持久为 null，不当 0");
  assert.throws(
    () => registerInvoiceRequest(facts, {
      id: "req_d5", direction: "blue", requestNo: "REQ-D5", date: "2025-07-01", currency: "CNY", status: "confirmed",
      lines: [requestQuantityLine({ id: "ln_r5", basis: "amount", quantity: null, expectedNetAmount: "500", expectedTaxAmount: "0", expectedGrossAmount: "500" })],
    }),
    { code: "amount_basis_quantity" },
  );
  assert.throws(
    () => registerInvoiceRequest(facts, {
      id: "req_d6", direction: "blue", requestNo: "REQ-D6", date: "2025-07-01", currency: "CNY", status: "confirmed",
      lines: [requestQuantityLine({ id: "ln_r6", basis: "amount", quantity: "3", expectedNetAmount: "500", expectedTaxAmount: "0", expectedGrossAmount: "500" })],
    }),
    { code: "amount_basis_quantity" },
  );
  // 确认金额型 draft 行：数量按类型定式归一为显式 "0"（唯一数值字段）
  facts = confirmRequest(facts, {
    id: "evt_confirm_amount", requestId: "req_d3", evidence: "折让金额已确认", date: "2025-07-03",
    lineAmounts: [{ lineId: "ln_r3", netAmount: "500", taxAmount: "0", grossAmount: "500" }],
  });
  assert.equal(facts.requestLines.find((line) => line.id === "ln_r3").quantity, "0");
  // confirmed 登记必须金额齐全
  assert.throws(
    () => registerInvoiceRequest(facts, { id: "req_d4", direction: "blue", requestNo: "REQ-D4", date: "2025-07-01", currency: "CNY", status: "confirmed", lines: [requestQuantityLine({ id: "ln_r4", expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null })] }),
    { code: "request_status_amounts" },
  );
  // draft 期间不能来源分配
  assert.throws(
    () => allocateRequestSources(facts, { requestId: "req_d1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }),
    { code: "request_not_confirmed" },
  );
  // 确认事件逐行补齐金额（事件只存依据/目标）
  facts = confirmRequest(facts, {
    id: "evt_confirm", requestId: "req_d1", evidence: "价格已确认（补充协议 2025-07-02）", date: "2025-07-02",
    lineAmounts: [{ lineId: "ln_r1", netAmount: "10000", taxAmount: "0", grossAmount: "10000" }],
  });
  assert.equal(facts.requests[0].status, "confirmed");
  assert.equal(facts.requestLines[0].expectedNetAmount, "10000");
  assert.equal(facts.adjustments.some((adjustment) => adjustment.type === "confirmRequest" && adjustment.id === "evt_confirm"), true);
  validateInvoiceFacts(facts);
});

test("申请来源：蓝申请 typed SourceRef 全额覆盖与行归属闭合；红申请必须引用原蓝内部归属", () => {
  let facts = seedFacts();
  facts = registerInvoiceRequest(facts, {
    id: "req_b1", direction: "blue", requestNo: "REQ-B1", date: "2025-07-01", currency: "CNY",
    projectId: "prj_1", packageId: "pkg_1", agreementId: "agr_1", customerCode: "CUST-01", status: "confirmed",
    lines: [requestQuantityLine()],
  });
  // 行存在但不属于所指单据（归属闭合，不只查前缀）
  assert.throws(
    () => allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_other" }, quantity: "10" }] }),
    { code: "source_line_not_in_document" },
  );
  // 部分覆盖拒绝（必须全额覆盖）
  assert.throws(
    () => allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "6" }] }),
    { code: "request_source_coverage" },
  );
  const sourced = allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] });
  facts = sourced.facts;
  assert.equal(sourced.sources[0].netAmount, "10000");
  assert.equal(sourced.sources[0].originalBlueAllocationId, null);
  // 红申请不能用模糊 SourceRef，必须引用原蓝内部归属
  facts = registerInvoiceRequest(facts, {
    id: "req_r1", direction: "red", requestNo: "REQ-R1", date: "2025-07-10", currency: "CNY",
    projectId: "prj_1", packageId: "pkg_1", agreementId: "agr_1", customerCode: "CUST-01", status: "confirmed",
    lines: [requestQuantityLine({ id: "ln_rr1" })],
  });
  assert.throws(
    () => allocateRequestSources(facts, { requestId: "req_r1", lineId: "ln_rr1", shares: [{ id: "rs_r1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }),
    { code: "red_request_source" },
  );
  // 原蓝归属不存在 → 拒绝
  assert.throws(
    () => allocateRequestSources(facts, { requestId: "req_r1", lineId: "ln_rr1", shares: [{ id: "rs_r1", blueAllocationId: "bal_nope", quantity: "10" }] }),
    { code: "red_anchor_missing" },
  );
});

test("F5 回归：逐来源持久 DTO 边界——负数/相互抵消不因合计守恒放行；净+税≠总拒绝", () => {
  let facts = seedFacts();
  facts = registerInvoiceRequest(facts, {
    id: "req_b1", direction: "blue", requestNo: "REQ-B1", date: "2025-07-01", currency: "CNY",
    projectId: "prj_1", packageId: "pkg_1", agreementId: "agr_1", customerCode: "CUST-01", status: "confirmed",
    lines: [requestQuantityLine()],
  });
  const sourceBase = {
    id: "rs_a",
    requestLineId: "ln_r1",
    source: { kind: "application", documentId: "app_1", lineId: "ln_app1" },
    originalBlueAllocationId: null,
    quantity: "1",
    netAmount: "-1000",
    taxAmount: "0",
    grossAmount: "-1000",
    projectId: null,
    packageId: null,
    agreementId: null,
    obligationId: null,
    planVersionId: null,
    planItemId: null,
  };
  // 旧错误：Q1/N-1000 + Q9/N11000 合计恰为 10/10000 被合计守恒放行；现在逐来源 DTO 边界拒绝
  const cancelling = { ...facts, requestSources: [sourceBase, { ...sourceBase, id: "rs_b", quantity: "9", netAmount: "11000", grossAmount: "11000" }] };
  assert.throws(() => validateInvoiceFacts(cancelling), { code: "source_range" });
  const inconsistent = { ...facts, requestSources: [{ ...sourceBase, netAmount: "1000", taxAmount: "500", grossAmount: "1000" }] };
  assert.throws(() => validateInvoiceFacts(inconsistent), { code: "amount_inconsistent" });
  // 正常单来源仍通过
  validateInvoiceFacts({ ...facts, requestSources: [{ ...sourceBase, quantity: "10", netAmount: "10000", grossAmount: "10000" }] });
});

test("validateInvoiceFacts：手选重复票据身份被拒；未 sourcing 申请行是显式可解释状态", () => {
  const facts = seedFacts();
  const withInvoice = registerActualInvoice(facts, {
    id: "inv_b1", direction: "blue", invoiceNo: "B-001", invoiceCode: "044", date: "2025-07-05", currency: "CNY", signConvention: "signed",
    lines: [actualFaceLine()],
  });
  validateInvoiceFacts(withInvoice);
  const clone = { ...withInvoice, invoices: [...withInvoice.invoices, { ...withInvoice.invoices[0], id: "inv_b9" }] };
  assert.throws(() => validateInvoiceFacts(clone), { code: "invoice_duplicate_identity" });
  const requestOnly = registerInvoiceRequest(withInvoice, {
    id: "req_1", direction: "blue", requestNo: "REQ-1", date: "2025-07-01", currency: "CNY", status: "confirmed",
    lines: [requestQuantityLine()],
  });
  validateInvoiceFacts(requestOnly); // 未 sourcing 不阻断
});

test("七种处置共享拒绝纯空白依据，更正不能借空白改票号；合法原文不被 trim 改写", () => {
  const events = [
    { type: "closeQuantity", requestSourceId: "rs_1", quantity: "1" },
    { type: "closeRemaining", requestSourceId: "rs_1", quantity: "1", netAmount: "1", taxAmount: "0", grossAmount: "1" },
    { type: "fulfillAmount", requestSourceId: "rs_1", allocationId: "al_1", netAmount: "1", taxAmount: "0", grossAmount: "1" },
    { type: "confirmRequest", requestId: "req_1" },
    { type: "closeRequest", requestId: "req_1" },
    { type: "cancelRequest", requestId: "req_1" },
    { type: "correctInvoice", invoiceId: "inv_1" },
  ];
  const evidence = " \t真实依据\r\n ";
  for (const event of events) {
    assert.throws(() => validateInvoiceAdjustment({ ...event, id: "evt_1", date: null, evidence: " \t\r\n " }), { code: "evidence_required" });
    const valid = { ...event, id: "evt_1", date: null, evidence };
    validateInvoiceAdjustment(valid);
    assert.equal(valid.evidence, evidence);
  }
  const facts = registerActualInvoice(seedFacts(), { id: "inv_1", direction: "blue", invoiceNo: "B-EVIDENCE", invoiceCode: null, date: "2025-07-01", currency: "CNY", signConvention: "signed", lines: [actualFaceLine()] });
  const before = structuredClone(facts);
  assert.throws(() => invoiceModule.correctActualInvoice(facts, { id: "evt_1", invoiceId: "inv_1", invoiceNo: "B-CHANGED", evidence: " \t\r\n ", lines: [actualFaceLine()] }), { code: "evidence_required" });
  assert.deepEqual(facts, before);
  const corrected = invoiceModule.correctActualInvoice(facts, { id: "evt_1", invoiceId: "inv_1", invoiceNo: "B-CHANGED", evidence, lines: [actualFaceLine()] });
  assert.equal(corrected.adjustments[0].evidence, evidence);
  validateInvoiceFacts(corrected);
});

test("magnitude 的负零按数值变成零效果，净税总与数量 raw 原样保留，真实负数仍拒绝", () => {
  const variants = [
    { netAmount: "100", taxAmount: "-0", grossAmount: "100" },
    { netAmount: "-0", taxAmount: "100", grossAmount: "100" },
    { netAmount: "-0", taxAmount: "-0", grossAmount: "-0" },
  ];
  for (const direction of ["blue", "red"]) {
    for (const amounts of variants) {
      for (const quantity of ["1", "-0"]) {
        const line = actualFaceLine({ ...amounts, quantity, unitPrice: null, redKind: direction === "red" ? "physicalReturn" : null });
        const facts = registerActualInvoice(seedFacts(), { id: "inv_zero", direction, invoiceNo: "ZERO", invoiceCode: null, date: "2025-07-01", currency: "CNY", signConvention: "magnitude", originalInvoiceId: null, lines: [line] });
        validateInvoiceFacts(facts);
        const effect = invoiceModule.invoiceEffects(facts).lines[0];
        const normalize = (value) => (direction === "red" ? -BigInt(value) : BigInt(value)).toString();
        assert.equal(effect.quantityEffect, normalize(quantity));
        assert.equal(effect.netEffect, normalize(amounts.netAmount));
        assert.equal(effect.taxEffect, normalize(amounts.taxAmount));
        assert.equal(effect.grossEffect, normalize(amounts.grossAmount));
        for (const [field, value] of Object.entries({ quantity, ...amounts })) assert.equal(facts.invoiceLines[0][field], value);
      }
    }
    for (const field of ["quantity", "netAmount", "taxAmount", "grossAmount"]) {
      assert.throws(() => actualLineEffects({ direction, signConvention: "magnitude" }, actualFaceLine({ redKind: direction === "red" ? "physicalReturn" : null, quantity: "0", netAmount: "0", taxAmount: "0", grossAmount: "0", [field]: "-1" })), { code: "magnitude_negative" });
    }
  }
});
