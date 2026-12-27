/**
 * 截至日数量核对。只读已核验的工作区行，不依赖期间金额或申请余额。
 * 日期、单位等缺项也必须能定位原行，因此不经过会整批拒绝缺项的报表构造器。
 */
import type { AuthorityRow } from "./authority.ts";
import { deliveryQuantityIssues } from "./delivery-writes.ts";
import { calendarDate } from "./domain/dates.ts";
import { formatScaled, parseDecimal, toScaled } from "./domain/decimal.ts";
import { assertSalesReturnScope, assertSalesReturnTotal, DELIVERY_PHASES } from "./domain/delivery.ts";
import { authorityRefs } from "./domain/ids.ts";
import { groupBy } from "./domain/indexes.ts";
import { actualLineEffects, invoiceIdentityKey } from "./domain/invoice.ts";
import { LINE_PURPOSES, sumDecimalStrings } from "./domain/line.ts";
import { DomainError, isCurrency, QUANTITY_MAX_SCALE } from "./domain/rules.ts";
import { invoiceDeliverySourceKind, invoiceQuantityIssues, type InvoiceRows } from "./invoice-writes.ts";
import { indexPackageMaterials } from "./package-materials.ts";
import { requestAtCutoff, rowsAsOf } from "./reports/budget.ts";
import type { ReportSource } from "./reports/dataset.ts";
import { deliveryIndex, distinctSources, textValue } from "./reports/delivery-reports-remainder.ts";

interface Selection {
  asOf: string;
  projectId?: string;
  agreementId?: string;
  packageId?: string;
  materialId?: string;
}

export interface QuantityPart {
  side: "delivery" | "invoice";
  kind: string;
  documentId: string;
  number: string;
  date: string | null;
  lineId: string;
  order: string;
  original: string | null;
  unit: string | null;
  effect: string | null;
  shareId: string | null;
  quantity: string | null;
  reason: string;
  sources: ReportSource[];
}

export interface QuantityComparison {
  key: string;
  projectId: string | null;
  agreementId: string | null;
  packageId: string | null;
  materialId: string | null;
  scope: string;
  material: string;
  unit: string | null;
  currency: string | null;
  condition: string;
  delivery: string | null;
  invoice: string | null;
  difference: string | null;
  direction: "交付多" | "票量多" | "相等" | "待核对";
  reasons: string[];
  lines: QuantityPart[];
}

type Row = AuthorityRow | undefined;
const field = (row: Row, name: string) => textValue(row?.values[name]);
const returnSnapshot = (row: AuthorityRow) => ({
  materialId: field(row, "material"), unit: field(row, "unit"), currency: field(row, "currency"),
  projectId: field(row, "project"), packageId: field(row, "package"),
});
const unique = (ids: (string | null)[]) => [...new Set(ids.filter((id): id is string => id !== null))].sort();
const only = (ids: string[]) => ids.length === 1 ? ids[0] : null;
const dateOf = (row: Row) => {
  try { return calendarDate(field(row, "date") ?? ""); } catch { return null; }
};
const quantity = (raw: string | null): bigint | null => {
  if (raw === null) return null;
  try {
    const decimal = toScaled(parseDecimal(raw, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true }));
    return decimal.value * 10n ** BigInt(QUANTITY_MAX_SCALE - decimal.scale);
  } catch { return null; }
};
const display = (value: bigint | null) => value === null ? null :
  formatScaled({ value, scale: QUANTITY_MAX_SCALE }).replace(/\.?0+$/, "");
const amountField = (row: Row, name: string) => field(row, name)?.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "") ?? null;

function invoiceEffect(header: Row, line: AuthorityRow): bigint | null {
  const direction = field(header, "direction"), signConvention = field(header, "sign_convention");
  const redKind = field(line, "red_kind");
  if ((direction !== "red" && direction !== "blue") || (signConvention !== "signed" && signConvention !== "magnitude")
      || (direction === "red" && redKind !== "physicalReturn" && redKind !== "priceDiscount")) return null;
  try {
    return quantity(actualLineEffects({ direction, signConvention }, {
      redKind: redKind === "physicalReturn" || redKind === "priceDiscount" ? redKind : null,
      quantity: field(line, "quantity") ?? "", netAmount: field(line, "net_amount") ?? "",
      taxAmount: field(line, "tax_amount") ?? "", grossAmount: field(line, "gross_amount") ?? "",
    }).quantityEffect);
  } catch { return null; }
}

