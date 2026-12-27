import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { deliveryFactsFromRows, updateDeliveryDraft, confirmEditedDeliveryDraft } from "../plugin/src/delivery-writes.ts";

/** The formal PocketBase probe passes actual canonical rows and Host-produced
 * digests here; this is the production command, never a handwritten plan copy. */
export function deliveryEditProbePlan({ rows, documentId, action, quantity }) {
  const facts = deliveryFactsFromRows(rows), id = "dld_" + documentId;
  const document = facts.documents.find(item => item.id === id);
  if (!document || document.phase !== "delivery_draft") throw new Error("Probe requires its owned delivery draft");
  const input = { phase: "delivery_draft", documentNo: document.documentNo, date: document.date, agreement: document.agreementId,
    lines: facts.lines.filter(line => line.documentId === id).map(line => ({ recordId: line.id.slice(3), packageId: line.packageId,
      project: line.projectId, material: line.materialId, purpose: line.purpose, quantity: quantity ?? line.quantity,
      priceVersion: line.priceVersionId, priceNote: line.priceNote, unitPrice: line.unitPrice, currency: line.currency,
      taxBasis: line.taxBasis, taxRate: line.taxRate, originalLine: line.originalLineId,
      sources: facts.sources.filter(source => source.ownerLineId === line.id).map(source => ({ recordId: source.id.slice(4), obligation: source.obligationId,
        planItem: source.planItemId, columnBatch: source.columnBatchId, instructionSource: source.instructionSourceId, quantity: quantity ?? source.quantity })) })) };
  if (action === "update") return updateDeliveryDraft(rows, facts, id, input);
  if (action === "confirm") return confirmEditedDeliveryDraft(rows, facts, id, input, "2026-03-02");
  throw new Error("Unknown probe command");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(deliveryEditProbePlan(JSON.parse(readFileSync(0, "utf8")))));
}
