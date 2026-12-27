import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDeliveryCalendarReport, buildDeliveryNoteReport, buildDispatchListReport, computeDeliveryRemainder,
} from "../plugin/src/reports/delivery-reports.ts";

import { fixture, selection, row, version, plan, doc, line, source } from "../fixtures/reports/delivery-example.mjs";

test("发货单选择待确认或真实已确认单据，保留真实行顺序、单据日期和客户映射", () => {
  const rows = fixture();
  rows.delivery_lines.unshift(line("early-second", "early", "1.125", { order: 2 }));
  const actual = buildDeliveryNoteReport(rows, { ...selection, asOf: selection.to, deliveryKind: "actual", deliveryDocumentIds: ["late", "early", "draft", "actual-draft"] });
  assert.deepEqual(actual.sections.map(section => section.title), ["early", "late"]);
  const ownRows = actual.sections.flatMap(section => section.rows.map(row => row.cells));
  assert.deepEqual(ownRows.map(cells => [cells[0].number, cells[4], cells[6], cells[8].number, cells[9]]), [
    ["1", "客户专用码", "图-A", "3", "2026-12-30"], ["2", "客户专用码", "图-A", "1.125", "2026-12-30"],
    ["1", "客户专用码", "图-A", "2", "2027-01-01"],
  ]);
  assert.equal(actual.sections[0].columns.some(column => /价格|金额|税额/.test(column)), false);
  assert.match(actual.issues.join(" "), /部分所选单据/);
  assert.deepEqual(actual.signatures, ["发货人", "收货人"]);
  const draft = buildDeliveryNoteReport(rows, { ...selection, deliveryKind: "instruction", deliveryDocumentIds: ["draft"] });
  assert.match(draft.title, /待确认/);
  assert.equal(draft.sections[0].rows[0].cells[9], "2026-12-30");
  const withoutMapping = buildDeliveryNoteReport({ ...rows, customer_global_codes: [], customer_material_codes: [] },
    { ...selection, deliveryKind: "instruction", deliveryDocumentIds: ["draft"] });
  assert.equal(withoutMapping.sections[0].rows[0].cells[4], "待补");
  assert.match(withoutMapping.issues.join(" "), /物料编码/);
});

test("跨年逐日历、混合编组与单位保持独立，T03/T04 对得上同一互斥剩余范围", () => {
  const rows = fixture();
  const pick = { ...selection, shippingAddressId: "ship" };
  const remainder = computeDeliveryRemainder(rows, pick);
  assert.deepEqual(remainder.issues, []);
  assert.deepEqual(remainder.rows.map(row => [row.planItemId, row.kind, row.quantity, row.unit, row.date]), [
    ["p3", "plan-unaccepted", "1", "件", "2026-12-31"],
    ["p1", "instruction-unexecuted", "3", "件", "2027-01-01"],
    ["p1", "plan-unaccepted", "4", "件", "2027-01-01"],
    ["p2", "plan-unaccepted", "2.25", "箱", "2027-01-01"],
  ]);
  assert.ok(remainder.rows.find(row => row.kind === "instruction-unexecuted").sources.some(ref => ref.id === "early-source"));
  assert.ok(remainder.rows.every(row => row.sources.every(ref => ref.id !== "late-source")));
  const calendar = buildDeliveryCalendarReport(rows, pick);
  const section = calendar.sections[0];
  assert.deepEqual(section.columns.slice(section.repeatColumns), ["2026-12-30 周三", "2026-12-31 周四", "2027-01-01 周五", "2027-01-02 周六"]);
  assert.deepEqual(section.rows.map(({ cells }) => [cells[3], cells[4], cells[6], cells[7], ...cells.slice(section.repeatColumns).map(cell => cell?.number ?? null)]).sort(), [
    ["101", "16", "件", "计划未承接", null, "1", null, null],
    ["A-01", "5", "件", "指令未执行", null, null, "3", null],
    ["A-01", "5", "件", "计划未承接", null, null, "4", null],
    ["A-01", "5", "箱", "计划未承接", null, null, "2.25", null],
  ].sort());
  const dispatch = buildDispatchListReport(rows, pick);
  assert.deepEqual(dispatch.issues, []);
  assert.equal(dispatch.sections.length, 2);
  assert.deepEqual(dispatch.sections.flatMap(section => section.rows.map(row => row.cells[2])), remainder.rows.map(row => row.date));
  assert.ok(dispatch.sections.flatMap(section => section.rows).every((row, i) => row.cells[6].includes(`${remainder.rows[i].quantity} ${remainder.rows[i].unit}`)));
  assert.deepEqual(dispatch.sections[0].rows[0].cells.slice(3, 6), ["虚构收货人", "虚构区 合成路一号", "测试专线"]);
  assert.deepEqual(computeDeliveryRemainder(rows, { ...pick, asOf: "2027-01-02" }).rows
    .filter(row => row.planItemId === "p1").map(row => [row.kind, row.quantity]), [["plan-unaccepted", "5"]]);
});

