import type { TransactionOperation, TransactionPlan, TransactionValue } from "@vibetable/plugin-sdk";
import type { AuthorityRow } from "./authority.ts";
import { currentPlanItems, deliveryFactsFromRows } from "./delivery-writes.ts";
import { reservationBalance } from "./domain/delivery.ts";
import { MODEL_ID } from "./domain/binding.ts";
import { quotaMaterialSuggestions } from "./domain/columnbatch.ts";
import { calendarDate } from "./domain/dates.ts";
import { compareDecimal, formatScaled, parseDecimal, toScaled } from "./domain/decimal.ts";
import { sumDecimalStrings } from "./domain/line.ts";
import { currencyMinorScale, QUANTITY_MAX_SCALE } from "./domain/rules.ts";
import type { PlanKind } from "./domain/plan.ts";

export const planningEntities = ["projects", "agreements", "delivery_documents", "delivery_lines", "delivery_sources", "packages", "materials", "package_materials", "price_versions", "package_agreement_bindings",
  "quota_schemes", "quota_items", "column_batches", "batch_quota_uses", "obligations", "obligation_exceptions",
  ...["delivery", "invoice"].flatMap(d => [d + "_series", d + "_plan_versions", d + "_plan_items", d + "_plan_logical_items"])] as const;
export type PlanningRows = Readonly<Record<string, readonly AuthorityRow[]>>;

export function requiredRow(rows: readonly AuthorityRow[], id: string, label: string) {
  const row = rows.find(r => r.id === id);
  if (!row) throw new Error("请选择有效的" + label);
  return row;
}
export const nameFor = (r: AuthorityRow) => [r.values.code, r.values.name].filter(Boolean).join(" · ") || r.id;
export function quantity(value: string, allowZero = false): string {
  const parsed = parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
  if (!allowZero && parsed.digits === "0") throw new Error("计划数量须大于零");
  return formatScaled(toScaled(parsed));
}
type Values = Readonly<Record<string, TransactionValue>>;
const create = (entity: string, tempId: string, values: Values): TransactionOperation => ({ entity, kind: "create", tempId, values });
const ref = (entity: string, tempId: string) => ({ entity, tempId });
export function transaction(operations: TransactionOperation[]): TransactionPlan {
  if (!operations.length || operations.length > 1000) throw new Error("每笔事务需要 1 至 1000 项操作，请调整本次范围");
  return { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations };
}

export interface QuotaLine { material: string; quantity: string }
export function publishQuota(data: PlanningRows, code: string, name: string, lines: readonly QuotaLine[]) {
  if (!code.trim() || !name.trim() || !lines.length) throw new Error("请填写方案编号、名称并添加定额条目");
  const versions = data.quota_schemes.filter(r => r.values.code === code.trim()).map(r => Number(r.values.version));
  const version = Math.max(0, ...versions) + 1;
  if (!Number.isSafeInteger(version)) throw new Error("定额版本号无效");
  const seen = new Set<string>();
  const ops = [create("quota_schemes", "scheme", { code: code.trim(), name: name.trim(), version, status: "published", expected_items: String(lines.length) })];
  for (const [i, line] of lines.entries()) {
    requiredRow(data.materials, line.material, "定额物料");
    if (seen.has(line.material)) throw new Error("同一定额版本中物料重复");
    seen.add(line.material);
    ops.push(create("quota_items", "item_" + i, { scheme: ref("quota_schemes", "scheme"), material: line.material, unit_quantity: quantity(line.quantity, true), confirmed: "1" }));
  }
  return transaction(ops);
}

export interface SourceInput { sourceKey: string; material: string; draft: string; quantity: string; currency: string; price: string; note: string }
export function confirmSource(data: PlanningRows, pkg: string, input: SourceInput) {
  requiredRow(data.packages, pkg, "包件");
  const material = requiredRow(data.materials, input.material, "物料");
  if (typeof material.values.unit !== "string" || !material.values.unit.trim()) throw new Error("物料缺少计量单位");
  currencyMinorScale(input.currency);
  if (input.draft) {
    const draft = requiredRow(data.package_materials, input.draft, "物料草稿");
    if (draft.values.package !== pkg || draft.values.material !== input.material) throw new Error("草稿来源与确认的包件、物料不符");
  } else if (!input.note.trim()) throw new Error("直接确认来源时请填写依据");
  if (input.price) {
    const price = requiredRow(data.price_versions, input.price, "价格版本");
    const binding = data.package_agreement_bindings.find(r => r.values.package === pkg);
    if (!binding || binding.values.agreement !== price.values.agreement || price.values.currency !== input.currency)
      throw new Error("价格版本的合同或币种与本来源不符");
  }
  const sourceKey = input.draft || input.sourceKey.trim();
  if (!sourceKey || data.obligations.some(o => o.values.source_key === sourceKey)) throw new Error("请填写尚未确认的唯一来源编号");
  return transaction([create("obligations", "obligation", { source_key: sourceKey, package: pkg, material: material.id, unit: material.values.unit,
    quantity: quantity(input.quantity, true), unpriced_currency: input.price ? null : input.currency, price_version: input.price || null,
    draft_source: input.draft || null, basis_note: input.note.trim() || null, confirmed: "1" })]);
}

