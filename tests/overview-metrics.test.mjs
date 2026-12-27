import test from "node:test";
import assert from "node:assert/strict";
import { buildOverview, OVERVIEW_COMPLETION_SECTION, OVERVIEW_COUNT_UNITS, OVERVIEW_OBJECT_SECTION, OVERVIEW_QUOTA_ENTITIES, OVERVIEW_REQUEST_SECTION, OVERVIEW_REQUIRED_ENTITIES, OVERVIEW_RULES_VERSION, OVERVIEW_UNMARKED_UNIT } from "../plugin/src/overview-metrics.ts";
import { computeDeliveryRemainder } from "../plugin/src/reports/delivery-reports-remainder.ts";
import { requestAtCutoff } from "../plugin/src/reports/budget.ts";
import { invoiceEffects } from "../plugin/src/domain/invoice.ts";
import { purposeProjection } from "../plugin/src/domain/delivery.ts";
import { deliveryFactsFromRows } from "../plugin/src/delivery-writes.ts";
import { buildQuantityComparison } from "../plugin/src/overview-quantity.ts";
import { invoiceReadEntities, invoiceIds as id, invoiceFactsFromRows, saveInvoiceRequest, saveActualInvoice, attributeInvoice, requestAction } from "../plugin/src/invoice-writes.ts";

/** 全合成底座（T06 测试同款行形状，补齐已确认计划版本字段）：义务 15 件 = 计划 10 + 5（均 1/31），开放指令 INS-1 10 件 @10.2215。 */
const row = (key, values) => ({ id: key, digest: "guard-" + key, values });
const config = (extra = {}) => ({ id: "bp1", state: "frozen", digest: "guard-bp1", versionKey: "k1", label: "月度预算", basis: "deliveryForecast", taxBasis: "exclusive", currency: "CNY", displayUnit: "major", month: "2026-01", cutoff: "2026-01-31", ...extra });
const selection = (extra = {}) => ({ from: "2026-01-01", to: "2026-01-31", asOf: "2026-01-31", dataVersion: "dv1", ...extra });
const estimate = (extra = {}) => ({ id: "be1", profile: "bp1", kind: "periodCost", scopeKey: "project:proj1", month: "2026-01", currency: "CNY", periodMinor: "5000", unitCost: null, basis: "供应商报价", project: "proj1", package: null, material: null, digest: "guard-be1", ...extra });
const line = (doc, order, quantity, net, extra = {}) => row(`l_${doc}_${order}`, { document: doc, order, package: "pkg1", project: "proj1", material: "mat1", unit: "件", purpose: "normal", quantity, price_version: null, price_note: null, unit_price: net === null ? null : "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: net, tax_amount: net === null ? null : "0", gross_amount: net, original_line: null, ...extra });
const source = (owner, order, quantity, net, extra = {}) => row(`s_${owner}`, { owner_line: owner, order, obligation: "obl1", plan_item: "pli_1", column_batch: null, instruction_source: null, transferred_from: null, quantity, net_amount: net, tax_amount: net === null ? null : "0", gross_amount: net, ...extra });
const document = (key, phase, no, date, extra = {}) => row(key, { phase, document_no: no, date, agreement: "agr1", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: 0, ...extra });
const planItem = (key, logical, share, quantity, extra = {}) => row(key, { plan_version: "plv_1", logical_item: logical, obligation: "obl1", share, quantity, plan_date: "2026-01-31", confirmed: "1", ...extra });

function base() {
  return {
    ...Object.fromEntries(invoiceReadEntities.map((entity) => [entity, []])),
    projects: [row("proj1", { code: "A", name: "合成项目", customer: "pty1", category: "标准" })],
    parties: [row("pty1", { code: "C", name: "合成客户", kind: "customer" })],
    packages: [row("pkg1", { code: "P", project: "proj1" })],
    materials: [row("mat1", { code: "A", name: "配件", unit: "件" })],
    obligations: [row("obl1", { package: "pkg1", material: "mat1", quantity: "15", unit: "件", source_key: "S1" })],
    agreements: [row("agr1", { code: "C", currency: "CNY" })],
    package_agreement_bindings: [row("b1", { package: "pkg1", agreement: "agr1", state: "bound" })],
    column_batches: [],
    delivery_series: [row("s1", { package: "pkg1", current_version: "plv_1", code: "S1" })],
    delivery_plan_versions: [row("plv_1", { series: "s1", version: 1, confirmed: "1", expected_items: 2 })],
    delivery_plan_logical_items: [row("lg1", { series: "s1", obligation: "obl1" }), row("lg2", { series: "s1", obligation: "obl1" })],
    // pli_1（10 件，排期 1/10，已被 INS-1 承接）与 pli_2（5 件，排期 1/31，未下达）分属不同逻辑份额桶
    delivery_plan_items: [planItem("pli_1", "lg1", 1, "10", { plan_date: "2026-01-10" }), planItem("pli_2", "lg2", 1, "5")],
    delivery_documents: [document("ins", "instruction_open", "INS-1", "2026-01-05")],
    delivery_lines: [line("ins", 1, "10", "10222")],
    delivery_sources: [source("l_ins_1", 1, "10", "10222")],
  };
}
/** 已确认交付（承接指令来源 instructionSource；batch=显式列批归属）。 */
function confirmed(data, key, date, quantity, net, instructionSource, batch = null, extra = {}) {
  data.delivery_documents.push(document(key, "delivery_confirmed", key.toUpperCase(), date));
  data.delivery_lines.push(line(key, 1, quantity, net, extra));
  data.delivery_sources.push(source(`l_${key}_1`, 1, quantity, net, { instruction_source: instructionSource, column_batch: batch, ...(instructionSource === null ? { plan_item: null } : {}) }));
  return data;
}
const batch = (data, key, label, extra = {}) => { data.column_batches.push(row(key, { package: "pkg1", label, group_id: null, count_unit: "列", ...extra })); return key; };
/** 跨包件合行（package=null）的已确认交付：parts = [{ obligation, quantity, columnBatch }]，行量 = Σ来源量 + 余量（缺价，金额 null）。 */
function mergedDelivery(data, key, date, quantity, parts, extra = {}) {
  data.delivery_documents.push(document(key, "delivery_confirmed", key.toUpperCase(), date));
  data.delivery_lines.push(line(key, 1, quantity, null, { package: null, ...extra }));
  for (const [i, part] of parts.entries())
    data.delivery_sources.push(row(`s_${key}_${i + 1}`, { owner_line: `l_${key}_1`, order: i + 1, obligation: part.obligation, plan_item: null, column_batch: part.columnBatch ?? null, instruction_source: null, transferred_from: null, quantity: part.quantity, net_amount: null, tax_amount: null, gross_amount: null }));
  return data;
}
/** proj1 下 pkg1 / pkg2 各一列批（定额 mat1 = 4），供合行余量场景使用。 */
function twoBatches() {
  const data = base();
  data.packages.push(row("pkg2", { code: "P2", project: "proj1" }));
  data.obligations.push(row("obl2", { package: "pkg2", material: "mat1", quantity: "15", unit: "件", source_key: "S2" }));
  data.package_agreement_bindings.push(row("b2", { package: "pkg2", agreement: "agr1", state: "bound" }));
  batch(data, "cb1", "一批"); quota(data, "cb1", ["mat1", "4"]);
  batch(data, "cb2", "二批", { package: "pkg2" }); quota(data, "cb2", ["mat1", "4"]);
  return data;
}
const quota = (data, batchKey, ...lines) => {
  const scheme = `qs_${batchKey}`;
  data.quota_schemes.push(row(scheme, { code: scheme, name: `方案 ${batchKey}`, version: 1, status: "published", expected_items: String(lines.length) }));
  for (const [material, quantity] of lines) data.quota_items.push(row(`qi_${batchKey}_${material}`, { scheme, material, unit_quantity: quantity, confirmed: "1" }));
  data.batch_quota_uses.push(row(`use_${batchKey}`, { batch: batchKey, quota_scheme: scheme, seq: 1, confirmed: "1" }));
};
const requestLine = (extra = {}) => ({ id: id.requestLine("new"), order: 1, basis: "quantity", quantity: "10", expectedNetAmount: "10000", expectedTaxAmount: "0", expectedGrossAmount: "10000", currency: "CNY", materialId: id.material("mat1"), customerMaterialCode: "C-A", materialName: "物料", materialUnit: "件", priceSnapshot: { taxBasis: "exclusive", unitPrice: "10", inclusiveUnitPrice: null, taxRate: "0" }, ...extra });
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
  const { line: lineExtra = {}, blueAllocationId, ...rest } = extra;
  const input = { id: "req_new", direction: "blue", requestNo: "REQ", date: "2026-01-01", currency: "CNY", projectId: id.project("proj1"), packageId: id.package("pkg1"), agreementId: id.agreement("agr1"), status: "confirmed", lines: [requestLine(lineExtra)], ...rest };
  // 草稿申请不接受来源分配（金额待确认事件补齐）
  const target = input.direction === "red" ? { blueAllocationId }
    : { source: { kind: "obligation", obligationId: id.obligation("obl1") }, projectId: "proj1", packageId: "pkg1", agreementId: "agr1" };
  const shares = input.status === "draft" ? [] : [{ requestId: input.id, lineId: input.lines[0].id,
    shares: [{ id: "rs_one", ...target, quantity: input.lines[0].quantity ?? "0" }] }];
  const saved = apply(data, saveInvoiceRequest(data, invoiceFactsFromRows(data), input, shares)).data;
  const stored = invoiceFactsFromRows(saved);
  const request = stored.requests.find((item) => item.requestNo === input.requestNo);
  return { data: saved, requestId: request.id, sourceId: stored.requestSources.find((item) => request.lineIds.includes(item.requestLineId))?.id ?? null };
}
function issueBlue(data, source, quantity, net, extra = {}) {
  const write = saveActualInvoice(data, invoiceFactsFromRows(data), actual({ ...extra, lines: [invoiceLine({ quantity, netAmount: net, taxAmount: "0", grossAmount: net })] }));
  const saved = apply(data, write).data;
  const stored = invoiceFactsFromRows(saved);
  const blue = stored.invoices[stored.invoices.length - 1];
  return { data: apply(saved, attributeInvoice(saved, stored, { invoiceId: blue.id, lineId: blue.lineIds[0], shares: [{ id: "ial_" + blue.id, owner: { kind: "requestSource", requestId: source.requestId, requestSourceId: source.sourceId }, quantity }] })).data, blue };
}
function issueRed(data, blue, lineInput, extra = {}) {
  const facts = invoiceFactsFromRows(data);
  const red = actual({ invoiceNo: "R", ...extra, id: id.invoice("red"), direction: "red", originalInvoiceId: blue.id, lines: [lineInput] });
  const raw = apply(data, saveActualInvoice(data, facts, red)).data;
  const stored = invoiceFactsFromRows(raw);
  const saved = stored.invoices.find((item) => item.direction === "red" && item.invoiceNo === red.invoiceNo);
  const anchor = stored.allocations.find((item) => item.invoiceId === blue.id);
  const amountOnly = lineInput.redKind === "priceDiscount" || lineInput.quantity === "0";
  return apply(raw, attributeInvoice(raw, stored, { invoiceId: saved.id, lineId: saved.lineIds[0], shares: [{
    id: "ial_red", owner: { kind: "obligation", obligationId: id.obligation("obl1") }, quantity: amountOnly ? "0" : lineInput.quantity,
    ...(amountOnly ? { netAmount: lineInput.netAmount, taxAmount: lineInput.taxAmount, grossAmount: lineInput.grossAmount } : {}),
    originalBlueAllocationId: anchor.id,
  }] })).data;
}

const metric = (overview, key, unit = "件") => overview.metrics.find((item) => item.key === key && item.unit === unit);
const band = (overview, key) => overview.bands.find((item) => item.key === key);
const section = (overview, title) => overview.sections.find((item) => item.title === title);
const number = (cell) => (cell === null ? null : typeof cell === "object" ? cell.number : cell);
const sumColumn = (reportSection, column) => reportSection.rows.reduce((total, item) => total + BigInt(number(item.cells[column]) ?? "0"), 0n).toString();
const EXPECTED_BANDS = ["delivery.actual", "delivery.plan", "delivery.pending", "delivery.completion", "invoice.blue", "invoice.red", "invoice.unassigned", "invoice.pending"];

test("空底座：统计带声明齐全（事实来源/期间/单位/用途/规则/完整性/来源），0 为明确值、T06 未选为 null", () => {
  const data = base();
  const overview = buildOverview(data, selection());
  assert.equal(overview.kind, "overview");
  assert.equal(overview.schemaVersion, 1);
  assert.deepEqual(overview.bands.map((item) => item.key), EXPECTED_BANDS);
  for (const item of overview.bands) {
    assert.ok(item.factSource.length > 0 && item.purpose.length > 0 && item.unit.length > 0, item.key);
    assert.ok(item.rulesVersion.startsWith(OVERVIEW_RULES_VERSION), item.key);
    assert.equal(item.period.asOf, "2026-01-31");
    assert.ok(["complete", "partial", "unknown"].includes(item.completeness));
  }
  assert.equal(band(overview, "delivery.pending").period.basis, "period");
  assert.equal(band(overview, "delivery.actual").period.basis, "period");
  // 无事实 = 明确 0（单位来自范围内义务），不是缺行也不是 null
  assert.equal(metric(overview, "delivery.actual").value, "0");
  assert.equal(metric(overview, "delivery.plan").value, "15");
  assert.equal(metric(overview, "invoice.blue", "CNY").value, "0.00");
  assert.equal(metric(overview, "invoice.pending", "CNY").value, "0.00");
  // 待发与 computeDeliveryRemainder 一致：开放指令 10（1/5 已过 → 逾期）+ 计划未承接 5
  assert.equal(metric(overview, "delivery.pending").value, "15");
  assert.equal(metric(overview, "delivery.pending").value, computeDeliveryRemainder(data, selection()).rows.reduce((total, item) => total + BigInt(item.quantity), 0n).toString());
  assert.ok(overview.alerts.some((item) => item.key === "overdue" && item.detail.includes("10 件") && item.source !== null));
  assert.equal(overview.reports.T04.template, "T04");
  assert.equal(overview.reports.T05.template, "T05");
  assert.equal(overview.reports.T06, null);
  assert.equal(overview.metrics.some((item) => item.key.startsWith("budget.")), false);
  assert.equal(overview.dataVersion, "dv1");
});

test("交付实际/计划/待发 + 显式列批完成度：下钻合计 = 指标 = 趋势合计，同一事实只计一次", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  batch(data, "cb1", "一批"); quota(data, "cb1", ["mat1", "4"]);
  batch(data, "cb2", "二批"); quota(data, "cb2", ["mat1", "10"]);
  batch(data, "cb3", "三批");
  batch(data, "cb_other", "他批"); quota(data, "cb_other", ["mat1", "2"]); data.column_batches.at(-1).values.package = "pkg9";
  data.delivery_sources.at(-1).values.column_batch = "cb1";
  const overview = buildOverview(data, selection());
  assert.equal(metric(overview, "delivery.actual").value, "4");
  assert.equal(metric(overview, "delivery.plan").value, "15");
  assert.equal(metric(overview, "delivery.pending").value, "11");
  assert.equal(band(overview, "delivery.actual").completeness, "complete");
  // 四个下钻层级 + 趋势互为一致（每层合计都等于指标；不因分层重复计数）
  for (const level of ["按项目", "按合同", "按包件", "按物料"]) {
    const drill = section(overview, `交付明细 · ${level}`);
    assert.ok(drill, level);
    assert.equal(number(drill.totals[0].cells[5]), "4", `${level} 正常交付`);
    assert.equal(number(drill.totals[0].cells[10]), "4", `${level} 正常净交付`);
    assert.equal(number(drill.totals[0].cells[11]), "15", `${level} 计划`);
    assert.equal(BigInt(number(drill.totals[0].cells[12])) + BigInt(number(drill.totals[0].cells[13])), 11n, `${level} 待发`);
  }
  const trend = section(overview, "交付趋势（按月）");
  assert.equal(sumColumn(trend, 2), "4");
  assert.equal(sumColumn(trend, 3), "15");
  assert.equal(BigInt(sumColumn(trend, 4)) + BigInt(sumColumn(trend, 5)), 11n);
  assert.deepEqual(trend.rows.map((item) => item.cells[0]), ["2026-01"]);
  const pkg = section(overview, "交付明细 · 按包件");
  assert.deepEqual(pkg.rows[0].cells.slice(0, 6), ["—", "—", "A · 合成项目 / P", "—", "件", { number: "4" }]);
  // 来源可追溯到行与 digest
  for (const item of pkg.rows[0].sources) assert.equal(item.digest, "guard-" + item.id);
  assert.ok(pkg.rows[0].sources.some((item) => item.entity === "delivery_sources"));
  // 列批完成度：cb1 已交 4 ≥ 定额 4 → 完整；cb2 0 < 10 → 部分；cb3 无定额方案 → 未知 + 未就绪；范围外列批不出现
  const completion = section(overview, OVERVIEW_COMPLETION_SECTION);
  const statusOf = (label) => completion.rows.find((item) => item.cells[3] === label).cells[10];
  assert.equal(statusOf("一批"), "完整");
  assert.equal(statusOf("二批"), "未执行");
  assert.equal(statusOf("三批"), "未知");
  assert.equal(completion.rows.some((item) => item.cells[3] === "他批"), false);
  // 指标按整列批对象、按 column_batches.count_unit 分别计数（本例均为“列”）；物料行“项”不再充当指标单位
  assert.equal(metric(overview, "delivery.completion.complete", "列").value, "1");
  assert.equal(metric(overview, "delivery.completion.partial", "列").value, "0");
  assert.equal(metric(overview, "delivery.completion.unstarted", "列").value, "1");
  assert.equal(metric(overview, "delivery.completion.unknown", "列").value, "1");
  assert.equal(metric(overview, "delivery.completion.complete", "批").value, "0");
  assert.equal(overview.metrics.some((item) => item.key.startsWith("delivery.completion") && item.unit === "项"), false);
  assert.equal(band(overview, "delivery.completion").completeness, "partial");
  assert.ok(overview.alerts.some((item) => item.key === "notReady" && item.detail.includes("三批")));
  const complete = completion.rows.find((item) => item.cells[3] === "一批");
  assert.equal(number(complete.cells[6]), "4");
  assert.equal(complete.cells[7], "scheme");
  assert.equal(number(complete.cells[9]), "0");
  assert.ok(complete.sources.some((item) => item.entity === "quota_items") && complete.sources.some((item) => item.entity === "delivery_sources"));
});

test("完成度不猜测：未显式归属列批的已确认来源 → 同包件同物料列批未知 + 未分配提醒；单位不一致不混比；缺定额实体整带未知", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1", "cb1");
  batch(data, "cb1", "一批"); quota(data, "cb1", ["mat1", "4"]);
  batch(data, "cb2", "二批"); quota(data, "cb2", ["mat1", "10"]);
  // 第二批交付来源没有列批归属（独立行，不挂指令源）
  confirmed(data, "dlv2", "2026-01-21", "1", "1022", null);
  let overview = buildOverview(data, selection());
  const completion = section(overview, OVERVIEW_COMPLETION_SECTION);
  const statusOf = (label) => completion.rows.find((item) => item.cells[3] === label).cells[10];
  assert.equal(statusOf("一批"), "未知");
  assert.equal(statusOf("二批"), "未知");
  assert.match(completion.rows.find((item) => item.cells[3] === "一批").cells[11], /未显式归属列批/);
  const loose = overview.alerts.filter((item) => item.key === "unassigned" && item.detail.includes("未显式归属列批"));
  assert.equal(loose.length, 1);
  assert.equal(loose[0].source.entity, "delivery_sources");
  // 明确归属后恢复：cb1 4 ≥ 4 完整；cb2 已交 1 < 10 部分
  data.delivery_sources.at(-1).values.column_batch = "cb2";
  overview = buildOverview(data, selection());
  const fixed = section(overview, OVERVIEW_COMPLETION_SECTION);
  assert.equal(fixed.rows.find((item) => item.cells[3] === "一批").cells[10], "完整");
  assert.equal(fixed.rows.find((item) => item.cells[3] === "二批").cells[10], "部分");
  assert.equal(number(fixed.rows.find((item) => item.cells[3] === "二批").cells[8]), "1");
  // 不同单位不混比：mat2（千克）按千克交付到 cb1 → 件/千克分列，定额方案含两物料
  const data2 = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1", "cb1");
  batch(data2, "cb1", "一批"); quota(data2, "cb1", ["mat1", "4"], ["mat2", "3"]);
  data2.materials.push(row("mat2", { code: "B", name: "原料", unit: "千克" }));
  data2.obligations.push(row("obl2", { package: "pkg1", material: "mat2", quantity: "5", unit: "千克", source_key: "S2" }));
  data2.delivery_lines.push(line("dlv", 2, "2", "2000", { material: "mat2", unit: "千克", order: 2, unit_price: "10" }));
  data2.delivery_sources.push(source("l_dlv_2", 1, "2", "2000", { obligation: "obl2", plan_item: null, column_batch: "cb1" }));
  const separated = buildOverview(data2, selection());
  const completion2 = section(separated, OVERVIEW_COMPLETION_SECTION);
  assert.equal(completion2.rows.find((item) => item.cells[3] === "一批" && item.cells[4] === "A · 配件").cells[10], "完整");
  assert.equal(completion2.rows.find((item) => item.cells[3] === "一批" && item.cells[4] === "B · 原料").cells[10], "部分");
  // 整列批对象：A 完整但 B 部分 → 该列 部分（局部完整不冒充整列）
  assert.equal(section(separated, OVERVIEW_OBJECT_SECTION).rows[0].cells[9], "部分");
  // 数量指标按单位分列，不跨单位合计
  assert.equal(metric(separated, "delivery.actual").value, "4");
  assert.equal(metric(separated, "delivery.actual", "千克").value, "2");
  assert.equal(section(separated, "交付明细 · 按项目").totals.length, 2);
  // 单位不一致（物料主数据改为“克”，义务/交付仍为千克）→ 未知并说明，不换算不混比
  data2.materials[1].values.unit = "克";
  const mixed = buildOverview(data2, selection());
  const mixedRow = section(mixed, OVERVIEW_COMPLETION_SECTION).rows.find((item) => item.cells[3] === "一批" && item.cells[4] === "B · 原料");
  assert.deepEqual(mixedRow.cells.slice(8, 10), [null, null]);
  assert.equal(mixedRow.cells[10], "未知");
  assert.match(mixedRow.cells[11], /单位/);
  // 任一物料未知 → 整列批对象未知（即使 A 已完整）
  assert.equal(section(mixed, OVERVIEW_OBJECT_SECTION).rows[0].cells[9], "未知");
  assert.equal(metric(mixed, "delivery.completion.complete", "列").value, "0");
  assert.equal(metric(mixed, "delivery.completion.unknown", "列").value, "1");
  // 定额实体缺失 → 完成度整带未知（其余带不受影响），不静默少算
  const noQuota = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1", "cb1");
  batch(noQuota, "cb1", "一批");
  for (const entity of OVERVIEW_QUOTA_ENTITIES) delete noQuota[entity];
  const missing = buildOverview(noQuota, selection());
  assert.equal(band(missing, "delivery.completion").completeness, "unknown");
  assert.equal(section(missing, OVERVIEW_COMPLETION_SECTION).rows[0].cells[10], "未知");
  assert.equal(band(missing, "delivery.actual").completeness, "complete");
});

