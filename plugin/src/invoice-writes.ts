import type { TransactionApplied, TransactionOperation, TransactionPlan, TransactionValue } from "@vibetable/plugin-sdk";
import type { AuthorityRow } from "./authority.ts";
import { MODEL_ID } from "./domain/binding.ts";
import { byId, groupBy } from "./domain/indexes.ts";
import { isInstructionPhase, readDeliveryPhase } from "./domain/delivery.ts";
import { ids } from "./domain/ids.ts";
import { DomainError } from "./domain/rules.ts";
import type { SourceRef } from "./domain/allocation.ts";
import { allocateInvoiceLine, allocateRequestSources, cancelRequest, closeRequest, closeRequestQuantity, closeRequestRemaining, confirmRequest, correctActualInvoice, correctInvoiceAllocation, registerActualInvoice, registerInvoiceRequest, validateInvoiceFacts, invoiceAllocationIssues, type InvoiceFacts, type InvoiceRequest, type RequestStatus, type RequestSourceShare } from "./domain/invoice.ts";
export const invoiceEntities = [
  "invoice_requests", "invoice_request_lines", "invoice_request_sources", "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments"
] as const;
export const invoiceReadEntities = [
  ...invoiceEntities, "projects", "packages", "agreements", "materials", "obligations", "invoice_plan_items", "invoice_plan_versions", "invoice_plan_logical_items", "invoice_series", "column_batches", "delivery_documents", "delivery_lines", "package_agreement_bindings", "customer_material_codes", "customer_global_codes", "price_versions", "package_materials", "quota_schemes", "quota_items", "batch_quota_uses", "obligation_exceptions"
] as const;
export type InvoiceRows = Readonly<Record<string, readonly AuthorityRow[]>>;
type Values = Readonly<Record<string, TransactionValue>>;
type Entity = typeof invoiceEntities[number];
const prefixes: Record<Entity, string> = {
  invoice_requests: "req_", invoice_request_lines: "ln_rl_", invoice_request_sources: "rs_", actual_invoices: "inv_", actual_invoice_lines: "ln_al_", invoice_allocations: "ial_", invoice_adjustments: "evt_"
};
export const invoiceIds = {
  request: (id: string) => "req_" + id, requestLine: (id: string) => ids.line("ln_rl_" + id), source: (id: string) => "rs_" + id,
  invoice: (id: string) => ids.actualInvoice("inv_" + id), actualLine: (id: string) => ids.line("ln_al_" + id), allocation: (id: string) => "ial_" + id,
  project: (id: string) => ids.project("prj_" + id), package: (id: string) => ids.package("pkg_" + id), agreement: (id: string) => ids.agreement("agr_" + id),
  material: (id: string) => ids.material("mat_" + id), obligation: (id: string) => ids.obligation("obl_" + id), planItem: (id: string) => ids.planItem("pli_" + id), planVersion: (id: string) => ids.planVersion("plv_" + id), batch: (id: string) => ids.columnBatch("col_" + id),
};
const rowsOf = (data: InvoiceRows, entity: string) => data[entity] ?? [];
function text(row: AuthorityRow, field: string): string {
  const value = row.values[field];
  if (typeof value !== "string" || value === "")
    throw new Error(`开票事实缺少明确字段：${field}`);
  return value;
}
function nullable(row: AuthorityRow, field: string): string | null {
  const value = row.values[field];
  if (value === null || value === undefined || value === "")
    return null;
  if (typeof value !== "string")
    throw new Error(`开票事实字段类型错误：${field}`);
  return value;
}
function choice<T extends string>(row: AuthorityRow, field: string, choices: readonly T[]): T {
  const selected = choices.find(value => row.values[field] === value);
  if (selected === undefined)
    throw new Error(`开票事实枚举无效：${field}`);
  return selected;
}
function order(row: AuthorityRow): number {
  const value = row.values.order;
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error("开票行顺序不是整数");
  return value;
}
function orderedLineIds<T>(lines: readonly AuthorityRow[] | undefined, toId: (id: string) => T): T[] {
  return [...(lines ?? [])].sort((a, b) => order(a) - order(b)).map(line => toId(line.id));
}
function optional<T>(row: AuthorityRow, field: string, convert: (id: string) => T): T | null {
  const value = nullable(row, field);
  return value === null ? null : convert(value);
}
function requiredRow(data: InvoiceRows, entity: string, id: string): AuthorityRow {
  const row = rowsOf(data, entity).find(row => row.id === id);
  if (!row)
    throw new Error(`所选${entity}记录不存在，请刷新`);
  return row;
}
function sourceRef(data: InvoiceRows, row: AuthorityRow): SourceRef | null {
  const kind = text(row, "source_kind");
  if (kind === "originalBlue")
    return null;
  if (kind === "obligation")
    return { kind, obligationId: invoiceIds.obligation(text(row, "obligation")) };
  if (kind === "columnBatch")
    return { kind, columnBatchId: invoiceIds.batch(text(row, "column_batch")) };
  if (kind === "planItem")
    return { kind, planVersionId: invoiceIds.planVersion(text(row, "plan_version")), planItemId: invoiceIds.planItem(text(row, "plan_item")) };
  if (kind === "invoice") return documentSource(data, kind, text(row, "actual_line"));
  if (kind === "application") return documentSource(data, kind, text(row, "application_line"));
  if (kind === "delivery" || kind === "instructionLine") return documentSource(data, kind, text(row, "delivery_line"));
  throw new Error("未知申请来源类型");
}