export function confirmException(data: PlanningRows, pkg: string, batchId: string, materialId: string, source: string, amount: string, reason: string) {
  const batch = requiredRow(data.column_batches, batchId, "列批");
  requiredRow(data.materials, materialId, "例外物料");
  if (batch.values.package !== pkg || !reason.trim()) throw new Error("请选择本包件列批并填写例外原因");
  if (source) {
    const obl = requiredRow(data.obligations, source, "确认来源");
    if (obl.values.package !== pkg || obl.values.material !== materialId) throw new Error("确认来源与例外的包件、物料不同");
  }
  if (data.obligation_exceptions.some(r => r.values.column_batch === batchId && r.values.material === materialId))
    throw new Error("此列批和物料已有确认例外");
  return transaction([create("obligation_exceptions", "exception", { package: pkg, material: materialId, column_batch: batchId,
    obligation: source || null, unit_quantity: quantity(amount, true), reason: reason.trim(), confirmed: "1" })]);
}

export function suggestions(data: PlanningRows, pkg: string, batches: string[]) {
  return batches.map(id => {
    const batch = requiredRow(data.column_batches, id, "列批");
    if (batch.values.package !== pkg) throw new Error("列批不属于本包件");
    const use = currentQuotaUse(data, id);
    const scheme = use ? requiredRow(data.quota_schemes, String(use.values.quota_scheme), "选用的定额版本") : null;
    const entries = scheme ? data.quota_items.filter(i => i.values.scheme === scheme.id) : [];
    const exceptions = data.obligation_exceptions.filter(e => e.values.column_batch === batch.id);
    if (exceptions.some(e => e.values.package !== pkg)) throw new Error("列批的确认例外归属不同包件");
    const items = quotaMaterialSuggestions(entries.map(i => ({ materialId: String(i.values.material), unitQuantity: String(i.values.unit_quantity) })),
      exceptions.map(e => ({ materialId: String(e.values.material), unitQuantityOverride: String(e.values.unit_quantity) })));
    return { batch, scheme, use, items };
  });
}

export function currentQuotaUse(data: PlanningRows, batch: string) {
  return data.batch_quota_uses.filter(r => r.values.batch === batch).sort((a, b) => Number(b.values.seq) - Number(a.values.seq))[0];
}

export function batchCountUnit(value: string): string | null {
  if (!value) return null;
  if (!["列", "批", "辆"].includes(value)) throw new Error("请选择有效的列批计数单位");
  return value;
}

export function editBatch(data: PlanningRows, pkg: string, id: string, group: string, quota: string, unit?: string) {
  const batch = requiredRow(data.column_batches, id, "列批");
  if (batch.values.package !== pkg) throw new Error("列批不属于本包件");
  const use = currentQuotaUse(data, id);
  const operations: TransactionOperation[] = [];
  const values: Record<string, string | null> = {};
  if (group !== (batch.values.group_id ?? "")) values.group_id = group || null;
  if (unit !== undefined && unit !== (batch.values.count_unit ?? "")) values.count_unit = batchCountUnit(unit);
  if (Object.keys(values).length) operations.push({ kind: "update", entity: "column_batches", recordId: id, expectedDigest: batch.digest, values });
  if (quota !== (use?.values.quota_scheme ?? "")) {
    requiredRow(data.quota_schemes, quota, "新选用的定额版本");
    const seq = Number(use?.values.seq ?? 0) + 1;
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("选用历史序号无效");
    operations.push(create("batch_quota_uses", "use", { batch: id, quota_scheme: quota, seq, confirmed: "1" }));
  }
  if (!operations.length) throw new Error("列批没有变更");
  return transaction(operations);
}

