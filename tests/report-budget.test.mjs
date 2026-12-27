import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { deliveryFactsFromRows, registerDelivery } from "../plugin/src/delivery-writes.ts";
import { compareFrozenBudget } from "../plugin/src/reports-panel.ts";
import { freezeEdition, readEdition } from "../plugin/src/reports/editions.ts";
import { buildReportWorkbook } from "../plugin/src/reports/xlsx.ts";
import { buildBudgetReport, budgetScopeKey, T06_COLUMNS, rowsAsOf } from "../plugin/src/reports/budget.ts";
import { budgetMonthRange, nextBudgetMonth, nextBudgetRevision } from "../plugin/src/reports/budget-rollover.ts";
import { invoiceReadEntities, invoiceIds as id, invoiceFactsFromRows, saveInvoiceRequest, saveActualInvoice, attributeInvoice, requestAction } from "../plugin/src/invoice-writes.ts";
import { publishSchedule } from "../plugin/src/planning-writes.ts";

/** 全合成底座（交付 UI 测试同款行形状）；义务 15 件 = 计划 10（1 月）+ 5 未下达，开放指令 INS-1 10 件 @10.2215。未下达 5 件按同格单价 51.11 计入预测。 */
const row = (key, values) => ({ id: key, digest: "guard-" + key, values });
const config = (extra = {}) => ({ id: "bp1", state: "frozen", digest: "guard-bp1", versionKey: "k1", label: "月度预算", basis: "deliveryForecast", taxBasis: "exclusive", currency: "CNY", displayUnit: "major", month: "2026-01", cutoff: "2026-01-31", ...extra });
const selection = (extra = {}) => ({ from: "2026-01-01", to: "2026-01-31", asOf: "2026-01-31", dataVersion: "dv1", ...extra });
const estimate = (extra = {}) => ({ id: "be1", profile: "bp1", kind: "periodCost", scopeKey: "project:prj_a", month: "2026-01", currency: "CNY", periodMinor: "5000", unitCost: null, basis: "供应商报价", project: "prj_a", package: null, material: null, digest: "guard-be1", ...extra });
const line = (doc, order, quantity, net, extra = {}) => row(`l_${doc}_${order}`, { document: doc, order, package: "pkg_p", project: "prj_a", material: "mat_a", unit: "件", purpose: "normal", quantity, price_version: null, price_note: null, unit_price: net === null ? null : "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: net, tax_amount: net === null ? null : "0", gross_amount: net, original_line: null, ...extra });
const source = (owner, order, quantity, net, extra = {}) => row(`s_${owner}`, { owner_line: owner, order, obligation: "obl_o", plan_item: "pli_1", column_batch: null, instruction_source: null, transferred_from: null, quantity, net_amount: net, tax_amount: net === null ? null : "0", gross_amount: net, ...extra });
const document = (key, phase, no, date, extra = {}) => row(key, { phase, document_no: no, date, agreement: "agr_c", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: 0, ...extra });

function base() {
  return {
    ...Object.fromEntries(invoiceReadEntities.map((entity) => [entity, []])),
    projects: [row("prj_a", { code: "A", name: "合成项目", customer: "pty_c", category: "标准" })],
    parties: [row("pty_c", { code: "C", name: "合成客户", kind: "customer" })],
    packages: [row("pkg_p", { code: "P", project: "prj_a" })],
    materials: [row("mat_a", { code: "A", name: "配件", unit: "件" })],
    obligations: [row("obl_o", { package: "pkg_p", material: "mat_a", quantity: "15", unit: "件", source_key: "S1" })],
    agreements: [row("agr_c", { code: "C", currency: "CNY" })],
    package_agreement_bindings: [row("b1", { package: "pkg_p", agreement: "agr_c" })],
    column_batches: [],
    delivery_series: [row("s1", { package: "pkg_p", current_version: "plv_1" })],
    delivery_plan_versions: [row("plv_1", { series: "s1", version: 1 })],
    delivery_plan_logical_items: [row("lg1", { series: "s1", obligation: "obl_o" })],
    delivery_plan_items: [row("pli_1", { plan_version: "plv_1", logical_item: "lg1", obligation: "obl_o", share: 1, quantity: "10", plan_date: "2026-01-31" }), row("pli_2", { plan_version: "plv_1", logical_item: "lg1", obligation: "obl_o", share: 1, quantity: "5", plan_date: "2026-01-31" })],
    delivery_documents: [document("ins", "instruction_open", "INS-1", "2026-01-05")],
    delivery_lines: [line("ins", 1, "10", "10222")],
    delivery_sources: [source("l_ins_1", 1, "10", "10222")],
  };
}
/** 已确认交付（承接指令来源 instructionSource）。 */
function confirmed(data, key, date, quantity, net, instructionSource) {
  data.delivery_documents.push(document(key, "delivery_confirmed", key.toUpperCase(), date));
  data.delivery_lines.push(line(key, 1, quantity, net));
  data.delivery_sources.push(source(`l_${key}_1`, 1, quantity, net, { instruction_source: instructionSource }));
  return data;
}
const sales = (report, index = 0) => report.sections[0].rows[index].cells[4];
const cost = (report, index = 0) => report.sections[0].rows[index].cells[5];
const draft = (report) => report.metadata.find(([key]) => key === "draft")[1];

test("金额单位单独缺失时明细和合计均为未知，明确单位后可显示零成本", () => {
  const inputs = [estimate({ periodMinor: "0" })];
  for (const [displayUnit, expected] of [
    [null, [null, null]],
    ["major", [{ number: "153.33" }, { number: "0.00" }]],
    ["minor", [{ number: "15333" }, { number: "0" }]],
  ]) {
    const report = buildBudgetReport(base(), selection(), config({ state: "draft", displayUnit }), inputs);
    assert.equal(draft(report), "true");
    assert.equal(report.issues.some(issue => issue.includes("displayUnit")), displayUnit === null);
    const section = report.sections[0];
    assert.deepEqual(section.rows[0].cells.slice(4, 6), expected);
    assert.deepEqual(section.totals[0].cells.slice(4, 6), expected);
  }
});

test("预算保留已填写的项目类型，未选类型沿用报表空值", () => {
  const data = base();
  for (const category of ["标准", null]) {
    data.projects[0].values.category = category;
    const report = buildBudgetReport(data, selection(), config(), [estimate()]);
    assert.equal(report.sections[0].rows[0].cells[1], category);
  }
});

test("T06 口径未确认只出含缺项草稿：金额 null 非 0，不猜默认；损坏输入抛错", () => {
  const report = buildBudgetReport(base(), selection(), config({ basis: null, taxBasis: null, currency: null, displayUnit: null, month: null }), []);
  assert.equal(report.template, "T06");
  assert.deepEqual(report.sections[0].columns, [...T06_COLUMNS]);
  assert.equal(draft(report), "true");
  assert.deepEqual(report.sections[0].rows[0].cells.slice(4, 6), [null, null]);
  assert.deepEqual(report.sections[0].totals[0].cells.slice(4, 6), [null, null]);
  assert.ok(report.issues.some((issue) => issue.includes("config_unconfirmed")));
  // 未确认截止日 = 草稿且金额未知（不能把当前余额当成截止日余额）
  const noCutoff = buildBudgetReport(base(), selection(), config({ cutoff: null }), [estimate()]);
  assert.equal(sales(noCutoff), null);
  assert.equal(cost(noCutoff), null);
  assert.ok(noCutoff.issues.some((issue) => issue.includes("cutoff")));
  // 未保存配置（state 非 frozen 或无宿主摘要）明确标草稿，金额仍按声明口径计算
  const unsaved = buildBudgetReport(base(), selection(), config({ state: "draft" }), [estimate()]);
  assert.equal(sales(unsaved).number, "153.33");
  assert.ok(unsaved.issues.some((issue) => issue.includes("profile_unsaved")));
  assert.equal(unsaved.metadata.find(([key]) => key === "profileSaved")[1], "false");
  const noDigest = buildBudgetReport(base(), selection(), config({ digest: null }), []);
  assert.ok(noDigest.issues.some((issue) => issue.includes("profile_unsaved")));
  assert.ok(!noDigest.sections[0].rows[0].sources.some((item) => item.entity === "budget_profiles"));
  assert.throws(() => buildBudgetReport(base(), selection(), config({ month: "2026-13" }), []), { code: "budget_month" });
  assert.throws(() => buildBudgetReport(base(), selection(), config(), [estimate({ scopeKey: "project:other" })]), { code: "budget_scope" });
  assert.throws(() => buildBudgetReport(base(), selection(), config(), [estimate({ unitCost: "2.5" })]), { code: "budget_estimate" });
  assert.equal(budgetScopeKey({ kind: "packageMaterial", project: "p", package: "k", material: "m" }), "material:p/k/m");
});

test("交付预测：实际按事实日归原月 + 开放指令剩余，计划/指令/实际同格只计一次，来源可追溯", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  const report = buildBudgetReport(data, selection(), config(), [estimate()]);
  const first = report.sections[0].rows[0];
  // 实际 40.89 + 剩余 (102.22 − round(102.22×4/10)=40.89) = 61.33 → 合计恰为计划 102.22，只计一次；再加未下达 5 × 10.2215 = 51.11。
  assert.equal(sales(report).number, "153.33");
  assert.equal(cost(report).number, "50.00");
  assert.match(first.cells[6], /计划未下达 5 件（按此义务已批准单价计入预测/);
  assert.deepEqual(first.cells.slice(0, 4), [{ number: "1" }, "标准", "C · 合成客户", "A 合成项目"]);
  assert.deepEqual(report.sections[0].totals[0].cells.slice(4, 6), [{ number: "153.33" }, { number: "50.00" }]);
  const entities = new Set(first.sources.map((item) => item.entity));
  assert.ok(["projects", "parties", "budget_profiles", "delivery_documents", "delivery_lines", "delivery_sources", "delivery_plan_items", "budget_estimates"].every((entity) => entities.has(entity)));
  assert.ok(first.sources.every((item) => item.digest === "guard-" + item.id));
  assert.equal(draft(report), "false");
  assert.equal(report.issues.length, 0);
});

test("改期只承接剩余：已执行 4 留在原月实际，余量 6 随承接指令归计划月，不重复", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  data.delivery_documents[0].values.phase = "instruction_transferred";
  data.delivery_documents[0].values.transferred_to = "ins2";
  data.delivery_documents.push(document("ins2", "instruction_open", "INS-2", "2026-02-05"));
  data.delivery_lines.push(line("ins2", 1, "6", "6133"));
  data.delivery_sources.push(source("l_ins2_1", 1, "6", "6133", { transferred_from: "s_l_ins_1" }));
  data.delivery_plan_items[0].values.plan_date = "2026-02-28";
  const jan = buildBudgetReport(data, selection(), config(), []);
  assert.equal(sales(jan).number, "92.00"); // 1 月实际 40.89 + 未下达 51.11；余量 6 已随承接指令归计划月 2 月
  assert.doesNotMatch(jan.sections[0].rows[0].cells[6], /计划未下达 15/);
  const feb = buildBudgetReport(data, selection({ from: "2026-02-01", to: "2026-02-28", asOf: "2026-02-28" }), config({ month: "2026-02", cutoff: "2026-02-28" }), []);
  assert.equal(sales(feb).number, "61.33");
});
test("售价不驱动成本：unitCost 计数取同格数量（含开放剩余）；缺金额的交付行被读投影拒绝而非变 null", () => {
  const data = base();
  const report = buildBudgetReport(data, selection(), config({ basis: "manualEstimate" }), [estimate({ kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null, unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" })]);
  assert.equal(sales(report), null);
  assert.equal(cost(report).number, "37.50"); // 计数 15 = 开放剩余 10 + 未下达 5
  assert.ok(report.issues.some((issue) => issue.includes("sales_basis_missing")));
  for (const item of [data.delivery_lines[0], data.delivery_sources[0]]) for (const key of ["net_amount", "tax_amount", "gross_amount"]) item.values[key] = null;
  assert.throws(() => buildBudgetReport(data, selection(), config(), []), { code: "amount_missing" });
});

test("成本依据互斥：unitCost×同格交付计数与 periodCost 不同时成立；缺依据/缺计数 = null", () => {
  const unit = estimate({ id: "be_u", kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null, unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" });
  const period = estimate({ id: "be_p", basis: null });
  const data = base();
  const onlyUnit = buildBudgetReport(data, selection(), config(), [unit]);
  assert.equal(cost(onlyUnit).number, "37.50");
  assert.equal(sales(onlyUnit).number, "153.33");
  assert.match(onlyUnit.sections[0].rows[0].cells[6], /包件物料成本单价 × 同格交付计数/);
  const both = buildBudgetReport(data, selection(), config(), [unit, { ...period, basis: "报价单" }]);
  assert.equal(cost(both), null);
  assert.ok(both.issues.some((issue) => issue.includes("cost_basis_conflict")));
  const noBasis = buildBudgetReport(data, selection(), config(), [{ ...period, basis: " " }]);
  assert.equal(cost(noBasis), null);
  assert.ok(noBasis.issues.some((issue) => issue.includes("cost_basis_missing")));
  assert.equal(cost(buildBudgetReport(data, selection(), config(), [])), null);
  const march = buildBudgetReport(data, selection({ from: "2026-03-01", to: "2026-03-31", asOf: "2026-03-31" }), config({ month: "2026-03", cutoff: "2026-03-31" }), [{ ...unit, month: "2026-03" }]);
  assert.equal(cost(march), null);
  assert.equal(sales(march), null);
  assert.ok(march.issues.some((issue) => issue.includes("cost_count_missing")));
});

test("人工估价：同范围多条不累计（冲突置未知），宽范围覆盖窄范围，不同范围求和", () => {
  const manual = (extra) => estimate({ kind: "periodSales", periodMinor: "10000", unitCost: null, basis: null, ...extra });
  const run = (inputs) => buildBudgetReport(base(), selection(), config({ basis: "manualEstimate" }), inputs);
  assert.equal(sales(run([manual({})])).number, "100.00");
  const dup = run([manual({ id: "a" }), manual({ id: "b", periodMinor: "20000" })]);
  assert.equal(sales(dup), null);
  assert.ok(dup.issues.some((issue) => issue.includes("estimate_scope_conflict")));
  const nested = run([manual({ id: "wide" }), manual({ id: "narrow", scopeKey: "package:prj_a/pkg_p", package: "pkg_p", periodMinor: "99999" })]);
  assert.equal(sales(nested).number, "100.00");
  assert.ok(nested.issues.some((issue) => issue.includes("estimate_scope_superseded")));
  assert.ok(nested.sections[0].rows[0].sources.some((item) => item.entity === "budget_estimates" && item.id === "wide"));
  const two = base();
  two.projects.push(row("prj_b", { code: "B", name: "乙" }));
  const report = buildBudgetReport(two, selection(), config({ basis: "manualEstimate" }), [manual({}), manual({ id: "other", scopeKey: "project:prj_b", project: "prj_b", periodMinor: "7000" })]);
  assert.deepEqual(report.sections[0].rows.map((item) => item.cells[4]), [{ number: "100.00" }, { number: "70.00" }]);
  assert.deepEqual(report.sections[0].totals[0].cells[4], { number: "170.00" });
});

test("选择过滤只筛归属不改编码链数学；币种不同不换算记缺项；minor 单位原样输出", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  assert.equal(sales(buildBudgetReport(data, selection({ deliveryDocumentIds: ["dlv"] }), config(), [])).number, "40.89");
  assert.equal(sales(buildBudgetReport(data, selection({ deliveryKind: "instruction" }), config(), [])).number, "61.33");
  assert.equal(sales(buildBudgetReport(data, selection({ agreementId: "agr_c" }), config(), [])).number, "153.33");
  assert.deepEqual(sales(buildBudgetReport(data, selection(), config({ displayUnit: "minor" }), [])), { number: "15333" });
  // 独立 USD 交付（不挂指令源）：与指令币种不一致的行会被读投影拒绝，所以用独立行验证不换算。
  const usd = base();
  usd.delivery_lines.push(line("dlv", 1, "1", "1022", { document: "dlv", currency: "USD" }));
  usd.delivery_sources.push(source("l_dlv_1", 1, "1", "1022", { plan_item: null }));
  usd.delivery_documents.push(document("dlv", "delivery_confirmed", "DLV", "2026-01-20"));
  const mixed = buildBudgetReport(usd, selection(), config(), []);
  assert.equal(sales(mixed).number, "153.33");
  assert.ok(mixed.issues.some((issue) => issue.includes("currency_mismatch")));
  assert.equal(draft(mixed), "true");
  const none = buildBudgetReport(data, selection({ packageId: "pkg_none" }), config(), []);
  assert.deepEqual(none.sections[0].rows, []);
  assert.ok(none.issues.some((issue) => issue.includes("projects_missing")));
  const outside = buildBudgetReport(data, selection(), config({ month: "2026-05" }), []);
  assert.ok(outside.issues.some((issue) => issue.includes("month_outside_selection")));
});
const requestLine = (extra = {}) => ({ id: id.requestLine("new"), order: 1, basis: "quantity", quantity: "10", expectedNetAmount: "10000", expectedTaxAmount: "0", expectedGrossAmount: "10000", currency: "CNY", materialId: id.material("mat_a"), customerMaterialCode: "C-A", materialName: "物料", materialUnit: "件", priceSnapshot: { taxBasis: "exclusive", unitPrice: "10", inclusiveUnitPrice: null, taxRate: "0" }, ...extra });
const invoiceLine = (extra = {}) => ({ id: id.actualLine("new"), order: 1, faceName: "票面物料", faceSpec: null, faceUnit: "件", materialId: null, redKind: null, quantity: "10", unitPrice: null, taxRate: null, netAmount: "10000", taxAmount: "-0", grossAmount: "10000", ...extra });
const actual = (extra = {}) => ({ id: id.invoice("new"), direction: "blue", invoiceNo: "B1", invoiceCode: null, date: "2026-01-15", currency: "CNY", signConvention: "signed", lines: [invoiceLine()], ...extra });
/** 与 invoice-writes 测试同款的内存应用器：只检验序列化往返，不是宿主实现。 */
function apply(data, write) {
  const next = structuredClone(data), newIds = {}; let n = Object.values(data).flat().length;
  for (const op of write.plan.operations) if (op.kind === "create") (newIds[op.entity] ??= {})[op.tempId] = "record_" + (++n);
  const decode = (value) => value && typeof value === "object" && !Array.isArray(value) && "tempId" in value ? newIds[value.entity][value.tempId] : value;
  for (const op of write.plan.operations) {
    if (op.kind === "create") next[op.entity].push(row(newIds[op.entity][op.tempId], Object.fromEntries(Object.entries(op.values).map(([k, v]) => [k, decode(v)]))));
    if (op.kind === "update") Object.assign(next[op.entity].find((item) => item.id === op.recordId).values, Object.fromEntries(Object.entries(op.values).map(([k, v]) => [k, decode(v)])));
    if (op.kind === "delete") next[op.entity] = next[op.entity].filter((item) => item.id !== op.recordId);
  }
  return { data: next, receipt: { status: "applied", newIds } };
}
function withRequest(data, extra = {}) {
  const { obligation = "obl_o", shareQuantity = "10", line: lineExtra = {}, share, shares, ...rest } = extra;
  const input = { id: "req_new", direction: "blue", requestNo: "REQ", date: "2026-01-01", currency: "CNY", agreementId: id.agreement("agr_c"), status: "confirmed", lines: [requestLine(lineExtra)], ...rest };
  const saved = apply(data, saveInvoiceRequest(data, invoiceFactsFromRows(data), input, [{ requestId: input.id, lineId: input.lines[0].id, shares: shares ?? [{ id: "rs_one", source: share ?? { kind: "obligation", obligationId: id.obligation(obligation) }, quantity: shareQuantity }] }])).data;
  const stored = invoiceFactsFromRows(saved);
  const request = stored.requests.find((item) => item.requestNo === input.requestNo);
  return { data: saved, requestId: request.id, sourceId: stored.requestSources.find((item) => request.lineIds.includes(item.requestLineId)).id };
}
function issueBlue(data, source, quantity, net, extra = {}) {
  const write = saveActualInvoice(data, invoiceFactsFromRows(data), actual({ ...extra, lines: [invoiceLine({ quantity, netAmount: net, grossAmount: net })] }));
  const saved = apply(data, write).data;
  const stored = invoiceFactsFromRows(saved);
  const blue = stored.invoices[stored.invoices.length - 1];
  return { data: apply(saved, attributeInvoice(saved, stored, { invoiceId: blue.id, lineId: blue.lineIds[0], shares: [{ id: "ial_" + blue.id, owner: { kind: "requestSource", requestId: source.requestId, requestSourceId: source.sourceId }, quantity }] })).data, blue };
}
function issueRed(data, blue, line, extra = {}) {
  const facts = invoiceFactsFromRows(data);
  const red = actual({ invoiceNo: "R", ...extra, id: id.invoice("red"), direction: "red", originalInvoiceId: blue.id, lines: [line] });
  const raw = apply(data, saveActualInvoice(data, facts, red)).data;
  const stored = invoiceFactsFromRows(raw);
  const saved = stored.invoices.find(item => item.direction === "red" && item.invoiceNo === red.invoiceNo);
  const anchor = stored.allocations.find(item => item.invoiceId === blue.id);
  const amountOnly = line.redKind === "priceDiscount" || line.quantity === "0";
  return apply(raw, attributeInvoice(raw, stored, { invoiceId: saved.id, lineId: saved.lineIds[0], shares: [{
    id: "ial_red", owner: { kind: "obligation", obligationId: id.obligation("obl_o") }, quantity: amountOnly ? "0" : line.quantity,
    ...(amountOnly ? { netAmount: line.netAmount, taxAmount: line.taxAmount, grossAmount: line.grossAmount } : {}),
    originalBlueAllocationId: anchor.id,
  }] })).data;
}
const invoiceConfig = (extra = {}) => config({ basis: "invoiceForecast", ...extra });
/** 有效开票计划：obl_o 15 件排在本月（可按需改期/清期）。 */
const invoicePlanRows = () => ({ invoice_series: [row("is1", { current_version: "iplv_1" })], invoice_plan_versions: [row("iplv_1", { series: "is1", version: 1 })], invoice_plan_items: [row("ipli_1", { plan_version: "iplv_1", obligation: "obl_o", quantity: "15", plan_date: "2026-01-31" })] });
/** P1-B 底座：包件 pkg_p 已改派到项目 B；本月两行已确认交付分别封存项目快照 A（10 件 102.22）与 B（2 件 20.44），计划 12 件恰好承接。 */
function reassigned() {
  const data = base();
  data.projects.push(row("prj_b", { code: "B", name: "合成项目乙", customer: "pty_c", category: "标准" }));
  data.packages[0].values.project = "prj_b";
  data.obligations[0].values.quantity = "12";
  data.delivery_plan_items[0].values.quantity = "10";
  data.delivery_plan_items[1].values.quantity = "2";
  data.delivery_documents = [document("dlv", "delivery_confirmed", "DLV", "2026-01-20")];
  data.delivery_lines = [line("dlv", 1, "10", "10222", { project: "prj_a" }), line("dlv", 2, "2", "2044", { project: "prj_b" })];
  data.delivery_sources = [source("l_dlv_1", 1, "10", "10222", { plan_item: "pli_1" }), source("l_dlv_2", 1, "2", "2044", { plan_item: "pli_2" })];
  return data;
}
const estimateB = (extra = {}) => estimate({ id: "be_b", scopeKey: "package:prj_b/pkg_p", project: "prj_b", package: "pkg_p", ...extra });

test("开票预测：申请剩余归申请月，实际按归属只计一次；未归属金额记缺项不入格", () => {
  const sourced = withRequest(base());
  const open = buildBudgetReport(sourced.data, selection(), invoiceConfig(), []);
  assert.equal(sales(open).number, "100.00");
  const entities = new Set(open.sections[0].rows[0].sources.map((item) => item.entity));
  assert.ok(["invoice_requests", "invoice_request_lines", "invoice_request_sources"].every((entity) => entities.has(entity)));
  const partial = issueBlue(sourced.data, sourced, "4", "4000");
  assert.equal(sales(buildBudgetReport(partial.data, selection(), invoiceConfig(), [])).number, "100.00");
  assert.equal(sales(buildBudgetReport(issueBlue(sourced.data, sourced, "10", "10000").data, selection(), invoiceConfig(), [])).number, "100.00");
  const facts = invoiceFactsFromRows(sourced.data);
  const loose = apply(sourced.data, saveActualInvoice(sourced.data, facts, actual())).data;
  const unattributed = buildBudgetReport(loose, selection(), invoiceConfig(), []);
  assert.equal(sales(unattributed).number, "100.00");
  assert.ok(unattributed.issues.some((issue) => issue.includes("invoice_unattributed")));
  assert.equal(draft(unattributed), "true");
});

test("红票永久折让（priceDiscount）：红票月负向、原月实际不回补预测；红冲重开（physicalReturn）各归其月", () => {
  const sourced = withRequest(base());
  const first = issueBlue(sourced.data, sourced, "10", "10000");
  const discount = issueRed(first.data, first.blue, invoiceLine({ id: id.actualLine("red"), redKind: "priceDiscount", quantity: "0", netAmount: "-1000", taxAmount: "-0", grossAmount: "-1000" }), { date: "2026-02-10" });
  assert.equal(sales(buildBudgetReport(discount, selection(), invoiceConfig(), [])).number, "100.00");
  const feb = buildBudgetReport(discount, selection({ from: "2026-02-01", to: "2026-02-28", asOf: "2026-02-28" }), invoiceConfig({ month: "2026-02", cutoff: "2026-02-28" }), []);
  assert.equal(sales(feb).number, "-10.00");
  assert.ok(feb.sections[0].rows[0].sources.some((item) => item.entity === "actual_invoices" && !item.id.startsWith("inv_")));
  const returned = issueRed(first.data, first.blue, invoiceLine({ id: id.actualLine("red"), redKind: "physicalReturn", quantity: "-10", netAmount: "-10000", taxAmount: "-0", grossAmount: "-10000" }), { date: "2026-01-20" });
  const afterReturn = buildBudgetReport(returned, selection(), invoiceConfig(), []);
  assert.equal(sales(afterReturn).number, "0.00"); // 红冲 100 − 蓝 100；申请剩余不回补（蓝不被红票倒扣，数量回补只在交付侧）
  // 重开必须挂新申请（原申请已执行完，领域拒绝 E+C>Q）：新申请剩余归 3 月，重开后仍只计一次。
  const second = withRequest(returned, { requestNo: "REQ2", date: "2026-03-01" });
  const marchConfig = invoiceConfig({ month: "2026-03", cutoff: "2026-03-31" }), marchSelection = selection({ from: "2026-03-01", to: "2026-03-31", asOf: "2026-03-31" });
  assert.equal(sales(buildBudgetReport(second.data, marchSelection, marchConfig, [])).number, "100.00");
  const reissued = issueBlue(second.data, second, "10", "10000", { date: "2026-03-05", invoiceNo: "B2" });
  assert.equal(sales(buildBudgetReport(reissued.data, selection(), invoiceConfig(), [])).number, "0.00");
  assert.equal(sales(buildBudgetReport(reissued.data, marchSelection, marchConfig, [])).number, "100.00");
});

test("截止日重建（交付链）：截止后的执行/关闭/调拨不减少历史剩余；无日期关闭被读投影拒绝", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  const late = confirmed(structuredClone(data), "dlv2", "2026-02-10", "6", "6133", "s_l_ins_1");
  const janLate = buildBudgetReport(late, selection(), config(), []);
  assert.equal(sales(janLate).number, "153.33"); // 1 月 31 日视角：余量 6 仍在（实际 40.89 + 剩余 61.33 + 未下达 51.11）
  assert.ok(!janLate.sections[0].rows[0].sources.some((item) => item.id === "dlv2"));
  const febSelection = selection({ from: "2026-02-01", to: "2026-02-28", asOf: "2026-02-28" });
  assert.equal(sales(buildBudgetReport(late, febSelection, config({ month: "2026-02", cutoff: "2026-02-28" }), [])).number, "61.33");
  // 截止后关闭：1 月视角仍开放；截止前关闭：剩余不再预测
  const closedLate = structuredClone(data); closedLate.delivery_documents[0].values = { ...closedLate.delivery_documents[0].values, phase: "instruction_closed", closed_date: "2026-02-15", closed_reason: "合成" };
  assert.equal(sales(buildBudgetReport(closedLate, selection(), config(), [])).number, "153.33");
  // 关闭后（reservation 规则）：未执行量不再作为开放剩余预测，而是回到稳定桶的“计划未下达”（P 15 − E 4 = 11 @10.2215 = 112.44）
  const closedView = buildBudgetReport(closedLate, selection({ asOf: "2026-02-28", to: "2026-02-28" }), config({ cutoff: "2026-02-28" }), []);
  assert.equal(sales(closedView).number, "153.33");
  assert.match(closedView.sections[0].rows[0].cells[6], /计划未下达 11/);
  const closedEarly = structuredClone(data); closedEarly.delivery_documents[0].values = { ...closedEarly.delivery_documents[0].values, phase: "instruction_closed", closed_date: "2026-01-15", closed_reason: "合成" };
  const earlyView = buildBudgetReport(closedEarly, selection(), config(), []);
  assert.equal(sales(earlyView).number, "153.33"); // 截止前已关闭：同上
  assert.match(earlyView.sections[0].rows[0].cells[6], /计划未下达 11/);
  // 无日期关闭无法定位截止日前后：读投影直接拒绝（delivery_close_fields），不会得到看似完整的值
  const undated = structuredClone(data); undated.delivery_documents[0].values = { ...undated.delivery_documents[0].values, phase: "instruction_closed", closed_date: null };
  assert.throws(() => buildBudgetReport(undated, selection(), config(), []), { code: "delivery_close_fields" });
  // 截止后调拨：原指令在 1 月视角仍开放（不因 2 月承接而丢失余量），不重复计
  const moved = structuredClone(data);
  moved.delivery_documents[0].values = { ...moved.delivery_documents[0].values, phase: "instruction_transferred", transferred_to: "ins2" };
  moved.delivery_documents.push(document("ins2", "instruction_open", "INS-2", "2026-02-05"));
  moved.delivery_lines.push(line("ins2", 1, "6", "6133"));
  moved.delivery_sources.push(source("l_ins2_1", 1, "6", "6133", { transferred_from: "s_l_ins_1" }));
  assert.equal(sales(buildBudgetReport(moved, selection(), config(), [])).number, "153.33");
  assert.equal(sales(buildBudgetReport(moved, selection({ asOf: "2026-02-28", to: "2026-02-28" }), config({ cutoff: "2026-02-28" }), [])).number, "153.33");
  assert.equal(sales(buildBudgetReport(moved, febSelection, config({ month: "2026-02", cutoff: "2026-02-28" }), [])), null); // 承接余量归计划月 1 月，不漂到 2 月
});

test("截止日重建（开票链）：截止后开票不减少历史剩余；已取消申请 → 未知；cutoff 与 asOf 不同 → 冲突", () => {
  const sourced = withRequest(base());
  const late = issueBlue(sourced.data, sourced, "10", "10000", { date: "2026-02-10" });
  assert.equal(sales(buildBudgetReport(late.data, selection(), invoiceConfig(), [])).number, "100.00");
  // 2 月视角回看 1 月：申请已执行完、票据在 2 月，1 月无任何事实 → 未知而非 0
  assert.equal(sales(buildBudgetReport(late.data, selection({ asOf: "2026-02-28", to: "2026-02-28" }), invoiceConfig({ cutoff: "2026-02-28" }), [])), null);
  const feb = buildBudgetReport(late.data, selection({ from: "2026-02-01", to: "2026-02-28", asOf: "2026-02-28" }), invoiceConfig({ month: "2026-02", cutoff: "2026-02-28" }), []);
  assert.equal(sales(feb).number, "100.00");
  const conflict = buildBudgetReport(late.data, selection({ asOf: "2026-01-30" }), invoiceConfig(), []);
  assert.equal(sales(conflict), null);
  assert.ok(conflict.issues.some((issue) => issue.includes("cutoff_conflict")));
  const cancelled = structuredClone(sourced.data);
  cancelled.invoice_requests[0].values.status = "cancelled";
  const unknown = buildBudgetReport(cancelled, selection(), invoiceConfig(), []);
  assert.equal(sales(unknown), null);
  assert.ok(unknown.issues.some((issue) => issue.includes("asof_unrebuildable")));
});

test("开票链纳入有效计划未被申请占用部分：按同物料申请价快照单一单价计价；无快照 → 未知", () => {
  const sourced = withRequest(base());
  Object.assign(sourced.data, {
    invoice_series: [row("is1", { current_version: "iplv_1" })],
    invoice_plan_versions: [row("iplv_1", { series: "is1", version: 1 })],
    invoice_plan_items: [row("ipli_1", { plan_version: "iplv_1", obligation: "obl_o", quantity: "15", plan_date: "2026-01-31" })],
  });
  const report = buildBudgetReport(sourced.data, selection(), invoiceConfig(), []);
  assert.equal(sales(report).number, "150.00"); // 申请剩余 100 + 未申请 5 × 快照单价 10
  assert.match(report.sections[0].rows[0].cells[6], /开票预测 = 实际 \+ 开放剩余；计划未被申请占用 5/);
  assert.ok(report.sections[0].rows[0].sources.some((item) => item.entity === "invoice_plan_items" && item.id === "ipli_1" && item.digest === "guard-ipli_1"));
  // 被申请完全占用的计划项不重复计；无同物料快照的未占用部分 → 未知
  sourced.data.obligations.push(row("obl_b", { package: "pkg_p", material: "mat_b", quantity: "5", unit: "件", source_key: "S2" }));
  sourced.data.materials.push(row("mat_b", { code: "B", name: "乙料", unit: "件" }));
  sourced.data.invoice_plan_items.push(row("ipli_2", { plan_version: "iplv_1", obligation: "obl_b", quantity: "5", plan_date: "2026-01-31" }));
  const noPrice = buildBudgetReport(sourced.data, selection(), invoiceConfig(), []);
  assert.equal(sales(noPrice), null);
  assert.ok(noPrice.issues.some((issue) => issue.includes("price_unavailable")));
});

test("未保存手填：明确草稿且不列为来源；来源只含真实宿主摘要", () => {
  const manual = estimate({ kind: "periodSales", periodMinor: "10000", unitCost: null, basis: null, digest: null });
  const cfg = config({ basis: "manualEstimate" });
  const unsaved = buildBudgetReport(base(), selection(), cfg, [manual]);
  assert.equal(sales(unsaved).number, "100.00");
  assert.equal(draft(unsaved), "true");
  assert.ok(unsaved.issues.some((issue) => issue.includes("estimate_unsaved")));
  assert.ok(!unsaved.sections[0].rows[0].sources.some((item) => item.entity === "budget_estimates"));
  const saved = buildBudgetReport(base(), selection(), cfg, [{ ...manual, digest: "guard-real" }, estimate({ id: "c1", digest: "guard-c1" })]);
  assert.deepEqual(saved.sections[0].rows[0].sources.filter((item) => item.entity === "budget_estimates" && item.id === "be1"), [{ entity: "budget_estimates", id: "be1", digest: "guard-real" }]);
  assert.equal(draft(saved), "false");
  for (const bad of ['"conflict"', '"manual"', '"input"']) assert.ok(!JSON.stringify(saved).includes(bad));
});

test("成本按不相交范围分别成立：包 A unitCost + 包 B periodCost 求和；仅重叠范围冲突；宽范围覆盖不累计", () => {
  const data = base();
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }));
  const unit = estimate({ id: "u", kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null, unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" });
  const other = estimate({ id: "q", scopeKey: "package:prj_a/pkg_q", package: "pkg_q", periodMinor: "2000", basis: "报价" });
  const separate = buildBudgetReport(data, selection(), config(), [unit, other]);
  assert.equal(cost(separate).number, "57.50");
  assert.match(separate.sections[0].rows[0].cells[6], /同格交付计数 \+ 其他范围期间成本预计/);
  const wide = estimate({ id: "w", scopeKey: "package:prj_a/pkg_p", package: "pkg_p", periodMinor: "9000", basis: "报价" });
  const overlap = buildBudgetReport(data, selection(), config(), [unit, other, wide]);
  assert.equal(cost(overlap), null);
  assert.ok(overlap.issues.some((issue) => issue.includes("cost_basis_conflict") && issue.includes("pkg_p")));
  const covered = buildBudgetReport(data, selection(), config(), [estimate({ id: "proj", periodMinor: "8000" }), other]);
  assert.equal(cost(covered).number, "80.00");
  assert.ok(covered.issues.some((issue) => issue.includes("cost_scope_superseded")));
});

test("按包筛选不带项目全额预计：项目级手填只在不筛包时生效，筛包时只用包级/物料级", () => {
  const wide = estimate({ kind: "periodSales", periodMinor: "10000", unitCost: null, basis: null });
  const narrow = { ...wide, id: "n", scopeKey: "package:prj_a/pkg_p", package: "pkg_p", periodMinor: "2000" };
  const cfg = config({ basis: "manualEstimate" });
  assert.equal(sales(buildBudgetReport(base(), selection(), cfg, [wide, narrow])).number, "100.00");
  const filtered = buildBudgetReport(base(), selection({ packageId: "pkg_p" }), cfg, [wide, narrow]);
  assert.equal(sales(filtered).number, "20.00");
  assert.ok(!filtered.sections[0].rows[0].sources.some((item) => item.id === "be1"));
  const only = buildBudgetReport(base(), selection({ packageId: "pkg_p" }), cfg, [wide]);
  assert.equal(sales(only), null);
  assert.ok(only.issues.some((issue) => issue.includes("sales_basis_missing")));
});

test("计划未下达计价：同格单一单价才计；多单价歧义 → 未知；按单据筛选时未下达只留备注不计金额", () => {
  const data = base();
  data.delivery_plan_items.push(row("pli_3", { plan_version: "plv_1", logical_item: "lg1", obligation: "obl_o", share: 1, quantity: "3", plan_date: "2026-02-28" }));
  data.obligations[0].values.quantity = "18";
  data.delivery_documents.push(document("ins3", "instruction_open", "INS-3", "2026-01-06"));
  data.delivery_lines.push(line("ins3", 1, "2", "2500", { unit_price: "12.5" }));
  data.delivery_sources.push(source("l_ins3_1", 1, "2", "2500", { plan_item: "pli_3" }));
  const ambiguous = buildBudgetReport(data, selection(), config(), []);
  assert.equal(sales(ambiguous), null);
  assert.ok(ambiguous.issues.some((issue) => issue.includes("price_ambiguous")));
  const filtered = buildBudgetReport(data, selection({ deliveryDocumentIds: ["ins"] }), config(), []);
  assert.equal(sales(filtered).number, "102.22");
  assert.match(filtered.sections[0].rows[0].cells[6], /计划未下达 5/);
  assert.ok(!filtered.sections[0].rows[0].sources.some((item) => item.id === "l_ins3_1")); // 未下达不计金额 → 不带计价来源行
});

test("跨包件同料不同价：未下达/未申请部分只采纳此义务已批准价格，不挪用他包价格；缺价保持未知", () => {
  // 交付链：obl_o（pkg_p/mat_a）@10.2215，obl_q（pkg_q/mat_a）@20；两义务各有未下达部分
  const data = base();
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }));
  data.obligations.push(row("obl_q", { package: "pkg_q", material: "mat_a", quantity: "5", unit: "件", source_key: "S2" }));
  data.delivery_series.push(row("s2", { package: "pkg_q", current_version: "plv_2" }));
  data.delivery_plan_versions.push(row("plv_2", { series: "s2", version: 1 }));
  data.delivery_plan_logical_items.push(row("lg2", { series: "s2", obligation: "obl_q" }));
  data.delivery_plan_items.push(row("pli_4", { plan_version: "plv_2", logical_item: "lg2", obligation: "obl_q", share: 1, quantity: "3", plan_date: "2026-01-31" }), row("pli_5", { plan_version: "plv_2", logical_item: "lg2", obligation: "obl_q", share: 1, quantity: "2", plan_date: "2026-01-31" }));
  data.delivery_documents.push(document("insq", "instruction_open", "INS-Q", "2026-01-06"));
  data.delivery_lines.push(line("insq", 1, "3", "6000", { unit_price: "20", package: "pkg_q" }));
  data.delivery_sources.push(source("l_insq_1", 1, "3", "6000", { plan_item: "pli_4", obligation: "obl_q" }));
  const report = buildBudgetReport(data, selection(), config(), []);
  assert.equal(report.issues.filter((issue) => !issue.includes("cost_basis_missing")).length, 0, JSON.stringify(report.issues)); // 仅缺成本依据（本用例不给成本）
  assert.equal(sales(report).number, "253.33"); // 102.22 + 51.11（obl_o 未下达 5 @10.2215）+ 60.00（INS-Q 剩余 3 @20）+ 40.00（obl_q 未下达 2 @20）
  assert.equal(sales(buildBudgetReport(data, selection({ packageId: "pkg_q" }), config(), [])).number, "100.00");
  assert.equal(sales(buildBudgetReport(data, selection({ packageId: "pkg_p" }), config(), [])).number, "153.33");
  // 开票链：obl_o 申请 @10、obl_q 申请 @20；未申请部分各按自身义务快照，不因同料多价判歧义
  const plan = { invoice_series: [row("is1", { current_version: "iplv_1" })], invoice_plan_versions: [row("iplv_1", { series: "is1", version: 1 })] };
  let invoiced = withRequest({ ...data, ...plan });
  invoiced = withRequest(invoiced.data, { requestNo: "REQ2", obligation: "obl_q", shareQuantity: "1", line: { quantity: "1", expectedNetAmount: "2000", expectedGrossAmount: "2000", priceSnapshot: { taxBasis: "exclusive", unitPrice: "20", inclusiveUnitPrice: null, taxRate: "0" } } });
  invoiced.data.invoice_plan_items.push(row("ipli_1", { plan_version: "iplv_1", obligation: "obl_o", quantity: "15", plan_date: "2026-01-31" }), row("ipli_2", { plan_version: "iplv_1", obligation: "obl_q", quantity: "5", plan_date: "2026-01-31" }));
  const invoiceReport = buildBudgetReport(invoiced.data, selection(), invoiceConfig(), []);
  assert.equal(sales(invoiceReport).number, "250.00"); // obl_o：100 + 50；obl_q：20 + 4×20
  // 缺价义务（无任何申请/指令）保持未知，而非借用同料他义务价格
  invoiced.data.obligations.push(row("obl_z", { package: "pkg_q", material: "mat_a", quantity: "1", unit: "件", source_key: "S3" }));
  invoiced.data.invoice_plan_items.push(row("ipli_3", { plan_version: "iplv_1", obligation: "obl_z", quantity: "1", plan_date: "2026-01-31" }));
  const missing = buildBudgetReport(invoiced.data, selection(), invoiceConfig(), []);
  assert.equal(sales(missing), null);
  assert.ok(missing.issues.some((issue) => issue.includes("price_unavailable")));
  assert.ok(!missing.issues.some((issue) => issue.includes("price_ambiguous")));
});

