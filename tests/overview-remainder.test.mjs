import assert from "node:assert/strict";
import { test } from "node:test";
import { base, crossYear, mount, planItem, row, store } from "./helpers/overview-fixture.mjs";
import { buildOverview } from "../plugin/src/overview-metrics.ts";
import { REMAINDER_BUCKETS, buildOverviewRemainder, remainderBucket, remainderBucketLabel } from "../plugin/src/overview-remainder.ts";
import { computeDeliveryRemainder, deliveryIndex } from "../plugin/src/reports/delivery-reports-remainder.ts";

// 待发 5 与实际 8 / 计划 5 看似不平，差在 2 件排期落在期前的指令余量。总览要免切报表逐笔核对本期待发，
// 期前逾期分开列出且不计入待发与 T04；逾期提醒按稳定物理身份定位并追溯已执行实际。
const selection = (extra = {}) => ({ from: "2026-01-01", to: "2026-01-31", asOf: "2026-01-31", dataVersion: "dv1", ...extra });
const scoped = { projectId: "proj1", packageId: "pkg1" };
const metric = (overview, key, unit = "件") => overview.metrics.find(item => item.key === key && item.unit === unit);
const ids = sources => sources.map(item => `${item.entity}/${item.id}`);
const cells = tr => [...tr.cells].map(cell => cell.textContent);
// 160 个包件各一条同名物料、同日（2026-01-31）、未承接的计划份额：列表分页后第二页与同名同日记录不得串位
function manyPending(count) {
  const initial = crossYear();
  const empty = { acceptance_date: null, acceptance_evidence: null, audit_date: null, audit_evidence: null, explicit_start_date: null, explicit_start_evidence: null, delivery_date: null };
  for (let i = 3; i <= count; i++) {
    const project = i % 2 ? "proj1" : "proj2";
    initial.packages.push(row("pkg" + i, { code: "P" + i, name: "包件" + i, project, ...empty }));
    initial.materials.push(row("mat" + i, { code: "M", name: "同名物料", unit: "件" }));
    initial.package_materials.push(row("pm" + i, { package: "pkg" + i, material: "mat" + i }));
    initial.obligations.push(row("obl" + i, { package: "pkg" + i, material: "mat" + i, quantity: "15", unit: "件", source_key: "S" + i }));
    initial.delivery_series.push(row("s" + i, { package: "pkg" + i, current_version: "plv" + i, code: "S" + i }));
    initial.delivery_plan_versions.push(row("plv" + i, { series: "s" + i, version: 1, confirmed: "1", expected_items: 1 }));
    initial.delivery_plan_logical_items.push(row("lg" + i, { series: "s" + i, obligation: "obl" + i }));
    initial.delivery_plan_items.push(planItem("pli" + i, "lg" + i, 1, "15", { plan_date: "2026-01-31", obligation: "obl" + i, plan_version: "plv" + i }));
  }
  return initial;
}
const observe = shell => {
  const records = [], observer = new shell.dom.window.MutationObserver(list => records.push(...list));
  observer.observe(shell.overviewHost, { subtree: true, childList: true, characterData: true, attributes: true });
  return { records, stop: () => observer.disconnect() };
};
const touched = records => [...new Set(records.filter(record => !(record.type === "attributes" && record.attributeName === "disabled"))
  .map(record => (record.target.nodeType === 1 ? record.target.closest("[id]") : record.target.parentElement.closest("[id]"))?.id))];

