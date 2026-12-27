import { invoiceEntities } from "../../plugin/src/invoice-writes.ts";

const row = (id, values) => ({ id, values, digest: "synthetic-revision-" + id });
export const selection = { from: "2026-12-01", to: "2026-12-31", asOf: "2026-12-31", requestId: "notice",
  dataVersion: "synthetic-v1", warrantyTerms: { kit: { kind: "standard", id: "terms" } } };

export function fixture() {
  const rows = Object.fromEntries(invoiceEntities.map(entity => [entity, []]));
  rows.projects = [row("project", { name: "示例项目" })];
  rows.packages = [row("kit", { name: "示例包件", project: "project" })];
  rows.agreements = [row("agreement", { code: "模拟合同一", customer: "customer" })];
  rows.parties = [row("customer", { name: "合成购方" })];
  rows.invoice_requests = [row("notice", { direction: "blue", request_no: "模拟申请一", date: "2026-12-01", currency: "CNY",
    customer_code: "模拟客户码", status: "confirmed", project: "project", package: "kit", agreement: "agreement" })];
  rows.invoice_request_lines = ["1","2","2"].map((quantity, i) => row("requestline"+i, {
    request: "notice", order: i+1, basis: "quantity", currency: "CNY", material_name: "样件", material_unit: "件",
    customer_material_code: "模拟客户料号", quantity, tax_basis: "exclusive", tax_rate: "0",
    unit_price: "1.005", net_amount: i === 0 ? "101" : "201", tax_amount: "0", gross_amount: i === 0 ? "101" : "201"
  }));
  rows.actual_invoices = [row("blue", { invoice_no: "合成蓝票", direction: "blue", date: "2026-12-03",
    sign_convention: "signed", currency: "CNY", agreement: "agreement", package: "kit" })];
  rows.actual_invoice_lines = [row("face", { invoice: "blue", order: 1, face_name: "原票样件", face_unit: "件", quantity: "4",
    net_amount: "400", tax_amount: "52", gross_amount: "452" })];
  rows.invoice_allocations = [row("share", { invoice: "blue", actual_line: "face", owner_kind: "columnBatch", column_batch: "batch", project: "project",
    package: "kit", agreement: "agreement", quantity: "3", net_amount: "300", tax_amount: "39", gross_amount: "339" })];
  rows.column_batches = [row("batch",{ label: "合成列一至三", package: "kit" })];
  rows.standard_terms = [row("terms",{ package: "kit", base_amount: "500.00", currency: "CNY" })];
  rows.standard_stages = [row("stage",{ terms: "terms", name: "warranty", ratio: "5", bank_guarantee: true })];
  return rows;
}