test("计划版本按方向：开票依据下的 selection.planVersionId 不传给交付成本链（交付取自身有效版本）", () => {
  const unit = estimate({ id: "u", kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null, unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" });
  const meta = (report, key) => report.metadata.find(([name]) => name === key)[1];
  const invoicing = buildBudgetReport(base(), selection({ planVersionId: "iplv_1" }), invoiceConfig(), [unit]);
  assert.equal(cost(invoicing).number, "37.50"); // 交付链按自身当前版本计数 15
  assert.equal(meta(invoicing, "deliveryPlanVersion"), "current");
  assert.equal(meta(invoicing, "invoicePlanVersion"), "iplv_1");
  const delivering = buildBudgetReport(base(), selection({ planVersionId: "plv_other" }), config(), [unit]);
  assert.equal(cost(delivering).number, "25.00"); // 所选交付版本无计划项：只剩开放指令计数 10
  assert.equal(meta(delivering, "deliveryPlanVersion"), "plv_other");
  assert.equal(meta(delivering, "invoicePlanVersion"), "n/a");
});

test("manualEstimate 某范围币种不匹配：总额保持 null，不以剩余范围之和冒充完整值", () => {
  const cfg = config({ basis: "manualEstimate" });
  const p = estimate({ id: "p", kind: "periodSales", scopeKey: "package:prj_a/pkg_p", package: "pkg_p", periodMinor: "2000", unitCost: null, basis: null, digest: "guard-p" });
  const q = estimate({ id: "q", kind: "periodSales", scopeKey: "package:prj_a/pkg_q", package: "pkg_q", currency: "USD", periodMinor: "3000", unitCost: null, basis: null, digest: "guard-q" });
  const report = buildBudgetReport(base(), selection(), cfg, [p, q]);
  assert.equal(sales(report), null);
  assert.ok(report.issues.some((issue) => issue.includes("currency_mismatch") && issue.includes("q")));
  assert.ok(!report.issues.some((issue) => issue.includes("sales_basis_missing")));
  assert.equal(draft(report), "true");
  assert.equal(sales(buildBudgetReport(base(), selection(), cfg, [p])).number, "20.00");
});

test("交付义务价依据：delivery_draft/赠品行不作价；一行挂多义务来源不以后写覆盖，无明确依据 → 未知", () => {
  const drafted = structuredClone(base()); drafted.delivery_documents[0].values = { ...drafted.delivery_documents[0].values, phase: "delivery_draft" };
  const noPrice = buildBudgetReport(drafted, selection(), config(), []);
  assert.equal(sales(noPrice), null);
  assert.ok(noPrice.issues.some((issue) => issue.includes("price_unavailable")));
  const gift = structuredClone(base());
  gift.delivery_documents.push(document("insg", "instruction_open", "INS-G", "2026-01-07"));
  gift.delivery_lines.push(line("insg", 1, "1", "9900", { unit_price: "99", purpose: "gift" }));
  gift.delivery_sources.push(source("l_insg_1", 1, "1", "9900", { plan_item: null }));
  const giftReport = buildBudgetReport(gift, selection(), config(), []);
  assert.equal(sales(giftReport).number, "153.33"); // 赠品 99 不作价：pli_2 仍按 normal 行 10.2215
  assert.ok(!giftReport.issues.some((issue) => issue.includes("price_ambiguous") || issue.includes("price_unavailable")));
  const mixed = structuredClone(base());
  // 同包件内两个义务（同料）同时挂在一行：领域允许，但价格归属不明确
  mixed.obligations.push(row("obl_q", { package: "pkg_p", material: "mat_a", quantity: "5", unit: "件", source_key: "S2" }));
  mixed.delivery_plan_logical_items.push(row("lg2", { series: "s1", obligation: "obl_q" }));
  mixed.delivery_plan_items.push(row("pli_4", { plan_version: "plv_1", logical_item: "lg2", obligation: "obl_q", share: 1, quantity: "5", plan_date: "2026-01-31" }));
  mixed.delivery_sources[0] = source("l_ins_1", 1, "5", "5111");
  mixed.delivery_sources.push(row("s_l_ins_1b", { ...source("l_ins_1", 2, "5", "5111", { obligation: "obl_q", plan_item: "pli_4" }).values }));
  const mixedReport = buildBudgetReport(mixed, selection(), config(), []);
  assert.equal(sales(mixedReport), null); // INS-1 行同挂 obl_o/obl_q：价格归属不明确，pli_2 未下达无依据 → 未知
  assert.ok(mixedReport.issues.some((issue) => issue.includes("price_unavailable")));
});

test("交付换版（真实新建 v2，同 logical/share）：旧项承接量不重复计入新份额；已执行留原月、开放量转所选版日期", () => {
  const before = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1"); // 已执行 4（1 月），开放 6
  const plan = publishSchedule(before, "delivery", "pkg_p", "s1", "", [
    { use: "", exception: "", share: 1, draftGroup: "", obligation: "obl_o", batch: "", quantity: "10", date: "2026-03-15", logical: "lg1" },
    { use: "", exception: "", share: 2, draftGroup: "", obligation: "obl_o", batch: "", quantity: "5", date: "2026-04-15", logical: "lg1" },
  ]);
  const v2 = apply(before, { plan }).data;
  assert.equal(v2.delivery_plan_versions.length, 2);
  assert.equal(String(v2.delivery_series[0].values.current_version), v2.delivery_plan_versions[1].id);
  const inMonth = (month) => [selection({ from: `${month}-01`, to: `${month}-28`, asOf: `${month}-28` }), config({ month, cutoff: `${month}-28` })];
  // 当前版 v2：桶 lg1/1 P=10 E=4 R=6 → 未下达 0；桶 lg1/2 P=5 → 未下达 5（4 月）；开放 6 转 3 月；已执行 4 留 1 月
  assert.equal(sales(buildBudgetReport(v2, selection(), config(), [])).number, "40.89");
  const [marchSelection, marchConfig] = inMonth("2026-03");
  assert.equal(sales(buildBudgetReport(v2, marchSelection, marchConfig, [])).number, "61.33");
  const [aprilSelection, aprilConfig] = inMonth("2026-04");
  const april = buildBudgetReport(v2, aprilSelection, aprilConfig, []);
  assert.equal(sales(april).number, "51.11");
  assert.match(april.sections[0].rows[0].cells[6], /计划未下达 5/);
  // 显式选旧版 v1：1 月 = 已执行 40.89 + 开放 61.33 + 未下达 5 → 153.33（旧项按自身计划量计，不重复）
  assert.equal(sales(buildBudgetReport(v2, selection({ planVersionId: before.delivery_plan_versions[0].id }), config(), [])).number, "153.33");
});

test("开票计划覆盖：优先精确指明 planItem 的申请；仅指明义务且跨多月的余量不按 FIFO 猜，分月未知", () => {
  const data = { ...base(), invoice_series: [row("is1", { current_version: "iplv_1" })], invoice_plan_versions: [row("iplv_1", { series: "is1", version: 1 })] };
  data.invoice_plan_items.push(row("ipli_1", { plan_version: "iplv_1", obligation: "obl_o", quantity: "10", plan_date: "2026-01-31" }), row("ipli_2", { plan_version: "iplv_1", obligation: "obl_o", quantity: "5", plan_date: "2026-02-28" }));
  const request = (extra) => withRequest(structuredClone(data), { shareQuantity: "3", line: { quantity: "3", expectedNetAmount: "3000", expectedGrossAmount: "3000" }, ...extra }).data;
  // 仅指明义务的申请 3：无法判定占 1 月还是 2 月 → 两月未知，不猜
  const ambiguous = buildBudgetReport(request({}), selection(), invoiceConfig(), []);
  assert.equal(sales(ambiguous), null);
  assert.ok(ambiguous.issues.some((issue) => issue.includes("plan_attribution_ambiguous")));
  // 精确指明 planItem=ipli_2：申请剩余归计划项月（2 月）30、2 月计划余 2；1 月计划 10 全部未申请 → 1 月 100.00、2 月 50.00
  const exact = buildBudgetReport(request({ share: { kind: "planItem", planVersionId: id.planVersion("iplv_1"), planItemId: id.planItem("ipli_2") } }), selection(), invoiceConfig(), []);
  assert.equal(sales(exact).number, "100.00");
  assert.ok(!exact.issues.some((issue) => issue.includes("plan_attribution_ambiguous")));
  const feb = buildBudgetReport(request({ share: { kind: "planItem", planVersionId: id.planVersion("iplv_1"), planItemId: id.planItem("ipli_2") } }), selection({ from: "2026-02-01", to: "2026-02-28", asOf: "2026-02-28" }), invoiceConfig({ month: "2026-02", cutoff: "2026-02-28" }), []);
  assert.equal(sales(feb).number, "50.00");
});

test("开票换版（真实 publishSchedule('invoice') 新建 V2，同 logical/share 改期）：旧物理项占用不重复预测，已执行留原月，开放申请随稳定桶定位所选版日期", () => {
  const data = { ...base(), invoice_series: [row("is1", { code: "IS", package: "pkg_p", current_version: "iplv_1" })], invoice_plan_versions: [row("iplv_1", { series: "is1", version: 1, expected_items: "2", confirmed: "1" })], invoice_plan_logical_items: [row("ilg1", { series: "is1", obligation: "obl_o", column_batch: null, quota_use: null, quota_item: null, exception: null, confirmed: "1" })] };
  data.invoice_plan_items.push(row("ipli_1", { plan_version: "iplv_1", logical_item: "ilg1", share: 1, obligation: "obl_o", quantity: "10", plan_date: "2026-01-31", confirmed: "1" }), row("ipli_2", { plan_version: "iplv_1", logical_item: "ilg1", share: 2, obligation: "obl_o", quantity: "3", plan_date: "2026-01-31", confirmed: "1" }));
  // 已确认蓝申请 REQ 10 @10 精确指明 V1 的 ipli_1（1 月）；已开票 4（1 月实际）
  const request = withRequest(structuredClone(data), { share: { kind: "planItem", planVersionId: id.planVersion("iplv_1"), planItemId: id.planItem("ipli_1") } });
  const v1 = issueBlue(request.data, request, "4", "4000").data;
  assert.equal(sales(buildBudgetReport(v1, selection(), invoiceConfig(), [])).number, "130.00"); // 实际 40 + 申请剩余 60 + ipli_2 未申请 30
  // 真实新建 V2：同 logical/share，share1 → 3 月、share2 → 2 月
  const plan = publishSchedule(v1, "invoice", "pkg_p", "is1", "", [
    { use: "", exception: "", share: 1, draftGroup: "", obligation: "obl_o", batch: "", quantity: "10", date: "2026-03-15", logical: "ilg1" },
    { use: "", exception: "", share: 2, draftGroup: "", obligation: "obl_o", batch: "", quantity: "3", date: "2026-02-15", logical: "ilg1" },
  ]);
  const v2 = apply(v1, { plan }).data;
  assert.equal(v2.invoice_plan_versions.length, 2);
  assert.equal(String(v2.invoice_series[0].values.current_version), v2.invoice_plan_versions[1].id);
  const inMonth = (month) => [selection({ from: `${month}-01`, to: `${month}-28`, asOf: `${month}-28` }), invoiceConfig({ month, cutoff: `${month}-28` })];
  const run = (month, extra = {}) => { const [sel, conf] = inMonth(month); return buildBudgetReport(v2, { ...sel, ...extra }, conf, []); };
  // 当前版 V2：已执行 40 留 1 月；旧物理项 ipli_1 的日期不再带出 100/60 的重复预测
  assert.equal(sales(run("2026-01")).number, "40.00");
  assert.equal(sales(run("2026-02")).number, "30.00"); // share2 未申请 3 @10
  assert.equal(sales(run("2026-03")).number, "60.00"); // 申请剩余 6 定位所选版 share1 日期
  // 显式选 V1：仍按旧版日期与旧版项 → 1 月 130.00
  assert.equal(sales(run("2026-01", { planVersionId: "iplv_1" })).number, "130.00");
});

test("不同单位的未下达/未申请数量不相加：按单位分别列出，无单位标“单位待补”（交付链与开票链同）", () => {
  const data = base();
  data.obligations.push(row("obl_u", { package: "pkg_p", material: "mat_a", quantity: "3", unit: "千克", source_key: "S2" }), row("obl_n", { package: "pkg_p", material: "mat_a", quantity: "2", unit: null, source_key: "S3" }));
  data.delivery_plan_logical_items.push(row("lg_u", { series: "s1", obligation: "obl_u" }), row("lg_n", { series: "s1", obligation: "obl_n" }));
  data.delivery_plan_items.push(row("pli_u", { plan_version: "plv_1", logical_item: "lg_u", obligation: "obl_u", share: 1, quantity: "3", plan_date: "2026-01-31" }), row("pli_n", { plan_version: "plv_1", logical_item: "lg_n", obligation: "obl_n", share: 1, quantity: "2", plan_date: "2026-01-31" }));
  const deliveryNote = buildBudgetReport(data, selection(), config(), []).sections[0].rows.find((item) => item.cells[6]?.includes("计划未下达") || item.cells[6]?.includes("单位待补"))?.cells[6];
  assert.match(deliveryNote, /计划未下达 5 件、/);
  assert.match(deliveryNote, /、3 千克、|、3 千克（/);
  assert.match(deliveryNote, /、2 单位待补（/);
  assert.doesNotMatch(deliveryNote, /10 件/);
  const invoiced = { ...data, invoice_series: [row("is1", { code: "IS", package: "pkg_p", current_version: "iplv_1" })], invoice_plan_versions: [row("iplv_1", { series: "is1", version: 1 })], invoice_plan_items: [row("ipli_1", { plan_version: "iplv_1", obligation: "obl_o", share: 1, quantity: "5", plan_date: "2026-01-31" }), row("ipli_u", { plan_version: "iplv_1", obligation: "obl_u", share: 1, quantity: "3", plan_date: "2026-01-31" }), row("ipli_n", { plan_version: "iplv_1", obligation: "obl_n", share: 1, quantity: "2", plan_date: "2026-01-31" })] };
  const invoiceNote = buildBudgetReport(invoiced, selection(), invoiceConfig(), []).sections[0].rows.map((item) => item.cells[6]).join("\n");
  assert.match(invoiceNote, /计划未被申请占用 5 件、/);
  assert.match(invoiceNote, /、3 千克、|、3 千克（/);
  assert.match(invoiceNote, /、2 单位待补、|、2 单位待补（/);
  assert.doesNotMatch(invoiceNote, /10 件/);
});

test("整单关闭与取消按截止日切换，仅终止未执行部分，保留已实际和无关活跃申请", () => {
  const sourced = withRequest(base());
  const partial = issueBlue(sourced.data, sourced, "4", "4001");
  const other = withRequest(partial.data, { requestNo: "OTHER", shareQuantity: "2",
    line: { quantity: "2", expectedNetAmount: "2000", expectedGrossAmount: "2000" } });
  for (const type of ["closeRequest", "cancelRequest"]) {
    const recordState = (date) => apply(other.data,
      requestAction(other.data, invoiceFactsFromRows(other.data), type, sourced.requestId, "合成终止依据", date)).data;
    const late = recordState("2026-02-01");
    const before = buildBudgetReport(late, selection(), invoiceConfig(), []);
    assert.equal(sales(before).number, "120.01", type + " 之后发生不应吞掉截止日仍开放的 60 元");
    assert.ok(before.sections[0].rows[0].sources.some(ref => ref.entity === "invoice_adjustments"), "恢复开放依据可追溯");
    const early = recordState("2026-01-31");
    const after = buildBudgetReport(early, selection(), invoiceConfig(), []);
    assert.equal(sales(after).number, "60.01", type + " 当日只保留原实际和另一单活跃余量");
    assert.ok(after.sections[0].rows[0].sources.some(ref => ref.entity === "actual_invoices"));
    const undated = buildBudgetReport(recordState(null), selection(), invoiceConfig(), []);
    assert.equal(sales(undated), null);
    assert.ok(undated.issues.some(value => value.includes("asof_unrebuildable") && value.includes("缺处置日期")));
  }
});

test("确认事件晚于截止日不提前预测，确认日期缺失且可能有余量时明确未知", () => {
  const sourced = withRequest(base());
  const caseAt = cutoff => ({ ...sourced.data, invoice_adjustments: [
    row("confirm", { type: "confirmRequest", request: sourced.requestId.slice(4), evidence: "合成确认事件", date: cutoff }),
  ] });
  const before = buildBudgetReport(caseAt("2026-02-01"), selection(), invoiceConfig(), []);
  assert.equal(sales(before), null);
  assert.ok(!before.issues.some(value => value.includes("asof_unrebuildable")), "晚确认是已知的未生效状态");
  const onDay = buildBudgetReport(caseAt("2026-01-31"), selection(), invoiceConfig(), []);
  assert.equal(sales(onDay).number, "100.00");
  const undated = buildBudgetReport(caseAt(null), selection(), invoiceConfig(), []);
  assert.equal(sales(undated), null);
  assert.ok(undated.issues.some(value => value.includes("asof_unrebuildable") && value.includes("确认事件缺日期")));
  const terminated = apply(caseAt("2026-02-01"),
    requestAction(caseAt("2026-02-01"), invoiceFactsFromRows(caseAt("2026-02-01")), "closeRequest", sourced.requestId, "合成关闭", "2026-02-02")).data;
  assert.equal(sales(buildBudgetReport(terminated, selection(), invoiceConfig(), [])), null, "不能因后来的关闭回退到尚未确认的月份");
});

function twoAmountSources() {
  const data = base();
  data.projects.push(row("prj_b", { code: "B", name: "第二合成项目" }));
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_b" }));
  data.package_agreement_bindings.push(row("b2", { package: "pkg_q", agreement: "agr_c" }));
  data.obligations.push(row("obl_b", { package: "pkg_q", material: "mat_a", quantity: "10", unit: "件" }));
  const detail = requestLine({ basis: "amount", quantity: "0", expectedTaxAmount: "1300", expectedGrossAmount: "11300",
    priceSnapshot: { taxBasis: "inclusive", unitPrice: null, inclusiveUnitPrice: null, taxRate: null } });
  const input = { id: "req_new", direction: "blue", requestNo: "AMOUNT", date: "2026-01-01", currency: "CNY",
    agreementId: id.agreement("agr_c"), status: "confirmed", lines: [detail] };
  const saved = apply(data, saveInvoiceRequest(data, invoiceFactsFromRows(data), input, [{
    requestId: input.id, lineId: detail.id, shares: [
      { id: "rs_a", source: { kind: "obligation", obligationId: id.obligation("obl_o") }, weight: 7 },
      { id: "rs_b", source: { kind: "obligation", obligationId: id.obligation("obl_b") }, weight: 3 },
    ],
  }])).data;
  const facts = invoiceFactsFromRows(saved);
  const byProject = code => facts.requestSources.find(source => source.projectId === id.project(code)).id;
  return { data: saved, requestId: facts.requests[0].id, a: byProject("prj_a"), b: byProject("prj_b") };
}

function fulfillFirstAmount(fixture, date) {
  const { data } = fixture;
  const saved = apply(data, saveActualInvoice(data, invoiceFactsFromRows(data), actual({
    date: "2026-01-15", lines: [invoiceLine({ quantity: "0", netAmount: "2000", taxAmount: "260", grossAmount: "2260" })],
  }))).data;
  const facts = invoiceFactsFromRows(saved), invoice = facts.invoices[0];
  return apply(saved, attributeInvoice(saved, facts, { invoiceId: invoice.id, lineId: invoice.lineIds[0],
    shares: [{ id: "ial_actual", owner: { kind: "requestSource", requestId: fixture.requestId, requestSourceId: fixture.a },
      netAmount: "2000", taxAmount: "260", grossAmount: "2260" }],
    fulfillments: [{ id: "evt_fulfill", requestSourceId: fixture.a, allocationId: "ial_actual",
      netAmount: "2000", taxAmount: "260", grossAmount: "2260", evidence: "合成兑现", date }],
  })).data;
}

test("金额型 7:3 以来源金额和有日期的兑现、关闭守恒，已成真实金额不随关闭丢失", () => {
  const fixture = twoAmountSources();
  const budget = data => buildBudgetReport(data, selection(), invoiceConfig({ taxBasis: "inclusive" }), []);
  const read = data => [0, 1].map(index => sales(budget(data), index)?.number ?? null);
  assert.deepEqual(read(fixture.data), ["79.10", "33.90"], "项目之间保留源事实 7:3，不能均分");
  const fulfilled = fulfillFirstAmount(fixture, "2026-01-15");
  assert.deepEqual(read(fulfilled), ["79.10", "33.90"], "兑现部分只由实际接替，开放金额只含该来源未兑现额");
  const closedB = apply(fulfilled, requestAction(fulfilled, invoiceFactsFromRows(fulfilled), "closeRemaining",
    fixture.b, "合成关闭项目 B 的全部源余量", "2026-01-20")).data;
  assert.deepEqual(read(closedB), ["79.10", null]);
  const closedALate = apply(closedB, requestAction(closedB, invoiceFactsFromRows(closedB), "closeRemaining",
    fixture.a, "合成关闭项目 A 的剩余", "2026-02-01")).data;
  assert.deepEqual(read(closedALate), ["79.10", null], "截止后关闭不能扣减截止日预计");
  const onClose = buildBudgetReport(closedALate, selection({ asOf: "2026-02-01" }), invoiceConfig({ taxBasis: "inclusive", cutoff: "2026-02-01" }), []);
  assert.equal(sales(onClose, 0).number, "22.60");
});

test("无日期的全额来源关闭仍显式未知，金额型另一项目的来源保持独立", () => {
  const fixture = twoAmountSources();
  const unknownClose = apply(fixture.data, requestAction(fixture.data, invoiceFactsFromRows(fixture.data), "closeRemaining",
    fixture.a, "未记录日期的合成关闭", null)).data;
  const report = buildBudgetReport(unknownClose, selection(), invoiceConfig({ taxBasis: "inclusive" }), []);
  assert.equal(sales(report, 0), null);
  assert.equal(sales(report, 1).number, "33.90");
  assert.ok(report.issues.some(value => value.includes("asof_unrebuildable") && value.includes("来源兑现或关闭事件缺日期")));
  assert.ok(report.sections[0].rows[0].sources.some(ref => ref.entity === "invoice_adjustments"));
  const bothUncertain = apply(unknownClose, requestAction(unknownClose, invoiceFactsFromRows(unknownClose), "closeRemaining",
    fixture.b, "第二条日期缺失的合成关闭", null)).data;
  const fullyDisposed = buildBudgetReport(bothUncertain, selection(), invoiceConfig({ taxBasis: "inclusive" }), []);
  assert.deepEqual([sales(fullyDisposed, 0), sales(fullyDisposed, 1)], [null, null]);
  assert.equal(fullyDisposed.issues.filter(value => value.includes("asof_unrebuildable")).length, 2,
    "两个源的当前行余额为零时，仍须报告两个无法定位的历史处置");
  const unknownFulfillment = buildBudgetReport(fulfillFirstAmount(fixture, null), selection(), invoiceConfig({ taxBasis: "inclusive" }), []);
  assert.equal(sales(unknownFulfillment, 0), null);
  assert.equal(sales(unknownFulfillment, 1).number, "33.90");
  const quantity = withRequest(base());
  const unknownQuantity = apply(quantity.data, requestAction(quantity.data, invoiceFactsFromRows(quantity.data), "closeRemaining",
    quantity.sourceId, "未记录日期的合成数量关闭", null)).data;
  const quantityReport = buildBudgetReport(unknownQuantity, selection(), invoiceConfig(), []);
  assert.equal(sales(quantityReport), null);
  assert.ok(quantityReport.issues.some(value => value.includes("asof_unrebuildable")));
});

test("截止重建后的物化空数组不得掩盖源表未绑定，未选币种同时留空销售和成本", () => {
  const { data } = withRequest(base());
  for (const entity of ["invoice_adjustments", "invoice_series", "invoice_plan_logical_items", "obligations"]) {
    const unbound = { ...data };
    delete unbound[entity];
    assert.throws(() => buildBudgetReport(unbound, selection(), invoiceConfig(), []), error =>
      error.message.includes("budget_invoice_entities_missing") && error.message.includes(entity));
  }
  const missing = buildBudgetReport(data, selection(), invoiceConfig({ currency: null }), [estimate()]);
  assert.equal(sales(missing), null);
  assert.equal(cost(missing), null);
  assert.ok(missing.issues.some(value => value.includes("config_unconfirmed") && value.includes("currency")));
});


test("绑定计划的终止只保留已执行占用，仍有效计划接回未执行量；不明时点只影响对应计划月份", () => {
  const data = { ...base(), invoice_series: [row("is1", { current_version: "iplv_1" })],
    invoice_plan_versions: [row("iplv_1", { series: "is1", version: 1 })],
    invoice_plan_items: [row("ipli_1", { plan_version: "iplv_1", obligation: "obl_o", quantity: "10", plan_date: "2026-02-15" })],
  };
  const sourced = withRequest(data, { share: { kind: "planItem", planVersionId: id.planVersion("iplv_1"), planItemId: id.planItem("ipli_1") } });
  const { data: partial } = issueBlue(sourced.data, sourced, "4", "4001");
  const feb = selection({ from: "2026-02-01", to: "2026-02-28", asOf: "2026-02-28" });
  const profile = invoiceConfig({ month: "2026-02", cutoff: "2026-02-28" });
  const note = report => report.sections[0].rows[0].cells[6];
  const action = (type, date, target = sourced.requestId) =>
    apply(partial, requestAction(partial, invoiceFactsFromRows(partial), type, target, "合成计划承接处置", date)).data;

  const stillOpen = buildBudgetReport(action("closeRequest", "2026-03-01"), feb, profile, []);
  assert.equal(sales(stillOpen).number, "60.00");
  assert.doesNotMatch(note(stillOpen), /计划未被申请占用/);
  const closed = action("closeRequest", "2026-02-20");
  const released = buildBudgetReport(closed, feb, profile, []);
  assert.equal(sales(released).number, "60.00");
  assert.match(note(released), /计划未被申请占用 6 件/);
  assert.equal(sales(buildBudgetReport(closed, selection(), invoiceConfig(), [])).number, "40.01", "真实执行只留 1 月");

  const sourceClosed = buildBudgetReport(action("closeRemaining", "2026-02-20", sourced.sourceId), feb, profile, []);
  assert.equal(sales(sourceClosed).number, "60.00");
  assert.match(note(sourceClosed), /计划未被申请占用 6 件/);

  const cancelled = buildBudgetReport(action("cancelRequest", "2026-02-20"), feb, profile, []);
  assert.equal(sales(cancelled), null, "永久取消后缺其他批准价格，保留可用数量，金额未知");
  assert.match(note(cancelled), /计划未被申请占用 6 件/);
  assert.ok(cancelled.issues.some(issue => issue.includes("price_unavailable")));

  const unknown = action("closeRequest", null);
  const unclear = buildBudgetReport(unknown, feb, profile, []);
  assert.equal(sales(unclear), null);
  assert.ok(unclear.issues.some(issue => issue.includes("plan_asof_unrebuildable")));
  const unaffected = buildBudgetReport(unknown, selection(), invoiceConfig(), []);
  assert.equal(sales(unaffected).number, "40.01");
  assert.ok(unaffected.issues.every(issue => !issue.includes("asof_unrebuildable")), "2 月的缺失时点不阻断确知的 1 月执行");
});


function invoicePlan(data, shares, seriesId = "", logical = "") {
  const write = publishSchedule(data, "invoice", "pkg_p", seriesId, seriesId ? "" : "合成开票计划", shares.map(([quantity, date], index) => ({
    use: "", exception: "", draftGroup: "draft", share: index + 1, obligation: "obl_o", batch: "", quantity, date, logical,
  })));
  const { data: saved, receipt: { newIds } } = apply(data, { plan: write });
  return { data: saved, seriesId: seriesId || newIds.invoice_series.series, logicalId: logical || saved.invoice_plan_logical_items[0].id,
    versionId: newIds.invoice_plan_versions.version, itemId: newIds.invoice_plan_items.item_0 };
}
const planOwner = plan => ({ kind: "planItem", planVersionId: id.planVersion(plan.versionId), planItemId: id.planItem(plan.itemId) });
const obligationOwner = { kind: "obligation", obligationId: id.obligation("obl_o") };

function directlyIssueBlue(data, owner, quantity, net, options = {}) {
  const { date = "2026-01-15", faceUnit = "件", materialId = id.material("mat_a") } = options;
  const saved = apply(data, saveActualInvoice(data, invoiceFactsFromRows(data), actual({
    invoiceNo: "DIRECT", date, lines: [invoiceLine({ quantity, netAmount: net, grossAmount: net, faceUnit, materialId })],
  }))).data;
  const facts = invoiceFactsFromRows(saved), blue = facts.invoices.at(-1);
  const recorded = apply(saved, attributeInvoice(saved, facts, { invoiceId: blue.id, lineId: blue.lineIds[0],
    shares: [{ id: "ial_direct", owner, quantity }] })).data;
  return { data: recorded, blue };
}
function invoiceBudgetFor(data, month, asOf = month + "-28", options = {}) {
  return buildBudgetReport(data, selection({ from: month + "-01", to: month + "-28", asOf, ...options }),
    invoiceConfig({ month, cutoff: asOf }), []);
}
const firstBudgetNote = report => report.sections[0].rows[0].cells[6];

test("无申请直接开票：精确计划项和单一待发义务均抵扣已实际数量，票价不冒充计划批准价", () => {
  const plan = invoicePlan(base(), [["10", "2026-01-22"]]);
  for (const owner of [planOwner(plan), obligationOwner]) {
    const full = directlyIssueBlue(plan.data, owner, "10", "9999");
    const report = invoiceBudgetFor(full.data, "2026-01");
    assert.equal(sales(report).number, "99.99", "全开只保留真实金额，不能再以义务计划补出分差");
    assert.doesNotMatch(firstBudgetNote(report), /计划未被申请占用/);
    assert.ok(!report.issues.some(issue => issue.includes("price_unavailable")));
    assert.ok(report.sections[0].rows[0].sources.some(ref => ref.entity === "invoice_allocations"));

    const partial = directlyIssueBlue(plan.data, owner, "4", "4001");
    const remaining = invoiceBudgetFor(partial.data, "2026-01");
    assert.equal(sales(remaining), null, "能确定剩余6件，欠缺批准单价则不能用真实票价补算");
    assert.match(firstBudgetNote(remaining), /计划未被申请占用 6 件/);
    assert.ok(remaining.issues.some(issue => issue.includes("price_unavailable")));
  }
});

test("直开旧份额与经申请开票互斥扣减，已实际留原月，换版后只迁移截至日余量", () => {
  const plan = invoicePlan(base(), [["10", "2026-01-31"]]);
  const request = withRequest(plan.data, { share: planOwner(plan), shareQuantity: "3",
    line: { quantity: "3", expectedNetAmount: "3000", expectedGrossAmount: "3000" } });
  const allocated = issueBlue(request.data, request, "3", "3000").data;
  const direct = directlyIssueBlue(allocated, planOwner(plan), "4", "4001", { date: "2026-02-06" }).data;
  const current = invoicePlan(direct, [["10", "2026-03-22"]], plan.seriesId, plan.logicalId).data;

  const before = invoiceBudgetFor(current, "2026-03", "2026-01-28");
  assert.equal(sales(before).number, "70.00", "未来直开4件不冲减历史预测");
  assert.match(firstBudgetNote(before), /计划未被申请占用 7 件/);
  const after = invoiceBudgetFor(current, "2026-03");
  assert.equal(sales(after).number, "30.00", "申请3件抵扣一次、直开4件抵扣一次、余下3件");
  assert.match(firstBudgetNote(after), /计划未被申请占用 3 件/);
  const directAllocation = direct.invoice_allocations.find(row => row.values.owner_kind === "planItem");
  assert.ok(after.sections[0].rows[0].sources.some(ref => ref.entity === "invoice_allocations" && ref.id === directAllocation.id),
    "3月余量可追到2月实际归属");
  assert.equal(sales(invoiceBudgetFor(current, "2026-01", "2026-03-28")).number, "30.00");
  assert.equal(sales(invoiceBudgetFor(current, "2026-02", "2026-03-28")).number, "40.01");
  assert.equal(sales(invoiceBudgetFor(current, "2026-01", "2026-03-28", { planVersionId: plan.versionId })).number, "60.00");
});

test("仅指明义务的直开跨月不可猜份额，项目级归属本身也不能抵扣计划", () => {
  const plan = invoicePlan(base(), [["6", "2026-01-22"], ["4", "2026-02-22"]]);
  const direct = directlyIssueBlue(plan.data, obligationOwner, "3", "3000", { date: "2026-03-10" }).data;
  for (const month of ["2026-01", "2026-02"]) {
    const report = invoiceBudgetFor(direct, month, "2026-03-28");
    assert.equal(sales(report), null);
    assert.ok(report.issues.some(issue => issue.includes("plan_attribution_ambiguous")));
    assert.doesNotMatch(firstBudgetNote(report), /计划未被申请占用 [0-9]/);
  }
  const actualMonth = invoiceBudgetFor(direct, "2026-03");
  assert.equal(sales(actualMonth).number, "30.00");
  assert.ok(actualMonth.issues.every(issue => !issue.includes("plan_attribution_ambiguous")));

  const projectOnly = directlyIssueBlue(plan.data, { kind: "project", projectId: id.project("prj_a") }, "3", "3000").data;
  assert.match(firstBudgetNote(invoiceBudgetFor(projectOnly, "2026-01")), /计划未被申请占用 6 件/);
});

test("直开票面与计划单位冲突时保留实际，相关计划数量待核对", () => {
  const plan = invoicePlan(base(), [["10", "2026-02-22"]]);
  const direct = directlyIssueBlue(plan.data, planOwner(plan), "4", "4001", { faceUnit: "箱" }).data;
  const actual = invoiceBudgetFor(direct, "2026-01");
  assert.equal(sales(actual).number, "40.01");
  assert.ok(actual.issues.every(issue => !issue.includes("plan_asof_unrebuildable")));
  const future = invoiceBudgetFor(direct, "2026-02");
  assert.equal(sales(future), null);
  assert.ok(future.issues.some(issue => issue.includes("plan_asof_unrebuildable") && issue.includes("数量口径")));
  assert.doesNotMatch(firstBudgetNote(future), /计划未被申请占用 6/);
});

test("直接计划归属的退票和永久折让各自归红票月，仅明确新申请构成有限重开", () => {
  const plan = invoicePlan(base(), [["12", "2026-03-22"]]);
  const direct = directlyIssueBlue(plan.data, planOwner(plan), "10", "10000");
  const discounted = issueRed(direct.data, direct.blue, invoiceLine({
    id: id.actualLine("red"), redKind: "priceDiscount", quantity: "-10", netAmount: "-500", taxAmount: "0", grossAmount: "-500",
  }), { date: "2026-02-05", invoiceNo: "折让" });
  const returned = issueRed(discounted, direct.blue, invoiceLine({
    id: id.actualLine("return"), redKind: "physicalReturn", quantity: "-4", netAmount: "-4000", taxAmount: "0", grossAmount: "-4000",
  }), { date: "2026-02-10", invoiceNo: "实退" });

  assert.equal(sales(invoiceBudgetFor(returned, "2026-01", "2026-03-28")).number, "100.00");
  assert.equal(sales(invoiceBudgetFor(returned, "2026-02")).number, "-45.00");
  assert.match(firstBudgetNote(invoiceBudgetFor(returned, "2026-03")), /计划未被申请占用 2 件/,
    "价格折让不动计划数量，实退不自动回补旧的计划占用");
  const reopened = withRequest(returned, { share: planOwner(plan), requestNo: "有依据重开2件", date: "2026-03-02", shareQuantity: "2",
    line: { quantity: "2", expectedNetAmount: "2000", expectedGrossAmount: "2000" } });
  const forecast = invoiceBudgetFor(reopened.data, "2026-03");
  assert.equal(sales(forecast).number, "20.00");
  assert.doesNotMatch(firstBudgetNote(forecast), /计划未被申请占用/, "还原的是明确重开的2件，未重开的其他退货不补预测");
});

test("R1 人工估价：交付链只为 unitCost 计数，其他月/币种/缺价不阻塞本月冻结；交付预测下同样数据仍报币种", () => {
  const manual = (extra) => estimate({ kind: "periodSales", periodMinor: "10000", unitCost: null, basis: null, ...extra });
  const unit = estimate({ id: "be_u", kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null, unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" });
  const data = base();
  // 独立 USD 已确认交付（1 月 20 日，不挂指令源）：交付预测依据下报币种不一致；人工估价下只计数，与币种无关
  data.delivery_lines.push(line("dlv", 1, "1", "1022", { document: "dlv", currency: "USD" }));
  data.delivery_sources.push(source("l_dlv_1", 1, "1", "1022", { plan_item: null }));
  data.delivery_documents.push(document("dlv", "delivery_confirmed", "DLV", "2026-01-20"));
  const report = buildBudgetReport(data, selection(), config({ basis: "manualEstimate" }), [manual({}), unit]);
  assert.equal(sales(report).number, "100.00");
  assert.equal(cost(report).number, "40.00", "计数 16 = 开放剩余 10 + 未下达 5 + USD 实际 1，与销售价/币种无关");
  assert.equal(draft(report), "false", "其他依据的缺价/币种 issue 不再阻塞");
  for (const code of ["currency_mismatch", "price_unknown", "price_unavailable", "price_ambiguous"]) assert.ok(!report.issues.some((issue) => issue.includes(code)), code);
  assert.doesNotMatch(firstBudgetNote(report), /按此义务已批准单价计入预测/, "计数模式不冒充按价计入");
  const forecast = buildBudgetReport(data, selection(), config(), [estimate({})]);
  assert.ok(forecast.issues.some((issue) => issue.includes("currency_mismatch")), "交付预测依据下仍报币种问题");
});

test("R1 交付预测：其他月份的计划缺价不阻塞本月冻结；开票依据不读交付销售链", () => {
  const data = base();
  // 另一义务计划在 2 月且无任何价格：2 月未下达缺价与 1 月预算无关
  data.obligations.push(row("obl_n", { package: "pkg_p", material: "mat_a", quantity: "4", unit: "件", source_key: "S2" }));
  data.delivery_plan_logical_items.push(row("lg2", { series: "s1", obligation: "obl_n" }));
  data.delivery_plan_items.push(row("pli_n", { plan_version: "plv_1", logical_item: "lg2", obligation: "obl_n", share: 1, quantity: "4", plan_date: "2026-02-15" }));
  const report = buildBudgetReport(data, selection(), config(), [estimate({})]);
  assert.equal(sales(report).number, "153.33");
  assert.equal(draft(report), "false");
  assert.ok(!report.issues.some((issue) => issue.includes("price_unavailable")));
  // 同一义务改到 1 月则仍报缺价（不是被吞掉）
  data.delivery_plan_items.at(-1).values.plan_date = "2026-01-20";
  const sameMonth = buildBudgetReport(data, selection(), config(), [estimate({})]);
  assert.ok(sameMonth.issues.some((issue) => issue.includes("price_unavailable")));
  const invoiced = invoiceBudgetFor(data, "2026-01");
  assert.equal(invoiced.metadata.find(([key]) => key === "deliveryPlanVersion")[1], "n/a");
});

test("R2 截止日截取后引用跨截止日无法还原：输出有明确原因的未知草稿，不静默按无承接；原始资料非法仍抛出", () => {
  const data = base();
  // 截止日（1 月 31 日）之后下达的指令 INS-2（2 月 5 日），1 月 20 日的已确认交付承接了它 → 截取后承接链断开
  data.delivery_documents.push(document("ins2", "instruction_open", "INS-2", "2026-02-05"));
  data.delivery_lines.push(line("ins2", 1, "5", "5111"));
  data.delivery_sources.push(source("l_ins2_1", 1, "5", "5111"));
  confirmed(data, "dlv", "2026-01-20", "3", "3066", "s_l_ins2_1");
  const report = buildBudgetReport(data, selection(), config(), [estimate({})]);
  assert.equal(sales(report), null, "不能按“无承接”静默算出金额");
  assert.equal(cost(report), null);
  assert.equal(draft(report), "true");
  assert.match(report.issues.find((issue) => issue.includes("asof_unrebuildable")), /承接指令源 s_l_ins2_1 在截止日 2026-01-31 之后/);
  assert.match(firstBudgetNote(report), /引用无法还原/);
  // 截止日推到指令之后：承接可还原，金额已知
  const later = buildBudgetReport(data, selection({ asOf: "2026-02-28" }), config({ cutoff: "2026-02-28" }), [estimate({})]);
  assert.notEqual(sales(later), null);
  assert.ok(!later.issues.some((issue) => issue.includes("asof_unrebuildable")));
  // 包件改属：1 月交付行保存的项目快照是 A，此后 pkg_p 改属项目 B → 断链未知仍归 A（与交付链按行快照归属同口径），不随包件/义务当前项目漂移到 B
  data.projects.push(row("prj_b", { code: "B", name: "合成项目乙", customer: "pty_c", category: "标准" }));
  data.packages.find((item) => item.id === "pkg_p").values.project = "prj_b";
  assert.equal(rowsAsOf(data, "2026-01-31").dangling.find((item) => item.id === "s_l_dlv_1").projectId, "prj_a");
  const moved = buildBudgetReport(data, selection(), config(), [estimate({})]);
  const rowOf = (report, code) => report.sections[0].rows.find((item) => String(item.cells[3]).startsWith(code));
  assert.equal(rowOf(moved, "A").cells[4], null, "A 承载断链事实：金额未知");
  assert.notEqual(rowOf(moved, "B").cells[4], null, "B 不承接 A 的未知");
  // 原行断链同理：退换行保存的项目快照优先于行包件当前项目
  data.delivery_lines.push(line("dlv", 2, "1", "1022", { original_line: "l_ins2_1" }));
  assert.equal(rowsAsOf(data, "2026-01-31").dangling.find((item) => item.id === "l_dlv_2").projectId, "prj_a");
  data.delivery_lines.pop();
  // 原始资料本身非法（缺金额）：不被截取兜底遮掉，仍然抛出
  data.delivery_lines[0].values.net_amount = null;
  assert.throws(() => buildBudgetReport(data, selection(), config(), [estimate({})]), { code: "amount_missing" });
});

test("R2 红票的原蓝票在截止日之后：截取后整票移出重建行、金额按明确原因记未知；截止日推后可还原", () => {
  const { data, requestId, sourceId } = withRequest(base());
  const blue = issueBlue(data, { requestId, sourceId }, "10", "10000", { date: "2026-02-10", id: id.invoice("blue") });
  const red = issueRed(blue.data, blue.blue, invoiceLine({ id: id.actualLine("red"), redKind: "priceDiscount", quantity: "0", netAmount: "-1000", taxAmount: "-0", grossAmount: "-1000" }), { date: "2026-01-25" });
  const report = buildBudgetReport(red, selection(), invoiceConfig(), [estimate({})]);
  assert.equal(sales(report), null, "红冲对象截至截止日不存在，不能静默按无红冲处理");
  assert.equal(cost(report), null);
  assert.match(report.issues.find((issue) => issue.includes("asof_unrebuildable")), /红票 R 的原蓝票 .* 在截止日 2026-01-31 之后，红冲关系无法还原/);
  assert.match(firstBudgetNote(report), /引用无法还原/);
  assert.ok(!report.issues.some((issue) => issue.includes("截取后事实不一致")), "重建行自洽：不是靠读投影抛错兜底");
  const delivery = buildBudgetReport(red, selection(), config(), [estimate({})]);
  assert.equal(sales(delivery).number, "153.33", "交付预测不依赖跨截止日的红票");
  assert.ok(!delivery.issues.some((issue) => issue.includes("asof_unrebuildable")));
  const later = buildBudgetReport(red, selection({ asOf: "2026-02-28" }), invoiceConfig({ cutoff: "2026-02-28" }), [estimate({})]);
  assert.notEqual(sales(later), null);
  assert.ok(!later.issues.some((issue) => issue.includes("asof_unrebuildable")));
});

test("R2 原始资料中本就不存在的引用不是截取造成的：交付承接源 / 红票原蓝归属缺失仍被拒绝，不降级为未知草稿", () => {
  const data = base();
  confirmed(data, "dlv", "2026-01-20", "3", "3066", "s_l_missing");
  assert.throws(() => buildBudgetReport(data, selection(), config(), [estimate({})]), { code: "delivery_reference_broken" });
  const sourced = withRequest(base());
  const blue = issueBlue(sourced.data, sourced, "10", "10000");
  const red = issueRed(blue.data, blue.blue, invoiceLine({ id: id.actualLine("red"), redKind: "priceDiscount", quantity: "0", netAmount: "-1000", taxAmount: "-0", grossAmount: "-1000" }));
  for (const allocation of red.invoice_allocations) if (allocation.values.original_blue_allocation) allocation.values.original_blue_allocation = "ial_missing";
  assert.throws(() => buildBudgetReport(red, selection(), invoiceConfig(), [estimate({})]), { code: "red_anchor_missing" });
});

test("R1 开票预测：非报表月份的未归属票据不影响本月预算，本月未归属仍报", () => {
  const sourced = withRequest(base());
  const partial = issueBlue(sourced.data, sourced, "4", "4000");
  const facts = invoiceFactsFromRows(partial.data);
  const lastMonth = apply(partial.data, saveActualInvoice(partial.data, facts, actual({ id: id.invoice("old"), date: "2025-12-20", invoiceNo: "OLD" }))).data;
  const report = buildBudgetReport(lastMonth, selection(), invoiceConfig(), [estimate({})]);
  assert.equal(sales(report).number, "100.00");
  assert.equal(draft(report), "false");
  assert.ok(!report.issues.some((issue) => /invoice_unattributed|invoice_unassigned/.test(issue)));
  const thisMonth = apply(partial.data, saveActualInvoice(partial.data, facts, actual({ id: id.invoice("new2"), date: "2026-01-16", invoiceNo: "NEW" }))).data;
  assert.ok(buildBudgetReport(thisMonth, selection(), invoiceConfig(), [estimate({})]).issues.some((issue) => issue.includes("invoice_unattributed")));
});

test("F1 成本覆盖：当月同范围交付计数未被 unitCost/periodCost 完整覆盖 → 材料成本 null 并说明；其他包件不阻塞本包", () => {
  const pkgCost = (packageId) => estimate({ scopeKey: `package:prj_a/${packageId}`, package: packageId });
  const unitA = estimate({ id: "u_a", kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null, unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" });
  const unitB = estimate({ id: "u_b", kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_b", periodMinor: null, unitCost: "1", basis: null, package: "pkg_p", material: "mat_b" });
  // 同包件第二种物料：开放指令 5 件（无计划项，按单据月计数）
  const data = base();
  data.materials.push(row("mat_b", { code: "B", name: "物料 B", unit: "件" }));
  data.obligations.push(row("obl_b", { package: "pkg_p", material: "mat_b", quantity: "5", unit: "件", source_key: "S2" }));
  data.delivery_documents.push(document("ins2", "instruction_open", "INS-2", "2026-01-06"));
  data.delivery_lines.push(line("ins2", 1, "5", "5111", { material: "mat_b" }));
  data.delivery_sources.push(source("l_ins2_1", 1, "5", "5111", { obligation: "obl_b", plan_item: null }));
  const uncovered = buildBudgetReport(data, selection({ packageId: "pkg_p" }), config(), [unitA]);
  assert.equal(cost(uncovered), null);
  assert.ok(uncovered.issues.some((issue) => issue.includes("cost_scope_uncovered") && issue.includes("mat_b")));
  assert.equal(draft(uncovered), "true");
  const covered = buildBudgetReport(data, selection({ packageId: "pkg_p" }), config(), [unitA, unitB]);
  assert.equal(cost(covered).number, "42.50"); // 15 × 2.5 + 5 × 1
  assert.equal(draft(covered), "false");
  assert.equal(cost(buildBudgetReport(data, selection({ packageId: "pkg_p" }), config(), [unitA, pkgCost("pkg_p")])), null); // 包级 periodCost 与 unitCost 重叠仍冲突
  // 另一包件 pkg_q 的计数：项目级缺依据 → 未知；只冻结 pkg_p 时不被 pkg_q 阻塞
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }));
  data.obligations.push(row("obl_q", { package: "pkg_q", material: "mat_a", quantity: "3", unit: "件", source_key: "S3" }));
  data.delivery_documents.push(document("insq", "instruction_open", "INS-Q", "2026-01-08"));
  data.delivery_lines.push(line("insq", 1, "3", "3066", { package: "pkg_q" }));
  data.delivery_sources.push(source("l_insq_1", 1, "3", "3066", { obligation: "obl_q", plan_item: null }));
  const project = buildBudgetReport(data, selection(), config(), [unitA, unitB]);
  assert.equal(cost(project), null);
  assert.ok(project.issues.some((issue) => issue.includes("cost_scope_uncovered") && issue.includes("pkg_q")));
  const onlyP = buildBudgetReport(data, selection({ packageId: "pkg_p" }), config(), [unitA, unitB]);
  assert.equal(cost(onlyP).number, "42.50");
  assert.equal(draft(onlyP), "false");
});

test("F1 变体：只有包级 periodCost、无 unitCost（人工估价/开票依据）仍读计数链做覆盖检查；项目级 periodCost 或选择范围恰为已覆盖单包保留快路径；缺交付事实表拒绝", () => {
  // pkg_p 有包级 periodCost；pkg_q 当月有交付计数 3 件但无成本依据
  const data = base();
  for (const entity of ["invoice_requests", "invoice_request_lines", "invoice_request_sources", "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments", "invoice_series", "invoice_plan_versions", "invoice_plan_logical_items", "invoice_plan_items"]) data[entity] = [];
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }));
  data.obligations.push(row("obl_q", { package: "pkg_q", material: "mat_a", quantity: "3", unit: "件", source_key: "S3" }));
  data.delivery_documents.push(document("insq", "instruction_open", "INS-Q", "2026-01-08"));
  data.delivery_lines.push(line("insq", 1, "3", "3066", { package: "pkg_q" }));
  data.delivery_sources.push(source("l_insq_1", 1, "3", "3066", { obligation: "obl_q", plan_item: null }));
  const manual = (extra) => estimate({ id: "be_s", kind: "periodSales", periodMinor: "10000", unitCost: null, basis: null, ...extra });
  const manualP = manual({ id: "be_sp", scopeKey: "package:prj_a/pkg_p", package: "pkg_p" }); // 按包筛选时项目级销售预计不适用
  const pCost = estimate({ id: "be_p", scopeKey: "package:prj_a/pkg_p", package: "pkg_p" });
  const qCost = estimate({ id: "be_q", scopeKey: "package:prj_a/pkg_q", package: "pkg_q" });
  for (const basis of ["manualEstimate", "invoiceForecast"]) {
    const inputs = basis === "manualEstimate" ? [manual({}), pCost] : [pCost];
    // 项目级：usesDeliveryCount 曾为 false → 计数链不读 → pkg_q 的计数被静默当 0、成本冒充完整的 50.00
    const project = buildBudgetReport(data, selection(), config({ basis }), inputs);
    assert.equal(cost(project), null);
    assert.ok(project.issues.some((issue) => issue.includes("cost_scope_uncovered") && issue.includes("pkg_q")));
    // 选择范围恰为已覆盖的单包：快路径，pkg_q 不阻塞本包
    assert.equal(cost(buildBudgetReport(data, selection({ packageId: "pkg_p" }), config({ basis }), basis === "manualEstimate" ? [manualP, pCost] : inputs)).number, "50.00");
  }
  assert.equal(draft(buildBudgetReport(data, selection({ packageId: "pkg_p" }), config({ basis: "manualEstimate" }), [manualP, pCost])), "false");
  // 既有快路径：项目级 periodCost 覆盖整个项目 → 不读交付链，交付事实表未绑定也不拒绝
  const unbound = { ...data };
  for (const entity of ["delivery_documents", "delivery_lines", "delivery_sources"]) delete unbound[entity];
  const covered = buildBudgetReport(unbound, selection(), config({ basis: "manualEstimate" }), [manual({}), estimate({})]);
  assert.equal(cost(covered).number, "50.00");
  assert.equal(draft(covered), "false");
  // 单包快路径与合同范围快路径（所选包件各有包级 periodCost）同样不要求交付事实表
  assert.equal(cost(buildBudgetReport(unbound, selection({ packageId: "pkg_p" }), config({ basis: "manualEstimate" }), [manualP, pCost])).number, "50.00");
  assert.equal(cost(buildBudgetReport(unbound, selection({ packageId: "pkg_q" }), config({ basis: "manualEstimate" }), [manual({ id: "be_sq", scopeKey: "package:prj_a/pkg_q", package: "pkg_q" }), qCost])).number, "50.00");
  data.package_agreement_bindings.push(row("b2", { package: "pkg_q", agreement: "agr_c" }));
  assert.equal(cost(buildBudgetReport(unbound, selection({ agreementId: "agr_c" }), config({ basis: "manualEstimate" }), [manualP, pCost, qCost])).number, "100.00");
  // 项目级选择下只有包级 periodCost：必须读交付事实表，任一缺表即拒绝（而不是静默少算）；补齐 pkg_q 依据后全覆盖
  for (const entity of ["delivery_documents", "delivery_lines", "delivery_sources"]) {
    const partial = { ...data };
    delete partial[entity];
    assert.throws(() => buildBudgetReport(partial, selection(), config({ basis: "manualEstimate" }), [manual({}), pCost]), error =>
      error.message.includes("budget_delivery_entities_missing") && error.message.includes(entity));
  }
  const full = buildBudgetReport(data, selection(), config({ basis: "manualEstimate" }), [manual({}), pCost, qCost]);
  assert.equal(cost(full).number, "100.00");
  assert.equal(draft(full), "false");
});

test("F2 跨包件合行实际：按已保存来源的数量与金额归到各包件，未分配残余保留（包件未知时报缺项不静默）", () => {
  const pkgCost = (packageId) => estimate({ scopeKey: `package:prj_a/${packageId}`, package: packageId });
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  data.delivery_lines[1].values.package = null; // 合行：行包件为空，来源仍指向所选包件义务
  const merged = buildBudgetReport(data, selection({ packageId: "pkg_p" }), config(), [pkgCost("pkg_p")]);
  assert.equal(sales(merged).number, "153.33"); // 实际 40.89 经来源归到 pkg_p，不再被包件筛选丢掉
  assert.equal(draft(merged), "false");
  // 两包件来源 + 未分配残余：整行 10 件 102.22 → pkg_p 4 件 40.89、pkg_q 3 件 30.66、残余 3 件 30.67（最终整数差额）
  const multi = base();
  multi.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }));
  multi.obligations.push(row("obl_q", { package: "pkg_q", material: "mat_a", quantity: "5", unit: "件", source_key: "S2" }), row("obl_p2", { package: "pkg_p", material: "mat_a", quantity: "5", unit: "件", source_key: "S3" }));
  multi.delivery_documents.push(document("d2", "delivery_confirmed", "D2", "2026-01-21"));
  multi.delivery_lines.push(line("d2", 1, "10", "10222", { package: null }));
  multi.delivery_sources.push(source("l_d2_1", 1, "4", "4089", { obligation: "obl_p2", plan_item: null }), { ...source("l_d2_1", 2, "3", "3066", { obligation: "obl_q", plan_item: null }), id: "s_l_d2_2" });
  const p = buildBudgetReport(multi, selection({ packageId: "pkg_p" }), config(), [pkgCost("pkg_p")]);
  assert.equal(sales(p).number, "194.22"); // 153.33 + D2 已归属 pkg_p 的 40.89；残余 3 件包件未知 → 报缺项不计入
  assert.ok(p.issues.some((issue) => issue.includes("delivery_unallocated") && issue.includes("3 件")));
  const q = buildBudgetReport(multi, selection({ packageId: "pkg_q" }), config(), [pkgCost("pkg_q")]);
  assert.equal(sales(q).number, "30.66");
  assert.ok(q.issues.some((issue) => issue.includes("delivery_unallocated")));
  // 项目级：残余留在项目（包件未知），三部分之和恰为整行 102.22 → 153.33 + 102.22
  const all = buildBudgetReport(multi, selection(), config(), [estimate()]);
  assert.equal(sales(all).number, "255.55"); // 153.33 + 整行 102.22
  assert.equal(draft(all), "false");
  assert.ok(!all.issues.some((issue) => issue.includes("delivery_unallocated")));
  assert.ok(all.sections[0].rows[0].sources.some((item) => item.entity === "delivery_sources" && item.id === "s_l_d2_2"));
});