test("AC2 整列批反例：同包件两列各要求 A+B，第一列仅 A 齐、第二列仅 B 齐 → 完整 0 / 部分 2；列/批/辆分别计数不互相合计；缺失计数单位只记未标明单位（不由 group_id 推断）", () => {
  const data = base();
  data.materials.push(row("mat2", { code: "B", name: "原料", unit: "千克" }));
  data.obligations.push(row("obl2", { package: "pkg1", material: "mat2", quantity: "6", unit: "千克", source_key: "S2" }));
  batch(data, "cb1", "一批"); quota(data, "cb1", ["mat1", "4"], ["mat2", "3"]);
  batch(data, "cb2", "二批"); quota(data, "cb2", ["mat1", "4"], ["mat2", "3"]);
  // 第一列：A 齐（4 ≥ 4）、B 未交；第二列：B 齐（3 ≥ 3）、A 未交。同包件同物料，交付到不同列批，互不计入
  confirmed(data, "d1", "2026-01-20", "4", "4089", "s_l_ins_1", "cb1");
  confirmed(data, "d2", "2026-01-21", "3", "3000", null, "cb2", { material: "mat2", unit: "千克", unit_price: "10" });
  data.delivery_sources.at(-1).values.obligation = "obl2";
  let overview = buildOverview(data, selection());
  const objects = section(overview, OVERVIEW_OBJECT_SECTION);
  const objectOf = (label, report = objects) => report.rows.find((item) => item.cells[3] === label);
  assert.equal(objectOf("一批").cells[9], "部分");
  assert.equal(objectOf("二批").cells[9], "部分");
  // 每列 1 项物料完整 + 1 项部分：局部完整不冒充整列
  assert.deepEqual(objectOf("一批").cells.slice(5, 9).map(number), ["2", "1", "1", "0"]);
  assert.deepEqual(objectOf("二批").cells.slice(5, 9).map(number), ["2", "1", "1", "0"]);
  assert.equal(metric(overview, "delivery.completion.complete", "列").value, "0");
  assert.equal(metric(overview, "delivery.completion.partial", "列").value, "2");
  assert.equal(metric(overview, "delivery.completion.unknown", "列").value, "0");
  assert.deepEqual(objects.totals.map((item) => item.cells.slice(0, 9)), [["合计（列）", "—", "—", "2 个", "列", { number: "4" }, { number: "2" }, { number: "2" }, { number: "0" }]]);
  // 物料下钻：A 在一批完整、B 在二批完整，但说明中标明所属列批整体为部分；二批的 A 已交 = 0（一批的 4 件不计入二批）
  const materials = section(overview, OVERVIEW_COMPLETION_SECTION);
  const rowOf = (label, material) => materials.rows.find((item) => item.cells[3] === label && item.cells[4] === material);
  assert.equal(rowOf("一批", "A · 配件").cells[10], "完整");
  assert.match(rowOf("一批", "A · 配件").cells[11], /所属列批「一批」整体：部分/);
  assert.equal(rowOf("一批", "B · 原料").cells[10], "未执行");
  assert.equal(rowOf("二批", "A · 配件").cells[10], "未执行");
  assert.equal(number(rowOf("二批", "A · 配件").cells[8]), "0");
  assert.equal(rowOf("二批", "B · 原料").cells[10], "完整");
  // 物料筛选只收窄展示行，整列批对象仍按全部应交物料判定
  const onlyB = buildOverview(data, selection(), { materialId: "mat2" });
  assert.equal(objectOf("一批", section(onlyB, OVERVIEW_OBJECT_SECTION)).cells[9], "部分");
  assert.equal(section(onlyB, OVERVIEW_COMPLETION_SECTION).rows.some((item) => item.cells[4] === "A · 配件"), false);
  assert.equal(section(onlyB, OVERVIEW_OBJECT_SECTION).rows.length, 2);
  // 计数单位分别统计：批（三批 A 4/4 完整）、辆（四辆 A 2/2 完整）、未标明单位（五批 group_id 写着“列”也不推断；A 1/4 部分）
  batch(data, "cb3", "三批", { count_unit: "批" }); quota(data, "cb3", ["mat1", "4"]);
  batch(data, "cb4", "四辆", { count_unit: "辆" }); quota(data, "cb4", ["mat1", "2"]);
  batch(data, "cb5", "五批", { count_unit: null, group_id: "列" }); quota(data, "cb5", ["mat1", "4"]);
  confirmed(data, "d3", "2026-01-22", "4", "4089", null, "cb3");
  confirmed(data, "d4", "2026-01-23", "2", "2044", null, "cb4");
  confirmed(data, "d5", "2026-01-24", "1", "1022", null, "cb5");
  overview = buildOverview(data, selection());
  assert.equal(metric(overview, "delivery.completion.complete", "列").value, "0");
  assert.equal(metric(overview, "delivery.completion.partial", "列").value, "2");
  assert.equal(metric(overview, "delivery.completion.complete", "批").value, "1");
  assert.equal(metric(overview, "delivery.completion.partial", "批").value, "0");
  assert.equal(metric(overview, "delivery.completion.complete", "辆").value, "1");
  assert.equal(metric(overview, "delivery.completion.partial", "辆").value, "0");
  assert.equal(metric(overview, "delivery.completion.complete", OVERVIEW_UNMARKED_UNIT).value, "0");
  assert.equal(metric(overview, "delivery.completion.partial", OVERVIEW_UNMARKED_UNIT).value, "1");
  // 每个计数单位各自 3 个指标，没有任何跨单位的合计指标
  const completionMetrics = overview.metrics.filter((item) => item.key.startsWith("delivery.completion"));
  assert.equal(completionMetrics.length, 4 * (OVERVIEW_COUNT_UNITS.length + 1));
  assert.deepEqual([...new Set(completionMetrics.map((item) => item.unit))], [...OVERVIEW_COUNT_UNITS, OVERVIEW_UNMARKED_UNIT]);
  assert.equal(completionMetrics.every((item) => item.drilldown === OVERVIEW_OBJECT_SECTION), true);
  const mixedObjects = section(overview, OVERVIEW_OBJECT_SECTION);
  assert.deepEqual(mixedObjects.totals.map((item) => [item.cells[0], ...item.cells.slice(5, 9).map(number)]), [["合计（列）", "4", "2", "2", "0"], ["合计（批）", "1", "1", "0", "0"], ["合计（辆）", "1", "1", "0", "0"], ["合计（未标明单位）", "1", "0", "1", "0"]]);
  assert.equal(objectOf("五批", mixedObjects).cells[4], OVERVIEW_UNMARKED_UNIT);
  assert.equal(objectOf("五批", mixedObjects).cells[9], "部分");
  assert.equal(objectOf("三批", mixedObjects).cells[9], "完整");
  assert.equal(objectOf("四辆", mixedObjects).cells[9], "完整");
  // 统计带声明计数单位且不互相合计
  assert.match(band(overview, "delivery.completion").unit, /不互相合计/);
  assert.match(band(overview, "delivery.completion").factSource, /count_unit/);
});

test("开票：蓝/红/票面未分配/欠开来自 invoiceEffects 与 invoiceRequestRemainder；蓝 + 红 = 行效果合计（无重复）；草稿金额 null ≠ 0", () => {
  const { data, requestId, sourceId } = withRequest(base());
  const issued = issueBlue(data, { requestId, sourceId }, "6", "6000");
  let overview = buildOverview(issued.data, selection());
  assert.equal(metric(overview, "invoice.blue", "CNY").value, "60.00");
  assert.equal(metric(overview, "invoice.pending", "CNY").value, "40.00");
  assert.equal(metric(overview, "invoice.pendingQuantity").value, "4");
  assert.equal(band(overview, "invoice.pending").period.basis, "cumulative");
  assert.equal(section(overview, OVERVIEW_REQUEST_SECTION).rows[0].cells[3], "REQ");
  assert.equal(number(section(overview, OVERVIEW_REQUEST_SECTION).rows[0].cells[13]), "40.00");
  // 票面未分配：登记但未归属的蓝票
  const unassigned = apply(issued.data, saveActualInvoice(issued.data, invoiceFactsFromRows(issued.data), actual({ invoiceNo: "B2", lines: [invoiceLine({ quantity: "5", netAmount: "5000", taxAmount: "0", grossAmount: "5000" })] }))).data;
  overview = buildOverview(unassigned, selection());
  assert.equal(metric(overview, "invoice.unassigned", "CNY").value, "50.00");
  // 蓝字（已归属）不受票面未分配影响：未分配单列，不混进蓝字
  assert.equal(metric(overview, "invoice.blue", "CNY").value, "60.00");
  assert.equal(metric(overview, "invoice.net", "CNY").value, "110.00");
  assert.ok(overview.alerts.some((item) => item.key === "unassigned" && item.detail.includes("B2") && item.source.entity === "actual_invoice_lines"));
  // 红字（价格折让）为负数；净开票 = 蓝 + 红 + 票面未分配，恰等于期间内全部票面行效果（每行只计一次）
  const red = issueRed(unassigned, issued.blue, invoiceLine({ redKind: "priceDiscount", quantity: "0", netAmount: "-1000", taxAmount: "0", grossAmount: "-1000" }), { invoiceNo: "R1" });
  overview = buildOverview(red, selection());
  assert.equal(metric(overview, "invoice.blue", "CNY").value, "60.00");
  assert.equal(metric(overview, "invoice.red", "CNY").value, "-10.00");
  assert.equal(metric(overview, "invoice.net", "CNY").value, "100.00");
  const lineEffects = invoiceEffects(invoiceFactsFromRows(red)).lines.filter((item) => item.invoiceId !== issued.blue.id || true);
  const totalGross = lineEffects.reduce((total, item) => total + BigInt(item.grossEffect), 0n);
  assert.equal(totalGross, 10000n);
  const invoiceDrill = section(overview, "开票明细 · 按项目");
  assert.equal(number(invoiceDrill.totals[0].cells[7]), "60.00");
  assert.equal(number(invoiceDrill.totals[0].cells[11]), "100.00");
  assert.equal(number(invoiceDrill.totals[0].cells[10]), "-10.00");
  assert.equal(number(invoiceDrill.totals[0].cells[12]), "50.00");
  assert.equal(section(overview, "开票趋势（按月）").rows[0].cells[0], "2026-01");
  assert.equal(number(section(overview, "开票趋势（按月）").rows[0].cells[4]), "100.00");
  // 草稿申请：数量已知金额未知 → 欠开金额 null、提醒缺价/未确认；不放宽数量
  const draft = withRequest(base(), { status: "draft", requestNo: "DR", line: { quantity: "3", expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null } });
  const draftOverview = buildOverview(draft.data, selection());
  assert.equal(metric(draftOverview, "invoice.pending", "CNY").value, null);
  assert.equal(metric(draftOverview, "invoice.pendingQuantity").value, "3");
  assert.equal(band(draftOverview, "invoice.pending").completeness, "partial");
  assert.ok(draftOverview.alerts.some((item) => item.key === "unconfirmed" && item.detail.includes("DR")));
  assert.ok(draftOverview.alerts.some((item) => item.key === "missingPrice" && item.detail.includes("DR")));
});

test("筛选只收窄不放宽：项目快照/物料/单据/申请；按单据筛选不推导计划与待发；坏输入抛错", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  data.projects.push(row("proj2", { code: "B", name: "合成项目乙", customer: "pty1", category: "标准" }));
  data.packages[0].values.project = "proj2";
  // 实际按行项目快照 A；计划/待发按包件当前项目 B
  assert.equal(metric(buildOverview(data, selection({ projectId: "proj1" })), "delivery.actual").value, "4");
  assert.equal(metric(buildOverview(data, selection({ projectId: "proj1" })), "delivery.plan").value, "0");
  assert.equal(metric(buildOverview(data, selection({ projectId: "proj2" })), "delivery.actual").value, "0");
  assert.equal(metric(buildOverview(data, selection({ projectId: "proj2" })), "delivery.plan").value, "15");
  assert.equal(buildOverview(data, selection({ projectId: "proj1" })).selection.projectId, "proj1");
  // 单据范围：只计所选单据；计划/待发不越界推导 → 未知 + 问题
  const only = buildOverview(data, selection({ deliveryDocumentIds: ["dlv"] }));
  assert.equal(metric(only, "delivery.actual").value, "4");
  assert.equal(metric(only, "delivery.plan").value, null);
  assert.equal(metric(only, "delivery.pending").value, null);
  assert.equal(band(only, "delivery.pending").completeness, "unknown");
  assert.equal(band(only, "delivery.plan").completeness, "unknown");
  assert.ok(only.issues.some((item) => item.includes("不越界")));
  assert.equal(only.alerts.some((item) => item.key === "overdue"), false);
  assert.equal(metric(buildOverview(data, selection({ deliveryDocumentIds: ["none"] })), "delivery.actual").value, "0");
  // 物料：只收窄到该物料；不存在则拒绝
  assert.equal(metric(buildOverview(data, selection(), { materialId: "mat1" }), "delivery.actual").value, "4");
  assert.equal(buildOverview(data, selection(), { materialId: "mat1" }).selection.materialId, "mat1");
  assert.throws(() => buildOverview(data, selection(), { materialId: "mat9" }), { code: "overview_material_missing" });
  // 申请范围：欠开只看所选申请
  const sourced = withRequest(data);
  const second = withRequest(sourced.data, { requestNo: "REQ2" });
  assert.equal(metric(buildOverview(second.data, selection()), "invoice.pending", "CNY").value, "200.00");
  assert.equal(metric(buildOverview(second.data, selection({ requestId: sourced.data.invoice_requests[0].id })), "invoice.pending", "CNY").value, "100.00");
  assert.equal(section(buildOverview(second.data, selection({ requestId: sourced.data.invoice_requests[0].id })), OVERVIEW_REQUEST_SECTION).rows.length, 1);
  // 坏输入：缺实体 / 范围颠倒
  const broken = base();
  delete broken.delivery_sources;
  assert.throws(() => buildOverview(broken, selection()), { code: "overview_entities_missing" });
  assert.throws(() => buildOverview(base(), selection({ from: "2026-02-01", to: "2026-01-01" })), { code: "selection_range" });
  assert.throws(() => buildOverview(base(), selection({ asOf: "2026-13-01" })));
});

test("预算引用：T06 结果与指标一致且带预算规则版本；口径未确认 → null/未知/未就绪；截至日后的事实不进入", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "4", "4089", "s_l_ins_1");
  const overview = buildOverview(data, selection(), { budget: { config: config(), inputs: [estimate()] } });
  assert.equal(overview.reports.T06.template, "T06");
  assert.equal(metric(overview, "budget.sales", "CNY").value, "153.33");
  assert.equal(overview.reports.T06.sections[0].totals[0].cells[4].number, "153.33");
  assert.equal(metric(overview, "budget.cost", "CNY").value, "50.00");
  assert.ok(band(overview, "budget.sales").rulesVersion.includes("budget-rules@1"));
  assert.equal(band(overview, "budget.sales").completeness, "complete");
  const costSources = metric(overview, "budget.cost", "CNY").sources;
  assert.ok(costSources.some(source => source.entity === "budget_estimates" && source.id === "be1"));
  assert.deepEqual(band(overview, "budget.cost").sources, costSources);
  assert.equal(overview.selection.budgetProfileId, "bp1");
  const draft = buildOverview(data, selection(), { budget: { config: config({ basis: null, taxBasis: null, currency: null, displayUnit: null, month: null }), inputs: [] } });
  assert.equal(metric(draft, "budget.sales", "币种未确认").value, null);
  assert.equal(band(draft, "budget.sales").completeness, "unknown");
  assert.ok(draft.alerts.some((item) => item.key === "notReady" && item.detail.includes("预算口径未就绪")));
  // 截至日 1/10：1/20 的交付与 1/15 的票据不进入统计
  const sourced = withRequest(data);
  const issued = issueBlue(sourced.data, { requestId: sourced.requestId, sourceId: sourced.sourceId }, "10", "10000");
  const settled = buildOverview(issued.data, selection());
  assert.equal(metric(settled, "invoice.pendingQuantity").value, "0");
  const settledRow = section(settled, OVERVIEW_REQUEST_SECTION).rows.find(item => item.cells[3] === "REQ");
  assert.deepEqual(settledRow.cells.slice(9, 13).map(cell => cell.number), ["10", "10", "0", "0"]);
  assert.ok(settledRow.sources.some(source => source.entity === "invoice_request_sources"));
  const early = buildOverview(issued.data, selection({ asOf: "2026-01-10" }));
  assert.equal(metric(early, "delivery.actual").value, "0");
  assert.equal(metric(early, "invoice.blue", "CNY").value, "0.00");
  assert.equal(metric(early, "invoice.pending", "CNY").value, "100.00");
});

test("总览由项目汇总引用预算，未采用的预计仅在核对明细保有来源", () => {
  const inputs = [
    estimate({ id: "sales-project", kind: "periodSales", periodMinor: "32110" }),
    estimate({ id: "sales-package", kind: "periodSales", scopeKey: "package:proj1/pkg1", package: "pkg1", periodMinor: "22000" }),
    estimate(),
  ];
  const overview = buildOverview(base(), selection(), { budget: { config: config({ basis: "manualEstimate" }), inputs } });
  assert.equal(metric(overview, "budget.sales", "CNY").value, "321.10");
  assert.equal(metric(overview, "budget.cost", "CNY").value, "50.00");
  for (const key of ["budget.sales", "budget.cost"]) {
    const refs = band(overview, key).sources.filter(item => item.entity === "budget_estimates");
    assert.deepEqual(new Set(refs.map(item => item.id)), new Set(["sales-project", "be1"]));
    assert.deepEqual(metric(overview, key, "CNY").sources, band(overview, key).sources);
  }
  assert.ok(overview.reports.T06.sections[1].rows.some(item => item.sources.some(source => source.id === "sales-package") && item.cells[6] === null));
});

test("总览引用 T06 的分单位缺项并保留销售，成本来源对应截至日内的实际、开放和未下达", () => {
  const data = confirmed(base(), "dlv", "2026-01-20", "8", "8177", "s_l_ins_1");
  data.delivery_documents.push(document("other-ins", "instruction_open", "无来源开放指令", "2026-01-08"));
  data.delivery_lines.push(line("other-ins", 1, "5", "5111"));
  data.materials[0].values.unit = "箱";
  data.delivery_documents.push(document("manual-dlv", "delivery_confirmed", "DLV-2", "2026-01-21"));
  data.delivery_lines.push(line("manual-dlv", 1, "2", "2044", { unit: "箱" }));
  const inputs = [
    estimate({ id: "manual-sales", kind: "periodSales", periodMinor: "32110" }),
    estimate({ id: "unit-cost", kind: "unitCost", scopeKey: "material:proj1/pkg1/mat1", periodMinor: null, unitCost: "2.50", package: "pkg1", material: "mat1" }),
  ];
  const build = asOf => buildOverview(data, selection({ asOf, projectId: "proj1" }),
    { budget: { config: config({ basis: "manualEstimate", cutoff: asOf }), inputs } });
  const early = build("2026-01-20");
  assert.equal(metric(early, "delivery.actual").value, "8");
  assert.equal(metric(early, "delivery.pending").value, "12");
  assert.equal(metric(early, "budget.cost", "CNY").value, "50.00");
  assert.equal(band(early, "budget.cost").completeness, "complete");
  assert.ok(!metric(early, "budget.cost", "CNY").sources.some(item => item.id === "l_manual-dlv_1"));

  const mixed = build("2026-01-21");
  assert.equal(metric(mixed, "delivery.actual", "件").value, "8");
  assert.equal(metric(mixed, "delivery.pending", "件").value, "12");
  assert.equal(metric(mixed, "delivery.actual", "箱").value, "2");
  assert.equal(metric(mixed, "budget.sales", "CNY").value, "321.10");
  assert.equal(metric(mixed, "budget.cost", "CNY").value, null);
  const cost = band(mixed, "budget.cost");
  assert.equal(cost.completeness, "unknown");
  assert.equal(mixed.reports.T06.sections[0].totals[0].cells[5], null);
  assert.deepEqual(cost.issues, mixed.reports.T06.issues);
  assert.match(cost.issues[0], /20 件、2 箱/);
  assert.ok(mixed.alerts.some(item => item.key === "notReady" && item.detail === "预算口径未就绪：" + cost.issues[0]));
  for (const id of ["l_dlv_1", "s_l_ins_1", "l_other-ins_1", "pli_2", "obl1", "l_manual-dlv_1"]) {
    assert.equal(cost.sources.find(source => source.id === id)?.digest, "guard-" + id);
  }
});

