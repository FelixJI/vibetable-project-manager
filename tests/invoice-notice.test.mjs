import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { buildInvoiceNoticeDataset } from "../plugin/src/domain/invoice-notice.ts";
import { ids } from "../plugin/src/domain/ids.ts";

const corpusDir = join(fileURLToPath(new URL("../fixtures/corpus/", import.meta.url)));
const t01 = JSON.parse(readFileSync(join(corpusDir, "t01.json"), "utf8"));

/** T01 合成行 → 通知单快照（rate 0：net=gross、tax=0，与语料 expectedGrossMinor 一致）。 */
function t01Source(row, order, over = {}) {
  const computed = row.unitPrice !== null;
  const amounts = computed
    ? { netAmount: row.expectedGrossMinor, taxAmount: "0", grossAmount: row.expectedGrossMinor }
    : { netAmount: null, taxAmount: null, grossAmount: null };
  return {
    id: ids.line(row.lineId),
    order,
    calculation: computed ? "computed" : "pendingPrice",
    materialName: `物料${row.materialId}`,
    customerMaterialCode: row.customerMaterialCode,
    unit: row.unit,
    currency: row.currency,
    quantity: row.quantity,
    unitPrice: row.unitPrice,
    taxBasis: row.taxBasis,
    taxRate: row.taxRate,
    ...amounts,
    ...over,
  };
}

/** 通用快照行：数量 1 × 无税单价 10 @13% = 净 1000 / 税 130 / 总 1130（分）。 */
const src = (over = {}) => ({
  id: ids.line("ln_ntc_1"),
  order: 1,
  calculation: "computed",
  materialName: "物料A",
  customerMaterialCode: "CUST-A-01",
  unit: "件",
  currency: "CNY",
  quantity: "1",
  unitPrice: "10",
  taxBasis: "exclusive",
  taxRate: "0.13",
  netAmount: "1000",
  taxAmount: "130",
  grossAmount: "1130",
  ...over,
});

/** 含税行同类项：11.3(含税) @13% 数量 1 = 1000/130/1130。 */
const inclSibling = src({ id: ids.line("ln_ntc_2"), order: 2, unitPrice: "11.3", taxBasis: "inclusive" });

test("AC6 半分差：A10 一行 10222 ≠ A2+A8 两行 2044+8177=10221；合计只逐行相加", () => {
  const a10 = buildInvoiceNoticeDataset([t01Source(t01.syntheticRows[0], 1)]);
  const a2a8 = buildInvoiceNoticeDataset([t01Source(t01.syntheticRows[1], 1), t01Source(t01.syntheticRows[2], 2)]);
  assert.equal(a10.totals.grossAmount, "10222");
  assert.equal(a2a8.totals.grossAmount, "10221"); // 不是合并成数量 10 后重算的 10222
  assert.deepEqual(a2a8.rows.map((row) => row.grossAmount), ["2044", "8177"]); // 每行独立舍入保留
  assert.notEqual(a2a8.totals.grossAmount, a10.totals.grossAmount);
  assert.equal(a2a8.taxBasis, "inclusive"); // 10.2215 无税单价非零小数触发整单含税
  assert.equal(a2a8.draft, false);
  assert.equal(a2a8.currency, "CNY");
});