test("F3 开放指令未分配残余：无来源/未分配部分纳入交付预测与计数（金额取最终整数差额），包件未知时报缺项", () => {
  const data = base();
  data.delivery_documents.push(document("ins2", "instruction_open", "INS-2", "2026-01-06"));
  data.delivery_lines.push(line("ins2", 1, "2", "2044")); // 无来源：整行 2 件 20.44 都是残余
  const whole = buildBudgetReport(data, selection(), config(), [estimate()]);
  assert.equal(sales(whole).number, "173.77"); // 153.33 + 20.44
  assert.equal(draft(whole), "false");
  const unit = estimate({ kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null, unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" });
  assert.equal(cost(buildBudgetReport(data, selection(), config(), [unit])).number, "42.50"); // 计数 15 + 2
  // 部分分配：5 件 51.11，来源 3 件（自有义务，无计划项）→ 30.67；残余 2 件 = 51.11 − 30.67 = 20.44
  data.obligations.push(row("obl_p2", { package: "pkg_p", material: "mat_a", quantity: "5", unit: "件", source_key: "S2" }));
  data.delivery_documents.push(document("ins3", "instruction_open", "INS-3", "2026-01-07"));
  data.delivery_lines.push(line("ins3", 1, "5", "5111"));
  data.delivery_sources.push(source("l_ins3_1", 1, "3", "3067", { obligation: "obl_p2", plan_item: null }));
  const partial = buildBudgetReport(data, selection(), config(), [estimate()]);
  assert.equal(sales(partial).number, "224.88"); // 173.77 + 30.67 + 20.44
  assert.equal(draft(partial), "false");
  assert.equal(cost(buildBudgetReport(data, selection(), config({ basis: "manualEstimate" }), [unit])).number, "55.00"); // 15 + 2 + (3 + 2)
  // 合行（package=null）的残余：包件未知 → 项目级计入，按包筛选时报缺项不计入，已归属部分照常
  data.delivery_lines[2].values.package = null;
  const project = buildBudgetReport(data, selection(), config(), [estimate()]);
  assert.equal(sales(project).number, "224.88");
  assert.ok(!project.issues.some((issue) => issue.includes("delivery_unallocated")));
  const pkg = buildBudgetReport(data, selection({ packageId: "pkg_p" }), config(), [estimate({ scopeKey: "package:prj_a/pkg_p", package: "pkg_p" })]);
  assert.equal(sales(pkg).number, "204.44"); // 173.77 + 30.67；残余 20.44 包件未知未计入
  assert.ok(pkg.issues.some((issue) => issue.includes("delivery_unallocated") && issue.includes("INS-3")));
});

test("F4 未归属票据只影响其可能属于的范围：票头/归属明确指向其他包件时不阻塞本包冻结，票头为空仍报", () => {
  const pkgCost = estimate({ scopeKey: "package:prj_a/pkg_p", package: "pkg_p" });
  const sourced = withRequest(base());
  const data = { ...sourced.data, packages: [...sourced.data.packages, row("pkg_q", { code: "Q", project: "prj_a" })] };
  const looseInvoice = (rows, extra) => apply(rows, saveActualInvoice(rows, invoiceFactsFromRows(rows), actual({ id: id.invoice("new"), ...extra }))).data;
  const run = (rows, sel = selection({ packageId: "pkg_p" })) => buildBudgetReport(rows, sel, invoiceConfig(), [pkgCost]);
  const other = run(looseInvoice(data, { packageId: id.package("pkg_q") }));
  assert.equal(sales(other).number, "100.00");
  assert.equal(draft(other), "false"); // 票头明确指向 pkg_q：未归属部分不影响 pkg_p
  assert.ok(!other.issues.some((issue) => issue.includes("invoice_unattributed")));
  const sharedAgreement = { ...data, package_agreement_bindings: [...data.package_agreement_bindings, row("b2", { package: "pkg_q", agreement: "agr_c" })] };
  const otherInAgreement = run(looseInvoice(sharedAgreement, { packageId: id.package("pkg_q"), agreementId: id.agreement("agr_c") }), selection({ agreementId: "agr_c", packageId: "pkg_p" }));
  assert.ok(!otherInAgreement.issues.some((issue) => issue.includes("invoice_unattributed")), "同合同的另一个包件不影响所选包件");
  const here = run(looseInvoice(data, { packageId: id.package("pkg_p") }));
  assert.ok(here.issues.some((issue) => issue.includes("invoice_unattributed")));
  const unknownHeader = run(looseInvoice(data, {}));
  assert.ok(unknownHeader.issues.some((issue) => issue.includes("invoice_unattributed"))); // 票头为空：无法排除
  // 项目级选择：另一项目的包件票头不影响本项目
  const otherProject = { ...data, projects: [...data.projects, row("prj_b", { code: "B", name: "乙项目", customer: "pty_c", category: "标准" })], packages: [...data.packages, row("pkg_z", { code: "Z", project: "prj_b" })] };
  const projectA = run(looseInvoice(otherProject, { packageId: id.package("pkg_z") }), selection({ projectId: "prj_a" }));
  assert.equal(draft(projectA), "false");
  assert.ok(!projectA.issues.some((issue) => issue.includes("invoice_unattributed")));
});

test("交付预测按销售币种排除金额，但材料成本保留外币开放指令的数量", () => {
  const data = base();
  data.delivery_documents.push(document("usd", "instruction_open", "USD-2", "2026-01-06"));
  data.delivery_lines.push(line("usd", 1, "2", "2044", { currency: "USD" }));
  const unit = estimate({ kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null,
    unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" });
  const report = buildBudgetReport(data, selection(), config(), [unit]);
  assert.equal(sales(report).number, "153.33");
  assert.equal(cost(report).number, "42.50");
  assert.ok(report.issues.some(issue => issue.includes("currency_mismatch")));
});

test("另一包件本月超占计划只影响包含该义务的预算", () => {
  const data = base();
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }));
  data.obligations.push(row("obl_q", { package: "pkg_q", material: "mat_a", quantity: "3", unit: "件", source_key: "SQ" }));
  data.delivery_series.push(row("sq", { package: "pkg_q", current_version: "plv_q" }));
  data.delivery_plan_versions.push(row("plv_q", { series: "sq", version: 1 }));
  data.delivery_plan_logical_items.push(row("lgq", { series: "sq", obligation: "obl_q" }));
  data.delivery_plan_items.push(row("pli_q", { plan_version: "plv_q", logical_item: "lgq", obligation: "obl_q", share: 1, quantity: "1", plan_date: "2026-01-31" }));
  data.delivery_documents.push(document("insq", "instruction_open", "INS-Q", "2026-01-08"));
  data.delivery_lines.push(line("insq", 1, "2", "2044", { package: "pkg_q" }));
  data.delivery_sources.push(source("l_insq_1", 1, "2", "2044", { obligation: "obl_q", plan_item: "pli_q" }));
  const report = id => buildBudgetReport(data, selection({ packageId: id }), config(),
    [estimate({ scopeKey: `package:prj_a/${id}`, package: id })]);
  assert.ok(report("pkg_q").issues.some(issue => issue.includes("reservation_over_plan")));
  const selected = report("pkg_p");
  assert.equal(sales(selected).number, "153.33");
  assert.equal(draft(selected), "false");
});

test("按合同查询历史预算时仅包括截止日已绑定的包件", () => {
  const data = base();
  data.package_agreement_bindings[0].values.bound_date = "2026-02-01";
  for (const scope of [{ agreementId: "agr_c" }, { projectId: "prj_a", agreementId: "agr_c", packageId: "pkg_p" }]) {
    const before = buildBudgetReport(data, selection(scope), config(), []);
    assert.equal(before.sections[0].rows.length, 0);
    assert.ok(before.issues.some(issue => issue.includes("projects_missing")));
  }
  data.package_agreement_bindings[0].values.bound_date = "2026-01-31";
  const onDate = buildBudgetReport(data, selection({ agreementId: "agr_c", packageId: "pkg_p" }), config(), []);
  assert.equal(sales(onDate).number, "153.33");
});

test("未排期的剩余计划保留明确缺项，不能冻结成完整的月度预测", () => {
  const data = base();
  data.delivery_plan_items[1].values.plan_date = null;
  const report = buildBudgetReport(data, selection(), config(), [estimate()]);
  assert.ok(report.issues.some(issue => issue.includes("plan_date_missing")));
  assert.equal(draft(report), "true");
});

test("P1-A 开票计划项无日期：仍有未申请余量 → 报缺项且预测未知（不静默跳过）；已全部被占用无需日期；无关范围不报", () => {
  const sourced = withRequest(base());
  Object.assign(sourced.data, invoicePlanRows());
  const dated = buildBudgetReport(sourced.data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(dated).number, "150.00"); // 申请剩余 100 + 未申请 5 × 快照单价 10
  assert.equal(dated.issues.length, 0);
  sourced.data.invoice_plan_items[0].values.plan_date = null;
  const undated = buildBudgetReport(sourced.data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(undated), null); // 未申请 5 件无法归月：不以 100.00 冒充完整值
  assert.ok(undated.issues.some(issue => issue.includes("[plan_date_missing]") && issue.includes("ipli_1") && issue.includes("未申请 5 无计划日期")));
  assert.equal(draft(undated), "true");
  assert.ok(undated.sections[0].rows[0].sources.some(item => item.entity === "invoice_plan_items" && item.id === "ipli_1"));
  // 已全部被申请占用（15 件）：空日期项无未申请余量，无需日期
  const full = withRequest(base(), { shareQuantity: "15", line: { quantity: "15", expectedNetAmount: "15000", expectedGrossAmount: "15000" } });
  Object.assign(full.data, invoicePlanRows());
  full.data.invoice_plan_items[0].values.plan_date = null;
  const occupied = buildBudgetReport(full.data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(occupied).number, "150.00");
  assert.equal(occupied.issues.length, 0);
  // 无关范围：另一包件义务的无日期计划项（可定位到项目但不在所选包件内）不报、不出行
  sourced.data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }));
  sourced.data.obligations.push(row("obl_q", { package: "pkg_q", material: "mat_a", quantity: "5", unit: "件", source_key: "S2" }));
  sourced.data.invoice_plan_items.push(row("ipli_q", { plan_version: "iplv_1", obligation: "obl_q", quantity: "5", plan_date: null }));
  const scoped = buildBudgetReport(sourced.data, selection({ packageId: "pkg_p" }), invoiceConfig(), [estimate()]);
  assert.equal(scoped.sections[0].rows.length, 1);
  assert.ok(!scoped.issues.some(issue => issue.includes("ipli_q")));
  assert.ok(scoped.issues.some(issue => issue.includes("ipli_1")));
  // 混合适用：有日期项被精确来源占用完不报；同义务另一无日期项仍有余量 → 只报该项（不按 FIFO 猜给有日期项）
  const mixed = base();
  Object.assign(mixed, invoicePlanRows());
  mixed.invoice_plan_items[0].values.quantity = "10";
  mixed.invoice_plan_items.push(row("ipli_2", { plan_version: "iplv_1", obligation: "obl_o", quantity: "5", plan_date: null }));
  const mixedReport = buildBudgetReport(withRequest(mixed, { share: { kind: "planItem", planItemId: id.planItem("ipli_1"), planVersionId: id.planVersion("iplv_1") } }).data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(mixedReport), null);
  assert.deepEqual(mixedReport.issues.filter(issue => issue.includes("plan_date_missing")).map(issue => issue.match(/ipli_\d/)[0]), ["ipli_2"]);
});