test("可回溯与告警结构：指标/统计带/表行来源含 id+digest；alerts 含 key/label/action/source；交付侧缺价与草稿提醒", () => {
  const data = base();
  data.delivery_documents.push(document("drf", "delivery_draft", "DRF-1", "2026-01-06"));
  data.delivery_lines.push(line("drf", 1, "1", null));
  data.delivery_sources.push(source("l_drf_1", 1, "1", null, { plan_item: null }));
  const overview = buildOverview(data, selection());
  assert.ok(overview.alerts.some((item) => item.key === "missingPrice" && item.detail.includes("DRF-1") && item.source.entity === "delivery_lines"));
  assert.ok(overview.alerts.some((item) => item.key === "unconfirmed" && item.detail.includes("DRF-1")));
  assert.ok(overview.alerts.some((item) => item.key === "unconfirmed" && item.detail.includes("DRF-1") && item.source.entity === "delivery_documents"));
  for (const item of overview.alerts) {
    assert.ok(["overdue", "missingPrice", "unconfirmed", "unreconciled", "unassigned", "notReady"].includes(item.key));
    assert.ok(item.label && item.action && typeof item.detail === "string");
    if (item.source !== null) assert.ok(item.source.entity && item.source.id && item.source.digest === "guard-" + item.source.id);
  }
  for (const item of overview.metrics) {
    assert.ok(EXPECTED_BANDS.includes(item.band) || item.band.startsWith("budget."));
    assert.deepEqual(item.scope, { projectId: null, agreementId: null, packageId: null, materialId: null });
    for (const source of item.sources) assert.equal(source.digest, "guard-" + source.id);
  }
  for (const item of overview.bands) for (const source of item.sources) assert.equal(source.digest, "guard-" + source.id);
  for (const reportSection of overview.sections) {
    assert.ok(reportSection.columns.length > 0);
    for (const reportRow of [...reportSection.rows, ...(reportSection.totals ?? [])]) {
      assert.equal(reportRow.cells.length, reportSection.columns.length, reportSection.title);
      for (const source of reportRow.sources) assert.equal(source.digest, "guard-" + source.id);
    }
  }
  assert.deepEqual(overview.sections.map((item) => item.title), [
    "交付明细 · 按项目", "交付明细 · 按合同", "交付明细 · 按包件", "交付明细 · 按物料",
    "开票明细 · 按项目", "开票明细 · 按合同", "开票明细 · 按包件", "开票明细 · 按物料",
    OVERVIEW_COMPLETION_SECTION, OVERVIEW_OBJECT_SECTION, OVERVIEW_REQUEST_SECTION, "交付趋势（按月）", "开票趋势（按月）",
  ]);
  assert.ok(overview.metadata.some(([key, value]) => key === "数据版本" && value === "dv1"));
  assert.ok(OVERVIEW_REQUIRED_ENTITIES.includes("delivery_sources"));
});

test("小数交付数量可与小数定额比较，零执行和部分执行分别计数", () => {
  const data = base();
  batch(data,"frac","01"); quota(data,"frac",["mat1","2.75"]);
  batch(data,"none","02"); quota(data,"none",["mat1","2.75"]);
  confirmed(data,"fractional","2026-01-15","1.25","1278",null,"frac");
  const overview = buildOverview(data,selection());
  const detail = section(overview,OVERVIEW_COMPLETION_SECTION).rows.find(row => row.cells[3] === "01");
  assert.equal(number(detail.cells[9]),"1.5");
  assert.equal(metric(overview,"delivery.completion.partial","列").value,"1");
  assert.equal(metric(overview,"delivery.completion.unstarted","列").value,"1");
});

test("跨包件合行的欠开按仍开放来源守恒，包件筛选不会取整行", () => {
  const data = base();
  data.packages.push(row("pkg2",{project:"proj1",code:"P2"}));
  data.obligations.push(row("obl2",{package:"pkg2",material:"mat1",quantity:"15",unit:"件",source_key:"S2"}));
  data.package_agreement_bindings.push(row("b2",{package:"pkg2",agreement:"agr1",state:"bound"}));
  const request = {id:"req_new", direction:"blue", requestNo:"SYN-MULTI",date:"2026-01-01",currency:"CNY",
    projectId:id.project("proj1"),packageId:null,agreementId:id.agreement("agr1"),status:"confirmed",lines:[requestLine()]};
  const shares = ["1","2"].map((n,i) => ({id:"rs_share"+n,source:{kind:"obligation",obligationId:id.obligation("obl"+n)},
    quantity:i === 0 ? "3.25" : "6.75",projectId:"proj1",packageId:"pkg"+n,agreementId:"agr1"}));
  const plan = saveInvoiceRequest(data,invoiceFactsFromRows(data),request,[{requestId:request.id,lineId:request.lines[0].id,shares}]);
  const saved = apply(data,plan).data;
  for (const [packageId,quantity,amount] of [["pkg1","3.25","32.50"],["pkg2","6.75","67.50"]]) {
    const overview = buildOverview(saved,selection({packageId}));
    assert.equal(metric(overview,"invoice.pendingQuantity","件").value,quantity);
    assert.equal(metric(overview,"invoice.pending","CNY").value,amount);
  }
});

test("截至日前已知的未来排期仍在期间内，未来的实际交付尚不计入", () => {
  const data = base();
  data.delivery_plan_items[0].values.plan_date = "2026-01-25";
  confirmed(data, "later", "2026-01-26", "4", "4089", null);
  const result = buildOverview(data, selection({ asOf: "2026-01-20" }));
  assert.equal(metric(result, "delivery.plan", "件").value, "15");
  assert.equal(metric(result, "delivery.actual", "件").value, "0");
});
test("部分归属的交付保留整行实际量，期间前的未结排期仍有逾期提醒", () => {
  const data = base();
  data.delivery_plan_items[0].values.plan_date = "2025-12-20";
  confirmed(data, "received", "2026-01-20", "10", null, null);
  data.delivery_sources.at(-1).values.quantity = "6";
  const overview = buildOverview(data, selection());
  assert.equal(metric(overview, "delivery.actual").value, "10");
  assert.ok(overview.alerts.some(item => item.key === "unassigned" && item.source.id === "l_received_1"));
  assert.ok(overview.alerts.some(item => item.key === "overdue" && item.detail.includes("2025-12-20")));
  assert.equal(metric(overview, "delivery.pending").value, "5");
});

const completionRow = (overview, label) => section(overview, OVERVIEW_COMPLETION_SECTION).rows.find((item) => item.cells[3] === label);
const looseAlerts = (overview) => overview.alerts.filter((item) => item.key === "unassigned" && item.detail.includes("未显式归属列批"));
const alertQuantity = (item) => Number(/有 (-?[\d.]+) 件/.exec(item.detail)[1]);

test("跨包件合行余量传播未知：来源同包 → 该包同物料列批未知；多包 → 都未知且余量只记一次（不按包件复制）；缺来源 → 包件未知按项目快照", () => {
  // 多包件：10 件 = pkg1/cb1 3 + pkg2/cb2 3 + 余量 4 → 两列同物料都未知；余量 4 只记一次（不是每包 4）
  const data = mergedDelivery(twoBatches(), "dlv", "2026-01-20", "10", [{ obligation: "obl1", quantity: "3", columnBatch: "cb1" }, { obligation: "obl2", quantity: "3", columnBatch: "cb2" }]);
  let overview = buildOverview(data, selection());
  assert.equal(completionRow(overview, "一批").cells[10], "未知");
  assert.equal(completionRow(overview, "二批").cells[10], "未知");
  assert.match(completionRow(overview, "一批").cells[11], /跨包件合行有 4 件 .*涉及 P、P2.*不按包件重复计数/);
  assert.equal(looseAlerts(overview).length, 1);
  assert.match(looseAlerts(overview)[0].detail, /跨包件合行（P、P2）.* 有 4 件 .*无法确定所属包件/);
  assert.equal(looseAlerts(overview).reduce((total, item) => total + alertQuantity(item), 0), 4);
  assert.equal(metric(overview, "delivery.completion.unknown", "列").value, "2");
  assert.equal(metric(overview, "delivery.completion.partial", "列").value, "0");
  assert.equal(metric(overview, "delivery.actual").value, "10");
  // 包件筛选：余量可能属于所选包件 → 仍未知；包件筛选不取整行实际量
  overview = buildOverview(data, selection({ packageId: "pkg1" }));
  assert.equal(completionRow(overview, "一批").cells[10], "未知");
  assert.equal(completionRow(overview, "二批"), undefined);
  assert.equal(metric(overview, "delivery.actual").value, "3");
  assert.equal(looseAlerts(overview).length, 1);
  // 截至日早于交付日：事实不进入
  overview = buildOverview(data, selection({ asOf: "2026-01-19" }));
  assert.equal(completionRow(overview, "一批").cells[10], "未执行");
  assert.equal(looseAlerts(overview).length, 0);

  // 来源全在 pkg1 → 余量可定归属 pkg1：一批未知，二批不受影响（沿用普通行的提醒措辞）
  const single = mergedDelivery(twoBatches(), "dlv", "2026-01-20", "10", [{ obligation: "obl1", quantity: "6", columnBatch: "cb1" }]);
  overview = buildOverview(single, selection());
  assert.equal(completionRow(overview, "一批").cells[10], "未知");
  assert.match(completionRow(overview, "一批").cells[11], /同包件同物料有 4 件 已确认来源未显式归属列批/);
  assert.equal(completionRow(overview, "二批").cells[10], "未执行");
  assert.equal(looseAlerts(overview).length, 1);
  assert.doesNotMatch(looseAlerts(overview)[0].detail, /跨包件/);
  // 筛到 pkg2：余量不属于它 → 不进范围
  overview = buildOverview(single, selection({ packageId: "pkg2" }));
  assert.equal(completionRow(overview, "二批").cells[10], "未执行");
  assert.equal(looseAlerts(overview).length, 0);

  // 缺来源：5 件全为余量，包件不可确定 → 项目快照内同物料列批都未知，余量只记一次；其他项目不受影响
  const orphan = twoBatches();
  orphan.projects.push(row("proj2", { code: "B", name: "另一项目", customer: "pty1", category: "标准" }));
  orphan.packages.push(row("pkg3", { code: "P3", project: "proj2" }));
  orphan.package_agreement_bindings.push(row("b3", { package: "pkg3", agreement: "agr1", state: "bound" }));
  batch(orphan, "cb3", "三批", { package: "pkg3" }); quota(orphan, "cb3", ["mat1", "4"]);
  mergedDelivery(orphan, "dlv", "2026-01-20", "5", []);
  overview = buildOverview(orphan, selection());
  assert.equal(completionRow(overview, "一批").cells[10], "未知");
  assert.equal(completionRow(overview, "二批").cells[10], "未知");
  assert.equal(completionRow(overview, "三批").cells[10], "未执行");
  assert.equal(looseAlerts(overview).length, 1);
  assert.match(looseAlerts(overview)[0].detail, /A · 合成项目 A · 配件 有 5 件 .*无法确定包件（缺来源）/);
  assert.equal(looseAlerts(overview).reduce((total, item) => total + alertQuantity(item), 0), 5);
  // 来源义务无包件：无列批来源 2 + 余量 3 同组（同项目同物料）→ 一条提醒 5 件，来源指向交付来源
  const noPackage = twoBatches();
  noPackage.obligations.push(row("obl3", { package: null, material: "mat1", quantity: "15", unit: "件", source_key: "S3" }));
  mergedDelivery(noPackage, "dlv", "2026-01-20", "5", [{ obligation: "obl3", quantity: "2" }]);
  overview = buildOverview(noPackage, selection());
  assert.equal(completionRow(overview, "一批").cells[10], "未知");
  assert.equal(completionRow(overview, "二批").cells[10], "未知");
  assert.equal(looseAlerts(overview).length, 1);
  assert.equal(alertQuantity(looseAlerts(overview)[0]), 5);
  assert.equal(looseAlerts(overview)[0].source.id, "s_dlv_1");
});

test("已取消的草稿申请：取消事件缺日期 / 空串 → 截止日状态未知（不再误标草稿欠开、不静默当作已取消）；有日期按日期判定", () => {
  const { data, requestId } = withRequest(base(), { status: "draft", requestNo: "REQ-D", line: { expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null } });
  const cancel = (date) => apply(data, requestAction(data, invoiceFactsFromRows(data), "cancelRequest", requestId, "取消依据", date)).data;
  const pendingRows = (overview) => section(overview, OVERVIEW_REQUEST_SECTION).rows.filter((item) => item.cells[3] === "REQ-D");
  const unknownAtCutoff = (saved) => {
    const overview = buildOverview(saved, selection());
    assert.equal(metric(overview, "invoice.pendingQuantity", "件").value, null);
    assert.equal(metric(overview, "invoice.pending", "CNY").value, null);
    assert.deepEqual(pendingRows(overview), []);
    assert.ok(overview.issues.includes("申请 REQ-D 截止日状态无法确定：关闭或取消缺处置日期"));
    assert.ok(overview.alerts.some((item) => item.key === "notReady" && item.detail.includes("REQ-D") && item.detail.includes("缺处置日期")));
    assert.ok(!overview.alerts.some((item) => item.key === "unconfirmed" && item.detail.includes("REQ-D")));
  };
  // 反例 1：取消事件无日期 → 原实现把它当截至日的草稿欠开（10 件 + “未确认”提醒）
  unknownAtCutoff(cancel(null));
  // 反例 2：宿主把空日期存成 "" → 原实现 "" <= asOf 当作截至日前已取消而静默跳过（伪造 0）
  const empty = cancel(null);
  empty.invoice_adjustments.at(-1).values.date = "";
  unknownAtCutoff(empty);
  // 有日期且在截至日前：已取消 → 跳过，欠开金额 0.00 为明确值、无欠开行/提醒（数量指标无行不伪造）
  const cancelled = buildOverview(cancel("2026-01-10"), selection());
  assert.equal(metric(cancelled, "invoice.pending", "CNY").value, "0.00");
  assert.equal(metric(cancelled, "invoice.pendingQuantity", "件"), undefined);
  assert.deepEqual(pendingRows(cancelled), []);
  assert.ok(!cancelled.alerts.some((item) => item.detail.includes("REQ-D")));
  // 取消晚于截至日：截至日仍是草稿 → 数量 10 件、金额 null（null ≠ 0）、未确认提醒
  const late = buildOverview(cancel("2026-02-20"), selection());
  assert.equal(metric(late, "invoice.pendingQuantity", "件").value, "10");
  assert.equal(metric(late, "invoice.pending", "CNY").value, null);
  assert.equal(pendingRows(late).length, 1);
  assert.equal(pendingRows(late)[0].cells[5], "草稿");
  assert.ok(late.alerts.some((item) => item.key === "unconfirmed" && item.detail.includes("REQ-D")));
});

test("共享 requestAtCutoff：仅「已取消且未保存金额」分支改为先按取消事件日期判定，其他状态原语义不变；预算与总览同一语义（草稿不计预测、不占计划，缺日期明确未知）", () => {
  // 与 budget.ts / overview-metrics.ts 相同的调用方式：真实 hasStoredAmounts（申请行是否保存金额）+ 该申请的全部处置事件
  const windowOf = (saved, requestNo, cutoff = "2026-01-31") => {
    const facts = invoiceFactsFromRows(saved);
    const request = facts.requests.find((item) => item.requestNo === requestNo);
    const hasStoredAmounts = facts.requestLines.some((line) => line.requestId === request.id && line.expectedNetAmount !== null);
    return requestAtCutoff(request, saved.invoice_adjustments.filter((event) => event.values.request === request.id.slice(4)), cutoff, hasStoredAmounts);
  };
  const act = (data, requestId, type, date) => apply(data, requestAction(data, invoiceFactsFromRows(data), type, requestId, "合成依据", date)).data;
  const withDate = (data, date) => { const copy = structuredClone(data); copy.invoice_adjustments.at(-1).values.date = date; return copy; };
  // 1) 已取消且未保存金额（草稿直接取消）：不再一律判「草稿」——截至日前已取消 → 已取消；取消晚于截至日 → 草稿；缺日期 / "" → 未知
  const { data, requestId } = withRequest(base(), { status: "draft", requestNo: "REQ-D", line: { expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null } });
  const undated = act(data, requestId, "cancelRequest", null);
  assert.deepEqual(windowOf(act(data, requestId, "cancelRequest", "2026-01-10"), "REQ-D"), { status: "cancelled" });
  assert.deepEqual(windowOf(act(data, requestId, "cancelRequest", "2026-02-20"), "REQ-D"), { status: "draft" });
  assert.deepEqual(windowOf(act(data, requestId, "cancelRequest", "2026-02-20"), "REQ-D", "2026-02-28"), { status: "cancelled" });
  for (const saved of [undated, withDate(undated, "")]) assert.deepEqual(windowOf(saved, "REQ-D"), { status: "unknown", reason: "关闭或取消缺处置日期" });
  // 2) 其他状态原语义不变：保存过金额的申请，终止晚于截至日 → 截至日仍是已确认（不是草稿）；缺日期 → 未知；截至日前已终止 → 终态
  const sourced = withRequest(base(), { requestNo: "REQ-C" });
  const closed = act(sourced.data, sourced.requestId, "closeRequest", "2026-02-20");
  assert.deepEqual(windowOf(closed, "REQ-C"), { status: "confirmed" });
  assert.deepEqual(windowOf(closed, "REQ-C", "2026-02-28"), { status: "closed" });
  assert.deepEqual(windowOf(act(sourced.data, sourced.requestId, "cancelRequest", "2026-02-20"), "REQ-C"), { status: "confirmed" });
  assert.deepEqual(windowOf(act(sourced.data, sourced.requestId, "cancelRequest", null), "REQ-C"), { status: "unknown", reason: "关闭或取消缺处置日期" });
  // 其他状态未保存金额的情形被领域校验拒绝（“金额未知却已有来源分配”），不可达；代码上仍只改「已取消且未保存金额」分支，其他状态一律走原路径
  // 3) 预算（T06 开票预测口径，经总览引用）与总览同一语义：草稿直接取消的申请在任何取消日期下都不计预测、不占计划（与未取消的草稿一致）；
  //    仅缺日期时多出一条带明确原因的未知，不静默当草稿跳过
  const planned = { ...data, invoice_series: [row("is1", { current_version: "iplv_1" })], invoice_plan_versions: [row("iplv_1", { series: "is1", version: 1 })], invoice_plan_items: [row("ipli_1", { plan_version: "iplv_1", obligation: "obl1", quantity: "15", plan_date: "2026-01-31" })] };
  const t06Of = (saved) => buildOverview(saved, selection(), { budget: { config: config({ basis: "invoiceForecast" }), inputs: [] } }).reports.T06;
  const baseline = t06Of(planned);
  const note = (t06) => t06.sections[0].rows[0].cells[6];
  assert.match(note(baseline), /计划未被申请占用 15 件/);
  for (const saved of [act(planned, requestId, "cancelRequest", "2026-01-10"), act(planned, requestId, "cancelRequest", "2026-02-20")]) {
    assert.deepEqual(t06Of(saved).issues, baseline.issues);
    assert.equal(note(t06Of(saved)), note(baseline));
  }
  for (const saved of [act(planned, requestId, "cancelRequest", null), withDate(act(planned, requestId, "cancelRequest", null), "")]) {
    const t06 = t06Of(saved);
    assert.deepEqual(t06.issues.filter((issue) => !issue.includes("price_unknown")), baseline.issues);
    assert.ok(t06.issues.some((issue) => issue.includes("price_unknown") && issue.includes("REQ-D") && issue.includes("关闭或取消缺处置日期")));
    assert.equal(note(t06), note(baseline), "未确认申请从不占计划：缺取消日期不把未申请量判为未知");
  }
});

/** 来源级关闭（closeQuantity / closeRemaining）：date 为 null（宿主 "" 同样读入 null）。 */
const closeSource = (data, type, sourceId, date, quantity = "0") => apply(data, requestAction(data, invoiceFactsFromRows(data), type, sourceId, "合成关闭依据", date, quantity)).data;
const requestRows = (overview, requestNo) => section(overview, OVERVIEW_REQUEST_SECTION).rows.filter((item) => item.cells[3] === requestNo);

function twoAmountSources() {
  const data = base();
  data.packages.push(row("pkg2", { code: "P2", project: "proj1" }));
  data.obligations.push(row("obl2", { package: "pkg2", material: "mat1", quantity: "15", unit: "件", source_key: "S2" }));
  data.package_agreement_bindings.push(row("b2", { package: "pkg2", agreement: "agr1", state: "bound" }));
  const detail = requestLine({ basis: "amount", quantity: "0" });
  const input = { id: "req_new", direction: "blue", requestNo: "REQ", date: "2026-01-01", currency: "CNY", projectId: id.project("proj1"), packageId: null, agreementId: id.agreement("agr1"), status: "confirmed", lines: [detail] };
  // 金额型 7:3：pkg1 70.00 / pkg2 30.00（来源彼此独立，不按剩余量分摊）
  const saved = apply(data, saveInvoiceRequest(data, invoiceFactsFromRows(data), input, [{ requestId: input.id, lineId: detail.id, shares: [
    { id: "rs_a", source: { kind: "obligation", obligationId: id.obligation("obl1") }, weight: 7, projectId: "proj1", packageId: "pkg1", agreementId: "agr1" },
    { id: "rs_b", source: { kind: "obligation", obligationId: id.obligation("obl2") }, weight: 3, projectId: "proj1", packageId: "pkg2", agreementId: "agr1" },
  ] }])).data;
  const sources = invoiceFactsFromRows(saved).requestSources;
  return { data: saved, a: sources.find((item) => item.packageId === id.package("pkg1")).id, b: sources.find((item) => item.packageId === id.package("pkg2")).id };
}

function twoQuantitySources() {
  const data = base();
  data.packages.push(row("pkg2", { code: "P2", project: "proj1" }));
  data.obligations.push(row("obl2", { package: "pkg2", material: "mat1", quantity: "15", unit: "件", source_key: "S2" }));
  data.package_agreement_bindings.push(row("b2", { package: "pkg2", agreement: "agr1", state: "bound" }));
  const detail = requestLine({ quantity: "10" });
  const input = { id: "req_new", direction: "blue", requestNo: "REQ-Q", date: "2026-01-01", currency: "CNY", projectId: id.project("proj1"), packageId: null, agreementId: id.agreement("agr1"), status: "confirmed", lines: [detail] };
  // 数量型合行 pkg1 6 件 / pkg2 4 件：剩余金额按仍开放来源的剩余量分摊
  const saved = apply(data, saveInvoiceRequest(data, invoiceFactsFromRows(data), input, [{ requestId: input.id, lineId: detail.id, shares: [
    { id: "rs_qa", source: { kind: "obligation", obligationId: id.obligation("obl1") }, quantity: "6", projectId: "proj1", packageId: "pkg1", agreementId: "agr1" },
    { id: "rs_qb", source: { kind: "obligation", obligationId: id.obligation("obl2") }, quantity: "4", projectId: "proj1", packageId: "pkg2", agreementId: "agr1" },
  ] }])).data;
  const sources = invoiceFactsFromRows(saved).requestSources;
  return { data: saved, a: sources.find((item) => item.packageId === id.package("pkg1")).id, b: sources.find((item) => item.packageId === id.package("pkg2")).id };
}

