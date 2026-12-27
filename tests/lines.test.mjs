import test from "node:test";
import assert from "node:assert/strict";
import { buildComputedLine, mergeCompatibility, mergeLinesDraft, registerActualInvoiceLine, registerPendingPriceLine, splitLineDraft, validateLineCommon, validateDocumentLines } from "../plugin/src/domain/line.ts";
import { allocateSources } from "../plugin/src/domain/allocation.ts";
import { ids } from "../plugin/src/domain/ids.ts";

const base = {
  id: ids.line("ln_1"),
  order: 1,
  materialId: ids.material("mat_a"),
  unit: "件",
  currency: "CNY",
  purpose: "normal",
  priceBasis: { versionId: ids.priceVersion("pxv_v1"), sourceNote: "合同附件一" },
  quantity: "10",
  unitPrice: "10.2215",
  taxBasis: "exclusive",
  taxRate: "0",
};

test("AC3：一行 10222 分；两行 2044+8177=10221 分", () => {
  const one = buildComputedLine({ ...base });
  assert.deepEqual([one.netAmount, one.grossAmount], ["10222", "10222"]);
  const two = buildComputedLine({ ...base, id: ids.line("ln_2"), quantity: "2" });
  const eight = buildComputedLine({ ...base, id: ids.line("ln_3"), quantity: "8" });
  assert.deepEqual([two.grossAmount, eight.grossAmount], ["2044", "8177"]);
  assert.equal(BigInt(two.grossAmount) + BigInt(eight.grossAmount), 10221n);
});

test("实际票据行金额是外部事实：只校验一致，不重算覆盖", () => {
  const actual = registerActualInvoiceLine({ ...base, unitPrice: null, netAmount: "10215", taxAmount: "0", grossAmount: "10215" });
  assert.equal(actual.unitPrice, null);
  assert.equal(actual.grossAmount, "10215"); // 不等于按 10.2215 重算的 10222
  assert.throws(() => registerActualInvoiceLine({ ...base, netAmount: "100", taxAmount: "5", grossAmount: "104" }), { code: "amount_inconsistent" });
});

test("null 单价 ≠ 免费 0：未知不转 0", () => {
  assert.throws(() => buildComputedLine({ ...base, unitPrice: null }), { code: "unit_price_unknown" });
  const free = buildComputedLine({ ...base, unitPrice: "0" });
  assert.equal(free.netAmount, "0");
  const unknown = registerActualInvoiceLine({ ...base, unitPrice: null, netAmount: "500", taxAmount: "0", grossAmount: "500" });
  assert.equal(unknown.unitPrice, null);
  assert.notEqual(unknown.unitPrice, "0");
});

test("合并不兼容给出原因且不改原行（含计算类别差异）", () => {
  const a = buildComputedLine({ ...base });
  const b = buildComputedLine({ ...base, id: ids.line("ln_b"), unit: "千克" });
  const c = buildComputedLine({ ...base, id: ids.line("ln_c"), purpose: "gift" });
  const d = buildComputedLine({ ...base, id: ids.line("ln_d"), unitPrice: "10.5000", priceBasis: { versionId: ids.priceVersion("pxv_v2"), sourceNote: null } });
  const pending = registerPendingPriceLine({ ...base, id: ids.line("ln_p"), order: 4 });
  const check = mergeCompatibility([a, b, c, d, pending]);
  assert.equal(check.ok, false);
  const codes = check.reasons.map((r) => r.code);
  for (const code of ["unit_differs", "purpose_differs", "price_version_differs", "unit_price_differs", "calculation_differs"])
    assert.ok(codes.includes(code), code);
  // 原行不被修改
  assert.equal(a.unit, "件");
  assert.equal(b.quantity, "10");
  assert.equal(c.purpose, "gift");
});

test("兼容合并生成草稿并显式报告重算差额", () => {
  const a = buildComputedLine({ ...base, id: ids.line("ln_a"), quantity: "2" });
  const b = buildComputedLine({ ...base, id: ids.line("ln_b"), quantity: "8", order: 2 });
  const draft = mergeLinesDraft([a, b], ids.line("ln_merged"));
  assert.equal(draft.line.quantity, "10");
  assert.equal(draft.line.grossAmount, "10222"); // 合并为一行后按整行重算
  assert.equal(draft.recomputeDelta.gross, 1n); // 10221 → 10222，差额 +1 分必须呈现
  // 原行不变
  assert.equal(a.grossAmount, "2044");
  assert.equal(b.grossAmount, "8177");
});