test("AC1 跨年反例：待发 5 与实际 8 / 计划 5 不矛盾——逐笔余量分列本期 5 件与期前逾期 2 件，期前份额不在本期 T04；归属按期间起始日判定", () => {
  const data = crossYear();
  const overview = buildOverview(data, selection(scoped));
  assert.equal(metric(overview, "delivery.actual").value, "8");
  assert.equal(metric(overview, "delivery.plan").value, "5");
  assert.equal(metric(overview, "delivery.pending").value, "5");
  assert.deepEqual(overview.remainder.totals.map(({ bucket, unit, count, quantity, overdue }) => ({ bucket, unit, count, quantity, overdue })), [
    { bucket: "current", unit: "件", count: 1, quantity: "5", overdue: false },
    { bucket: "prior", unit: "件", count: 1, quantity: "2", overdue: true },
  ]);
  const [current, prior] = overview.remainder.items;
  assert.equal(overview.remainder.items.length, 2);
  assert.equal(current.bucket, "current"); assert.equal(current.overdue, false);
  assert.equal(current.row.kind, "plan-unaccepted"); assert.equal(current.row.planItemId, "pli_2"); assert.equal(current.row.date, "2026-01-31"); assert.equal(current.row.quantity, "5");
  assert.equal(current.basis, "计划份额 pli_2 · S1 版本 1");
  assert.deepEqual(current.target, { entity: "delivery_plan_items", id: "pli_2", digest: "guard-pli_2" });
  assert.equal(prior.bucket, "prior"); assert.equal(prior.overdue, true);
  assert.equal(prior.row.kind, "instruction-unexecuted"); assert.equal(prior.row.deliveryDocumentId, "ins"); assert.equal(prior.row.date, "2025-12-29"); assert.equal(prior.row.quantity, "2");
  assert.equal(prior.basis, "指令 INS-1 · 第 1 行 · 来源 1，承接 10 件 · 已交 8 件（ACT-8）");
  assert.deepEqual(prior.target, { entity: "delivery_documents", id: "ins", digest: "guard-ins" });
  assert.equal(new Set(overview.remainder.items.map(item => item.key)).size, overview.remainder.items.length, "键唯一");
  // 每一笔范围过滤后的余量行都在列表里：不丢、不加
  const rows = computeDeliveryRemainder(data, selection(scoped), true).rows.filter(item => item.projectId === "proj1" && item.packageId === "pkg1");
  assert.equal(overview.remainder.items.length, rows.length);
  assert.deepEqual(overview.remainder.items.map(item => [item.row.kind, item.row.planItemId, item.row.deliveryDocumentId]).sort(), rows.map(item => [item.kind, item.planItemId, item.deliveryDocumentId]).sort());
  // T04 只列本期份额：2025-12-29 的 2 件不在其中
  const t04 = overview.reports.T04.sections.flatMap(section => section.rows);
  assert.equal(t04.length, 1);
  assert.ok(ids(t04[0].sources).includes("delivery_plan_items/pli_2"));
  assert.equal(ids(t04.flatMap(item => item.sources)).some(id => id === "delivery_plan_items/pli_1" || id === "delivery_documents/ins"), false);
  // 归属边界：无排期 → 未排期；早于期间起始日 → 期前；起始日当天 → 本期
  assert.deepEqual(Object.values(REMAINDER_BUCKETS), ["本期", "期前", "未排期"]);
  assert.equal(remainderBucket({ from: "2026-01-01" }, null), "unscheduled");
  assert.equal(remainderBucket({ from: "2026-01-01" }, "2025-12-31"), "prior");
  assert.equal(remainderBucket({ from: "2026-01-01" }, "2026-01-01"), "current");
});