test("欠开提醒注明蓝字待开和红字待冲，明细和指标保留方向，草稿金额仍未知", () => {
  for (const [direction, quantity, action] of [["red", "-2", "红字待冲"], ["blue", "2", "蓝字待开"]]) {
    const { data } = withRequest(base(), { direction, status: "draft", requestNo: "RQ-2",
      line: { quantity: "2", expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null } });
    const overview = buildOverview(data, selection());
    const [pending] = requestRows(overview, "RQ-2");
    assert.equal(number(pending.cells[12]), quantity);
    assert.equal(pending.cells[13], null);
    assert.equal(metric(overview, "invoice.pendingQuantity", "件").value, quantity);
    assert.equal(metric(overview, "invoice.pending", "CNY").value, null);
    const alert = overview.alerts.find(item => item.key === "missingPrice" && item.detail.includes("RQ-2"));
    assert.ok(alert.detail.includes(action + " 2 件"), alert.detail);
    assert.match(alert.action, /单价.*税率/);
  }
});

test("已确认红字欠开在明细和指标中按同一方向扣减一次", () => {
  const original = withRequest(base());
  const issued = issueBlue(original.data, original, "10", "10000");
  const blueAllocationId = invoiceFactsFromRows(issued.data).allocations[0].id;
  const { data } = withRequest(issued.data, { direction: "red", requestNo: "RQ-R", blueAllocationId });
  const overview = buildOverview(data, selection());
  const [pending] = requestRows(overview, "RQ-R");
  assert.equal(pending.cells[4], "红字");
  assert.equal(pending.cells[5], "已确认");
  assert.equal(number(pending.cells[12]), "-10");
  assert.equal(number(pending.cells[13]), "-100.00");
  assert.equal(metric(overview, "invoice.pendingQuantity", "件").value, "-10");
  assert.equal(metric(overview, "invoice.pending", "CNY").value, "-100.00");
});

test("仅按金额核算的红字申请不提示待冲 0 件", () => {
  const { data } = withRequest(base(), { direction: "red", status: "draft", requestNo: "RQ-A",
    line: { basis: "amount", quantity: "0", expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null } });
  const overview = buildOverview(data, selection());
  const alert = overview.alerts.find(item => item.key === "missingPrice" && item.detail.includes("RQ-A"));
  assert.match(alert.detail, /红字待冲，按金额核算/);
  assert.match(alert.action, /净额.*税额.*总额/);
  assert.doesNotMatch(alert.action, /单价|税率/);
  assert.doesNotMatch(alert.detail, /0 件/);
  assert.equal(metric(overview, "invoice.pendingQuantity", "件"), undefined);
  assert.equal(metric(overview, "invoice.pending", "CNY").value, null);
});

test("跨包件开票申请在截至日仍是草稿，缺价提醒与明细和欠开数量使用同一范围", () => {
  const { data } = twoQuantitySources();
  data.invoice_adjustments.push(row("later-confirm", {
    type: "confirmRequest", request: data.invoice_requests[0].id, evidence: "合成确认事件", date: "2026-02-01",
  }));
  for (const [scope, expected] of [[{ packageId: "pkg2" }, "4"], [{ packageId: "pkg1" }, "6"], [{}, "10"]]) {
    const overview = buildOverview(data, selection(scope));
    assert.equal(metric(overview, "invoice.pendingQuantity", "件").value, expected);
    assert.equal(metric(overview, "invoice.pending", "CNY").value, null);
    const [pending] = requestRows(overview, "REQ-Q");
    assert.equal(pending.cells[5], "草稿");
    assert.equal(number(pending.cells[12]), expected);
    const alerts = overview.alerts.filter(item => item.key === "missingPrice" && item.detail.includes("REQ-Q"));
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].detail.includes(` ${expected} 件`), alerts[0].detail);
  }
});

test("来源级关闭缺日期：截至日剩余数量/金额未知（null ≠ 0）并带可追溯提醒；有日期按日期判定，晚于截至日不进入；\"\" 与 null 同样未知", () => {
  const { data, sourceId } = withRequest(base());
  const pendingRow = (overview) => requestRows(overview, "REQ")[0];
  const unknownAtCutoff = (saved) => {
    const overview = buildOverview(saved, selection());
    const event = saved.invoice_adjustments.at(-1);
    // 原实现把缺日期的关闭当作截至日前已发生：静默给出 7 件 / 70.00（closeRemaining 甚至伪造 0 / 0.00）
    assert.equal(metric(overview, "invoice.pendingQuantity", "件").value, null);
    assert.equal(metric(overview, "invoice.pending", "CNY").value, null);
    const cells = pendingRow(overview).cells;
    // 有日期事实保留：申请 10、已执行 0、有日期关闭 0；缺日期的关闭不冒充截至日前已关闭，剩余数量/金额为 null 而非 0
    assert.deepEqual([9, 10, 11, 12, 13].map((column) => number(cells[column])), ["10", "0", "0", null, null]);
    assert.match(cells[15], /缺日期.*未知/);
    // 可追溯：行 / 指标 / 提醒都指向缺日期的 invoice_adjustments 物理行
    assert.ok(pendingRow(overview).sources.some((item) => item.entity === "invoice_adjustments" && item.id === event.id));
    assert.ok(metric(overview, "invoice.pending", "CNY").sources.some((item) => item.entity === "invoice_adjustments" && item.id === event.id));
    assert.ok(metric(overview, "invoice.pendingQuantity", "件").sources.some((item) => item.entity === "invoice_adjustments" && item.id === event.id));
    assert.ok(overview.alerts.some((item) => item.key === "notReady" && item.detail.includes("REQ") && item.detail.includes("缺日期") && item.source?.entity === "invoice_adjustments" && item.source.id === event.id));
    assert.ok(overview.issues.some((item) => item.includes("REQ") && item.includes("缺日期")));
    assert.equal(band(overview, "invoice.pending").completeness, "partial");
    assert.ok(band(overview, "invoice.pending").issues.some((item) => item.includes("缺日期")));
  };
  // 反例 1：closeQuantity 3 无日期 → 原实现剩余 7 件 / 70.00 当作已知
  unknownAtCutoff(closeSource(data, "closeQuantity", sourceId, null, "3"));
  // 反例 2：closeRemaining 无日期 → 原实现剩余 0 件 / 0.00（伪造 0）
  unknownAtCutoff(closeSource(data, "closeRemaining", sourceId, null));
  // 反例 3：宿主把空日期存成 "" → 原实现 "" <= asOf 当作截至日前已关闭
  const empty = closeSource(data, "closeQuantity", sourceId, null, "3");
  empty.invoice_adjustments.at(-1).values.date = "";
  unknownAtCutoff(empty);
  // 有日期且在截至日前：关闭 3 生效 → 已关闭 3、剩余 7 件 / 70.00 为明确值，无未知提醒、统计带完整
  const dated = buildOverview(closeSource(data, "closeQuantity", sourceId, "2026-01-10", "3"), selection());
  assert.equal(metric(dated, "invoice.pendingQuantity", "件").value, "7");
  assert.equal(metric(dated, "invoice.pending", "CNY").value, "70.00");
  assert.deepEqual([11, 12, 13].map((column) => number(pendingRow(dated).cells[column])), ["3", "7", "70.00"]);
  assert.ok(!dated.alerts.some((item) => item.key === "notReady" && item.detail.includes("开票申请 REQ")));
  assert.equal(band(dated, "invoice.pending").completeness, "complete");
  // 晚于截至日：截至日快照不含该事件 → 已关闭 0、剩余 10 件 / 100.00，不标未知
  const late = buildOverview(closeSource(data, "closeQuantity", sourceId, "2026-02-20", "3"), selection());
  assert.equal(metric(late, "invoice.pendingQuantity", "件").value, "10");
  assert.equal(metric(late, "invoice.pending", "CNY").value, "100.00");
  assert.ok(!late.alerts.some((item) => item.key === "notReady" && item.detail.includes("开票申请 REQ")));
  // 提醒文本带可定位的来源与事件（invoice_adjustments 物理行）
  const located = buildOverview(closeSource(data, "closeQuantity", sourceId, null, "3"), selection());
  const locatedEvent = located.alerts.find((item) => item.key === "notReady").source.id;
  assert.match(located.alerts.find((item) => item.key === "notReady").detail, new RegExp("invoice_request_sources/" + sourceId.slice(3) + ".*invoice_adjustments/" + locatedEvent));
});

test("金额型多来源：只有缺日期关闭的来源金额未知（剩余数量保持显式 0），其它来源保留；申请/包件筛选不误伤无关范围；数量型合行：件数只看该来源自己的缺日期处置（pkg2 的 4 件仍可追溯），金额随整行剩余量分摊 → 未知（与 T06 同一识别）", () => {
  const fixture = twoAmountSources();
  const undatedA = closeSource(fixture.data, "closeRemaining", fixture.a, null);
  const byPackage = (overview, code) => requestRows(overview, "REQ").filter((item) => item.cells[2].endsWith("/ " + code));
  // 不筛选：拆成两行 —— pkg1 来源金额未知（null；金额型剩余数量保持显式 0，不是未知），pkg2 来源仍为明确的 30.00；合计含未知 → 币种指标 null
  const all = buildOverview(undatedA, selection());
  assert.equal(metric(all, "invoice.pending", "CNY").value, null);
  assert.equal(byPackage(all, "P").length + byPackage(all, "P2").length, 2);
  assert.deepEqual([12, 13].map((column) => number(byPackage(all, "P")[0].cells[column])), ["0", null]);
  assert.deepEqual([12, 13].map((column) => number(byPackage(all, "P2")[0].cells[column])), ["0", "30.00"]);
  assert.match(byPackage(all, "P")[0].cells[15], /剩余金额未知/);
  assert.ok(all.alerts.some((item) => item.key === "notReady" && item.detail.includes("REQ") && item.detail.includes("缺日期")));
  // 包件筛选只看 pkg2：缺日期事件属于范围外的 pkg1 来源 → 不误伤，30.00 为明确值、无未知提醒
  const pkg2 = buildOverview(undatedA, selection({ packageId: "pkg2" }));
  assert.equal(metric(pkg2, "invoice.pending", "CNY").value, "30.00");
  assert.deepEqual(byPackage(pkg2, "P"), []);
  assert.ok(!pkg2.alerts.some((item) => item.key === "notReady" && item.detail.includes("开票申请 REQ")));
  assert.equal(band(pkg2, "invoice.pending").completeness, "complete");
  // 包件筛选只看 pkg1：该来源未知 → null
  const pkg1 = buildOverview(undatedA, selection({ packageId: "pkg1" }));
  assert.equal(metric(pkg1, "invoice.pending", "CNY").value, null);
  assert.ok(pkg1.alerts.some((item) => item.key === "notReady" && item.detail.includes("开票申请 REQ")));
  // 同一数据内另一申请 REQ-O（数量型 10 件）不受影响：无筛选时只有 REQ 的缺日期提醒；申请筛选只看 REQ-O → 100.00 / 10 件明确、无未知
  const other = withRequest(undatedA, { requestNo: "REQ-O" });
  const mixed = buildOverview(other.data, selection());
  assert.equal(metric(mixed, "invoice.pendingQuantity", "件").value, "10");
  assert.ok(mixed.alerts.some((item) => item.key === "notReady" && item.detail.includes("开票申请 REQ ")));
  assert.ok(!mixed.alerts.some((item) => item.key === "notReady" && item.detail.includes("REQ-O")));
  const onlyOther = buildOverview(other.data, selection({ requestId: other.data.invoice_requests.at(-1).id }));
  assert.equal(metric(onlyOther, "invoice.pending", "CNY").value, "100.00");
  assert.equal(metric(onlyOther, "invoice.pendingQuantity", "件").value, "10");
  assert.ok(!onlyOther.alerts.some((item) => item.key === "notReady" && item.detail.includes("开票申请")));
  assert.equal(band(onlyOther, "invoice.pending").completeness, "complete");
  // 有日期的 pkg1 关闭（截至日前）：两行都是明确值 0.00 / 30.00 → 合计 30.00，无未知
  const datedA = closeSource(fixture.data, "closeRemaining", fixture.a, "2026-01-10");
  assert.equal(metric(buildOverview(datedA, selection()), "invoice.pending", "CNY").value, "30.00");
  // 数量型合行（pkg1 6 件 / pkg2 4 件，金额按剩余量分摊）：pkg1 来源缺日期关闭 1 件
  const quantity = twoQuantitySources();
  const quantityUnknown = closeSource(quantity.data, "closeQuantity", quantity.a, null, "1");
  const quantityOverview = buildOverview(quantityUnknown, selection());
  assert.equal(metric(quantityOverview, "invoice.pendingQuantity", "件").value, null);
  assert.equal(metric(quantityOverview, "invoice.pending", "CNY").value, null);
  const quantityRows = requestRows(quantityOverview, "REQ-Q");
  const quantityByPackage = (code) => quantityRows.filter((item) => item.cells[2].endsWith("/ " + code));
  // 不筛选：按来源拆成两行（与金额型一致）—— pkg1 行件数/金额未知，pkg2 行 4 件明确但金额未知；不冒充 9 件 / 90.00；指标含未知 → null
  assert.equal(quantityRows.length, 2);
  const [q1, q2] = [quantityByPackage("P")[0], quantityByPackage("P2")[0]];
  assert.deepEqual([12, 13].map((column) => number(q1.cells[column])), [null, null]);
  assert.match(q1.cells[15], /剩余数量与剩余金额未知/);
  assert.deepEqual([12, 13].map((column) => number(q2.cells[column])), ["4", null]);
  assert.match(q2.cells[15], /剩余金额未知/);
  assert.deepEqual([10, 11].map((column) => number(q1.cells[column])), ["0", "0"], "缺日期的关闭 1 不计入有日期关闭");
  // 包件筛选只看 pkg2：该来源自己没有缺日期处置 → 剩余 4 件可判定且可追溯到 invoice_request_sources；不把 pkg1 的不确定性扩大到它的件数
  const quantityPkg2 = buildOverview(quantityUnknown, selection({ packageId: "pkg2" }));
  assert.equal(metric(quantityPkg2, "invoice.pendingQuantity", "件").value, "4");
  assert.ok(metric(quantityPkg2, "invoice.pendingQuantity", "件").sources.some((item) => item.entity === "invoice_request_sources" && item.id === quantity.b.slice(3)));
  const pkg2Row = requestRows(quantityPkg2, "REQ-Q")[0];
  assert.deepEqual([12, 13].map((column) => number(pkg2Row.cells[column])), ["4", null], "件数明确、金额未知");
  assert.match(pkg2Row.cells[15], /剩余金额未知/);
  assert.doesNotMatch(pkg2Row.cells[15], /剩余数量/);
  // 金额随整行剩余量权重分摊：pkg1 的缺日期关闭是否已发生会改变分母，且实际开票存在时不再线性 → 真正不可判定 → null，并带指向缺日期事件的提醒
  assert.equal(metric(quantityPkg2, "invoice.pending", "CNY").value, null);
  const cause = quantityPkg2.alerts.find((item) => item.key === "notReady" && item.detail.includes("REQ-Q"));
  assert.match(cause.detail, /剩余金额无法判断.*缺日期/);
  assert.equal(cause.source.entity, "invoice_adjustments");
  assert.equal(band(quantityPkg2, "invoice.pending").completeness, "partial");
  // 包件筛选只看 pkg1：该来源件数与金额都未知
  const quantityPkg1 = buildOverview(quantityUnknown, selection({ packageId: "pkg1" }));
  assert.equal(metric(quantityPkg1, "invoice.pendingQuantity", "件").value, null);
  assert.deepEqual([12, 13].map((column) => number(requestRows(quantityPkg1, "REQ-Q")[0].cells[column])), [null, null]);
  // 对照：pkg1 的关闭有日期 → pkg2 行 4 件 / 40.00 为明确值
  const quantityDated = buildOverview(closeSource(quantity.data, "closeQuantity", quantity.a, "2026-01-10", "1"), selection({ packageId: "pkg2" }));
  assert.equal(metric(quantityDated, "invoice.pendingQuantity", "件").value, "4");
  assert.equal(metric(quantityDated, "invoice.pending", "CNY").value, "40.00");
});

test("列批按自己的最新选用记录计算，仅纳入该方案已确认的定额", () => {
  const data = base();
  batch(data, "cb1", "一批");
  batch(data, "cb2", "二批");
  quota(data, "cb1", ["mat1", "3"]);
  quota(data, "cb2", ["mat1", "8"]);
  data.batch_quota_uses.push(row("latest", { batch: "cb1", quota_scheme: "qs_cb2", seq: 10 }));
  data.quota_items.push(row("pending", { scheme: "qs_cb2", material: "mat2", unit_quantity: "9", confirmed: "0" }));
  data.obligation_exceptions.push(row("override", { column_batch: "cb2", material: "mat1", unit_quantity: "7" }));
  const rows = section(buildOverview(data, selection()), OVERVIEW_COMPLETION_SECTION).rows;
  assert.deepEqual(rows.map(item => [item.cells[3], number(item.cells[6])]).sort(), [["一批", "8"], ["二批", "7"]]);
  for (const item of rows) {
    assert.ok(item.sources.some(source => source.id === "qi_cb2_mat1"));
    assert.ok(!item.sources.some(source => source.id === "pending"));
    assert.equal(item.sources.some(source => source.id === "override"), item.cells[3] === "二批");
  }
});

test("跨月仍按截至日核对真实交付与实票，申请剩余沿用原计算", () => {
  const input = confirmed(base(), "d", "2026-01-10", "3.000", null, null);
  const request = withRequest(input, { projectId: null, line: { quantity: "1", expectedNetAmount: "1000", expectedGrossAmount: "1000" } });
  const { data } = issueBlue(request.data, request, "1.000", "1000");
  const scope = { projectId: "proj1", agreementId: "agr1", packageId: "pkg1" };
  const next = selection({ ...scope, from: "2026-02-01", to: "2026-02-28", asOf: "2026-02-28" });
  const overview = buildOverview(data, next, { materialId: "mat1" });
  assert.equal(metric(overview, "delivery.actual").value, "0");
  assert.equal(metric(overview, "invoice.net", "CNY").value, "0.00");
  assert.equal(metric(overview, "invoice.pendingQuantity").value, "0");
  assert.equal(invoiceEffects(invoiceFactsFromRows(data)).lines[0].attributedQuantityEffect, "1");
  for (const [asOf, expected] of [
    ["2026-01-14", ["3", "0", "3", "交付多"]],
    ["2026-01-15", ["3", "1", "2", "交付多"]],
    [next.asOf, ["3", "1", "2", "交付多"]],
  ]) {
    const rows = buildQuantityComparison(data, { ...next, asOf, materialId: "mat1" });
    assert.equal(rows.length, 1);
    const [result] = rows;
    assert.deepEqual([result.delivery, result.invoice, result.difference, result.direction], expected);
    assert.equal(result.lines.length, expected[1] === "0" ? 1 : 2);
    assert.equal(result.lines[0].original, "3.000");
    if (expected[1] === "1") for (const table of ["invoice_requests", "invoice_request_sources", "invoice_request_lines", "invoice_allocations", "actual_invoices", "actual_invoice_lines"])
      assert.ok(result.lines[1].sources.some(ref => ref.entity === table && ref.id === data[table][0].id), table);
  }
});

test("先票后交，实物退回和红冲各按事实日取负一次，折让不冲数量", () => {
  const request = withRequest(base());
  const issued = issueBlue(request.data, request, "2.003", "2003");
  const data = confirmed(issued.data, "d", "2026-01-16", "2.003", null, null);
  for (const purpose of ["gift", "afterSales", "repairRecycle"])
    confirmed(data, purpose.toLowerCase(), "2026-01-16", "4", null, null, null, { purpose });
  confirmed(data, "returned", "2026-01-17", "0.001", null, null, null, { purpose: "salesReturn", original_line: "l_d_1" });
  const discounted = issueRed(data, issued.blue, invoiceLine({ redKind: "priceDiscount", quantity: "-8", netAmount: "-1", grossAmount: "-1" }),
    { date: "2026-01-18", invoiceNo: "DISC" });
  const credited = issueRed(discounted, issued.blue, invoiceLine({ redKind: "physicalReturn", quantity: "-0.002", netAmount: "-2", grossAmount: "-2" }),
    { date: "2026-01-19", invoiceNo: "CREDIT" });
  const expected = [
    ["0", "2.003", "-2.003", "票量多"], ["2.003", "2.003", "0", "相等"],
    ["2.002", "2.003", "-0.001", "票量多"], ["2.002", "2.003", "-0.001", "票量多"], ["2.002", "2.001", "0.001", "交付多"],
  ];
  for (const [step, amounts] of expected.entries()) {
    const [entry] = buildQuantityComparison(credited, { asOf: "2026-01-" + (step + 15) });
    assert.deepEqual([entry.delivery, entry.invoice, entry.difference, entry.direction], amounts);
  }
  assert.equal(purposeProjection(deliveryFactsFromRows(credited)).normalNetQuantity, "2.002");
  const effects = invoiceEffects(invoiceFactsFromRows(credited)).lines;
  for (const magnitude of [false, true]) {
    if (magnitude) {
      credited.actual_invoices[2].values.sign_convention = "magnitude";
      Object.assign(credited.actual_invoice_lines[2].values, { quantity: "0.002", net_amount: "2", tax_amount: "0", gross_amount: "2" });
    }
    const [entry] = buildQuantityComparison(credited, selection());
    const invoices = entry.lines.filter(part => part.side === "invoice");
    assert.deepEqual(invoices.map(part => part.effect), effects.map(line => line.quantityEffect));
    assert.deepEqual(invoices.map(part => part.quantity), ["2.003", "0", "-0.002"]);
    assert.equal(invoices[1].original, "-8");
    assert.equal(entry.difference, "0.001");
    assert.ok(invoices[2].sources.some(ref => ref.id === credited.invoice_allocations[0].id));
  }
});