test("AC6 整单口径：mixed 统一 inclusive；10.0000 不触发；全 exclusive 整价 exclusive；空单 draft", () => {
  const exInteger = { unitPrice: "10.0000", taxRate: "0", netAmount: "1000", taxAmount: "0", grossAmount: "1000" };
  const mixed = buildInvoiceNoticeDataset([src(exInteger), inclSibling]);
  assert.equal(mixed.taxBasis, "inclusive"); // 混合口径统一 inclusive，避免单据混口径
  assert.equal(mixed.rows[0].displayUnitPrice, "10"); // 10.0000 × (1+0) 精确换算
  assert.equal(mixed.rows[0].displayUnitPriceSource, "exactConverted");
  assert.equal(mixed.rows[1].displayUnitPrice, "11.3");
  assert.equal(mixed.rows[1].displayUnitPriceSource, "original");
  assert.equal(mixed.amountTitle, "金额（价税合计）");
  // 10.0000 归一化后无小数部分：单独成单不触发
  const noTrigger = buildInvoiceNoticeDataset([src(exInteger)]);
  assert.equal(noTrigger.taxBasis, "exclusive");
  assert.equal(noTrigger.rows[0].displayUnitPrice, "10.0000"); // 原样保留
  assert.equal(noTrigger.rows[0].displayUnitPriceSource, "original");
  assert.equal(noTrigger.priceTitle, "单价（无税）");
  const allExclusive = buildInvoiceNoticeDataset([src(), src({ id: ids.line("ln_ntc_2"), order: 2 })]);
  assert.equal(allExclusive.taxBasis, "exclusive");
  assert.deepEqual([allExclusive.totals.netAmount, allExclusive.totals.taxAmount, allExclusive.totals.grossAmount], ["2000", "260", "2260"]);
  const allInclusive = buildInvoiceNoticeDataset([src({ unitPrice: "11.3", taxBasis: "inclusive" })]);
  assert.equal(allInclusive.taxBasis, "inclusive");
  const empty = buildInvoiceNoticeDataset([]);
  assert.equal(empty.taxBasis, null);
  assert.equal(empty.priceTitle, null);
  assert.equal(empty.currency, null);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.totals.grossAmount, null);
  assert.equal(empty.draft, true); // 空单是草稿
});

test("AC6 免费价的尾零不切换整数价通知口径，也不制造舍入差异草稿", () => {
  const paid = src({ quantity: "0.014", unitPrice: "1", netAmount: "1", taxAmount: "0", grossAmount: "1" });
  for (const price of ["0", "0.0", "0.00", "0.0000"]) {
    const free = src({ id: ids.line("ln_free"), order: 2, unitPrice: price, netAmount: "0", taxAmount: "0", grossAmount: "0" });
    const result = buildInvoiceNoticeDataset([paid, free]);
    assert.equal(result.taxBasis, "exclusive");
    assert.equal(result.draft, false);
    assert.deepEqual(result.rows.map(row => row.displayUnitPrice), ["1", price]);
    assert.deepEqual(result.rows.map(row => row.displayUnitPriceSource), ["original", "original"]);
    assert.deepEqual(result.totals, { netAmount: "1", taxAmount: "0", grossAmount: "1" });
  }
});

test("AC6 规格型号=已确认客户物料编码；缺码为 null 不猜内部 spec，逐行缺项 + 整单 draft", () => {
  const missing = buildInvoiceNoticeDataset([src({ customerMaterialCode: null })]);
  assert.equal(missing.rows[0].spec, null);
  assert.ok(missing.rows[0].issues.some((issue) => issue.code === "customer_code_missing"));
  assert.equal(missing.draft, true);
  const present = buildInvoiceNoticeDataset([src()]);
  assert.equal(present.rows[0].spec, "CUST-A-01");
  assert.equal(present.rows[0].issues.length, 0);
  assert.equal(present.draft, false);
  // T01 第 4 行（mat_b）：缺码 + 未知价格，金额保持 null
  const row4 = buildInvoiceNoticeDataset([t01Source(t01.syntheticRows[3], 1)]);
  const codes = row4.rows[0].issues.map((issue) => issue.code);
  for (const code of ["customer_code_missing", "unit_price_missing", "amounts_unknown"]) assert.ok(codes.includes(code), code);
  assert.equal(row4.rows[0].netAmount, null); // null 不是 0
});