function quotaItemFor(data: PlanningRows, useId: string, batch: string, material: unknown): string {
  if (!useId) return "";
  const use = requiredRow(data.batch_quota_uses, useId, "定额选用依据");
  if (use.values.batch !== batch) throw new Error("定额选用依据不属于此列批");
  const scheme = requiredRow(data.quota_schemes, String(use.values.quota_scheme), "选用的定额版本");
  const items = data.quota_items.filter(i => i.values.scheme === scheme.id && i.values.material === material && i.values.confirmed === "1");
  if (items.length !== 1) throw new Error("所选定额版本须有该物料唯一已确认的定额条目");
  return items[0].id;
}

export interface ScheduleLine { use: string; quotaItem?: string; exception: string; share: number; draftGroup: string; obligation: string; batch: string; quantity: string; date: string; logical: string }
export function currentSchedule(data: PlanningRows, direction: PlanKind, series: AuthorityRow): ScheduleLine[] {
  if (!series.values.current_version) return [];
  const version = requiredRow(data[direction + "_plan_versions"], String(series.values.current_version), "系列当前版本");
  if (version.values.series !== series.id) throw new Error("当前版本不属于此系列");
  return versionSchedule(data, direction, version.id);
}

export function versionSchedule(data: PlanningRows, direction: PlanKind, version: string): ScheduleLine[] {
  return data[direction + "_plan_items"].filter(i => i.values.plan_version === version).map(i => {
    const logical = requiredRow(data[direction + "_plan_logical_items"], String(i.values.logical_item), "逻辑计划项");
    if (logical.values.obligation !== i.values.obligation) throw new Error("计划份额与逻辑项的确认来源不一致");
    const obligation = requiredRow(data.obligations, String(i.values.obligation), "计划行来源");
    const use = String(logical.values.quota_use ?? ""), batch = String(logical.values.column_batch ?? "");
    const quotaItem = quotaItemFor(data, use, batch, obligation.values.material);
    if ((logical.values.quota_item ?? "") !== quotaItem) throw new Error("计划的定额条目与原选用版本、物料不符");
    return { share: Number(i.values.share), draftGroup: "", use, quotaItem, exception: String(logical.values.exception ?? ""),
      obligation: String(i.values.obligation), batch: String(logical.values.column_batch ?? ""), logical: logical.id,
      date: String(i.values.plan_date ?? ""), quantity: String(i.values.quantity) };
  });
}

export function allocatedToOtherSeries(data: PlanningRows, direction: PlanKind, pkg: string, seriesId: string, obligation: string) {
  const current = new Set(data[direction + "_series"].filter(s => s.id !== seriesId && s.values.package === pkg).map(s => s.values.current_version).filter(Boolean));
  const amounts = data[direction + "_plan_items"].filter(i => current.has(i.values.plan_version) && i.values.obligation === obligation).map(i => String(i.values.quantity));
  return amounts.length ? sumDecimalStrings(amounts) : "0";
}