function documentSource(data: InvoiceRows, kind: "invoice" | "application" | "delivery" | "instructionLine", id: string): SourceRef {
  if (kind === "invoice") {
    const line = requiredRow(data, "actual_invoice_lines", id);
    return { kind, documentId: invoiceIds.invoice(text(line, "invoice")), lineId: invoiceIds.actualLine(line.id) };
  }
  if (kind === "application") {
    const line = requiredRow(data, "invoice_request_lines", id);
    return { kind, documentId: ids.application("app_" + text(line, "request")), lineId: invoiceIds.requestLine(line.id) };
  }
  const line = requiredRow(data, "delivery_lines", id);
  const document = text(line, "document");
  return {
    kind, documentId: kind === "delivery" ? ids.delivery("dlv_" + document) : ids.instruction("ins_" + document),
    lineId: ids.line("ln_dl_" + line.id),
  };
}

/** 历史关系按原始身份回读。新增引用只接受已确认交付和已下达的指令。 */
export function invoiceDeliverySourceKind(phase: unknown): "delivery" | "instructionLine" | null {
  const checked = readDeliveryPhase(phase);
  if (checked === "delivery_confirmed") return "delivery";
  if (checked === "instruction_draft" || checked === "delivery_draft") return null;
  return "instructionLine";
}

function checkDeliverySource(data: InvoiceRows, kind: "delivery" | "instructionLine", lineId: string) {
  const line = requiredRow(data, "delivery_lines", lineId);
  const header = requiredRow(data, "delivery_documents", text(line, "document"));
  if (invoiceDeliverySourceKind(header.values.phase) !== kind)
    throw new Error("所选来源与单据类型不一致，请选择已确认交付或已下达的指令行");
}

/** 选择器和宿主回读共用单据与行身份转换。控件只提供当前所选项，不能改写来源归属。 */
export function invoiceSourceSelection(data: InvoiceRows, kind: string, target: string): Omit<RequestSourceShare, "id"> {
  switch (kind) {
    case "originalBlue":
      return { blueAllocationId: target };
    case "obligation": {
      const obligationId = invoiceIds.obligation(target);
      return { source: { kind, obligationId }, obligationId };
    }
    case "planItem": {
      const item = requiredRow(data, "invoice_plan_items", target);
      const planVersionId = invoiceIds.planVersion(text(item, "plan_version")), planItemId = invoiceIds.planItem(target);
      return { source: { kind, planVersionId, planItemId }, planItemId, planVersionId,
        obligationId: invoiceIds.obligation(text(item, "obligation")) };
    }
    case "columnBatch": return { source: { kind, columnBatchId: invoiceIds.batch(target) } };
    case "invoice": return { source: documentSource(data, kind, canonical(target, prefixes.actual_invoice_lines)) };
    case "application": return { source: documentSource(data, kind, canonical(target, prefixes.invoice_request_lines)) };
    case "delivery":
    case "instructionLine":
      checkDeliverySource(data, kind, target);
      return { source: documentSource(data, kind, target) };
    default: throw new Error("请选择明确来源类型");
  }
}
export function invoiceFactsFromRows(data: InvoiceRows): InvoiceFacts {
  for (const entity of invoiceEntities)
    if (!data[entity])
      throw new Error("开票模型尚未升级，保存保持禁用");
  const facts = decodeInvoiceRows(data);
  validateInvoiceFacts(facts);
  return facts;
}

/** 仅供数量核对：无法解码的记录按关联标记，不让一张缺项票据遮住其他来源的累计超额。 */
export function invoiceQuantityIssues(data: InvoiceRows, requestStatus: (request: InvoiceRequest, id: string) => RequestStatus | "unknown") {
  const failed = new Set<AuthorityRow>();
  const facts = decodeInvoiceRows(data, row => failed.add(row));
  const failedEvents = new Set(rowsOf(data, "invoice_adjustments").filter(row => failed.has(row) && row.values.request_source)
    .map(row => row.values.request_source));
  const requests = facts.requests.flatMap(request => {
    const status = requestStatus(request, canonical(request.id, prefixes.invoice_requests));
    return status === "unknown" ? [] : [{ ...request, status }];
  });
  const problems = invoiceAllocationIssues({ ...facts, requests });
  const issues = new Map<string, string[]>();
  for (const row of rowsOf(data, "invoice_allocations")) {
    const reasons = problems.get(invoiceIds.allocation(row.id)) ?? [];
    if (failed.has(row)) reasons.push("实票分配信息不完整");
    if (failedEvents.has(row.values.application_source)) reasons.push("申请来源处置依据不完整");
    if (reasons.length) issues.set(row.id, reasons);
  }
  return issues;
}

