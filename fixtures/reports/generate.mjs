import fs from "node:fs/promises";
import { fixture as invoiceFixture, selection as invoiceSelection } from "./invoice-example.mjs";
import { fixture as deliveryFixture, selection as deliverySelection } from "./delivery-example.mjs";
import { buildInvoiceNoticeReport, buildPackageInvoiceReport } from "../../plugin/src/reports/invoice-reports.ts";
import { buildDeliveryCalendarReport, buildDispatchListReport, buildDeliveryNoteReport } from "../../plugin/src/reports/delivery-reports.ts";
import { buildBudgetReport, budgetReadEntities } from "../../plugin/src/reports/budget.ts";
import { buildReportWorkbook } from "../../plugin/src/reports/xlsx.ts";

const output = new URL("../../build/report-examples/", import.meta.url);
await fs.mkdir(output, { recursive: true });
const invoice = invoiceFixture(), delivery = deliveryFixture();
const dispatch = { ...deliverySelection, shippingAddressId: "ship" };
const budget = Object.fromEntries(budgetReadEntities.map(entity => [entity, []]));
budget.projects = invoice.projects;
const profile = { id: "example", digest: "example-profile-1", state: "frozen", versionKey: "example-v1", label: "合成月度预计",
  basis: "manualEstimate", taxBasis: "exclusive", currency: "CNY", displayUnit: "major", month: "2026-12", cutoff: "2026-12-31" };
const inputs = [["periodSales", "45600"], ["periodCost", "21000"]].map(([kind, periodMinor]) => ({
  id: kind, digest: "example-revision-1", profile: profile.id, kind, scopeKey: "project:project", project: "project", package: null, material: null,
  month: profile.month, currency: "CNY", periodMinor, unitCost: null, basis: "合成演示范围报价"
}));
budget.budget_estimates = inputs.map(input => ({ id: input.id, digest: "example-revision-1", values: {} }));
budget.budget_profiles = [{ id: profile.id, digest: "example-profile-1", values: {} }];
for (const dataset of [
  buildInvoiceNoticeReport(invoice, invoiceSelection),
  buildDeliveryNoteReport(delivery, { ...dispatch, deliveryKind: "actual", deliveryDocumentIds: ["early"] }),
  buildDeliveryCalendarReport(delivery, dispatch), buildDispatchListReport(delivery, dispatch),
  buildPackageInvoiceReport(invoice, invoiceSelection),
  buildBudgetReport(budget, { from: "2026-12-01", to: "2026-12-31", asOf: profile.cutoff, dataVersion: "synthetic-v1" }, profile, inputs)
]) {
  await fs.writeFile(new URL(dataset.template + ".xlsx", output), buildReportWorkbook(dataset));
}
