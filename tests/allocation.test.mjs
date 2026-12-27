import test from "node:test";
import assert from "node:assert/strict";
import { allocateSources, distributeInteger, validateSourceRef, validateSourceLineOwnership, validateAllocatableLine } from "../plugin/src/domain/allocation.ts";
import { buildComputedLine, registerActualInvoiceLine, validateDocumentLines } from "../plugin/src/domain/line.ts";
import { ids } from "../plugin/src/domain/ids.ts";

const line = { quantity: "10", netAmount: "10222", taxAmount: "0", grossAmount: "10222" };
// 真实行统一 ln_：来源角色由 kind + documentId 标识，不再有 dln_/aln_/iln_ 第二行实体。
const delivery = (n) => ({ kind: "delivery", documentId: `dlv_${n}`, lineId: `ln_d${n}` });
const application = (n) => ({ kind: "application", documentId: `app_${n}`, lineId: `ln_a${n}` });
const invoice = (n) => ({ kind: "invoice", documentId: `inv_${n}`, lineId: `ln_i${n}` });

function assertPerShareConsistency(result) {
  for (const a of result.allocations) assert.equal(BigInt(a.netAmount) + BigInt(a.taxAmount), BigInt(a.grossAmount), `每份一致 ${JSON.stringify(a)}`);
  const u = result.unallocated;
  assert.equal(BigInt(u.netAmount) + BigInt(u.taxAmount), BigInt(u.grossAmount), "残余一致");
}

function assertFieldTotals(result, expected) {
  for (const [field, total] of Object.entries(expected))
    assert.equal(result.allocations.reduce((acc, a) => acc + BigInt(a[field]), 0n) + BigInt(result.unallocated[field]), BigInt(total), `${field} 全额守恒`);
}

test("混合符号票面保留事实；归属反号时阻断，安全的整行与部分归属仍守恒", () => {
  const actual = registerActualInvoiceLine({
    id: ids.line("ln_mixed"), order: 1, materialId: ids.material("mat_a"),
    unit: "件", currency: "CNY", purpose: "normal",
    priceBasis: { versionId: null, sourceNote: null },
    quantity: "9", unitPrice: null, taxBasis: "exclusive", taxRate: null,
    netAmount: "5", taxAmount: "-4", grossAmount: "1",
  });
  const before = JSON.stringify(actual);
  const shares = ["5", "3", "1"].map((quantity, i) => ({ source: invoice(i + 1), quantity }));
  assert.throws(() => allocateSources(actual, shares), { code: "allocation_direction" });
  assert.equal(JSON.stringify(actual), before, "归属失败不能改写既存票面");
  assert.deepEqual(allocateSources(actual, []).unallocated, {
    quantity: "9", netAmount: "5", taxAmount: "-4", grossAmount: "1",
  });
  for (const chosen of [[{ source: invoice(1), quantity: "9" }], shares.slice(0, 2)]) {
    const result = allocateSources(actual, chosen);
    assertPerShareConsistency(result);
    assertFieldTotals(result, { netAmount: "5", taxAmount: "-4", grossAmount: "1" });
    for (const item of [...result.allocations, result.unallocated]) {
      assert.ok(BigInt(item.netAmount) >= 0n);
      assert.ok(BigInt(item.taxAmount) <= 0n);
      assert.ok(BigInt(item.grossAmount) >= 0n);
    }
  }
  assert.throws(() => allocateSources({ ...actual, netAmount: "-5", taxAmount: "4", grossAmount: "-1" }, shares), { code: "allocation_direction" });
});

test("AC3：一行分摊 2+8 来源仍总额 10222，各层守恒且每份净+税=总", () => {
  const result = allocateSources(line, [
    { source: delivery(1), quantity: "2" },
    { source: delivery(2), quantity: "8" },
  ]);
  assert.deepEqual(result.allocations.map((a) => a.grossAmount), ["2044", "8178"]);
  assert.equal(result.unallocated.grossAmount, "0");
  assert.equal(result.unallocated.quantity, "0");
  assertPerShareConsistency(result);
});

