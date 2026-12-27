/**
 * Task6 开票循环 AC 场景（纯领域，单线程顺序交错建模；不声称原生并发已 PASS）。
 * 开票边界回归：
 * - F1 票据行集合唯一权威：更正换行后旧快照不得遮蔽（新行可引用、已删行拒绝）；
 * - F2 关闭是不可变当时范围：closeRemaining 捕获当时四范围，关闭后同源新增消费拒绝；90+40 例走 closeQuantity 4 再归属 6；
 * - F3 红申请预留也受限：无任何实际归属时即对锚点做共桶预算（第二红申请 sourcing 拒绝；手选超额图 validate 拒）；
 * - F4 票头不聚合跨单位数量（同币金额仍合计）；
 * - F5 逐来源持久 DTO 边界（负数/相互抵消不因合计守恒放行）；
 * - A1 被引用原蓝锚点四量必须非负（不 ABS 洗掉异常符号）；A2 未分类红票（redKind null）仅登记、归属拒绝；
 * - A3 来源/归属真实关系与快照（obligation/plan_item/application_source/项目/包件/合同）；
 * - A4 fulfillAmount 必须关联真实 actual 归属并同来源/同原蓝；关闭可无 actual；
 * - A6 有依据更正票号合法（canonical id 稳定）；架构点 8：剩余 gross=剩余净+剩余税（Q3/N1/T1/G2/E1→1/1/2）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyInvoiceFacts,
  registerInvoiceRequest,
  confirmRequest,
  allocateRequestSources,
  registerActualInvoice,
  allocateInvoiceLine,
  closeRequestQuantity,
  closeRequestRemaining,
  fulfillRequestAmount,
  closeRequest,
  cancelRequest,
  correctActualInvoice,
  correctInvoiceAllocation,
  invoiceEffects,
  invoiceRequestRemainder,
  validateInvoiceFacts,
} from "../plugin/src/domain/invoice.ts";

const seedFacts = () => ({ ...emptyInvoiceFacts(), documents: [{ kind: "application", documentId: "app_1", lineIds: ["ln_app1"] }] });

function requestLine(overrides = {}) {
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

function registerRequest(facts, { id, direction, line, agreement = "agr_1", packageId = "pkg_1" }) {
  return registerInvoiceRequest(facts, {
    id,
    direction,
    requestNo: `REQ-${id}`,
    date: "2025-07-01",
    currency: "CNY",
    projectId: "prj_1",
    packageId,
    agreementId: agreement,
    customerCode: "CUST-01",
    status: "confirmed",
    lines: [line],
  });
}

function faceLine(overrides = {}) {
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

function registerInvoice(facts, { id, direction, no, original = null, sign = "signed", line = {}, agreement = "agr_1" }) {
  const lineBase = faceLine({ id: `ln_${id}`, ...line });
  return registerActualInvoice(facts, {
    id,
    direction,
    invoiceNo: no,
    invoiceCode: "SYN-INV-0001",
    date: direction === "blue" ? "2025-07-05" : "2025-07-20",
    currency: "CNY",
    signConvention: sign,
    originalInvoiceId: original,
    agreementId: agreement,
    packageId: "pkg_1",
    lines: [lineBase],
  });
}

const planOwner = { kind: "planItem", planVersionId: "plv_1", planItemId: "pli_1" };
const requestOwner = (requestId, requestSourceId) => ({ kind: "requestSource", requestId, requestSourceId });

test("AC1 数量型申请结转：部分/全额/显式关闭；10/100 按 10/99.99 全开剩余全 0、差额单列不预测", () => {
  let facts = seedFacts();
  facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine() });
  facts = allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-001" });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_1", owner: requestOwner("req_b1", "rs_1"), quantity: "6" }] }));
  let report = invoiceRequestRemainder(facts, "req_b1").lines[0];
  assert.equal(report.executedQuantity, "6");
  assert.equal(report.remainingQuantity, "4");
  assert.equal(report.remainingNetAmount, "4000"); // 10000 − round(10000×6/10)
  assert.equal(report.remainingGrossAmount, "4000"); // G = 剩余N + 剩余T
  assert.equal(report.sources[0].executedQuantity, "6");
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_2", owner: requestOwner("req_b1", "rs_1"), quantity: "4" }] }));
  report = invoiceRequestRemainder(facts, "req_b1").lines[0];
  assert.equal(report.remainingQuantity, "0");
  assert.equal(report.remainingNetAmount, "0");
  assert.equal(report.consumedNetAmount, "10000");
  assert.equal(report.executedNetAmount, "9990");
  assert.equal(report.amountDifferenceNet, "10"); // 0.01 元差额单列（无欠量/未来预测）
  validateInvoiceFacts(facts);
  // 显式关闭路径：新图执行 6 后按来源关闭 4 → C=4、剩余 0
  let f2 = seedFacts();
  f2 = registerRequest(f2, { id: "req_b1", direction: "blue", line: requestLine() });
  f2 = allocateRequestSources(f2, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  f2 = registerInvoice(f2, { id: "inv_b1", direction: "blue", no: "B-001" });
  ({ facts: f2 } = allocateInvoiceLine(f2, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_1", owner: requestOwner("req_b1", "rs_1"), quantity: "6" }] }));
  f2 = closeRequestQuantity(f2, { id: "evt_c1", requestSourceId: "rs_1", quantity: "4", evidence: "剩余 4 件不再开票（客户确认）", date: "2025-07-15" });
  report = invoiceRequestRemainder(f2, "req_b1").lines[0];
  assert.equal(report.closedQuantity, "4");
  assert.equal(report.remainingQuantity, "0");
  assert.equal(report.remainingNetAmount, "0"); // 剩余 N = N − round(N×(E+C)/Q) = 0（E+C=10=Q）
  validateInvoiceFacts(f2);
});

test("架构点8 回归：剩余 gross=剩余净+剩余税（Q3/N1/T1/G2/E1 → 1/1/2，不独立舍入 gross）", () => {
  let facts = seedFacts();
  facts = registerRequest(facts, { id: "req_q3", direction: "blue", line: requestLine({ quantity: "3", expectedNetAmount: "1", expectedTaxAmount: "1", expectedGrossAmount: "2", priceSnapshot: { taxBasis: "exclusive", unitPrice: null, inclusiveUnitPrice: null, taxRate: "0.5" } }) });
  facts = allocateRequestSources(facts, { requestId: "req_q3", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "3" }] }).facts;
  facts = registerInvoice(facts, { id: "inv_q3", direction: "blue", no: "B-Q3", line: { quantity: "3", unitPrice: null, netAmount: "1", taxAmount: "1", grossAmount: "2" } });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_q3", lineId: "ln_inv_q3", shares: [{ id: "al_1", owner: requestOwner("req_q3", "rs_1"), quantity: "1" }] }));
  const report = invoiceRequestRemainder(facts, "req_q3").lines[0];
  assert.equal(report.executedQuantity, "1");
  assert.equal(report.remainingQuantity, "2");
  assert.equal(report.remainingNetAmount, "1"); // 1 − round(1×1/3) = 1 − 0
  assert.equal(report.remainingTaxAmount, "1");
  assert.equal(report.remainingGrossAmount, "2"); // 净+税派生，而非独立舍入成 1
  validateInvoiceFacts(facts);
});

test("AC1 实际金额不受申请预期硬上界：10/150 全开剩余 0、差额单列为负；来源级 E+C≤份额先拒超执行", () => {
  let facts = seedFacts();
  facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine() });
  facts = allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-002", line: { quantity: "12", netAmount: "15000", grossAmount: "15000" } });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_1", owner: requestOwner("req_b1", "rs_1"), quantity: "6" }] }));
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_2", owner: requestOwner("req_b1", "rs_1"), quantity: "5" }] }),
    { code: "allocation_exceeds_source" },
  );
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_3", owner: requestOwner("req_b1", "rs_1"), quantity: "4" }] }));
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_4", owner: planOwner, quantity: "2" }] }));
  const report = invoiceRequestRemainder(facts, "req_b1").lines[0];
  assert.equal(report.remainingQuantity, "0");
  assert.equal(report.executedNetAmount, "12500"); // 按归属份额折算（6+4 份额对应 7500+5000）
  assert.equal(report.amountDifferenceNet, "-2500");
  validateInvoiceFacts(facts);
});

function redBudgetGraph(redNet = "9000", scope = {}) {
  // 原蓝及红申请均为 10/100.00；红实际 6 件按 magnitude 记录票面。
  let facts = seedFacts();
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-100", line: { quantity: "10", netAmount: "10000", grossAmount: "10000" } });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "bal_1", owner: planOwner, quantity: "10", ...scope }] }));
  facts = registerRequest(facts, { id: "req_r1", direction: "red", line: requestLine({ id: "ln_rr1" }) });
  facts = allocateRequestSources(facts, { requestId: "req_r1", lineId: "ln_rr1", shares: [{ id: "rs_r1", blueAllocationId: "bal_1", quantity: "10" }] }).facts;
  assert.equal(facts.requestSources[0].netAmount, "10000", "红申请来源按非负幅值记录（不存负数再翻号）");
  facts = registerInvoice(facts, {
    id: "inv_r1",
    direction: "red",
    no: "R-100",
    original: "inv_b1",
    sign: "magnitude",
    line: { id: "ln_ir1", redKind: "physicalReturn", quantity: "6", unitPrice: null, netAmount: redNet, grossAmount: redNet },
  });
  assert.equal(facts.invoiceLines.find((line) => line.id === "ln_ir1").netAmount, redNet, "magnitude raw carrier 原样保留");
  return facts;
}

test("AC2 原蓝红冲共桶：90+40=130 超限拒归属、真实票仍登记、原票保全；closeQuantity 4 后可归属（E6+C4=10）", () => {
  let facts = redBudgetGraph();
  const blueInvoiceBefore = JSON.stringify(facts.invoices.find((invoice) => invoice.id === "inv_b1"));
  const blueLineBefore = JSON.stringify(facts.invoiceLines.find((line) => line.id === "ln_inv_b1"));
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_r1", owner: requestOwner("req_r1", "rs_r1"), quantity: "-6", originalBlueAllocationId: "bal_1" }] }),
    { code: "red_budget_exceeded" },
  );
  assert.ok(facts.invoices.some((invoice) => invoice.id === "inv_r1"), "真实票仍登记");
  assert.equal(facts.allocations.length, 1, "红归属被拒后未落任何新事实");
  assert.equal(JSON.stringify(facts.invoices.find((invoice) => invoice.id === "inv_b1")), blueInvoiceBefore, "原票保全");
  assert.equal(JSON.stringify(facts.invoiceLines.find((line) => line.id === "ln_inv_b1")), blueLineBefore);
  // root 裁决路径：有依据按来源关闭 4（不可变 C=4），再归属 6/9000 → E6+C4=10、预留归零、桶 9000≤10000
  facts = closeRequestQuantity(facts, { id: "evt_cq", requestSourceId: "rs_r1", quantity: "4", evidence: "客户确认放弃剩余 4 件红冲", date: "2025-07-21" });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_r1", owner: requestOwner("req_r1", "rs_r1"), quantity: "-6", originalBlueAllocationId: "bal_1" }] }));
  const redLine = facts.allocations.find((allocation) => allocation.invoiceId === "inv_r1");
  assert.equal(redLine.quantityEffect, "-6", "归属保存规范后的 signed 效果（红数量负）");
  assert.equal(redLine.netAmount, "-9000", "归属净额红负（幅值口径只用于 E/占用计算）");
  const report = invoiceRequestRemainder(facts, "req_r1").lines[0];
  assert.equal(report.executedQuantity, "6", "E 取效果幅值");
  assert.equal(report.closedQuantity, "4");
  assert.equal(report.remainingQuantity, "0");
  validateInvoiceFacts(facts);
});

test("F2 回归：closeRemaining 捕获当时四范围（不可变）；关闭后同源新增消费拒绝；未绑申请的原蓝归属仍可消耗", () => {
  let facts = redBudgetGraph();
  facts = closeRequestRemaining(facts, { id: "evt_cr", requestSourceId: "rs_r1", evidence: "整源关闭剩余（E=0 时）", date: "2025-07-21" });
  const event = facts.adjustments.find((adjustment) => adjustment.id === "evt_cr");
  assert.equal(event.quantity, "10", "捕获关闭当时数量范围");
  assert.equal(event.netAmount, "10000", "捕获关闭当时金额范围（不用浮动派生）");
  assert.equal(event.grossAmount, "10000");
  // 关闭后同源新增消费必须拒（E 6 + C 10 > 份额 10）
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_r1", owner: requestOwner("req_r1", "rs_r1"), quantity: "-6", originalBlueAllocationId: "bal_1" }] }),
    { code: "allocation_exceeds_source" },
  );
  // root 裁决备选：整源关闭后实际归属原蓝但不再关联该申请（未绑来源、共桶仍断言：9000+0≤10000）
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_free", owner: planOwner, quantity: "-6", originalBlueAllocationId: "bal_1" }] }));
  const report = invoiceRequestRemainder(facts, "req_r1").lines[0];
  assert.equal(report.closedQuantity, "10", "C 为捕获的不可变范围，不随 E 浮动归零");
  assert.equal(report.remainingQuantity, "0");
  assert.equal(report.executedQuantity, "0", "未绑来源的归属不计入该申请 E");
  validateInvoiceFacts(facts);
});

test("AC5+F3 关键并发前后图（顺序交错建模，不声称原生并发 PASS）：红申请预留也受限，第二申请 sourcing 被拒；部分预留 6+4 可共存", () => {
  const build = () => {
    let facts = seedFacts();
    facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-300", line: { quantity: "10", netAmount: "10000", grossAmount: "10000" } });
    ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "bal_1", owner: planOwner, quantity: "10" }] }));
    return facts;
  };
  const sourceRed = (facts, requestId, quantity) =>
    registerRequest(facts, { id: requestId, direction: "red", line: requestLine({ id: `ln_${requestId}`, quantity, expectedNetAmount: `${Number(quantity) * 1000}`, expectedGrossAmount: `${Number(quantity) * 1000}` }) });
  // 交错一：req_r1 先占满预留 → req_r2 sourcing 被拒（旧错误：两申请各 10/10000 均成功）
  let first = build();
  first = sourceRed(first, "req_r1", "10");
  first = allocateRequestSources(first, { requestId: "req_r1", lineId: "ln_req_r1", shares: [{ id: "rs_r1", blueAllocationId: "bal_1", quantity: "10" }] }).facts;
  first = sourceRed(first, "req_r2", "10");
  assert.throws(
    () => allocateRequestSources(first, { requestId: "req_r2", lineId: "ln_req_r2", shares: [{ id: "rs_r2", blueAllocationId: "bal_1", quantity: "10" }] }),
    { code: "red_budget_exceeded" },
  );
  // 交错二：req_r2 先 → req_r1 被拒（对称同一不变量：胜者可全额执行）
  let second = build();
  second = sourceRed(second, "req_r2", "10");
  second = allocateRequestSources(second, { requestId: "req_r2", lineId: "ln_req_r2", shares: [{ id: "rs_r2", blueAllocationId: "bal_1", quantity: "10" }] }).facts;
  second = sourceRed(second, "req_r1", "10");
  assert.throws(
    () => allocateRequestSources(second, { requestId: "req_r1", lineId: "ln_req_r1", shares: [{ id: "rs_r1", blueAllocationId: "bal_1", quantity: "10" }] }),
    { code: "red_budget_exceeded" },
  );
  for (const [facts, winnerId, winnerLineId, winnerSourceId] of [[first, "req_r1", "ln_req_r1", "rs_r1"], [second, "req_r2", "ln_req_r2", "rs_r2"]]) {
    let current = registerInvoice(facts, {
      id: "inv_r1", direction: "red", no: "R-301", original: "inv_b1", sign: "magnitude",
      line: { id: "ln_ir1", redKind: "physicalReturn", quantity: "10", unitPrice: null, netAmount: "10000", grossAmount: "10000" },
    });
    ({ facts: current } = allocateInvoiceLine(current, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_1", owner: requestOwner(winnerId, winnerSourceId), quantity: "-10", originalBlueAllocationId: "bal_1" }] }));
    validateInvoiceFacts(current);
    const report = invoiceEffects(current);
    const red = report.invoices.find((entry) => entry.invoiceId === "inv_r1");
    assert.equal(red.attributedNetAmount, "-10000");
    const lineEntry = report.lines.find((entry) => entry.invoiceId === "inv_r1");
    assert.equal(lineEntry.remainingNetAmount, "0");
    assert.equal(lineEntry.remainingQuantityEffect, "0");
  }
  // 部分预留可共存：6+4=10 合法，第三个 1 被拒
  let shared = build();
  shared = sourceRed(shared, "req_a", "6");
  shared = allocateRequestSources(shared, { requestId: "req_a", lineId: "ln_req_a", shares: [{ id: "rs_a", blueAllocationId: "bal_1", quantity: "6" }] }).facts;
  shared = sourceRed(shared, "req_b", "4");
  shared = allocateRequestSources(shared, { requestId: "req_b", lineId: "ln_req_b", shares: [{ id: "rs_b", blueAllocationId: "bal_1", quantity: "4" }] }).facts;
  shared = sourceRed(shared, "req_c", "1");
  assert.throws(
    () => allocateRequestSources(shared, { requestId: "req_c", lineId: "ln_req_c", shares: [{ id: "rs_c", blueAllocationId: "bal_1", quantity: "1" }] }),
    { code: "red_budget_exceeded" },
  );
  validateInvoiceFacts(shared);
});

test("F3 回归：手选超额预留图 validate 拒绝（不是仅命令层修饰）", () => {
  let facts = seedFacts();
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-310", line: { quantity: "10", netAmount: "10000", grossAmount: "10000" } });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "bal_1", owner: planOwner, quantity: "10" }] }));
  facts = registerRequest(facts, { id: "req_r1", direction: "red", line: requestLine({ id: "ln_rr1" }) });
  facts = allocateRequestSources(facts, { requestId: "req_r1", lineId: "ln_rr1", shares: [{ id: "rs_r1", blueAllocationId: "bal_1", quantity: "10" }] }).facts;
  validateInvoiceFacts(facts); // 单一预留恰满：合法
  // 手选构造第二个同锚点预留（绕过命令层）→ validate 必须拒绝
  const cloned = {
    ...facts,
    requests: [...facts.requests, { ...facts.requests[0], id: "req_r2", requestNo: "REQ-req_r2" }],
    requestLines: [...facts.requestLines, { ...facts.requestLines[0], id: "ln_rr2", requestId: "req_r2" }],
    requestSources: [...facts.requestSources, { ...facts.requestSources[0], id: "rs_r2", requestLineId: "ln_rr2" }],
  };
  cloned.requests[1] = { ...cloned.requests[1], lineIds: ["ln_rr2"] };
  assert.throws(() => validateInvoiceFacts(cloned), { code: "red_budget_exceeded" });
});

test("AC3+A4 零数量 priceDiscount：明确部分 covered 金额与剩余；金额兑现必须关联真实归属并同来源/同原蓝；关闭可无 actual", () => {
  let facts = seedFacts();
  facts = registerInvoice(facts, { id: "inv_f1", direction: "blue", no: "B-400", line: { quantity: "0", unitPrice: null, netAmount: "50000", grossAmount: "50000" } });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_f1", lineId: "ln_inv_f1", shares: [{ id: "bal_f1", owner: planOwner, netAmount: "50000", taxAmount: "0", grossAmount: "50000" }] }));
  // 金额型红申请（正式行 quantity 显式 "0"，金额非负幅值；预留 30000 ≤ 原蓝 50000）
  facts = registerRequest(facts, {
    id: "req_pd",
    direction: "red",
    line: requestLine({ id: "ln_pd", basis: "amount", quantity: "0", expectedNetAmount: "30000", expectedGrossAmount: "30000" }),
  });
  assert.equal(facts.requestLines.find((line) => line.id === "ln_pd").quantity, "0");
  facts = allocateRequestSources(facts, { requestId: "req_pd", lineId: "ln_pd", shares: [{ id: "rs_pd", blueAllocationId: "bal_f1", weight: 1 }] }).facts;
  assert.equal(facts.requestSources.find((source) => source.id === "rs_pd").quantity, "0", "金额型来源 quantity 同样显式 0");
  facts = registerInvoice(facts, {
    id: "inv_pd", direction: "red", no: "R-401", original: "inv_f1", sign: "magnitude",
    line: { id: "ln_ipd", redKind: "priceDiscount", quantity: "0", unitPrice: null, netAmount: "50000", grossAmount: "50000" },
  });
  // 兑现事件必须关联真实归属：未归属先兑现 → 拒
  assert.throws(
    () => fulfillRequestAmount(facts, { id: "evt_x", requestSourceId: "rs_pd", allocationId: "al_none", netAmount: "1000", taxAmount: "0", grossAmount: "1000", evidence: "无归属兑现", date: "2025-08-01" }),
    { code: "fulfill_allocation_missing" },
  );
  // 部分归属 −20000（不强制分完，剩余 −30000）；桶 20000+30000=50000 恰满
  let attributed = allocateInvoiceLine(facts, { invoiceId: "inv_pd", lineId: "ln_ipd", shares: [{ id: "al_pd1", owner: requestOwner("req_pd", "rs_pd"), originalBlueAllocationId: "bal_f1", netAmount: "-20000", taxAmount: "0", grossAmount: "-20000" }] });
  facts = attributed.facts;
  assert.equal(attributed.remaining.netAmount, "-30000", "明确剩余，不强制把整行分完");
  assert.equal(attributed.allocations[0].quantityEffect, "0");
  // 兑现 20000 关联真实归属 al_pd1（同来源/同原蓝）
  facts = fulfillRequestAmount(facts, { id: "evt_f1", requestSourceId: "rs_pd", allocationId: "al_pd1", netAmount: "20000", taxAmount: "0", grossAmount: "20000", evidence: "第一期折让兑付", date: "2025-08-01" });
  // 关联错误归属（planOwner 绑定、非本来源）→ 拒
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_pd", lineId: "ln_ipd", shares: [{ id: "al_pd2", owner: planOwner, originalBlueAllocationId: "bal_f1", netAmount: "-10000", taxAmount: "0", grossAmount: "-10000" }] }));
  assert.throws(
    () => fulfillRequestAmount(facts, { id: "evt_f2", requestSourceId: "rs_pd", allocationId: "al_pd2", netAmount: "1000", taxAmount: "0", grossAmount: "1000", evidence: "错关联", date: "2025-08-02" }),
    { code: "fulfill_allocation_mismatch" },
  );
  // 同一归属累计兑现不得超过其归属金额（al_pd1 仅 −20000）
  assert.throws(
    () => fulfillRequestAmount(facts, { id: "evt_f3", requestSourceId: "rs_pd", allocationId: "al_pd1", netAmount: "1", taxAmount: "0", grossAmount: "1", evidence: "超归属兑现", date: "2025-08-02" }),
    { code: "fulfill_exceeds_expected" },
  );
  // 预留 10000：再冲 −15000 → 30000+10000+15000=55000 > 50000 拒
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_pd", lineId: "ln_ipd", shares: [{ id: "al_pd3", owner: planOwner, originalBlueAllocationId: "bal_f1", netAmount: "-15000", taxAmount: "0", grossAmount: "-15000" }] }),
    { code: "red_budget_exceeded" },
  );
  // 关闭剩余（无 actual 关联也可关闭）→ 预留归零 → 归属 −10000/−10000 恰满
  facts = closeRequestRemaining(facts, { id: "evt_close", requestSourceId: "rs_pd", evidence: "折让剩余关闭", date: "2025-08-05" });
  const closeEvent = facts.adjustments.find((adjustment) => adjustment.id === "evt_close");
  assert.equal(closeEvent.netAmount, "10000", "捕获金额型剩余四范围");
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_pd", lineId: "ln_ipd", shares: [{ id: "al_pd3", owner: planOwner, originalBlueAllocationId: "bal_f1", netAmount: "-10000", taxAmount: "0", grossAmount: "-10000" }] }));
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_pd", lineId: "ln_ipd", shares: [{ id: "al_pd5", owner: planOwner, originalBlueAllocationId: "bal_f1", netAmount: "-20000", taxAmount: "0", grossAmount: "-20000" }] }),
    { code: "allocation_exceeds_line" },
  );
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_pd", lineId: "ln_ipd", shares: [{ id: "al_pd4", owner: planOwner, originalBlueAllocationId: "bal_f1", netAmount: "-10000", taxAmount: "0", grossAmount: "-10000" }] }));
  const report = invoiceRequestRemainder(facts, "req_pd").lines[0];
  assert.equal(report.executedQuantity, "0");
  assert.equal(report.remainingNetAmount, "0");
  assert.equal(report.consumedNetAmount, "30000"); // 20000 归属兑现 + 10000 捕获关闭
  assert.equal(report.executedNetAmount, "20000", "仅绑定申请来源的归属计入 executed");
  assert.equal(report.amountDifferenceNet, "10000", "差额单列不回写余额");
  const effects = invoiceEffects(facts);
  const line = effects.lines.find((entry) => entry.invoiceId === "inv_pd");
  assert.equal(line.quantityEffect, "0");
  assert.equal(line.attributedGrossAmount, "-50000");
  assert.equal(line.remainingGrossAmount, "0");
  validateInvoiceFacts(facts);
});

test("F4 回归：票头不聚合跨单位数量（同币金额仍合计）", () => {
  let facts = seedFacts();
  // 同一蓝票两行：2 件 + 3 千克（不同单位）——数量不可在票头相加成 5
  facts = registerActualInvoice(facts, {
    id: "inv_mix", direction: "blue", invoiceNo: "B-500", invoiceCode: null, date: "2025-07-05", currency: "CNY", signConvention: "signed",
    lines: [
      faceLine({ id: "ln_m1", order: 1, quantity: "2", faceUnit: "件", netAmount: "2000", grossAmount: "2000" }),
      faceLine({ id: "ln_m2", order: 2, quantity: "3", faceUnit: "千克", netAmount: "3000", grossAmount: "3000" }),
    ],
  });
  const report = invoiceEffects(facts);
  const entry = report.invoices.find((candidate) => candidate.invoiceId === "inv_mix");
  assert.equal(entry.netEffect, "5000", "同币金额票头合计");
  assert.equal("quantityEffect" in entry, false, "票头不再聚合跨单位数量");
  assert.equal("attributedQuantityEffect" in entry, false);
  assert.deepEqual(report.lines.filter((candidate) => candidate.invoiceId === "inv_mix").map((candidate) => candidate.quantityEffect), ["2", "3"], "数量维度保留在行级");
  validateInvoiceFacts(facts);
});

test("AC4+A6 更正：canonical id 稳定、有依据可更正票号；缩小原蓝到既有归属之下拒绝且全图不变；删除被归属行拒绝；重复事件拒绝", () => {
  let facts = redBudgetGraph();
  facts = closeRequestQuantity(facts, { id: "evt_cq", requestSourceId: "rs_r1", quantity: "4", evidence: "先关闭 4 件余量", date: "2025-07-21" });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_r1", owner: requestOwner("req_r1", "rs_r1"), quantity: "-6", originalBlueAllocationId: "bal_1" }] }));
  const before = JSON.stringify(facts);
  assert.throws(
    () => correctActualInvoice(facts, { id: "evt_fix1", invoiceId: "inv_b1", evidence: "错改：缩小原蓝", lines: [faceLine({ id: "ln_inv_b1", quantity: "10", netAmount: "3000", grossAmount: "3000" })] }),
    { code: "correction_breaks_allocations" },
  );
  assert.equal(JSON.stringify(facts), before, "拒绝后全图不变");
  assert.throws(
    () => correctActualInvoice(facts, { id: "evt_fix2", invoiceId: "inv_b1", evidence: "错改：删行", lines: [faceLine({ id: "ln_new" })] }),
    { code: "correction_line_in_use" },
  );
  facts = correctActualInvoice(facts, {
    id: "evt_fix3",
    invoiceId: "inv_b1",
    evidence: "抄录更正：票面净额笔误 10000→10500（税务局回函）",
    date: "2025-07-25",
    lines: [faceLine({ id: "ln_inv_b1", quantity: "10", netAmount: "10500", grossAmount: "10500" })],
  });
  assert.equal(facts.invoices.find((invoice) => invoice.id === "inv_b1").id, "inv_b1", "canonical id 稳定");
  assert.equal(facts.invoiceLines.find((line) => line.invoiceId === "inv_b1").netAmount, "10500");
  assert.ok(!facts.invoiceLines.some((line) => line.invoiceId === "inv_b1" && line.netAmount === "10000"), "旧票面值不另存副本");
  // A6：有依据更正录错票号合法（重查唯一性）
  facts = correctActualInvoice(facts, {
    id: "evt_fix4",
    invoiceId: "inv_b1",
    evidence: "抄录更正：票号录入错误 B-100→B-100X（发票原件复核）",
    date: "2025-07-26",
    invoiceNo: "B-100X",
    lines: [faceLine({ id: "ln_inv_b1", quantity: "10", netAmount: "10500", grossAmount: "10500" })],
  });
  assert.equal(facts.invoices.find((invoice) => invoice.id === "inv_b1").invoiceNo, "B-100X");
  validateInvoiceFacts(facts);
  assert.throws(
    () => correctActualInvoice(facts, { id: "evt_fix4", invoiceId: "inv_b1", evidence: "重复事件", lines: [faceLine({ id: "ln_inv_b1", quantity: "10", netAmount: "10500", grossAmount: "10500" })] }),
    { code: "adjustment_id_duplicate" },
  );
});

test("AC4 关闭/重开/取消：重复关闭与超范围关闭拒绝；关闭后归属拒绝；重开只能用新申请；取消保留范围不伪造红票且释放预留", () => {
  let facts = seedFacts();
  facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine() });
  facts = allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-501" });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_1", owner: requestOwner("req_b1", "rs_1"), quantity: "6" }] }));
  assert.throws(() => closeRequestQuantity(facts, { id: "evt_c1", requestSourceId: "rs_1", quantity: "5", evidence: "超范围", date: "2025-07-15" }), { code: "closure_exceeds_remaining" });
  // closeRemaining 在 E=6 时捕获剩余 4（不可变）；重复关闭拒绝；再按数量关闭被捕获范围挡下
  facts = closeRequestRemaining(facts, { id: "evt_c3", requestSourceId: "rs_1", evidence: "来源剩余整体关闭", date: "2025-07-16" });
  const captured = facts.adjustments.find((adjustment) => adjustment.id === "evt_c3");
  assert.equal(captured.quantity, "4");
  assert.throws(() => closeRequestRemaining(facts, { id: "evt_c4", requestSourceId: "rs_1", evidence: "重复关闭", date: "2025-07-17" }), { code: "closure_duplicate" });
  assert.throws(() => closeRequestQuantity(facts, { id: "evt_c5", requestSourceId: "rs_1", quantity: "1", evidence: "超捕获范围", date: "2025-07-17" }), { code: "closure_exceeds_remaining" });
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_2", owner: requestOwner("req_b1", "rs_1"), quantity: "0.001" }] }),
    { code: "allocation_exceeds_source" },
  );
  facts = closeRequest(facts, { id: "evt_c6", requestId: "req_b1", evidence: "本申请处理完毕", date: "2025-07-18" });
  assert.equal(facts.requests[0].status, "closed");
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_x", owner: requestOwner("req_b1", "rs_1"), quantity: "0" }] }),
    { code: "request_not_confirmed" },
  );
  facts = registerRequest(facts, { id: "req_b2", direction: "blue", line: requestLine({ id: "ln_r2", quantity: "4", expectedNetAmount: "4000", expectedGrossAmount: "4000" }) });
  facts = allocateRequestSources(facts, { requestId: "req_b2", lineId: "ln_r2", shares: [{ id: "rs_2", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "4" }] }).facts;
  assert.equal(facts.requests.find((request) => request.id === "req_b1").status, "closed", "原申请不自动打开");
  validateInvoiceFacts(facts);
  // 永久取消：保留范围/依据（实体不删），不伪造实际红票；取消后预留释放（未绑申请的原蓝归属可消耗）
  let redFacts = redBudgetGraph();
  redFacts = cancelRequest(redFacts, { id: "evt_cancel", requestId: "req_r1", evidence: "红冲申请整体作废（合同终止）", date: "2025-07-22" });
  assert.equal(redFacts.requests.find((request) => request.id === "req_r1").status, "cancelled");
  assert.equal(redFacts.requestSources.length, 1, "取消保留来源范围/依据");
  ({ facts: redFacts } = allocateInvoiceLine(redFacts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_free", owner: planOwner, quantity: "-6", originalBlueAllocationId: "bal_1" }] }));
  validateInvoiceFacts(redFacts);
});

test("蓝不被后续红票倒扣：同源蓝执行完成后红退回不减少蓝申请 E；交付退回绝不自动影响开票账", () => {
  let facts = seedFacts();
  facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine() });
  facts = allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-600", line: { quantity: "10", netAmount: "10000", grossAmount: "10000" } });
  // 同一笔归属既是蓝申请执行，也是后续红冲的原蓝锚点（blue allocation 实体）
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "bal_1", owner: requestOwner("req_b1", "rs_1"), quantity: "10" }] }));
  facts = registerRequest(facts, { id: "req_r1", direction: "red", line: requestLine({ id: "ln_rr1", quantity: "2", expectedNetAmount: "1998", expectedGrossAmount: "1998" }) });
  facts = allocateRequestSources(facts, { requestId: "req_r1", lineId: "ln_rr1", shares: [{ id: "rs_r1", blueAllocationId: "bal_1", quantity: "2" }] }).facts;
  facts = registerInvoice(facts, {
    id: "inv_r1", direction: "red", no: "R-601", original: "inv_b1", sign: "magnitude",
    line: { id: "ln_ir1", redKind: "physicalReturn", quantity: "2", unitPrice: null, netAmount: "1998", grossAmount: "1998" },
  });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_r1", owner: requestOwner("req_r1", "rs_r1"), quantity: "-2", originalBlueAllocationId: "bal_1" }] }));
  const blueReport = invoiceRequestRemainder(facts, "req_b1").lines[0];
  assert.equal(blueReport.executedQuantity, "10", "蓝票执行不被后续红票倒扣");
  assert.equal(blueReport.remainingQuantity, "0");
  const redReport = invoiceRequestRemainder(facts, "req_r1").lines[0];
  assert.equal(redReport.executedQuantity, "2", "红取效果幅值");
  assert.equal(redReport.remainingQuantity, "0");
  const effects = invoiceEffects(facts);
  const blueLineEntry = effects.lines.find((entry) => entry.invoiceId === "inv_b1");
  assert.equal(blueLineEntry.remainingQuantityEffect, "0");
  assert.equal(blueLineEntry.remainingNetAmount, "0");
  validateInvoiceFacts(facts);
});

test("A1 回归：被引用原蓝锚点四量必须非负（异常符号不得 ABS 洗掉后充当容量）", () => {
  let facts = seedFacts();
  // 蓝票混合符号票面（净 5 / 税 -4 / 总 1）：可登记、可按方向归属（税额份额为负是票面事实）
  facts = registerInvoice(facts, {
    id: "inv_mix", direction: "blue", no: "B-700",
    line: { quantity: "9", unitPrice: null, netAmount: "5", taxAmount: "-4", grossAmount: "1" },
  });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_mix", lineId: "ln_inv_mix", shares: [{ id: "bal_mix", owner: planOwner, quantity: "9" }] }));
  assert.equal(facts.allocations.find((allocation) => allocation.id === "bal_mix").taxAmount, "-4");
  // 作为红冲锚点引用：锚点四量非负校验拒绝（不能 ABS 成 4 后充当容量）
  facts = registerRequest(facts, { id: "req_r1", direction: "red", line: requestLine({ id: "ln_rr1", quantity: "1", expectedNetAmount: "1", expectedGrossAmount: "1" }) });
  assert.throws(
    () => allocateRequestSources(facts, { requestId: "req_r1", lineId: "ln_rr1", shares: [{ id: "rs_r1", blueAllocationId: "bal_mix", quantity: "1" }] }),
    { code: "red_anchor_invalid" },
  );
  validateInvoiceFacts(facts); // 仅登记/无锚点引用不受影响
});

test("A2 回归：未分类红票（redKind null）仅登记待核对；settlement 选中必须拒绝（不能当 skip）", () => {
  let facts = redBudgetGraph();
  facts = registerInvoice(facts, {
    id: "inv_u", direction: "red", no: "R-701", original: "inv_b1", sign: "magnitude",
    line: { id: "ln_iu", redKind: null, quantity: "1", unitPrice: null, netAmount: "1000", grossAmount: "1000" },
  });
  validateInvoiceFacts(facts); // 未归属的未分类红票不阻断
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_u", lineId: "ln_iu", shares: [{ id: "al_u", owner: planOwner, quantity: "-1", originalBlueAllocationId: "bal_1" }] }),
    { code: "red_kind_required" },
  );
});

test("唯一口径交互用例：红申请非负幅值 × 实际 signed/magnitude 载体 × 归属 signed 效果 × E 取幅值；异常 signed 红票仅登记", () => {
  let facts = seedFacts();
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-800", line: { quantity: "10", netAmount: "10000", grossAmount: "10000" } });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "bal_1", owner: planOwner, quantity: "10" }] }));
  facts = registerRequest(facts, { id: "req_r1", direction: "red", line: requestLine({ id: "ln_rr1" }) });
  facts = allocateRequestSources(facts, { requestId: "req_r1", lineId: "ln_rr1", shares: [{ id: "rs_r1", blueAllocationId: "bal_1", quantity: "10" }] }).facts;
  facts = registerInvoice(facts, {
    id: "inv_r1", direction: "red", no: "R-801", original: "inv_b1", sign: "signed",
    line: { id: "ln_ir1", redKind: "physicalReturn", quantity: "-6", unitPrice: null, netAmount: "-9000", grossAmount: "-9000" },
  });
  assert.equal(facts.invoiceLines.find((line) => line.id === "ln_ir1").netAmount, "-9000", "signed raw carrier 原样保留");
  facts = closeRequestQuantity(facts, { id: "evt_cq", requestSourceId: "rs_r1", quantity: "4", evidence: "剩余红冲不再执行", date: "2025-07-21" });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_r1", owner: requestOwner("req_r1", "rs_r1"), quantity: "-6", originalBlueAllocationId: "bal_1" }] }));
  const allocation = facts.allocations.find((entry) => entry.invoiceId === "inv_r1");
  assert.equal(allocation.quantityEffect, "-6");
  assert.equal(allocation.netAmount, "-9000", "内部归属四字段=一次规范后的 signed 效果（红负），无第二套幅值副本");
  const report = invoiceRequestRemainder(facts, "req_r1").lines[0];
  assert.equal(report.executedQuantity, "6", "E 对合法 internal effects 取幅值");
  // 异常 signed 红票（金额为正）：登记待核对，内部归属拒绝不一致效果
  facts = registerInvoice(facts, {
    id: "inv_r2", direction: "red", no: "R-802", original: "inv_b1", sign: "signed",
    line: { id: "ln_ir2", redKind: "physicalReturn", quantity: "-1", unitPrice: null, netAmount: "500", grossAmount: "500" },
  });
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_r2", lineId: "ln_ir2", shares: [{ id: "al_r2", owner: planOwner, quantity: "-1", originalBlueAllocationId: "bal_1" }] }),
    { code: "red_effect_inconsistent" },
  );
  validateInvoiceFacts(facts);
});

test("A3 回归：来源/归属真实关系与快照持久化（obligation/plan_item/application_source），关系不一致拒绝", () => {
  let facts = seedFacts();
  facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine() });
  // 蓝申请来源=商业义务：关系字段必填且与 SourceRef 一致
  facts = allocateRequestSources(facts, {
    requestId: "req_b1", lineId: "ln_r1",
    shares: [{ id: "rs_obl", source: { kind: "obligation", obligationId: "obl_1" }, quantity: "10", obligationId: "obl_1", projectId: "prj_1", packageId: "pkg_1", agreementId: "agr_1" }],
  }).facts;
  const source = facts.requestSources.find((candidate) => candidate.id === "rs_obl");
  assert.equal(source.obligationId, "obl_1", "真实义务关系持久化");
  assert.equal(source.projectId, "prj_1", "逐来源归属快照持久化");
  // 关系不一致（kind=obligation 但关系字段缺失/不一致）拒绝
  assert.throws(
    () => allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_x", source: { kind: "obligation", obligationId: "obl_1" }, quantity: "10" }] }),
    { code: "request_source_exists" }, // 已有来源分配先拒
  );
  let f2 = seedFacts();
  f2 = registerRequest(f2, { id: "req_b1", direction: "blue", line: requestLine() });
  assert.throws(
    () => allocateRequestSources(f2, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_obl", source: { kind: "obligation", obligationId: "obl_1" }, quantity: "10" }] }),
    { code: "source_relation" },
  );
  // 归属继承申请来源（application_source）：owner=requestSource 时必须同源；义务关系须一致
  f2 = allocateRequestSources(f2, {
    requestId: "req_b1", lineId: "ln_r1",
    shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10", obligationId: "obl_1", projectId: "prj_1" }],
  }).facts;
  f2 = registerInvoice(f2, { id: "inv_b1", direction: "blue", no: "B-900" });
  ({ facts: f2 } = allocateInvoiceLine(f2, {
    invoiceId: "inv_b1", lineId: "ln_inv_b1",
    shares: [{ id: "al_1", owner: requestOwner("req_b1", "rs_1"), quantity: "6", applicationSourceId: "rs_1", obligationId: "obl_1", projectId: "prj_1" }],
  }));
  const allocation = f2.allocations.find((candidate) => candidate.id === "al_1");
  assert.equal(allocation.applicationSourceId, "rs_1", "application_source 继承关系持久化");
  assert.equal(allocation.obligationId, "obl_1");
  assert.equal(allocation.projectId, "prj_1", "逐归属快照持久化");
  assert.throws(
    () => allocateInvoiceLine(f2, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_2", owner: requestOwner("req_b1", "rs_1"), quantity: "1", applicationSourceId: "rs_other" }] }),
    { code: "allocation_source_mismatch" },
  );
  assert.throws(
    () => allocateInvoiceLine(f2, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_3", owner: planOwner, quantity: "1", applicationSourceId: "rs_1", obligationId: "obl_2" }] }),
    { code: "allocation_source_mismatch" },
  );
  validateInvoiceFacts(f2);
});

test("F1 回归：更正换行后票据行集合是唯一权威——新行可被来源引用、已删旧行拒绝（旧快照不得遮蔽）", () => {
  let facts = seedFacts();
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-910", line: { id: "ln_old", quantity: "10", netAmount: "10000", grossAmount: "10000" } });
  // 更正：ln_old（未被归属/引用）→ ln_new
  facts = correctActualInvoice(facts, { id: "evt_fix", invoiceId: "inv_b1", evidence: "抄录更正：行实体重建", lines: [faceLine({ id: "ln_new", quantity: "10", netAmount: "10000", grossAmount: "10000" })] });
  facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine() });
  // 新行 SourceRef 可用（旧错误：被 documents 旧快照拒绝）
  facts = allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "invoice", documentId: "inv_b1", lineId: "ln_new" }, quantity: "10" }] }).facts;
  // 已删旧行拒绝（旧错误：旧快照仍放行）；用另一申请行避开“已有来源分配”前置拦截，专门命中行归属闭合
  facts = registerRequest(facts, { id: "req_b2", direction: "blue", line: requestLine({ id: "ln_r2", customerMaterialCode: "C-B" }) });
  assert.throws(
    () => allocateRequestSources(facts, { requestId: "req_b2", lineId: "ln_r2", shares: [{ id: "rs_2", source: { kind: "invoice", documentId: "inv_b1", lineId: "ln_old" }, quantity: "10" }] }),
    { code: "source_line_not_in_document" },
  );
  validateInvoiceFacts(facts);
});

test("root 回收 1：correctInvoice 事件不得悬空 invoice（幽灵目标拒绝）；合法更正不要求 request_source", () => {
  let facts = seedFacts();
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-950" });
  // 幽灵目标：架构点 6 是按 kind 过滤后仍要求真实目标，不是允许更正事件悬空
  const ghost = { ...facts, adjustments: [{ id: "evt_ghost", type: "correctInvoice", invoiceId: "inv_ghost", evidence: "幽灵更正", date: null }] };
  assert.throws(() => validateInvoiceFacts(ghost), { code: "adjustment_target_missing" });
  // 合法更正：目标为真实票据、不要求 request_source（无任何申请时也通过）
  facts = correctActualInvoice(facts, { id: "evt_ok", invoiceId: "inv_b1", evidence: "抄录更正（无申请场景）", lines: [faceLine({ id: "ln_inv_b1", quantity: "10", netAmount: "9990", grossAmount: "9990" })] });
  validateInvoiceFacts(facts);
  assert.ok(facts.adjustments.some((adjustment) => adjustment.type === "correctInvoice" && adjustment.id === "evt_ok"));
});

test("申请来源关系唯一表示：requestSource owner 自动派生，直接归属不能另挂申请来源", () => {
  let facts = seedFacts();
  facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine() });
  facts = allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-960", line: { quantity: "12", netAmount: "12000", grossAmount: "12000" } });
  // 缺省：owner=requestSource 自动继承（旧错误：存 null 丢关系）
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_1", owner: requestOwner("req_b1", "rs_1"), quantity: "6" }] }));
  assert.equal(facts.allocations.find((allocation) => allocation.id === "al_1").applicationSourceId, "rs_1", "缺省自动从 owner 派生");
  // 显式 null/不一致（owner=requestSource）= 拒绝继承 → 不允许，不得产生丢关系实体
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_x", owner: requestOwner("req_b1", "rs_1"), quantity: "1", applicationSourceId: null }] }),
    { code: "allocation_source_mismatch" },
  );
  // 显式同值合法（增量归属允许）；实体仍保存同一真实关系
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_y", owner: requestOwner("req_b1", "rs_1"), quantity: "1", applicationSourceId: "rs_1" }] }));
  assert.equal(facts.allocations.find((allocation) => allocation.id === "al_y").applicationSourceId, "rs_1");
  // 直接归属不能另挂申请来源，消除与 requestSource owner 重叠的第二套表示。
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_2", owner: planOwner, quantity: "4", applicationSourceId: "rs_1" }] }),
    { code: "allocation_source_mismatch" },
  );
  // 从申请继承计划/义务时统一经 requestSource owner 访问真实 source 关系。
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_3", owner: requestOwner("req_b1", "rs_1"), quantity: "3" }] }));
  assert.equal(facts.allocations.find((allocation) => allocation.id === "al_3").applicationSourceId, "rs_1");
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_4", owner: planOwner, quantity: "2", applicationSourceId: null }] }));
  assert.equal(facts.allocations.find((allocation) => allocation.id === "al_4").applicationSourceId, null);
  const report = invoiceRequestRemainder(facts, "req_b1").lines[0];
  assert.equal(report.executedQuantity, "10", "只有 requestSource owner 归属计入申请 E");
  assert.equal(report.remainingQuantity, "0");
  validateInvoiceFacts(facts);
  // 关闭申请后：旧关闭来源不能再新增消费（历史保留）
  facts = closeRequest(facts, { id: "evt_close_req", requestId: "req_b1", evidence: "处理完毕", date: "2025-07-30" });
  assert.throws(
    () => allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_5", owner: planOwner, quantity: "0", applicationSourceId: "rs_1" }] }),
    { code: "allocation_source_mismatch" },
  );
  // 跨方向挂靠拒绝：红票归属不能继承蓝申请来源绕开消费（方向不一致直接拒）
  let crossFacts = seedFacts();
  crossFacts = registerRequest(crossFacts, { id: "req_blue", direction: "blue", line: requestLine({ id: "ln_blue" }) });
  crossFacts = allocateRequestSources(crossFacts, { requestId: "req_blue", lineId: "ln_blue", shares: [{ id: "rs_blue", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  crossFacts = registerInvoice(crossFacts, { id: "inv_b1", direction: "blue", no: "B-961", line: { quantity: "10", netAmount: "10000", grossAmount: "10000" } });
  ({ facts: crossFacts } = allocateInvoiceLine(crossFacts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "bal_1", owner: planOwner, quantity: "10" }] }));
  crossFacts = registerInvoice(crossFacts, {
    id: "inv_r1", direction: "red", no: "R-961", original: "inv_b1", sign: "magnitude",
    line: { id: "ln_ir1", redKind: "physicalReturn", quantity: "1", unitPrice: null, netAmount: "1000", grossAmount: "1000" },
  });
  assert.throws(
    () => allocateInvoiceLine(crossFacts, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_x", owner: planOwner, quantity: "-1", originalBlueAllocationId: "bal_1", applicationSourceId: "rs_blue" }] }),
    { code: "allocation_source_mismatch" },
  );
  validateInvoiceFacts(crossFacts);
});

function amountBudgetGraph(blueAmounts = {}) {
  let facts = seedFacts();
  facts = registerInvoice(facts, {
    id: "inv_ab", direction: "blue", no: "B-AMOUNT",
    line: { quantity: "2", unitPrice: null, netAmount: "18000", taxAmount: "2000", grossAmount: "20000", ...blueAmounts },
  });
  ({ facts } = allocateInvoiceLine(facts, {
    invoiceId: "inv_ab", lineId: "ln_inv_ab",
    shares: [
      { id: "bal_a", owner: planOwner, quantity: "1", obligationId: "obl_a" },
      { id: "bal_b", owner: { kind: "project", projectId: "prj_1" }, quantity: "1", obligationId: "obl_b" },
    ],
  }));
  for (const suffix of ["a", "b"]) {
    facts = registerRequest(facts, {
      id: `req_${suffix}`, direction: "red",
      line: requestLine({ id: `ln_req_${suffix}`, basis: "amount", quantity: "0", expectedNetAmount: "9000", expectedTaxAmount: "1000", expectedGrossAmount: "10000" }),
    });
    facts = allocateRequestSources(facts, {
      requestId: `req_${suffix}`, lineId: `ln_req_${suffix}`,
      shares: [{ id: `rs_${suffix}`, blueAllocationId: `bal_${suffix}`, weight: 1 }],
    }).facts;
  }
  return registerInvoice(facts, {
    id: "inv_ar", direction: "red", no: "R-AMOUNT", original: "inv_ab", sign: "magnitude",
    line: { redKind: "priceDiscount", quantity: "17", unitPrice: null, netAmount: "9000", taxAmount: "1000", grossAmount: "10000" },
  });
}

const amountShare = (overrides = {}) => ({
  id: "al_a", owner: requestOwner("req_a", "rs_a"), originalBlueAllocationId: "bal_a",
  netAmount: "-9000", taxAmount: "-1000", grossAmount: "-10000", ...overrides,
});
const amountFulfillment = (overrides = {}) => ({
  id: "evt_a", requestSourceId: "rs_a", allocationId: "al_a",
  netAmount: "9000", taxAmount: "1000", grossAmount: "10000", evidence: "折让实际兑现", ...overrides,
});
const attributeAmount = (facts, shares, fulfillments) => allocateInvoiceLine(facts, {
  invoiceId: "inv_ar", lineId: "ln_inv_ar", shares, fulfillments,
});

test("金额满额申请：实际归属与明确兑现同次可达，单独归属被预算拒绝；全部失败不改变原图", () => {
  const facts = amountBudgetGraph();
  const before = structuredClone(facts);
  assert.throws(() => attributeAmount(facts, [amountShare()]), { code: "red_budget_exceeded" });
  const invalid = [
    [amountFulfillment({ requestSourceId: "rs_b" }), "fulfill_allocation_mismatch"],
    [amountFulfillment({ allocationId: "" }), "fulfill_allocation_mismatch"],
    [amountFulfillment({ allocationId: "al_missing" }), "fulfill_allocation_mismatch"],
    [amountFulfillment({ netAmount: "9001", taxAmount: "999" }), "fulfill_exceeds_expected"],
    [amountFulfillment({ netAmount: "8999", taxAmount: "1001" }), "fulfill_exceeds_expected"],
    [amountFulfillment({ netAmount: "9001", grossAmount: "10001" }), "fulfill_exceeds_expected"],
    [amountFulfillment({ evidence: "" }), "evidence_required"],
  ];
  for (const [fulfillment, code] of invalid) {
    assert.throws(() => attributeAmount(facts, [amountShare()], [fulfillment]), { code });
    assert.deepEqual(facts, before);
  }
  assert.throws(() => attributeAmount(facts, [amountShare()], [amountFulfillment(), amountFulfillment()]), { code: "fulfill_exceeds_expected" });
  assert.deepEqual(facts, before);
  // 两个明确范围事件都建立后才验最终图；不能在第一个事件时以暂时预留超额拒绝。
  const result = attributeAmount(facts, [amountShare()], [
    amountFulfillment({ netAmount: "4500", taxAmount: "500", grossAmount: "5000" }),
    amountFulfillment({ id: "evt_b", netAmount: "4500", taxAmount: "500", grossAmount: "5000" }),
  ]);
  assert.equal(result.allocations[0].quantityEffect, "0", "不把票面 17 当作折让执行量");
  assert.equal(result.facts.adjustments.length, 2);
  const remainder = invoiceRequestRemainder(result.facts, "req_a").lines[0];
  assert.equal(remainder.remainingNetAmount, "0");
  assert.equal(remainder.remainingTaxAmount, "0");
  assert.equal(remainder.remainingGrossAmount, "0");
  assert.deepEqual(facts, before);
  validateInvoiceFacts(result.facts);
});

test("金额关闭是固定四范围：关闭后同源新增归属/兑现拒绝，保留关闭前历史；兑现加关闭不能超范围", () => {
  let facts = amountBudgetGraph();
  ({ facts } = attributeAmount(facts, [amountShare({ netAmount: "-4500", taxAmount: "-500", grossAmount: "-5000" })], [
    amountFulfillment({ netAmount: "4500", taxAmount: "500", grossAmount: "5000" }),
  ]));
  facts = closeRequestRemaining(facts, { id: "evt_close", requestSourceId: "rs_a", evidence: "余款不再开票" });
  const closed = facts.adjustments.find((event) => event.id === "evt_close");
  assert.deepEqual([closed.quantity, closed.netAmount, closed.taxAmount, closed.grossAmount], ["0", "4500", "500", "5000"]);
  const before = structuredClone(facts);
  assert.throws(() => attributeAmount(facts, [amountShare({ id: "al_late", netAmount: "-1", taxAmount: "0", grossAmount: "-1" })]), { code: "allocation_exceeds_source" });
  assert.throws(() => fulfillRequestAmount(facts, amountFulfillment({ id: "evt_late", netAmount: "1", taxAmount: "0", grossAmount: "1" })), { code: "request_source_closed" });
  assert.deepEqual(facts, before);
  for (const extra of [
    { netAmount: "4501", taxAmount: "500", grossAmount: "5001" },
    { netAmount: "4500", taxAmount: "501", grossAmount: "5001" },
    { quantity: "1" },
  ]) {
    const invalid = { ...facts, adjustments: facts.adjustments.map((event) => event.id === closed.id ? { ...event, ...extra } : event) };
    assert.throws(() => validateInvoiceFacts(invalid), { code: "fulfill_exceeds_expected" });
  }
  const remainder = invoiceRequestRemainder(facts, "req_a").lines[0];
  assert.equal(remainder.remainingGrossAmount, "0");
  assert.equal(remainder.executedGrossAmount, "5000", "关闭不抹除之前真实归属");
  validateInvoiceFacts(facts);
});

test("零关闭范围不能清掉金额预留；报告扣除明确关闭范围而非关闭事件存在与否", () => {
  const facts = amountBudgetGraph();
  const closed = { id: "evt_close", type: "closeRemaining", requestSourceId: "rs_a", quantity: "0", netAmount: "0", taxAmount: "0", grossAmount: "0", evidence: "手选范围", date: null };
  const zero = { ...facts, adjustments: [closed] };
  assert.equal(invoiceRequestRemainder(zero, "req_a").lines[0].remainingGrossAmount, "10000");
  assert.throws(() => validateInvoiceFacts(zero), { code: "closure_exceeds_remaining" });
  assert.throws(() => attributeAmount(zero, [amountShare({ owner: planOwner, netAmount: "-1", taxAmount: "0", grossAmount: "-1" })]), { code: "red_budget_exceeded" });
  const ranged = { ...facts, adjustments: [{ ...closed, netAmount: "1000", grossAmount: "1000" }] };
  const remaining = invoiceRequestRemainder(ranged, "req_a").lines[0];
  assert.deepEqual([remaining.remainingNetAmount, remaining.remainingTaxAmount, remaining.remainingGrossAmount], ["8000", "1000", "9000"]);
  assert.throws(() => attributeAmount(ranged, [amountShare({ owner: planOwner, netAmount: "-2000", taxAmount: "0", grossAmount: "-2000" })]), { code: "red_budget_exceeded" });
});

test("金额型余量分项投影：按来源兑现额与来源关闭额分列，consumed 仍是合计口径；只关闭不兑现不得当作已兑现，账本差异口径不变", () => {
  // 只关闭（全额 100.00）、兑现 0：没有实际归属，consumed 全部来自来源关闭。
  let facts = closeRequestRemaining(amountBudgetGraph(), { id: "evt_close", requestSourceId: "rs_a", evidence: "余款不再开票" });
  let line = invoiceRequestRemainder(facts, "req_a").lines[0];
  assert.deepEqual([line.fulfilledNetAmount, line.fulfilledTaxAmount, line.fulfilledGrossAmount], ["0", "0", "0"], "关闭不是兑现");
  assert.deepEqual([line.closedNetAmount, line.closedTaxAmount, line.closedGrossAmount], ["9000", "1000", "10000"]);
  assert.deepEqual([line.consumedNetAmount, line.consumedTaxAmount, line.consumedGrossAmount], ["9000", "1000", "10000"], "合计口径保持不变");
  assert.deepEqual([line.executedGrossAmount, line.amountDifferenceGross], ["0", "10000"], "账本差异 = 兑现 + 关闭 − 实际归属");
  assert.deepEqual([line.remainingNetAmount, line.remainingTaxAmount, line.remainingGrossAmount], ["0", "0", "0"], "整单终止前未处理余额按既有公式");
  // 兑现 50 + 关闭 50：先按实际归属兑现 5000，再关闭剩余 5000。
  ({ facts } = attributeAmount(amountBudgetGraph(), [amountShare({ netAmount: "-4500", taxAmount: "-500", grossAmount: "-5000" })], [amountFulfillment({ netAmount: "4500", taxAmount: "500", grossAmount: "5000" })]));
  facts = closeRequestRemaining(facts, { id: "evt_close", requestSourceId: "rs_a", evidence: "余款不再开票" });
  line = invoiceRequestRemainder(facts, "req_a").lines[0];
  assert.deepEqual([line.fulfilledGrossAmount, line.closedGrossAmount, line.consumedGrossAmount], ["5000", "5000", "10000"]);
  assert.deepEqual([line.executedGrossAmount, line.amountDifferenceGross], ["5000", "5000"], "关闭额没有实际归属，差额单列");
  // 未动过的金额行分项为 0；数量型行不适用分项（null，不造 0）。
  const untouched = invoiceRequestRemainder(facts, "req_b").lines[0];
  assert.deepEqual([untouched.fulfilledGrossAmount, untouched.closedGrossAmount, untouched.consumedGrossAmount], ["0", "0", "0"]);
  const quantity = invoiceRequestRemainder(registerRequest(seedFacts(), { id: "req_q", direction: "blue", line: requestLine() }), "req_q").lines[0];
  assert.deepEqual([quantity.fulfilledGrossAmount, quantity.closedGrossAmount, quantity.consumedGrossAmount], [null, null, "0"], "数量型消耗额仍按公式，分项不适用");
  validateInvoiceFacts(facts);
});

test("同源闭合命令与 DTO 一致：其它 owner 不得挂靠；申请 owner 核币种、原蓝与适用义务", () => {
  const facts = amountBudgetGraph();
  const result = attributeAmount(facts, [amountShare()], [amountFulfillment()]);
  const own = result.allocations[0];
  for (const owner of [planOwner, { kind: "obligation", obligationId: "obl_a" }, { kind: "project", projectId: "prj_1" }]) {
    assert.throws(() => attributeAmount(facts, [amountShare({ owner, applicationSourceId: "rs_a" })], [amountFulfillment()]), { code: "allocation_source_mismatch" });
    const invalid = { ...result.facts, allocations: result.facts.allocations.map((allocation) => allocation.id === own.id ? { ...allocation, owner } : allocation) };
    assert.throws(() => validateInvoiceFacts(invalid), { code: "allocation_source_mismatch" });
  }
  for (const [share, code] of [
    [amountShare({ originalBlueAllocationId: "bal_b" }), "red_anchor_mismatch"],
    [amountShare({ obligationId: "obl_b" }), "allocation_source_mismatch"],
  ]) {
    assert.throws(() => attributeAmount(facts, [share], [amountFulfillment()]), { code });
    const invalid = { ...result.facts, allocations: result.facts.allocations.map((allocation) => allocation.id === own.id ? { ...allocation, ...share } : allocation) };
    assert.throws(() => validateInvoiceFacts(invalid), { code });
  }
  let currencyFacts = seedFacts();
  currencyFacts = registerRequest(currencyFacts, { id: "req_b1", direction: "blue", line: requestLine() });
  currencyFacts = allocateRequestSources(currencyFacts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  currencyFacts = registerInvoice(currencyFacts, { id: "inv_b1", direction: "blue", no: "B-USD" });
  const good = allocateInvoiceLine(currencyFacts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_usd", owner: requestOwner("req_b1", "rs_1"), quantity: "10" }] }).facts;
  currencyFacts = { ...currencyFacts, invoices: currencyFacts.invoices.map((invoice) => ({ ...invoice, currency: "USD" })) };
  assert.throws(() => allocateInvoiceLine(currencyFacts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_usd", owner: requestOwner("req_b1", "rs_1"), quantity: "10" }] }), { code: "currency_mixed" });
  assert.throws(() => validateInvoiceFacts({ ...good, invoices: currencyFacts.invoices }), { code: "currency_mixed" });
});

test("逐归属四维同向：正超额与负份额不能互抵守恒；父零子必须零，非法蓝份额不能成为容量", () => {
  let facts = seedFacts();
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-PARTS", line: { quantity: "10", netAmount: "9000", taxAmount: "1000", grossAmount: "10000" } });
  const valid = allocateInvoiceLine(facts, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_base", owner: planOwner, quantity: "10" }] }).facts;
  const base = valid.allocations[0];
  const dimensions = [
    [{ quantityEffect: "20", netAmount: "18000", taxAmount: "2000", grossAmount: "20000" }, { quantityEffect: "-10", netAmount: "-9000", taxAmount: "-1000", grossAmount: "-10000" }],
    [{ quantityEffect: "10", netAmount: "9001", taxAmount: "999", grossAmount: "10000" }, { quantityEffect: "0", netAmount: "-1", taxAmount: "1", grossAmount: "0" }],
    [{ quantityEffect: "10", netAmount: "8999", taxAmount: "1001", grossAmount: "10000" }, { quantityEffect: "0", netAmount: "1", taxAmount: "-1", grossAmount: "0" }],
  ];
  for (const parts of dimensions) {
    const invalid = { ...valid, allocations: parts.map((part, index) => ({ ...base, ...part, id: `al_part_${index}` })) };
    assert.throws(() => validateInvoiceFacts(invalid), { code: "allocation_conservation" });
  }
  const zeroTax = { ...valid, invoiceLines: valid.invoiceLines.map((line) => ({ ...line, taxAmount: "0", grossAmount: "9000" })), allocations: [
    { ...base, netAmount: "8000", taxAmount: "1", grossAmount: "8001" },
    { ...base, id: "al_reverse", quantityEffect: "0", netAmount: "1000", taxAmount: "-1", grossAmount: "999" },
  ] };
  assert.throws(() => validateInvoiceFacts(zeroTax), { code: "allocation_conservation" });
  const red = redBudgetGraph();
  const anchor = red.allocations[0];
  const falseCapacity = { ...red, allocations: [
    { ...anchor, quantityEffect: "20", netAmount: "20000", grossAmount: "20000" },
    { ...anchor, id: "bal_reverse", quantityEffect: "-10", netAmount: "-10000", grossAmount: "-10000" },
  ] };
  assert.equal(falseCapacity.requestSources[0].originalBlueAllocationId, anchor.id);
  assert.throws(() => validateInvoiceFacts(falseCapacity), { code: "allocation_conservation" });
  validateInvoiceFacts(valid);
});

test("实际孤行无论票面是否合法均拒绝；有父票头的未列出行和非法行也不消失", () => {
  let facts = seedFacts();
  facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-ORPHAN" });
  for (const quantity of ["10", "NOT_DECIMAL"]) {
    const orphan = { ...facts.invoiceLines[0], id: "ln_orphan", invoiceId: "inv_missing", quantity };
    assert.throws(() => validateInvoiceFacts({ ...facts, invoiceLines: [...facts.invoiceLines, orphan] }), { code: "reference_broken" });
  }
  const unlisted = { ...facts.invoiceLines[0], id: "ln_unlisted", order: 2 };
  assert.throws(() => validateInvoiceFacts({ ...facts, invoiceLines: [...facts.invoiceLines, unlisted] }), { code: "invoice_line_ids" });
  assert.throws(() => validateInvoiceFacts({ ...facts, invoiceLines: [{ ...facts.invoiceLines[0], quantity: "NOT_DECIMAL" }] }), { code: "decimal_format" });
  validateInvoiceFacts(facts);
});

function blueQuantityGraph(line = {}, agreement = "agr_1") {
  let facts = seedFacts();
  facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine() });
  facts = allocateRequestSources(facts, {
    requestId: "req_b1", lineId: "ln_r1",
    shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }],
  }).facts;
  return registerInvoice(facts, { id: "inv_b1", direction: "blue", no: "B-BINDING", agreement, line: { netAmount: "10000", grossAmount: "10000", ...line } });
}
const bindBlue = (facts, share = {}) => allocateInvoiceLine(facts, {
  invoiceId: "inv_b1", lineId: "ln_inv_b1",
  shares: [{ id: "al_b1", owner: requestOwner("req_b1", "rs_1"), quantity: "10", ...share }],
});

test("来源 basis 逐项闭合：Q0 金额红预留不能消失，金额型来源仍必须显式 Q0", () => {
  let facts = redBudgetGraph();
  facts = registerInvoice(facts, { id: "inv_b2", direction: "blue", no: "B-ZERO-SOURCE", line: { netAmount: "10000", grossAmount: "10000" } });
  ({ facts } = allocateInvoiceLine(facts, { invoiceId: "inv_b2", lineId: "ln_inv_b2", shares: [{ id: "bal_2", owner: planOwner, quantity: "10" }] }));
  const source = facts.requestSources[0];
  const invalid = {
    ...facts,
    requestLines: facts.requestLines.map((line) => ({ ...line, expectedNetAmount: "20000", expectedGrossAmount: "20000" })),
    requestSources: [
      { ...source, quantity: "0", netAmount: "20000", grossAmount: "20000" },
      { ...source, id: "rs_r2", originalBlueAllocationId: "bal_2", quantity: "10", netAmount: "0", grossAmount: "0" },
    ],
  };
  const before = structuredClone(invalid);
  assert.throws(() => validateInvoiceFacts(invalid), { code: "source_quantity_basis" });
  assert.throws(() => allocateInvoiceLine(invalid, { invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_r", owner: planOwner, quantity: "-1", originalBlueAllocationId: "bal_1" }] }), { code: "source_quantity_basis" });
  assert.deepEqual(invalid, before);
  const amount = amountBudgetGraph();
  assert.throws(() => validateInvoiceFacts({ ...amount, requestSources: amount.requestSources.map((source, index) => index === 0 ? { ...source, quantity: "1" } : source) }), { code: "source_quantity_basis" });
  validateInvoiceFacts(amount);
});

test("数量绑定合同闭合：未知票头可登记，同一实际已知合同不能混入，合法同合同跨包件保持", () => {
  const conflict = blueQuantityGraph({}, "agr_other");
  const before = structuredClone(conflict);
  validateInvoiceFacts(conflict);
  assert.throws(() => bindBlue(conflict), { code: "allocation_contract_mismatch" });
  assert.deepEqual(conflict, before);
  const valid = bindBlue(blueQuantityGraph()).facts;
  assert.throws(() => validateInvoiceFacts({ ...valid, invoices: conflict.invoices }), { code: "allocation_contract_mismatch" });
  const snapshotConflict = blueQuantityGraph({}, null);
  assert.throws(() => bindBlue(snapshotConflict, { agreementId: "agr_other" }), { code: "allocation_contract_mismatch" });
  assert.throws(() => bindBlue({ ...snapshotConflict, requestSources: snapshotConflict.requestSources.map((source) => ({ ...source, agreementId: "agr_other" })) }), { code: "allocation_contract_mismatch" });

  let same = blueQuantityGraph({}, null);
  same = registerRequest(same, { id: "req_b2", direction: "blue", packageId: "pkg_other", line: requestLine({ id: "ln_r2" }) });
  same = allocateRequestSources(same, { requestId: "req_b2", lineId: "ln_r2", shares: [{ id: "rs_2", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  ({ facts: same } = bindBlue(same, { quantity: "5" }));
  const prior = structuredClone(same);
  const conflictingRequests = same.requests.map((request) => request.id === "req_b2" ? { ...request, agreementId: "agr_other" } : request);
  const mixed = { ...same, requests: conflictingRequests };
  assert.throws(() => allocateInvoiceLine(mixed, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_b2", owner: requestOwner("req_b2", "rs_2"), quantity: "5" }] }), { code: "allocation_contract_mismatch" });
  const compatible = allocateInvoiceLine(same, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_b2", owner: requestOwner("req_b2", "rs_2"), quantity: "5" }] }).facts;
  validateInvoiceFacts(compatible);
  assert.throws(() => validateInvoiceFacts({ ...compatible, requests: conflictingRequests }), { code: "allocation_contract_mismatch" });
  assert.deepEqual(same, prior);
  // 票头未知时，原蓝归属经申请来源已知的合同也不能被红申请绕过。
  let anchored = bindBlue(blueQuantityGraph({}, null)).facts;
  anchored = registerRequest(anchored, { id: "req_red", direction: "red", agreement: "agr_other", line: requestLine({ id: "ln_red" }) });
  const anchorBefore = structuredClone(anchored);
  assert.throws(() => allocateRequestSources(anchored, { requestId: "req_red", lineId: "ln_red", shares: [{ id: "rs_red", blueAllocationId: "al_b1", quantity: "10" }] }), { code: "allocation_contract_mismatch" });
  const falseSource = { ...anchored.requestSources[0], id: "rs_red", requestLineId: "ln_red", source: null, originalBlueAllocationId: "al_b1" };
  assert.throws(() => validateInvoiceFacts({ ...anchored, requestSources: [...anchored.requestSources, falseSource] }), { code: "allocation_contract_mismatch" });
  assert.deepEqual(anchored, anchorBefore);
});

test("数量匹配不猜物料和单位换算；未映射原票可显式同单位匹配，金额折让不套商品单位", () => {
  const good = bindBlue(blueQuantityGraph()).facts;
  for (const [line, code] of [
    [{ materialId: "mat_b" }, "allocation_material_mismatch"],
    [{ faceUnit: "千克" }, "allocation_unit_mismatch"],
    [{ faceUnit: null }, "allocation_unit_mismatch"],
  ]) {
    const facts = blueQuantityGraph(line);
    const before = structuredClone(facts);
    validateInvoiceFacts(facts);
    assert.throws(() => bindBlue(facts), { code });
    assert.throws(() => validateInvoiceFacts({ ...good, invoiceLines: facts.invoiceLines }), { code });
    assert.deepEqual(facts, before);
  }
  const unmapped = bindBlue(blueQuantityGraph({ materialId: null })).facts;
  assert.equal(unmapped.invoiceLines[0].materialId, null, "显式归属不伪造原票物料映射");
  validateInvoiceFacts(unmapped);
  const amount = amountBudgetGraph();
  const differentUnit = { ...amount, invoiceLines: amount.invoiceLines.map((line) => line.invoiceId === "inv_ar" ? { ...line, faceUnit: "千克", materialId: "mat_b" } : line) };
  validateInvoiceFacts(attributeAmount(differentUnit, [amountShare()], [amountFulfillment()]).facts);
});

test("蓝申请数量执行不能 ABS 负量；蓝执行金额保留 signed，差异仍为申请消耗减实际", () => {
  const negative = blueQuantityGraph({ quantity: "-10", unitPrice: null, netAmount: "-10000", grossAmount: "-10000" });
  const before = structuredClone(negative);
  validateInvoiceFacts(negative);
  assert.throws(() => bindBlue(negative, { quantity: "-10" }), { code: "request_quantity_direction" });
  assert.deepEqual(negative, before);
  const direct = bindBlue(negative, { owner: planOwner, quantity: "-10" }).facts;
  validateInvoiceFacts(direct);
  assert.equal(direct.invoiceLines[0].quantity, "-10", "负向原票保留");
  const forged = { ...direct, allocations: direct.allocations.map((allocation) => ({ ...allocation, owner: requestOwner("req_b1", "rs_1"), applicationSourceId: "rs_1" })) };
  assert.throws(() => validateInvoiceFacts(forged), { code: "request_quantity_direction" });
  const signed = bindBlue(blueQuantityGraph({ unitPrice: null, netAmount: "-10000", grossAmount: "-10000" })).facts;
  const report = invoiceRequestRemainder(signed, "req_b1").lines[0];
  assert.equal(report.executedQuantity, "10");
  assert.equal(report.remainingQuantity, "0");
  assert.equal(report.executedNetAmount, "-10000");
  assert.equal(report.amountDifferenceNet, "20000", "10000−(−10000)，不更改既有差异方向");
  assert.equal(signed.invoiceLines[0].netAmount, "-10000");
  validateInvoiceFacts(signed);
});

test("数量三方闭合：原蓝/申请/实际及既有显式匹配的已知物料单位不能被 null 绕过", () => {
  const blue = bindBlue(blueQuantityGraph({ materialId: null })).facts;
  for (const [line, code] of [
    [{ materialId: "mat_b" }, "allocation_material_mismatch"],
    [{ materialUnit: "千克" }, "allocation_unit_mismatch"],
  ]) {
    const facts = registerRequest(blue, { id: "req_red", direction: "red", line: requestLine({ id: "ln_red", ...line }) });
    const before = structuredClone(facts);
    assert.throws(() => allocateRequestSources(facts, { requestId: "req_red", lineId: "ln_red", shares: [{ id: "rs_red", blueAllocationId: "al_b1", quantity: "10" }] }), { code });
    const source = { ...blue.requestSources[0], id: "rs_red", requestLineId: "ln_red", source: null, originalBlueAllocationId: "al_b1" };
    assert.throws(() => validateInvoiceFacts({ ...facts, requestSources: [...facts.requestSources, source] }), { code });
    assert.deepEqual(facts, before);
  }
  let facts = registerRequest(blue, { id: "req_red", direction: "red", line: requestLine({ id: "ln_red", materialId: null }) });
  facts = allocateRequestSources(facts, { requestId: "req_red", lineId: "ln_red", shares: [{ id: "rs_red", blueAllocationId: "al_b1", quantity: "10" }] }).facts;
  facts = registerInvoice(facts, { id: "inv_red", direction: "red", no: "R-THREE", original: "inv_b1", sign: "magnitude", line: { materialId: "mat_b", redKind: "physicalReturn", quantity: "10", unitPrice: null, netAmount: "10000", grossAmount: "10000" } });
  const before = structuredClone(facts);
  assert.throws(() => allocateInvoiceLine(facts, { invoiceId: "inv_red", lineId: "ln_inv_red", shares: [{ id: "al_red", owner: requestOwner("req_red", "rs_red"), quantity: "-10", originalBlueAllocationId: "al_b1" }] }), { code: "allocation_material_mismatch" });
  assert.deepEqual(facts, before);
  const unmapped = { ...facts, invoiceLines: facts.invoiceLines.map((line) => line.invoiceId === "inv_red" ? { ...line, materialId: null } : line) };
  const matched = allocateInvoiceLine(unmapped, { invoiceId: "inv_red", lineId: "ln_inv_red", shares: [{ id: "al_red", owner: requestOwner("req_red", "rs_red"), quantity: "-10", originalBlueAllocationId: "al_b1" }] }).facts;
  validateInvoiceFacts(matched);
  assert.throws(() => validateInvoiceFacts({ ...matched, invoiceLines: facts.invoiceLines }), { code: "allocation_material_mismatch" });

  let partial = blueQuantityGraph({ materialId: null });
  partial = registerRequest(partial, { id: "req_b2", direction: "blue", line: requestLine({ id: "ln_r2", materialId: "mat_b" }) });
  partial = allocateRequestSources(partial, { requestId: "req_b2", lineId: "ln_r2", shares: [{ id: "rs_2", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  ({ facts: partial } = bindBlue(partial, { quantity: "5" }));
  assert.throws(() => allocateInvoiceLine(partial, { invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_b2", owner: requestOwner("req_b2", "rs_2"), quantity: "5" }] }), { code: "allocation_material_mismatch" });
  const first = partial.allocations[0];
  const mixed = { ...partial, allocations: [...partial.allocations, { ...first, id: "al_b2", owner: requestOwner("req_b2", "rs_2"), applicationSourceId: "rs_2" }] };
  assert.throws(() => validateInvoiceFacts(mixed), { code: "allocation_material_mismatch" });
});

test("数量关闭固定金额按明确关闭量的补数舍入校验；Q3/N1/T1/G2 与半分边界保留历史", () => {
  for (const [quantity, expected] of [["3", ["2", "1", "1", "2"]], ["2", ["1", "0", "0", "0"]]]) {
    let facts = seedFacts();
    facts = registerRequest(facts, { id: "req_b1", direction: "blue", line: requestLine({ quantity, expectedNetAmount: "1", expectedTaxAmount: "1", expectedGrossAmount: "2" }) });
    facts = allocateRequestSources(facts, { requestId: "req_b1", lineId: "ln_r1", shares: [{ id: "rs_1", source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity }] }).facts;
    facts = registerInvoice(facts, { id: "inv_b1", direction: "blue", no: `B-CLOSE-${quantity}`, line: { quantity, unitPrice: null, netAmount: "1", taxAmount: "1", grossAmount: "2" } });
    ({ facts } = bindBlue(facts, { quantity: "1" }));
    facts = closeRequestRemaining(facts, { id: "evt_close", requestSourceId: "rs_1", evidence: "余量关闭" });
    const event = facts.adjustments[0];
    assert.deepEqual([event.quantity, event.netAmount, event.taxAmount, event.grossAmount], expected);
    assert.equal(invoiceRequestRemainder(facts, "req_b1").lines[0].executedQuantity, "1");
    validateInvoiceFacts(facts);
    for (const extra of [
      { netAmount: "2", taxAmount: "1", grossAmount: "3" },
      { netAmount: "1", taxAmount: "2", grossAmount: "3" },
      { quantity: "0", netAmount: "1", taxAmount: "1", grossAmount: "2" },
    ]) {
      assert.throws(() => validateInvoiceFacts({ ...facts, adjustments: [{ ...event, ...extra }] }), { code: "closure_amount_range" });
    }
    const before = structuredClone(facts);
    assert.throws(() => bindBlue(facts, { id: "al_late", quantity: "1" }), { code: "allocation_exceeds_source" });
    assert.deepEqual(facts, before);
  }
  let ordinary = blueQuantityGraph();
  ordinary = closeRequestRemaining(ordinary, { id: "evt_close", requestSourceId: "rs_1", evidence: "全量关闭" });
  assert.throws(() => validateInvoiceFacts({ ...ordinary, adjustments: ordinary.adjustments.map((event) => ({ ...event, netAmount: "20000", grossAmount: "20000" })) }), { code: "closure_amount_range" });
});

test("蓝申请来源在保存时闭合已知合同：命令与 DTO 同拒冲突，null 未知和同合同跨包件保持", () => {
  const base = registerRequest(seedFacts(), { id: "req_b1", direction: "blue", line: requestLine() });
  const share = { id: "rs_1", source: { kind: "obligation", obligationId: "obl_1" }, obligationId: "obl_1", quantity: "10", agreementId: "agr_other", packageId: "pkg_other" };
  const before = structuredClone(base);
  assert.throws(() => allocateRequestSources(base, { requestId: "req_b1", lineId: "ln_r1", shares: [share] }), { code: "request_source_contract_mismatch" });
  assert.deepEqual(base, before);
  for (const [requestAgreement, sourceAgreement] of [["agr_1", "agr_1"], ["agr_1", null], [null, "agr_other"]]) {
    const request = registerRequest(seedFacts(), { id: "req_b1", direction: "blue", agreement: requestAgreement, line: requestLine() });
    const facts = allocateRequestSources(request, { requestId: "req_b1", lineId: "ln_r1", shares: [{ ...share, agreementId: sourceAgreement }] }).facts;
    validateInvoiceFacts(facts);
    assert.equal(facts.requestSources[0].packageId, "pkg_other");
    if (requestAgreement === "agr_1") {
      assert.throws(() => validateInvoiceFacts({ ...facts, requestSources: [{ ...facts.requestSources[0], agreementId: "agr_other" }] }), { code: "request_source_contract_mismatch" });
    }
  }
});

test("申请与实际头 lineIds 唯一且恰为子行集合，重复不能遮蔽另一行，集合顺序不受限制", () => {
  let facts = registerInvoiceRequest(seedFacts(), {
    id: "req_multi", direction: "blue", requestNo: "REQ-MULTI", date: "2025-07-01", currency: "CNY", status: "confirmed",
    lines: [requestLine({ id: "ln_ra", order: 1 }), requestLine({ id: "ln_rb", order: 2 })],
  });
  facts = registerActualInvoice(facts, {
    id: "inv_multi", direction: "blue", invoiceNo: "B-MULTI", invoiceCode: null, date: "2025-07-02", currency: "CNY", signConvention: "signed",
    lines: [faceLine({ id: "ln_ia", order: 1 }), faceLine({ id: "ln_ib", order: 2 })],
  });
  validateInvoiceFacts(facts);
  const before = structuredClone(facts);
  for (const lineIds of [["ln_ra", "ln_ra"], ["ln_ra"], ["ln_ra", "ln_ghost"], ["ln_ra", "ln_rb", "ln_ghost"]]) {
    assert.throws(() => validateInvoiceFacts({ ...facts, requests: [{ ...facts.requests[0], lineIds }] }), { code: "request_line_ids" });
  }
  for (const lineIds of [["ln_ia", "ln_ia"], ["ln_ia"], ["ln_ia", "ln_ghost"], ["ln_ia", "ln_ib", "ln_ghost"]]) {
    assert.throws(() => validateInvoiceFacts({ ...facts, invoices: [{ ...facts.invoices[0], lineIds }] }), { code: "invoice_line_ids" });
  }
  const reversed = { ...facts, requests: [{ ...facts.requests[0], lineIds: ["ln_rb", "ln_ra"] }], invoices: [{ ...facts.invoices[0], lineIds: ["ln_ib", "ln_ia"] }] };
  validateInvoiceFacts(reversed);
  const sourced = allocateRequestSources(reversed, { requestId: "req_multi", lineId: "ln_ra", shares: [{ id: "rs_multi", source: { kind: "invoice", documentId: "inv_multi", lineId: "ln_ib" }, quantity: "10" }] }).facts;
  validateInvoiceFacts(sourced);
  assert.deepEqual(facts, before);
});

test("票据头标识重复先报告主键冲突，同一对象重复出现也不能被索引覆盖", () => {
  const facts = registerActualInvoice(seedFacts(), {
    id: "inv_twice", direction: "blue", invoiceCode: null, invoiceNo: "B-TWICE",
    date: "2025-07-01", currency: "CNY", signConvention: "signed",
    lines: [faceLine({ id: "ln_twice" })],
  });
  const original = facts.invoices[0];
  for (const duplicate of [original, { ...original, invoiceNo: "B-OTHER" }]) {
    assert.throws(() => validateInvoiceFacts({ ...facts, invoices: [original, duplicate] }), { code: "invoice_id_duplicate" });
  }
});

test("票据号码与代码按两个字段比较：管道字符不碰撞，登记/DTO/更正一致且真实重复仍拒绝", () => {
  const registerPair = (facts, id, code, no) => registerActualInvoice(facts, {
    id, direction: "blue", invoiceCode: code, invoiceNo: no, date: "2025-07-01", currency: "CNY", signConvention: "signed",
    lines: [faceLine({ id: `ln_${id}` })],
  });
  const first = registerPair(seedFacts(), "inv_pair_a", "a|b", "c");
  const second = registerPair(seedFacts(), "inv_pair_b", "a", "b|c");
  validateInvoiceFacts({ ...first, invoices: [...first.invoices, ...second.invoices], invoiceLines: [...first.invoiceLines, ...second.invoiceLines] });
  const both = registerPair(first, "inv_pair_b", "a", "b|c");
  validateInvoiceFacts(both);
  let corrected = registerPair(first, "inv_pair_b", "a", "TEMP");
  corrected = correctActualInvoice(corrected, { id: "evt_pair", invoiceId: "inv_pair_b", invoiceCode: "a", invoiceNo: "b|c", evidence: "号码抄录更正", lines: [faceLine({ id: "ln_inv_pair_b" })] });
  validateInvoiceFacts(corrected);
  assert.equal(corrected.invoices[1].invoiceNo, "b|c");
  const before = structuredClone(corrected);
  assert.throws(() => registerPair(corrected, "inv_pair_c", "a|b", "c"), { code: "invoice_duplicate_identity" });
  assert.throws(() => correctActualInvoice(corrected, { id: "evt_duplicate", invoiceId: "inv_pair_b", invoiceCode: "a|b", invoiceNo: "c", evidence: "重复票据", lines: [faceLine({ id: "ln_inv_pair_b" })] }), { code: "invoice_duplicate_identity" });
  assert.throws(() => validateInvoiceFacts({ ...both, invoices: both.invoices.map((invoice) => invoice.id === "inv_pair_b" ? { ...invoice, invoiceCode: "a|b", invoiceNo: "c" } : invoice) }), { code: "invoice_duplicate_identity" });
  assert.deepEqual(corrected, before);
});

test("归属 owner 按真实字段形成无碰撞内存 tuple，合法管道 ID 同次可归属，真正重复仍拒绝", () => {
  let facts = seedFacts();
  for (const [requestId, sourceId, lineId] of [["r|a", "s", "ln_ra"], ["r", "a|s", "ln_rb"]]) {
    facts = registerRequest(facts, { id: requestId, direction: "blue", line: requestLine({ id: lineId }) });
    facts = allocateRequestSources(facts, { requestId, lineId, shares: [{ id: sourceId, source: { kind: "application", documentId: "app_1", lineId: "ln_app1" }, quantity: "10" }] }).facts;
  }
  facts = registerInvoice(facts, { id: "inv_tuple", direction: "blue", no: "B-OWNER-TUPLE", line: { quantity: "20", netAmount: "20000", grossAmount: "20000" } });
  const before = structuredClone(facts);
  const shares = [
    { id: "al_first", owner: requestOwner("r|a", "s"), quantity: "10" },
    { id: "al_second", owner: requestOwner("r", "a|s"), quantity: "10" },
  ];
  const result = allocateInvoiceLine(facts, { invoiceId: "inv_tuple", lineId: "ln_inv_tuple", shares }).facts;
  validateInvoiceFacts(result);
  assert.equal(invoiceRequestRemainder(result, "r|a").lines[0].remainingQuantity, "0");
  assert.equal(invoiceRequestRemainder(result, "r").lines[0].remainingQuantity, "0");
  for (const owner of [requestOwner("r|a", "s"), planOwner, { kind: "columnBatch", columnBatchId: "col_1" }, { kind: "obligation", obligationId: "obl_1" }, { kind: "project", projectId: "prj_1" }]) {
    assert.throws(() => allocateInvoiceLine(facts, { invoiceId: "inv_tuple", lineId: "ln_inv_tuple", shares: [{ id: "al_dup_a", owner, quantity: "1" }, { id: "al_dup_b", owner, quantity: "1" }] }), { code: "allocation_owner_duplicate" });
    assert.deepEqual(facts, before);
  }
});

test("更正真实票据日期使用独立 invoiceDate，事件date不串用，省略时保留原票日期",()=>{
  const facts=registerInvoice(seedFacts(),{id:"inv_date",direction:"blue",no:"B-DATE"});
  const before=structuredClone(facts);
  const corrected=correctActualInvoice(facts,{id:"evt_date",invoiceId:"inv_date",invoiceDate:"2025-08-09",date:"2025-09-01",evidence:"原件票据日期复核",lines:[faceLine({id:"ln_inv_date"})]});
  assert.equal(corrected.invoices[0].date,"2025-08-09");assert.equal(corrected.adjustments[0].date,"2025-09-01");
  const unchanged=correctActualInvoice(facts,{id:"evt_no_date",invoiceId:"inv_date",date:"2025-09-01",evidence:"仅票面名称更正",lines:[faceLine({id:"ln_inv_date"})]});
  assert.equal(unchanged.invoices[0].date,facts.invoices[0].date);
  assert.throws(()=>correctActualInvoice(facts,{id:"evt_bad_date",invoiceId:"inv_date",invoiceDate:"2025-02-30",evidence:"日期非法",lines:[faceLine({id:"ln_inv_date"})]}));
  assert.deepEqual(facts,before);
});

test("已保存归属有依据更正/移除/重绑保持原ID和无关行；已兑现或被引用历史不被破坏",()=>{
  let facts=blueQuantityGraph();
  ({facts}=bindBlue(facts,{quantity:"6"}));
  ({facts}=allocateInvoiceLine(facts,{invoiceId:"inv_b1",lineId:"ln_inv_b1",shares:[{id:"al_other",owner:planOwner,quantity:"2"}]}));
  const before=structuredClone(facts),original=facts.allocations.find(a=>a.id==="al_b1"),other=facts.allocations.find(a=>a.id==="al_other");
  const changed=correctInvoiceAllocation(facts,{id:"evt_change",allocationId:original.id,replacement:{owner:original.owner,quantity:"5"},evidence:"原分配数量复核"});
  assert.equal(changed.allocations.find(a=>a.id===original.id).quantityEffect,"5");assert.deepEqual(changed.allocations.find(a=>a.id===other.id),other);assert.deepEqual(changed.invoiceLines,facts.invoiceLines);
  const rebound=correctInvoiceAllocation(facts,{id:"evt_rebind",allocationId:original.id,replacement:{owner:{kind:"project",projectId:"prj_1"},projectId:"prj_1",quantity:"6"},evidence:"归属项目复核"});
  assert.equal(rebound.allocations.find(a=>a.id===original.id).owner.kind,"project");
  const removed=correctInvoiceAllocation(facts,{id:"evt_remove",allocationId:original.id,replacement:null,evidence:"误分配移除"});assert.equal(removed.allocations.length,1);assert.equal(removed.allocations[0].id,other.id);
  assert.throws(()=>correctInvoiceAllocation(facts,{id:"evt_blank",allocationId:original.id,replacement:null,evidence:" \t\r\n"}),{code:"evidence_required"});assert.deepEqual(facts,before);
  const amount=attributeAmount(amountBudgetGraph(),[amountShare()],[amountFulfillment()]).facts;
  const amountBefore=structuredClone(amount);
  for(const replacement of [null,{...amountShare({netAmount:"-4500",taxAmount:"-500",grossAmount:"-5000"})},{...amountShare({owner:{kind:"project",projectId:"prj_1"},projectId:"prj_1"})}])assert.throws(()=>correctInvoiceAllocation(amount,{id:"evt_forbidden",allocationId:"al_a",replacement,evidence:"不可破坏已兑现事实"}));
  assert.deepEqual(amount,amountBefore);
  const referenced=redBudgetGraph();const referenceBefore=structuredClone(referenced);
  assert.throws(()=>correctInvoiceAllocation(referenced,{id:"evt_anchor",allocationId:"bal_1",replacement:null,evidence:"原蓝归属仍被引用"}),{code:"red_anchor_missing"});
  assert.throws(()=>correctInvoiceAllocation(referenced,{id:"evt_anchor_shrink",allocationId:"bal_1",replacement:{owner:planOwner,quantity:"5"},evidence:"原蓝不足以覆盖已有预留"}),{code:"red_budget_exceeded"});assert.deepEqual(referenced,referenceBefore);
});

for (const close of ["closeRemaining", "closeRequest"]) {
  test(`${close} 后可凭依据减量更正原归属；恢复的未执行差额不能再消费`, () => {
    let initial = bindBlue(blueQuantityGraph(), { quantity: "6" }).facts;
    ({ facts: initial } = allocateInvoiceLine(initial, {
      invoiceId: "inv_b1", lineId: "ln_inv_b1", shares: [{ id: "al_other", owner: planOwner, quantity: "2" }],
    }));
    const closure = { id: "evt_close", evidence: "确认终止未执行范围", date: "2025-07-18" };
    const facts = close === "closeRemaining"
      ? closeRequestRemaining(initial, { ...closure, requestSourceId: "rs_1" })
      : closeRequest(initial, { ...closure, requestId: "req_b1" });
    const previous = structuredClone(facts), original = facts.allocations[0];
    const correction = { id: "evt_correct", allocationId: original.id, evidence: "已执行归属复核" };
    const changed = correctInvoiceAllocation(facts, { ...correction, replacement: { owner: original.owner, quantity: "5" } });
    assert.deepEqual(changed.allocations.find(row => row.id === original.id), { ...original, quantityEffect: "5", netAmount: "5000", grossAmount: "5000" });
    assert.deepEqual(changed.allocations.find(row => row.id === "al_other"), facts.allocations.find(row => row.id === "al_other"));
    assert.deepEqual(changed.invoices, facts.invoices);
    assert.deepEqual(changed.invoiceLines, facts.invoiceLines);
    assert.deepEqual(changed.requests, facts.requests);
    assert.deepEqual(changed.requestSources, facts.requestSources);
    assert.deepEqual(changed.adjustments, [...facts.adjustments, {
      id: correction.id, type: "correctInvoice", invoiceId: original.invoiceId, evidence: correction.evidence, date: null,
    }]);
    const report = invoiceRequestRemainder(changed, "req_b1").lines[0];
    assert.equal(report.executedQuantity, "5");
    assert.equal(report.closedQuantity, close === "closeRemaining" ? "4" : "0");
    assert.equal(report.remainingQuantity, close === "closeRemaining" ? "1" : "5");
    const denied = { code: close === "closeRemaining" ? "allocation_exceeds_source" : "request_not_confirmed" };
    assert.throws(() => correctInvoiceAllocation(changed, {
      ...correction, id: "evt_increase", replacement: { owner: original.owner, quantity: "6" },
    }), denied);
    assert.throws(() => allocateInvoiceLine(changed, {
      invoiceId: original.invoiceId, lineId: original.lineId, shares: [{ id: "al_new", owner: original.owner, quantity: "1" }],
    }), denied);
    assert.throws(() => correctInvoiceAllocation(changed, {
      ...correction, id: "evt_rebind", allocationId: "al_other", replacement: { owner: original.owner, quantity: "1" },
    }), denied);
    assert.throws(() => correctInvoiceAllocation(facts, {
      ...correction, evidence: " ", replacement: { owner: original.owner, quantity: "5" },
    }), { code: "evidence_required" });
    assert.deepEqual(facts, previous);
  });
}

test("来源关闭后金额型红归属可减额但仍须覆盖已兑现范围，净额或税额增加各自拒绝", () => {
  let facts = amountBudgetGraph({ netAmount: "20000", taxAmount: "2200", grossAmount: "22200" });
  ({ facts } = attributeAmount(facts, [amountShare({ netAmount: "-5000", taxAmount: "-600", grossAmount: "-5600" })], [
    amountFulfillment({ netAmount: "4500", taxAmount: "500", grossAmount: "5000" }),
  ]));
  facts = closeRequestRemaining(facts, { id: "evt_closed", requestSourceId: "rs_a", evidence: "关闭未兑现范围" });
  const before = structuredClone(facts);
  const change = (netAmount, taxAmount, grossAmount, originalBlueAllocationId = "bal_a") => correctInvoiceAllocation(facts, {
    id: "evt_fix", allocationId: "al_a", evidence: "已归属的折让金额复核",
    replacement: { owner: requestOwner("req_a", "rs_a"), originalBlueAllocationId, netAmount, taxAmount, grossAmount },
  });
  const changed = change("-4900", "-550", "-5450");
  const corrected = changed.allocations.find(row => row.id === "al_a");
  assert.deepEqual([corrected.quantityEffect, corrected.netAmount, corrected.taxAmount, corrected.grossAmount, corrected.originalBlueAllocationId],
    ["0", "-4900", "-550", "-5450", "bal_a"]);
  assert.deepEqual(changed.adjustments.slice(0, -1), facts.adjustments);
  assert.throws(() => change("-5001", "-550", "-5551"), { code: "allocation_exceeds_source" });
  assert.throws(() => change("-4900", "-601", "-5501"), { code: "allocation_exceeds_source" });
  assert.throws(() => change("-4900", "-550", "-5450", "bal_b"), { code: "allocation_exceeds_source" });
  assert.throws(() => change("-4400", "-550", "-4950"), { code: "fulfill_exceeds_expected" });
  assert.deepEqual(facts, before);
});

test("来源关闭后红归属减量仍检验释放和新增预留之间的共桶差额", () => {
  let facts = redBudgetGraph("3000");
  const owner = requestOwner("req_r1", "rs_r1");
  ({ facts } = allocateInvoiceLine(facts, {
    invoiceId: "inv_r1", lineId: "ln_ir1", shares: [{ id: "al_r1", owner, quantity: "-6", originalBlueAllocationId: "bal_1" }],
  }));
  facts = closeRequestRemaining(facts, { id: "evt_closed", requestSourceId: "rs_r1", evidence: "关闭未退回四件" });
  const correction = { id: "evt_fix", allocationId: "al_r1", evidence: "退回归属数量复核", replacement: { owner, quantity: "-5", originalBlueAllocationId: "bal_1" } };
  assert.equal(correctInvoiceAllocation(facts, correction).allocations.find(row => row.id === "al_r1").netAmount, "-2500");
  facts = registerInvoice(facts, {
    id: "inv_r2", direction: "red", no: "R-OTHER", original: "inv_b1", sign: "magnitude",
    line: { redKind: "physicalReturn", quantity: "4", netAmount: "7000", grossAmount: "7000" },
  });
  ({ facts } = allocateInvoiceLine(facts, {
    invoiceId: "inv_r2", lineId: "ln_inv_r2", shares: [{ id: "al_r2", owner: planOwner, quantity: "-4", originalBlueAllocationId: "bal_1" }],
  }));
  assert.throws(() => correctInvoiceAllocation(facts, correction), { code: "red_budget_exceeded" });
});

test("已关闭红来源在移除执行归属后仍终止，算术余量继续参与共桶预算", () => {
  let facts = redBudgetGraph("3000", {projectId: "prj_1"});
  const redShare = {id: "al_r1", owner: requestOwner("req_r1", "rs_r1"), quantity: "-6", originalBlueAllocationId: "bal_1"};
  const execute = current => allocateInvoiceLine(current, {invoiceId: "inv_r1", lineId: "ln_ir1", shares: [redShare]});
  facts = execute(facts).facts;
  facts = closeRequestRemaining(facts, {id: "evt_close", requestSourceId: "rs_r1", evidence: "关闭余下四件"});
  const closed = facts.adjustments.at(-1);
  const removed = correctInvoiceAllocation(facts, {
    id: "evt_remove", allocationId: redShare.id, replacement: null, evidence: "复核后移除原六件内部归属",
  });
  assert.equal(invoiceRequestRemainder(removed, "req_r1").lines[0].remainingQuantity, "6");

  const scope = (id, quantity) => ({
    id, allocationId: "bal_1", evidence: "复核原蓝项目",
    replacement: {owner: planOwner, quantity, projectId: "prj_2"},
  });
  const corrected = correctInvoiceAllocation(removed, scope("evt_scope", "10"));
  assert.equal(corrected.allocations.find(row => row.id === "bal_1").projectId, "prj_2");
  assert.deepEqual(corrected.requestSources, facts.requestSources);
  assert.deepEqual(corrected.adjustments.find(row => row.id === closed.id), closed);
  assert.deepEqual(new Map(corrected.invoiceLines.map(line => [line.id, line])),
    new Map(facts.invoiceLines.map(line => [line.id, line])));
  assert.throws(() => execute(corrected), {code: "allocation_exceeds_source"});
  assert.throws(() => correctInvoiceAllocation(corrected, scope("evt_shrink", "5")), {code: "red_budget_exceeded"});
});

test("数量型红来源部分执行和关闭后仍冻结已知原蓝维度，已归属历史另行保护", () => {
  const scope = { projectId: "prj_1", packageId: "pkg_1", obligationId: "obl_1" };
  let facts = redBudgetGraph("3000", scope);
  assert.deepEqual(
    [facts.requestSources[0].projectId, facts.requestSources[0].packageId, facts.requestSources[0].obligationId],
    Object.values(scope),
  );
  ({ facts } = allocateInvoiceLine(facts, {
    invoiceId: "inv_r1", lineId: "ln_ir1",
    shares: [{ id: "al_r1", owner: requestOwner("req_r1", "rs_r1"), quantity: "-6", originalBlueAllocationId: "bal_1" }],
  }));
  facts = closeRequestQuantity(facts, { id: "evt_one", requestSourceId: "rs_r1", quantity: "1", evidence: "关闭一件" });
  const before = structuredClone(facts);
  const correct = (current, scopePatch) => correctInvoiceAllocation(current, {
    id: "evt_scope", allocationId: "bal_1", evidence: "复核原蓝归属",
    replacement: { owner: planOwner, quantity: "10", ...scope, ...scopePatch },
  });
  assert.throws(() => correct(facts, { projectId: "prj_2" }), {
    code: "red_request_anchor_scope_in_use", message: /第 1 行的来源仍有余额.*关闭.*项目/,
  });
  assert.throws(() => correct(facts, { obligationId: null }), { code: "red_request_anchor_scope_in_use" });
  const legacy = {
    ...facts, requestSources: [{ ...facts.requestSources[0], projectId: null, packageId: null, obligationId: null }],
  };
  assert.throws(() => correct(legacy, { packageId: null }), { code: "red_request_anchor_scope_in_use" });
  assert.deepEqual(facts, before);

  const closed = closeRequestRemaining(facts, { id: "evt_rest", requestSourceId: "rs_r1", evidence: "关闭余下三件" });
  assert.equal(closed.adjustments.at(-1).quantity, "3");
  assert.throws(() => correct(closed, { packageId: null }), {
    code: "red_allocation_anchor_scope_in_use", message: /已有实际红票.*包件/,
  });
  assert.deepEqual(correct(closed, {}).requestSources, before.requestSources);
});

test("金额型红来源仅余税额仍阻断原蓝更正，完整关闭后检查实际红归属", () => {
  let facts = amountBudgetGraph();
  facts = attributeAmount(facts, [amountShare({ taxAmount: "-600", grossAmount: "-9600" })], [
    amountFulfillment({ taxAmount: "600", grossAmount: "9600" }),
  ]).facts;
  const correction = {
    id: "evt_change_anchor", allocationId: "bal_a", evidence: "核对商业义务",
    replacement: { owner: planOwner, quantity: "1", obligationId: "obl_other" },
  };
  const reservation = { code: "red_request_anchor_scope_in_use", message: /商业义务/ };
  assert.throws(() => correctInvoiceAllocation(facts, correction), reservation);
  const closed = closeRequestRemaining(facts, { id: "evt_rest", requestSourceId: "rs_a", evidence: "关闭剩余税额" });
  assert.deepEqual([closed.adjustments.at(-1).netAmount, closed.adjustments.at(-1).taxAmount], ["0", "400"]);
  assert.throws(() => correctInvoiceAllocation(closed, correction), { code: "red_allocation_anchor_scope_in_use" });
});

test("原蓝先更正后新红申请拒绝旧的明确项目，并读取当前原蓝快照", () => {
  let facts = redBudgetGraph("3000", {projectId: "prj_1"});
  facts = closeRequestRemaining(facts, {id: "evt_close", requestSourceId: "rs_r1", evidence: "关闭原项目范围"});
  facts = correctInvoiceAllocation(facts, {
    id: "evt_project", allocationId: "bal_1", evidence: "复核原蓝项目",
    replacement: {owner: planOwner, quantity: "10", projectId: "prj_2"},
  });
  facts = registerRequest(facts, {id: "req_new_red", direction: "red", line: requestLine({id: "ln_new_red"})});
  const source = {id: "rs_new_red", blueAllocationId: "bal_1", quantity: "10"};
  const add = share => allocateRequestSources(facts, {requestId: "req_new_red", lineId: "ln_new_red", shares: [share]});
  assert.throws(() => add({...source, projectId: "prj_1"}), {code: "red_request_anchor_scope_mismatch"});
  assert.equal(add(source).sources[0].projectId, "prj_2");
});
