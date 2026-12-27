import type { AuthorityRow } from "../authority.ts";
import { canonicalDeliveryIds, currentPlanItems, deliveryFactsFromRows, type DeliveryRows } from "../delivery-writes.ts";
import { calendarDate } from "../domain/dates.ts";
import { openInstructionSources, reservationBalance, type DeliveryDocument, type DeliveryFacts, type DeliveryLine, type DeliverySource, type ReservationPlanItem } from "../domain/delivery.ts";
import { sumDecimalStrings, type LinePurpose } from "../domain/line.ts";
import type { ReportSource } from "./dataset.ts";
import { bindingInEffect, type ReportSelection } from "./selection.ts";

export interface DeliveryRemainderRow {
  readonly kind: "plan-unaccepted" | "instruction-unexecuted";
  readonly projectId: string | null;
  readonly agreementId: string | null;
  readonly packageId: string | null;
  readonly materialId: string;
  readonly unit: string;
  readonly purpose: LinePurpose;
  readonly quantity: string;
  readonly date: string | null;
  readonly columnBatchId: string | null;
  readonly planVersionId: string | null;
  /** 有换版时指向此次日历使用的物理份额。原承接份额仍可从交付来源追溯。 */
  readonly planItemId: string | null;
  readonly obligationId: string | null;
  readonly deliveryDocumentId: string | null;
  readonly deliveryLineId: string | null;
  readonly deliverySourceId: string | null;
  readonly sources: readonly ReportSource[];
}

export const deliveryReportEntities = [
  "delivery_documents", "delivery_lines", "delivery_sources", "delivery_series", "delivery_plan_versions",
  "delivery_plan_items", "delivery_plan_logical_items", "obligations", "column_batches",
  "projects", "agreements", "packages", "package_agreement_bindings", "materials",
  "customer_global_codes", "customer_material_codes", "addresses",
] as const;

export function textValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function deliveryIndex(rows: DeliveryRows) {
  const indexes = new Map(Object.entries(rows).map(([entity, records]) => [entity, new Map(records.map(row => [row.id, row]))]));
  const row = (entity: string, id: string | null | undefined) => id ? indexes.get(entity)?.get(id) : undefined;
  const sources = (...refs: (readonly [string, string | null | undefined])[]): ReportSource[] => refs.flatMap(([entity, id]) => {
    const record = row(entity, id);
    return record ? [{ entity, id: record.id, digest: record.digest }] : [];
  });
  const bindings = new Map<string, AuthorityRow[]>();
  for (const binding of rows.package_agreement_bindings ?? []) {
    const pkg = textValue(binding.values.package);
    if (pkg && binding.values.state === "bound") append(bindings, pkg, binding);
  }
  return { row, sources, bindings };
}

export function distinctSources(sources: readonly ReportSource[]): ReportSource[] {
  return [...new Map(sources.map(source => [JSON.stringify([source.entity, source.id]), source])).values()];
}

export function validateDeliveryPeriod(selection: ReportSelection): void {
  calendarDate(selection.from);
  calendarDate(selection.to);
  calendarDate(selection.asOf);
  if (selection.from > selection.to) throw new Error("报表起始日期必须早于或等于结束日期");
}

export function matchesDeliveryScope(selection: ReportSelection, project: string | null, agreement: string | null, pkg?: string | null): boolean {
  return (!selection.projectId || selection.projectId === project)
    && (!selection.agreementId || selection.agreementId === agreement)
    && (pkg === undefined || !selection.packageId || selection.packageId === pkg);
}

function append<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  let list = groups.get(key);
  if (!list) { list = []; groups.set(key, list); }
  list.push(value);
}

interface PlanCandidate { readonly item: ReservationPlanItem; readonly row: DeliveryRemainderRow }

function bucketOf(item: ReservationPlanItem): string {
  return `${item.seriesId}/${item.logicalItemId}/${item.share}`;
}