test("转移前可追溯旧指令未执行量，转移当天余量只进入目标指令", () => {
  const rows = fixture();
  rows.delivery_documents[0] = doc("issue", "instruction_transferred", "2026-12-20", { transferred_to: "moved" });
  rows.delivery_documents.push(doc("moved", "instruction_open", "2027-01-02"));
  rows.delivery_lines.push(line("moved-line", "moved", "1"));
  rows.delivery_sources.push(source("moved-source", "moved-line", "1", { transferred_from: "ins-source", plan_item: "p1", column_batch: "batch" }));
  const before = computeDeliveryRemainder(rows, selection).rows.filter(row => row.kind === "instruction-unexecuted");
  assert.deepEqual(before.map(row => [row.deliveryDocumentId, row.quantity]), [["issue", "3"]]);
  const after = computeDeliveryRemainder(rows, { ...selection, asOf: "2027-01-02" }).rows.filter(row => row.kind === "instruction-unexecuted");
  assert.deepEqual(after.map(row => [row.deliveryDocumentId, row.quantity]), [["moved", "1"]]);
  assert.ok(after[0].sources.some(ref => ref.id === "ins-source"));
});

test("显式选版可跨版本追溯原承接，缺少版本生效历史时隐式取版标为草稿", () => {
  const rows = fixture();
  rows.delivery_series[0].values.current_version = "v2";
  rows.delivery_plan_versions.push(version("v2", 2, 1));
  rows.delivery_plan_items.push(plan("p4", "logical", "source", "10", "2027-01-02", "v2"));
  const implicit = computeDeliveryRemainder(rows, { ...selection, planVersionId: undefined });
  assert.match(implicit.issues.join(" "), /未保存版本生效日期/);
  const explicit = computeDeliveryRemainder(rows, { ...selection, planVersionId: "v2" });
  assert.deepEqual(explicit.issues, []);
  assert.deepEqual(explicit.rows.map(row => [row.planItemId, row.date, row.quantity]), [["p4", "2027-01-02", "3"], ["p4", "2027-01-02", "4"]]);
  assert.ok(explicit.rows[0].sources.some(ref => ref.id === "p1"));
  assert.ok(explicit.rows[0].sources.some(ref => ref.id === "p4"));
  rows.delivery_plan_items.at(-1).values.share = 2;
  const changed = computeDeliveryRemainder(rows, { ...selection, planVersionId: "v2" });
  assert.match(changed.issues.join(" "), /历史计划份额不在所选版本内.*剩余 3/);
});

test("只显式带入包件本次所选当前客户地址，缺字段和跨客户保持待补", () => {
  const rows = fixture();
  for (const pick of [{ ...selection }, { ...selection, shippingAddressId: "other" }, { ...selection, shippingAddressId: "ship", packageId: undefined }]) {
    const result = buildDispatchListReport(rows, pick);
    assert.match(result.issues.join(" "), /收货资料待补/);
    assert.ok(result.sections.flatMap(section => section.rows).every(row => row.cells.slice(3, 6).every(value => value === "待补")));
    assert.doesNotMatch(JSON.stringify(result), /不可带入|虚构收货人|guard-other|guard-ship/);
  }
  const partial = buildDispatchListReport(rows, { ...selection, shippingAddressId: "partial" });
  assert.deepEqual(partial.sections[0].rows[0].cells.slice(3, 6), ["待补", "虚构区 合成路二号", "待补"]);
});

test("无计划份额的直接指令保留未分配余量，发货日期属于待补", () => {
  const rows = fixture();
  rows.delivery_documents.push(doc("direct", "instruction_open", "2026-12-28"));
  rows.delivery_lines.push(line("direct-line", "direct", "0.125"));
  const pick = { ...selection, planVersionId: undefined };
  const remainder = computeDeliveryRemainder(rows, pick);
  const direct = remainder.rows.find(row => row.deliveryDocumentId === "direct");
  assert.equal(direct.quantity, "0.125");
  assert.equal(direct.date, null);
  assert.match(remainder.issues.join(" "), /未排期/);
  assert.equal(buildDeliveryCalendarReport(rows, pick).sections.at(-1).title, "未排期");
  assert.equal(buildDispatchListReport(rows, pick).sections.at(-1).rows[0].cells[2], "待补");
});


test("同一包件的历史指令归属其他客户时，不从当前收货地址带入该行", () => {
  const rows = fixture();
  rows.agreements.push(row("other-agreement", { code: "不同客户合同", customer: "different" }));
  rows.delivery_documents.push(doc("historical", "instruction_open", "2026-12-28", { agreement: "other-agreement" }));
  rows.delivery_lines.push(line("historical-line", "historical", "0.5"));
  const report = buildDispatchListReport(rows, { ...selection, planVersionId: undefined, agreementId: undefined, shippingAddressId: "ship" });
  const historical = report.sections.flatMap(section => section.rows).find(row => row.sources.some(ref => ref.id === "historical-line"));
  assert.deepEqual(historical.cells.slice(3, 6), ["待补", "待补", "待补"]);
  assert.ok(historical.sources.every(ref => ref.entity !== "addresses"));
});

test("无法从保存的业务日期核实指令区间时，报表明确保留草稿缺项", () => {
  const rows = fixture();
  rows.delivery_documents[0].values.closed_date = "2026-12-15";
  assert.match(buildDeliveryCalendarReport(rows, selection).issues.join(" "), /关闭或转移时间顺序/);
  assert.match(buildDispatchListReport(rows, selection).issues.join(" "), /历史余量待核对/);
});