test("跨包件合行、列批及重复义务按实际份额拆分，同项目同物料不相抵", () => {
  const initial = mergedDelivery(twoBatches(), "merged", "2026-01-20", "3.1", [
    { obligation: "obl1", quantity: "0.1", columnBatch: "cb1" },
    { obligation: "obl1", quantity: "2", columnBatch: "cb1" },
    { obligation: "obl2", quantity: "1", columnBatch: "cb2" },
  ]);
  initial.packages[1].values.code = initial.packages[0].values.code;
  const raw = apply(initial, saveActualInvoice(initial, invoiceFactsFromRows(initial), actual({ lines: [invoiceLine({ quantity: "3.1", materialId: id.material("mat1") })] }))).data;
  const facts = invoiceFactsFromRows(raw), invoice = facts.invoices[0];
  const assigned = apply(raw, attributeInvoice(raw, facts, { invoiceId: invoice.id, lineId: invoice.lineIds[0], shares: [
    { id: "s1", owner: { kind: "columnBatch", columnBatchId: id.batch("cb1") }, quantity: "1" },
    { id: "s2", owner: { kind: "obligation", obligationId: id.obligation("obl2") }, quantity: "2.1" },
  ] })).data;
  assert.equal(purposeProjection(deliveryFactsFromRows(assigned)).normalNetQuantity, "3.1");
  const scope = { asOf: "2026-02-28", projectId: "proj1", agreementId: "agr1", materialId: "mat1" };
  const result = buildQuantityComparison(assigned, scope);
  assert.deepEqual(result.map(item => [item.packageId, item.delivery, item.invoice, item.difference]),
    [["pkg1", "2.1", "1", "1.1"], ["pkg2", "1", "2.1", "-1.1"]]);
  assert.deepEqual(result[0].lines.map(part => part.quantity), ["0.1", "2", "1"]);
  assert.ok(result[0].lines.every(part => part.sources.some(ref => ref.id === "cb1")));
  assert.deepEqual(buildQuantityComparison(assigned, { ...scope, packageId: "pkg2" }), [result[1]]);
  for (const key of ["projectId", "agreementId", "materialId", "packageId"])
    assert.deepEqual(buildQuantityComparison(assigned, { ...scope, [key]: "absent" }), []);
  assigned.actual_invoice_lines[0].values.quantity = "3.4";
  assigned.delivery_lines.at(-1).values.quantity = "3.2";
  const partial = buildQuantityComparison(assigned, { ...scope, packageId: "pkg1" });
  const known = partial.find(item => item.packageId === "pkg1");
  assert.deepEqual([known.delivery, known.invoice, known.difference], ["2.1", "1", null]);
  assert.match(known.reasons.join(" "), /未分配/);
  const rest = partial.flatMap(item => item.lines).filter(part => !part.shareId);
  assert.deepEqual(rest.map(part => part.quantity), ["0.1", "0.3"]);
  assert.ok(rest.every(part => part.reason && part.sources.length >= 2));
});

test("缺项、无法归属与条件冲突保留独立原行和已知小计，未知不计零", () => {
  const request = withRequest(confirmed(base(), "d", "2026-01-01", "1", null, null));
  const { data } = issueBlue(request.data, request, "1", "1000");
  for (const [table, field, invalid, reason] of [
    ["actual_invoices", "date", null, /日期/], ["delivery_documents", "date", "", /日期/],
    ["actual_invoice_lines", "face_unit", null, /单位/], ["actual_invoice_lines", "face_unit", "箱", /单位/],
    ["actual_invoice_lines", "quantity", "0", /无可核对数量/], ["invoice_request_sources", "project", "proj2", /冲突/],
    ["invoice_request_sources", "request_line", "missing", /关联/], ["actual_invoices", "currency", "USD", /币种/],
    ["invoice_allocations", "package", "pkg2", /冲突/], ["invoice_allocations", "invoice", "missing", /冲突/],
  ]) {
    const mutated = structuredClone(data);
    mutated[table].at(-1).values[field] = invalid;
    const result = buildQuantityComparison(mutated, selection());
    const lines = result.flatMap(item => item.lines);
    const name = table + "." + field;
    assert.match(result.flatMap(item => item.reasons).join(" "), reason, name);
    assert.ok(result.every(item => item.difference === null && item.direction === "待核对"), name);
    assert.ok(lines.some(item => item.reason && item.sources.length), name);
    assert.ok(result.some(item => item[table === "delivery_documents" ? "invoice" : "delivery"] === "1"), name);
  }
  const other = structuredClone(data);
  confirmed(other, "extra", "2026-01-02", "2", "4400", null, null, { unit_price: "22" });
  const prices = buildQuantityComparison(other, selection());
  assert.equal(prices.length, 3);
  assert.ok(prices.every(item => item.direction === "待核对" && item.condition && item.reasons.some(text => text.includes("价格条件"))));
  assert.deepEqual(prices.filter(item => item.delivery).map(item => item.delivery), ["1", "2"]);
});

test("同物料另一包件的无单位、未分配票面不会进入当前包件", () => {
  const data = confirmed(twoBatches(), "d", "2026-01-01", "1", null, null);
  const next = apply(data, saveActualInvoice(data, invoiceFactsFromRows(data), actual({ packageId: id.package("pkg2"),
    agreementId: id.agreement("agr1"), lines: [invoiceLine({ materialId: id.material("mat1"), faceUnit: null })] }))).data;
  const [only] = buildQuantityComparison(next, { ...selection(), packageId: "pkg1" });
  assert.deepEqual([only.delivery, only.invoice, only.difference], ["1", "0", "1"]);
  assert.equal(only.lines.length, 1);
  const [unknown] = buildQuantityComparison(next, { ...selection(), packageId: "pkg2" });
  assert.deepEqual([unknown.delivery, unknown.invoice, unknown.difference], [null, null, null]);
  assert.equal(unknown.lines[0].original, "10");
  assert.match(unknown.lines[0].reason, /票面缺单位.*未分配/);
});

test("同包件缺物料的票面独立待核对，有明确价格条件冲突的原单不直接相抵", () => {
  const scope = { asOf: "2026-01-31", projectId: "proj1", agreementId: "agr1", packageId: "pkg1", materialId: "mat1" };
  const delivery = confirmed(base(), "d", "2026-01-01", "1", "1000", null, null, { unit_price: "10.0000" });
  const raw = apply(delivery, saveActualInvoice(delivery, invoiceFactsFromRows(delivery), actual({
    packageId: id.package("pkg1"), agreementId: id.agreement("agr1"),
    lines: [invoiceLine({ quantity: "1", unitPrice: "11", netAmount: "1100", grossAmount: "1100" })],
  }))).data;
  const unknown = buildQuantityComparison(raw, scope);
  assert.equal(unknown.length, 2);
  assert.deepEqual(unknown.map(item => item.difference), [null, null]);
  assert.equal(unknown.find(item => !item.materialId).lines[0].quantity, "1");
  const facts = invoiceFactsFromRows(raw);
  const assigned = apply(raw, attributeInvoice(raw, facts, {
    invoiceId: facts.invoices[0].id, lineId: facts.invoiceLines[0].id,
    shares: [{ id: "share", owner: { kind: "obligation", obligationId: id.obligation("obl1") }, quantity: "1" }],
  })).data;
  const [conflict] = buildQuantityComparison(assigned, scope);
  assert.deepEqual([conflict.delivery, conflict.invoice, conflict.difference], ["1", "1", null]);
  assert.match(conflict.reasons.join(" "), /价格条件/);
  assigned.actual_invoice_lines[0].values.unit_price = "10";
  assert.equal(buildQuantityComparison(assigned, scope)[0].difference, "0");
  assigned.price_versions.push(row("v1", { version: 1, agreement: "agr1", currency: "CNY" }));
  assigned.obligations[0].values.price_version = "v1";
  const [priced] = buildQuantityComparison(assigned, scope);
  assert.equal(priced.difference, "0");
  assert.ok(priced.lines.every(part => part.sources.some(ref => ref.entity === "price_versions" && ref.id === "v1")));
});

test("首审 F1 原单缺失或阶段未知的交付行保留来源，不把未核实的数量补成零", () => {
  const data = confirmed(base(), "known", "2026-01-01", "3", null, null);
  const req = withRequest(data);
  const { data: actual } = issueBlue(req.data, req, "1", "1000");
  confirmed(actual, "broken", "2026-01-02", "2", null, null);
  actual.delivery_lines.at(-1).values.document = "missing";
  for (const choice of [{}, { projectId: "proj1", agreementId: "agr1", packageId: "pkg1", materialId: "mat1" }]) {
    const items = buildQuantityComparison(actual, selection(choice));
    assert.ok(items.every(item => item.direction === "待核对" && item.difference === null));
    const known = items.find(item => item.invoice === "1");
    assert.equal(known.delivery, "3");
    const parts = items.flatMap(item => item.lines);
    assert.equal(parts.length, 3);
    const broken = parts.find(part => part.lineId === "l_broken_1");
    assert.match(broken.reason, /原单/);
    assert.equal(broken.original, "2");
    assert.ok(broken.sources.some(ref => ref.id === "s_l_broken_1"));
  }
  actual.delivery_lines.at(-1).values.document = "broken";
  actual.delivery_documents.at(-1).values.phase = null;
  const [unknown] = buildQuantityComparison(actual, selection());
  assert.match(unknown.reasons.join(" "), /阶段/);
  assert.equal(unknown.difference, null);
  for (const phase of ["instruction_draft", "instruction_open", "delivery_draft"]) {
    actual.delivery_documents.at(-1).values.phase = phase;
    const [group] = buildQuantityComparison(actual, selection());
    assert.equal(group.difference, "2");
  }
  actual.delivery_documents.at(-1).values.phase = "delivery_confirmed";
  actual.delivery_lines.at(-1).values.purpose = null;
  const [unknownPurpose] = buildQuantityComparison(actual, selection());
  assert.equal(unknownPurpose.difference, null);
  assert.match(unknownPurpose.reasons.join(" "), /用途/);
  actual.delivery_lines.at(-1).values.document = "missing";
  for (const purpose of ["gift", "afterSales", "repairRecycle"]) {
    actual.delivery_lines.at(-1).values.purpose = purpose;
    assert.equal(buildQuantityComparison(actual, selection())[0].difference, "2");
  }
  actual.actual_invoice_lines[0].values.invoice = "missing";
  const missingInvoice = buildQuantityComparison(actual, selection());
  assert.ok(missingInvoice.every(group => group.difference === null));
  assert.match(missingInvoice.flatMap(group => group.reasons).join(" "), /原单/);
});

test("首审 F2 分配及申请来源必须各自具备对应类型的原始关联，其他快照不能替代", () => {
  const req = withRequest(confirmed(base(), "d", "2026-01-01", "3", null, null));
  const { data } = issueBlue(req.data, req, "1", "1000");
  data.invoice_plan_items.push(row("item", { plan_version: "ver", obligation: "obl1" }));
  data.invoice_plan_versions.push(row("ver", {}));
  for (const [table, fields, problem] of [
    ["invoice_request_sources", { obligation: null }, /义务/],
    ["invoice_request_sources", { source_kind: "planItem", plan_item: "item" }, /计划版本/],
    ["invoice_request_sources", { source_kind: "planItem", plan_version: "ver" }, /计划项/],
    ["invoice_request_sources", { source_kind: "columnBatch" }, /列批/],
    ["invoice_request_sources", { source_kind: "delivery" }, /交付行/],
    ["invoice_request_sources", { source_kind: "delivery", delivery_line: "l_ins_1" }, /阶段/],
    ["invoice_request_sources", { source_kind: "instructionLine", delivery_line: "l_d_1" }, /阶段/],
    ["invoice_request_sources", { source_kind: "instructionLine" }, /指令行/],
    ["invoice_request_sources", { source_kind: "application" }, /申请行/],
    ["invoice_request_sources", { source_kind: "invoice" }, /票面行/],
    ["invoice_request_sources", { source_kind: "originalBlue" }, /原蓝/],
    ["invoice_request_sources", { source_kind: null }, /类型/],
    ["invoice_request_sources", { original_blue_allocation: "missing" }, /原蓝/],
    ["invoice_allocations", { owner_kind: "obligation", obligation: null }, /义务/],
    ["invoice_allocations", { owner_kind: "columnBatch" }, /列批/],
    ["invoice_allocations", { owner_kind: "planItem", plan_item: "item" }, /计划版本/],
    ["invoice_allocations", { owner_kind: "planItem", plan_version: "ver" }, /计划项/],
    ["invoice_allocations", { owner_kind: "project", project: null }, /项目/],
    ["invoice_allocations", { owner_kind: "requestSource", application_source: null }, /申请来源/],
    ["invoice_allocations", { owner_kind: "other" }, /类型/],
  ]) {
    const invalid = structuredClone(data);
    invalid.actual_invoice_lines[0].values.material = "mat1";
    if (table === "invoice_allocations") invalid.invoice_allocations[0].values.application_source = null;
    Object.assign(invalid[table][0].values, fields);
    const [entry] = buildQuantityComparison(invalid, selection());
    assert.deepEqual([entry.delivery, entry.invoice, entry.difference], ["3", null, null], JSON.stringify(fields));
    const part = entry.lines.find(item => item.side === "invoice");
    assert.match(part.reason, problem);
    assert.ok(part.sources.some(ref => ref.id === invalid[table][0].id));
  }
  Object.assign(data.invoice_request_sources[0].values, { source_kind: "delivery", delivery_line: "l_d_1" });
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "2");
  Object.assign(data.invoice_allocations[0].values, { owner_kind: "planItem", application_source: null, plan_item: "item", plan_version: "ver" });
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "2");
});

test("首审 缺物料影响与包件选择无关，保留同包件的已知小计，不影响另一包件", () => {
  const initial = confirmed(twoBatches(), "d", "2026-01-12", "3", null, null);
  mergedDelivery(initial, "other", "2026-01-12", "7", [{ obligation: "obl2", quantity: "7", columnBatch: "cb2" }]);
  const raw = apply(initial, saveActualInvoice(initial, invoiceFactsFromRows(initial), actual({
    agreementId: id.agreement("agr1"), packageId: id.package("pkg1"), lines: [invoiceLine({ quantity: "1", materialId: null })],
  }))).data;
  const scope = selection({ projectId: "proj1", materialId: "mat1" });
  const all = buildQuantityComparison(raw, scope);
  const first = all.filter(item => item.packageId === "pkg1");
  assert.deepEqual(first, buildQuantityComparison(raw, { ...scope, packageId: "pkg1" }));
  assert.equal(first.length, 2);
  const item = first.find(item => item.materialId === "mat1");
  assert.deepEqual([item.delivery, item.invoice, item.difference], ["3", null, null]);
  assert.match(item.reasons.join(" "), /未明确物料/);
  assert.equal(first.find(entry => !entry.materialId).lines[0].original, "1");
  const second = buildQuantityComparison(raw, { ...scope, packageId: "pkg2" });
  assert.equal(second.length, 1);
  assert.equal(second[0].difference, "7");
  assert.deepEqual(all.filter(item => item.packageId === "pkg2"), second);
  assert.equal(buildQuantityComparison(raw, { ...scope, asOf: "2026-01-14" }).find(entry => entry.packageId === "pkg1").difference, "3");
  assert.deepEqual(buildQuantityComparison(raw, { ...scope, materialId: "absent" }), []);

  // 反向核对：同包件已知实票 1 件，另有缺物料且无来源的交付原行。
  const req = withRequest(confirmed(base(), "d", "2026-01-01", "3", null, null));
  const reverse = issueBlue(req.data, req, "1", "1000").data;
  reverse.delivery_lines.at(-1).values.material = null;
  reverse.delivery_sources.pop();
  const byProject = buildQuantityComparison(reverse, scope);
  assert.deepEqual(byProject, buildQuantityComparison(reverse, { ...scope, packageId: "pkg1" }));
  const invoice = byProject.find(entry => entry.materialId === "mat1");
  assert.deepEqual([invoice.delivery, invoice.invoice, invoice.difference], [null, "1", null]);
  assert.equal(byProject.find(entry => !entry.materialId).lines[0].original, "3");
});

test("F4 申请方向、数量口径及分配冲突只影响所引用的份额，保留同组小计", () => {
  const initial = confirmed(twoBatches(), "d", "2026-01-01", "3", null, null);
  mergedDelivery(initial, "other", "2026-01-02", "7", [{ obligation: "obl2", quantity: "7", columnBatch: "cb2" }]);
  const req = withRequest(initial);
  const first = issueBlue(req.data, req, "1", "1000");
  const second = withRequest(first.data, { requestNo: "REQ-2" });
  const { data } = issueBlue(second.data, second, "0.25", "250", { invoiceNo: "B2" });
  const scope = selection({ projectId: "proj1", materialId: "mat1" });
  for (const [head, line, source, reason] of [
    [{ direction: "red" }, {}, {}, /申请方向/],
    [{ direction: null }, {}, {}, /申请方向/],
    [{}, { basis: "amount", quantity: "0" }, { quantity: "0.000" }, /金额型申请/],
    [{}, { basis: null }, {}, /申请.*口径/],
    [{}, { quantity: "0" }, {}, /申请行/],
    [{}, {}, { quantity: "0" }, /申请来源/],
    [{}, { quantity: "0.5" }, { quantity: "0.5" }, /超过申请来源/],
    [{}, {}, { quantity: "9" }, /申请行/],
  ]) {
    const invalid = structuredClone(data);
    Object.assign(invalid.invoice_requests[0].values, head);
    Object.assign(invalid.invoice_request_lines[0].values, line);
    Object.assign(invalid.invoice_request_sources[0].values, source);
    assert.throws(() => invoiceFactsFromRows(invalid));
    const rows = buildQuantityComparison(invalid, scope);
    const item = rows.find(entry => entry.packageId === "pkg1");
    assert.deepEqual([item.delivery, item.invoice, item.difference, item.direction], ["3", "0.25", null, "待核对"]);
    const broken = item.lines.find(part => part.shareId === data.invoice_allocations[0].id);
    assert.deepEqual([broken.original, broken.quantity], ["1", "1"]);
    assert.match(broken.reason, reason);
    const other = rows.find(entry => entry.packageId === "pkg2");
    assert.equal(other.difference, "7");
    assert.deepEqual(buildQuantityComparison(invalid, { ...scope, packageId: "pkg2" }), [other]);
  }
});

test("F4 合法金额型零分配与折让不造数量，原蓝与红票分别按各自申请核对", () => {
  const req = withRequest(confirmed(base(), "d", "2026-01-01", "3", null, null));
  const issued = issueBlue(req.data, req, "10", "10000");
  const amount = structuredClone(issued.data);
  Object.assign(amount.invoice_request_lines[0].values, { basis: "amount", quantity: "0" });
  amount.invoice_request_sources[0].values.quantity = "0.000";
  amount.actual_invoice_lines[0].values.quantity = "0";
  amount.invoice_allocations[0].values.quantity = "0.000";
  assert.doesNotThrow(() => invoiceFactsFromRows(amount));
  const [zero] = buildQuantityComparison(amount, selection());
  // 金额型申请可以合法分配零数量。票面仍无实物量可比，不能据此宣称已开零件。
  assert.deepEqual([zero.delivery, zero.invoice, zero.difference, zero.lines.at(-1).original, zero.lines.at(-1).effect], ["3", null, null, "0", "0"]);
  assert.deepEqual(zero.reasons, ["票面无可核对数量"]);
  const missing = structuredClone(amount);
  Object.assign(missing.actual_invoice_lines[0].values, { quantity: null, face_unit: null });
  const unknown = buildQuantityComparison(missing, selection()).find(entry => entry.lines.some(part => part.side === "invoice"));
  assert.deepEqual([unknown.invoice, unknown.difference, unknown.lines.at(-1).original, unknown.lines.at(-1).effect], [null, null, null, null]);
  assert.match(unknown.reasons.join(" "), /票面缺单位.*无可核对数量/);

  const blueAllocationId = invoiceFactsFromRows(issued.data).allocations[0].id;
  const red = withRequest(issued.data, { direction: "red", requestNo: "R-REQ", blueAllocationId,
    line: { quantity: "2", expectedNetAmount: "2000", expectedGrossAmount: "2000" } });
  const credited = issueRed(red.data, issued.blue, invoiceLine({ redKind: "physicalReturn", quantity: "-1", netAmount: "-1000", grossAmount: "-1000" }));
  Object.assign(credited.invoice_allocations[1].values, { owner_kind: "requestSource", application_source: credited.invoice_request_sources[1].id });
  assert.doesNotThrow(() => invoiceFactsFromRows(credited));
  const [returned] = buildQuantityComparison(credited, selection());
  assert.deepEqual([returned.invoice, returned.difference], ["9", "-6"]);
  const discount = structuredClone(credited);
  Object.assign(discount.invoice_request_lines[1].values, { basis: "amount", quantity: "0" });
  discount.invoice_request_sources[1].values.quantity = "0";
  discount.invoice_allocations[1].values.quantity = "0";
  Object.assign(discount.actual_invoice_lines[1].values, { red_kind: "priceDiscount", quantity: "-8", face_unit: null });
  assert.doesNotThrow(() => invoiceFactsFromRows(discount));
  const [valid] = buildQuantityComparison(discount, selection());
  assert.deepEqual([valid.invoice, valid.difference, valid.lines.at(-1).effect, valid.reasons], ["10", "-7", "0", []]);
  const invalidAmount = structuredClone(credited);
  Object.assign(invalidAmount.invoice_request_lines[1].values, { basis: "amount", quantity: "0" });
  invalidAmount.invoice_request_sources[1].values.quantity = "0";
  assert.throws(() => invoiceFactsFromRows(invalidAmount), { code: "share_quantity_zero_required" });
  const [conflict] = buildQuantityComparison(invalidAmount, selection());
  assert.deepEqual([conflict.invoice, conflict.difference], ["10", null]);
  assert.match(conflict.lines.at(-1).reason, /金额型申请/);
  for (const [table, fields, reason] of [
    ["invoice_requests", { direction: "blue" }, /申请方向/],
    ["invoice_request_sources", { original_blue_allocation: null }, /原蓝/],
    ["invoice_request_sources", { original_blue_allocation: "wrong" }, /原蓝/],
    ["invoice_allocations", { obligation: "obl2" }, /义务/],
  ]) {
    const invalid = structuredClone(credited);
    Object.assign(invalid[table][1].values, fields);
    assert.throws(() => invoiceFactsFromRows(invalid));
    const [item] = buildQuantityComparison(invalid, selection());
    assert.deepEqual([item.invoice, item.difference], ["10", null]);
    assert.match(item.lines.at(-1).reason, reason);
  }
  Object.assign(discount.invoice_request_lines[0].values, { basis: "amount", quantity: "0" });
  discount.invoice_request_sources[0].values.quantity = "0";
  const [invalidBlue] = buildQuantityComparison(discount, selection());
  assert.equal(invalidBlue.difference, null);
  assert.ok(invalidBlue.lines.filter(line => line.side === "invoice").every(line => /金额型申请/.test(line.reason)));
});

