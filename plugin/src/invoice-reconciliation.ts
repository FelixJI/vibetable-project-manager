import { byId, groupBy } from "./domain/indexes.ts";
import type { ActualInvoice, ActualInvoiceLine, InvoiceFacts, InvoiceRequestSource } from "./domain/invoice-model.ts";
import type { InvoiceRows } from "./invoice-writes.ts";

export const invoiceDirectionLabel = (direction: "blue" | "red") => direction === "blue" ? "蓝字" : "红字";
export const invoiceDateLabel = (date: string | null) => date || "日期未记";

export function invoicePaperLabel(invoice: ActualInvoice) {
  return [invoice.invoiceNo, invoice.invoiceCode && "代码 " + invoice.invoiceCode,
    invoiceDirectionLabel(invoice.direction), invoiceDateLabel(invoice.date)].filter(Boolean).join(" · ");
}

export function invoicePaperLineLabel(line: ActualInvoiceLine) {
  return "票面第 " + line.order + " 行 " + line.faceName;
}

/** 本次读取的事实索引，用原始外键导航和列示依据。 */
export function invoiceTraceIndex(facts: InvoiceFacts, rows: InvoiceRows, name: (table: string, id: string) => string) {
  const requests = byId(facts.requests);
  const requestLines = byId(facts.requestLines);
  const invoices = byId(facts.invoices);
  const invoiceLines = byId(facts.invoiceLines);
  const allocations = byId(facts.allocations);
  const sources = byId(facts.requestSources);
  const deliveryDocuments = byId(rows.delivery_documents ?? []);
  const deliveryLines = byId(rows.delivery_lines ?? []);
  const planItems = byId(rows.invoice_plan_items ?? []);
  const planVersions = byId(rows.invoice_plan_versions ?? []);
  const series = byId(rows.invoice_series ?? []);
  const sourcesByLine = groupBy(facts.requestSources, source => source.requestLineId);
  const allocationsByLine = groupBy(facts.allocations, allocation => allocation.lineId);
  const allocationsBySource = groupBy(facts.allocations.flatMap(allocation =>
    allocation.owner.kind === "requestSource" ? [{ sourceId: allocation.owner.requestSourceId, allocation }] : []),
  entry => entry.sourceId);
  const sourceEvents = groupBy(facts.adjustments.filter(event => "requestSourceId" in event), event => event.requestSourceId);
  const requestEvents = groupBy(facts.adjustments.filter(event => "requestId" in event), event => event.requestId);
  const invoiceEvents = groupBy(facts.adjustments.filter(event => "invoiceId" in event), event => event.invoiceId);

  /** 按来源原有版本找系列，不以当前版本替换历史计划。 */
  function planLabel(id: string, storedVersionId?: string) {
    const item = planItems.get(id)?.values;
    const record = "计划项记录 " + id;
    if (!item || (storedVersionId && storedVersionId !== item.plan_version))
      return "计划项与版本待核对 · " + record + (storedVersionId ? " · 版本记录 " + storedVersionId : "");
    const version = typeof item.plan_version === "string" ? planVersions.get(item.plan_version)?.values : undefined;
    const code = typeof version?.series === "string" ? series.get(version.series)?.values.code : undefined;
    return [
      typeof code === "string" && code ? "开票计划 " + code : "开票计划系列待核对",
      version?.version != null ? "第 " + version.version + " 版" : "版本待核对",
      item.share != null ? "份额 " + item.share : "份额待核对",
      item.plan_date || "计划日期未记",
      typeof item.obligation === "string" ? name("obligations", item.obligation) : "商业义务未知",
      item.quantity != null ? "数量 " + item.quantity : "数量未知",
      record,
    ].join(" · ");
  }

  function sourceScope(source: InvoiceRequestSource) {
    return [
      source.projectId ? name("projects", source.projectId.slice(4)) : "项目未知",
      source.packageId ? name("packages", source.packageId.slice(4)) : "包件未知",
      source.obligationId ? name("obligations", source.obligationId.slice(4)) : "商业义务未知",
    ].join(" · ");
  }

  function sourceReference(source: InvoiceRequestSource) {
    const ref = source.source;
    if (ref === null) {
      const anchor = allocations.get(source.originalBlueAllocationId ?? "");
      const invoice = invoices.get(anchor?.invoiceId ?? "");
      const line = invoiceLines.get(anchor?.lineId ?? "");
      return invoice && line && anchor
        ? "原蓝归属 " + invoicePaperLabel(invoice) + " · " + invoicePaperLineLabel(line) + " · 归属记录 " + anchor.id.slice(4)
        : "原蓝归属待核对";
    }
    switch (ref.kind) {
      case "obligation":
        return "商业义务 " + name("obligations", ref.obligationId.slice(4));
      case "columnBatch":
        return "列/批 " + name("column_batches", ref.columnBatchId.slice(4));
      case "planItem":
        return planLabel(ref.planItemId.slice(4), ref.planVersionId.slice(4));
      case "invoice": {
        const invoice = invoices.get(ref.documentId), line = invoiceLines.get(ref.lineId);
        return "真实票据 " + (invoice && line
          ? invoicePaperLabel(invoice) + " · " + invoicePaperLineLabel(line)
          : "行待核对");
      }
      case "application": {
        const line = requestLines.get(ref.lineId), request = requests.get(line?.requestId ?? "");
        return "申请行 " + (request && line
          ? request.requestNo + " · " + invoiceDateLabel(request.date) + " · 第 " + line.order + " 行 " + line.materialName
          : "待核对");
      }
      case "delivery":
      case "instructionLine": {
        const header = deliveryDocuments.get(ref.documentId.replace(/^(dlv|ins)_/, ""));
        const line = deliveryLines.get(ref.lineId.slice(6));
        const lineLabel = typeof line?.values.order === "number" ? "第 " + line.values.order + " 行" : "行 " + ref.lineId.slice(6);
        return (ref.kind === "delivery" ? "实际交付 " : "发货指令 ") +
          (header?.values.document_no || header?.id || "单号待核对") + " · " + lineLabel;
      }
    }
  }

  function sourceLabel(source: InvoiceRequestSource) {
    const line = requestLines.get(source.requestLineId);
    const request = requests.get(line?.requestId ?? "");
    const document = request && line
      ? request.requestNo + " · " + invoiceDateLabel(request.date) + " · " + invoiceDirectionLabel(request.direction) +
        " · 第 " + line.order + " 行 " + line.materialName
      : "申请行待核对";
    return [document, sourceReference(source), sourceScope(source), "来源记录 " + source.id.slice(3)].join(" · ");
  }

  return { requests, requestLines, invoices, invoiceLines, allocations, sources, sourcesByLine, allocationsByLine,
    allocationsBySource, sourceEvents, requestEvents, invoiceEvents, planLabel, sourceScope, sourceReference, sourceLabel };
}