test("AC6 未知税率/价格 vs 显式 0：null 是缺项 draft，0 是明确值不缺项", () => {
  const unknownRate = buildInvoiceNoticeDataset([src({ taxRate: null })]);
  assert.equal(unknownRate.rows[0].taxRate, null);
  assert.ok(unknownRate.rows[0].issues.some((issue) => issue.code === "tax_rate_missing"));
  assert.equal(unknownRate.draft, true);
  // 税率 0（免税）与单价 0（免费）是明确值
  const zeroRate = buildInvoiceNoticeDataset([src({ taxRate: "0", netAmount: "1000", taxAmount: "0", grossAmount: "1000" })]);
  assert.equal(zeroRate.rows[0].issues.some((issue) => issue.code === "tax_rate_missing"), false);
  assert.equal(zeroRate.draft, false);
  const free = buildInvoiceNoticeDataset([src({ unitPrice: "0", taxRate: "0", netAmount: "0", taxAmount: "0", grossAmount: "0" })]);
  assert.equal(free.rows[0].unitPrice, "0");
  assert.equal(free.rows[0].issues.some((issue) => issue.code === "unit_price_missing"), false);
  assert.deepEqual([free.rows[0].netAmount, free.rows[0].taxAmount, free.rows[0].grossAmount], ["0", "0", "0"]);
  assert.equal(free.draft, false);
  // 未知价格：金额保持 null 不伪造，也不得连累把已知行凑成部分合计
  const pending = buildInvoiceNoticeDataset([
    src({ id: ids.line("ln_ntc_2"), order: 2 }),
    src({ id: ids.line("ln_ntc_p"), order: 1, calculation: "pendingPrice", unitPrice: null, netAmount: null, taxAmount: null, grossAmount: null }),
  ]);
  const pendingRow = pending.rows[0]; // order 1 在前
  assert.equal(pendingRow.unitPrice, null);
  assert.equal(pendingRow.netAmount, null);
  assert.ok(pendingRow.issues.some((issue) => issue.code === "unit_price_missing"));
  assert.equal(pending.totals.netAmount, null); // 任一行未知 → 整单合计 null
  assert.equal(pending.totals.grossAmount, null);
  assert.equal(pending.draft, true);
});

test("AC6 含税展示价换算：精确可换算且金额一致才展示；超 4 位/金额分差不推造", () => {
  // 混合口径下 exclusive 10 × 1.13 = 11.3 精确，重算净/税/总与快照一致
  const exact = buildInvoiceNoticeDataset([src(), inclSibling]);
  assert.equal(exact.taxBasis, "inclusive");
  assert.equal(exact.rows[0].displayUnitPrice, "11.3");
  assert.equal(exact.rows[0].displayUnitPriceSource, "exactConverted");
  // 10.2215 × 1.13 = 11.550295 超出 4 位单价精度：不四舍五入推造（q10 快照自洽：10×10.2215@0.13 = 10222/1329/11551）
  const overPrecision = buildInvoiceNoticeDataset([src({ quantity: "10", unitPrice: "10.2215", taxRate: "0.13", netAmount: "10222", taxAmount: "1329", grossAmount: "11551" })]);
  assert.equal(overPrecision.taxBasis, "inclusive"); // 自触发整单含税
  assert.equal(overPrecision.rows[0].displayUnitPrice, null);
  assert.equal(overPrecision.rows[0].displayUnitPriceSource, null);
  assert.ok(overPrecision.rows[0].issues.some((issue) => issue.code === "inclusive_price_unproven"));
  assert.equal(overPrecision.draft, true);
  assert.equal(overPrecision.rows[0].unitPrice, "10.2215"); // 原价原样保留
  assert.deepEqual([overPrecision.rows[0].netAmount, overPrecision.rows[0].taxAmount, overPrecision.rows[0].grossAmount], ["10222", "1329", "11551"]); // 金额不被覆盖
  // 0.125 × 1.2 = 0.15 精确可表示，但按含税价重算 gross=15 ≠ 快照 16：不允许换算
  const exactPriceWrongAmounts = buildInvoiceNoticeDataset([src({ unitPrice: "0.125", taxRate: "0.2", netAmount: "13", taxAmount: "3", grossAmount: "16" })]);
  assert.equal(exactPriceWrongAmounts.rows[0].displayUnitPrice, null);
  assert.ok(exactPriceWrongAmounts.rows[0].issues.some((issue) => issue.code === "inclusive_price_unproven"));
  // 税率未知：无依据换算
  const noRate = buildInvoiceNoticeDataset([src({ unitPrice: "10.22", taxRate: null })]);
  assert.equal(noRate.rows[0].displayUnitPrice, null);
  const noRateCodes = noRate.rows[0].issues.map((issue) => issue.code);
  assert.ok(noRateCodes.includes("tax_rate_missing"));
  assert.ok(noRateCodes.includes("inclusive_price_unproven"));
});