test("拆分：数量精确求和，逐行重算并报告总差额；实际票据行禁止重算拆分", () => {
  const one = buildComputedLine({ ...base, quantity: "10" });
  const draft = splitLineDraft(one, ["2", "8"], [ids.line("ln_s1"), ids.line("ln_s2")]);
  assert.deepEqual(draft.lines.map((l) => l.grossAmount), ["2044", "8177"]);
  assert.equal(draft.totalDelta.gross, -1n); // 10222 → 10221 结构差异显式化
  assert.throws(() => splitLineDraft(one, ["2", "7"], [ids.line("ln_s1"), ids.line("ln_s2")]), { code: "split_quantity_mismatch" });
  const actual = registerActualInvoiceLine({ ...base, unitPrice: null, netAmount: "10215", taxAmount: "0", grossAmount: "10215" });
  assert.throws(() => splitLineDraft(actual, ["5", "5"], [ids.line("ln_a1"), ids.line("ln_a2")]), { code: "actual_immutable" });
  assert.throws(() => mergeLinesDraft([actual, actual], ids.line("ln_m")), { code: "actual_immutable" });
});

test("显式拆分拒绝混号/零份额/重复 ID/零行等伪事实输入；原行不变", () => {
  const one = buildComputedLine({ ...base, quantity: "10" });
  const snapshot = JSON.stringify(one);
  // 混号：-1 + 11 数量和仍为 10，但会造出负量正钱的伪事实行
  assert.throws(() => splitLineDraft(one, ["-1", "11"], [ids.line("ln_s1"), ids.line("ln_s2")]), { code: "split_part_sign" });
  // 零份额：数量 0 金额非 0 是伪事实；金额归属用来源分配
  assert.throws(() => splitLineDraft(one, ["0", "10"], [ids.line("ln_s1"), ids.line("ln_s2")]), { code: "split_part_zero" });
  // 重复 ID：同一行出现两份伪事实
  assert.throws(() => splitLineDraft(one, ["2", "8"], [ids.line("ln_dup"), ids.line("ln_dup")]), { code: "split_ids_duplicate" });
  // 零数量行不可拆
  const zeroLine = buildComputedLine({ ...base, quantity: "0" });
  assert.throws(() => splitLineDraft(zeroLine, ["0", "0"], [ids.line("ln_z1"), ids.line("ln_z2")]), { code: "split_zero_line" });
  // 负红行可同号拆分（正单价×负数量 = 负金额）
  const red = buildComputedLine({ ...base, quantity: "-10" });
  const redSplit = splitLineDraft(red, ["-2", "-8"], [ids.line("ln_r1"), ids.line("ln_r2")]);
  assert.equal(redSplit.lines.every((l) => BigInt(l.quantity) < 0n), true);
  assert.equal(JSON.stringify(one), snapshot); // 拒绝输入不改变原行
});

test("实际票面行不可算法重构：无守恒拆分 API，来源分配不改票面事实", async () => {
  const lineModule = await import("../plugin/src/domain/line.ts");
  assert.equal("splitActualInvoiceLineConserving" in lineModule, false, "实际票面重构 API 已删除：票面行不得凭算法拆成新事实");
  const actual = registerActualInvoiceLine({ ...base, unitPrice: null, netAmount: "10000", taxAmount: "1300", grossAmount: "11300", quantity: "10" });
  const snapshot = JSON.stringify(actual);
  // 重算拆分/合并均拒绝（票面金额是外部事实）
  assert.throws(() => splitLineDraft(actual, ["2", "8"], [ids.line("ln_x1"), ids.line("ln_x2")]), { code: "actual_immutable" });
  assert.throws(() => mergeLinesDraft([actual, actual], ids.line("ln_xm")), { code: "actual_immutable" });
  // 来源分配只读整行金额做归属，不改变实际票面行本身
  const result = allocateSources(
    { quantity: actual.quantity, netAmount: actual.netAmount, taxAmount: actual.taxAmount, grossAmount: actual.grossAmount },
    [
      { source: { kind: "invoice", documentId: "inv_1", lineId: "ln_src1" }, quantity: "2" },
      { source: { kind: "invoice", documentId: "inv_1", lineId: "ln_src2" }, quantity: "8" },
    ],
  );
  assert.equal(result.allocations.reduce((acc, a) => acc + BigInt(a.grossAmount), 0n), 11300n);
  for (const a of result.allocations) assert.equal(BigInt(a.netAmount) + BigInt(a.taxAmount), BigInt(a.grossAmount));
  assert.equal(JSON.stringify(actual), snapshot, "分配后实际票面行保持不变");
  assert.equal(actual.grossAmount, "11300"); // 仍是登记的外部事实
});