// 按分配和申请的各自类型检查必填引用。其他行的项目、物料等快照不能补作来源依据。
function checkInvoiceReference(record: AuthorityRow, type: "owner_kind" | "source_kind", problems: Set<string>) {
  const source = type === "source_kind";
  const required = (key: string, name: string) => {
    if (!field(record, key)) problems.add((source ? "申请来源" : "实票归属") + "缺少" + name);
  };
  const kind = field(record, type);
  switch (kind) {
    case "obligation": return required("obligation", "义务");
    case "columnBatch": return required("column_batch", "列批");
    case "planItem":
      required("plan_version", "计划版本");
      return required("plan_item", "计划项");
  }
  if (source) {
    switch (kind) {
      case "invoice": return required("actual_line", "票面行");
      case "application": return required("application_line", "申请行");
      case "instructionLine": return required("delivery_line", "指令行");
      case "delivery": return required("delivery_line", "交付行");
      case "originalBlue": return required("original_blue_allocation", "原蓝归属");
    }
  } else {
    if (kind === "project") return required("project", "项目");
    if (kind === "requestSource") return required("application_source", "申请来源");
  }
  problems.add(source ? "申请来源类型未明确" : "实票归属类型未明确");
}

interface Item {
  part: QuantityPart;
  value: bigint | null;
  condition: { key: string; label: string; version: string | null; price: string | null; rate: string | null };
}
const pendingRedReasons = {
  header: "本组蓝票关联的红票仅有票头，票面行缺失",
  unclassified: "本组蓝票关联的红票未分类，数量效果待核对",
  uncertain: "本组蓝票关联的红票数量缺失、为零或方向异常，请核对原行",
  remainder: "本组蓝票关联的红票还有未分配的数量红冲",
};
type PendingRed = { blueId: string; cause: keyof typeof pendingRedReasons };

interface Group {
  key: string;
  projectId: string | null;
  agreementId: string | null;
  packageId: string | null;
  materialId: string | null;
  scope: string;
  material: string;
  unit: string | null;
  currency: string | null;
  items: Item[];
  reasons: Set<string>;
}