test("P1-B 包件改派：按包件/合同筛选保留事实项目快照的历史行（混合适用事实）；无关项目不出零行；项目+包件/合同组合只出所选项目", () => {
  const data = reassigned();
  const estimates = [estimate({ scopeKey: "package:prj_a/pkg_p", package: "pkg_p" }), estimateB()];
  const numbers = (report) => report.sections[0].rows.map(item => item.cells[4].number);
  const all = buildBudgetReport(data, selection(), config(), estimates);
  assert.deepEqual(numbers(all), ["102.22", "20.44"]);
  assert.equal(all.issues.length, 0);
  // 仅按包件 / 仅按合同：历史快照项目 A 的实际与当前项目 B 的实际都在，不再只剩 B
  for (const scope of [{ packageId: "pkg_p" }, { agreementId: "agr_c" }]) {
    const report = buildBudgetReport(data, selection(scope), config(), estimates);
    assert.deepEqual(numbers(report), ["102.22", "20.44"]);
    assert.deepEqual(report.sections[0].rows.map(item => item.cells[3]), ["A 合成项目", "B 合成项目乙"]);
    assert.deepEqual(report.sections[0].rows.map(item => item.cells[5].number), ["50.00", "50.00"]);
    assert.equal(report.sections[0].totals[0].cells[4].number, "122.66");
    assert.equal(report.issues.length, 0);
    assert.ok(report.sections[0].rows[0].sources.some(item => item.entity === "delivery_lines" && item.id === "l_dlv_1"));
  }
  // 明确查历史项目 A + 已改派的包件：前置“项目 ∩ 包件当前项目”为空，仍须按快照出 A 行；改前报 projects_missing 零行
  const history = buildBudgetReport(data, selection({ projectId: "prj_a", packageId: "pkg_p" }), config(), estimates);
  assert.deepEqual(numbers(history), ["102.22"]);
  assert.equal(history.issues.length, 0);
  // 组合筛选：显式项目只出该项目（含其历史快照事实），显式项目 + 合同同样
  assert.deepEqual(numbers(buildBudgetReport(data, selection({ projectId: "prj_b", packageId: "pkg_p" }), config(), [estimateB()])), ["20.44"]);
  assert.deepEqual(numbers(buildBudgetReport(data, selection({ projectId: "prj_a", agreementId: "agr_c" }), config(), [estimates[0]])), ["102.22"]);
  // 日期不匹配的合同：绑定晚于截止日 → 该包件不属所选合同，显式历史项目也不带出行
  const late = reassigned();
  late.package_agreement_bindings[0].values.bound_date = "2026-02-01";
  for (const scope of [{ projectId: "prj_a", agreementId: "agr_c" }, { agreementId: "agr_c" }, { projectId: "prj_b", agreementId: "agr_c" }]) {
    const report = buildBudgetReport(late, selection(scope), config(), estimates);
    assert.equal(report.sections[0].rows.length, 0, JSON.stringify(scope));
    assert.ok(report.issues.some(issue => issue.includes("projects_missing")));
  }
  assert.deepEqual(numbers(buildBudgetReport(late, selection({ projectId: "prj_a", packageId: "pkg_p" }), config(), estimates)), ["102.22"]);
  // 无关项目：表里的其他项目、仅其他月份有事实的项目都不出零行
  const unrelated = reassigned();
  unrelated.projects.push(row("prj_c", { code: "C", name: "无关项目", customer: "pty_c", category: "标准" }));
  unrelated.delivery_lines.push(line("dlv_feb", 1, "1", "1022", { project: "prj_c", document: "dlv_feb" }));
  unrelated.delivery_sources.push(source("l_dlv_feb_1", 1, "1", "1022", { plan_item: "pli_1" }));
  unrelated.delivery_documents.push(document("dlv_feb", "delivery_confirmed", "DLV-FEB", "2026-02-10"));
  const scoped = buildBudgetReport(unrelated, selection({ packageId: "pkg_p" }), config(), estimates);
  assert.equal(scoped.sections[0].rows.length, 2);
  // 按成本范围：历史项目的 unitCost 须作用于该项目的同格计数（改前被静默丢弃，无任何缺项）
  const unitA = estimate({ id: "be_ua", kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a", periodMinor: null, unitCost: "2.5", basis: null, package: "pkg_p", material: "mat_a" });
  const counted = buildBudgetReport(unrelated, selection({ packageId: "pkg_p" }), config({ basis: "manualEstimate" }), [unitA, { ...unitA, id: "be_ub", scopeKey: "material:prj_b/pkg_p/mat_a", project: "prj_b" }]);
  assert.deepEqual(counted.sections[0].rows.map(item => item.cells[5].number), ["25.00", "5.00"]);
  assert.ok(!counted.issues.some(issue => /cost_scope_uncovered|cost_count_missing|cost_basis_missing/.test(issue)));
});

test("P1-C 来源保存义务关联即占用开票计划（列批来源不再漏扣）；重复来源逐份占用、兑现实际不重复扣减；列批直接归属对称", () => {
  const data = base();
  data.column_batches.push(row("cb1", { package: "pkg_p" }));
  Object.assign(data, invoicePlanRows());
  const batchShare = { id: "rs_one", source: { kind: "columnBatch", columnBatchId: id.batch("cb1") }, quantity: "10", obligationId: id.obligation("obl_o") };
  const sourced = withRequest(data, { shares: [batchShare] });
  assert.equal(invoiceFactsFromRows(sourced.data).requestSources[0].source.kind, "columnBatch");
  const report = buildBudgetReport(sourced.data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(report).number, "150.00"); // 申请剩余 100 + 未申请 5 × 快照单价 10（改前 250.00 且无缺项）
  assert.equal(report.issues.length, 0);
  assert.match(report.sections[0].rows[0].cells[6], /计划未被申请占用 5 件/);
  // 重复项：两份列批份额各自占用（10 + 5 = 15），计划无未申请余量
  const twice = withRequest(data, { shares: [batchShare, { ...batchShare, id: "rs_two", quantity: "5" }], line: { quantity: "15", expectedNetAmount: "15000", expectedGrossAmount: "15000" } });
  const full = buildBudgetReport(twice.data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(full).number, "150.00");
  assert.doesNotMatch(full.sections[0].rows[0].cells[6], /计划未被申请占用/);
  // 兑现实际归属到申请来源：已执行量已含在来源占用里，只扣一次
  const after = buildBudgetReport(issueBlue(sourced.data, sourced, "10", "10000").data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(after).number, "150.00"); // 实际 100 + 未申请 50
  assert.equal(after.issues.length, 0);
  // 对称：蓝票直接归属到列批且保存义务关联 → 同样占用（申请 10 + 直开 5 = 计划 15）；未保存义务关联的列批归属（可能本就无计划）不扣减、不报缺项
  const facts = invoiceFactsFromRows(sourced.data);
  const saved = apply(sourced.data, saveActualInvoice(sourced.data, facts, actual({ lines: [invoiceLine({ quantity: "5", netAmount: "5000", grossAmount: "5000" })] }))).data;
  const stored = invoiceFactsFromRows(saved);
  const blue = stored.invoices.at(-1);
  const direct = (extra) => apply(saved, attributeInvoice(saved, stored, { invoiceId: blue.id, lineId: blue.lineIds[0], shares: [{ id: "ial_1", owner: { kind: "columnBatch", columnBatchId: id.batch("cb1") }, quantity: "5", ...extra }] })).data;
  const linked = buildBudgetReport(direct({ obligationId: id.obligation("obl_o") }), selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(linked).number, "150.00"); // 申请剩余 100 + 实际 50，计划已无未申请余量（改前 250.00）
  assert.equal(linked.issues.length, 0);
  assert.doesNotMatch(linked.sections[0].rows[0].cells[6], /计划未被申请占用/);
  const unplanned = buildBudgetReport(direct({}), selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(unplanned).number, "200.00"); // 无法定位计划的直开不扣减：申请 100 + 实际 50 + 未申请 50
  assert.equal(unplanned.issues.length, 0);
});

test("F6 客户列显示关联往来单位的「编码 · 名称」而不打印外键；关联缺失或不可解析保留“待补”", () => {
  const data = base();
  const customer = (rows) => buildBudgetReport(rows, selection(), config(), [estimate()]).sections[0].rows[0].cells[2];
  assert.equal(customer(data), "C · 合成客户");
  assert.ok(buildBudgetReport(data, selection(), config(), [estimate()]).sections[0].rows[0].sources.some((item) => item.entity === "parties" && item.id === "pty_c"), "往来单位行仍作为来源保留");
  data.parties[0].values = { code: "C", kind: "customer" };
  assert.equal(customer(data), "C"); // 缺名称时只显示编码
  data.projects[0].values.customer = "pty_missing";
  assert.equal(customer(data), "待补"); // 外键指向不存在的往来单位：不把外键当客户名
  data.projects[0].values.customer = "pty_c";
  data.parties[0].values.name = "";
  data.parties[0].values.code = " ";
  assert.equal(customer(data), "待补");
  data.projects[0].values.customer = null;
  assert.equal(customer(data), "待补");
});

test("F5 申请行与义务数量口径核对：单位/已知物料不一致不按数量抵扣、不取价，相关未兑现计划余量未知；金额型行不挪用数量价格；已归属实际保真", () => {
  const data = base();
  data.column_batches.push(row("cb1", { package: "pkg_p" }));
  Object.assign(data, invoicePlanRows());
  // 真实保存：10 kg（单价 10）的列批申请关联到 15 件义务 → 改前把 10 kg 当 10 件抵扣、剩余 5 件按 kg 单价预测 150.00 且无缺项
  const kgShare = { id: "rs_one", source: { kind: "columnBatch", columnBatchId: id.batch("cb1") }, quantity: "10", obligationId: id.obligation("obl_o") };
  const kg = withRequest(data, { shares: [kgShare], line: { materialUnit: "kg" } });
  const mismatch = buildBudgetReport(kg.data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(mismatch), null, "不能把 10 kg 当 10 件抵扣后按 kg 单价预测剩余 5 件");
  assert.equal(draft(mismatch), "true");
  assert.match(mismatch.issues.find((value) => value.includes("request_scope_mismatch")), /开票计划项 ipli_1：申请 REQ 行 .* 单位 kg ≠ 义务 件，不按数量抵扣，未申请余量未知/);
  assert.ok(!mismatch.issues.some((value) => /price_unavailable|plan_asof_unrebuildable/.test(value)), "口径冲突是单一明确原因，不量加缺价/时点缺项");
  const active = withRequest(kg.data, { requestNo: "NORMAL", shareQuantity: "5",
    line: { quantity: "5", expectedNetAmount: "5000", expectedGrossAmount: "5000" } });
  for (const action of ["closeRequest", "cancelRequest"]) {
    const released = apply(active.data, requestAction(active.data, invoiceFactsFromRows(active.data),
      action, kg.requestId, "合成释放", "2026-01-31")).data;
    const forecast = buildBudgetReport(released, selection(), invoiceConfig(), [estimate()]);
    assert.deepEqual(forecast.issues, []);
    assert.equal(sales(forecast).number, "150.00");
  }
  for (const date of ["2026-01-25", "2026-02-01", null]) {
    const data = apply(active.data, requestAction(active.data, invoiceFactsFromRows(active.data),
      "closeRequest", kg.requestId, "合成关闭", date)).data;
    const report = buildBudgetReport(data, selection(), invoiceConfig(), [estimate()]);
    if (date === "2026-01-25") assert.equal(sales(report).number, "150.00");
    else {
      assert.equal(sales(report), null);
      assert.equal(draft(report), "true");
    }
  }
  // 已归属实际保真：kg 申请由票面 kg 的蓝票全额兑现（域内单位一致校验通过），无计划时实际 100.00 照常计入、无缺项
  const execute = (source, quantity = "10", minor = "10000") => {
    const facts = invoiceFactsFromRows(source.data);
    const saved = apply(source.data, saveActualInvoice(source.data, facts, actual({ lines: [invoiceLine({ faceUnit: "kg", quantity, netAmount: minor, grossAmount: minor })] }))).data;
    const stored = invoiceFactsFromRows(saved);
    const blue = stored.invoices.at(-1);
    return apply(saved, attributeInvoice(saved, stored, { invoiceId: blue.id, lineId: blue.lineIds[0], shares: [{ id: "ial_1", owner: { kind: "requestSource", requestId: source.requestId, requestSourceId: source.sourceId }, quantity }] })).data;
  };
  const partial = execute(kg, "4", "4000");
  const closed = apply(partial, requestAction(partial, invoiceFactsFromRows(partial),
    "closeRequest", kg.requestId, "合成部分执行后关闭", "2026-01-20")).data;
  const closedForecast = buildBudgetReport(closed, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(closedForecast), null);
  assert.ok(closedForecast.issues.some(issue => issue.includes("request_scope_mismatch")));
  const bare = base();
  bare.column_batches.push(row("cb1", { package: "pkg_p" }));
  const bareRequest = withRequest(bare, { shares: [kgShare], line: { materialUnit: "kg" } });
  assert.equal(sales(buildBudgetReport(bareRequest.data, selection(), invoiceConfig(), [estimate()])).number, "100.00", "无相关计划时口径不参与判断：申请剩余照常 100.00");
  const executed = buildBudgetReport(execute(bareRequest), selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(executed).number, "100.00");
  assert.equal(executed.issues.length, 0);
  // 有计划且已兑现：计划部分仍未知，不把冲突来源当作已抵扣
  const done = buildBudgetReport(execute(kg), selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(done), null);
  assert.ok(done.issues.some((value) => value.includes("request_scope_mismatch")));
  // 已知物料不一致（行物料 mat_b ≠ 义务 mat_a）同样不抵扣、不取价
  data.materials.push(row("mat_b", { code: "B", name: "物料乙", unit: "件" }));
  const otherMaterial = buildBudgetReport(withRequest(data, { line: { materialId: id.material("mat_b") } }).data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(otherMaterial), null);
  assert.match(otherMaterial.issues.find((value) => value.includes("request_scope_mismatch")), /物料 mat_b ≠ 义务 mat_a/);
  // 金额型申请（数量 0）即使带单价快照也不占用计划、不借出单价：15 件未申请且无数量价 → 缺价未知（改前按其单价算 200.00 且无缺项）
  const amountPlan = withRequest(base(), { shares: [{ id: "rs_one", source: { kind: "obligation", obligationId: id.obligation("obl_o") }, weight: 1 }], line: requestLine({ basis: "amount", quantity: "0", expectedNetAmount: "5000", expectedTaxAmount: "0", expectedGrossAmount: "5000", priceSnapshot: { taxBasis: "exclusive", unitPrice: "10", inclusiveUnitPrice: null, taxRate: "0" } }) });
  Object.assign(amountPlan.data, invoicePlanRows());
  const amount = buildBudgetReport(amountPlan.data, selection(), invoiceConfig(), [estimate()]);
  assert.equal(sales(amount), null);
  assert.ok(amount.issues.some((value) => value.includes("price_unavailable")));
  assert.ok(!amount.issues.some((value) => value.includes("request_scope_mismatch")));
});

const unitCostEstimate = (extra = {}) => estimate({ id: "unit_cost", kind: "unitCost", scopeKey: "material:prj_a/pkg_p/mat_a",
  periodMinor: null, unitCost: "2.50", basis: "合成报价单注明每件 2.50", package: "pkg_p", material: "mat_a", ...extra });
const manualSalesEstimate = (extra = {}) => estimate({ id: "manual_sales", kind: "periodSales", periodMinor: "32110", ...extra });
const manualBudget = (data, selected = selection(), inputs = [manualSalesEstimate(), unitCostEstimate()], settings = {}) =>
  buildBudgetReport(data, selected, config({ basis: "manualEstimate", cutoff: selected.asOf, ...settings }), inputs);
const projectReportSources = (report) => report.sections[0].rows[0].sources;
const bySource = (report) => new Map(projectReportSources(report).map(({ entity, id, digest }) => [entity + "/" + id, digest]));

function registerActual(data, documentNo, date, extra = {}) {
  const plan = registerDelivery(data, deliveryFactsFromRows(data), { documentNo, agreement: "agr_c", date, lines: [
    { packageId: "pkg_p", material: "mat_a", purpose: "normal", quantity: "2", unitPrice: "10.2215",
      currency: "CNY", taxBasis: "exclusive", taxRate: "0", sources: [], ...extra },
  ] });
  const saved = apply(data, { plan }).data;
  const document = saved.delivery_documents.find(({ values }) => values.document_no === documentNo);
  const line = saved.delivery_lines.find(({ values }) => values.document === document.id);
  return { data: saved, document, line };
}

test("同格预算按原始单位计数，人工销售、缺项与正式冻结资格各自一致", async () => {
  const data = base();
  const before = manualBudget(data);
  assert.deepEqual(cost(before), { number: "37.50" }); // 开放 10 件 + 未下达 5 件
  const beforeSources = bySource(before);
  assert.equal(beforeSources.get("delivery_sources/s_l_ins_1"), "guard-s_l_ins_1");
  assert.equal(beforeSources.get("delivery_plan_items/pli_2"), "guard-pli_2");
  assert.equal(beforeSources.get("obligations/obl_o"), "guard-obl_o");

  const same = registerActual(data, "实际-件", "2026-01-08");
  assert.equal(same.line.values.unit, "件");
  assert.deepEqual(cost(manualBudget(same.data)), { number: "42.50" });

  data.materials[0].values.unit = "箱";
  assert.deepEqual(cost(manualBudget(data)), { number: "37.50" }); // 改物料主档不回写历史计量
  const mixed = registerActual(data, "实际-箱", "2026-01-08");
  assert.equal(mixed.line.values.unit, "箱");
  const report = manualBudget(mixed.data);
  assert.deepEqual(report.sections[0].columns, [...T06_COLUMNS]);
  assert.deepEqual(sales(report), { number: "321.10" });
  assert.equal(cost(report), null);
  assert.deepEqual(report.sections[0].totals[0].cells.slice(4, 6), [{ number: "321.10" }, null]);
  assert.equal(draft(report), "true");
  assert.equal(report.issues.length, 1);
  assert.match(report.issues[0], /项目 A · 合成项目.*包件 P.*物料 A · 配件/);
  assert.match(report.issues[0], /2 箱、15 件.*核对原交付行与义务单位/);
  assert.ok(report.sections[0].rows[0].cells[6].includes(report.issues[0].split("] ")[1]));
  assert.equal(bySource(report).get("delivery_lines/" + mixed.line.id), mixed.line.digest);
  await assert.rejects(freezeEdition({ dataset: report, selection: selection(), revisions: {} }, "mixed-cost"), /缺项草稿/);

  const independent = manualBudget(mixed.data, selection(), [manualSalesEstimate(), estimate()]);
  assert.deepEqual(cost(independent), { number: "50.00" });
  assert.equal(draft(independent), "false");
  assert.ok(!projectReportSources(independent).some(({ entity }) => entity.startsWith("delivery_")));
  const otherScopes = structuredClone(mixed.data);
  otherScopes.projects.push(row("prj_b", { code: "B", name: "其他合成项目" }));
  otherScopes.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }), row("pkg_r", { code: "R", project: "prj_b" }));
  otherScopes.delivery_documents.push(document("in_scope", "delivery_confirmed", "其他包件", "2026-01-10"),
    document("out_scope", "delivery_confirmed", "其他项目", "2026-01-10"));
  otherScopes.delivery_lines.push(line("in_scope", 1, "2", "2044", { package: "pkg_q", unit: "千克" }),
    line("out_scope", 1, "2", "2044", { package: "pkg_r", project: "prj_b", unit: "箱" }));
  const packageCost = estimate({ id: "p_cost", package: "pkg_p", scopeKey: "package:prj_a/pkg_p" });
  const otherPrice = unitCostEstimate({ package: "pkg_q", scopeKey: "material:prj_a/pkg_q/mat_a" });
  const separate = manualBudget(otherScopes, selection({ projectId: "prj_a" }), [manualSalesEstimate(), packageCost, otherPrice]);
  assert.deepEqual(cost(separate), { number: "55.00" });
  assert.equal(draft(separate), "false");
  assert.ok(bySource(separate).has("delivery_lines/l_in_scope_1"));
  assert.ok(!bySource(separate).has("delivery_lines/l_out_scope_1"));
  assert.ok(!bySource(separate).has("delivery_lines/" + mixed.line.id)); // 已由期间成本覆盖，不取该包交付计数

  const overlapping = manualBudget(mixed.data, selection(), [manualSalesEstimate(), estimate(), unitCostEstimate()]);
  assert.equal(cost(overlapping), null);
  assert.ok(overlapping.issues.some(issue => issue.includes("cost_basis_conflict")));
});

