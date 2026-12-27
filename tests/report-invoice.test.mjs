import assert from "node:assert/strict";
import test from "node:test";
import { fixture, selection } from "../fixtures/reports/invoice-example.mjs";
import { buildInvoiceNoticeReport, buildPackageInvoiceReport } from "../plugin/src/reports/invoice-reports.ts";
import { buildReportWorkbook } from "../plugin/src/reports/xlsx.ts";

test("T01 整单含税、客户料号与三个已确认行的分差", () => {
  const rows = fixture();
  for (const line of rows.invoice_request_lines)
    Object.assign(line.values, { quantity: "1", net_amount: "101", gross_amount: "101" });
  const report = buildInvoiceNoticeReport(rows, selection);
  const section = report.sections[0];
  assert.match(section.columns[5], /含税/);
  assert.deepEqual(section.rows.map(row => row.cells[2]), Array(3).fill("模拟客户料号"));
  assert.equal(section.totals[0].cells[6].number, "3.03");
  assert.ok(report.notes.some(note => note.includes("叁元零叁分")));
  assert.equal(section.rows[0].sources[1].id, rows.invoice_request_lines[0].id);
  assert.throws(() => buildInvoiceNoticeReport(rows, { ...selection, packageId: "other" }), /范围/);
  rows.invoice_request_lines[0].values.customer_material_code = null;
  assert.match(buildInvoiceNoticeReport(rows, selection).issues.join(" "), /编码/);
});

test("T01 已取消、缺客户编码或仅金额行缺税率时保留草稿原因", () => {
  const rows = fixture();
  Object.assign(rows.invoice_requests[0].values, {status: "cancelled", customer_code: null});
  Object.assign(rows.invoice_request_lines[0].values, {basis: "amount", quantity: "0", tax_rate: null});
  const issues = buildInvoiceNoticeReport(rows, selection).issues.join(" ");
  for (const reason of ["已取消", "客户编码", "税率待补"]) assert.ok(issues.includes(reason), issues);
});

test("T05 真实蓝红票、未分配与质保金额分别核对", () => {
  const rows = fixture();
  const add = (entity, id, changes) => rows[entity].push({
    id, digest: "synthetic-" + id, values: { ...rows[entity][0].values, ...changes }
  });
  add("actual_invoices", "red", { invoice_no: "合成红票", direction: "red", original_invoice: "blue" });
  add("actual_invoice_lines", "credit", { invoice: "red", red_kind: "physicalReturn", quantity: "-1",
    net_amount: "-100", tax_amount: "-13", gross_amount: "-113" });
  add("invoice_allocations", "refund", { invoice: "red", actual_line: "credit", original_blue_allocation: "share",
    quantity: "-1", net_amount: "-100", tax_amount: "-13", gross_amount: "-113" });
  const [summary, detail, remainder, warranty] = buildPackageInvoiceReport(rows, selection).sections;
  assert.equal(summary.rows[0].cells[4].number, "2.26");
  assert.deepEqual(detail.rows.map(row => row.cells.slice(1, 6)), [
    ["合成蓝票", "2026-12-03", "蓝字", "原票样件", "合成列一至三"],
    ["合成红票", "2026-12-03", "红字", "原票样件", "合成列一至三"]
  ]);
  assert.ok(detail.rows[1].sources.some(source => source.id === "share"));
  assert.equal(remainder.rows[0].cells[7].number, "1.13");
  assert.equal(warranty.rows[0].cells[4].number, "25.00");
  rows.standard_stages[0].values.bank_guarantee = false;
  assert.deepEqual(buildPackageInvoiceReport(rows, selection).sections[0], summary);
});
test("T01 仅金额含税行也会切换整单口径，原数量行展示对应含税单价", () => {
  const rows = fixture();
  for (const line of rows.invoice_request_lines)
    Object.assign(line.values, {quantity:"1",unit_price:"1",net_amount:"100",gross_amount:"113",tax_rate:"0.13",tax_amount:"13"});
  Object.assign(rows.invoice_request_lines[2].values, { quantity:"0", basis:"amount", unit_price:null, tax_basis:"inclusive" });
  const section = buildInvoiceNoticeReport(rows, selection).sections[0];
  assert.match(section.columns[5], /含税/);
  assert.equal(Number(section.rows[0].cells[5].number), 1.13);
  assert.deepEqual(section.rows[2].cells.slice(3,6), ["仅金额","",""]);
  assert.equal(section.totals[0].cells[6].number, "3.39");
});
test("GAC4 同一物料按选定真实行分别打印 A10 与 A2+A8", () => {
  function notice(quantities, amounts) {
    const rows = fixture();
    rows.invoice_request_lines = rows.invoice_request_lines.slice(0, quantities.length);
    rows.invoice_request_lines.forEach((line, i) => Object.assign(line.values, {
      quantity: quantities[i], unit_price: "10.2215", net_amount: amounts[i], gross_amount: amounts[i]
    }));
    const report = buildInvoiceNoticeReport(rows, selection);
    const { sections: [section], issues } = report;
    assert.deepEqual(issues, []);
    const workbook = Buffer.from(buildReportWorkbook(report));
    assert.ok(workbook.includes(Buffer.from("<v>" + section.totals[0].cells[6].number + "</v>")));
    return [section.rows.map(row => row.cells[6].number), section.totals[0].cells[6].number];
  }
  assert.deepEqual(notice(["10"], ["10222"]), [["102.22"], "102.22"]);
  assert.deepEqual(notice(["2","8"], ["2044","8177"]), [["20.44","81.77"], "102.21"]);
});