test("AC6 已确认含税价优先于换算；与快照金额/原行冲突时保留确认值并标 draft 差异，不静默重算", () => {
  const confirmed = buildInvoiceNoticeDataset([src({ inclusiveUnitPrice: "11.3" }), inclSibling]);
  assert.equal(confirmed.rows[0].displayUnitPrice, "11.3");
  assert.equal(confirmed.rows[0].displayUnitPriceSource, "confirmedInclusive"); // 显式确认优先于换算路径
  assert.equal(confirmed.rows[0].issues.length, 0);
  assert.equal(confirmed.draft, false);
  // 11.29 重算总额 1129 ≠ 快照 1130：冲突 → draft 差异，金额不被重算覆盖
  const conflicting = buildInvoiceNoticeDataset([src({ inclusiveUnitPrice: "11.29" }), inclSibling]);
  assert.equal(conflicting.rows[0].displayUnitPrice, "11.29"); // 保留已确认值供人工核对
  assert.equal(conflicting.rows[0].displayUnitPriceSource, "confirmedInclusive");
  assert.ok(conflicting.rows[0].issues.some((issue) => issue.code === "inclusive_price_conflict"));
  assert.deepEqual([conflicting.rows[0].netAmount, conflicting.rows[0].taxAmount, conflicting.rows[0].grossAmount], ["1000", "130", "1130"]);
  assert.equal(conflicting.draft, true);
  // 原行已 inclusive：确认价与原行含税单价不一致 → draft 差异
  const inclusiveConflict = buildInvoiceNoticeDataset([src({ unitPrice: "11.3", taxBasis: "inclusive", inclusiveUnitPrice: "11.5" })]);
  assert.equal(inclusiveConflict.rows[0].displayUnitPrice, "11.3"); // 原行口径价仍是权威
  assert.equal(inclusiveConflict.rows[0].displayUnitPriceSource, "original");
  assert.ok(inclusiveConflict.rows[0].issues.some((issue) => issue.code === "inclusive_price_conflict"));
  assert.equal(inclusiveConflict.draft, true);
});

test("AC6 多行金额逐行相加、行序稳定、输入快照不被改写", () => {
  const input = [t01Source(t01.syntheticRows[2], 3), t01Source(t01.syntheticRows[0], 1), t01Source(t01.syntheticRows[1], 2)];
  const snapshot = JSON.stringify(input);
  const dataset = buildInvoiceNoticeDataset(input);
  assert.deepEqual(dataset.rows.map((row) => row.order), [1, 2, 3]); // 按 order 稳定输出
  assert.deepEqual(dataset.rows.map((row) => row.id), [ids.line("ln_t01_1"), ids.line("ln_t01_2"), ids.line("ln_t01_3")]);
  assert.deepEqual(dataset.rows.map((row) => row.grossAmount), ["10222", "2044", "8177"]); // 各行金额保留
  assert.equal(dataset.totals.netAmount, "20443"); // 10222+2044+8177 逐行相加，绝不按总量×价重算
  assert.equal(dataset.totals.taxAmount, "0");
  assert.equal(dataset.totals.grossAmount, "20443");
  assert.equal(JSON.stringify(input), snapshot); // 输入不变
  // 加入未知金额行（T01 第 4 行）：合计整体 null，部分合计不当正式总额
  const withPending = buildInvoiceNoticeDataset([...input, t01Source(t01.syntheticRows[3], 4)]);
  assert.equal(withPending.totals.netAmount, null);
  assert.equal(withPending.totals.grossAmount, null);
  assert.equal(withPending.draft, true);
});

