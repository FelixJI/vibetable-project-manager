import assert from "node:assert/strict";
import test from "node:test";
import { documentLookup } from "../plugin/src/document-lookup.ts";
import { invoiceAllocationScope } from "../plugin/src/domain/invoice.ts";
import { invoiceFactsFromRows } from "../plugin/src/invoice-writes.ts";

const row = (id, values) => ({ id, digest: "guard-" + id, values });
const red = data => documentLookup(data).search("R-DISCOUNT")[0];

function discount() {
  return {
    projects: ["p1", "p2", "p3", "p4"].map(id => row(id, { code: id.toUpperCase() })),
    actual_invoices: [
      row("ib", { direction: "blue", invoice_no: "B-ANCHOR", date: "2026-01-01", currency: "CNY", sign_convention: "signed" }),
      row("ir", { direction: "red", invoice_no: "R-DISCOUNT", date: "2026-01-02", currency: "CNY", sign_convention: "signed", original_invoice: "ib" }),
    ],
    actual_invoice_lines: [
      row("lb", { invoice: "ib", order: 1, face_name: "合成物料", face_unit: "件", quantity: "10", net_amount: "50000", tax_amount: "0", gross_amount: "50000" }),
      row("lr", { invoice: "ir", order: 1, face_name: "合成折让", face_unit: "项", red_kind: "priceDiscount", quantity: "0", net_amount: "-20000", tax_amount: "0", gross_amount: "-20000" }),
    ],
    invoice_allocations: [
      row("ab", { invoice: "ib", actual_line: "lb", owner_kind: "project", project: "p1", quantity: "10", net_amount: "50000", tax_amount: "0", gross_amount: "50000" }),
      row("ar", { invoice: "ir", actual_line: "lr", owner_kind: "requestSource", application_source: "rs", original_blue_allocation: "ab", quantity: "0", net_amount: "-20000", tax_amount: "0", gross_amount: "-20000" }),
    ],
    invoice_requests: [row("r1", { request_no: "AMT-PART", direction: "red", date: "2026-01-03", currency: "CNY", status: "confirmed" })],
    invoice_request_lines: [row("rl", { request: "r1", order: 1, basis: "amount", quantity: "0", net_amount: "30000", tax_amount: "0", gross_amount: "30000", currency: "CNY", material_name: "合成折让", material_unit: "项", tax_basis: "exclusive" })],
    invoice_request_sources: [row("rs", { request_line: "rl", source_kind: "originalBlue", original_blue_allocation: "ab", quantity: "0", net_amount: "30000", tax_amount: "0", gross_amount: "30000" })],
    invoice_adjustments: [],
  };
}

test("红票查单按与票面详情相同的精确原蓝归属显示项目，红申请仍展示自身归属", () => {
  const data = discount();
  const facts = invoiceFactsFromRows(data);
  assert.equal(invoiceAllocationScope(facts, facts.allocations[1]).projectId, "prj_p1");
  assert.match(red(data).evidence, /项目（已有票据归属） P1$/);
  const [request] = documentLookup(data).search("AMT-PART");
  assert.match(request.evidence, /项目（申请单头） 未知 · 项目（申请来源） 未知$/);
});

test("红票查单保留多个有效项目，已注明的项目优先于原蓝项目", () => {
  const data = discount();
  const [blue, redAllocation] = data.invoice_allocations;
  data.invoice_allocations = [
    row("ab", { ...blue.values, quantity: "2", net_amount: "10000", gross_amount: "10000" }),
    row("blue-p2", { ...blue.values, project: "p2", quantity: "3", net_amount: "15000", gross_amount: "15000" }),
    row("blue-p4", { ...blue.values, project: "p4", quantity: "5", net_amount: "25000", gross_amount: "25000" }),
    row("ar", { ...redAllocation.values, net_amount: "-6000", gross_amount: "-6000" }),
    row("red-p2", { ...redAllocation.values, original_blue_allocation: "blue-p2", net_amount: "-7000", gross_amount: "-7000" }),
    row("red-direct", { ...redAllocation.values, project: "p3", original_blue_allocation: "blue-p4", net_amount: "-7000", gross_amount: "-7000" }),
  ];
  const result = red(data);
  assert.match(result.evidence, /项目（已有票据归属） P1、P2、P3$/);
  data.invoice_allocations.find(item => item.id === "blue-p4").digest = "changed";
  assert.doesNotThrow(() => documentLookup(data).verify(result), "已有直接项目的归属不依赖该原蓝项目");
});

test("红票查单对缺失或伪原蓝锚点保留未知", async t => {
  const cases = [
    ["缺失归属", data => { data.invoice_allocations.shift(); }],
    ["票头未声明原蓝", data => { data.actual_invoices[1].values.original_invoice = null; }],
    ["归属指向另一张蓝票", data => {
      data.actual_invoices.push(row("other-blue", { ...data.actual_invoices[0].values, invoice_no: "B-OTHER" }));
      data.invoice_allocations[0].values.invoice = "other-blue";
      data.actual_invoice_lines[0].values.invoice = "other-blue";
    }],
    ["锚点指向另一张票的行", data => { data.invoice_allocations[0].values.actual_line = "lr"; }],
    ["声称的原蓝实为红票", data => { data.actual_invoices[0].values.direction = "red"; }],
    ["锚点自身还依赖另一归属", data => { data.invoice_allocations[0].values.original_blue_allocation = "elsewhere"; }],
  ];
  for (const [name, mutate] of cases) {
    await t.test(name, () => {
      const data = discount();
      mutate(data);
      assert.match(red(data).evidence, /项目（已有票据归属） 未知$/);
    });
  }
});

test("旧查单结果在任一原蓝依据变更后拒绝打开", async t => {
  for (const key of ["invoice_allocations", "actual_invoice_lines", "actual_invoices"]) {
    await t.test(key, () => {
      const data = discount();
      const result = red(data);
      assert.doesNotThrow(() => documentLookup(data).verify(result));
      data[key][0].digest = "changed";
      assert.throws(() => documentLookup(data).verify(result), /原单或辨识信息已变化/);
    });
  }
  const data = discount();
  const result = red(data);
  data.invoice_allocations.shift();
  assert.throws(() => documentLookup(data).verify(result), /本次未打开/);
});