test("每份独立分摊会破坏净+税=总：净/税守恒分摊+派生总额保证每份一致且各字段守恒", () => {
  // qty2 净1 税1 总2 分两份 qty1：旧实现每字段独立会得 [净1,税1,总1] 的破级行。
  const result = allocateSources({ quantity: "2", netAmount: "1", taxAmount: "1", grossAmount: "2" }, [
    { source: invoice(1), quantity: "1" },
    { source: invoice(2), quantity: "1" },
  ]);
  assertPerShareConsistency(result);
  assertFieldTotals(result, { netAmount: "1", taxAmount: "1", grossAmount: "2" });
});

test("带税整行分摊：每份净+税=总且各字段总守恒", () => {
  const taxed = { quantity: "3", netAmount: "30000", taxAmount: "3900", grossAmount: "33900" };
  const result = allocateSources(taxed, [
    { source: invoice(1), quantity: "1" },
    { source: invoice(2), quantity: "1" },
    { source: invoice(3), quantity: "1" },
  ]);
  assert.deepEqual(result.allocations.map((a) => a.grossAmount), ["11300", "11300", "11300"]);
  assert.deepEqual(result.allocations.map((a) => a.netAmount), ["10000", "10000", "10000"]);
  assert.deepEqual(result.allocations.map((a) => a.taxAmount), ["1300", "1300", "1300"]);
  assertPerShareConsistency(result);
});

test("反例：qty9 净4 税1 总5 按 5/3/1 分摊不产生反号税额（总额由净+税派生）", () => {
  const result = allocateSources({ quantity: "9", netAmount: "4", taxAmount: "1", grossAmount: "5" }, [
    { source: invoice(1), quantity: "5" },
    { source: invoice(2), quantity: "3" },
    { source: invoice(3), quantity: "1" },
  ]);
  // 旧实现对总额独立取余得 [3,2,0]，税=总-净 出现 -1；新算法净/税各守恒、总额派生。
  assertPerShareConsistency(result);
  assertFieldTotals(result, { netAmount: "4", taxAmount: "1", grossAmount: "5" });
  for (const a of result.allocations) {
    assert.ok(BigInt(a.netAmount) >= 0n, `净额方向不被比例分配改变：${a.netAmount}`);
    assert.ok(BigInt(a.taxAmount) >= 0n, `税额不得反号：${a.taxAmount}`);
    assert.ok(BigInt(a.grossAmount) >= 0n, `总额方向不被比例分配改变：${a.grossAmount}`);
  }
});

test("部分分配返回明确未分配残余（含税时数量与金额都一致）", () => {
  const result = allocateSources(line, [
    { source: application(1), quantity: "2" },
    { source: application(2), quantity: "3" },
  ]);
  assert.deepEqual(result.allocations.map((a) => a.grossAmount), ["2044", "3067"]);
  assert.equal(result.unallocated.quantity, "5");
  assert.equal(result.unallocated.grossAmount, "5111");
  assertPerShareConsistency(result);
  assertFieldTotals(result, { netAmount: "10222", taxAmount: "0", grossAmount: "10222" });
  // 部分覆盖且带税：目标总额=目标净+目标税派生，残余同样满足净+税=总。
  const taxed = allocateSources({ quantity: "2", netAmount: "2", taxAmount: "1", grossAmount: "3" }, [
    { source: invoice(1), quantity: "1" },
  ]);
  assertPerShareConsistency(taxed);
  assertFieldTotals(taxed, { netAmount: "2", taxAmount: "1", grossAmount: "3" });
});

test("余数确定性：平手按稳定顺序", () => {
  const parts = distributeInteger(100n, [1n, 1n, 1n]);
  assert.equal(parts.reduce((a, b) => a + b, 0n), 100n);
  assert.deepEqual(parts, [34n, 33n, 33n]);
});