export function publishSchedule(data: PlanningRows, direction: PlanKind, pkg: string, seriesId: string, code: string, lines: readonly ScheduleLine[]) {
  requiredRow(data.packages, pkg, "包件");
  const S = direction + "_series", V = direction + "_plan_versions", L = direction + "_plan_logical_items", I = direction + "_plan_items";
  const series = seriesId ? requiredRow(data[S], seriesId, "计划系列") : null;
  if (series && series.values.package !== pkg) throw new Error("计划系列不属于本包件");
  if (!series && (!code.trim() || data[S].some(r => r.values.package === pkg && r.values.code === code.trim()))) throw new Error("请填写本包件内唯一的系列编号");
  if (!lines.length) throw new Error("请添加至少一个物料计划项");
  const versions = series ? data[V].filter(v => v.values.series === series.id).map(v => Number(v.values.version)) : [];
  const version = Math.max(0, ...versions) + 1;
  if (!Number.isSafeInteger(version)) throw new Error("计划版本号无效");
  const seriesRef = series?.id ?? ref(S, "series");
  const ops: TransactionOperation[] = [];
  if (!series) ops.push(create(S, "series", { code: code.trim(), package: pkg, current_version: ref(V, "version") }));
  ops.push(create(V, "version", { series: seriesRef, version, confirmed: "1", expected_items: String(lines.length) }));
  const totals = new Map<string, string[]>();
  const groups = new Map<string, { reference: ReturnType<typeof ref>; source: ScheduleLine }>();
  const shareIds = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const obl = requiredRow(data.obligations, line.obligation, "物料的确认来源");
    if (obl.values.package !== pkg) throw new Error("确认来源不属于本包件");
    if (line.batch && requiredRow(data.column_batches, line.batch, "列批").values.package !== pkg) throw new Error("列批不属于本包件");
    if (line.date) calendarDate(line.date);
    const q = quantity(line.quantity);
    const amounts = totals.get(obl.id) ?? [];
    amounts.push(q);
    totals.set(obl.id, amounts);
    const quotaItem = quotaItemFor(data, line.use, line.batch, obl.values.material);
    if (line.quotaItem !== undefined && line.quotaItem !== quotaItem) throw new Error("计划的定额条目与选用版本、物料不符");
    if (line.use && line.exception) throw new Error("定额选用与确认例外依据互斥");
    if (line.exception) {
      const exception = requiredRow(data.obligation_exceptions, line.exception, "确认例外依据");
      if (exception.values.package !== pkg || exception.values.column_batch !== line.batch || exception.values.material !== obl.values.material
        || (exception.values.obligation != null && exception.values.obligation !== obl.id))
        throw new Error("确认例外与计划的包件、列批、物料或来源不符");
    }
    if (!Number.isSafeInteger(line.share) || line.share < 1) throw new Error("计划份额序号无效");
    const group = line.logical ? "stored:" + line.logical : "draft:" + (line.draftGroup || String(index));
    const shareId = group + "/" + line.share;
    if (shareIds.has(shareId)) throw new Error("同一逻辑计划项有重复的日期份额");
    shareIds.add(shareId);
    const created = groups.get(group);
    const logical = line.logical || created?.reference || ref(L, "logical_" + index);
    if (line.logical) {
      const previous = requiredRow(data[L], line.logical, "逻辑计划项");
      if (!series || previous.values.series !== series.id) throw new Error("逻辑计划项不属于本系列");
      if (previous.values.obligation !== obl.id || (previous.values.column_batch ?? "") !== line.batch || (previous.values.quota_use ?? "") !== line.use || (previous.values.quota_item ?? "") !== quotaItem || (previous.values.exception ?? "") !== line.exception) throw new Error("改期必须保留原逻辑项的来源依据");
    } else if (created) {
      if (created.source.obligation !== obl.id || created.source.batch !== line.batch || created.source.use !== line.use || created.source.exception !== line.exception) throw new Error("同一逻辑项的日期份额必须使用相同来源依据");
    } else if (typeof logical !== "string") {
      groups.set(group, { reference: logical, source: line });
      ops.push(create(L, logical.tempId, { series: seriesRef, obligation: obl.id, column_batch: line.batch || null, quota_use: line.use || null, quota_item: quotaItem || null, exception: line.exception || null, confirmed: "1" }));
    }
    ops.push(create(I, "item_" + index, { plan_version: ref(V, "version"), logical_item: logical, share: line.share, obligation: obl.id,
      quantity: q, plan_date: line.date || null, confirmed: "1" }));
  }
  for (const [id, amounts] of totals) {
    const obl = requiredRow(data.obligations, id, "来源");
    const other = allocatedToOtherSeries(data, direction, pkg, seriesId, id);
    const used = sumDecimalStrings([other, ...amounts]);
    const limits = { maxScale: QUANTITY_MAX_SCALE, allowNegative: false };
    if (compareDecimal(parseDecimal(used, limits), parseDecimal(String(obl.values.quantity), limits)) > 0)
      throw new Error("计划超过确认来源 " + id + " 的数量 " + String(obl.values.quantity) + "，其他生效系列已安排 " + other);
  }
  if (direction === "delivery") {
    const facts = deliveryFactsFromRows(data);
    const plans = currentPlanItems(data).map(item => item.seriesId === seriesId ? { ...item, current: false } : item);
    for (const [index, line] of lines.entries()) plans.push({
      id: "proposed_" + index, logicalItemId: line.logical || "new_" + (line.draftGroup || index),
      seriesId: seriesId || "new_series", obligationId: line.obligation, share: line.share, quantity: line.quantity, current: true,
    });
    for (const obligation of data.obligations.filter(row => row.values.package === pkg)) {
      const report = reservationBalance({ obligation: { id: obligation.id, quantity: String(obligation.values.quantity) }, planItems: plans, facts });
      if (report.violations.length) throw new Error(report.violations.map(item => item.message).join("；"));
    }
  }
  if (series) ops.push({ kind: "update", entity: S, recordId: series.id, expectedDigest: series.digest, values: { current_version: ref(V, "version") } });
  return transaction(ops);
}