test("AC2 合计按单位分列、不跨单位；预看时区分期前未逾期；缺版本 / 缺行如实标注，不从历史版本或来源数组第一项猜身份", async () => {
  const data = crossYear();
  data.delivery_series.push(row("s2", { package: "pkg2", current_version: "plv_2", code: "S2" }));
  data.delivery_plan_versions.push(row("plv_2", { series: "s2", version: 1, confirmed: "1", expected_items: 1 }));
  data.delivery_plan_logical_items.push(row("lg3", { series: "s2", obligation: "obl2" }));
  data.delivery_plan_items.push(planItem("pli_3", "lg3", 1, "8", { plan_date: "2026-01-20", obligation: "obl2", plan_version: "plv_2" }));
  const overview = buildOverview(data, selection());
  assert.equal(metric(overview, "delivery.pending", "件").value, "5");
  assert.equal(metric(overview, "delivery.pending", "米").value, "8");
  assert.deepEqual(overview.remainder.totals.map(total => [remainderBucketLabel(total.bucket, total.overdue), total.unit, total.quantity]), [["本期", "件", "5"], ["本期", "米", "8"], ["期前逾期", "件", "2"]]);
  assert.equal(overview.remainder.totals.some(total => total.quantity === "13" || total.quantity === "15"), false, "件与米不相加");
  const shell = await mount(store(data));
  try {
    await shell.open();
    await shell.click(shell.metric("delivery.pending", "米").querySelector("[data-ov-action='remainder']"));
    assert.equal(shell.$("ov-remainder-unit").value, "米");
    assert.deepEqual(shell.queryAll("#ov-remainder-rows tr").map(tr => [cells(tr)[4],cells(tr)[8]]), [["米", "8"]]);
    await shell.change("ov-remainder-unit", "件");
    assert.deepEqual(shell.queryAll("#ov-remainder-rows tr").map(tr => cells(tr)[8]), ["5", "2"]);
  } finally { shell.dom.window.close(); }
  // 缺版本或行时明确标出，不形成无快照依据的定位目标。
  const remainder = computeDeliveryRemainder(data, selection(scoped), true);
  const partial = { ...data, delivery_plan_versions: data.delivery_plan_versions.filter(item => item.id !== "plv_1"), delivery_lines: data.delivery_lines.filter(item => item.id !== "l_ins_1") };
  const marked = buildOverviewRemainder(deliveryIndex(partial), selection(), remainder.rows.filter(item => item.projectId === "proj1" && item.packageId === "pkg1"), remainder.issues);
  const plan = marked.items.find(item => item.row.planItemId === "pli_2");
  assert.equal(plan.basis, "计划份额 pli_2 · 版本 plv_1（不在当前快照）");
  assert.deepEqual(plan.target, { entity: "delivery_plan_items", id: "pli_2", digest: "guard-pli_2" });
  const instruction = marked.items.find(item => item.row.deliveryDocumentId === "ins");
  assert.equal(instruction.basis, "指令 INS-1 · 第 ? 行（行 l_ins_1 不在当前快照） · 来源 1，承接 10 件 · 已交 8 件（ACT-8）");
  assert.deepEqual(instruction.target, { entity: "delivery_documents", id: "ins", digest: "guard-ins" });
  const noPlanItem = buildOverviewRemainder(deliveryIndex({ ...partial, delivery_plan_items: [] }), selection(), remainder.rows.filter(item => item.projectId === "proj1" && item.packageId === "pkg1"), remainder.issues);
  assert.deepEqual(noPlanItem.items.find(item => item.row.planItemId === "pli_2").target, null);
  // 余量推导自带的限制原样带出
  assert.deepEqual(buildOverviewRemainder(deliveryIndex(data), selection(), remainder.rows, ["合成限制"]).issues, ["合成限制"]);
  assert.equal(overview.remainder.issues.length, 0);
});

test("预看下月时区分期前逾期与期前未逾期，未排期已计入本期且不在卡片重复相加", async () => {
  const data = crossYear();
  const shell = await mount(store(data));
  try {
    await shell.open();
    await shell.change("ov-project", "proj1");
    await shell.change("ov-as-of", "2026-01-31");
    await shell.change("ov-period-start", "2026-02-01");
    const pending = shell.metric("delivery.pending", "件");
    assert.equal(pending.querySelector(".ov-metric-number").textContent, "0");
    const entry = pending.querySelector("[data-ov-action='remainder']");
    assert.equal(entry.textContent, "逐笔核对：本期 0 件，期前逾期 2 件，期前未逾期 5 件");
    await shell.click(entry);
    assert.deepEqual(shell.queryAll("#ov-remainder-rows tr").map(tr => [cells(tr)[0], cells(tr)[8]]),
      [["期前逾期", "2"], ["期前未逾期", "5"]]);
    assert.equal(shell.queryAll('#ov-alerts [data-alert="overdue"]').length, 1);
    assert.match(shell.state("ov-remainder-note"), /期前逾期 2 件，期前未逾期 5 件/);
    await shell.click(shell.$("ov-remainder-back"));
    assert.equal(shell.doc.activeElement, entry);
    assert.equal(shell.$("ov-remainder").hidden, true);
  } finally { shell.dom.window.close(); }

  data.delivery_plan_items[1].values.plan_date = null;
  const other = await mount(store(data));
  try {
    await other.open();
    await other.change("ov-project", "proj1");
    const pending = other.metric("delivery.pending", "件");
    assert.equal(pending.querySelector(".ov-metric-number").textContent, "5");
    const entry = pending.querySelector("[data-ov-action='remainder']");
    assert.equal(entry.textContent, "逐笔核对：本期 5 件（含未排期 5 件），期前逾期 2 件");
    await other.click(entry);
    assert.match(other.state("ov-remainder-note"), /本期 5 件（含未排期 5 件）.*计算限制：.*未排期/);
    await other.change("ov-remainder-bucket", "unscheduled");
    assert.deepEqual(other.queryAll("#ov-remainder-rows tr").map(tr => [cells(tr)[0], cells(tr)[8]]), [["未排期", "5"]]);
  } finally { other.dom.window.close(); }
});