test("金额符号来自字段本身：折让行数量0金额为负仍可归属", () => {
  const discount = { quantity: "0", netAmount: "-500", taxAmount: "0", grossAmount: "-500" };
  const result = allocateSources(discount, [
    { source: invoice(1), quantity: "0", weight: 1 },
    { source: invoice(2), quantity: "0", weight: 1 },
  ]);
  assert.equal(result.mode, "explicitWeight");
  assert.deepEqual(result.allocations.map((a) => a.grossAmount), ["-250", "-250"]);
  assert.equal(result.allocations.every((a) => a.quantity === "0"), true); // 不造数量
  assert.equal(result.unallocated.grossAmount, "0");
  assertPerShareConsistency(result);
  // 零数量行不给权重 → 明确拒绝（不能除零/造数量）
  assert.throws(() => allocateSources(discount, [{ source: invoice(3), quantity: "0" }]), { code: "share_weight_required" });
  // 零数量行携带非零 share.quantity → 明确拒绝，不静默丢弃
  assert.throws(() => allocateSources(discount, [{ source: invoice(3), quantity: "5", weight: 1 }]), { code: "share_quantity_with_weight" });
});

test("无来源也先校验行合法性", () => {
  assert.throws(() => validateAllocatableLine({ quantity: "10", netAmount: "1", taxAmount: "1", grossAmount: "3" }), { code: "amount_inconsistent" });
  assert.throws(() => validateAllocatableLine({ quantity: "10", netAmount: "1.5", taxAmount: "0", grossAmount: "1.5" }), { code: "amount_format" });
  assert.throws(() => validateAllocatableLine({ quantity: "10", netAmount: `${10n ** 16n}`, taxAmount: "0", grossAmount: `${10n ** 16n}` }), { code: "amount_range" });
  const empty = allocateSources({ quantity: "5", netAmount: "100", taxAmount: "13", grossAmount: "113" }, []);
  assert.equal(empty.unallocated.grossAmount, "113");
});

test("超量分配、零份额、非法金额拒绝", () => {
  assert.throws(() => allocateSources(line, [{ source: delivery(9), quantity: "11" }]), { code: "share_exceeds_line" });
  assert.throws(() => allocateSources(line, [{ source: delivery(9), quantity: "0" }]), { code: "share_quantity_zero" });
  assert.throws(() => allocateSources({ ...line, netAmount: "1.5" }, [{ source: delivery(1), quantity: "2" }]), { code: "amount_format" });
});

test("红字负数量行：分摊带符号守恒，各字段方向与整行一致", () => {
  const red = { quantity: "-10", netAmount: "-10222", taxAmount: "0", grossAmount: "-10222" };
  const result = allocateSources(red, [
    { source: invoice(1), quantity: "-2" },
    { source: invoice(2), quantity: "-8" },
  ]);
  assert.deepEqual(result.allocations.map((a) => a.grossAmount), ["-2044", "-8178"]);
  assert.equal(result.allocations.reduce((acc, a) => acc + BigInt(a.grossAmount), 0n), -10222n);
  assertPerShareConsistency(result);
  assert.throws(() => allocateSources(red, [{ source: invoice(3), quantity: "2" }]), { code: "share_sign" });
  // 负红行带税：净/税各自取自身符号，不产生方向翻转。
  const taxedRed = allocateSources({ quantity: "-3", netAmount: "-30000", taxAmount: "-3900", grossAmount: "-33900" }, [
    { source: invoice(1), quantity: "-1" },
    { source: invoice(2), quantity: "-2" },
  ]);
  assertPerShareConsistency(taxedRed);
  assertFieldTotals(taxedRed, { netAmount: "-30000", taxAmount: "-3900", grossAmount: "-33900" });
  for (const a of taxedRed.allocations) {
    assert.ok(BigInt(a.netAmount) <= 0n && BigInt(a.taxAmount) <= 0n && BigInt(a.grossAmount) <= 0n, "负行各字段方向一致");
  }
});

