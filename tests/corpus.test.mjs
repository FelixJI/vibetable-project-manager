import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { buildComputedLine } from "../plugin/src/domain/line.ts";
import { unifiedTaxBasis } from "../plugin/src/domain/model.ts";
import { ids } from "../plugin/src/domain/ids.ts";

const corpusDir = join(fileURLToPath(new URL("../fixtures/corpus/", import.meta.url)));
function load(code) {
  return JSON.parse(readFileSync(join(corpusDir, `${code}.json`), "utf8"));
}

test("T01：合成行金额可由领域规则复算；半分边界保留行结构", () => {
  const t01 = load("t01");
  assert.equal(t01.code, "T01");
  const computed = t01.syntheticRows.filter((row) => row.unitPrice !== null).map((row) =>
    buildComputedLine({
      id: ids.line(row.lineId), order: 1, materialId: ids.material(row.materialId), unit: row.unit, currency: row.currency,
      purpose: "normal", priceBasis: { versionId: null, sourceNote: null },
      quantity: row.quantity, unitPrice: row.unitPrice, taxBasis: row.taxBasis, taxRate: row.taxRate,
    }),
  );
  assert.deepEqual(computed.map((line) => line.grossAmount), ["10222", "2044", "8177"]);
  assert.notEqual(computed[0].grossAmount, "10221"); // 一行 ≠ 两行之和（舍入边界）
  // null 单价行保持 null，不转 0
  const unknown = t01.syntheticRows.find((row) => row.unitPrice === null);
  assert.equal(unknown.expectedGrossMinor, null);
});

test("T01：无税单价任何非零小数触发整单含税切换", () => {
  const t01 = load("t01");
  const rows = t01.syntheticRows.filter((row) => row.unitPrice !== null).map((row) => ({ taxBasis: row.taxBasis, unitPrice: row.unitPrice }));
  assert.equal(unifiedTaxBasis(rows), "inclusive");
  assert.equal(unifiedTaxBasis([{ taxBasis: "exclusive", unitPrice: "10.22" }]), "inclusive"); // 任何非零小数
  assert.equal(unifiedTaxBasis([{ taxBasis: "exclusive", unitPrice: "10.0000" }]), null); // 归一化后无小数
});

test("T03：非连续列号、前导零、同编组不同定额", () => {
  const t03 = load("t03");
  const first = t03.syntheticRows[0];
  assert.deepEqual(first.batchLabels, ["1", "2", "5", "101"]); // 不自动补号
  assert.equal(new Set(first.groupIds).size, 2);
  // 同编组 g1 出现在两个不同定额方案
  const pairs = first.batchLabels.map((label, i) => `${first.groupIds[i]}|${first.quotaSchemeIds[i]}`);
  assert.ok(pairs.includes("g1|qts_a") && pairs.includes("g1|qts_b") === false);
  assert.ok(pairs.includes("g2|qts_a") === false && pairs.includes("g2|qts_b"));
  // 前导零标签与无前导零是不同标签
  const second = t03.syntheticRows[1];
  assert.notEqual(second.batchLabels[0], "1");
});

test("T05：红票投影金额为负；价格折让数量效果 0", () => {
  const t05 = load("t05");
  const red = t05.syntheticRows.find((row) => row.note.includes("红票"));
  assert.ok(BigInt(red.inclusiveAmountMinor) < 0n);
  assert.ok(red.note.includes("数量效果 0"));
});

test("T06：缺依据为 null 而非 0；销售与成本口径分别声明", () => {
  const t06 = load("t06");
  const missing = t06.syntheticRows.find((row) => row.salesAmountMinor === null);
  assert.equal(missing.materialCostMinor, null);
  assert.equal(missing.salesBasis, null);
  const present = t06.syntheticRows[0];
  assert.ok(present.salesBasis.kind && present.costBasis.kind);
  assert.notEqual(present.salesBasis.kind, present.costBasis.kind);
});

test("六份语料全部可解析且声明结构与数据源", () => {
  for (const code of ["t01", "t02", "t03", "t04", "t05", "t06"]) {
    const fixture = load(code);
    assert.equal(fixture.code, code.toUpperCase());
    assert.ok(fixture.columns.length > 0, code);
    assert.ok(fixture.structuralNotes.length > 0, code);
    assert.ok(typeof fixture.dataSource === "string" && fixture.dataSource.length > 0, code);
    assert.ok(Array.isArray(fixture.syntheticRows) && fixture.syntheticRows.length > 0, code);
  }
});
