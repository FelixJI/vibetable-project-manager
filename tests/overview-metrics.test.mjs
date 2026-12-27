import test from "node:test";
import assert from "node:assert/strict";
import { buildOverview, OVERVIEW_COMPLETION_SECTION, OVERVIEW_COUNT_UNITS, OVERVIEW_OBJECT_SECTION, OVERVIEW_QUOTA_ENTITIES, OVERVIEW_REQUEST_SECTION, OVERVIEW_REQUIRED_ENTITIES, OVERVIEW_RULES_VERSION, OVERVIEW_UNMARKED_UNIT } from "../plugin/src/overview-metrics.ts";
import { computeDeliveryRemainder } from "../plugin/src/reports/delivery-reports-remainder.ts";
import { requestAtCutoff } from "../plugin/src/reports/budget.ts";
import { invoiceEffects } from "../plugin/src/domain/invoice.ts";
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