test("销售退回沿原交付单位，净零限同一单位，覆盖检查也不得跨单位抵消", () => {
  const data = base();
  data.delivery_plan_items = [];
  data.delivery_documents = [];
  data.delivery_lines = [];
  data.delivery_sources = [];
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }));
  const original = registerActual(data, "上月原交付", "2025-12-21");
  const sameMaster = structuredClone(original.data);
  original.data.materials[0].values.unit = "箱";
  const unrelatedCost = estimate({ id: "pkg_q_cost", package: "pkg_q", scopeKey: "package:prj_a/pkg_q" });

  for (const [facts, unit] of [[sameMaster, "件"], [original.data, "箱"]]) {
    const originalLine = deliveryFactsFromRows(facts).lines[0];
    const returned = registerActual(facts, "本月退回", "2026-01-12", { purpose: "salesReturn", originalLine: originalLine.id });
    const reshipment = registerActual(returned.data, "本月另行交付", "2026-01-17");
    assert.equal(returned.line.values.unit, "件");
    assert.equal(reshipment.line.values.unit, unit);
    const early = manualBudget(reshipment.data, selection({ asOf: "2026-01-16" }));
    assert.deepEqual(cost(early), { number: "-5.00" });
    assert.deepEqual(sales(early), { number: "321.10" });
    assert.equal(bySource(early).get("delivery_lines/" + returned.line.id), returned.line.digest);
    assert.ok(!bySource(early).has("delivery_lines/" + original.line.id));
    assert.ok(!bySource(early).has("delivery_lines/" + reshipment.line.id));

    const late = manualBudget(reshipment.data);
    assert.equal(draft(late), unit === "件" ? "false" : "true");
    const coverage = manualBudget(reshipment.data, selection(), [manualSalesEstimate(), unrelatedCost]);
    if (unit === "件") {
      assert.deepEqual(cost(late), { number: "0.00" });
      assert.deepEqual(cost(coverage), { number: "50.00" });
      const zero = auditRows(late).find(item => String(item.cells[1]).startsWith("单价材料成本"));
      assert.deepEqual(zero.cells.slice(2, 7), ["合计 0 件", "件", { number: "2.50" }, null, { number: "0.00" }]);
      const facts = auditRows(late).filter(item => ["本期实际交付", "本期销售退回"].includes(item.cells[1]));
      assert.deepEqual(facts.map(item => item.cells.slice(1, 4)), [["本期销售退回", "-2", "件"], ["本期实际交付", "2", "件"]]);
      assert.ok(facts.every(item => item.cells[6] === null));
    } else {
      assert.equal(cost(late), null);
      assert.match(late.issues[0], /-2 件、2 箱/);
      assert.equal(cost(coverage), null);
      assert.match(coverage.issues[0], /\[cost_scope_uncovered\].*-2 件、2 箱/);
      assert.equal(bySource(coverage).get("delivery_lines/" + reshipment.line.id), reshipment.line.digest);
    }
  }
});