test("F5 同一来源跨票与关闭按截至日累计，允许分次，超出后不任取某张实票", () => {
  const req = withRequest(confirmed(base(), "d", "2026-01-01", "3", null, null), { line: {
    quantity: "1", expectedNetAmount: "1000", expectedGrossAmount: "1000",
  } });
  const first = issueBlue(req.data, req, "0.4", "400");
  const { data } = issueBlue(first.data, req, "0.600", "600", { invoiceNo: "B2", date: "2026-01-17" });
  const before = selection({ asOf: "2026-01-16" });
  assert.equal(buildQuantityComparison(data, before)[0].difference, "2.6");
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "2");
  const over = structuredClone(data);
  for (const table of ["actual_invoice_lines", "invoice_allocations"]) over[table][1].values.quantity = "0.601";
  assert.throws(() => invoiceFactsFromRows(over), { code: "allocation_exceeds_source" });
  over.invoice_requests.push(row("unrelated", { direction: null }));
  assert.equal(buildQuantityComparison(over, before)[0].difference, "2.6");
  const [conflict] = buildQuantityComparison(over, selection());
  assert.deepEqual([conflict.delivery, conflict.invoice, conflict.difference], ["3", null, null]);
  assert.deepEqual(conflict.lines.slice(1).map(part => part.quantity), ["0.4", "0.601"]);
  for (const part of conflict.lines.slice(1)) assert.match(part.reason, /累计.*超过/);
  const closed = closeSource(first.data, "closeQuantity", req.sourceId, "2026-01-17", "0.6");
  assert.equal(buildQuantityComparison(closed, selection())[0].difference, "2.6");
  closed.invoice_adjustments[0].values.quantity = "0.601";
  assert.throws(() => invoiceFactsFromRows(closed), { code: "allocation_exceeds_source" });
  assert.equal(buildQuantityComparison(closed, before)[0].difference, "2.6");
  const [after] = buildQuantityComparison(closed, selection());
  assert.equal(after.difference, null);
  assert.ok(after.lines.at(-1).sources.some(ref => ref.id === closed.invoice_adjustments[0].id));
  closed.invoice_adjustments[0].values.date = null;
  const unknown = buildQuantityComparison(closed, before)[0];
  assert.match(unknown.reasons.join(" "), /日期/);
  assert.doesNotMatch(unknown.reasons.join(" "), /累计执行与关闭超过/);
  closed.invoice_adjustments[0].values.date = "2026-01-17";
  closed.invoice_adjustments[0].values.evidence = null;
  assert.equal(buildQuantityComparison(closed, selection())[0].difference, null);
});

test("F5 同票拆份、跨包件合行和金额分差不混算；冲突按来源隔离", () => {
  const req = twoQuantitySources();
  const data = apply(req.data, saveActualInvoice(req.data, invoiceFactsFromRows(req.data), actual({
    lines: [invoiceLine({ quantity: "10", netAmount: "9999", grossAmount: "9999" })],
  }))).data;
  const facts = invoiceFactsFromRows(data);
  const share = (id, requestSourceId, quantity) => ({ id, quantity, owner: { kind: "requestSource", requestId: facts.requests[0].id, requestSourceId } });
  const add = (current, shares) => apply(current, attributeInvoice(current, invoiceFactsFromRows(current), {
    invoiceId: facts.invoices[0].id, lineId: facts.invoiceLines[0].id, shares,
  })).data;
  const saved = add(add(data, [share("first", req.a, "2")]), [share("second", req.a, "4"), share("third", req.b, "4")]);
  const scope = selection({ materialId: "mat1" });
  assert.doesNotThrow(() => invoiceFactsFromRows(saved));
  assert.deepEqual(buildQuantityComparison(saved, scope).map(item => item.invoice), ["6", "4"]);
  const wrongAmount = structuredClone(saved);
  Object.assign(wrongAmount.invoice_request_sources[0].values, { net_amount: "5999", gross_amount: "5999" });
  assert.throws(() => invoiceFactsFromRows(wrongAmount), { code: "request_source_conservation" });
  assert.ok(buildQuantityComparison(wrongAmount, scope).every(item => item.difference === null));
  const conflict = structuredClone(saved);
  conflict.invoice_allocations[0].values.quantity = "2.001";
  conflict.actual_invoice_lines[0].values.quantity = "10.001";
  assert.throws(() => invoiceFactsFromRows(conflict), { code: "allocation_exceeds_source" });
  assert.deepEqual(buildQuantityComparison(conflict, scope).map(item => item.difference), [null, "-4"]);
  assert.equal(buildQuantityComparison(conflict, { ...scope, packageId: "pkg2" })[0].difference, "-4");
  const face = structuredClone(saved);
  face.actual_invoice_lines[0].values.net_amount = face.actual_invoice_lines[0].values.gross_amount = "9998";
  assert.throws(() => invoiceFactsFromRows(face), { code: "allocation_conservation" });
  assert.ok(buildQuantityComparison(face, scope).every(item => item.difference === null));
});

test("F5 申请确认以真实事件为准，后续整单关闭或取消不抹去实票", () => {
  const req = withRequest(base());
  const { data } = issueBlue(req.data, req, "1", "1000");
  data.invoice_adjustments.push(row("confirm", { request: data.invoice_requests[0].id, type: "confirmRequest", date: "2026-01-18", evidence: "合成确认" }));
  const prior = buildQuantityComparison(data, selection({ asOf: "2026-01-17" }))[0];
  assert.equal(prior.difference, null);
  assert.match(prior.reasons.join(" "), /未确认|草稿/);
  assert.equal(buildQuantityComparison(data, selection({ asOf: "2026-01-18" }))[0].difference, "-1");
  for (const type of ["closeRequest", "cancelRequest"]) {
    const done = apply(data, requestAction(data, invoiceFactsFromRows(data), type, req.requestId, "合成终止", "2026-01-22")).data;
    assert.equal(buildQuantityComparison(done, selection())[0].difference, "-1");
  }
  data.invoice_adjustments[0].values.date = null;
  assert.equal(buildQuantityComparison(data, selection())[0].difference, null);
  data.invoice_adjustments.length = 0;
  data.invoice_requests[0].values.date = "2026-02-17";
  assert.equal(buildQuantityComparison(data, selection())[0].difference, null);
});

test("F5 原蓝归属的累计数量与金额实冲各受额度限制，保留原蓝小计和历史差数", () => {
  const req = withRequest(base());
  const issued = issueBlue(req.data, req, "2", "2000");
  const first = issueRed(issued.data, issued.blue, invoiceLine({ redKind: "physicalReturn", quantity: "-1", netAmount: "-1000", grossAmount: "-1000" }),
    { invoiceNo: "R1", date: "2026-01-16" });
  const next = issueRed(first, issued.blue, invoiceLine({ redKind: "physicalReturn", quantity: "-1", netAmount: "-1000", grossAmount: "-1000" }),
    { invoiceNo: "R2", date: "2026-01-18" });
  assert.doesNotThrow(() => invoiceFactsFromRows(next));
  assert.equal(buildQuantityComparison(next, selection())[0].difference, "0");
  for (const extra of [{ quantity: "-1.001" }, { net_amount: "-1001", gross_amount: "-1001" }]) {
    const over = structuredClone(next);
    for (const table of ["actual_invoice_lines", "invoice_allocations"]) Object.assign(over[table][2].values, extra);
    assert.throws(() => invoiceFactsFromRows(over), { code: "red_budget_exceeded" });
    assert.equal(buildQuantityComparison(over, selection({ asOf: "2026-01-17" }))[0].difference, "-1");
    const [blocked] = buildQuantityComparison(over, selection());
    assert.deepEqual([blocked.invoice, blocked.difference], ["2", null]);
    assert.ok(blocked.lines.slice(1).every(part => /原蓝/.test(part.reason)));
  }
  const reserved = withRequest(first, { direction: "red", requestNo: "R-REQ", blueAllocationId: invoiceFactsFromRows(first).allocations[0].id,
    line: { quantity: "1", expectedNetAmount: "1000", expectedGrossAmount: "1000" } }).data;
  assert.equal(buildQuantityComparison(reserved, selection())[0].difference, "-1");
  for (const table of ["actual_invoice_lines", "invoice_allocations"]) reserved[table][1].values.quantity = "-1.001";
  assert.throws(() => invoiceFactsFromRows(reserved), { code: "red_budget_exceeded" });
  assert.equal(buildQuantityComparison(reserved, selection())[0].difference, null);
});

test("F5 同票不同原蓝归属各自核实红冲额度，另一包件和已知小计不受影响", () => {
  const initial = twoBatches();
  const raw = apply(initial, saveActualInvoice(initial, invoiceFactsFromRows(initial), actual({
    lines: [invoiceLine({ quantity: "2", materialId: id.material("mat1"), netAmount: "2000", grossAmount: "2000" })],
  }))).data;
  const facts = invoiceFactsFromRows(raw), blue = facts.invoices[0];
  const owner = key => ({ kind: "obligation", obligationId: id.obligation(key) });
  const assigned = apply(raw, attributeInvoice(raw, facts, { invoiceId: blue.id, lineId: blue.lineIds[0], shares: [
    { id: "a", owner: owner("obl1"), quantity: "1" }, { id: "b", owner: owner("obl2"), quantity: "1" },
  ] })).data;
  const registered = apply(assigned, saveActualInvoice(assigned, invoiceFactsFromRows(assigned), actual({
    invoiceNo: "R", direction: "red", originalInvoiceId: blue.id,
    lines: [invoiceLine({ redKind: "physicalReturn", quantity: "-1.5", materialId: id.material("mat1"), netAmount: "-1500", grossAmount: "-1500" })],
  }))).data;
  const stored = invoiceFactsFromRows(registered), red = stored.invoices.at(-1);
  const credited = apply(registered, attributeInvoice(registered, stored, {
    invoiceId: red.id, lineId: red.lineIds[0], shares: [
      { id: "ra", owner: owner("obl1"), originalBlueAllocationId: stored.allocations[0].id, quantity: "-1" },
      { id: "rb", owner: owner("obl2"), originalBlueAllocationId: stored.allocations[1].id, quantity: "-0.5" },
    ],
  })).data;
  assert.doesNotThrow(() => invoiceFactsFromRows(credited));
  const valid = buildQuantityComparison(credited, selection());
  assert.deepEqual(valid.map(group => group.invoice), ["0", "0.5"]);
  credited.actual_invoice_lines[1].values.quantity = "-1.501";
  credited.invoice_allocations[2].values.quantity = "-1.001";
  assert.throws(() => invoiceFactsFromRows(credited), { code: "red_budget_exceeded" });
  const [first, second] = buildQuantityComparison(credited, selection());
  assert.deepEqual([first.invoice, first.difference], ["1", null]);
  assert.match(first.lines.at(-1).reason, /原蓝/);
  // 两包件看到同一张红票更新后的原始总量，第二份的数量、依据、已知净额和差数都不变。
  assert.deepEqual(second, { ...valid[1], lines: [
    valid[1].lines[0], { ...valid[1].lines[1], original: "-1.501", effect: "-1.501" },
  ] });
  assert.deepEqual(buildQuantityComparison(credited, selection({ packageId: "pkg2" })), [second]);
});

test("F6 同号异代码可分列计量，重复身份按截至日隔离，保留其他票据小计", () => {
  const req = withRequest(confirmed(base(), "d", "2026-01-02", "3", null, null));
  const first = issueBlue(req.data, req, "1", "1000", { invoiceCode: "A" });
  const second = issueBlue(first.data, req, "1", "1000", { invoiceCode: "B", date: "2026-01-18" });
  assert.equal(buildQuantityComparison(second.data, selection())[0].difference, "1");
  const { data } = issueBlue(second.data, req, "0.5", "500", { invoiceNo: "GOOD" });
  for (const code of ["A", null]) {
    data.actual_invoices[0].values.invoice_code = data.actual_invoices[1].values.invoice_code = code;
    assert.throws(() => invoiceFactsFromRows(data), { code: "invoice_duplicate_identity" });
    const [before] = buildQuantityComparison(data, selection({ asOf: "2026-01-17" }));
    assert.equal(before.difference, "1.5");
    const [after] = buildQuantityComparison(data, selection({ asOf: "2026-01-18" }));
    assert.deepEqual([after.delivery, after.invoice, after.difference], ["3", "0.5", null]);
    assert.deepEqual(after.lines.filter(item => /票据身份重复/.test(item.reason)).map(item => item.documentId),
      data.actual_invoices.slice(0, 2).map(item => item.id));
  }
});

test("F7 单笔及分次退回按原行累计，不按来源份数重计，不跨原行借量", () => {
  const data = confirmed(base(), "original", "2026-01-01", "3", null, null);
  confirmed(data, "other", "2026-01-02", "5", null, null);
  const original = { purpose: "salesReturn", original_line: "l_original_1" };
  confirmed(data, "r1", "2026-01-03", "2", null, null, null, original);
  confirmed(data, "r2", "2026-01-04", "1", null, null, null, original);
  confirmed(data, "r3", "2026-01-04", "4", null, null, null, { ...original, original_line: "l_other_1" });
  assert.doesNotThrow(() => deliveryFactsFromRows(data));
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "1");
  data.delivery_lines[4].values.quantity = data.delivery_sources[4].values.quantity = "1.001";
  assert.throws(() => deliveryFactsFromRows(data), { code: "delivery_return_excess" });
  assert.equal(buildQuantityComparison(data, selection({ asOf: "2026-01-03" }))[0].difference, "6");
  const [item] = buildQuantityComparison(data, selection());
  assert.deepEqual([item.delivery, item.invoice, item.difference], ["4", null, null]);
  assert.deepEqual(item.lines.filter(part => /退回.*超过/.test(part.reason)).map(part => part.lineId), ["l_r1_1", "l_r2_1"]);
  data.delivery_documents[4].values.phase = "delivery_draft";
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "2");
  data.delivery_lines[3].values.quantity = data.delivery_sources[3].values.quantity = "3.001";
  assert.throws(() => deliveryFactsFromRows(data), { code: "delivery_return_excess" });
  assert.equal(buildQuantityComparison(data, selection())[0].difference, null);
  data.delivery_sources[3].values.quantity = "1";
  data.delivery_sources.push(row("split", { ...data.delivery_sources[3].values, order: 2, quantity: "2" }));
  data.delivery_lines[3].values.quantity = "3";
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "1");
});

test("F7 销售退回不能以截至日后或缺日期的原交付冲减，保留退回来源", () => {
  const data = confirmed(base(), "original", "2026-02-01", "3", null, null);
  data.obligations[0].values.confirmed = "1";
  confirmed(data, "r", "2026-01-17", "1", null, null, null, { purpose: "salesReturn", original_line: "l_original_1" });
  assert.equal(buildQuantityComparison(data, selection({ asOf: "2026-02-01" }))[0].difference, "2");
  assert.equal(buildQuantityComparison(data, selection({ asOf: "2026-01-16" }))[0].difference, "0");
  for (const date of ["2026-02-01", null, "invalid"]) {
    data.delivery_documents[1].values.date = date;
    const result = buildQuantityComparison(data, selection());
    assert.ok(result.every(item => item.difference === null));
    const part = result.flatMap(item => item.lines).find(item => item.lineId === "l_r_1");
    assert.match(part.reason, /原交付.*日期|原交付.*截至日/);
    assert.equal(part.original, "1");
    assert.ok(part.sources.some(ref => ref.id === "s_l_r_1"));
  }
});

test("F6 缺票面行的分配按来源独立保留，不伪造原量，不影响另一包件", () => {
  const input = confirmed(twoBatches(), "d", "2026-01-01", "3", null, null);
  mergedDelivery(input, "other", "2026-01-01", "5", [{ obligation: "obl2", quantity: "5", columnBatch: "cb2" }]);
  const req = withRequest(input), { data } = issueBlue(req.data, req, "1", "1000");
  data.actual_invoice_lines = [];
  const selected = selection({ projectId: "proj1", materialId: "mat1", agreementId: "agr1" });
  assert.equal(buildQuantityComparison(data, { ...selected, asOf: "2026-01-14" })[0].difference, "3");
  for (const id of ["gone", null]) {
    data.invoice_allocations[0].values.actual_line = id;
    const all = buildQuantityComparison(data, selected);
    const affected = all.filter(item => item.packageId === "pkg1");
    assert.deepEqual(affected, buildQuantityComparison(data, { ...selected, packageId: "pkg1" }));
    assert.ok(affected.length && affected.every(item => item.difference === null && item.invoice === null));
    const parts = affected.flatMap(item => item.lines).filter(part => part.side === "invoice");
    assert.equal(parts.length, 1);
    const [orphan] = parts;
    assert.deepEqual([orphan.original, orphan.effect, orphan.quantity, orphan.unit], [null, null, "1", null]);
    assert.match(orphan.reason, /票面行缺失/);
    for (const entity of ["invoice_allocations", "actual_invoices", "invoice_request_sources", "obligations"])
      assert.ok(orphan.sources.some(ref => ref.entity === entity));
    assert.equal(all.find(item => item.packageId === "pkg2").difference, "5");
  }
});

test("F6 整张票的合同约束覆盖不同分配行，筛选单合同不隐藏冲突", () => {
  const req = withRequest(confirmed(base(), "d", "2026-01-01", "3", null, null));
  const { data } = issueBlue(req.data, req, "1", "1000");
  data.agreements.push(row("agr2", { code: "C2", currency: "CNY" }));
  data.actual_invoices[0].values.agreement = null;
  data.actual_invoice_lines.push(row("face2", { ...data.actual_invoice_lines[0].values, order: 2 }));
  data.invoice_allocations[0].values.agreement = null;
  data.invoice_allocations.push(row("share2", { ...data.invoice_allocations[0].values, actual_line: "face2",
    owner_kind: "obligation", application_source: null, agreement: "agr2" }));
  assert.throws(() => invoiceFactsFromRows(data), { code: "allocation_contract_mismatch" });
  const all = buildQuantityComparison(data, selection());
  assert.equal(all.length, 2);
  for (const item of all) {
    assert.equal(item.difference, null);
    assert.match(item.reasons.join(" "), /合同.*冲突/);
    assert.deepEqual(buildQuantityComparison(data, selection({ agreementId: item.agreementId })), [item]);
  }
  data.invoice_allocations[1].values.agreement = "agr1";
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "1");
});

test("F7 退回缺少原行一侧的项目、包件或合同快照，不能用另一侧补齐后冲减", () => {
  const data = confirmed(base(), "original", "2026-01-01", "3", null, null);
  confirmed(data, "r", "2026-01-02", "1", null, null, null, { purpose: "salesReturn", original_line: "l_original_1" });
  for (const key of ["package", "project", "agreement"]) {
    const invalid = structuredClone(data);
    invalid[key === "agreement" ? "delivery_documents" : "delivery_lines"].at(-1).values[key] = null;
    assert.throws(() => deliveryFactsFromRows(invalid));
    const [item] = buildQuantityComparison(invalid, selection());
    assert.deepEqual([item.delivery, item.difference], ["3", null], key);
    assert.match(item.lines.find(part => part.kind === "销售退回").reason, /原交付/);
  }
});

test("F6 缺所属行的交付来源只保留依据，不确定实际阶段，不污染其他包件", () => {
  const input = confirmed(twoBatches(), "d", "2026-01-01", "3", null, null);
  mergedDelivery(input, "other", "2026-01-01", "5", [{ obligation: "obl2", quantity: "5", columnBatch: "cb2" }]);
  input.delivery_lines = input.delivery_lines.filter(line => line.id !== "l_d_1");
  const req = withRequest(input), { data } = issueBlue(req.data, req, "1", "1000");
  const scope = selection({ projectId: "proj1", materialId: "mat1", agreementId: "agr1" });
  const result = buildQuantityComparison(data, scope);
  const affected = result.filter(group => group.packageId === "pkg1");
  assert.ok(affected.every(item => item.delivery === null && item.difference === null));
  assert.ok(affected.some(item => item.invoice === "1"));
  const orphan = affected.flatMap(item => item.lines).find(part => part.shareId === "s_l_d_1");
  assert.deepEqual([orphan.original, orphan.quantity, orphan.effect], [null, "3", null]);
  assert.match(orphan.reason, /所属行.*阶段/);
  assert.ok(orphan.sources.some(ref => ref.id === "obl1"));
  assert.equal(result.find(group => group.packageId === "pkg2").difference, "5");
});

test("F8 已知包件内缺合同的未分配票面不消失，仍按项目、物料和业务日隔离", () => {
  const initial = confirmed(twoBatches(), "d", "2026-01-12", "3", null, null);
  mergedDelivery(initial, "other", "2026-01-12", "7", [{ obligation: "obl2", quantity: "7" }]);
  const data = apply(initial, saveActualInvoice(initial, invoiceFactsFromRows(initial), actual({
    packageId: id.package("pkg1"), lines: [invoiceLine({ quantity: "1", materialId: id.material("mat1") })],
  }))).data;
  data.actual_invoices[0].values.agreement = null;
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  const scope = selection({ projectId: "proj1", materialId: "mat1" });
  for (const agreementId of [undefined, "agr1"]) {
    const rows = buildQuantityComparison(data, { ...scope, agreementId });
    const first = rows.filter(item => item.packageId === "pkg1");
    assert.deepEqual(first, buildQuantityComparison(data, { ...scope, agreementId, packageId: "pkg1" }));
    assert.equal(first.length, 2);
    const known = first.find(item => item.agreementId === "agr1");
    assert.deepEqual([known.delivery, known.invoice, known.difference], ["3", null, null]);
    assert.match(known.reasons.join(" "), /合同/);
    const unknown = first.find(item => !item.agreementId);
    assert.equal(unknown.lines[0].original, "1");
    assert.match(unknown.lines[0].reason, /未分配/);
    assert.equal(rows.find(item => item.packageId === "pkg2").difference, "7");
  }
  for (const key of ["agreementId", "projectId", "materialId", "packageId"])
    assert.deepEqual(buildQuantityComparison(data, { ...scope, [key]: "absent" }), []);
  assert.equal(buildQuantityComparison(data, { ...scope, asOf: "2026-01-14" })[0].difference, "3");
  data.agreements.push(row("agr2", { code: "C2", currency: "CNY" }));
  data.actual_invoices[0].values.agreement = "agr2";
  const separate = buildQuantityComparison(data, { ...scope, agreementId: "agr1", packageId: "pkg1" });
  assert.deepEqual(separate.map(item => item.difference), ["3"]);
});