test("AC3 逾期提醒按稳定身份定位：指令行 → 指令单据（交付区）并带项目 / 包件范围，计划行 → 计划份额（计划区）；追溯含已执行实际，不再取来源数组第一项", () => {
  const data = crossYear();
  data.delivery_plan_items[1].values.plan_date = "2026-01-05";
  const overview = buildOverview(data, selection(scoped));
  const overdue = overview.alerts.filter(alert => alert.key === "overdue");
  assert.equal(overdue.length, 2);
  const byTarget = new Map(overdue.map(alert => [alert.source.entity + "/" + alert.source.id, alert]));
  const instruction = byTarget.get("delivery_documents/ins"), plan = byTarget.get("delivery_plan_items/pli_2");
  assert.ok(instruction && plan, "两条提醒各有自己的稳定目标");
  assert.deepEqual(instruction.source, { entity: "delivery_documents", id: "ins", digest: "guard-ins" });
  assert.deepEqual(instruction.scope, scoped);
  assert.equal(instruction.remainderKey, overview.remainder.items.find(item => item.row.deliveryDocumentId === "ins").key);
  assert.match(instruction.detail, /2025-12-29.*指令未执行 2 件/);
  assert.notEqual(instruction.source.entity, "delivery_series", "系列只是追溯来源，不是定位目标");
  for (const expected of ["delivery_documents/ins", "delivery_lines/l_ins_1", "delivery_sources/s_l_ins_1", "delivery_plan_items/pli_1", "delivery_documents/dlv1", "delivery_lines/l_dlv1_1", "delivery_sources/s_l_dlv1_1"])
    assert.ok(ids(instruction.sources).includes(expected), expected);
  assert.match(instruction.action, /逐笔核对/); assert.match(instruction.action, /T04/); assert.doesNotMatch(instruction.action, /^打开 T04/);
  assert.deepEqual(plan.source, { entity: "delivery_plan_items", id: "pli_2", digest: "guard-pli_2" });
  assert.deepEqual(plan.scope, scoped);
  assert.equal(plan.remainderKey, overview.remainder.items.find(item => item.row.planItemId === "pli_2").key);
  assert.ok(ids(plan.sources).includes("delivery_plan_items/pli_2"));
  // 其它提醒不受影响：仍只带 source，没有逐笔键
  for (const alert of overview.alerts.filter(item => item.key !== "overdue")) { assert.equal(alert.remainderKey, undefined); assert.equal(alert.scope, undefined); }
});