function balancedUnits() {
  const data = base();
  data.delivery_plan_items = [];
  data.delivery_documents = [];
  data.delivery_lines = [];
  data.delivery_sources = [];
  const pieces = registerActual(data, "上月交付件", "2025-12-21");
  pieces.data.materials[0].values.unit = "箱";
  const boxes = registerActual(pieces.data, "上月交付箱", "2025-12-22");
  const original = deliveryFactsFromRows(boxes.data).lines;
  const returnPieces = registerActual(boxes.data, "退回件", "2026-01-12", { purpose: "salesReturn", originalLine: original.find(line => line.unit === "件").id });
  const returnBoxes = registerActual(returnPieces.data, "退回箱", "2026-01-13", { purpose: "salesReturn", originalLine: original.find(line => line.unit === "箱").id });
  const newBoxes = registerActual(returnBoxes.data, "补交箱", "2026-01-15");
  newBoxes.data.materials[0].values.unit = "件";
  const newPieces = registerActual(newBoxes.data, "补交件", "2026-01-17");
  const facts = [returnPieces, returnBoxes, newBoxes, newPieces].map(entry => entry.line);
  assert.deepEqual(facts.map(line => line.values.unit), ["件", "箱", "箱", "件"]);
  return { data: newPieces.data, facts };
}

test("各已知单位分别归零可签发，只有一组归零时仍不能跨单位套价", async () => {
  const { data, facts } = balancedUnits();
  const partial = manualBudget(data, selection({ asOf: "2026-01-16" }));
  assert.equal(cost(partial), null);
  assert.match(partial.issues[0], /-2 件、0 箱/);
  const report = manualBudget(data);
  assert.deepEqual(cost(report), { number: "0.00" });
  assert.deepEqual(sales(report), { number: "321.10" });
  assert.deepEqual(report.issues, []);
  assert.match(report.sections[0].rows[0].cells[6], /0 件、0 箱.*分别归零/);
  for (const line of facts) assert.equal(bySource(report).get("delivery_lines/" + line.id), line.digest);
  const plan = await freezeEdition({ dataset: report, selection: selection(), revisions: {} }, "zero-by-unit");
  assert.equal(plan.operations[0].entity, "report_editions");
});

test("未标明单位保留未知，不读取物料当前单位、不从手填说明猜测，也不把未知量相抵", () => {
  const data = base();
  data.delivery_documents = [];
  data.delivery_lines = [];
  data.delivery_sources = [];
  data.delivery_plan_items.shift();
  data.obligations[0].values.unit = null;
  const plan = manualBudget(data);
  assert.equal(cost(plan), null);
  assert.match(plan.issues[0], /缺计量单位.*5 单位待补/);
  assert.equal(bySource(plan).get("obligations/obl_o"), "guard-obl_o");
  assert.equal(bySource(plan).get("delivery_plan_items/pli_2"), "guard-pli_2");

  data.delivery_plan_items = [];
  data.delivery_documents.push(document("unmarked_old", "delivery_confirmed", "未明单位原单", "2025-12-21"),
    document("unmarked_return", "delivery_confirmed", "未明单位退回", "2026-01-12"));
  data.delivery_lines.push(line("unmarked_old", 1, "2", "2044", { unit: "" }),
    line("unmarked_return", 1, "2", "2044", { unit: "", purpose: "salesReturn", original_line: "l_unmarked_old_1" }));
  const single = manualBudget(data);
  assert.equal(cost(single), null);
  assert.match(single.issues[0], /-2 单位待补/);
  data.delivery_documents.push(document("unmarked_new", "delivery_confirmed", "未明单位另交", "2026-01-17"));
  data.delivery_lines.push(line("unmarked_new", 1, "2", "2044", { unit: "" }));
  const pair = manualBudget(data);
  assert.equal(cost(pair), null);
  assert.match(pair.issues[0], /-2 单位待补、2 单位待补/);
});

