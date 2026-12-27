export const row = (id, values) => ({ id, digest: "guard-" + id, values });
export const version = (id, n, count) => row(id, { series: "series", version: n, confirmed: "1", expected_items: String(count) });
export const plan = (id, logical, obligation, qty, date, versionId = "v1") => row(id, {
  plan_version: versionId, logical_item: logical, obligation, share: 1, quantity: qty, plan_date: date, confirmed: "1",
});
export const doc = (id, phase, date, extra = {}) => row(id, { document_no: id, phase, date, agreement: "agreement", ...extra });
export const line = (id, document, quantity, extra = {}) => row(id, {
  document, order: 1, package: "package", project: "project", material: "mat_a",
  unit: "件", purpose: "normal", quantity, currency: "CNY", tax_basis: "exclusive", ...extra,
});
export const source = (id, owner_line, quantity, extra = {}) => row(id, { owner_line, order: 1, obligation: "source", quantity, ...extra });
export const selection = { from: "2026-12-30", to: "2027-01-02", asOf: "2026-12-30", projectId: "project", agreementId: "agreement",
  packageId: "package", planVersionId: "v1", dataVersion: "source-revision-1" };

export function fixture() {
  return {
    projects: [row("project", { code: "合成项目" })],
    packages: [row("package", { project: "project", code: "模拟包" })],
    agreements: [row("agreement", { code: "模拟合同", customer: "customer" })],
    package_agreement_bindings: [row("binding", { package: "package", agreement: "agreement", state: "bound", bound_date: "2026-01-01" })],
    materials: [row("mat_a", { code: "内部码", name: "演示零件", spec: "图-A" })],
    customer_material_codes: [row("code", { party: "customer", agreement: "agreement", material: "mat_a", code: "客户专用码" })],
    customer_global_codes: [row("global", { party: "customer", material: "mat_a", code: "客户通用码" })],
    addresses: [
      row("ship", { party: "customer", region: "虚构区", detail: "合成路一号", contact: "虚构收货人", phone: "测试专线" }),
      row("other", { party: "different", region: "不可带入的地区", detail: "不可带入的地址", contact: "不可带入的联系人", phone: "不可带入的电话" }),
      row("partial", { party: "customer", region: "虚构区", detail: "合成路二号", contact: null }),
    ],
    column_batches: [row("batch", { package: "package", label: "A-01", group_id: "5" }), row("next", { package: "package", label: "101", group_id: "16" })],
    obligations: [
      row("source", { package: "package", material: "mat_a", unit: "件", quantity: "10", confirmed: "1" }),
      row("box", { package: "package", material: "mat_a", unit: "箱", quantity: "2.25", confirmed: "1" }),
      row("next-source", { package: "package", material: "mat_a", unit: "件", quantity: "1", confirmed: "1" }),
    ],
    delivery_series: [row("series", { code: "模拟计划", package: "package", current_version: "v1" })],
    delivery_plan_versions: [version("v1", 1, 3)],
    delivery_plan_logical_items: [
      row("logical", { series: "series", obligation: "source", column_batch: "batch" }),
      row("logical-box", { series: "series", obligation: "box", column_batch: "batch" }),
      row("logical-next", { series: "series", obligation: "next-source", column_batch: "next" }),
    ],
    delivery_plan_items: [
      plan("p1", "logical", "source", "10", "2027-01-01"), plan("p2", "logical-box", "box", "2.25", "2027-01-01"),
      plan("p3", "logical-next", "next-source", "1", "2026-12-31"),
    ],
    delivery_documents: [
      doc("issue", "instruction_closed", "2026-12-20", { closed_date: "2027-01-02", closed_reason: "模拟关闭" }),
      doc("early", "delivery_confirmed", "2026-12-30"),
      doc("late", "delivery_confirmed", "2027-01-01"),
      doc("draft", "instruction_draft", "2026-12-30"),
      doc("actual-draft", "delivery_draft", "2026-12-30"),
    ],
    delivery_lines: [line("ins-line", "issue", "6"), line("early-line", "early", "3"), line("late-line", "late", "2"),
      line("draft-line", "draft", "4"), line("actual-draft-line", "actual-draft", "1")],
    delivery_sources: [
      source("ins-source", "ins-line", "6", { plan_item: "p1", column_batch: "batch" }),
      source("early-source", "early-line", "3", { instruction_source: "ins-source" }),
      source("late-source", "late-line", "2", { instruction_source: "ins-source" }),
      source("actual-draft-source", "actual-draft-line", "1", { instruction_source: "ins-source" }),
    ],
  };
}