test("面板：待发指标入口分开本期 / 期前逾期，逐笔区按需打开；筛选先筛后分页；来源含已执行实际；去办理按稳定身份落交付区 / 计划区；提醒可跳到该笔", async () => {
  const shell = await mount(store(crossYear()), { period: false });
  try {
    await shell.open();
    for (const [id, value] of [["ov-period-start", "2026-01-01"], ["ov-period-end", "2026-01-31"], ["ov-as-of", "2026-01-31"], ["ov-project", "proj1"], ["ov-package", "pkg1"]]) await shell.change(id, value);
    const pending = shell.metric("delivery.pending", "件");
    assert.equal(pending.querySelector(".ov-metric-number").textContent, "5");
    const entry = pending.querySelector("button[data-ov-action='remainder']");
    assert.equal(entry.hidden, false);
    assert.equal(entry.textContent, "逐笔核对：本期 5 件，期前逾期 2 件");
    for (const other of shell.queryAll("#ov-metrics li:not([data-metric='delivery.pending']) button[data-ov-action='remainder']")) assert.equal(other.hidden, true, "只有待发指标有逐笔入口");
    assert.equal(shell.$("ov-remainder").hidden, true, "默认不占总览");
    await shell.click(entry);
    assert.equal(shell.$("ov-remainder").hidden, false);
    assert.equal(shell.state("ov-remainder-note"), "截至 2026-01-31 · 期间 2026-01-01 至 2026-01-31 · A / 合成项目 · P / 包件一。合计：本期 5 件，期前逾期 2 件。期前余量不计入本期待发与 T04。");
    assert.equal(shell.state("ov-remainder-state"), "共 2 笔。");
    const rows = () => shell.queryAll("#ov-remainder-rows tr");
    // 节点按稳定键复用：筛掉再放回会重建节点，所以每次按归属 / 类型重新找行
    const rowOf = (bucket, basis) => rows().find(tr => tr.dataset.bucket === bucket && cells(tr)[7] === basis);
    const CURRENT = "计划份额 pli_2 · S1 版本 1", PRIOR = "指令 INS-1 · 第 1 行 · 来源 1，承接 10 件 · 已交 8 件（ACT-8）";
    const [current, prior] = rows();
    assert.equal(rows().length, 2);
    assert.equal(current.dataset.bucket, "current"); assert.equal(current.dataset.overdue, "false");
    assert.deepEqual(cells(current).slice(0, 9), ["本期", "2026-01-31", "A / 合成项目 · P / 包件一", "A / 配件", "件", "—", "计划未承接", CURRENT, "5"]);
    assert.equal(prior.dataset.bucket, "prior"); assert.equal(prior.dataset.overdue, "true");
    assert.deepEqual(cells(prior).slice(0, 9), ["期前逾期", "2025-12-29", "A / 合成项目 · P / 包件一", "A / 配件", "件", "—", "指令未执行", PRIOR, "2"]);
    assert.equal(prior.querySelector("button[data-ov-action='source']").textContent, "来源（16）");
    // 筛选：按归属 / 类型 / 关键字（依据里的单号也可搜）
    await shell.change("ov-remainder-bucket", "prior");
    assert.deepEqual(rows(), [prior]); assert.match(shell.state("ov-remainder-state"), /^筛选后 1 \/ 2 笔/);
    await shell.change("ov-remainder-bucket", "");
    await shell.change("ov-remainder-search", "ACT-8");
    assert.deepEqual(rows(), [rowOf("prior", PRIOR)]);
    await shell.change("ov-remainder-search", "不存在");
    assert.equal(rows().length, 0); assert.match(shell.state("ov-remainder-state"), /没有匹配的记录/);
    await shell.change("ov-remainder-search", "");
    await shell.change("ov-remainder-kind", "plan-unaccepted");
    assert.deepEqual(rows(), [rowOf("current", CURRENT)]);
    await shell.change("ov-remainder-kind", "");
    assert.deepEqual(rows(), [rowOf("current", CURRENT), rowOf("prior", PRIOR)]);
    // 来源：计划份额 + 指令单据 / 行 / 来源 + 已执行实际 ACT-8 的交付单 / 行 / 来源
    await shell.click(rowOf("prior", PRIOR).querySelector("button[data-ov-action='source']"));
    assert.equal(shell.state("ov-trace-title"), `待发余量“${PRIOR}”的来源行`);
    const traced = shell.queryAll("#ov-trace-rows tr").map(tr => `${tr.dataset.entity}/${tr.dataset.id}`);
    for (const expected of ["delivery_plan_items/pli_1", "delivery_documents/ins", "delivery_lines/l_ins_1", "delivery_sources/s_l_ins_1", "delivery_documents/dlv1", "delivery_lines/l_dlv1_1", "delivery_sources/s_l_dlv1_1"])
      assert.ok(traced.includes(expected), expected);
    // 去办理：稳定身份 → 交付区指令单据 / 计划区计划份额，范围随行快照
    const priorRow = rowOf("prior", PRIOR), currentRow = rowOf("current", CURRENT);
    await shell.click(priorRow.querySelector("button[data-ov-action='locate']"));
    assert.deepEqual({ ...shell.located.entry }, { section: "delivery", reason: `待发余量：${PRIOR}，余 2 件`, entity: "delivery_documents", recordId: "ins", projectId: "proj1", packageId: "pkg1" });
    assert.equal(shell.located.origin, priorRow.querySelector("button[data-ov-action='locate']"));
    assert.equal(priorRow.querySelector("button[data-ov-action='locate']").textContent, "去办理：交付");
    await shell.click(currentRow.querySelector("button[data-ov-action='locate']"));
    assert.deepEqual({ ...shell.located.entry }, { section: "planning", reason: `待发余量：${CURRENT}，余 5 件`, entity: "delivery_plan_items", recordId: "pli_2", projectId: "proj1", packageId: "pkg1" });
    assert.equal(currentRow.querySelector("button[data-ov-action='locate']").textContent, "去办理：物料计划");
    // 提醒：定位到指令单据（不是系列第一项）；「逐笔核对」清空筛选、翻到该笔所在页并聚焦该行
    const alert = shell.query("#ov-alerts li[data-alert='overdue']");
    assert.match(alert.querySelector(".ov-alert-detail").textContent, /2025-12-29/);
    await shell.click(alert.querySelector("button[data-ov-action='locate']"));
    assert.deepEqual({ section: shell.located.entry.section, entity: shell.located.entry.entity, recordId: shell.located.entry.recordId, projectId: shell.located.entry.projectId, packageId: shell.located.entry.packageId }, { section: "delivery", entity: "delivery_documents", recordId: "ins", projectId: "proj1", packageId: "pkg1" });
    await shell.change("ov-remainder-bucket", "current");
    assert.deepEqual(rows(), [rowOf("current", CURRENT)]);
    await shell.click(alert.querySelector("button[data-ov-action='item']"));
    assert.equal(shell.$("ov-remainder-bucket").value, "");
    assert.equal(shell.$("ov-remainder").hidden, false);
    assert.equal(rows().length, 2);
    assert.equal(shell.doc.activeElement, rowOf("prior", PRIOR));
  } finally { shell.dom.window.close(); }
});