function snapshotDocuments(facts: DeliveryFacts, relevant: (document: DeliveryDocument) => boolean, asOf: string, issues: Set<string>) {
  const documents = new Map(facts.documents.map(doc => [doc.id, doc]));
  const ends = new Map<string, string>();
  for (const doc of facts.documents) {
    if (doc.phase !== "instruction_closed" && doc.phase !== "instruction_transferred") continue;
    const target = doc.transferredTo === null ? undefined : documents.get(doc.transferredTo);
    const date = doc.phase === "instruction_closed" ? doc.closedDate : target?.date;
    if (!date || date < doc.date || (target && (target.id === doc.id || !target.phase.startsWith("instruction_") || target.phase === "instruction_draft"))) {
      if (doc.date <= asOf && relevant(doc)) issues.add(`指令 ${doc.documentNo} 缺少可核对的关闭或转移时间顺序，历史余量待核对`);
      continue;
    }
    ends.set(doc.id, date);
  }
  return {
    ends,
    documents: facts.documents.flatMap((doc): DeliveryDocument[] => {
      if (doc.date > asOf || doc.phase === "instruction_draft" || doc.phase === "delivery_draft") return [];
      const end = ends.get(doc.id);
      if (end && end > asOf) return [{ ...doc, phase: "instruction_open", closedDate: null, closedReason: null, transferredTo: null }];
      return [doc];
    }),
  };
}

