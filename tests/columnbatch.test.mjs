import test from "node:test";
import assert from "node:assert/strict";
import { expandColumnRangeInput, planColumnBatches, expandQuotaSuggestions, aggregateQuotaSuggestions, MAX_COLUMN_RANGE_EXPANSION, MAX_RANGE_INPUT_LENGTH } from "../plugin/src/domain/columnbatch.ts";
import { validateQuotaScheme } from "../plugin/src/domain/model.ts";
import { ids } from "../plugin/src/domain/ids.ts";

const pkg1 = ids.package("pkg_1");
const pkg2 = ids.package("pkg_2");

const batch = (id, label, extra = {}) => ({
  id: ids.columnBatch(id),
  packageId: pkg1,
  label,
  groupId: extra.groupId ?? null,
  quotaSchemeId: extra.quotaSchemeId ?? null,
  quotaSchemeVersion: extra.quotaSchemeVersion ?? null,
});

test("AC1 范围输入：第1–2、5列（中文外壳+en dash）、101 起点、A01/A03 文本与前导零；不补造缺号", () => {
  assert.deepEqual(expandColumnRangeInput("1-2,5"), { ok: true, labels: ["1", "2", "5"], issues: [] });
  assert.deepEqual(expandColumnRangeInput("第1–2、5列").labels, ["1", "2", "5"]); // 中文外壳 + en dash + 顿号
  assert.deepEqual(expandColumnRangeInput("第1列、第2列、第5列").labels, ["1", "2", "5"]); // 逐段外壳
  assert.deepEqual(expandColumnRangeInput("1–3").labels, ["1", "2", "3"]); // 裸 en dash
  assert.deepEqual(expandColumnRangeInput("101-103").labels, ["101", "102", "103"]); // 非 1 起点连续展开
  assert.deepEqual(expandColumnRangeInput("01-03").labels, ["01", "02", "03"]); // 前导零保留
  assert.deepEqual(expandColumnRangeInput("A01-A03").labels, ["A01", "A02", "A03"]); // 文本前缀+前导零
  const aOnly = expandColumnRangeInput("A01,A03");
  assert.deepEqual(aOnly.labels, ["A01", "A03"]);
  assert.equal(aOnly.labels.includes("A02"), false); // 不连续不补号
  assert.deepEqual(expandColumnRangeInput("第1列,自定义-A").labels, ["1", "自定义-A"]); // 非数字字面原样
  assert.deepEqual(expandColumnRangeInput("A-01,A-03").labels, ["A-01", "A-03"]); // 含连字符的标签按字面保留
  assert.deepEqual(expandColumnRangeInput("A-01-A-03").labels, ["A-01", "A-02", "A-03"]);
  assert.deepEqual(expandColumnRangeInput("99-101").labels, ["99", "100", "101"]); // 跨位宽自然增长不额外补零
  assert.deepEqual(expandColumnRangeInput("2-2").labels, ["2"]);
});

test("AC1 诊断：反向/重复/重叠/空段/超限可定位；总输入与总展开上限守护", () => {
  const reverse = expandColumnRangeInput("1-2, 5-3");
  assert.equal(reverse.ok, false);
  assert.deepEqual(reverse.issues, [{ code: "range_reverse", segment: "5-3", from: "5", to: "3" }]);
  assert.deepEqual(reverse.labels, ["1", "2"]); // 反向段不展开、不倒序补造
  assert.deepEqual(expandColumnRangeInput("A03–A01").issues[0], { code: "range_reverse", segment: "A03–A01", from: "A03", to: "A01" });
  for (const mixed of ["A1-A03", "A01-A3"]) {
    const result = expandColumnRangeInput(mixed + ",A03");
    assert.deepEqual(result.labels, ["A03"]);
    assert.deepEqual(result.issues, [{ code: "range_padding", segment: mixed }]);
  }

  assert.deepEqual(expandColumnRangeInput("1-2,2").issues, [{ code: "range_overlap", segmentA: "1-2", segmentB: "2", labels: ["2"] }]);
  assert.deepEqual(expandColumnRangeInput("A01,A01").issues, [{ code: "range_duplicate", segment: "A01", labels: ["A01"] }]);
  assert.deepEqual(expandColumnRangeInput("101-103,102-104").issues, [{ code: "range_overlap", segmentA: "101-103", segmentB: "102-104", labels: ["102", "103"] }]);
  assert.deepEqual(expandColumnRangeInput("1,,2").issues, [{ code: "range_segment_empty", index: 1 }]);

  assert.equal(expandColumnRangeInput(`1-${MAX_COLUMN_RANGE_EXPANSION + 1}`).issues[0].code, "range_too_large");
  const tooLongInput = expandColumnRangeInput("1".repeat(MAX_RANGE_INPUT_LENGTH + 1));
  assert.equal(tooLongInput.ok, false);
  assert.equal(tooLongInput.issues[0].code, "range_input_too_long");
  // 多段各自合法但总展开超限：整体拒绝且可定位总量
  const eachOk = `1-${MAX_COLUMN_RANGE_EXPANSION},${MAX_COLUMN_RANGE_EXPANSION + 1}-${2 * MAX_COLUMN_RANGE_EXPANSION},${2 * MAX_COLUMN_RANGE_EXPANSION + 1}-${3 * MAX_COLUMN_RANGE_EXPANSION}`;
  assert.ok(expandColumnRangeInput(eachOk).issues.some((issue) => issue.code === "range_total_too_large"));
  assert.equal(expandColumnRangeInput(eachOk).ok, false);
});

