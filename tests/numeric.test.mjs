import test from "node:test";
import assert from "node:assert/strict";
import * as domain from "../plugin/src/domain/index.ts";
import { parseDecimal, divideRoundHalfAway, toScaled } from "../plugin/src/domain/decimal.ts";
import { parseAmountMinor, formatAmountMinor, computeLineAmounts } from "../plugin/src/domain/money.ts";
import { calendarDate } from "../plugin/src/domain/dates.ts";
import { ids } from "../plugin/src/domain/ids.ts";

test("十进制解析：格式/精度/标度/负数边界", () => {
  const d = parseDecimal("10.2215", { maxScale: 4 });
  assert.equal(d.digits, "102215");
  assert.equal(d.scale, 4);
  // 规范化：末尾零折叠
  assert.deepEqual(parseDecimal("1.500", { maxScale: 6 }), { sign: 1, digits: "15", scale: 1 });
  assert.deepEqual(parseDecimal("-0.0", { maxScale: 3, allowNegative: true }), { sign: 1, digits: "0", scale: 0 });
  for (const zero of ["0", "0.0", "0.00", "0.0000", "-0.0000"]) {
    assert.deepEqual(parseDecimal(zero, { maxScale: 0, allowNegative: true }), { sign: 1, digits: "0", scale: 0 });
  }
  assert.throws(() => parseDecimal("-0.00", { maxScale: 4 }), { code: "decimal_negative" });
  // 末尾零规范化：10.22150 与 10.2215 同值且合法
  const normalized = parseDecimal("10.22150", { maxScale: 4 });
  assert.deepEqual(normalized, d);
  for (const bad of ["", "1.", ".5", "01", "1e2", "Infinity", "true", "10,5"]) {
    assert.throws(() => parseDecimal(bad, { maxScale: 4 }), { code: "decimal_format" }, bad);
  }
  assert.throws(() => parseDecimal("10.2215", { maxScale: 3 }), { code: "decimal_scale" });
  assert.throws(() => parseDecimal("-2", { maxScale: 3 }), { code: "decimal_negative" });
  assert.throws(() => parseDecimal("1234567890123", { maxScale: 0 }), { code: "decimal_precision" });
});

test("half-away-from-zero：正负对称，10221.5 → 10222", () => {
  assert.equal(divideRoundHalfAway(102215n, 10n), 10222n);
  assert.equal(divideRoundHalfAway(20443n, 10n), 2044n);
  assert.equal(divideRoundHalfAway(20445n, 10n), 2045n);
  assert.equal(divideRoundHalfAway(-20445n, 10n), -2045n);
  assert.equal(divideRoundHalfAway(-20444n, 10n), -2044n);
  assert.equal(divideRoundHalfAway(5n, 10n), 1n);
});

test("金额：最小单位整数串 + 币种标度", () => {
  assert.equal(parseAmountMinor("10222", "CNY"), 10222n);
  assert.equal(formatAmountMinor(10222n, "CNY"), "102.22");
  assert.equal(formatAmountMinor(-1n, "CNY"), "-0.01");
  assert.equal(formatAmountMinor(1022n, "JPY"), "1022");
  assert.throws(() => parseAmountMinor("10.22", "CNY"), { code: "amount_format" });
  for (const invalid of ["XXX", "__proto__", "constructor", "toString", ["CNY"]]) {
    assert.throws(() => parseAmountMinor("10222", invalid), { code: "currency_unknown" });
    assert.throws(() => formatAmountMinor(0n, invalid), { code: "currency_unknown" });
  }
  assert.throws(() => parseAmountMinor(`${10n ** 16n}`, "CNY"), { code: "amount_range" });
});

test("AC3 核心样例：10.2215×10 一行 102.22；2+8 两行 20.44+81.77=102.21", () => {
  const qty = (n) => toScaled(parseDecimal(n, { maxScale: 3 }));
  const price = toScaled(parseDecimal("10.2215", { maxScale: 4 }));
  const rate = { value: 0n, scale: 0 };
  const one = computeLineAmounts({ quantity: "10", unitPrice: "10.2215", taxBasis: "exclusive", taxRate: "0", currency: "CNY" }, { quantity: qty("10"), unitPrice: price, taxRate: rate });
  assert.deepEqual([one.net, one.tax, one.gross], [10222n, 0n, 10222n]);
  const two = computeLineAmounts({ quantity: "2", unitPrice: "10.2215", taxBasis: "exclusive", taxRate: "0", currency: "CNY" }, { quantity: qty("2"), unitPrice: price, taxRate: rate });
  assert.deepEqual([two.net, two.gross], [2044n, 2044n]);
  const eight = computeLineAmounts({ quantity: "8", unitPrice: "10.2215", taxBasis: "exclusive", taxRate: "0", currency: "CNY" }, { quantity: qty("8"), unitPrice: price, taxRate: rate });
  assert.deepEqual([eight.net, eight.gross], [8177n, 8177n]);
  assert.equal(two.net + eight.net, 10221n); // 行结构决定舍入边界
});

test("含税口径与税率未知", () => {
  const qty = toScaled(parseDecimal("1", { maxScale: 3 }));
  const price = toScaled(parseDecimal("11.3", { maxScale: 4 }));
  const rate = toScaled(parseDecimal("0.13", { maxScale: 4 }));
  const incl = computeLineAmounts({ quantity: "1", unitPrice: "11.3", taxBasis: "inclusive", taxRate: "0.13", currency: "CNY" }, { quantity: qty, unitPrice: price, taxRate: rate });
  assert.equal(incl.gross, 1130n);
  assert.equal(incl.net + incl.tax, incl.gross);
  assert.equal(incl.net, 1000n); // 1130/1.13 = 1000
  assert.throws(() => computeLineAmounts({ quantity: "1", unitPrice: "1", taxBasis: "exclusive", taxRate: null, currency: "CNY" }, { quantity: qty, unitPrice: price, taxRate: rate }), { code: "tax_rate_unknown" });
  const excl = computeLineAmounts({ quantity: "3", unitPrice: "100", taxBasis: "exclusive", taxRate: "0.13", currency: "CNY" }, { quantity: toScaled(parseDecimal("3", { maxScale: 0 })), unitPrice: toScaled(parseDecimal("100", { maxScale: 0 })), taxRate: rate });
  assert.deepEqual([excl.net, excl.tax, excl.gross], [30000n, 3900n, 33900n]);
});

test("日历日期：闰年/月末日", () => {
  assert.equal(calendarDate("2024-02-29"), "2024-02-29");
  for (const bad of ["2023-02-29", "2024-13-01", "2024-00-10", "2024-4-5", "2024-04-31", "20240401", "", null])
    assert.throws(() => calendarDate(bad), { name: "DomainError" }, String(bad));
  assert.throws(() => calendarDate("2024-13-01"), { code: "date_month" });
  assert.throws(() => calendarDate("2023-02-29"), { code: "date_day" });
});

test("类型化 ID：前缀品牌与格式", () => {
  assert.equal(ids.project("prj_001"), "prj_001");
  assert.equal(ids.line("ln_a1"), "ln_a1");
  for (const bad of ["prj_XX", "ln_", "", "x".repeat(70), "PRJ_1", "ln_中"])
    assert.throws(() => ids.line(bad), { code: "id_format" }, bad);
  assert.equal(domain.RULES_VERSION, "pmvt.rules.v1");
});