test("税率范围 0 ≤ rate < 1：上界 1 及以上拒绝，0 与合法小数通过，未知 null 不转 0", () => {
  // 2 不再被接受（旧实现只查非负精度，gross 会算成 3×净）
  assert.throws(() => buildComputedLine({ ...base, taxRate: "2", unitPrice: "100", quantity: "100" }), { code: "tax_rate_range" });
  assert.throws(() => buildComputedLine({ ...base, taxRate: "1", unitPrice: "100", quantity: "100" }), { code: "tax_rate_range" });
  assert.throws(() => registerActualInvoiceLine({ ...base, unitPrice: null, netAmount: "100", taxAmount: "300", grossAmount: "400", taxRate: "2" }), { code: "tax_rate_range" });
  // 0（免税）与合法小数通过；null=未知，不转 0
  assert.equal(buildComputedLine({ ...base, taxRate: "0" }).taxAmount, "0");
  const taxed = buildComputedLine({ ...base, taxRate: "0.13", unitPrice: "100", quantity: "1" });
  assert.equal(taxed.netAmount, "10000");
  assert.equal(taxed.taxAmount, "1300");
  assert.equal(registerPendingPriceLine({ ...base, taxRate: null }).taxRate, null);
});

test("行计算类别：computed/pendingPrice/actual 判别；未知价格非票据行保留未知金额", () => {
  const pending = registerPendingPriceLine({ ...base });
  assert.equal(pending.calculation, "pendingPrice");
  assert.equal(pending.unitPrice, null);
  assert.equal(pending.netAmount, null); // 不被迫 0
  assert.equal(pending.grossAmount, null);
  assert.equal(pending.id, "ln_1");
  // 伪造金额的 pendingPrice 拒绝
  assert.throws(() => validateLineCommon({ ...pending, netAmount: "0", taxAmount: "0", grossAmount: "0" }, true), { code: "pending_price" });
  // computed 行不能没有单价/金额
  assert.throws(() => buildComputedLine({ ...base, unitPrice: null }), { code: "unit_price_unknown" });
  const computed = buildComputedLine({ ...base });
  assert.equal(computed.calculation, "computed");
  const actual = registerActualInvoiceLine({ ...base, unitPrice: null, netAmount: "1", taxAmount: "0", grossAmount: "1" });
  assert.equal(actual.calculation, "actual");
  assert.throws(() => validateLineCommon({ ...computed, calculation: "bogus" }, true), { code: "line_calculation" });
});

test("单据行集合：ID 唯一、order 连续 1..n、非法用途/币种拒绝", () => {
  const l1 = buildComputedLine({ ...base, order: 1 });
  const l2 = buildComputedLine({ ...base, id: ids.line("ln_2"), order: 2 });
  validateDocumentLines([l1, l2]);
  assert.throws(() => validateDocumentLines([l1, l1]), { code: "line_id_duplicate" });
  assert.throws(() => validateDocumentLines([l1, { ...l2, order: 1 }]), { code: "line_order" });
  assert.throws(() => validateDocumentLines([{ ...l1, purpose: "mystery" }]), { code: "line_purpose" });
  assert.throws(() => validateDocumentLines([{ ...l1, currency: "XXX" }]), { code: "currency_unknown" });
});

test("行校验：顺序/金额范围/数量精度", () => {
  assert.throws(() => buildComputedLine({ ...base, order: 0 }), { code: "line_order" });
  assert.throws(() => buildComputedLine({ ...base, quantity: "1.0001" }), { code: "decimal_scale" });
  assert.throws(() => buildComputedLine({ ...base, unitPrice: "10.22151" }), { code: "decimal_scale" });
});