test("单据筛选只取选中实际或开放余量，全范围计未下达，退回不吃掉开放预约", () => {
  const initial = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  initial.delivery_documents.push(document("residual", "instruction_open", "无来源开放指令", "2026-01-07"));
  initial.delivery_lines.push(line("residual", 1, "2", "2044"));
  const originalLine = deliveryFactsFromRows(initial).lines.find(item => item.purpose === "normal" && item.quantity === "4");
  const returned = registerActual(initial, "销售退回", "2026-01-21", { purpose: "salesReturn", originalLine: originalLine.id });
  assert.deepEqual(cost(manualBudget(returned.data)), { number: "37.50" }); // 4 − 2 + 6 + 2 + 5
  const picked = manualBudget(returned.data, selection({ deliveryDocumentIds: ["dlv"] }));
  assert.deepEqual(cost(picked), { number: "10.00" });
  assert.equal(bySource(picked).get("delivery_sources/s_l_dlv_1"), "guard-s_l_dlv_1");
  for (const excluded of ["delivery_documents/ins", "delivery_documents/residual", "delivery_plan_items/pli_2", "delivery_lines/" + returned.line.id])
    assert.ok(!bySource(picked).has(excluded), excluded);
  const onlyReturn = manualBudget(returned.data, selection({ deliveryDocumentIds: [returned.document.id], deliveryKind: "actual" }));
  assert.deepEqual(cost(onlyReturn), { number: "-5.00" });
  assert.ok(!bySource(onlyReturn).has("delivery_lines/l_dlv_1"));
  const onlyOpen = manualBudget(returned.data, selection({ deliveryDocumentIds: ["ins"] }));
  assert.deepEqual(cost(onlyOpen), { number: "15.00" }); // Q−X(6)，不追加计划 5 或退回 2
  assert.ok(!bySource(onlyOpen).has("delivery_plan_items/pli_2"));
  const allOpen = manualBudget(returned.data, selection({ deliveryKind: "instruction" }));
  assert.deepEqual(cost(allOpen), { number: "20.00" });
  assert.equal(bySource(allOpen).get("delivery_lines/l_residual_1"), "guard-l_residual_1");
  const salesAndCost = buildBudgetReport(initial, selection({ deliveryDocumentIds: ["ins"] }), config(), [unitCostEstimate()]);
  assert.deepEqual(sales(salesAndCost), { number: "61.33" });
  assert.deepEqual(cost(salesAndCost), { number: "15.00" });
  assert.match(salesAndCost.sections[0].rows[0].cells[6], /计划未下达 5 件（按单据\/类别筛选，未下达部分不计金额/);
  assert.ok(!bySource(salesAndCost).has("delivery_plan_items/pli_2"));
});

test("非正常指令不占正常计划的有日期份额，不借用其价格或计为成本依据", () => {
  for (const [purpose, quantity] of [["gift", "10"], ["gift", "2"], ["afterSales", "10"], ["normal", "10"]]) {
    const data = base();
    data.delivery_plan_items[1].values.share = 2;
    data.delivery_lines[0].values.purpose = purpose;
    if (quantity === "2") {
      for (const row of [data.delivery_lines[0], data.delivery_sources[0]]) {
        Object.assign(row.values, { quantity, net_amount: "2044", gross_amount: "2044" });
      }
    }
    const manual = manualBudget(data);
    assert.deepEqual(cost(manual), { number: "37.50" }, purpose + "/" + quantity);
    assert.deepEqual(sales(manual), { number: "321.10" });
    assert.equal(draft(manual), "false");
    assert.equal(bySource(manual).has("delivery_sources/s_l_ins_1"), purpose === "normal");
    const forecast = buildBudgetReport(data, selection(), config(), [unitCostEstimate()]);
    assert.deepEqual(cost(forecast), { number: "37.50" });
    assert.deepEqual(sales(forecast), purpose === "normal" ? { number: "153.33" } : null);
    assert.equal(forecast.issues.some(issue => issue.includes("plan_date_missing")), false);
    assert.equal(forecast.issues.some(issue => issue.includes("price_unavailable")), purpose !== "normal");
  }
});

test("指令转移或关闭后的成本沿截止时点重建，排除的事实来源不进入预算", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  data.delivery_documents[0].values.phase = "instruction_transferred";
  data.delivery_documents[0].values.transferred_to = "moved";
  data.delivery_documents.push(document("moved", "instruction_open", "本月承接", "2026-01-25"),
    document("late", "delivery_confirmed", "次月独立交付", "2026-02-01"),
    document("gift", "delivery_confirmed", "本月赠品", "2026-01-22"));
  data.delivery_lines.push(line("moved", 1, "6", "6133"), line("late", 1, "2", "2044", { unit: "箱" }),
    line("gift", 1, "2", "2044", { unit: "箱", purpose: "gift" }));
  data.delivery_sources.push(source("l_moved_1", 1, "6", "6133", { transferred_from: "s_l_ins_1" }));
  const before = manualBudget(data, selection({ asOf: "2026-01-24" }));
  const after = manualBudget(data);
  for (const report of [before, after]) {
    assert.deepEqual(cost(report), { number: "37.50" });
    assert.ok(!bySource(report).has("delivery_lines/l_late_1"));
    assert.ok(!bySource(report).has("delivery_lines/l_gift_1"));
  }
  assert.equal(bySource(before).get("delivery_sources/s_l_ins_1"), "guard-s_l_ins_1");
  assert.ok(!bySource(before).has("delivery_sources/s_l_moved_1"));
  assert.equal(bySource(after).get("delivery_sources/s_l_moved_1"), "guard-s_l_moved_1");
  assert.ok(!bySource(after).has("delivery_sources/s_l_ins_1"));

  Object.assign(data.delivery_documents.find(item => item.id === "moved").values,
    { phase: "instruction_closed", closed_date: "2026-01-27", closed_reason: "合成关闭" });
  const closed = manualBudget(data);
  assert.deepEqual(cost(closed), { number: "37.50" }); // 4 已交 + 11 回到有效计划
  assert.ok(!bySource(closed).has("delivery_sources/s_l_moved_1"));
  assert.equal(bySource(closed).get("delivery_plan_items/pli_1"), "guard-pli_1");
});

test("本期开放和计划余量保留实际扣减出处，跨期和单据筛选仍只计余额", () => {
  const data = confirmed(base(), "dec-dlv", "2025-12-31", "4", "4089", "s_l_ins_1");
  data.delivery_documents[0].values.date = "2025-12-20";
  data.delivery_plan_items[1].values.share = 2;
  data.delivery_documents.push(document("irrelevant", "delivery_confirmed", "上月无关交付", "2025-12-22"),
    document("future", "delivery_confirmed", "截至日后执行", "2026-02-01"));
  data.delivery_lines.push(line("irrelevant", 1, "2", "2044"), line("future", 1, "2", "2044"));
  data.delivery_sources.push(source("l_future_1", 1, "2", "2044"));
  const filters = selection({ deliveryDocumentIds: ["ins"] });
  const full = manualBudget(data);
  const onlyOpen = manualBudget(data, filters);
  assert.deepEqual(cost(full), { number: "27.50" });
  assert.deepEqual(cost(onlyOpen), { number: "15.00" });
  assert.ok(!bySource(onlyOpen).has("delivery_plan_items/pli_2"));

  const closed = structuredClone(data);
  Object.assign(closed.delivery_documents[0].values, { phase: "instruction_closed", closed_date: "2026-01-09", closed_reason: "合成关闭" });
  // 旧执行来源没有物理计划项，凭原指令来源解析已占用的计划份额。
  closed.delivery_sources.find(item => item.id === "s_l_dec-dlv_1").values.plan_item = null;
  const closedPlan = manualBudget(closed);
  assert.deepEqual(cost(closedPlan), { number: "27.50" });
  assert.equal(bySource(closedPlan).get("delivery_plan_items/pli_1"), "guard-pli_1");
  assert.equal(bySource(closedPlan).get("delivery_sources/s_l_ins_1"), "guard-s_l_ins_1");

  for (const report of [full, onlyOpen, closedPlan]) {
    assert.deepEqual(sales(report), { number: "321.10" });
    assert.equal(draft(report), "false");
    const sources = bySource(report);
    for (const [entity, id] of [["delivery_documents", "dec-dlv"], ["delivery_lines", "l_dec-dlv_1"], ["delivery_sources", "s_l_dec-dlv_1"]])
      assert.equal(sources.get(entity + "/" + id), "guard-" + id);
    assert.ok(!sources.has("delivery_documents/irrelevant"));
    assert.ok(!sources.has("delivery_documents/future"));
    assert.match(report.sections[0].rows[0].cells[6], /余量扣减依据.*2025-12-31.*DEC-DLV/);
  }

  const sheets = readWorkbookSheets(buildReportWorkbook(onlyOpen));
  try {
    const detail = sheets.get("xl/worksheets/sheet1.xml").window.document;
    const trace = sheets.get("xl/worksheets/sheet3.xml").window.document;
    assert.ok([...detail.querySelectorAll("row")].some(item => item.children[5]?.textContent === "15.00"
      && /余量扣减依据.*DEC-DLV/.test(item.children[6]?.textContent)));
    assert.ok([...trace.querySelectorAll("row")].some(item => item.children[2]?.textContent === "delivery_sources"
      && item.children[3]?.textContent === "s_l_dec-dlv_1" && item.children[4]?.textContent === "guard-s_l_dec-dlv_1"));

    const rows = workbookEvidence(sheets);
    assert.ok(rows.some(item => item.children[1]?.textContent === "开放指令剩余"
      && item.children[2].textContent === "6（原量 10 − 已执行 4）"));
    assert.ok(rows.some(item => item.children[1]?.textContent === "余量扣减来源"
      && /已执行 2025-12-31 DEC-DLV 第 1 行/.test(item.children[7].textContent)));
    assert.ok(!rows.some(item => item.children[1]?.textContent === "本期实际交付"));
    const auditRefs = workbookSources(sheets, 3).filter(parts => parts[0] === "预算核对" && parts[3] === "s_l_dec-dlv_1");
    assert.equal(auditRefs.length, 1);
    assert.equal(auditRefs[0][4], "guard-s_l_dec-dlv_1");
  } finally { for (const sheet of sheets.values()) sheet.window.close(); }
});

test("新旧版共桶按实际占用取扣减依据，排除其他份额、截止后和无关事实", () => {
  const data = confirmed(base(), "prior-a", "2025-12-31", "4", "4089", "s_l_ins_1");
  Object.assign(data.delivery_documents[0].values, { date: "2025-12-20", phase: "instruction_closed", closed_date: "2026-01-09", closed_reason: "合成关闭" });
  data.delivery_plan_items[1].values.share = 2;
  data.delivery_documents.push(document("prior-b", "delivery_confirmed", "另一份额已执行", "2025-12-30"));
  data.delivery_lines.push(line("prior-b", 1, "1", "1022"));
  data.delivery_sources.push(source("l_prior-b_1", 1, "1", "1022", { plan_item: "pli_2" }));
  const plan = publishSchedule(data, "delivery", "pkg_p", "s1", "", [
    { use: "", exception: "", share: 1, draftGroup: "", obligation: "obl_o", batch: "", quantity: "10", date: "2026-01-20", logical: "lg1" },
    { use: "", exception: "", share: 2, draftGroup: "", obligation: "obl_o", batch: "", quantity: "5", date: "2026-02-20", logical: "lg1" },
  ]);
  const current = apply(data, { plan }).data;
  const currentVersion = current.delivery_series[0].values.current_version;
  const currentItem = current.delivery_plan_items.find(item => item.values.plan_version === currentVersion && item.values.share === 1);
  const report = manualBudget(current);
  assert.deepEqual(cost(report), { number: "15.00" });
  assert.equal(draft(report), "false");
  assert.ok(bySource(report).has("delivery_plan_items/" + currentItem.id));
  assert.equal(bySource(report).get("delivery_plan_items/pli_1"), "guard-pli_1");
  assert.equal(bySource(report).get("delivery_sources/s_l_prior-a_1"), "guard-s_l_prior-a_1");
  assert.ok(!bySource(report).has("delivery_sources/s_l_prior-b_1"));
  assert.ok(!bySource(report).has("delivery_plan_items/pli_2"));
  assert.match(report.sections[0].rows[0].cells[6], /余量扣减依据.*PRIOR-A/);

  const old = buildBudgetReport(current, selection({ planVersionId: "plv_1" }), config(), [unitCostEstimate()]);
  assert.deepEqual(cost(old), { number: "25.00" }); // 明确选旧版，10−4 与 5−1 都归 1 月
  assert.equal(bySource(old).get("delivery_sources/s_l_prior-b_1"), "guard-s_l_prior-b_1");
  assert.ok(!bySource(old).has("delivery_plan_items/" + currentItem.id));
});

test("历史共桶仅在占用量扣到本期计划份额时列入扣减依据", () => {
  const data = confirmed(base(), "prior-execution", "2025-12-31", "1", "1022", "s_l_ins_1");
  data.delivery_documents[0].values.date = "2025-12-20";
  data.delivery_lines[0].values.quantity = "4";
  data.delivery_lines[0].values.net_amount = "4089";
  data.delivery_lines[0].values.gross_amount = "4089";
  data.delivery_sources[0].values.quantity = "4";
  data.delivery_sources[0].values.net_amount = "4089";
  data.delivery_sources[0].values.gross_amount = "4089";
  data.delivery_series[0].values.current_version = "plv_2";
  data.delivery_plan_versions.push(row("plv_2", { series: "s1", version: 2 }));
  data.delivery_plan_items.push(
    row("pli_dec", { plan_version: "plv_2", logical_item: "lg1", obligation: "obl_o", share: 1, quantity: "3", plan_date: "2025-12-30" }),
    row("pli_jan", { plan_version: "plv_2", logical_item: "lg1", obligation: "obl_o", share: 1, quantity: "7", plan_date: "2026-01-20" }),
  );
  // E=1、R=3 共占 4，先抵 12 月份额的 3，再抵本月份额的 1；开放计划日仍在 12 月。
  const deducted = manualBudget(data);
  assert.deepEqual(cost(deducted), { number: "15.00" });
  assert.equal(draft(deducted), "false");
  assert.equal(bySource(deducted).get("delivery_sources/s_l_ins_1"), "guard-s_l_ins_1");
  assert.equal(bySource(deducted).get("delivery_sources/s_l_prior-execution_1"), "guard-s_l_prior-execution_1");
  assert.match(deducted.sections[0].rows[0].cells[6], /余量扣减依据.*已执行.*PRIOR-EXECUTION.*开放占用.*INS-1/);

  data.delivery_plan_items.at(-2).values.quantity = "4";
  data.delivery_plan_items.at(-1).values.quantity = "6";
  const previousMonthOnly = manualBudget(data);
  assert.deepEqual(cost(previousMonthOnly), { number: "15.00" });
  assert.ok(!bySource(previousMonthOnly).has("delivery_sources/s_l_ins_1"));
  assert.ok(!bySource(previousMonthOnly).has("delivery_sources/s_l_prior-execution_1"));
  assert.doesNotMatch(previousMonthOnly.sections[0].rows[0].cells[6], /余量扣减依据/);
});

test("成本单价格内汇总后舍入，不改变真实销售行逐行舍入或币种金额单位", () => {
  const data = base();
  data.delivery_plan_items = [];
  data.delivery_documents = [];
  data.delivery_lines = [];
  data.delivery_sources = [];
  const first = registerActual(data, "合成小额 1", "2026-01-09", { quantity: "1", unitPrice: "0.005" });
  const second = registerActual(first.data, "合成小额 2", "2026-01-10", { quantity: "1", unitPrice: "0.005" });
  const cents = buildBudgetReport(second.data, selection(), config(), [unitCostEstimate({ unitCost: "0.005" })]);
  assert.deepEqual(sales(cents), { number: "0.02" });
  assert.deepEqual(cost(cents), { number: "0.01" }); // 2 × 0.005，舍入一次
  assert.deepEqual(auditRows(cents).filter(item => item.cells[6] !== null).map(item => item.cells.slice(2, 7)),
    [["合计 2 件", "件", { number: "0.005" }, null, { number: "0.01" }]]);
  const minor = manualBudget(base(), selection(), undefined, { displayUnit: "minor" });
  assert.deepEqual(minor.sections[0].totals[0].cells.slice(4, 6), [{ number: "32110" }, { number: "3750" }]);
  const yen = manualBudget(base(), selection(), [manualSalesEstimate({ currency: "JPY" }), unitCostEstimate({ currency: "JPY" })], { currency: "JPY" });
  assert.deepEqual(yen.sections[0].totals[0].cells.slice(4, 6), [{ number: "32110" }, { number: "38" }]);
});

// 读取实际 XLSX 的 ZIP 目录和表格单元，不依赖报表渲染前的 JSON 结构。
function readWorkbookSheets(bytes) {
  const buffer = Buffer.from(bytes);
  const end = buffer.length - 22;
  assert.equal(buffer.readUInt32LE(end), 0x06054b50);
  const sheets = new Map();
  let entry = buffer.readUInt32LE(end + 16);
  for (let i = 0; i < buffer.readUInt16LE(end + 10); i++) {
    assert.equal(buffer.readUInt32LE(entry), 0x02014b50);
    const size = buffer.readUInt32LE(entry + 24);
    const nameLength = buffer.readUInt16LE(entry + 28);
    const name = buffer.toString("utf8", entry + 46, entry + 46 + nameLength);
    if (name.startsWith("xl/worksheets/sheet")) {
      const start = buffer.readUInt32LE(entry + 42);
      assert.equal(buffer.readUInt32LE(start), 0x04034b50);
      const data = start + 30 + buffer.readUInt16LE(start + 26) + buffer.readUInt16LE(start + 28);
      sheets.set(name, new JSDOM(buffer.toString("utf8", data, data + size), { contentType: "text/xml" }));
    }
    entry += 46 + nameLength + buffer.readUInt16LE(entry + 30) + buffer.readUInt16LE(entry + 32);
  }
  assert.equal(entry, end);
  return sheets;
}

const auditRows = report => report.sections[1].rows;
const auditLine = (report, estimateId) => auditRows(report).find(item => item.sources.some(source => source.entity === "budget_estimates" && source.id === estimateId));
const displayNumber = value => value?.number ?? null;

async function freezeBudget(dataset, selected = selection()) {
  const { operations: [head, ...pieces] } = await freezeEdition({ dataset, selection: selected, revisions: {} }, "synthetic-xlsx");
  return readEdition(row("edition", head.values), pieces.map(part => row(part.tempId, { ...part.values, edition: "edition" })));
}

test("预算核对大版与小版均能在一次冻结里保留逐笔归属，重建 XLSX 和来源不变", async () => {
  const data = base();
  const snapshot = dataset => ({ dataset, selection: selection(), revisions: { projects: { collection: "synthetic-projects", schemaRevision: "r1", dataRevision: 7 } } });
  const small = snapshot(manualBudget(data));
  const { operations: plain } = await freezeEdition(small, "small");
  assert.equal(plain.slice(1).map(part => part.values.payload).join(""), JSON.stringify(small));
  for (let i = 0; i < 1500; i++) {
    const key = "deliveryno" + String(i + 1).padStart(5, "0");
    const qty = ["0.001", "0.003", "0.007", "0.011"][i % 4];
    const doc = document(key, "delivery_confirmed", "SYNTH-DE-" + (i + 1), i % 7 === 6 ? "2026-02-01" : "2026-01-22");
    const actual = line(key, 1, qty, null, { purpose: i % 13 === 0 ? "gift" : "normal" });
    for (const entry of [doc, actual]) entry.digest = entry.id.padStart(64, "x");
    data.delivery_documents.push(doc);
    data.delivery_lines.push(actual);
  }
  const large = snapshot(manualBudget(data));
  // 15 件 + 本月正常交付 6.527 件，合计 × 2.50，整格舍入。
  assert.deepEqual(cost(large.dataset), { number: "53.82" });
  assert.deepEqual(large.dataset.issues, []);
  const summary = projectReportSources(large.dataset);
  const original = summary[0];
  summary.push({ ...original, digest: "另一版本" }, { ...original, entity: "另一实体" }, original);
  const expected = JSON.parse(JSON.stringify(large));
  const book = buildReportWorkbook(expected.dataset);
  const plan = await freezeEdition(large, "large");
  assert.ok(plan.operations.length <= 1000 && Buffer.byteLength(JSON.stringify({ plan })) <= 1048576);
  const [header, ...parts] = plan.operations;
  assert.equal(header.entity, "report_editions");
  assert.equal(header.values.part_count, parts.length);
  assert.ok(parts.every((part, i) => part.kind === "create" && part.entity === "report_parts" &&
    part.values.edition.tempId === header.tempId && part.values.position === i + 1 && part.values.payload.length <= 1000));
  const head = row("e", header.values);
  const records = parts.map(part => row(part.tempId, { ...part.values, edition: "e" })).reverse();
  const restored = await readEdition(head, records);
  assert.deepEqual(restored, expected);
  assert.deepEqual(buildReportWorkbook(restored.dataset), book);
  await assert.rejects(readEdition(head, records.slice(1)), /分段不完整/);
  assert.match(parts[0].values.payload, /^pmvt-report:gzip-v1:/);
  const damaged = structuredClone(records);
  const segment = damaged[Math.floor(damaged.length / 2)].values;
  segment.payload = "!" + segment.payload.slice(1);
  await assert.rejects(readEdition(head, damaged), /编码损坏/);
  await assert.rejects(readEdition(row("e", { ...header.values, data_version: "另一版本" }), records), /签发版本不一致/);
  // 长备注超过明文容量，但可压缩，读回时不可截断。
  const notes = ["长".repeat(400000)];
  const withNote = await freezeBudget({ ...large.dataset, notes });
  assert.deepEqual(withNote.dataset, { ...expected.dataset, notes });
});

function historicalBudget() {
  const sources = [
    { entity: "projects", id: "prj_a", digest: "guard-prj_a" },
    { entity: "budget_profiles", id: "bp1", digest: "guard-bp1" },
    { entity: "parties", id: "pty_c", digest: "guard-pty_c" },
    { entity: "budget_estimates", id: "manual_sales", digest: "guard-be1" },
    { entity: "budget_estimates", id: "unit_cost", digest: "guard-be1" },
  ];
  return {
    schemaVersion: 1, template: "T06", templateVersion: "T06.1", dataVersion: "dv1", title: "月度销售预算（2026-01）",
    metadata: [
      ["profileId", "bp1"], ["profileState", "frozen"], ["versionKey", "k1"], ["label", "月度预算"],
      ["salesBasis", "manualEstimate"], ["taxBasis", "exclusive"], ["currency", "CNY"], ["displayUnit", "major"],
      ["month", "2026-01"], ["cutoff", "2026-01-31"], ["selectionAsOf", "2026-01-31"], ["asOfUsed", "2026-01-31"],
      ["profileSaved", "true"], ["range", "2026-01-01..2026-01-31"], ["dataVersion", "dv1"], ["rulesVersion", "budget-rules@1"],
      ["deliveryPlanVersion", "current"], ["invoicePlanVersion", "n/a"], ["draft", "false"],
    ],
    issues: [],
    sections: [{
      title: "月度销售预算 2026-01", columns: ["序号", "项目类型", "客户", "项目", "销售价", "材料成本", "备注"],
      rows: [{ cells: [{ number: "1" }, "标准", "C · 合成客户", "A 合成项目", { number: "321.10" }, { number: "37.50" },
        "人工估价 manual_sales；成本 = 包件物料成本单价 × 同格交付计数"], sources }],
      totals: [{ cells: [null, null, null, "合计", { number: "321.10" }, { number: "37.50" }, null], sources }],
    }],
    notes: [
      "缺依据为 null 而非 0；销售依据与成本依据分别声明；不默认开票预算 / 回款 / 会计收入。",
      "实际按事实日期归原月只计一次；开放指令/申请只计剩余；已完数量金额分差不再预测；红票永久折让不回补预测。",
      "两条链均按配置截止日重建：截止后的执行/关闭/取消/调拨回退为截止日时状态，不减少历史剩余；整单关闭/取消的申请不再预测其余量；无日期的开票处置事件无法定位，对应范围金额为未知。",
      "计划未承接部分纳入预测：仅当同格真实事实无单一单价时为未知；同范围互斥：实际只替代同口径预测；手填同范围不累计；售价不驱动成本。",
    ],
    signatures: [],
  };
}