test("分页：先筛全部记录再分页，第二页与同名同日记录各对自己的计划份额，不串位", async () => {
  const shell = await mount(store(manyPending(160)));
  try {
    await shell.open();
    assert.equal(shell.metric("delivery.pending", "件").querySelector(".ov-metric-number").textContent, "2375");
    await shell.click(shell.metric("delivery.pending", "件").querySelector("button[data-ov-action='remainder']"));
    const rows = () => shell.queryAll("#ov-remainder-rows tr");
    assert.equal(rows().length, 150);
    assert.equal(shell.$("ov-remainder-pages").hidden, false);
    assert.match(shell.state("ov-remainder-pages"), /1–150 \/ 160 条/);
    assert.equal(new Set(rows().map(tr => tr.textContent)).size, 150, "没有重复行");
    const hasPackage159 = () => rows().some(tr => cells(tr)[2].endsWith("包件159"));
    assert.equal(hasPackage159(), true, "目标记录在第一页");
    await shell.click(shell.query("#ov-remainder-pages button:last-child"));
    assert.equal(rows().length, 10);
    assert.match(shell.state("ov-remainder-pages"), /151–160 \/ 160 条/);
    assert.equal(shell.query("#ov-remainder-pages button:last-child").disabled, true, "末页「下一页」仍禁用");
    // 同名物料、同一天：第二页每一行的「去办理」都落到它自己的计划份额；本期 pli_2 排在 pli99 之后、期前逾期的 INS-1 行按归属排最后
    assert.match(cells(rows()[7])[2], /包件99/); assert.equal(cells(rows()[8])[7], "计划份额 pli_2 · S1 版本 1"); assert.equal(rows()[9].dataset.bucket, "prior");
    for (const tr of [rows()[0], rows()[7]]) {
      const packageNo = /包件(\d+)/.exec(cells(tr)[2])[1];
      assert.equal(cells(tr)[3], "M / 同名物料"); assert.equal(cells(tr)[1], "2026-01-31");
      await shell.click(tr.querySelector("button[data-ov-action='locate']"));
      assert.deepEqual({ section: shell.located.entry.section, entity: shell.located.entry.entity, recordId: shell.located.entry.recordId }, { section: "planning", entity: "delivery_plan_items", recordId: "pli" + packageNo });
      await shell.click(tr.querySelector("button[data-ov-action='source']"));
      assert.ok(shell.queryAll("#ov-trace-rows tr").some(item => item.dataset.entity === "packages" && item.dataset.id === "pkg" + packageNo));
    }
    // 在第二页搜索第一页的包件，验证搜索覆盖所有记录。
    assert.equal(hasPackage159(), false, "第二页当前未显示目标记录");
    await shell.change("ov-remainder-search", "包件159");
    assert.equal(rows().length, 1);
    assert.match(cells(rows()[0])[2], /包件159/);
    assert.equal(shell.$("ov-remainder-pages").hidden, true);
    await shell.click(rows()[0].querySelector("button[data-ov-action='locate']"));
    assert.equal(shell.located.entry.recordId, "pli159");
    await shell.change("ov-remainder-search", "");
    assert.equal(rows().length, 150);
    assert.match(shell.state("ov-remainder-pages"), /1–150 \/ 160 条/);
  } finally { shell.dom.window.close(); }
});

