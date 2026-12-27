import { ids } from "./domain/ids.ts";
import { calendarDate } from "./domain/dates.ts";
import { closeInstruction, computeScopeOccupation, obligationScope, transferInstruction, type PlanKind, type ScopeOccupationInput } from "./domain/plan.ts";
import { quantity } from "./planning-writes.ts";

export function simulatePlanning(direction: PlanKind, confirmed: string, planned: string, accepted: string, executed: string, from: string, to: string, action: string) {
  const obligation = { id: "obl_example", materialId: ids.material("mat_example"), packageId: ids.package("pkg_example"),
    unit: "件", currency: "CNY", quantity: quantity(confirmed, true), priceVersionId: null, basisNote: null };
  const scope = obligationScope(obligation, direction, false);
  const item = ids.planItem("pli_example");
  const request = direction === "delivery" ? ids.instruction("ins_example") : ids.application("app_example");
  const target = direction === "delivery" ? ids.instruction("ins_target") : ids.application("app_target");
  const line = ids.line("ln_source");
  const q = quantity(accepted, true), used = quantity(executed, true);
  const currentItem = ids.planItem("pli_revised");
  const old = { id: item, logicalItemId: "example-item", share: 1, planVersionId: "plv_example", materialId: scope.materialId,
    columnBatchId: null, quantity: quantity(planned), planDate: calendarDate(from), scope };
  let input: ScopeOccupationInput = {
    scope, confirmed: { obligation },
    plans: [{ id: old.planVersionId, seriesId: "example", version: 1, packageId: scope.packageId, kind: direction, status: "closed", effectiveAt: 1 },
      { id: "plv_revised", seriesId: "example", version: 2, packageId: scope.packageId, kind: direction, status: "active", effectiveAt: 3 }],
    planLines: [old, { ...old, id: currentItem, planVersionId: "plv_revised", planDate: calendarDate(to) }],
    undertakings: q === "0" ? [] : [{ lineId: line, documentId: request, instructionStatus: "open", openedAt: 1, planVersionId: "plv_example", planItemId: item, quantity: q, scope }],
    executions: used === "0" ? [] : [{ lineId: ids.line("ln_example"), documentId: direction === "delivery" ? ids.delivery("dlv_example") : ids.actualInvoice("inv_example"),
      scope, at: 2, quantity: used, shares: [{ quantity: used, placements: [{ planVersionId: old.planVersionId, planItemId: item, quantity: used }], source: { kind: direction === "delivery" ? "instructionLine" : "application", documentId: request, lineId: line } }] }],
  };
  if (action === "close") input = closeInstruction(input, request, null, 4).state;
  else if (action === "transfer") input = transferInstruction(input, request, target, () => ids.line("ln_target"), 4).state;
  const report = computeScopeOccupation(input);
  return { ...report, schedule: report.schedule.filter(row => row.planItemId === currentItem) };
}