function checkProjectSheet(sheet, report, materialCost) {
  const sheetRows = [...sheet.window.document.querySelectorAll("row")];
  const header = sheetRows.find(item => item.firstElementChild.textContent === "序号");
  assert.deepEqual([...header.children].map(cell => cell.textContent), [...T06_COLUMNS]);
  const project = sheetRows.find(item => item.children[3]?.textContent === "A 合成项目");
  const total = sheetRows.find(item => item.children[3]?.textContent === "合计");
  for (const line of [project, total]) {
    assert.equal(line.children[4].querySelector("v").textContent, "321.10");
    assert.equal(line.children[5].querySelector("v")?.textContent ?? null, materialCost);
    assert.equal(line.children[5].textContent, materialCost ?? "—");
  }
  if (materialCost === null) {
    assert.match(project.children[6].textContent, /2 箱、15 件/);
    assert.ok(sheetRows.some(item => item.textContent.includes("草稿 · " + report.issues[0])));
  }
}

function workbookEvidence(sheets) {
  return [...sheets.get("xl/worksheets/sheet2.xml").window.document.querySelectorAll("row")];
}

function workbookSources(sheets, index) {
  return [...sheets.get(`xl/worksheets/sheet${index}.xml`).window.document.querySelectorAll("row")]
    .filter(item => item.children.length === 5)
    .map(item => [...item.children].map(cell => cell.textContent));
}

test("历史单表保留真实 T06.1 版本、七列金额和独立来源索引，已冻结原文可读回和重印", async () => {
  const legacy = historicalBudget();
  const oldEdition = await freezeBudget(legacy);
  assert.deepEqual(oldEdition.dataset, legacy);
  const original = buildReportWorkbook(legacy);
  assert.deepEqual(buildReportWorkbook(oldEdition.dataset), original);
  const sheets = readWorkbookSheets(original);
  try {
    assert.deepEqual([...sheets.keys()], ["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]);
    checkProjectSheet(sheets.get("xl/worksheets/sheet1.xml"), legacy, "37.50");
    assert.deepEqual(new Set(workbookSources(sheets, 2).slice(1).map(parts => parts.slice(2).join("/"))),
      new Set(legacy.sections[0].rows[0].sources.map(source => [source.entity, source.id, source.digest].join("/"))));
  } finally { for (const sheet of sheets.values()) sheet.window.close(); }
});

test("新版实际工作簿保留旧七列数值和缺项，另表保留计量口径并逐行连到来源索引", async () => {
  const original = base();
  const normal = registerActual(original, "合成同单位交付", "2026-01-10");
  const priced = manualBudget(normal.data);
  const currentEdition = await freezeBudget(priced);
  assert.deepEqual(currentEdition.dataset, priced);
  assert.equal(currentEdition.dataset.templateVersion, "T06.2");
  assert.equal(new Map(currentEdition.dataset.metadata).get("rulesVersion"), "budget-rules@1.2");
  assert.deepEqual(compareFrozenBudget(await freezeBudget(historicalBudget()), currentEdition)[0],
    ["A 合成项目", { number: "321.10" }, { number: "321.10" }, { number: "0.0" },
      { number: "37.50" }, { number: "42.50" }, { number: "5.0" }]);

  original.materials[0].values.unit = "箱";
  const mixed = registerActual(original, "合成异单位交付", "2026-01-10");
  for (const [report, materialCost, rawLine] of [[priced, "42.50", normal.line], [manualBudget(mixed.data), null, mixed.line]]) {
    const sheets = readWorkbookSheets(buildReportWorkbook(report));
    try {
      assert.deepEqual([...sheets.keys()], ["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml", "xl/worksheets/sheet3.xml"]);
      checkProjectSheet(sheets.get("xl/worksheets/sheet1.xml"), report, materialCost);
      const detail = workbookEvidence(sheets).find(item => item.children[1]?.textContent === "本期实际交付");
      assert.equal(detail.children[2].textContent, "2");
      assert.equal(detail.children[3].textContent, rawLine.values.unit);
      assert.equal(detail.children[6].querySelector("v"), null);
      const count = workbookEvidence(sheets).find(item => item.children[1]?.textContent.startsWith("单价材料成本"));
      assert.equal(count.children[2].textContent, materialCost ? "合计 17 件" : "分单位净量 2 箱、15 件");
      assert.equal(count.children[4].querySelector("v").textContent, "2.50");
      assert.equal(count.children[6].querySelector("v")?.textContent ?? null, materialCost);

      const references = new Set(workbookSources(sheets, 3).map(parts => parts.slice(2).join("/")));
      assert.ok(references.has("delivery_lines/" + rawLine.id + "/" + rawLine.digest));
      assert.ok(references.has("delivery_plan_items/pli_2/guard-pli_2"));
      assert.ok(references.has("obligations/obl_o/guard-obl_o"));
      const dataIndex = auditRows(report).findIndex(item => item.cells[1] === "本期实际交付") + 1;
      assert.ok(workbookSources(sheets, 3).some(parts => parts.join("/") === `预算核对/${dataIndex}/delivery_lines/${rawLine.id}/${rawLine.digest}`));
    } finally { for (const sheet of sheets.values()) sheet.window.close(); }
    if (!materialCost) await assert.rejects(freezeBudget(report), /缺项草稿/);
  }
});

test("分单位均归零保留零金额和原始明细，不将报价当作换算依据", async () => {
  const { data } = balancedUnits();
  const report = manualBudget(data);
  const applied = auditLine(report, "unit_cost");
  assert.deepEqual(applied.cells.slice(2, 7), ["分单位净量 0 件、0 箱", "分单位", { number: "2.50" }, null, { number: "0.00" }]);
  assert.match(applied.cells[7], /分别归零.*无需采用报价/);
  assert.match(report.sections[0].rows[0].cells[6], /分别归零.*无需采用报价/);
  assert.doesNotMatch(report.sections[0].rows[0].cells[6], /成本单价 ×/);
  assert.equal(applied.cells[8], null);
  assert.ok(!bySource(report).has("budget_estimates/unit_cost"));
  const issued = await freezeBudget(report);
  assert.deepEqual(issued.dataset, report);
  const sheets = readWorkbookSheets(buildReportWorkbook(issued.dataset));
  try {
    const row = workbookEvidence(sheets).find(item => item.children[1]?.textContent.startsWith("单价材料成本"));
    assert.equal(row.children[2].textContent, "分单位净量 0 件、0 箱");
    assert.equal(row.children[6].querySelector("v").textContent, "0.00");
    assert.match(row.children[7].textContent, /分别归零.*无需采用报价/);
  } finally { for (const sheet of sheets.values()) sheet.window.close(); }
});

test("合成 10 件开放加 5 件待下达，按 2.50 估价 37.50，报价长文本在冻结和工作簿中可复核", async () => {
  const data = base();
  data.materials[0].values.unit = "箱";
  const quote = '=SUM(1, 2)\n' + "供应商报价合成明细📦。".repeat(65) + "\n核对末尾";
  const salesBasis = "合成调整单 R3，签发销售 321.10";
  const salesInput = manualSalesEstimate({ id: "sales-used", basis: salesBasis });
  const unitInput = unitCostEstimate({ id: "quote-used", basis: quote });
  const report = manualBudget(data, selection(), [salesInput, unitInput]);
  const estimate = auditLine(report, "quote-used");
  assert.match(estimate.cells[0], /A · 合成项目.*包件 P.*物料 A · 配件/);
  assert.deepEqual(estimate.cells.slice(2, 7), ["合计 15 件", "件", { number: "2.50" }, null, { number: "37.50" }]);
  const [open, pending] = auditRows(report).filter(item => ["开放指令剩余", "未下达计划"].includes(item.cells[1]));
  assert.deepEqual(open.cells.slice(2, 7), ["10", "件", null, null, null]);
  assert.match(open.cells[7], /2026-01-05 · INS-1 第 1 行，来源第 1 项/);
  assert.ok(open.sources.some(item => item.id === "s_l_ins_1"));
  assert.deepEqual(pending.cells.slice(2, 7), ["5", "件", null, null, null]);
  assert.match(pending.cells[7], /2026-01-31.*第 1 版份额 1（pli_2）.*义务 S1/);
  assert.ok(pending.sources.some(item => item.id === "pli_2"));
  assert.ok(pending.sources.some(item => item.id === "obl_o"));
  assert.equal(auditLine(report, "sales-used").cells[8], salesBasis);
  assert.equal(auditRows(report).slice(1).map(item => item.cells[8] ?? "").join(""), quote);
  const frozen = await freezeBudget(report);
  assert.deepEqual(frozen.dataset, report);
  data.materials[0].values.name = "后来修改物料名称";
  unitInput.basis = "后来录入的报价";
  assert.match(auditLine(frozen.dataset, "quote-used").cells[0], /配件/);
  assert.equal(auditRows(frozen.dataset).slice(1).map(item => item.cells[8] ?? "").join(""), quote);

  const sheets = readWorkbookSheets(buildReportWorkbook(frozen.dataset));
  try {
    const evidence = workbookEvidence(sheets);
    const cells = evidence.map(item => item.children[8]).filter(cell => cell?.textContent === salesBasis || /SUM|合成明细|核对末尾/.test(cell?.textContent ?? ""));
    const quoteCells = cells.filter(cell => cell.textContent !== salesBasis);
    assert.ok(quoteCells.length > 1);
    assert.equal(quoteCells.map(cell => cell.textContent).join(""), quote);
    for (const cell of cells) {
      assert.equal(cell.getAttribute("t"), "inlineStr");
      assert.equal(cell.querySelector("f"), null);
    }
  } finally { for (const sheet of sheets.values()) sheet.window.close(); }
});

test("同格实交两来源、退回、开放余额和未下达计划仅合并计价一次", () => {
  const data = confirmed(base(), "jan-dlv", "2026-01-10", "4", "4089", "s_l_ins_1");
  const saved = data.delivery_sources[1];
  Object.assign(saved.values, { quantity: "2", net_amount: "2045", gross_amount: "2045" });
  data.delivery_sources.push(row("s_l_jan-dlv_2", { ...saved.values, order: 2, net_amount: "2044", gross_amount: "2044" }));
  const facts = deliveryFactsFromRows(data);
  const originalDocument = facts.documents.find(item => item.documentNo === "JAN-DLV");
  const originalLine = facts.lines.find(item => item.documentId === originalDocument.id);
  const returned = registerActual(data, "本期销售退回", "2026-01-12", { purpose: "salesReturn", originalLine: originalLine.id });
  const report = manualBudget(returned.data);
  assert.equal(draft(report), "false");
  assert.deepEqual(cost(report), { number: "32.50" });
  const amount = auditLine(report, "unit_cost");
  assert.deepEqual(amount.cells.slice(2, 7), ["合计 13 件", "件", { number: "2.50" }, null, { number: "32.50" }]);
  const factsForReview = auditRows(report).filter(item => ["本期实际交付", "本期销售退回", "开放指令剩余", "未下达计划"].includes(item.cells[1]));
  assert.deepEqual(factsForReview.map(item => item.cells.slice(1, 4)), [
    ["本期实际交付", "2", "件"], ["本期实际交付", "2", "件"], ["本期销售退回", "-2", "件"],
    ["开放指令剩余", "6（原量 10 − 已执行 4）", "件"], ["未下达计划", "5", "件"],
  ]);
  for (const [index, id] of ["s_l_jan-dlv_1", "s_l_jan-dlv_2"].entries()) {
    assert.match(factsForReview[index].cells[7], new RegExp("JAN-DLV 第 1 行，来源第 " + (index + 1) + " 项"));
    assert.ok(factsForReview[index].sources.some(item => item.id === id));
  }
  assert.equal(auditRows(report).filter(item => displayNumber(item.cells[6]) === "32.50").length, 1);
  assert.ok(factsForReview.every(item => item.cells[6] === null));
});

test("手填采用与覆盖分开，独立成本只取 50.00，缺说明、冲突、币种不符保留待核原因", async () => {
  const data = base();
  const adopted = manualSalesEstimate({ id: "sales-wide", basis: "已签合成调整" });
  const rejected = manualSalesEstimate({ id: "sales-narrow", basis: "旧包件说明", periodMinor: "22000", package: "pkg_p", scopeKey: "package:prj_a/pkg_p" });
  const fee = estimate({ id: "fee", basis: "合成材料期间报价" });
  const cover = manualBudget(data, selection(), [rejected, adopted, fee]);
  assert.deepEqual(sales(cover), { number: "321.10" });
  assert.deepEqual(cost(cover), { number: "50.00" });
  assert.deepEqual(auditLine(cover, "sales-wide").cells.slice(5), [{ number: "321.10" }, { number: "321.10" }, "采用：本范围人工期间销售。", "已签合成调整"]);
  const superseded = auditLine(cover, "sales-narrow");
  assert.deepEqual(superseded.cells.slice(5), [{ number: "220.00" }, null, "未采用：已被更宽范围 sales-wide 覆盖。", null]);
  assert.ok(!projectReportSources(cover).some(item => item.id === "sales-narrow"));
  assert.equal(auditLine(cover, "fee").cells[8], "合成材料期间报价");
  assert.ok(auditRows(cover).every(item => item.cells[2] === null));
  assert.equal(auditRows(cover).filter(item => displayNumber(item.cells[6]) === "50.00").length, 1);
  const sheets = readWorkbookSheets(buildReportWorkbook(cover));
  try {
    const refs = workbookSources(sheets, 3).filter(parts => parts[3] === "sales-narrow");
    assert.deepEqual(refs, [["预算核对", "2", "budget_estimates", "sales-narrow", "guard-be1"]]);
  } finally { for (const sheet of sheets.values()) sheet.window.close(); }

  const blank = manualBudget(data, selection(), [adopted, { ...fee, basis: "  " }]);
  assert.equal(cost(blank), null);
  assert.equal(auditLine(blank, "fee").cells[6], null);
  assert.match(auditLine(blank, "fee").cells[7], /缺依据说明.*补录/);
  assert.equal(auditLine(blank, "fee").cells[8], null);
  assert.doesNotMatch(blank.sections[0].rows[0].cells[6], /有依据/);
  await assert.rejects(freezeBudget(blank), /缺项草稿/);
  const overlap = manualBudget(data, selection(), [adopted, fee, unitCostEstimate({ id: "one" })]);
  assert.equal(cost(overlap), null);
  for (const id of ["one", "fee"]) {
    assert.equal(auditLine(overlap, id).cells[6], null);
    assert.match(auditLine(overlap, id).cells[7], /范围重叠/);
  }
  const duplicate = manualBudget(data, selection(), [adopted, fee, { ...fee, id: "fee-another", periodMinor: "6000" }]);
  for (const id of ["fee", "fee-another"]) {
    assert.equal(auditLine(duplicate, id).cells[6], null);
    assert.match(auditLine(duplicate, id).cells[7], /同范围有多个期间成本预计/);
  }
  const mismatched = manualBudget(data, selection(), [adopted, { ...fee, currency: "USD" }]);
  assert.equal(auditLine(mismatched, "fee").cells[6], null);
  assert.match(auditLine(mismatched, "fee").cells[1], /USD/);
  assert.match(auditLine(mismatched, "fee").cells[7], /预算 CNY 不同/);

  const usable = manualBudget(data, selection(), [adopted, fee, { ...rejected, month: "2026-02" }]);
  assert.equal(auditLine(usable, "sales-narrow"), undefined);
  assert.equal(draft(usable), "false");
});

test("同范围历史标识有边缘空白也只算一个范围，重复报价或期间额不可签发", async () => {
  const data = base();
  const quote = unitCostEstimate();
  const padded = { ...quote, id: "new-price", unitCost: "3.20", scopeKey: " " + quote.scopeKey + " " };
  const fee = estimate({ id: "fee", scopeKey: "package:prj_a/pkg_p", package: "pkg_p" });
  const single = manualBudget(data, selection(), [manualSalesEstimate(), padded]);
  assert.deepEqual(cost(single), { number: "48.00" });
  assert.equal(draft(single), "false");
  for (const pair of [[quote, padded], [fee, { ...fee, id: "fee2", scopeKey: fee.scopeKey + " " }]]) {
    for (const order of [pair, [...pair].reverse()]) {
      const report = manualBudget(data, selection(), [manualSalesEstimate(), ...order]);
      assert.equal(cost(report), null);
      assert.deepEqual(sales(report), { number: "321.10" });
      assert.ok(report.issues.some(issue => issue.includes("estimate_scope_conflict")));
      for (const { id } of pair) {
        assert.equal(auditLine(report, id).cells[6], null);
        assert.equal(auditLine(report, id).cells[8], null);
        assert.ok(!projectReportSources(report).some(item => item.id === id));
      }
      await assert.rejects(freezeBudget(report), /缺项草稿/);
    }
  }
  assert.equal(padded.scopeKey, " " + quote.scopeKey + " ");
});

test("同范围多条单价又与期间估价重叠，三笔都不能列为采用", async () => {
  const quotes = [unitCostEstimate(), unitCostEstimate({ id: "second", unitCost: "3.20" })];
  for (const fee of [estimate({ id: "wide" }), estimate({ id: "fee", scopeKey: "package:prj_a/pkg_p", package: "pkg_p" })]) {
    const report = manualBudget(base(), selection(), [manualSalesEstimate(), fee, ...quotes]);
    assert.equal(cost(report), null);
    assert.deepEqual(auditLine(report, fee.id).cells[5], { number: "50.00" });
    for (const { id } of [fee, ...quotes]) {
      const { cells } = auditLine(report, id);
      assert.equal(cells[6], null);
      assert.match(cells[7], /范围重叠/);
      assert.equal(cells[8], null);
      assert.ok(!projectReportSources(report).some(item => item.id === id));
    }
    await assert.rejects(freezeBudget(report), /缺项草稿/);
  }
});

test("未选包件或项目的重复预计不污染当前范围的核对与冻结", async () => {
  const data = base();
  data.projects.push(row("prj_b", { code: "B" }));
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }), row("pkg_z", { code: "Z", project: "prj_b" }));
  const otherProject = estimate({ id: "other", project: "prj_b", scopeKey: "project:prj_b" });
  const otherPackage = manualSalesEstimate({ id: "narrow", package: "pkg_q", scopeKey: "package:prj_a/pkg_q" });
  const selectedSales = manualSalesEstimate({ id: "match", package: "pkg_p", scopeKey: "package:prj_a/pkg_p" });
  for (const [picked, excluded] of [[selection({ projectId: "prj_a" }), otherProject], [selection({ packageId: "pkg_p" }), otherPackage]]) {
    const report = manualBudget(data, picked, [selectedSales, unitCostEstimate(), excluded, { ...excluded, id: "duplicate" }]);
    assert.deepEqual(cost(report), { number: "37.50" });
    assert.deepEqual(sales(report), { number: "321.10" });
    assert.deepEqual(report.issues, []);
    assert.equal(auditLine(report, excluded.id), undefined);
    assert.equal(auditLine(report, "duplicate"), undefined);
    assert.deepEqual((await freezeBudget(report, picked)).dataset, report);
  }
});

test("新版和新版只比较唯一项目汇总，多包件及不同项目的核对行没有累加", async () => {
  const data = base();
  data.projects.push(row("prj_b", { code: "B", name: "另一个合成项目" }));
  data.packages.push(row("pkg_q", { code: "Q", project: "prj_a" }), row("pkg_r", { code: "R", project: "prj_b" }));
  const inputs = [
    manualSalesEstimate(),
    unitCostEstimate(),
    estimate({ id: "cost-q", package: "pkg_q", scopeKey: "package:prj_a/pkg_q", periodMinor: "5000" }),
    estimate({ id: "cost-b", project: "prj_b", scopeKey: "project:prj_b", periodMinor: "1700" }),
    manualSalesEstimate({ id: "sales-b", project: "prj_b", scopeKey: "project:prj_b", periodMinor: "6500" }),
  ];
  const previous = await freezeBudget(manualBudget(data, selection(), inputs));
  const raw = manualBudget(data, selection(), inputs.map(input => input.id === "cost-q" ? { ...input, periodMinor: "5300" } : input));
  const after = await freezeBudget(raw);
  assert.ok(auditRows(after.dataset).some(item => /包件 Q/.test(item.cells[0])));
  assert.ok(auditRows(after.dataset).some(item => /项目 B/.test(item.cells[0])));
  assert.deepEqual(compareFrozenBudget(previous, after).map(item => [item[0], ...item.slice(1).map(displayNumber)]), [
    ["A 合成项目", "321.10", "321.10", "0.0", "87.50", "90.50", "3.0"],
    ["B 另一个合成项目", "65.00", "65.00", "0", "17.00", "17.00", "0"],
  ]);
  const duplicate = structuredClone(raw);
  duplicate.sections[0].rows.push(duplicate.sections[0].rows[0]);
  const duplicateEdition = await freezeBudget(duplicate);
  assert.throws(() => compareFrozenBudget(previous, duplicateEdition), /唯一项目来源/);
  const duplicateSummary = structuredClone(raw);
  duplicateSummary.sections.push(duplicateSummary.sections[0]);
  const duplicateSummaryEdition = await freezeBudget(duplicateSummary);
  assert.throws(() => compareFrozenBudget(previous, duplicateSummaryEdition), /唯一项目汇总/);
});

test("下个自然月和版本序号仅由有效月份及目标周期内的预算决定", () => {
  const yearEnd = nextBudgetMonth("2026-12");
  assert.equal(yearEnd, "2027-01");
  assert.deepEqual(budgetMonthRange(yearEnd), { from: "2027-01-01", to: "2027-01-31" });
  assert.deepEqual(budgetMonthRange(nextBudgetMonth("2000-01")), { from: "2000-02-01", to: "2000-02-29" });
  assert.deepEqual(budgetMonthRange(nextBudgetMonth("2100-01")), { from: "2100-02-01", to: "2100-02-28" });
  for (const month of [null, "", "2026-00", "2026-13", "0000-12", "9999-12"]) assert.throws(() => nextBudgetMonth(month), /月份/);

  const profiles = [
    row("older", { month: "2026-12", revision: 99 }),
    row("target4", { month: yearEnd, revision: 4 }),
    row("target2", { month: yearEnd, revision: 2 }),
  ];
  assert.equal(nextBudgetRevision(profiles, yearEnd), 5);
  assert.equal(nextBudgetRevision(profiles, "2027-02"), 1);
  assert.throws(() => nextBudgetRevision([row("invalid", { month: yearEnd, revision: 0 })], yearEnd), /目标月.*修订序号无效/);
});