test("F9 指令来源按真实角色与行快照核验，断链只影响相关份额", () => {
  const data = confirmed(base(), "d", "2026-01-10", "3", null, "s_l_ins_1");
  confirmed(data, "ok", "2026-01-10", "2", null, null);
  assert.doesNotThrow(() => deliveryFactsFromRows(data));
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "5");
  for (const [table, index, patch, code] of [
    ["delivery_sources", 1, { instruction_source: "s_l_d_1" }, "delivery_source_role"],
    ["delivery_sources", 1, { instruction_source: "s_l_ok_1" }, "delivery_source_role"],
    ["delivery_sources", 1, { transferred_from: "s_l_ins_1" }, "delivery_source_role"],
    ["delivery_documents", 0, { phase: "instruction_draft" }, "delivery_source_role"],
    ["delivery_documents", 0, { agreement: null }, "delivery_source_identity"],
    ["delivery_documents", 0, { date: null }, "date_format"],
    ["delivery_lines", 0, { unit: "箱" }, "delivery_source_identity"],
    ["delivery_sources", 0, { owner_line: "missing" }, "delivery_reference_broken"],
    ["delivery_sources", 0, { obligation: "missing" }, "delivery_reference_broken"],
  ]) {
    const copy = structuredClone(data);
    Object.assign(copy[table][index].values, patch);
    assert.throws(() => deliveryFactsFromRows(copy), { code });
    const [group] = buildQuantityComparison(copy, selection({ agreementId: "agr1", packageId: "pkg1" }));
    assert.deepEqual([group.delivery, group.difference], ["2", null], JSON.stringify(patch));
    const part = group.lines.find(item => item.shareId === "s_l_d_1");
    assert.match(part.reason, /指令|来源|承接/);
    assert.equal(part.original, "3");
    assert.ok(part.sources.some(ref => ref.id === copy.delivery_sources[1].values.instruction_source));
  }
  data.delivery_documents[0].values.date = "2026-02-01";
  const [before] = buildQuantityComparison(data, selection());
  assert.deepEqual([before.delivery, before.difference], ["2", null]);
  assert.match(before.reasons.join(" "), /日期|截至日|截止日/);
  const [after] = buildQuantityComparison(data, selection({ asOf: "2026-02-01" }));
  assert.equal(after.difference, "5");
  for (const id of ["ins", "l_ins_1", "s_l_ins_1"]) assert.ok(after.lines[0].sources.some(ref => ref.id === id));
});

test("F9 同一指令分次执行仅累计截至日已确认量，关闭不抹去历史，上限不能跨源借用", () => {
  const data = confirmed(twoBatches(), "d", "2026-01-10", "3.001", null, "s_l_ins_1");
  confirmed(data, "second", "2026-01-11", "6.999", null, "s_l_ins_1");
  confirmed(data, "extra", "2026-01-12", "0.001", null, "s_l_ins_1");
  mergedDelivery(data, "other", "2026-01-10", "7", [{ obligation: "obl2", quantity: "7" }]);
  const scope = selection({ packageId: "pkg1" });
  for (const phase of ["instruction_open", "instruction_closed"]) {
    if (phase === "instruction_closed")
      Object.assign(data.delivery_documents[0].values, { phase, closed_date: "2026-01-13", closed_reason: "完成" });
    assert.equal(buildQuantityComparison(data, { ...scope, asOf: "2026-01-11" })[0].difference, "10");
    const [over] = buildQuantityComparison(data, scope);
    assert.deepEqual([over.delivery, over.difference], [null, null]);
    assert.equal(over.lines.length, 3);
    assert.ok(over.lines.every(line => /指令.*超过/.test(line.reason)));
    assert.equal(buildQuantityComparison(data, selection({ packageId: "pkg2" }))[0].difference, "7");
    data.delivery_documents[3].values.phase = "delivery_draft";
    assert.equal(buildQuantityComparison(data, scope)[0].difference, "10");
    data.delivery_documents[3].values.phase = "delivery_confirmed";
  }
});

test("F9 合法转移沿用原指令的分次执行余量，转移来源断链不能作为实际依据", () => {
  const data = confirmed(base(), "d", "2026-01-10", "3", null, "s_l_ins_1");
  Object.assign(data.delivery_documents[0].values, { phase: "instruction_transferred", transferred_to: "new" });
  data.delivery_documents.push(document("new", "instruction_open", "INS-2", "2026-01-11"));
  data.delivery_lines.push(line("new", 1, "7", null));
  data.delivery_sources.push(source("l_new_1", 1, "7", null, { transferred_from: "s_l_ins_1" }));
  confirmed(data, "next", "2026-01-12", "2", null, "s_l_new_1");
  assert.doesNotThrow(() => deliveryFactsFromRows(data));
  assert.equal(buildQuantityComparison(data, selection())[0].difference, "5");
  assert.equal(buildQuantityComparison(data, selection({ asOf: "2026-01-10" }))[0].difference, "3");
  data.delivery_sources[2].values.quantity = "6";
  assert.throws(() => deliveryFactsFromRows(data), { code: "delivery_transfer_source" });
  const [group] = buildQuantityComparison(data, selection());
  assert.deepEqual([group.delivery, group.difference], ["3", null]);
  assert.match(group.lines[1].reason, /转移/);
  assert.ok(group.lines[1].sources.some(ref => ref.id === "s_l_ins_1"));
});

test("F9 同行多份只排除承接错误的来源，另一个包件和不承接的份额仍保留", () => {
  const data = mergedDelivery(twoBatches(), "merged", "2026-01-12", "6", [
    { obligation: "obl1", quantity: "2" }, { obligation: "obl1", quantity: "1" }, { obligation: "obl2", quantity: "3" },
  ]);
  data.delivery_sources[1].values.instruction_source = "s_l_ins_1";
  data.delivery_sources[2].values.instruction_source = "s_l_ins_1";
  assert.doesNotThrow(() => deliveryFactsFromRows(data));
  const first = selection({ packageId: "pkg1" }), second = selection({ packageId: "pkg2" });
  assert.equal(buildQuantityComparison(data, first)[0].difference, "3");
  data.delivery_sources[2].values.instruction_source = "s_merged_3";
  assert.throws(() => deliveryFactsFromRows(data), { code: "delivery_source_role" });
  const [group] = buildQuantityComparison(data, first);
  assert.deepEqual([group.delivery, group.invoice, group.difference], ["2", null, null]);
  assert.equal(group.lines[0].reason, "");
  assert.match(group.lines[1].reason, /指令/);
  assert.equal(buildQuantityComparison(data, second)[0].difference, "3");

  data.delivery_sources[2].values.instruction_source = null;
  data.delivery_lines[0] = line("ins", 1, "9", null);
  data.delivery_sources[0] = source("l_ins_1", 1, "10", null);
  assert.throws(() => deliveryFactsFromRows(data), { code: "delivery_line_over_allocated" });
  const [over] = buildQuantityComparison(data, first);
  assert.deepEqual([over.delivery, over.difference], ["1", null]);
  assert.match(over.lines[0].reason, /来源数量.*超过/);
  assert.equal(buildQuantityComparison(data, second)[0].difference, "3");
});

test("F8 已有实票小计遇另一张未分配缺合同票面时保留，两边均不计入待核对份额", () => {
  const request = withRequest(confirmed(base(), "d", "2026-01-10", "3", null, null));
  const data = issueBlue(request.data, request, "1", "1000").data;
  const pending = apply(data, saveActualInvoice(data, invoiceFactsFromRows(data), actual({
    invoiceNo: "B-OTHER", packageId: id.package("pkg1"),
    lines: [invoiceLine({ quantity: "2", materialId: id.material("mat1") })],
  }))).data;
  pending.actual_invoices.at(-1).values.agreement = null;
  assert.doesNotThrow(() => invoiceFactsFromRows(pending));
  const scope = selection({ projectId: "proj1", packageId: "pkg1", materialId: "mat1" });
  const groups = buildQuantityComparison(pending, scope);
  assert.deepEqual(buildQuantityComparison(pending, { ...scope, agreementId: "agr1" }), groups);
  assert.deepEqual(groups.map(group => [group.delivery, group.invoice, group.difference]), [["3", "1", null], [null, null, null]]);
  assert.equal(groups[1].lines[0].quantity, "2");
});

function deliveryIdentityFixture() {
  const initial = confirmed(twoBatches(), "d", "2026-01-10", "3", null, null);
  mergedDelivery(initial, "other", "2026-01-10", "7", [{ obligation: "obl2", quantity: "7" }]);
  const request = withRequest(initial, { projectId: null });
  const data = issueBlue(request.data, request, "1", "1000").data;
  data.projects.push(row("proj2", { code: "B" }), row("proj3", { code: "C" }));
  data.obligations[0].values.confirmed = "1";
  return data;
}

for (const [field, code, reason] of [
  ["project", "delivery_project_snapshot", /项目快照/],
  ["material", "id_format", /物料/],
]) {
  test("F10 交付原行缺 " + field + " 时包件与来源义务不能代填，仍可核对票量及追溯原行", () => {
    const data = deliveryIdentityFixture();
    data.delivery_lines[1].values[field] = null;
    assert.throws(() => deliveryFactsFromRows(data), { code });
    const scope = selection({ projectId: "proj1", agreementId: "agr1", materialId: "mat1" });
    const all = buildQuantityComparison(data, scope);
    const affected = all.filter(group => group.packageId === "pkg1");
    assert.deepEqual(buildQuantityComparison(data, { ...scope, packageId: "pkg1" }), affected);
    assert.equal(all.find(group => group.packageId === "pkg2").difference, "7");
    assert.ok(affected.some(group => group.invoice === "1"));
    assert.ok(affected.every(group => group.delivery === null && group.difference === null && group.direction === "待核对"));
    const parts = affected.flatMap(group => group.lines).filter(part => part.side === "delivery");
    assert.equal(parts.length, 1);
    assert.deepEqual([parts[0].original, parts[0].quantity, parts[0].shareId], ["3", "3", "s_l_d_1"]);
    assert.match(parts[0].reason, reason);
    for (const id of ["d", "l_d_1", "s_l_d_1", "obl1"]) assert.ok(parts[0].sources.some(ref => ref.id === id));
    const prior = buildQuantityComparison(data, { ...scope, packageId: "pkg1", asOf: "2026-01-09" });
    assert.deepEqual(prior.map(group => group.difference), ["0"]);
  });
}

test("F10 包件改属不改历史交付，缺项目的原行只提示相交范围，不归入现项目", () => {
  const data = deliveryIdentityFixture();
  data.packages[0].values.project = "proj2";
  const scope = selection({ packageId: "pkg1", agreementId: "agr1", materialId: "mat1" });
  const historical = buildQuantityComparison(data, scope);
  assert.deepEqual(historical.map(group => [group.projectId, group.delivery, group.invoice, group.difference]), [["proj1", "3", "1", "2"]]);
  data.delivery_lines[1].values.project = null;
  for (const projectId of [undefined, "proj1", "proj2"]) {
    const groups = buildQuantityComparison(data, { ...scope, projectId });
    assert.ok(groups.every(group => group.delivery === null && group.difference === null && group.direction === "待核对"));
    const pending = groups.find(group => group.lines.some(part => part.lineId === "l_d_1"));
    assert.equal(pending.projectId, null);
    assert.match(pending.reasons.join(" "), /项目快照/);
    if (projectId !== "proj2") {
      const known = groups.find(group => group.projectId === "proj1");
      assert.equal(known.invoice, "1");
      assert.match(known.reasons.join(" "), /项目/);
    } else assert.ok(groups.every(group => group.invoice === null));
  }
  for (const invalid of [{ projectId: "proj3" }, { agreementId: "absent" }, { materialId: "absent" }])
    assert.deepEqual(buildQuantityComparison(data, { ...scope, ...invalid }), []);
  confirmed(data, "good", "2026-01-11", "2", null, null);
  const known = buildQuantityComparison(data, scope).find(group => group.projectId === "proj1");
  assert.deepEqual([known.delivery, known.invoice, known.difference], ["2", "1", null]);
});

test("F10 合行可不指定唯一包件，各份额仍共用原行的必填项目和物料", () => {
  const data = mergedDelivery(twoBatches(), "merged", "2026-01-10", "4", [
    { obligation: "obl1", quantity: "1" }, { obligation: "obl2", quantity: "3" },
  ]);
  assert.doesNotThrow(() => deliveryFactsFromRows(data));
  for (const [packageId, quantity] of [["pkg1", "1"], ["pkg2", "3"]]) {
    const scope = selection({ packageId, projectId: "proj1", materialId: "mat1" });
    assert.equal(buildQuantityComparison(data, scope)[0].difference, quantity);
    for (const patch of [{ project: null }, { material: null }, { project: null, material: null }]) {
      const broken = structuredClone(data);
      Object.assign(broken.delivery_lines[1].values, patch);
      const groups = buildQuantityComparison(broken, scope);
      assert.deepEqual(groups.flatMap(group => group.lines.map(part => part.quantity)), [quantity]);
      assert.ok(groups.every(group => group.delivery === null && group.difference === null));
    }
  }
});

test("缺包件的项目实票在筛选前后独立保留，其他身份、单位、币种及日期不串入", () => {
  const data = deliveryIdentityFixture();
  Object.assign(data.actual_invoices[0].values, { package: null, agreement: "agr1" });
  data.actual_invoice_lines[0].values.material = "mat1";
  Object.assign(data.invoice_allocations[0].values, {
    owner_kind: "project", project: "proj1", agreement: "agr1", application_source: null, obligation: null, package: null,
  });
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  const all = buildQuantityComparison(data, selection());
  assert.equal(all.length, 3);
  const raw = all.find(group => !group.packageId);
  assert.match(raw.reasons.join(" "), /未归属包件/);
  assert.deepEqual(raw.lines.map(part => [part.quantity, part.shareId]), [["1", data.invoice_allocations[0].id]]);
  for (const [packageId, quantity] of [["pkg1", "3"], ["pkg2", "7"]]) {
    const known = all.find(group => group.packageId === packageId);
    assert.deepEqual([known.delivery, known.invoice, known.difference], [quantity, null, null]);
    assert.match(known.reasons.join(" "), /包件/);
    const scope = selection({ projectId: "proj1", agreementId: "agr1", materialId: "mat1", packageId });
    assert.deepEqual(buildQuantityComparison(data, scope), [known, raw]);
    assert.equal(buildQuantityComparison(data, { ...scope, asOf: "2026-01-14" })[0].difference, quantity);
    for (const [table, key, value] of [
      ["actual_invoice_lines", "material", "mat2"], ["invoice_allocations", "project", "proj2"],
      ["actual_invoice_lines", "face_unit", "箱"], ["actual_invoices", "currency", "USD"],
      ["actual_invoices", "agreement", "agr2"],
    ]) {
      const copy = structuredClone(data);
      copy.materials.push(row("mat2", { unit: "件" }));
      copy.agreements.push(row("agr2", { currency: "CNY" }));
      copy[table][0].values[key] = value;
      if (key === "agreement") copy.invoice_allocations[0].values.agreement = value;
      const result = buildQuantityComparison(copy, scope);
      assert.deepEqual(result.map(group => group.difference), [quantity], key);
    }
  }
});

function contractOnlyInvoice() {
  const data = deliveryIdentityFixture();
  data.packages[1].values.project = data.delivery_lines[2].values.project = "proj2";
  data.invoice_allocations = [];
  Object.assign(data.actual_invoices[0].values, { agreement: "agr1", package: null });
  data.actual_invoice_lines[0].values.material = "mat1";
  assert.doesNotThrow(() => deliveryFactsFromRows(data));
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  return data;
}

test("F11 合同跨项目时未分配票面独立保留一次，不能填成各包件的实票零或分摊数量", () => {
  const data = contractOnlyInvoice();
  const all = buildQuantityComparison(data, selection({ agreementId: "agr1" }));
  assert.equal(all.length, 3);
  const pending = all.find(item => !item.packageId);
  assert.deepEqual([pending.projectId, pending.agreementId, pending.invoice, pending.difference], [null, "agr1", null, null]);
  assert.deepEqual(all.flatMap(item => item.lines.filter(part => part.side === "invoice").map(part => part.original)), ["1"]);
  for (const [projectId, packageId, quantity] of [["proj1", "pkg1", "3"], ["proj2", "pkg2", "7"]]) {
    const item = all.find(group => group.packageId === packageId);
    assert.deepEqual([item.delivery, item.invoice, item.difference, item.direction], [quantity, null, null, "待核对"]);
    assert.match(item.reasons.join(" "), /同合同/);
    for (const filters of [{ projectId }, { packageId }, { projectId, agreementId: "agr1", packageId, materialId: "mat1" }])
      assert.deepEqual(buildQuantityComparison(data, selection(filters)), [item, pending]);
    const prior = buildQuantityComparison(data, selection({ packageId, asOf: "2026-01-14" }));
    assert.deepEqual(prior.map(group => group.difference), [quantity]);
    assert.deepEqual(buildQuantityComparison(data, selection({ packageId, asOf: "2026-01-15" })), [item, pending]);
  }
  assert.deepEqual(buildQuantityComparison(data, selection({ projectId: "proj3" })), []);
});

test("F11 合同相交按业务快照和原始单位币种判断，缺项有依据才影响相关包件", () => {
  const data = contractOnlyInvoice();
  data.agreements.push(row("agr2", { ...data.agreements[0].values }));
  data.materials.push(row("mat2", { ...data.materials[0].values }));
  // 包件现绑定仍是 agr1。原交付属于同名的另一份合同，不能仅凭现绑定得到相交结论。
  data.delivery_documents[2].values.agreement = "agr2";
  const mixed = buildQuantityComparison(data, selection());
  assert.equal(mixed.find(group => group.packageId === "pkg1").difference, null);
  assert.equal(mixed.find(group => group.packageId === "pkg2").difference, "7");
  assert.deepEqual(buildQuantityComparison(data, selection({ packageId: "pkg2" })).map(group => group.difference), ["7"]);
  for (const [table, field, value, affected] of [
    ["actual_invoices", "agreement", null, false], ["actual_invoices", "agreement", "agr2", false],
    ["actual_invoice_lines", "material", "mat2", false], ["actual_invoice_lines", "material", null, true],
    ["actual_invoice_lines", "face_unit", "箱", false], ["actual_invoice_lines", "face_unit", null, true],
    ["actual_invoices", "currency", "USD", false], ["actual_invoices", "date", null, true],
  ]) {
    const copy = structuredClone(data);
    copy[table][0].values[field] = value;
    const result = buildQuantityComparison(copy, selection({ packageId: "pkg1", materialId: "mat1" }));
    assert.deepEqual(result.map(group => group.difference), affected ? [null, null] : ["3"], field + "=" + value);
    assert.equal(result[0].delivery, "3");
  }
});

test("F11 同合同另有未分配票面时保留已知实票小计和两张票的原始行", () => {
  const data = deliveryIdentityFixture();
  const next = apply(data, saveActualInvoice(data, invoiceFactsFromRows(data), actual({
    agreementId: id.agreement("agr1"), invoiceNo: "B-OTHER", lines: [invoiceLine({ materialId: id.material("mat1"), quantity: "2" })],
  }))).data;
  const groups = buildQuantityComparison(next, selection({ projectId: "proj1", packageId: "pkg1" }));
  assert.deepEqual(groups.map(group => [group.delivery, group.invoice, group.difference]), [["3", "1", null], [null, null, null]]);
  const invoices = groups.flatMap(group => group.lines.filter(line => line.side === "invoice"));
  assert.deepEqual(invoices.map(line => line.lineId), next.actual_invoice_lines.map(line => line.id));
  assert.match(invoices[1].reason, /未分配/);
});

test("F12 仅有蓝票票头时保留原单，按截至日阻止误报完整零，不伪造票面或分配", () => {
  const data = contractOnlyInvoice(), header = data.actual_invoices[0];
  data.actual_invoice_lines = [];
  header.values.package = "pkg1";
  assert.throws(() => invoiceFactsFromRows(data), { code: "invoice_lines_empty" });
  const scope = selection({ projectId: "proj1", agreementId: "agr1", packageId: "pkg1", materialId: "mat1" });
  const before = buildQuantityComparison(data, { ...scope, asOf: "2026-01-14" });
  assert.deepEqual(before.map(item => item.difference), ["3"]);
  const all = buildQuantityComparison(data, selection());
  assert.equal(all.find(item => item.packageId === "pkg2").difference, "7");
  const affected = all.filter(item => item.packageId === "pkg1");
  assert.deepEqual(buildQuantityComparison(data, { ...scope, asOf: "2026-01-15" }), affected);
  assert.deepEqual(affected.map(item => [item.delivery, item.invoice, item.difference]), [["3", null, null], [null, null, null]]);
  assert.match(affected[0].reasons.join(" "), /票面行缺失/);
  const [part] = affected[1].lines;
  assert.equal(affected[1].materialId, null);
  assert.equal(affected[1].unit, null);
  assert.match(part.kind, /蓝票.*票头/);
  assert.match(part.reason, /票面行缺失/);
  assert.deepEqual([part.documentId, part.number, part.date], [header.id, header.values.invoice_no, header.values.date]);
  assert.deepEqual([part.lineId, part.shareId, part.original, part.effect, part.quantity, part.unit], ["", null, null, null, null, null]);
  assert.ok(part.sources.some(ref => ref.entity === "actual_invoices" && ref.id === header.id && ref.digest === header.digest));
  assert.ok(!part.sources.some(ref => ["actual_invoice_lines", "invoice_allocations", "materials"].includes(ref.entity)));
  header.values.date = null;
  assert.match(buildQuantityComparison(data, scope)[1].lines[0].reason, /日期/);
  header.values.date = "2026-01-15";
  data.packages[0].values.project = "proj2";
  assert.deepEqual(buildQuantityComparison(data, scope).map(item => item.difference), [null, null]);
});