test("逐笔区与来源追踪同一失效语义：刷新、切换范围、读取失败即收起并清空筛选，旧目标不可再用；隐藏时无变化快路径不触碰它", async () => {
  const host = store(crossYear()), shell = await mount(host);
  try {
    await shell.open();
    const entry = () => shell.metric("delivery.pending", "件").querySelector("button[data-ov-action='remainder']");
    assert.equal(shell.$("ov-remainder").hidden, true);
    const observed = observe(shell);
    await shell.click(shell.$("ov-refresh"));
    observed.stop();
    assert.equal(touched(observed.records).includes("ov-remainder"), false, "隐藏的逐笔区不参与快路径");
    await shell.click(entry());
    assert.equal(shell.$("ov-remainder").hidden, false);
    await shell.change("ov-remainder-bucket", "prior");
    assert.equal(shell.queryAll("#ov-remainder-rows tr").length, 1);
    // 无变化刷新：走快路径，但逐笔区与来源追踪同一语义——旧读取序号下的目标失效
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.$("ov-remainder").hidden, true); assert.equal(shell.$("ov-remainder-rows").childElementCount, 0);
    assert.equal(shell.$("ov-remainder-bucket").value, ""); assert.equal(shell.state("ov-remainder-note"), ""); assert.equal(shell.state("ov-remainder-title"), "");
    // 打开后切换范围：重算即收起
    await shell.click(entry()); assert.equal(shell.$("ov-remainder").hidden, false);
    const stale = shell.query('#ov-remainder-rows button[data-ov-action="locate"]');
    await shell.change("ov-project", "proj2");
    await shell.click(stale);
    assert.equal(shell.located, null, "旧快照中的办理按钮已经失效");
    assert.equal(shell.$("ov-remainder").hidden, true);
    await shell.change("ov-project", "");
    // 读取失败：保留旧快照但旧目标不可再用（入口禁用、逐笔区收起）；修复后恢复
    await shell.click(entry()); assert.equal(shell.$("ov-remainder").hidden, false);
    host.options.versionError = "plugin_transport_failed";
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.$("ov-remainder").hidden, true); assert.equal(shell.$("ov-remainder-rows").childElementCount, 0);
    assert.equal(entry().disabled, true);
    await shell.click(entry());
    assert.equal(shell.$("ov-remainder").hidden, true);
    host.options.versionError = null;
    await shell.click(shell.$("ov-refresh"));
    assert.equal(entry().disabled, false);
    await shell.click(entry());
    assert.equal(shell.$("ov-remainder").hidden, false);
    assert.equal(shell.queryAll("#ov-remainder-rows tr").length, 2);
  } finally { shell.dom.window.close(); }
});

test("逐笔列表按业务列批名称和物料规格展示与搜索", async () => {
  const data = crossYear();
  data.column_batches.push(row("cb1", { package: "pkg1", label: "A01", group_id: "5", count_unit: "列" }));
  data.delivery_plan_logical_items[0].values.column_batch = "cb1";
  data.delivery_sources[0].values.column_batch = "cb1";
  data.materials[0].values.spec = "合成规格";
  const shell = await mount(store(data));
  try {
    await shell.open();
    await shell.change("ov-package", "pkg1");
    await shell.click(shell.metric("delivery.pending", "件").querySelector("[data-ov-action='remainder']"));
    await shell.change("ov-remainder-search", "A01");
    assert.deepEqual(shell.queryAll("#ov-remainder-rows tr").map(tr => [cells(tr)[3], cells(tr)[5], cells(tr)[8]]),
      [["A / 配件 / 合成规格", "A01", "2"]]);
    await shell.change("ov-remainder-search", "合成规格");
    assert.equal(shell.queryAll("#ov-remainder-rows tr").length, 2);
  } finally { shell.dom.window.close(); }
});

test("按单据筛选不推导待发时没有逐笔入口；默认底座（无期前份额）入口只写本期", async () => {
  const overview = buildOverview(crossYear(), selection({ ...scoped, deliveryDocumentIds: ["ins"] }));
  assert.equal(metric(overview, "delivery.pending").value, null);
  assert.deepEqual(overview.remainder, { items: [], totals: [], issues: [] });
  const plain = buildOverview(base(), selection(scoped));
  assert.deepEqual(plain.remainder.totals.map(total => [total.bucket, total.unit, total.quantity, total.overdue]), [["current", "件", "15", true]]);
  assert.equal(plain.remainder.items.length, 2);
});