test("AC1 建档：稳定 ID + 原样标签；同包件标签冲突定位到既有稳定 ID；其他包件不冲突", () => {
  const existing = [batch("col_1", "1"), batch("col_2", "101", { groupId: "g4" })];
  let seq = 10;
  const ok = planColumnBatches({
    packageId: pkg1, rangeInput: "2-3,5", existing,
    allocateId: () => ids.columnBatch(`col_${seq++}`),
    groupId: "g2", quotaScheme: { schemeId: ids.quotaScheme("qts_a"), version: 1 },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.batches.map((b) => b.label), ["2", "3", "5"]);
  assert.ok(ok.batches.every((b) => b.id.startsWith("col_") && b.packageId === pkg1));
  assert.ok(ok.batches.every((b) => b.groupId === "g2" && b.quotaSchemeId === "qts_a" && b.quotaSchemeVersion === 1));

  const conflict = planColumnBatches({ packageId: pkg1, rangeInput: "1-2", existing, allocateId: () => ids.columnBatch("col_x") });
  assert.equal(conflict.ok, false);
  assert.deepEqual(conflict.issues, [{ code: "column_label_conflict", label: "1", existingBatchId: "col_1" }]);
  assert.equal(planColumnBatches({ packageId: pkg2, rangeInput: "1", existing, allocateId: () => ids.columnBatch("col_y") }).ok, true); // 显示码按包件隔离

  // 新身份对全部包件的旧列批及本批次已分配的身份均须唯一。
  for (const packageId of [pkg1, pkg2])
    assert.throws(() => planColumnBatches({ packageId, rangeInput: "2", existing, allocateId: () => "col_1" }), { code: "column_id_duplicate" });
  assert.throws(() => planColumnBatches({ packageId: pkg1, rangeInput: "2,3", existing, allocateId: () => ids.columnBatch("col_dup") }), { code: "column_id_duplicate" });
});

const schemeA1 = { id: ids.quotaScheme("qts_a"), version: 1, items: [{ materialId: ids.material("mat_a1"), unitQuantity: "2" }, { materialId: ids.material("mat_a2"), unitQuantity: "0.5" }] };
const schemeA2 = { id: ids.quotaScheme("qts_a"), version: 2, items: [{ materialId: ids.material("mat_a1"), unitQuantity: "3" }] };
const schemeB1 = { id: ids.quotaScheme("qts_b"), version: 1, items: [{ materialId: ids.material("mat_a1"), unitQuantity: "5" }] };
const schemeZero = { id: ids.quotaScheme("qts_z"), version: 1, items: [{ materialId: ids.material("mat_a1"), unitQuantity: "0" }] };

test("AC2 编组手动维护：同编组不同定额得到不同建议；同方案不被编组改写；不存在的稳定 ID 报错", () => {
  const g4x = batch("col_11", "201", { groupId: "g4", quotaSchemeId: ids.quotaScheme("qts_a"), quotaSchemeVersion: 1 });
  const g4y = batch("col_12", "202", { groupId: "g4", quotaSchemeId: ids.quotaScheme("qts_b"), quotaSchemeVersion: 1 });
  const suggestions = expandQuotaSuggestions({ columnBatchIds: [g4x.id, g4y.id], batches: [g4x, g4y], schemes: [schemeA1, schemeB1] });
  assert.equal(suggestions[0].items.find((i) => i.materialId === "mat_a1").suggestedQuantity, "2");
  assert.equal(suggestions[1].items.find((i) => i.materialId === "mat_a1").suggestedQuantity, "5"); // 同编组不同定额 → 不同物料量
  const g8 = batch("col_13", "301", { groupId: "g8", quotaSchemeId: ids.quotaScheme("qts_a"), quotaSchemeVersion: 1 });
  const again = expandQuotaSuggestions({ columnBatchIds: [g8.id], batches: [g8, g4x], schemes: [schemeA1, schemeB1] });
  assert.equal(again[0].items.find((i) => i.materialId === "mat_a1").suggestedQuantity, "2"); // 编组不参与推导
  assert.throws(() => expandQuotaSuggestions({ columnBatchIds: [ids.columnBatch("col_none")], batches: [g4x], schemes: [schemeA1] }), { code: "column_batch_missing" });
});

test("AC2 固定版本：历史选用不漂移；版本缺失/重复目录显式报错；旧数据缺名称仍可读", () => {
  const pinned = batch("col_21", "401", { quotaSchemeId: ids.quotaScheme("qts_a"), quotaSchemeVersion: 1 });
  const fromV1 = expandQuotaSuggestions({ columnBatchIds: [pinned.id], batches: [pinned], schemes: [schemeA1, schemeA2] });
  assert.equal(fromV1[0].scheme.version, 1);
  assert.deepEqual(fromV1[0].items.map((i) => [i.materialId, i.suggestedQuantity]), [["mat_a1", "2"], ["mat_a2", "0.5"]]);
  assert.throws(() => expandQuotaSuggestions({ columnBatchIds: [pinned.id], batches: [pinned], schemes: [schemeA2] }), { code: "quota_version_missing" }); // 不静默换 v2
  assert.throws(() => expandQuotaSuggestions({ columnBatchIds: [pinned.id], batches: [pinned], schemes: [schemeA1, { ...schemeA1 }] }), { code: "quota_scheme_ambiguous" }); // 重复目录 (id,version)
  // 重复选中同一列批：不产生重复建议
  assert.throws(() => expandQuotaSuggestions({ columnBatchIds: [pinned.id, pinned.id], batches: [pinned], schemes: [schemeA1] }), { code: "column_batch_duplicate_selected" });
  // 方案内物料重复：拒绝（重复目录行不产生重复建议）
  const dupItems = { id: ids.quotaScheme("qts_d"), version: 1, items: [{ materialId: ids.material("mat_a1"), unitQuantity: "1" }, { materialId: ids.material("mat_a1"), unitQuantity: "2" }] };
  const dupBatch = batch("col_22", "402", { quotaSchemeId: ids.quotaScheme("qts_d"), quotaSchemeVersion: 1 });
  assert.throws(() => expandQuotaSuggestions({ columnBatchIds: [dupBatch.id], batches: [dupBatch], schemes: [dupItems] }), { code: "quota_item_duplicate" });
  // 旧数据缺省名称：读取可用（不推断、不阻断），命名校验在新边界
  assert.equal(validateQuotaScheme({ id: "qts_legacy", version: 1, items: [{ materialId: "mat_a1", unitQuantity: "1" }] }), undefined);
  const legacy = { id: ids.quotaScheme("qts_legacy"), version: 1, items: [{ materialId: ids.material("mat_a1"), unitQuantity: "1.5" }] };
  const legacyBatch = batch("col_23", "403", { quotaSchemeId: ids.quotaScheme("qts_legacy"), quotaSchemeVersion: 1 });
  assert.deepEqual(expandQuotaSuggestions({ columnBatchIds: [legacyBatch.id], batches: [legacyBatch], schemes: [legacy] })[0].items, [{ materialId: "mat_a1", suggestedQuantity: "1.5", basis: "scheme" }]);
});

test("AC2 缺定额与零定额不同；无定额时独立例外仍可用", () => {
  const unbound = batch("col_31", "501");
  const zero = batch("col_32", "502", { quotaSchemeId: ids.quotaScheme("qts_z"), quotaSchemeVersion: 1 });
  const [unboundView, zeroView] = expandQuotaSuggestions({ columnBatchIds: [unbound.id, zero.id], batches: [unbound, zero], schemes: [schemeZero] });
  assert.deepEqual([unboundView.scheme, unboundView.items.length], [null, 0]); // 缺定额：无建议
  assert.deepEqual(zeroView.items.map((i) => [i.materialId, i.suggestedQuantity]), [["mat_a1", "0"]]); // 显式零定额
  assert.deepEqual(aggregateQuotaSuggestions([unboundView, zeroView]), [{ materialId: "mat_a1", suggestedQuantity: "0" }]);
  assert.deepEqual(aggregateQuotaSuggestions([unboundView]), []); // 缺定额不产生 0

  // 无定额时独立例外仍成立（例外不因无方案被丢弃）
  const standalone = { id: "oe_std", obligationId: null, packageId: pkg1, columnBatchId: unbound.id, materialId: ids.material("mat_x"), unitQuantityOverride: "2", reason: "独立确认追加" };
  const withStandalone = expandQuotaSuggestions({ columnBatchIds: [unbound.id], batches: [unbound], schemes: [], exceptions: [standalone] });
  assert.deepEqual(withStandalone[0].scheme, null);
  assert.deepEqual(withStandalone[0].items, [{ materialId: "mat_x", suggestedQuantity: "2", basis: "exception" }]);
});

test("AC2 例外归属与冲突：同包件/正确列批才适用；重复冲突与错包件显式拒绝；不因新定额发布变化", () => {
  const pinned = batch("col_41", "601", { quotaSchemeId: ids.quotaScheme("qts_a"), quotaSchemeVersion: 1 });
  const exception = { id: "oe_1", obligationId: null, packageId: pkg1, columnBatchId: pinned.id, materialId: ids.material("mat_a1"), unitQuantityOverride: "4", reason: "设计变更单" };
  const base = { columnBatchIds: [pinned.id], batches: [pinned], schemes: [schemeA1, schemeA2], exceptions: [exception] };
  const withV1 = expandQuotaSuggestions(base);
  assert.deepEqual(withV1[0].items.map((i) => [i.materialId, i.suggestedQuantity, i.basis]), [["mat_a1", "4", "exception"], ["mat_a2", "0.5", "scheme"]]);
  assert.deepEqual(expandQuotaSuggestions({ ...base, schemes: [schemeA1] })[0].items, withV1[0].items); // v2 发布后例外依旧
  // 方案外追加例外仍只是建议
  const extra = { ...exception, id: "oe_2", materialId: ids.material("mat_new"), unitQuantityOverride: "1.5" };
  assert.deepEqual(expandQuotaSuggestions({ ...base, schemes: [schemeA1], exceptions: [extra] })[0].items.map((i) => [i.materialId, i.suggestedQuantity]), [["mat_a1", "2"], ["mat_a2", "0.5"], ["mat_new", "1.5"]]);

  // 错包件：显式拒绝，不静默套用
  const wrongPackage = { ...exception, id: "oe_3", packageId: pkg2 };
  assert.throws(() => expandQuotaSuggestions({ ...base, exceptions: [wrongPackage] }), { code: "exception_package_mismatch" });
  // 同 (列批,物料) 重复例外：显式拒绝，不静默覆盖已确认例外
  const conflicting = { ...exception, id: "oe_4", unitQuantityOverride: "9" };
  assert.throws(() => expandQuotaSuggestions({ ...base, exceptions: [exception, conflicting] }), { code: "exception_conflict" });
  // 例外量非法（未知格式/负数）拒绝；明确零合法
  assert.throws(() => expandQuotaSuggestions({ ...base, exceptions: [{ ...exception, unitQuantityOverride: "-1" }] }), { code: "decimal_negative" });
  assert.deepEqual(expandQuotaSuggestions({ ...base, exceptions: [{ ...exception, unitQuantityOverride: "0" }] })[0].items[0], { materialId: "mat_a1", suggestedQuantity: "0", basis: "exception" });
  // 指向其他列批的例外不误套到本次选中列
  const otherBatch = batch("col_42", "602");
  const forOther = { ...exception, id: "oe_5", columnBatchId: otherBatch.id };
  assert.deepEqual(expandQuotaSuggestions({ ...base, exceptions: [forOther] })[0].items.map((i) => i.basis), ["scheme", "scheme"]);
});

test("AC3 按列选取展开：多列建议按物料求和，仅供选择；不推定编组比例", () => {
  const c1 = batch("col_51", "701", { quotaSchemeId: ids.quotaScheme("qts_a"), quotaSchemeVersion: 1 });
  const c2 = batch("col_52", "702", { quotaSchemeId: ids.quotaScheme("qts_a"), quotaSchemeVersion: 1 });
  const suggestions = expandQuotaSuggestions({ columnBatchIds: [c1.id, c2.id], batches: [c1, c2], schemes: [schemeA1] });
  assert.deepEqual(aggregateQuotaSuggestions(suggestions), [
    { materialId: "mat_a1", suggestedQuantity: "4" },
    { materialId: "mat_a2", suggestedQuantity: "1" },
  ]);
});