export function computeDeliveryRemainder(rows: DeliveryRows, selection: ReportSelection, includeEarlier = false): {
  readonly rows: readonly DeliveryRemainderRow[];
  readonly planVersionIds: readonly string[];
  readonly issues: readonly string[];
} {
  validateDeliveryPeriod(selection);
  const index = deliveryIndex(rows);
  const issues = new Set<string>();
  const facts = deliveryFactsFromRows(rows);
  const documentById = new Map(facts.documents.map(doc => [doc.id, doc]));
  const lineById = new Map(facts.lines.map(line => [line.id, line]));
  const sourcesByLine = new Map<string, DeliverySource[]>();
  const sourceById = new Map(facts.sources.map(source => [source.id, source]));
  const sourcePlanId = (source: DeliverySource) => source.planItemId
    ?? (source.instructionSourceId ? sourceById.get(source.instructionSourceId)?.planItemId : null);
  const linesByDocument = new Map<string, DeliveryLine[]>();
  for (const source of facts.sources) append(sourcesByLine, source.ownerLineId, source);
  for (const line of facts.lines) append(linesByDocument, line.documentId, line);
  const packageOf = (line: DeliveryLine, source: DeliverySource) =>
    textValue(index.row("obligations", source.obligationId)?.values.package) ?? line.packageId;
  const documentInScope = (doc: DeliveryDocument) => (linesByDocument.get(doc.id) ?? []).some(line =>
    matchesDeliveryScope(selection, line.projectId, doc.agreementId) && (!selection.packageId || line.packageId === selection.packageId
      || (sourcesByLine.get(line.id) ?? []).some(source => packageOf(line, source) === selection.packageId)));
  const { documents, ends } = snapshotDocuments(facts, documentInScope, selection.asOf, issues);
  const snapshotDocument = new Map(documents.map(doc => [doc.id, doc]));
  const snapshot = { ...facts, documents };
  const activeSourcesByObligation = new Map<string, DeliverySource[]>();
  const executedByInstruction = new Map<string, DeliverySource[]>();
  const linksByDocument = new Map(facts.documents.flatMap(doc => doc.transferredTo ? [[doc.transferredTo, doc.id] as const] : []));
  const sourceDocument = (source: DeliverySource) => documentById.get(lineById.get(source.ownerLineId)!.documentId)!;
  const sourceRefs = (source: DeliverySource) => {
    const doc = sourceDocument(source);
    return index.sources(["delivery_documents", canonicalDeliveryIds.document(doc.id)], ["delivery_lines", canonicalDeliveryIds.line(source.ownerLineId)],
      ["delivery_sources", canonicalDeliveryIds.source(source.id)],
      ["delivery_documents", doc.transferredTo ? canonicalDeliveryIds.document(doc.transferredTo) : null]);
  };
  for (const source of facts.sources) {
    const doc = sourceDocument(source);
    if (snapshotDocument.has(doc.id)) append(activeSourcesByObligation, source.obligationId, source);
    if (doc.phase !== "delivery_confirmed" || source.instructionSourceId === null) continue;
    const instruction = sourceDocument(sourceById.get(source.instructionSourceId)!);
    const end = ends.get(instruction.id);
    if ((instruction.date <= selection.asOf || doc.date <= selection.asOf)
      && (doc.date < instruction.date || (end && doc.date > end)) && documentInScope(instruction)) {
      issues.add(`指令 ${instruction.documentNo} 的实际交付日期超出指令开放区间，历史余量待核对`);
    }
    if (doc.date <= selection.asOf) append(executedByInstruction, source.instructionSourceId, source);
  }

  const allPlanItems = currentPlanItems(rows);
  const planById = new Map(allPlanItems.map(item => [item.id, item]));
  const planItemsByVersion = new Map<string, ReservationPlanItem[]>();
  const planItemsByObligation = new Map<string, ReservationPlanItem[]>();
  for (const item of allPlanItems) {
    const record = index.row("delivery_plan_items", item.id)!;
    append(planItemsByVersion, String(record.values.plan_version), item);
    append(planItemsByObligation, item.obligationId, item);
  }
  const versionIds: string[] = [];
  const planned: DeliveryRemainderRow[] = [];
  const selectedByBucket = new Map<string, PlanCandidate>();
  const candidatesByObligation = new Map<string, PlanCandidate[]>();
  const explicitVersion = index.row("delivery_plan_versions", selection.planVersionId);
  if (selection.planVersionId && !explicitVersion) issues.add("所选交付计划版本不存在");

  for (const series of rows.delivery_series ?? []) {
    if (selection.planVersionId && explicitVersion?.values.series !== series.id) continue;
    const pkg = textValue(series.values.package);
    const project = textValue(index.row("packages", pkg)?.values.project);
    if (selection.packageId && pkg !== selection.packageId) continue;
    const bindings = index.bindings.get(pkg ?? "") ?? [];
    if (bindings.length > 1) issues.add(`包件 ${pkg} 存在多个合同绑定，合同范围待核对`);
    const binding = bindings.length === 1 ? bindings[0] : undefined;
    const boundDate = textValue(binding?.values.bound_date);
    const agreement = bindingInEffect(boundDate, selection.asOf) ? textValue(binding?.values.agreement) : null;
    if (!matchesDeliveryScope(selection, project, agreement, pkg)) continue;

    const version = selection.planVersionId ? explicitVersion : index.row("delivery_plan_versions", textValue(series.values.current_version));
    if (!version || version.values.series !== series.id || version.values.confirmed !== "1") {
      issues.add(`交付计划系列 ${textValue(series.values.code) ?? series.id} 缺少可用的已确认版本`);
      continue;
    }
    if (!selection.planVersionId && (rows.delivery_plan_versions ?? []).some(row =>
      row.id !== version.id && row.values.series === series.id && row.values.confirmed === "1"))
      issues.add(`计划系列 ${textValue(series.values.code) ?? series.id} 未保存版本生效日期，当前指针不能证明截至日版本，请明确选版`);
    versionIds.push(version.id);
    const items = planItemsByVersion.get(version.id) ?? [];
    if (!items.length || Number(version.values.expected_items) !== items.length)
      issues.add(`计划版本 ${version.id} 缺少完整的计划份额快照`);

    for (const item of items) {
      const record = index.row("delivery_plan_items", item.id)!;
      const logical = index.row("delivery_plan_logical_items", item.logicalItemId);
      const obligation = index.row("obligations", item.obligationId);
      const material = textValue(obligation?.values.material);
      const unit = textValue(obligation?.values.unit);
      if (!pkg || !project || !material || !unit || obligation?.values.package !== pkg
        || logical?.values.series !== series.id || logical?.values.obligation !== item.obligationId
        || record.values.confirmed !== "1" || !Number.isSafeInteger(item.share) || item.share < 1 || selectedByBucket.has(bucketOf(item))) {
        issues.add(`计划份额 ${record.id} 缺少唯一的包件、物料、单位或逻辑份额关系`);
        continue;
      }
      const date = textValue(record.values.plan_date);
      if (date !== null) calendarDate(date);
      const columnBatch = textValue(logical?.values.column_batch);
      const row: DeliveryRemainderRow = {
        kind: "plan-unaccepted", projectId: project, agreementId: agreement, packageId: pkg, materialId: material, unit,
        purpose: "normal", date, quantity: item.quantity, columnBatchId: columnBatch, planVersionId: version.id,
        planItemId: item.id, obligationId: item.obligationId, deliveryLineId: null, deliveryDocumentId: null, deliverySourceId: null,
        sources: index.sources(["delivery_series", series.id], ["delivery_plan_versions", version.id], ["delivery_plan_items", item.id],
          ["delivery_plan_logical_items", item.logicalItemId], ["obligations", item.obligationId], ["column_batches", columnBatch],
          ["packages", pkg], ["projects", project], ["package_agreement_bindings", binding?.id], ["agreements", agreement], ["materials", material]),
      };
      const candidate = { item, row };
      selectedByBucket.set(bucketOf(item), candidate);
      append(candidatesByObligation, item.obligationId, candidate);
    }
  }
  if (selection.planVersionId && explicitVersion && !versionIds.length) issues.add("所选交付计划版本不属于当前报表范围或尚未确认");

  for (const [obligationId, items] of candidatesByObligation) {
    const obligation = index.row("obligations", obligationId)!;
    const relevantSources = activeSourcesByObligation.get(obligationId) ?? [];
    const historyByBucket = new Map<string, DeliverySource[]>();
    for (const source of relevantSources) {
      const planId = sourcePlanId(source);
      const item = planId ? planById.get(planId) : undefined;
      if (item) append(historyByBucket, bucketOf(item), source);
      else if (planId && documentInScope(sourceDocument(source)))
        issues.add(`交付来源 ${canonicalDeliveryIds.source(source.id)} 引用的历史计划份额关系待核对`);
    }
    const activeLineIds = new Set(relevantSources.map(source => source.ownerLineId));
    const activeLines = [...activeLineIds].map(id => lineById.get(id)!);
    const activeDocumentIds = new Set(activeLines.map(line => line.documentId));
    const balance = reservationBalance({
      obligation: { id: obligationId, quantity: String(obligation.values.quantity) },
      planItems: (planItemsByObligation.get(obligationId) ?? []).map(item => ({ ...item, current: selectedByBucket.get(bucketOf(item))?.item.id === item.id })),
      facts: { documents: [...activeDocumentIds].map(id => snapshotDocument.get(id)!), lines: activeLines, sources: relevantSources },
    });
    const buckets = new Map(balance.buckets.map(bucket => [bucket.key, bucket]));
    for (const { item, row } of items) {
      const key = bucketOf(item);
      const bucket = buckets.get(key)!;
      const quantity = sumDecimalStrings([bucket.planned, "-" + bucket.usage]);
      const history = historyByBucket.get(key) ?? [];
      if (quantity.startsWith("-")) {
        issues.add(`计划份额 ${item.id} 截至日已执行及承接超过所选版本的计划量，请核对`);
      } else if (quantity !== "0") {
        planned.push({ ...row, quantity, sources: distinctSources([...row.sources, ...history.flatMap(source => {
          const instruction = source.instructionSourceId ? sourceById.get(source.instructionSourceId) : undefined;
          return [...sourceRefs(source), ...(instruction ? sourceRefs(instruction) : []),
            ...index.sources(["delivery_plan_items", sourcePlanId(source)])];
        })]) });
      }
    }
  }

  const instructionRows: DeliveryRemainderRow[] = [];
  const makeInstructionRow = (doc: DeliveryDocument, line: DeliveryLine, source: DeliverySource | null, quantity: string) => {
    if (quantity === "0") return;
    const pkg = source ? packageOf(line, source) : line.packageId;
    if (!matchesDeliveryScope(selection, line.projectId, doc.agreementId, pkg)) return;
    const item = source?.planItemId ? planById.get(source.planItemId) : undefined;
    const selected = item ? selectedByBucket.get(bucketOf(item))?.row : undefined;
    if (selection.planVersionId && !selected) {
      if (item && explicitVersion?.values.series === item.seriesId)
        issues.add(`指令 ${doc.documentNo} 的历史计划份额不在所选版本内，未列入该指令的剩余 ${quantity} ${line.unit}`);
      return;
    }
    const originalPlan = index.row("delivery_plan_items", source?.planItemId);
    const date = selected ? selected.date : textValue(originalPlan?.values.plan_date);
    if (date !== null) calendarDate(date);
    const batch = source?.columnBatchId ?? selected?.columnBatchId ?? null;
    const execution = source ? executedByInstruction.get(source.id) ?? [] : [];
    const prior = source?.transferredFrom ? sourceById.get(source.transferredFrom) : undefined;
    const predecessor = linksByDocument.get(doc.id);
    const successor = documentById.get(doc.id)?.transferredTo;
    const docId = canonicalDeliveryIds.document(doc.id);
    const lineId = canonicalDeliveryIds.line(line.id);
    const sourceId = source ? canonicalDeliveryIds.source(source.id) : null;
    const sources = distinctSources([
      ...(selected?.sources ?? []), ...execution.flatMap(sourceRefs), ...(prior ? sourceRefs(prior) : []),
      ...index.sources(["delivery_documents", docId], ["delivery_lines", lineId], ["delivery_sources", sourceId],
        ["delivery_documents", successor ? canonicalDeliveryIds.document(successor) : null],
        ["delivery_documents", predecessor ? canonicalDeliveryIds.document(predecessor) : null],
        ["delivery_plan_items", originalPlan?.id], ["obligations", source?.obligationId],
        ["column_batches", batch], ["projects", line.projectId], ["packages", pkg], ["agreements", doc.agreementId], ["materials", line.materialId]),
    ]);
    instructionRows.push({
      kind: "instruction-unexecuted", projectId: line.projectId, agreementId: doc.agreementId, packageId: pkg,
      materialId: line.materialId, unit: line.unit, purpose: line.purpose, quantity, date, columnBatchId: batch,
      planVersionId: selected?.planVersionId ?? textValue(originalPlan?.values.plan_version),
      planItemId: selected?.planItemId ?? originalPlan?.id ?? null, obligationId: source?.obligationId ?? null,
      deliveryDocumentId: docId, deliveryLineId: lineId, deliverySourceId: sourceId, sources,
    });
  };
  for (const status of openInstructionSources(snapshot))
    makeInstructionRow(snapshotDocument.get(status.documentId)!, lineById.get(status.lineId)!, status.source, status.remainingQuantity);
  for (const doc of documents) {
    if (doc.phase !== "instruction_open") continue;
    for (const line of linesByDocument.get(doc.id) ?? []) {
      const original = sourcesByLine.get(line.id) ?? [];
      const unallocated = sumDecimalStrings([line.quantity, ...original.map(source => "-" + source.quantity)]);
      makeInstructionRow(doc, line, null, unallocated);
    }
  }

  const result = [...planned, ...instructionRows].filter(row => row.date === null || ((includeEarlier || row.date >= selection.from) && row.date <= selection.to));
  if (result.some(row => row.date === null)) issues.add("待发范围含未排期份额，计划发货日期待补");
  result.sort((a, b) => (a.date ?? "9999-99-99").localeCompare(b.date ?? "9999-99-99")
    || (a.packageId ?? "").localeCompare(b.packageId ?? "") || a.kind.localeCompare(b.kind)
    || (a.deliverySourceId ?? a.deliveryLineId ?? a.planItemId ?? "").localeCompare(b.deliverySourceId ?? b.deliveryLineId ?? b.planItemId ?? ""));
  return { rows: result, planVersionIds: versionIds.sort(), issues: [...issues].sort() };
}