export function buildQuantityComparison(rows: InvoiceRows, selection: Selection): QuantityComparison[] {
  const asOf = calendarDate(selection.asOf), index = deliveryIndex(rows);
  const children = (table: string, foreignKey: string) => groupBy(rows[table] ?? [], row => field(row, foreignKey));
  const deliverySources = children("delivery_sources", "owner_line");
  // 分配以原行和原单的双重身份为准。找不到对应行的分配仍须展示，不能按另一张票的原量解释它。
  const detached: AuthorityRow[] = [];
  const allocations = groupBy(rows.invoice_allocations ?? [], share => {
    const line = index.row("actual_invoice_lines", field(share, "actual_line"));
    if (line && field(line, "invoice") === field(share, "invoice")) return line.id;
    detached.push(share);
    return null;
  });
  const duplicates = new Set<string>();
  const identities = groupBy(rows.actual_invoices ?? [], invoice => {
    const date = dateOf(invoice), number = field(invoice, "invoice_no");
    if (!number || (date && date > asOf)) return null;
    return invoiceIdentityKey(field(invoice, "invoice_code"), number);
  });
  for (const invoices of identities.values()) {
    if (invoices.length > 1) for (const invoice of invoices) duplicates.add(invoice.id);
  }

  // 按已确认的退回原行累计，不重复计算拆分来源。超限时不能猜测哪一份有效。
  const returnIssues = new Map<string, string>();
  const returns = groupBy(rows.delivery_lines, line => {
    if (field(line, "purpose") !== "salesReturn") return null;
    const document = index.row("delivery_documents", field(line, "document")), date = dateOf(document);
    return field(document, "phase") === "delivery_confirmed" && date && date <= asOf ? field(line, "original_line") : null;
  });
  for (const [originalId, lines] of returns) {
    const original = index.row("delivery_lines", originalId);
    if (!original) continue;
    const date = dateOf(index.row("delivery_documents", field(original, "document")));
    if (!date || date > asOf) { returnIssues.set(originalId, "原交付日期缺失、无效或晚于截至日"); continue; }
    try {
      const values = lines.map(line => field(line, "quantity") ?? "");
      if (values.some(value => (quantity(value) ?? 0n) <= 0n)) returnIssues.set(originalId, "退回累计数量无法核实");
      else assertSalesReturnTotal(originalId, field(original, "quantity") ?? "", sumDecimalStrings(values));
    } catch (error) {
      returnIssues.set(originalId, error instanceof DomainError && error.code === "delivery_return_excess"
        ? "同一原行的累计退回数量超过交付数量" : "原交付或退回累计数量无法核实");
    }
  }
  // 按截至日核实所有关联，再筛选呈现。保留原始行便于追溯，被截止日截断的关联不能作为确定归属。
  const events = children("invoice_adjustments", "request");
  const settlements = children("invoice_adjustments", "request_source");
  const hasAmounts = new Set((rows.invoice_request_lines ?? []).filter(line => field(line, "net_amount") !== null)
    .map(line => field(line, "request")));
  const hasInstruction = rows.delivery_sources?.some(row => row.values.instruction_source || row.values.transferred_from);
  const hasAllocation = allocations.size > 0 || detached.length > 0;
  const snapshot = hasInstruction || hasAllocation ? rowsAsOf(rows, asOf) : null;
  const issuesBySource = hasInstruction && snapshot ? deliveryQuantityIssues(snapshot.rows,
    new Set(snapshot.dangling.filter(link => link.entity === "delivery_sources").map(link => link.id))) : new Map<string, string>();
  function allocationIssues() {
    if (!snapshot || !hasAllocation) return new Map<string, string[]>();
    const problems = invoiceQuantityIssues(snapshot.rows, (request, id) => {
      try {
        calendarDate(request.date);
        return requestAtCutoff(request, events.get(id) ?? [], asOf, hasAmounts.has(id)).status;
      } catch { return "unknown"; }
    });
    for (const link of snapshot.dangling) if (link.entity === "invoice_allocations")
      problems.set(link.id, ["截至日尚无对应申请来源或原蓝归属"]);
    return problems;
  }
  const issuesByShare = allocationIssues();

  function checkRequestShare(owner: AuthorityRow, source: AuthorityRow, requestLine: AuthorityRow, request: AuthorityRow,
    direction: string | null, faceUnit: string | null, problems: Set<string>) {
    const requested = field(request, "direction"), original = field(source, "original_blue_allocation");
    if ((requested !== "red" && requested !== "blue") || requested !== direction)
      problems.add("申请方向缺失或与实票方向冲突");
    if (requested === "red" && (field(source, "source_kind") !== "originalBlue" || !original))
      problems.add("红申请缺少原蓝归属");
    if ((requested === "blue" && (original || field(source, "source_kind") === "originalBlue"))
        || original !== field(owner, "original_blue_allocation"))
      problems.add("实票与申请的原蓝归属冲突");
    const basis = field(requestLine, "basis");
    const total = quantity(field(requestLine, "quantity")), portion = quantity(field(source, "quantity"));
    const allocated = quantity(field(owner, "quantity"));
    if (basis === "amount") {
      if (total !== 0n || portion !== 0n) problems.add("金额型申请行与来源数量必须明确为零");
      if (allocated !== 0n) problems.add("金额型申请来源不能承接实票数量");
    } else if (basis === "quantity") {
      if (!faceUnit || field(requestLine, "material_unit") !== faceUnit) problems.add("申请与票面单位冲突");
      if (total === null || total <= 0n) problems.add("申请行数量无效");
      if (portion === null || portion <= 0n) problems.add("数量型申请来源缺少有效正数量");
    } else problems.add("申请行数量口径缺失或无效");
  }

  const groups = new Map<string, Group>();
  const byMaterial = new Map<string, Group[]>();
  const paired = new Set<string>();
  const ambiguous = new Set<string>();
  // 缺项原行独立展示。缺失的维度只用于寻找可能受影响的组，不补作历史归属。
  const incomplete = new Map<string, Set<Group>>();
  const missingFaces = new Set<Group>();
  const pendingRedByBlue = new Map<string, Map<Group, string>>();
  const unmatched = new Set<Group>();
  const label = (entity: string, ids: string[]) => ids.map(id => {
    const row = index.row(entity, id);
    const text = ["code", "name", "spec"].map(key => field(row, key)).filter(Boolean).join(" / ");
    return text ? text + "（" + id + "）" : id;
  }).join("、") || "未明确";

  // 不同快照身份不可合并。冲突项单独显示候选身份，不把任一候选当作已确定的归属。
  function group(projects: string[], agreements: string[], packages: string[], materials: string[], unit: string | null,
    currency: string | null, sharedRest = false, incompleteScope = false, redLink?: PendingRed) {
    const filters: [string | undefined, string[]][] = [
      [selection.projectId, projects], [selection.agreementId, agreements],
      [selection.packageId, packages], [selection.materialId, materials],
    ];
    let needsMatch = false;
    for (const [selected, candidates] of filters) {
      if (!selected || candidates.includes(selected)) continue;
      if (candidates.length) return;
      // 同一原行的余量可随已选份额追溯。其他缺项须有相交依据，包件现项目仅作查找入口。
      if (sharedRest) continue;
      if (!incompleteScope && !redLink) return;
      if (candidates === projects && packages.some(pkg => field(index.row("packages", pkg), "project") === selected)) continue;
      needsMatch = true;
    }
    // 同一原蓝下的不同待核原因也须分列，保留各自的票头或真实票面。
    const family = JSON.stringify([projects, agreements, packages, materials, ...(redLink ? [redLink] : [])]);
    const key = JSON.stringify([family, unit, currency]);
    let entry = groups.get(key);
    if (!entry) {
      entry = {
        key, projectId: only(projects), agreementId: only(agreements), packageId: only(packages), materialId: only(materials),
        scope: ["项目 " + label("projects", projects), "合同 " + label("agreements", agreements), "包件 " + label("packages", packages)].join(" · "),
        material: label("materials", materials), unit, currency, items: [], reasons: new Set(),
      };
      groups.set(key, entry);
      const siblings = byMaterial.get(family) ?? [];
      siblings.push(entry); byMaterial.set(family, siblings);
      if (needsMatch) unmatched.add(entry);
      else for (const pkg of packages) for (const material of materials) paired.add(JSON.stringify([pkg, material]));
    }
    return entry;
  }

  function readPart(side: QuantityPart["side"], record: { line: AuthorityRow } | { orphan: AuthorityRow } | { header: AuthorityRow }) {
    const line = "line" in record ? record.line : undefined, orphan = "orphan" in record ? record.orphan : undefined;
    const headerOnly = "header" in record;
    const ticket = side === "invoice", headerTable = ticket ? "actual_invoices" : "delivery_documents";
    const lineTable = ticket ? "actual_invoice_lines" : "delivery_lines";
    const documentId = headerOnly ? record.header.id : field(line ?? orphan, ticket ? "invoice" : "document");
    const lineId = line?.id ?? field(orphan, ticket ? "actual_line" : "owner_line");
    const header = index.row(headerTable, documentId), date = dateOf(header);
    if (date && date > asOf) return;
    const phase = DELIVERY_PHASES.find(value => value === field(header, "phase"));
    const purpose = LINE_PURPOSES.find(value => value === field(line, "purpose")), returned = !ticket && purpose === "salesReturn";
    if (!ticket && ((phase && phase !== "delivery_confirmed") || (purpose && purpose !== "normal" && !returned))) return;
    const direction = field(header, "direction"), red = ticket && direction === "red";
    const redKind = red ? field(line, "red_kind") : null;
    const discount = redKind === "priceDiscount", physical = redKind === "physicalReturn";
    const code = headerOnly ? field(header, "invoice_code") : null;
    const kind = headerOnly ? (red ? "红票" : direction === "blue" ? "蓝票" : "方向未明实票") + "（仅票头）" + (code ? " · 票据代码 " + code : "")
      : orphan ? (ticket ? "票面行待核对" : "交付来源待核对")
      : ticket ? direction === "blue" ? "蓝票" : !red ? "票据方向待核对" : discount ? "红票折让" : physical ? "数量红冲" : "红票未分类"
      : !phase ? "交付阶段待核对" : !purpose ? "用途待核对" : returned ? "销售退回" : "正常交付";
    const unit = field(line, ticket ? "face_unit" : "unit"), currency = field(ticket ? header : line, "currency");
    const original = field(line, "quantity"), raw = quantity(original);
    const effect = !line ? null : ticket ? invoiceEffect(header, line) : returned && raw !== null ? -raw : raw;
    const issues: string[] = [];
    if (headerOnly) issues.push("票面行缺失，无法核实实票数量效果");
    if (orphan) {
      if (!ticket) issues.push("交付来源缺少所属行，无法核实单据阶段");
      else issues.push(index.row(lineTable, lineId) ? "实票分配与票面行所属原单冲突" : "票面行缺失，分配数量不能替代票面");
    }
    if (ticket && header && duplicates.has(header.id)) issues.push("票据身份重复，代码与号码相同");
    if (returned) {
      const reason = returnIssues.get(field(line, "original_line") ?? "");
      if (reason) issues.push(reason);
    }
    if (!header) issues.push(ticket ? "实票原单缺失" : "交付原单缺失，无法确认阶段");
    else if (!ticket && !phase) issues.push("交付阶段缺失或无效");
    if (!ticket && !purpose) issues.push("交付用途缺失或无效");
    // 合行可没有唯一包件，但项目快照和物料必须由真实交付行自己提供。
    let invalidMaterial = false;
    if (!ticket && line) {
      if (!field(line, "project")) issues.push("交付原行缺少项目快照");
      try { authorityRefs.material(line.values.material); }
      catch (error) {
        if (!(error instanceof DomainError)) throw error;
        invalidMaterial = true;
        issues.push("交付原行物料标识缺失或无效");
      }
    }
    if (!date) issues.push("业务日期缺失或无效");
    if (!headerOnly && !unit && !discount) issues.push(ticket ? "票面缺单位" : "交付行缺单位");
    if (!isCurrency(currency)) issues.push("币种缺失或无效");
    if (line && red && !discount && !physical) issues.push("红票未分类");
    if (!headerOnly && !discount && (effect === null || effect === 0n)) issues.push(ticket ? "票面无可核对数量" : "交付数量缺失或无效");
    else if (effect !== null && ((red || returned) ? effect > 0n : effect < 0n)) issues.push("数量方向与业务类型冲突");

    // 原行只分解一次。实票归属量已是带符号的数量效果，销售退回的来源量仍是正数。
    const shares = orphan ? [orphan] : (ticket ? allocations : deliverySources).get(lineId ?? "") ?? [];
    const parts = shares.map(share => {
      const value = quantity(field(share, "quantity"));
      return { share, value: returned && value !== null ? -value : value };
    });
    const assigned = parts.reduce((sum, part) => sum + (part.value ?? 0n), 0n);
    const rest = effect === null ? null : effect - assigned;
    if (parts.some(({ value }) => value === null || ((red || returned) ? value > 0n : value < 0n))
        || (rest !== null && ((red || returned) ? rest > 0n : rest < 0n))) issues.push("分配数量与原行冲突");
    const related: Group[] = [];
    function add(share: Row, value: bigint | null) {
      const problems = new Set(issues);
      const refs: [string, string | null][] = [[headerTable, documentId], [lineTable, lineId]];
      const link = (table: string, id: string | null) => {
        if (id === null) return;
        refs.push([table, id]);
        const row = index.row(table, id);
        if (!row) problems.add("关联记录缺失 " + id);
        return row;
      };
      if (share) refs.push([ticket ? "invoice_allocations" : "delivery_sources", share.id]);
      const owners: Row[] = [header, line, share];
      let basis = line;
      if (returned) {
        const originalLine = link("delivery_lines", field(line, "original_line"));
        const originalHeader = link("delivery_documents", field(originalLine, "document"));
        if (field(originalHeader, "phase") !== "delivery_confirmed" || field(originalLine, "purpose") !== "normal")
          problems.add("退回缺原正常交付");
        else if (line && originalLine) {
          try { assertSalesReturnScope(returnSnapshot(line), returnSnapshot(originalLine), field(header, "agreement"), field(originalHeader, "agreement")); }
          catch (error) {
            if (!(error instanceof DomainError)) throw error;
            problems.add(error.message);
          }
        }
        owners.push(originalLine, originalHeader);
        if (originalLine) basis = originalLine;
      }
      if (ticket && share && field(share, "invoice") !== documentId) problems.add("归属与票头冲突");
      if (!ticket && share && !field(share, "obligation")) problems.add("交付来源缺少义务");
      const anchor = red ? link("invoice_allocations", field(share, "original_blue_allocation")) : undefined;
      const blue = red ? link("actual_invoices", field(header, "original_invoice")) : undefined;
      if (red && !headerOnly) {
        const blueLine = link("actual_invoice_lines", field(anchor, "actual_line"));
        if (!blue || field(blue, "direction") !== "blue" || field(anchor, "invoice") !== blue.id || field(blueLine, "invoice") !== blue.id)
          problems.add("原蓝票或原蓝归属不明确");
        if (field(anchor, "obligation") && field(share, "obligation") && field(anchor, "obligation") !== field(share, "obligation"))
          problems.add("红票与原蓝归属的义务冲突");
        if (blue && duplicates.has(blue.id)) problems.add("原蓝票据身份重复，无法核实红冲归属");
        const blueDate = dateOf(blue);
        if (!blueDate || blueDate > asOf) problems.add("截至日无法核实原蓝票日期");
        // 未分配票面和分配后的余量没有原蓝份额，不能把原蓝票头的归属填到红票。
        if (share) owners.push(blue, blueLine, anchor);
        if (blueLine) basis = blueLine;
      }
      for (const owner of [share, anchor]) {
        if (!owner) continue;
        if (ticket) {
          checkInvoiceReference(owner, "owner_kind", problems);
          for (const reason of issuesByShare.get(owner.id) ?? []) problems.add(reason);
        }
        const source = link("invoice_request_sources", field(owner, "application_source"));
        if (field(owner, "owner_kind") === "requestSource" && !source && field(owner, "application_source")) problems.add("申请来源缺失");
        if ((owner === anchor || (ticket && direction === "blue")) && field(owner, "original_blue_allocation"))
          problems.add("蓝票归属不应关联原蓝分配");
        if (source) {
          if (field(owner, "owner_kind") !== "requestSource") problems.add("实票归属类型与申请来源冲突");
          checkInvoiceReference(source, "source_kind", problems);
          const requestLine = link("invoice_request_lines", field(source, "request_line"));
          const request = link("invoice_requests", field(requestLine, "request"));
          owners.push(source, requestLine, request);
          if (request) for (const event of events.get(request.id) ?? []) refs.push(["invoice_adjustments", event.id]);
          for (const event of settlements.get(source.id) ?? []) {
            const date = dateOf(event);
            if (!date || date <= asOf) refs.push(["invoice_adjustments", event.id]);
          }
          // 红票还要核实原蓝份额本身，沿用蓝票的方向、票面单位和分配数量。
          if (!requestLine || !request) problems.add("申请来源关联不完整");
          else checkRequestShare(owner, source, requestLine, request, owner === anchor ? "blue" : direction,
            owner === anchor ? field(basis, "face_unit") : unit, problems);
          if (field(owner, "obligation") && field(source, "obligation") && field(owner, "obligation") !== field(source, "obligation"))
            problems.add("实票归属与申请义务冲突");
          const fromDelivery = link("delivery_lines", field(source, "delivery_line"));
          const fromApplication = link("invoice_request_lines", field(source, "application_line"));
          const fromInvoice = link("actual_invoice_lines", field(source, "actual_line"));
          const document = link("delivery_documents", field(fromDelivery, "document"));
          const application = link("invoice_requests", field(fromApplication, "request"));
          const invoice = link("actual_invoices", field(fromInvoice, "invoice"));
          const sourceKind = field(source, "source_kind");
          if (fromDelivery && (sourceKind === "delivery" || sourceKind === "instructionLine")) {
            const phase = DELIVERY_PHASES.find(value => value === field(document, "phase"));
            if (!phase || invoiceDeliverySourceKind(phase) !== sourceKind) problems.add("申请来源的交付或指令原单阶段不符");
          }
          if ((fromApplication && !application) || (fromInvoice && !invoice)) problems.add("申请来源缺少原单");
          owners.push(fromDelivery, document, fromApplication, application, fromInvoice, invoice);
        }
        for (const record of [owner, source]) {
          if (!record) continue;
          const batch = link("column_batches", field(record, "column_batch"));
          const item = link(ticket ? "invoice_plan_items" : "delivery_plan_items", field(record, "plan_item"));
          const version = field(record, "plan_version") ?? field(item, "plan_version");
          const plan = link(ticket ? "invoice_plan_versions" : "delivery_plan_versions", version);
          owners.push(link(ticket ? "invoice_series" : "delivery_series", field(plan, "series")));
          if (item && field(record, "obligation") && field(item, "obligation") !== field(record, "obligation"))
            problems.add("来源计划义务冲突");
          if (item && field(item, "plan_version") !== version) problems.add("来源计划版本冲突");
          owners.push(batch, link("obligations", field(record, "obligation")), link("obligations", field(item, "obligation")));
        }
      }
      if (!ticket && share) {
        const reason = issuesBySource.get(share.id);
        if (reason) problems.add(reason);
        // 只追溯原指令，不把指令或转移前的快照补作实际交付的归属。
        const seen = new Set([share.id]);
        let prior = field(share, "instruction_source") ?? field(share, "transferred_from");
        while (prior && !seen.has(prior)) {
          seen.add(prior);
          const source = link("delivery_sources", prior);
          const originalLine = link("delivery_lines", field(source, "owner_line"));
          link("delivery_documents", field(originalLine, "document"));
          prior = field(source, "transferred_from");
        }
      }
      const ids = (name: string) => unique(owners.map(row =>
        invalidMaterial && row === line && name === "material" ? null : field(row, name)));
      const priceVersions = ids("price_version");
      for (const id of priceVersions) owners.push(link("price_versions", id));
      if (priceVersions.length > 1) problems.add("价格版本冲突");
      const packages = ids("package"), materials = ids("material"), agreements = ids("agreement");
      const packageRows = packages.map(id => link("packages", id));
      let projects = ids("project");
      // 仅存票头和缺快照的交付保留原始范围，不能把包件现项目当作历史归属。
      if (ticket && !headerOnly && !projects.length) projects = unique(packageRows.map(pkg => field(pkg, "project")));
      for (const id of projects) link("projects", id);
      for (const id of agreements) link("agreements", id);
      for (const id of materials) link("materials", id);
      if (!packages.length) problems.add("未归属包件");
      if (!projects.length) problems.add("项目未明确");
      if (!materials.length) problems.add("物料未明确");
      if (packages.length > 1 || projects.length > 1 || agreements.length > 1 || materials.length > 1)
        problems.add("项目、合同、包件或物料关联冲突");
      if (unique([...ids("currency"), ...ids("unpriced_currency")]).length > 1) problems.add("来源币种冲突");
      if (!discount && unique([...ids("unit"), ...ids("face_unit")]).length > 1) problems.add("来源单位冲突");
      if (!headerOnly && !share && ticket && !discount) problems.add("实票数量未分配");
      if (!share && !packages.length && shares.length) problems.add("多来源余量无法归属包件");
      const sharedRest = !share && related.length > 0 && problems.size > 0;
      if (sharedRest && (!packages.length || !materials.length)) problems.add("此为原行总余量，不归入所选范围");
      // 合同可以合法留空。只有待核实的缺项来源影响同范围下的合同，不把明确的历史无合同行改归现合同。
      const hasScope = projects.length > 0 || agreements.length > 0 || packages.length > 0;
      // 仅原蓝可追溯时，未分配部分按真实状态提示。不能从票面正负或零推断红票分类。
      // 有明确份额的部分按各自归属核实，价格折让已确定没有数量效果。
      const redLink: PendingRed | undefined = !hasScope && !share && !discount && blue && field(blue, "direction") === "blue"
        ? { blueId: blue.id, cause: headerOnly ? "header" : !physical ? "unclassified"
          : value === null || value >= 0n ? "uncertain" : "remainder" } : undefined;
      const incompleteScope = !discount && problems.size > 0 && hasScope
        && (!projects.length || !agreements.length || !packages.length || !materials.length);
      // 价格折让没有实物数量。沿已核对原蓝的单位展示零效果，不从名称推测缺失的票面单位。
      const target = group(projects, agreements, packages, materials, discount ? field(basis, "face_unit") ?? unit : unit,
        currency, sharedRest, incompleteScope, redLink);
      if (!target) return;
      if (redLink) {
        const pending = pendingRedByBlue.get(redLink.blueId) ?? new Map<Group, string>();
        pending.set(target, pendingRedReasons[redLink.cause]);
        pendingRedByBlue.set(redLink.blueId, pending);
      }
      if (share) related.push(target);
      if (headerOnly) missingFaces.add(target);
      if (incompleteScope) {
        for (const project of projects.length ? projects : [null]) for (const pkg of packages.length ? packages : [null])
          for (const agreement of agreements.length ? agreements : [null])
            for (const material of materials.length ? materials : [null]) {
              const key = JSON.stringify([project, agreement, pkg, material]);
              const entries = incomplete.get(key) ?? new Set<Group>();
              entries.add(target); incomplete.set(key, entries);
            }
      }
      // 冲突项不进入任一候选的小计，也不能让另一边误报完整零。
      if (packages.length > 1 || projects.length > 1 || agreements.length > 1 || materials.length > 1) {
        for (const project of projects) for (const pkg of packages) for (const material of materials)
          for (const agreement of agreements.length ? agreements : [null])
            ambiguous.add(JSON.stringify([project, agreement, pkg, material]));
      }
      const version = only(priceVersions), note = field(basis, "price_note"), tax = field(basis, "tax_basis");
      const price = amountField(basis, "unit_price"), rate = amountField(basis, "tax_rate");
      const label = [version && "价格版本 " + version, note && "依据 " + note, tax && (tax === "inclusive" ? "含税" : "无税"),
        price && "单价 " + price, rate && "税率 " + rate].filter(Boolean).join(" · ") || "价格条件未注明";
      const condition = { key: JSON.stringify([version, note, tax, price, rate]), version, price, rate, label };
      target.items.push({ value, condition, part: {
        side, kind, documentId: documentId ?? "", number: field(header, ticket ? "invoice_no" : "document_no") ?? "",
        date, lineId: lineId ?? "", order: String(line?.values.order ?? "—"), original, unit, effect: display(effect),
        shareId: share?.id ?? null, quantity: display(value), reason: [...problems].join("、"),
        sources: distinctSources(index.sources(...refs)),
      } });
    }
    for (const part of parts) add(part.share, part.value);
    if (!parts.length || (rest !== null && rest !== 0n)) {
      add(undefined, rest);
      if (ticket || !field(line, "package")) for (const target of related)
        target.reasons.add(ticket ? "此票面还有未分配数量" : "此交付行还有未归属数量");
    }
  }

  for (const line of rows.delivery_lines) readPart("delivery", { line });
  // 每张实票优先展示真实票面和残存分配。二者都没有时只列票头，不补造行或份额。
  const represented = new Set<string | null>();
  for (const line of rows.actual_invoice_lines) {
    represented.add(field(line, "invoice"));
    readPart("invoice", { line });
  }
  for (const orphan of detached) {
    represented.add(field(orphan, "invoice"));
    readPart("invoice", { orphan });
  }
  for (const header of rows.actual_invoices ?? []) if (!represented.has(header.id)) readPart("invoice", { header });
  for (const orphan of rows.delivery_sources ?? []) {
    if (!index.row("delivery_lines", field(orphan, "owner_line"))) readPart("delivery", { orphan });
  }

  // 无实际单据时仅对有明确包件物料依据的组合给出已知零。指令和计划自身不贡献数量。
  for (const [pkg, links] of indexPackageMaterials(rows)) {
    const project = field(index.row("packages", pkg), "project");
    const bindings = index.bindings.get(pkg) ?? [];
    const binding = bindings.length === 1 ? bindings[0] : undefined;
    const bound = field(binding, "bound_date");
    if (bound) { try { calendarDate(bound); } catch { continue; } }
    const agreement = !bound || bound <= asOf ? field(binding, "agreement") : null;
    for (const material of links.keys()) {
      if (paired.has(JSON.stringify([pkg, material]))) continue;
      const unit = field(index.row("materials", material), "unit");
      if (!project || !unit || bindings.length > 1) continue;
      group([project], agreement ? [agreement] : [], [pkg], [material], unit, field(index.row("agreements", agreement), "currency"));
    }
  }

  // 各维度只查同一身份或缺项。合同可跨项目，不能据此填入项目或包件，也不能只凭物料关联。
  if (incomplete.size) for (const entry of groups.values()) {
    if (!entry.projectId || !entry.packageId || !entry.materialId || unmatched.has(entry)) continue;
    for (const project of [entry.projectId, null]) for (const pkg of [entry.packageId, null])
      for (const agreement of entry.agreementId ? [entry.agreementId, null] : [null])
        for (const material of [entry.materialId, null]) {
          const key = JSON.stringify([project, agreement, pkg, material]);
          for (const pending of incomplete.get(key) ?? []) {
            if (pending === entry || (entry.unit && pending.unit && entry.unit !== pending.unit)) continue;
            if (isCurrency(entry.currency) && isCurrency(pending.currency) && entry.currency !== pending.currency) continue;
            unmatched.delete(pending);
            entry.reasons.add(missingFaces.has(pending) ? "相关实票的票面行缺失，请核对单列票头"
              : !project && !pkg ? "同合同另有项目和包件未明确的原行，单列待核对"
              : !project ? "同包件另有缺少项目快照的原行，单列待核对"
              : !pkg ? "同项目另有包件未明确的原行，单列待核对"
              : !material ? "同包件另有未明确物料的原行，单列待核对"
              : "同包件同物料另有合同未明确的原行，单列待核对");
          }
        }
  }
  // 截至日及筛选后逐份核对原蓝。缺项允许追溯，已明确不同的物料、单位和币种不能混入。
  if (pendingRedByBlue.size) for (const entry of groups.values()) {
    if (unmatched.has(entry)) continue;
    for (const { part } of entry.items) {
      if (part.side !== "invoice") continue;
      for (const [pending, reason] of pendingRedByBlue.get(part.documentId) ?? []) {
        if (entry.materialId && pending.materialId && entry.materialId !== pending.materialId) continue;
        if (entry.unit && pending.unit && entry.unit !== pending.unit) continue;
        if (isCurrency(entry.currency) && isCurrency(pending.currency) && entry.currency !== pending.currency) continue;
        unmatched.delete(pending);
        entry.reasons.add(reason);
      }
    }
  }
  const results: QuantityComparison[] = [];
  for (const siblings of byMaterial.values()) {
    const units = new Set(siblings.map(row => row.unit)), currencies = new Set(siblings.map(row => row.currency));
    for (const entry of siblings) {
      if (unmatched.has(entry)) continue;
      const { items, reasons, ...base } = entry;
      if (ambiguous.has(JSON.stringify([entry.projectId, entry.agreementId, entry.packageId, entry.materialId])))
        reasons.add("另有关联冲突的原行，单列待核对");
      // 同一侧存在多种计价条件时，保留各条件的已知小计，不能把另一侧推定分摊给它们。
      const delivery = new Map<string, Item["condition"]>(), invoice = new Map<string, Item["condition"]>();
      for (const item of items) (item.part.side === "delivery" ? delivery : invoice).set(item.condition.key, item.condition);
      const both = delivery.size > 0 && invoice.size > 0;
      if (units.size > 1 && (!both || units.has(null))) reasons.add("原始单位不同或缺失，分列核对");
      if (currencies.size > 1 && (!both || currencies.has(null))) reasons.add("币种不同或缺失，分列核对");
      const split = delivery.size > 1 || invoice.size > 1;
      if (split) reasons.add("多种价格条件，无法确定两边对应关系");
      else if (both) {
        const [left] = delivery.values(), [right] = invoice.values();
        if ((left.version && right.version && left.version !== right.version) ||
            (left.price && right.price && left.price !== right.price) || (left.rate && right.rate && left.rate !== right.rate))
          reasons.add("两侧明确价格条件不一致，分列核对");
      }
      const buckets = split ? groupBy(items, item => item.part.side + item.condition.key) : new Map([["", items]]);
      for (const [conditionKey, bucket] of buckets) {
        const problems = new Set(reasons);
        let delivered: bigint | null = null, invoiced: bigint | null = null;
        for (const { part, value } of bucket) {
          if (part.reason) problems.add(part.reason);
          else if (value !== null) {
            if (part.side === "delivery") delivered = (delivered ?? 0n) + value;
            else invoiced = (invoiced ?? 0n) + value;
          }
        }
        if (!problems.size) { delivered ??= 0n; invoiced ??= 0n; }
        const difference = problems.size ? null : (delivered ?? 0n) - (invoiced ?? 0n);
        const condition = split ? bucket[0].condition.label : "";
        results.push({ ...base, key: JSON.stringify([base.key, conditionKey]), condition,
          delivery: display(delivered), invoice: display(invoiced), difference: display(difference),
          direction: difference === null ? "待核对" : difference > 0n ? "交付多" : difference < 0n ? "票量多" : "相等",
          reasons: [...problems], lines: bucket.map(item => item.part) });
      }
    }
  }
  return results;
}