// 严格读取仍在原处抛出首个错误；局部诊断不发布解码后的事实，也不读取无关的交付文档索引。
function decodeInvoiceRows(data: InvoiceRows, onInvalid?: (row: AuthorityRow) => void): InvoiceFacts {
  function read<T>(table: Entity, decode: (row: AuthorityRow) => T): T[] {
    if (!onInvalid) return rowsOf(data, table).map(decode);
    const items: T[] = [];
    for (const row of rowsOf(data, table)) {
      try { items.push(decode(row)); }
      catch { onInvalid(row); }
    }
    return items;
  }
  const parent = (line: AuthorityRow, name: string) => onInvalid ? line.values[name] : text(line, name);
  const requests = groupBy(rowsOf(data, "invoice_request_lines"), line => parent(line, "request"));
  const actual = groupBy(rowsOf(data, "actual_invoice_lines"), line => parent(line, "invoice"));
  const delivery = groupBy(onInvalid ? [] : rowsOf(data, "delivery_lines"), line => text(line, "document"));
  const facts: InvoiceFacts = {
    requests: read("invoice_requests", row => ({
      id: invoiceIds.request(row.id), kind: "invoiceRequest", direction: choice(row, "direction", ["blue", "red"]), requestNo: text(row, "request_no"), date: text(row, "date"), currency: text(row, "currency"), projectId: optional(row, "project", invoiceIds.project), packageId: optional(row, "package", invoiceIds.package), agreementId: optional(row, "agreement", invoiceIds.agreement), customerCode: nullable(row, "customer_code"), status: choice(row, "status", ["draft", "confirmed", "closed", "cancelled"]), lineIds: orderedLineIds(requests.get(row.id), invoiceIds.requestLine)
    })),
    requestLines: read("invoice_request_lines", row => ({
      id: invoiceIds.requestLine(row.id), requestId: invoiceIds.request(text(row, "request")), order: order(row), basis: choice(row, "basis", ["quantity", "amount"]), quantity: nullable(row, "quantity"), expectedNetAmount: nullable(row, "net_amount"), expectedTaxAmount: nullable(row, "tax_amount"), expectedGrossAmount: nullable(row, "gross_amount"), currency: text(row, "currency"), materialId: optional(row, "material", invoiceIds.material), customerMaterialCode: nullable(row, "customer_material_code"), materialName: text(row, "material_name"), materialUnit: text(row, "material_unit"), priceSnapshot: {
        taxBasis: choice(row, "tax_basis", ["exclusive", "inclusive"]), unitPrice: nullable(row, "unit_price"), inclusiveUnitPrice: nullable(row, "inclusive_unit_price"), taxRate: nullable(row, "tax_rate")
      }
    })),
    requestSources: read("invoice_request_sources", row => ({
      id: invoiceIds.source(row.id), requestLineId: invoiceIds.requestLine(text(row, "request_line")), source: sourceRef(data, row), originalBlueAllocationId: optional(row, "original_blue_allocation", invoiceIds.allocation), quantity: text(row, "quantity"), netAmount: text(row, "net_amount"), taxAmount: text(row, "tax_amount"), grossAmount: text(row, "gross_amount"), projectId: optional(row, "project", invoiceIds.project), packageId: optional(row, "package", invoiceIds.package), agreementId: optional(row, "agreement", invoiceIds.agreement), obligationId: optional(row, "obligation", invoiceIds.obligation), planVersionId: optional(row, "plan_version", invoiceIds.planVersion), planItemId: optional(row, "plan_item", invoiceIds.planItem)
    })),
    invoices: read("actual_invoices", row => ({
      id: invoiceIds.invoice(row.id), kind: "actualInvoice", direction: choice(row, "direction", ["blue", "red"]), invoiceNo: text(row, "invoice_no"), invoiceCode: nullable(row, "invoice_code"), date: text(row, "date"), currency: text(row, "currency"), signConvention: choice(row, "sign_convention", ["signed", "magnitude"]), originalInvoiceId: optional(row, "original_invoice", invoiceIds.invoice), agreementId: optional(row, "agreement", invoiceIds.agreement), packageId: optional(row, "package", invoiceIds.package), lineIds: orderedLineIds(actual.get(row.id), invoiceIds.actualLine)
    })),
    invoiceLines: read("actual_invoice_lines", row => ({
      id: invoiceIds.actualLine(row.id), invoiceId: invoiceIds.invoice(text(row, "invoice")), order: order(row), faceName: text(row, "face_name"), faceSpec: nullable(row, "face_spec"), faceUnit: nullable(row, "face_unit"), materialId: optional(row, "material", invoiceIds.material), redKind: row.values.red_kind === null || row.values.red_kind === "" || row.values.red_kind === undefined ? null : choice(row, "red_kind", ["physicalReturn", "priceDiscount"] as const), quantity: text(row, "quantity"), unitPrice: nullable(row, "unit_price"), taxRate: nullable(row, "tax_rate"), netAmount: text(row, "net_amount"), taxAmount: text(row, "tax_amount"), grossAmount: text(row, "gross_amount")
    })),
    allocations: read("invoice_allocations", row => {
      const kind = choice(row, "owner_kind", ["requestSource", "planItem", "columnBatch", "obligation", "project"]);
      const source = kind === "requestSource" ? requiredRow(data, "invoice_request_sources", text(row, "application_source")) : null;
      const requestLine = source ? requiredRow(data, "invoice_request_lines", text(source, "request_line")) : null;
      const owner = kind === "requestSource" ? { kind, requestId: invoiceIds.request(text(requestLine!, "request")), requestSourceId: invoiceIds.source(source!.id) } : kind === "planItem" ? { kind, planVersionId: invoiceIds.planVersion(text(row, "plan_version")), planItemId: invoiceIds.planItem(text(row, "plan_item")) } : kind === "columnBatch" ? { kind, columnBatchId: invoiceIds.batch(text(row, "column_batch")) } : kind === "obligation" ? { kind, obligationId: invoiceIds.obligation(text(row, "obligation")) } : { kind, projectId: invoiceIds.project(text(row, "project")) };
      return {
        id: invoiceIds.allocation(row.id), invoiceId: invoiceIds.invoice(text(row, "invoice")), lineId: invoiceIds.actualLine(text(row, "actual_line")), owner, originalBlueAllocationId: optional(row, "original_blue_allocation", invoiceIds.allocation), quantityEffect: text(row, "quantity"), netAmount: text(row, "net_amount"), taxAmount: text(row, "tax_amount"), grossAmount: text(row, "gross_amount"), projectId: optional(row, "project", invoiceIds.project), packageId: optional(row, "package", invoiceIds.package), agreementId: optional(row, "agreement", invoiceIds.agreement), obligationId: optional(row, "obligation", invoiceIds.obligation), applicationSourceId: optional(row, "application_source", invoiceIds.source)
      };
    }),
    adjustments: read("invoice_adjustments", row => {
      const type = choice(row, "type", ["closeQuantity", "closeRemaining", "fulfillAmount", "confirmRequest", "closeRequest", "cancelRequest", "correctInvoice"]);
      const common = { id: "evt_" + row.id, evidence: text(row, "evidence"), date: nullable(row, "date") };
      if (type === "correctInvoice")
        return { ...common, type, invoiceId: invoiceIds.invoice(text(row, "actual_invoice")) };
      if (type === "confirmRequest" || type === "closeRequest" || type === "cancelRequest")
        return { ...common, type, requestId: invoiceIds.request(text(row, "request")) };
      const requestSourceId = invoiceIds.source(text(row, "request_source"));
      if (type === "closeQuantity")
        return { ...common, type, requestSourceId, quantity: text(row, "quantity") };
      const amounts = { netAmount: text(row, "net_amount"), taxAmount: text(row, "tax_amount"), grossAmount: text(row, "gross_amount") };
      if (type === "closeRemaining")
        return { ...common, type, requestSourceId, quantity: text(row, "quantity"), ...amounts };
      return { ...common, type, requestSourceId, allocationId: invoiceIds.allocation(text(row, "actual_allocation")), ...amounts };
    }),
    documents: onInvalid ? [] : [
      ...rowsOf(data, "invoice_requests").map(row => ({
        kind: "application" as const, documentId: ids.application("app_" + row.id), lineIds: (requests.get(row.id) ?? []).map(line => invoiceIds.requestLine(line.id))
      })),
      ...rowsOf(data, "delivery_documents").map(row => {
        const instruction = isInstructionPhase(readDeliveryPhase(row.values.phase));
        const lineIds = (delivery.get(row.id) ?? []).map(line => ids.line("ln_dl_" + line.id));
        return instruction ? { kind: "instruction" as const, documentId: ids.instruction("ins_" + row.id), lineIds }
          : { kind: "delivery" as const, documentId: ids.delivery("dlv_" + row.id), lineIds };
      }),
    ],
  };
  return facts;
}
function groups(facts: InvoiceFacts) { return [facts.requests, facts.requestLines, facts.requestSources, facts.invoices, facts.invoiceLines, facts.allocations, facts.adjustments]; }
export interface InvoiceWrite {
  readonly plan: TransactionPlan;
  readonly selection: {
    readonly entity: Entity;
    readonly id: string;
    readonly tempId: string | null;
  };
}
/** 单一候选图差异转为一笔宿主事务；不保存 DTO JSON，不猜测新 canonical 身份。 */
export function invoiceTransaction(data: InvoiceRows, before: InvoiceFacts, after: InvoiceFacts, select: {
  entity: Entity;
  id: string;
}): InvoiceWrite {
  validateInvoiceFacts(after);
  // 只在写出最终图时要求每行都有来源，允许先确认再逐行组装同一笔事务。
  const sourcedLines = new Set(after.requestSources.map(source => source.requestLineId));
  for (const request of after.requests) {
    if (request.direction !== "red" || request.status !== "confirmed") continue;
    const missing = request.lineIds.find(lineId => !sourcedLines.has(lineId));
    if (missing !== undefined) {
      const line = after.requestLines.find(row => row.id === missing)!;
      throw new DomainError("red_request_source_required", `红字申请 ${request.requestNo} 第 ${line.order} 行缺少原蓝归属，请为本行分配原蓝归属或保存草稿。`);
    }
  }
  const references = new Map<string, TransactionValue>(), tempIds = new Map<string, string>();
  const earlier = groups(before), later = groups(after);
  invoiceEntities.forEach((entity, index) => {
    const existingIds = new Set<string>(earlier[index].map(record => record.id));
    later[index].forEach((record, i) => {
      const key = entity + ":" + record.id;
      if (existingIds.has(record.id)) {
        references.set(key, record.id.slice(prefixes[entity].length));
      } else {
        const tempId = "invoice_" + index + "_" + i;
        references.set(key, { entity, tempId });
        tempIds.set(key, tempId);
      }
    });
  });
  const ref = (entity: Entity, id: string | null): TransactionValue => {
    if (id === null)
      return null;
    const value = references.get(entity + ":" + id);
    if (value === undefined)
      throw new Error("开票关系指向未保存的记录");
    return value;
  };
  const external = (entity: string, id: string | null, prefix: string): string | null => {
    if (id === null)
      return null;
    if (!id.startsWith(prefix))
      throw new Error("外部关系类型不一致");
    const canonical = id.slice(prefix.length);
    requiredRow(data, entity, canonical);
    return canonical;
  };
  const common = (record: {
    projectId: string | null;
    packageId: string | null;
    agreementId: string | null;
  }) => ({
    project: external("projects", record.projectId, "prj_"), package: external("packages", record.packageId, "pkg_"), agreement: external("agreements", record.agreementId, "agr_")
  });
  function encoded(facts: InvoiceFacts): readonly (readonly {
    id: string;
    values: Values;
  }[])[] {
    return [
      facts.requests.map(r => ({
        id: r.id, values: {
          request_no: r.requestNo, direction: r.direction, date: r.date, currency: r.currency, status: r.status, customer_code: r.customerCode, ...common(r)
        }
      })),
      facts.requestLines.map(r => ({
        id: r.id, values: {
          request: ref("invoice_requests", r.requestId), order: r.order, basis: r.basis, quantity: r.quantity, net_amount: r.expectedNetAmount, tax_amount: r.expectedTaxAmount, gross_amount: r.expectedGrossAmount, currency: r.currency, material: external("materials", r.materialId, "mat_"), customer_material_code: r.customerMaterialCode, material_name: r.materialName, material_unit: r.materialUnit, tax_basis: r.priceSnapshot.taxBasis, unit_price: r.priceSnapshot.unitPrice, inclusive_unit_price: r.priceSnapshot.inclusiveUnitPrice, tax_rate: r.priceSnapshot.taxRate
        }
      })),
      facts.requestSources.map(r => {
        const s = r.source;
        return {
          id: r.id, values: {
            request_line: ref("invoice_request_lines", r.requestLineId), source_kind: s?.kind ?? "originalBlue", original_blue_allocation: ref("invoice_allocations", r.originalBlueAllocationId), quantity: r.quantity, net_amount: r.netAmount, tax_amount: r.taxAmount, gross_amount: r.grossAmount, ...common(r), obligation: external("obligations", r.obligationId, "obl_"), plan_version: external("invoice_plan_versions", r.planVersionId, "plv_"), plan_item: external("invoice_plan_items", r.planItemId, "pli_"), column_batch: s?.kind === "columnBatch" ? external("column_batches", s.columnBatchId, "col_") : null, delivery_line: s?.kind === "delivery" || s?.kind === "instructionLine" ? external("delivery_lines", s.lineId, "ln_dl_") : null, application_line: s?.kind === "application" ? ref("invoice_request_lines", s.lineId) : null, actual_line: s?.kind === "invoice" ? ref("actual_invoice_lines", s.lineId) : null
          }
        };
      }),
      facts.invoices.map(r => ({
        id: r.id, values: {
          direction: r.direction, invoice_no: r.invoiceNo, invoice_code: r.invoiceCode ?? "", date: r.date, currency: r.currency, sign_convention: r.signConvention, original_invoice: ref("actual_invoices", r.originalInvoiceId), agreement: external("agreements", r.agreementId, "agr_"), package: external("packages", r.packageId, "pkg_"), latest_evidence: ref("invoice_adjustments", [...facts.adjustments].reverse().find(e => e.type === "correctInvoice" && e.invoiceId === r.id)?.id ?? null)
        }
      })),
      facts.invoiceLines.map(r => ({
        id: r.id, values: {
          invoice: ref("actual_invoices", r.invoiceId), order: r.order, face_name: r.faceName, face_spec: r.faceSpec, face_unit: r.faceUnit, material: external("materials", r.materialId, "mat_"), red_kind: r.redKind, quantity: r.quantity, unit_price: r.unitPrice, tax_rate: r.taxRate, net_amount: r.netAmount, tax_amount: r.taxAmount, gross_amount: r.grossAmount
        }
      })),
      facts.allocations.map(r => ({
        id: r.id, values: {
          invoice: ref("actual_invoices", r.invoiceId), actual_line: ref("actual_invoice_lines", r.lineId), owner_kind: r.owner.kind, application_source: ref("invoice_request_sources", r.applicationSourceId), original_blue_allocation: ref("invoice_allocations", r.originalBlueAllocationId), quantity: r.quantityEffect, net_amount: r.netAmount, tax_amount: r.taxAmount, gross_amount: r.grossAmount, ...common(r), obligation: external("obligations", r.obligationId, "obl_"), plan_item: r.owner.kind === "planItem" ? external("invoice_plan_items", r.owner.planItemId, "pli_") : null, plan_version: r.owner.kind === "planItem" ? external("invoice_plan_versions", r.owner.planVersionId, "plv_") : null, column_batch: r.owner.kind === "columnBatch" ? external("column_batches", r.owner.columnBatchId, "col_") : null
        }
      })),
      facts.adjustments.map(r => ({
        id: r.id, values: {
          type: r.type, evidence: r.evidence, date: r.date, request: "requestId" in r ? ref("invoice_requests", r.requestId) : null, request_source: "requestSourceId" in r ? ref("invoice_request_sources", r.requestSourceId) : null, actual_invoice: r.type === "correctInvoice" ? ref("actual_invoices", r.invoiceId) : null, actual_allocation: r.type === "fulfillAmount" ? ref("invoice_allocations", r.allocationId) : null, close_remaining: r.type === "closeRemaining", quantity: "quantity" in r ? r.quantity : "0", net_amount: "netAmount" in r ? r.netAmount : "0", tax_amount: "taxAmount" in r ? r.taxAmount : "0", gross_amount: "grossAmount" in r ? r.grossAmount : "0"
        }
      })),
    ];
  }
  const old = encoded(before), next = encoded(after), operations: TransactionOperation[] = [];
  invoiceEntities.forEach((entity, index) => {
    const priorById = byId(old[index]);
    for (const record of next[index]) {
      const prior = priorById.get(record.id);
      if (!prior)
        operations.push({ kind: "create", entity, tempId: tempIds.get(entity + ":" + record.id)!, values: record.values });
      else if (JSON.stringify(prior.values) !== JSON.stringify(record.values)) {
        const row = requiredRow(data, entity, record.id.slice(prefixes[entity].length));
        operations.push({ kind: "update", entity, recordId: row.id, expectedDigest: row.digest, values: record.values });
      }
    }
    for (const prior of old[index])
      if (!references.has(entity + ":" + prior.id)) {
        const row = requiredRow(data, entity, prior.id.slice(prefixes[entity].length));
        operations.push({ kind: "delete", entity, recordId: row.id, expectedDigest: row.digest });
      }
  });
  const packages = new Set<string>(), blueAnchors = new Set<string>(), updatedAllocations = new Set<string>();
  for (const operation of operations) {
    if (operation.kind === "update" && operation.entity === "invoice_allocations")
      updatedAllocations.add(operation.recordId);
    if ((operation.kind === "create" || operation.kind === "update") &&
      (operation.entity === "invoice_request_sources" || operation.entity === "invoice_allocations") &&
      typeof operation.values.package === "string")
      packages.add(operation.values.package);
    if (operation.kind === "create" && operation.entity === "invoice_request_sources" &&
      typeof operation.values.original_blue_allocation === "string")
      blueAnchors.add(operation.values.original_blue_allocation);
  }
  // 快照与行级读守卫同笔提交，捕获编辑器读取后、预览前发生的归属变更。
  function guardRow(entity: string, row: AuthorityRow, field: string) {
    operations.push({kind: "update", entity, recordId: row.id, expectedDigest: row.digest, values: {[field]: text(row, field)}});
  }
  for (const anchorId of blueAnchors)
    if (!updatedAllocations.has(anchorId))
      guardRow("invoice_allocations", requiredRow(data, "invoice_allocations", anchorId), "owner_kind");
  for (const packageId of packages)
    guardRow("packages", requiredRow(data, "packages", packageId), "project");
  for (const row of rowsOf(data, "package_agreement_bindings"))
    if (typeof row.values.package === "string" && packages.has(row.values.package))
      guardRow("package_agreement_bindings", row, "agreement");
  if (!operations.length || operations.length > 1000)
    throw new Error("本次保存没有变更或超出单次事务范围");
  return {
    plan: { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations }, selection: { ...select, tempId: tempIds.get(select.entity + ":" + select.id) ?? null }
  };
}
export function appliedInvoiceSelection(write: InvoiceWrite, result: TransactionApplied): string {
  if (write.selection.tempId === null)
    return write.selection.id.slice(prefixes[write.selection.entity].length);
  const canonical = result.newIds[write.selection.entity]?.[write.selection.tempId];
  if (typeof canonical !== "string" || !canonical)
    throw new Error("保存已应用，但回执缺少新记录映射，请重新读取列表，不要重提");
  return canonical;
}
function canonical(id: string, prefix: string): string {
  if (!id.startsWith(prefix))
    throw new Error("关系身份类型不一致");
  return id.slice(prefix.length);
}
function packageSnapshot(data: InvoiceRows, packageId: string) {
  const pkg = requiredRow(data, "packages", packageId);
  const bindings = rowsOf(data, "package_agreement_bindings").filter(row => row.values.package === packageId);
  if (bindings.length > 1)
    throw new Error("包件存在多个合同绑定，不能猜测合同");
  return {
    packageId: invoiceIds.package(packageId), projectId: invoiceIds.project(text(pkg, "project")), agreementId: bindings[0] ? invoiceIds.agreement(text(bindings[0], "agreement")) : null
  };
}
function obligationSnapshot(data: InvoiceRows, obligationId: string) {
  const row = requiredRow(data, "obligations", canonical(obligationId, "obl_"));
  return { ...packageSnapshot(data, text(row, "package")), obligationId: invoiceIds.obligation(row.id) };
}
function requestShares(data: InvoiceRows, facts: InvoiceFacts, shares: readonly Parameters<typeof allocateRequestSources>[1]["shares"][number][]) {
  return shares.map(share => {
    if (share.blueAllocationId !== undefined) {
      const anchor = facts.allocations.find(allocation => allocation.id === share.blueAllocationId);
      if (!anchor)
        throw new Error("原蓝内部归属不存在");
      const owner = anchor.owner;
      const inherited = owner.kind === "requestSource" ? facts.requestSources.find(source => source.id === owner.requestSourceId) : null;
      return {
        ...share, projectId: anchor.projectId, packageId: anchor.packageId, agreementId: anchor.agreementId, obligationId: anchor.obligationId, planItemId: anchor.owner.kind === "planItem" ? anchor.owner.planItemId : inherited?.planItemId ?? null, planVersionId: anchor.owner.kind === "planItem" ? anchor.owner.planVersionId : inherited?.planVersionId ?? null
      };
    }
    const source = share.source;
    if (source?.kind === "delivery" || source?.kind === "instructionLine")
      checkDeliverySource(data, source.kind, canonical(source.lineId, "ln_dl_"));
    if (source?.kind === "planItem") {
      const item = requiredRow(data, "invoice_plan_items", canonical(source.planItemId, "pli_"));
      if (invoiceIds.planVersion(text(item, "plan_version")) !== source.planVersionId)
        throw new Error("计划项与计划版本不一致");
      const obligationId = invoiceIds.obligation(text(item, "obligation"));
      if (share.obligationId != null && share.obligationId !== obligationId)
        throw new Error("计划项与所选商业义务不同");
      return { ...share, ...obligationSnapshot(data, obligationId), planItemId: source.planItemId, planVersionId: source.planVersionId };
    }
    if (source?.kind === "obligation")
      return { ...share, ...obligationSnapshot(data, source.obligationId) };
    const obligation = share.obligationId == null ? null : obligationSnapshot(data, share.obligationId);
    if (source?.kind === "columnBatch") {
      const batch = requiredRow(data, "column_batches", canonical(source.columnBatchId, "col_"));
      const packageId = text(batch, "package");
      if (obligation !== null && obligation.packageId !== invoiceIds.package(packageId))
        throw new DomainError("request_source_package_mismatch", "列/批与所选商业义务分属不同包件，请选择同包件义务或分别添加来源。");
      return { ...share, ...(obligation ?? packageSnapshot(data, packageId)) };
    }
    return obligation === null ? share : { ...share, ...obligation };
  });
}
export function saveInvoiceRequest(data: InvoiceRows, facts: InvoiceFacts, input: Parameters<typeof registerInvoiceRequest>[1], sources: readonly Parameters<typeof allocateRequestSources>[1][] = []) {
  let next = registerInvoiceRequest(facts, input);
  for (const source of sources)
    next = allocateRequestSources(next, { ...source, shares: requestShares(data, next, source.shares) }).facts;
  return invoiceTransaction(data, facts, next, { entity: "invoice_requests", id: input.id });
}
export function saveActualInvoice(data: InvoiceRows, facts: InvoiceFacts, input: Parameters<typeof registerActualInvoice>[1]) { return invoiceTransaction(data, facts, registerActualInvoice(facts, input), { entity: "actual_invoices", id: input.id }); }
export function assignInvoiceRequestSources(data: InvoiceRows, facts: InvoiceFacts, requestId: string, inputs: readonly Parameters<typeof allocateRequestSources>[1][]) {
  if (!inputs.length)
    throw new Error("请先为选中行明确来源");
  let next = facts;
  for (const input of inputs) {
    if (input.requestId !== requestId)
      throw new Error("来源不属于选中申请");
    next = allocateRequestSources(next, { ...input, shares: requestShares(data, next, input.shares) }).facts;
  }
  return invoiceTransaction(data, facts, next, { entity: "invoice_requests", id: requestId });
}
function allocationShares(data: InvoiceRows, facts: InvoiceFacts, input: readonly Parameters<typeof allocateInvoiceLine>[1]["shares"][number][]) {
  return input.map(share => {
    const owner = share.owner;
    if (owner.kind === "requestSource") {
      const source = facts.requestSources.find(source => source.id === owner.requestSourceId);
      if (!source)
        throw new Error("申请来源不存在");
      return { ...share, projectId: source.projectId, packageId: source.packageId, agreementId: source.agreementId, obligationId: source.obligationId };
    }
    const anchor = facts.allocations.find(allocation => allocation.id === share.originalBlueAllocationId);
    const fromPackage = (snapshot: ReturnType<typeof packageSnapshot> | ReturnType<typeof obligationSnapshot>) => ({
      ...share, ...snapshot,
      projectId: anchor?.packageId === snapshot.packageId ? anchor.projectId ?? snapshot.projectId : snapshot.projectId,
      agreementId: anchor?.packageId === snapshot.packageId ? anchor.agreementId ?? snapshot.agreementId : snapshot.agreementId,
    });
    if (owner.kind === "obligation")
      return fromPackage(obligationSnapshot(data, owner.obligationId));
    if (owner.kind === "planItem") {
      const item = requiredRow(data, "invoice_plan_items", canonical(owner.planItemId, "pli_"));
      if (invoiceIds.planVersion(text(item, "plan_version")) !== owner.planVersionId)
        throw new Error("计划版本与计划项不同");
      return fromPackage(obligationSnapshot(data, invoiceIds.obligation(text(item, "obligation"))));
    }
    if (owner.kind === "columnBatch")
      return fromPackage(packageSnapshot(data, text(requiredRow(data, "column_batches", canonical(owner.columnBatchId, "col_")), "package")));
    const projectId = invoiceIds.project(canonical(owner.projectId, "prj_"));
    return anchor?.projectId === projectId
      ? { ...share, projectId, packageId: anchor.packageId, agreementId: anchor.agreementId, obligationId: anchor.obligationId }
      : { ...share, projectId };
  });
}
export function attributeInvoice(data: InvoiceRows, facts: InvoiceFacts, input: Parameters<typeof allocateInvoiceLine>[1]) {
  return invoiceTransaction(data, facts, allocateInvoiceLine(facts, { ...input, shares: allocationShares(data, facts, input.shares) }).facts, { entity: "actual_invoices", id: input.invoiceId });
}
/** 只替换仍为草稿的核心字段；已有 canonical 行尽量沿用，用户扩展不进入更新 payload。 */
export function editInvoiceRequest(data: InvoiceRows, facts: InvoiceFacts, input: Parameters<typeof registerInvoiceRequest>[1], sources: readonly Parameters<typeof allocateRequestSources>[1][] = [], evidence = "") {
  const previous = facts.requests.find(request => request.id === input.id);
  if (!previous || previous.status !== "draft")
    throw new Error("只能编辑未确认申请；已确认申请请明确关闭或新申请重开");
  const oldLines = facts.requestLines.filter(line => line.requestId === input.id);
  if (facts.requestSources.some(source => { const ref = source.source; return ref?.kind === "application" && oldLines.some(line => line.id === ref.lineId); }))
    throw new Error("申请行已有来源引用，不能在此替换");
  const stripped = {
    ...facts, requests: facts.requests.filter(r => r.id !== input.id), requestLines: facts.requestLines.filter(l => l.requestId !== input.id)
  };
  let next = registerInvoiceRequest(stripped, {
    ...input, status: "draft", lines: input.lines.map(line => ({ ...line, expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null }))
  });
  if (input.status === "confirmed") {
    next = confirmRequest(next, {
      id: "evt_new", requestId: input.id, evidence, lineAmounts: input.lines.map(line => {
        if (line.expectedNetAmount === null || line.expectedTaxAmount === null || line.expectedGrossAmount === null)
          throw new Error("确认申请必须补齐每行金额");
        return { lineId: line.id, netAmount: line.expectedNetAmount, taxAmount: line.expectedTaxAmount, grossAmount: line.expectedGrossAmount };
      })
    });
    for (const source of sources)
      next = allocateRequestSources(next, { ...source, shares: requestShares(data, next, source.shares) }).facts;
  }
  return invoiceTransaction(data, facts, next, { entity: "invoice_requests", id: input.id });
}
export function correctInvoice(data: InvoiceRows, facts: InvoiceFacts, input: Parameters<typeof correctActualInvoice>[1]) { return invoiceTransaction(data, facts, correctActualInvoice(facts, input), { entity: "actual_invoices", id: input.invoiceId }); }
export function amendInvoiceAllocation(data: InvoiceRows, facts: InvoiceFacts, input: Parameters<typeof correctInvoiceAllocation>[1]) {
  const old = facts.allocations.find(allocation => allocation.id === input.allocationId);
  if (!old)
    throw new Error("待更正归属不存在");
  let replacement = input.replacement;
  if (replacement) {
    const owner = replacement.owner, previous = old.owner;
    const same = owner.kind === previous.kind && (owner.kind === "requestSource" && previous.kind === "requestSource" ? owner.requestId === previous.requestId && owner.requestSourceId === previous.requestSourceId : owner.kind === "planItem" && previous.kind === "planItem" ? owner.planItemId === previous.planItemId && owner.planVersionId === previous.planVersionId : owner.kind === "columnBatch" && previous.kind === "columnBatch" ? owner.columnBatchId === previous.columnBatchId : owner.kind === "obligation" && previous.kind === "obligation" ? owner.obligationId === previous.obligationId : owner.kind === "project" && previous.kind === "project" && owner.projectId === previous.projectId);
    replacement = same ? { ...replacement, projectId: old.projectId, packageId: old.packageId, agreementId: old.agreementId, obligationId: old.obligationId } : allocationShares(data, facts, [{ ...replacement, id: old.id }])[0];
  }
  const after = correctInvoiceAllocation(facts, { ...input, replacement });
  return invoiceTransaction(data, facts, after, { entity: "actual_invoices", id: old.invoiceId });
}
export function confirmInvoiceRequest(data: InvoiceRows, facts: InvoiceFacts, input: Parameters<typeof confirmRequest>[1]) { return invoiceTransaction(data, facts, confirmRequest(facts, input), { entity: "invoice_requests", id: input.requestId }); }
export function requestAction(data: InvoiceRows, facts: InvoiceFacts, type: "closeQuantity" | "closeRemaining" | "closeRequest" | "cancelRequest", target: string, evidence: string, date: string | null, quantity = "0") {
  const id = "evt_new";
  let next: InvoiceFacts;
  if (type === "closeQuantity")
    next = closeRequestQuantity(facts, { id, requestSourceId: target, quantity, evidence, date });
  else if (type === "closeRemaining")
    next = closeRequestRemaining(facts, { id, requestSourceId: target, evidence, date });
  else if (type === "closeRequest")
    next = closeRequest(facts, { id, requestId: target, evidence, date });
  else
    next = cancelRequest(facts, { id, requestId: target, evidence, date });
  const requestId = type === "closeRequest" || type === "cancelRequest" ? target : facts.requestLines.find(line => line.id === facts.requestSources.find(source => source.id === target)?.requestLineId)?.requestId;
  if (!requestId)
    throw new Error("申请来源引用链不完整");
  return invoiceTransaction(data, facts, next, { entity: "invoice_requests", id: requestId });
}