test("F12 无票面时仅按原始合同或包件和币种提示交集，不按同号猜关联", () => {
  const data = contractOnlyInvoice();
  data.actual_invoice_lines = [];
  const header = data.actual_invoices[0];
  data.agreements.push(row("agr2", { ...data.agreements[0].values }));
  for (const [patch, pendingPackages] of [
    [{}, ["pkg1", "pkg2"]], [{ package: "pkg2" }, ["pkg2"]], [{ agreement: null, package: "pkg1" }, ["pkg1"]],
    [{ agreement: "agr2" }, []], [{ agreement: null }, []], [{ currency: "USD" }, []],
  ]) {
    const copy = structuredClone(data);
    Object.assign(copy.actual_invoices[0].values, patch);
    for (const [packageId, quantity] of [["pkg1", "3"], ["pkg2", "7"]]) {
      const groups = buildQuantityComparison(copy, selection({ packageId, materialId: "mat1" }));
      assert.deepEqual(groups.map(item => item.difference), pendingPackages.includes(packageId) ? [null, null] : [quantity], JSON.stringify(patch));
    }
  }
  assert.deepEqual(buildQuantityComparison(data, selection({ materialId: "other" })), []);
  const unfiltered = buildQuantityComparison(data, selection());
  assert.equal(unfiltered.flatMap(item => item.lines).filter(part => part.documentId === header.id).length, 1);
});

test("F12 仅有红票票头不假定红冲或折让，保留已确认蓝票和交付小计", () => {
  const data = deliveryIdentityFixture(), blue = data.actual_invoices[0];
  data.actual_invoices.push(row("red_only", { ...blue.values, invoice_no: "R-1", date: "2026-01-20",
    direction: "red", agreement: "agr1", package: "pkg1", original_invoice: blue.id }));
  assert.throws(() => invoiceFactsFromRows(data), { code: "invoice_lines_empty" });
  const scope = selection({ packageId: "pkg1", materialId: "mat1" });
  assert.equal(buildQuantityComparison(data, { ...scope, asOf: "2026-01-19" })[0].difference, "2");
  const groups = buildQuantityComparison(data, scope);
  assert.deepEqual(groups.map(item => [item.delivery, item.invoice, item.difference]), [["3", "1", null], [null, null, null]]);
  const [part] = groups[1].lines;
  assert.match(part.kind, /红票.*票头/);
  assert.deepEqual([part.documentId, part.effect, part.quantity, part.shareId], ["red_only", null, null, null]);
  assert.deepEqual(part.sources.filter(ref => ref.entity === "actual_invoices").map(ref => ref.id).sort(), [blue.id, "red_only"].sort());
  assert.ok(!part.sources.some(ref => ref.entity === "actual_invoice_lines" || ref.entity === "invoice_allocations"));
});

test("F12 同号异代码实票按各自原单追溯，已有孤立分配时不另造票头明细", () => {
  const data = deliveryIdentityFixture(), [first] = data.actual_invoices;
  data.actual_invoice_lines = [];
  data.actual_invoices.push(row("another", { ...first.values, agreement: "agr1", package: "pkg1", invoice_code: "B-2" }));
  const groups = buildQuantityComparison(data, selection({ packageId: "pkg1", materialId: "mat1" }));
  const parts = groups.flatMap(group => group.lines).filter(part => part.side === "invoice");
  assert.equal(parts.length, 2);
  const [orphan, header] = [first.id, "another"].map(id => parts.find(part => part.documentId === id));
  assert.equal(orphan.shareId, data.invoice_allocations[0].id);
  assert.equal(header.shareId, null);
  assert.equal(header.number, orphan.number);
  assert.match(header.kind, /票头.*B-2/);
  assert.ok(parts.every(item => !item.reason.includes("票据身份重复")));
});

function addBareRed(data, blue, key = "bare_red", extra = {}) {
  data.actual_invoices.push(row(key, { ...blue.values, invoice_no: "R-" + key, date: "2026-01-20",
    direction: "red", agreement: null, package: null, original_invoice: blue.id, ...extra }));
}

test("F13 仅存红票头按原蓝 ID 影响实际归属，跨日、筛选仍保留两侧已知小计", () => {
  const data = deliveryIdentityFixture(), [blue] = data.actual_invoices;
  // 原蓝头没有合同或包件，实际分配和申请来源给出了原蓝所属范围。
  assert.equal(blue.values.package, null);
  assert.equal(blue.values.agreement, null);
  addBareRed(data, blue);
  assert.throws(() => invoiceFactsFromRows(data), { code: "invoice_lines_empty" });
  const scope = selection({ projectId: "proj1", agreementId: "agr1", packageId: "pkg1", materialId: "mat1" });
  assert.equal(buildQuantityComparison(data, { ...scope, asOf: "2026-01-19" })[0].difference, "2");
  const all = buildQuantityComparison(data, selection());
  const known = all.find(item => item.packageId === "pkg1"), pending = all.find(item => !item.packageId);
  assert.deepEqual([known.delivery, known.invoice, known.difference], ["3", "1", null]);
  assert.match(known.reasons.join(" "), /红票.*票面行缺失/);
  assert.equal(all.find(item => item.packageId === "pkg2").difference, "7");
  assert.deepEqual(buildQuantityComparison(data, { ...scope, asOf: "2026-01-20" }), [known, pending]);
  assert.deepEqual([pending.projectId, pending.packageId, pending.agreementId, pending.materialId, pending.unit], [null, null, null, null, null]);
  const [part] = pending.lines;
  assert.deepEqual([part.documentId, part.lineId, part.shareId, part.quantity, part.effect], ["bare_red", "", null, null, null]);
  assert.deepEqual(part.sources.map(ref => ref.id).sort(), ["bare_red", blue.id].sort());
  assert.deepEqual(buildQuantityComparison(data, { ...scope, packageId: "pkg2" }).map(item => item.difference), ["7"]);
  data.actual_invoices[1].values.date = null;
  const undated = buildQuantityComparison(data, scope);
  assert.equal(undated[0].difference, null);
  assert.match(undated[1].lines[0].reason, /日期/);
});

test("F13 无分配或原蓝也仅有票头时仍可查红票，不得跟随单据顺序或连环引用猜测", () => {
  const data = contractOnlyInvoice(), [blue] = data.actual_invoices;
  blue.values.package = "pkg1";
  addBareRed(data, blue);
  data.actual_invoices.reverse();
  addBareRed(data, data.actual_invoices[0], "indirect");
  const scope = selection({ projectId: "proj1", agreementId: "agr1", packageId: "pkg1", materialId: "mat1" });
  for (const lines of [data.actual_invoice_lines, []]) {
    const groups = buildQuantityComparison({ ...data, actual_invoice_lines: lines }, scope);
    const parts = groups.flatMap(item => item.lines.filter(part => part.side === "invoice"));
    assert.deepEqual(parts.map(part => part.documentId).sort(), [blue.id, "bare_red"].sort());
    assert.ok(groups.every(item => item.difference === null));
    assert.deepEqual(buildQuantityComparison({ ...data, actual_invoice_lines: lines }, { ...scope, packageId: "pkg2", projectId: "proj2" })
      .map(item => item.difference), ["7"]);
  }
});

test("F13 同号异码不同原蓝分别核实，多张缺项红票不能随其他原蓝进入所选范围", () => {
  const data = deliveryIdentityFixture(), [first] = data.actual_invoices;
  const second = row("second_blue", { ...first.values, invoice_code: "other", package: "pkg2", agreement: "agr1" });
  data.actual_invoices.push(second);
  addSecondPackageFace(data, second, 1);
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  addBareRed(data, second, "second_red");
  const scope = selection({ projectId: "proj1", agreementId: "agr1", materialId: "mat1" });
  assert.deepEqual(buildQuantityComparison(data, { ...scope, packageId: "pkg1" }).map(item => item.difference), ["2"]);
  addBareRed(data, first, "first_red");
  addBareRed(data, first, "broken", { original_invoice: "missing" });
  for (const [packageId, expected] of [["pkg1", "first_red"], ["pkg2", "second_red"]]) {
    const groups = buildQuantityComparison(data, { ...scope, packageId });
    assert.deepEqual(groups.map(item => item.difference), [null, null]);
    const pending = groups.flatMap(group => group.lines.filter(part => part.kind.includes("红票")));
    assert.deepEqual(pending.map(part => part.documentId), [expected]);
  }
});

test("F13 仅原蓝为依据时按截至日核实来源，不跨币种或无关包件", () => {
  const data = deliveryIdentityFixture(), [blue] = data.actual_invoices;
  const scope = selection({ packageId: "pkg1", materialId: "mat1" });
  addBareRed(data, blue, "red", { date: "2026-01-14" });
  assert.deepEqual(buildQuantityComparison(data, { ...scope, asOf: "2026-01-14" }).map(item => item.difference), ["3"]);
  assert.deepEqual(buildQuantityComparison(data, { ...scope, asOf: "2026-01-15" }).map(item => item.difference), [null, null]);
  for (const patch of [{ currency: "USD" }, { original_invoice: null }, { package: "pkg2" }, { agreement: "other" }]) {
    const copy = structuredClone(data);
    Object.assign(copy.actual_invoices[1].values, patch);
    assert.deepEqual(buildQuantityComparison(copy, scope).map(item => item.difference), ["2"], JSON.stringify(patch));
  }
});

function addSecondPackageFace(data, blue, order) {
  data.actual_invoice_lines.push(row("face2", { ...data.actual_invoice_lines[0].values, invoice: blue.id, order, material: "mat1" }));
  data.invoice_allocations.push(row("share2", { ...data.invoice_allocations[0].values, invoice: blue.id, actual_line: "face2",
    owner_kind: "obligation", obligation: "obl2", package: "pkg2", application_source: null }));
}

test("F13 原蓝分两包件时分别保留实票小计，缺行红票只单列一次", () => {
  const data = deliveryIdentityFixture(), [blue] = data.actual_invoices;
  addSecondPackageFace(data, blue, 2);
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  addBareRed(data, blue);
  const groups = buildQuantityComparison(data, selection());
  assert.deepEqual(groups.map(group => [group.delivery, group.invoice, group.difference]), [["3", "1", null], ["7", "1", null], [null, null, null]]);
  assert.equal(groups.flatMap(group => group.lines).filter(part => part.documentId === "bare_red").length, 1);
  for (const entry of groups.slice(0, 2))
    assert.deepEqual(buildQuantityComparison(data, selection({ packageId: entry.packageId })), [entry, groups[2]]);
});

function addUnassignedReturn(data, blue, extra = {}) {
  addBareRed(data, blue, "return");
  data.actual_invoice_lines.push(row("return_face", { ...data.actual_invoice_lines[0].values, invoice: "return",
    red_kind: "physicalReturn", material: "mat1", quantity: "-0.5", net_amount: "-500", gross_amount: "-500", ...extra }));
}

test("F14 未分配数量红冲只追溯直接原蓝，保留原行与已知小计，按日期、单位和范围隔离", () => {
  const data = deliveryIdentityFixture(), [blue] = data.actual_invoices;
  addUnassignedReturn(data, blue);
  const scope = selection({ projectId: "proj1", agreementId: "agr1", packageId: "pkg1", materialId: "mat1" });
  for (const fields of [{}, { agreement: "agr1", package: "pkg1" }]) {
    Object.assign(blue.values, fields);
    assert.doesNotThrow(() => invoiceFactsFromRows(data));
    assert.deepEqual(buildQuantityComparison(data, { ...scope, asOf: "2026-01-19" }).map(item => item.difference), ["2"]);
    const groups = buildQuantityComparison(data, selection());
    const known = groups.find(item => item.packageId === "pkg1"), pending = groups.find(item => !item.packageId);
    assert.deepEqual([known.delivery, known.invoice, known.difference], ["3", "1", null]);
    assert.match(known.reasons.join(" "), /红票.*未分配/);
    assert.doesNotMatch(known.reasons.join(" "), /票面行缺失/);
    assert.deepEqual(buildQuantityComparison(data, { ...scope, asOf: "2026-01-20" }), [known, pending]);
    assert.deepEqual([pending.projectId, pending.agreementId, pending.materialId, pending.unit, pending.invoice], [null, null, "mat1", "件", null]);
    const [part] = pending.lines;
    assert.deepEqual([part.lineId, part.shareId, part.original, part.effect, part.quantity], ["return_face", null, "-0.5", "-0.5", "-0.5"]);
    assert.deepEqual(part.sources.map(ref => ref.id).sort(), [blue.id, "return", "return_face", "mat1"].sort());
    assert.deepEqual(buildQuantityComparison(data, { ...scope, packageId: "pkg2" }).map(item => item.difference), ["7"]);
  }
  const unknownUnit = structuredClone(data);
  unknownUnit.actual_invoice_lines.at(-1).values.face_unit = null;
  assert.doesNotThrow(() => invoiceFactsFromRows(unknownUnit));
  const [blocked, pending] = buildQuantityComparison(unknownUnit, scope);
  assert.equal(blocked.difference, null);
  assert.match(pending.lines[0].reason, /票面缺单位/);
  for (const [table, patch] of [["actual_invoice_lines", { face_unit: "箱" }], ["actual_invoices", { currency: "USD" }],
    ["actual_invoices", { original_invoice: "absent" }], ["actual_invoice_lines", { red_kind: "priceDiscount" }]]) {
    const copy = structuredClone(data);
    Object.assign(copy[table].at(-1).values, patch);
    if (patch.red_kind) assert.doesNotThrow(() => invoiceFactsFromRows(copy));
    assert.deepEqual(buildQuantityComparison(copy, scope).map(item => item.difference), ["2"], JSON.stringify(patch));
  }
});

test("F14 原蓝跨包件时只单列红票余量一次，已分配数量仍计入，全部分配后恢复相减", () => {
  const data = deliveryIdentityFixture(), [blue] = data.actual_invoices;
  addSecondPackageFace(data, blue, 2);
  addUnassignedReturn(data, blue);
  data.invoice_allocations.push(row("partial", { ...data.invoice_allocations[0].values, invoice: "return", actual_line: "return_face",
    original_blue_allocation: data.invoice_allocations[0].id, owner_kind: "obligation", obligation: "obl1", application_source: null,
    quantity: "-0.2", net_amount: "-200", gross_amount: "-200" }));
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  const all = buildQuantityComparison(data, selection());
  assert.deepEqual(all.map(group => [group.delivery, group.invoice, group.difference]), [["3", "0.8", null], ["7", "1", null], [null, null, null]]);
  const [remaining] = all[2].lines;
  assert.deepEqual([remaining.shareId, remaining.effect, remaining.quantity], [null, "-0.5", "-0.3"]);
  for (const entry of all.slice(0, 2)) {
    const scoped = buildQuantityComparison(data, selection({ packageId: entry.packageId }));
    assert.deepEqual(scoped.map(group => group.invoice), [entry.invoice, null]);
    assert.equal(scoped[1].lines[0].quantity, "-0.3");
  }
  Object.assign(data.invoice_allocations.at(-1).values, { quantity: "-0.5", net_amount: "-500", gross_amount: "-500" });
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  assert.deepEqual(buildQuantityComparison(data, selection()).map(group => group.difference), ["2.5", "6"]);
});

test("F14 同一原蓝多物料和缺行红票并存时逐组说明原因，不串入无关票面", () => {
  const data = deliveryIdentityFixture(), [blue] = data.actual_invoices;
  addSecondPackageFace(data, blue, 2);
  data.materials.push(row("mat2", { code: "A", name: "配件", unit: "件" }));
  for (const table of ["obligations", "delivery_lines", "actual_invoice_lines"]) data[table].at(-1).values.material = "mat2";
  addUnassignedReturn(data, blue);
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  const scope = selection({ packageId: "pkg2" });
  assert.deepEqual(buildQuantityComparison(data, scope).map(group => group.difference), ["6"]);
  addBareRed(data, blue);
  const [first, second] = buildQuantityComparison(data, selection());
  assert.match(first.reasons.join(" "), /红票.*未分配/);
  assert.match(first.reasons.join(" "), /红票.*票面行缺失/);
  assert.match(second.reasons.join(" "), /红票.*票面行缺失/);
  assert.doesNotMatch(second.reasons.join(" "), /未分配/);
  assert.deepEqual(buildQuantityComparison(data, scope).flatMap(group => group.lines)
    .filter(part => part.side === "invoice").map(part => part.documentId), [blue.id, "bare_red"]);
});

test("F14 同号异码原蓝按 ID 隔离，折让无数量影响，缺单位物料的红冲与仅票头分列", () => {
  const data = deliveryIdentityFixture(), [first] = data.actual_invoices;
  const second = row("second", { ...first.values, invoice_code: "other" });
  data.actual_invoices.push(second);
  addSecondPackageFace(data, second, 1);
  addUnassignedReturn(data, first, { red_kind: "priceDiscount" });
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  const one = selection({ packageId: "pkg1", materialId: "mat1" });
  const two = selection({ packageId: "pkg2", materialId: "mat1" });
  assert.deepEqual(buildQuantityComparison(data, one).map(item => item.difference), ["2"]);
  Object.assign(data.actual_invoice_lines.at(-1).values, { red_kind: "physicalReturn", material: null, face_unit: null });
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  addBareRed(data, first);
  assert.deepEqual(buildQuantityComparison(data, two).map(item => item.difference), ["6"]);
  const [known, face, header] = buildQuantityComparison(data, one);
  assert.deepEqual([known.delivery, known.invoice, known.difference], ["3", "1", null]);
  assert.match(known.reasons.join(" "), /红票.*未分配/);
  assert.match(known.reasons.join(" "), /红票.*票面行缺失/);
  assert.deepEqual(face.lines.map(part => part.lineId), ["return_face"]);
  assert.deepEqual(header.lines.map(part => part.documentId), ["bare_red"]);
});

test("F15 未分类红票保留票面原值，不从符号、零值或原蓝所属范围推断数量效果", () => {
  for (const scoped of [false, true]) for (const quantity of ["-0.5", "0.5", "0", null]) {
    const data = deliveryIdentityFixture(), [blue] = data.actual_invoices;
    if (scoped) Object.assign(blue.values, { package: "pkg1", agreement: "agr1" });
    addUnassignedReturn(data, blue, { red_kind: null, quantity });
    if (quantity !== null) assert.doesNotThrow(() => invoiceFactsFromRows(data));
    const scope = selection({ projectId: "proj1", agreementId: "agr1", packageId: "pkg1", materialId: "mat1" });
    assert.deepEqual(buildQuantityComparison(data, { ...scope, asOf: "2026-01-19" }).map(item => item.difference), ["2"]);
    const [known, other, pending] = buildQuantityComparison(data, selection());
    assert.deepEqual([known.delivery, known.invoice, known.difference, other.difference], ["3", "1", null, "7"]);
    assert.deepEqual(buildQuantityComparison(data, { ...scope, asOf: "2026-01-20" }), [known, pending]);
    assert.deepEqual([pending.projectId, pending.agreementId, pending.packageId, pending.invoice], [null, null, null, null]);
    const [part] = pending.lines;
    assert.deepEqual([part.original, part.effect, part.quantity, part.shareId], [quantity, null, null, null]);
    assert.deepEqual(part.sources.map(ref => ref.id).sort(), [blue.id, "return", "return_face", "mat1"].sort());
    for (const text of [known.reasons.join(" "), part.reason, part.kind]) {
      assert.match(text, /红票.*未分类/);
      assert.doesNotMatch(text, /数量红冲|折让|票面行缺失/);
    }
  }
});

test("F15 仅原蓝可追溯的数量红冲缺量、零量或方向异常时保留待核对，与折让的明确零效果区分", () => {
  const scope = selection({ packageId: "pkg1" });
  for (const quantity of [null, "0", "0.5"]) {
    const data = deliveryIdentityFixture(), [blue] = data.actual_invoices;
    addUnassignedReturn(data, blue, { quantity });
    if (quantity !== null) assert.doesNotThrow(() => invoiceFactsFromRows(data));
    const [known, pending] = buildQuantityComparison(data, scope);
    assert.deepEqual([known.delivery, known.invoice, known.difference], ["3", "1", null]);
    assert.match(known.reasons.join(" "), /红票.*数量/);
    assert.doesNotMatch(known.reasons.join(" "), /未分类|票面行缺失/);
    assert.match(pending.lines[0].reason, quantity === "0.5" ? /数量方向/ : /无可核对数量/);
    data.actual_invoice_lines.at(-1).values.red_kind = "priceDiscount";
    assert.deepEqual(buildQuantityComparison(data, scope).map(item => item.difference), ["2"]);
  }
});

test("F15 同一原蓝挂有多种红票时逐项说明依据，未分类票面不随同号异码原蓝或其他物料进入筛选", () => {
  const data = deliveryIdentityFixture(), [first] = data.actual_invoices;
  const second = row("second", { ...first.values, invoice_code: "other" });
  data.actual_invoices.push(second);
  addSecondPackageFace(data, second, 1);
  addUnassignedReturn(data, first);
  data.actual_invoice_lines.push(row("unclassified", { ...data.actual_invoice_lines.at(-1).values, order: 2, red_kind: null }),
    row("discount", { ...data.actual_invoice_lines.at(-1).values, order: 3, red_kind: "priceDiscount" }));
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  const one = selection({ packageId: "pkg1" }), two = selection({ packageId: "pkg2" });
  assert.deepEqual(buildQuantityComparison(data, two).map(item => item.difference), ["6"]);
  addBareRed(data, first);
  const [known, physical, unclassified, header] = buildQuantityComparison(data, one);
  for (const pattern of [/红票.*未分类/, /红票.*未分配/, /红票.*票面行缺失/])
    assert.ok(known.reasons.some(reason => pattern.test(reason)));
  assert.deepEqual([physical, unclassified, header].map(group => group.lines.map(part => part.lineId)), [["return_face"], ["unclassified"], [""]]);
  data.materials.push(row("mat2", { ...data.materials[0].values }));
  data.actual_invoice_lines.find(row => row.id === "unclassified").values.material = "mat2";
  const remaining = buildQuantityComparison(data, one);
  assert.doesNotMatch(remaining[0].reasons.join(" "), /未分类/);
  assert.ok(!remaining.flatMap(group => group.lines).some(part => part.lineId === "unclassified"));
});