test("AC6 整改回归：小数展示价补零正确（0.01/0.0125）；已知价缺税率/缺金额是草稿；快照金额与单价不一致标差异不覆盖", () => {
  // 旧实现手工拼小数未补零：0.01 会错成 0.1、0.0125 错成 0.5
  const one = buildInvoiceNoticeDataset([src({ id: ids.line("ln_probe_1"), unitPrice: "0.01", taxRate: "0", netAmount: "1", taxAmount: "0", grossAmount: "1" })]);
  assert.equal(one.rows[0].displayUnitPrice, "0.01");
  assert.equal(one.rows[0].displayUnitPriceSource, "exactConverted");
  assert.equal(one.draft, false);
  const small = buildInvoiceNoticeDataset([src({ id: ids.line("ln_probe_2"), unitPrice: "0.0125", taxRate: "0", netAmount: "1", taxAmount: "0", grossAmount: "1" })]);
  assert.equal(small.rows[0].displayUnitPrice, "0.0125");
  assert.equal(small.draft, false);
  // 已知价格、税率未知、金额未确认：合法通知草稿；价格保留不被强改成 null
  const waitingRate = buildInvoiceNoticeDataset([src({ id: ids.line("ln_probe_3"), taxRate: null, netAmount: null, taxAmount: null, grossAmount: null })]);
  assert.equal(waitingRate.rows[0].unitPrice, "10");
  const waitingCodes = waitingRate.rows[0].issues.map((issue) => issue.code);
  assert.ok(waitingCodes.includes("tax_rate_missing"));
  assert.ok(waitingCodes.includes("amounts_unknown"));
  assert.equal(waitingRate.totals.grossAmount, null);
  assert.equal(waitingRate.draft, true);
  const waitingPrice = buildInvoiceNoticeDataset([src({ unitPrice: null })]);
  assert.equal(waitingPrice.rows[0].unitPrice, null);
  assert.equal(waitingPrice.totals.grossAmount, "1130");
  assert.ok(waitingPrice.rows[0].issues.some(issue => issue.code === "unit_price_missing"));
  assert.equal(waitingPrice.draft, true);
  // calculation 省略同样按申请侧快照接受（仅显式 actual/非法标记拒绝）
  const untagged = buildInvoiceNoticeDataset([{
    ...src({ id: ids.line("ln_probe_4"), taxRate: "0", netAmount: "1000", taxAmount: "0", grossAmount: "1000" }),
    calculation: undefined,
  }]);
  assert.equal(untagged.draft, false);
  // 单价 10×数量 1 却给 100.00 元金额：不一致标差异草稿，金额原样保留不重算覆盖
  const mismatch = buildInvoiceNoticeDataset([src({ id: ids.line("ln_probe_5"), taxRate: "0", netAmount: "10000", taxAmount: "0", grossAmount: "10000" })]);
  assert.ok(mismatch.rows[0].issues.some((issue) => issue.code === "amounts_mismatch"));
  assert.deepEqual([mismatch.rows[0].netAmount, mismatch.rows[0].taxAmount, mismatch.rows[0].grossAmount], ["10000", "0", "10000"]);
  assert.equal(mismatch.draft, true);
});

test("AC6 真实损坏拒绝：actual 票据行/非法数值/币种/净税总不一致/重复 id 或 order/混币种", () => {
  assert.throws(() => buildInvoiceNoticeDataset([src({ calculation: "actual", unitPrice: null })]), { code: "actual_forbidden" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ netAmount: "1000", taxAmount: "130", grossAmount: "1131" })]), { code: "amount_inconsistent" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ currency: "XXX" })]), { code: "currency_unknown" });
  assert.throws(
    () => buildInvoiceNoticeDataset([src(), src({ id: ids.line("ln_ntc_2"), order: 2, currency: "USD" })]),
    { code: "notice_currency_mixed" },
  );
  assert.throws(() => buildInvoiceNoticeDataset([src(), src({ id: ids.line("ln_ntc_1"), order: 2 })]), { code: "line_id_duplicate" });
  assert.throws(() => buildInvoiceNoticeDataset([src(), src({ id: ids.line("ln_ntc_2"), order: 1 })]), { code: "line_order" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ quantity: "1.0001" })]), { code: "decimal_scale" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ unitPrice: "10.22151" })]), { code: "decimal_scale" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ inclusiveUnitPrice: "11.30001" })]), { code: "decimal_scale" }); // 尾零可规范化（11.30000=11.3），非零第 5 位才超精度
  assert.throws(() => buildInvoiceNoticeDataset([src({ taxRate: "1" })]), { code: "tax_rate_range" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ order: 0 })]), { code: "line_order" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ id: "bad" })]), { code: "id_format" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ calculation: "bogus" })]), { code: "line_calculation" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ taxAmount: null })]), { code: "amount_missing" }); // 部分未知是损坏
  assert.throws(() => buildInvoiceNoticeDataset([src({ calculation: "pendingPrice", unitPrice: "10", netAmount: null, taxAmount: null, grossAmount: null })]), { code: "pending_price" });
  assert.throws(() => buildInvoiceNoticeDataset([src({ materialName: " " })]), { code: "notice_material_name" });
});