test("来源是有界判别联合：typed FK 校验（行统一 ln_），合法类型通过", () => {
  // 未知 kind 拒绝
  assert.throws(() => validateSourceRef({ kind: "plan", planId: "p1" }), { code: "source_kind" });
  // 合法类型但单据 ID 前缀错误 → 拒绝（不只查非空）
  assert.throws(() => validateSourceRef({ kind: "delivery", documentId: "wrong_1", lineId: "ln_1" }), { code: "source_ref" });
  // 行 ID 必须是真实行统一前缀 ln_（dln_/iln_ 等第二行实体已废除）
  assert.throws(() => validateSourceRef({ kind: "delivery", documentId: "dlv_1", lineId: "dln_1" }), { code: "source_ref" });
  assert.throws(() => validateSourceRef({ kind: "invoice", documentId: "inv_1", lineId: "iln_1" }), { code: "source_ref" });
  assert.throws(() => validateSourceRef({ kind: "delivery", documentId: "dlv_1", lineId: "" }), { code: "source_ref" });
  // Goal 要求的合法来源类型：交付/申请/票据行（documentId+LineId）、计划项/指令行/列批/商业义务
  validateSourceRef({ kind: "delivery", documentId: "dlv_1", lineId: "ln_1" });
  validateSourceRef({ kind: "application", documentId: "app_1", lineId: "ln_2" });
  validateSourceRef({ kind: "invoice", documentId: "inv_1", lineId: "ln_3" });
  validateSourceRef({ kind: "planItem", planVersionId: "plv_1", planItemId: "pli_1" });
  validateSourceRef({ kind: "instructionLine", documentId: "ins_1", lineId: "ln_4" });
  validateSourceRef({ kind: "columnBatch", columnBatchId: "col_1" });
  validateSourceRef({ kind: "obligation", obligationId: "obl_1" });
  // 新类型真实参与分摊（合拆追溯场景）
  const traced = allocateSources(line, [
    { source: { kind: "planItem", planVersionId: "plv_1", planItemId: "pli_1" }, quantity: "2" },
    { source: { kind: "obligation", obligationId: "obl_1" }, quantity: "8" },
  ]);
  assert.equal(traced.allocations.length, 2);
  assertPerShareConsistency(traced);
});

test("来源行归属闭合：真实构造行→单据→分配引用；存在但属另一单据的行被拒绝", () => {
  // 完整正例：用真实构造器建行（ln_），组成单据行集合，再以来源引用该行并分摊。
  const base = {
    id: ids.line("ln_d1"),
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
  const delivered = buildComputedLine(base);
  const delivered2 = buildComputedLine({ ...base, id: ids.line("ln_d2"), order: 2 });
  validateDocumentLines([delivered, delivered2]);
  const documents = [
    { kind: "delivery", documentId: "dlv_1", lineIds: [delivered.id, delivered2.id] },
    { kind: "delivery", documentId: "dlv_2", lineIds: [ids.line("ln_other")] },
    { kind: "instruction", documentId: "ins_1", lineIds: [ids.line("ln_i1")] },
  ];
  validateSourceLineOwnership({ kind: "delivery", documentId: "dlv_1", lineId: delivered.id }, documents);
  const result = allocateSources(
    { quantity: delivered.quantity, netAmount: delivered.netAmount, taxAmount: delivered.taxAmount, grossAmount: delivered.grossAmount },
    [
      { source: { kind: "delivery", documentId: "dlv_1", lineId: delivered.id }, quantity: "2" },
      { source: { kind: "delivery", documentId: "dlv_1", lineId: delivered2.id }, quantity: "8" },
    ],
  );
  assertPerShareConsistency(result);
  // 错配：行存在但属于另一单据（dlv_2），不是只查前缀
  assert.throws(
    () => validateSourceLineOwnership({ kind: "delivery", documentId: "dlv_1", lineId: "ln_other" }, documents),
    { code: "source_line_not_in_document" },
  );
  // 单据不存在
  assert.throws(
    () => validateSourceLineOwnership({ kind: "delivery", documentId: "dlv_x", lineId: delivered.id }, documents),
    { code: "source_document_missing" },
  );
  // 指令行同类关系闭合
  validateSourceLineOwnership({ kind: "instructionLine", documentId: "ins_1", lineId: "ln_i1" }, documents);
  assert.throws(
    () => validateSourceLineOwnership({ kind: "instructionLine", documentId: "ins_1", lineId: delivered.id }, documents),
    { code: "source_line_not_in_document" },
  );
  // 非行来源（列批/义务/计划项）不做单据归属校验
  validateSourceLineOwnership({ kind: "columnBatch", columnBatchId: "col_1" }, documents);
});
