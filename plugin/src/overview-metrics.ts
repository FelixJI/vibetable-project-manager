/**
 * 项目总览共享读模型。纯函数：只读权威行，复用既有领域查询与报表业务构建器，
 * 不写、不查库、不保存任何可写累计（数据字典派生投影「包件已交/已开累计」的唯一实现，persisted:false）。
 * - 每个统计带（band）携带：事实来源 / 期间 / 单位或币种 / 用途 / 规则版本 / 完整性 / 来源行 id+digest；
 * - 下钻按 项目 / 合同 / 包件 / 物料 分层；数量按物料单位分列，绝不跨单位合计；金额按币种分列，绝不换算；
 * - 显式列批完成度 = 已保存来源归属（delivery_sources.column_batch，仅已确认实际交付，截至日累计）对比应交定额
 *   （batch_quota_uses 当前选用 → quota_items，obligation_exceptions 覆盖；复用 quotaMaterialSuggestions）；
 *   物料行完成度码 0=完整、2=部分、null=未知（缺定额、缺单位，或同包件同物料存在未显式归属列批的已确认来源时为未知，不猜测）；
 *   行量 − 来源量的余量同样只用于判未知：跨包件合行（package=null）的余量按来源义务可定的包件传播（单包 → 该包同物料列批；多包 → 都未知；缺来源 → 包件未知，
 *   按来源行项目快照内的同物料列批），余量整组只记一次，不按包件复制、不计入任何列批已交量；
 *   整列批对象（「列批完成度（整列批）」）必须聚合该列批全部应交物料后判定：全部齐备才完整，任一未知则整列未知，其余按实际交付区分部分或未执行；
 *   指标只按整列批对象、按 column_batches.count_unit（列 / 批 / 辆）分别计数，不互相合计；缺失只记为“未标明单位”，不由 group_id（编组）推断；
 *   按物料下钻的局部完整不冒充整列（物料行说明中标明所属列批整体状态）；
 * - 交付实际 = delivery_confirmed 单据日期在期间内且 ≤ 截至日的来源量（正常净量 = 正常 − 销售退回，其他用途分列）；
 *   计划 = computeDeliveryRemainder 实际选用的已确认版本份额（按 plan_date 归月）；待发 = computeDeliveryRemainder（计划未承接 + 指令未执行）；
 *   逐笔余量 = 同一批范围过滤后的余量行（overview-remainder.ts）：标注本期 / 期前逾期 / 未排期、依据与稳定定位身份；期前份额不计入待发与 T04，逾期提醒按稳定身份定位
 *   开票 = invoiceEffects 唯一规范效果（蓝正红负，按归属快照定范围）+ 票面未分配（行效果 − 已归属，单列不混入蓝字）；净开票 = 蓝 + 红 + 票面未分配；
 *   欠开 = invoiceRequestRemainder（仅 draft/confirmed 申请；已取消申请按处置事件日期判定，事件缺日期 / "" → 截至日状态未知，不当草稿欠开也不静默跳过；
 *   来源级关闭/兑现（closeQuantity / closeRemaining / fulfillAmount）缺日期 → 与 T06 同一 cutoff 识别：有日期事实保留、受影响来源截至日剩余数量/金额未知，
 *   金额型只影响该来源；数量型合行金额整行未知而件数只看该来源自己的处置，不越过筛选范围）；
 *   趋势按事实自身日期归月（实际=单据日、计划=计划日、待发=排期日），同一事实只落一个月；
 * - T04 计划发货清单 / T05 包件开票记录 / T06 月度预算直接引用既有构建器结果，不复制金额；
 * - 筛选只收窄不放宽：项目/合同/包件/物料/单据/申请之外的行不进入任何统计带；按单据筛选时不推导计划与待发；
 *   截至日之后的单据/票据/申请一律不进入统计（待发由 computeDeliveryRemainder 按截至日快照推导）。
 * null ≠ 0：未知金额/数量保持 null；损坏输入抛 DomainError。
 */
import type { AuthorityRow } from "./authority.ts";
import { quotaMaterialSuggestions } from "./domain/columnbatch.ts";
import { calendarDate } from "./domain/dates.ts";
import type { DeliverySource } from "./domain/delivery.ts";
import { invoiceAllocationScope, invoiceEffects, invoiceRequestRemainder, type InvoiceAdjustment, type InvoiceFacts, type InvoiceRequestRemainderLine } from "./domain/invoice.ts";
import type { InvoiceAllocation } from "./domain/invoice-model.ts";
import { LINE_PURPOSES, sumDecimalStrings, type LinePurpose } from "./domain/line.ts";
import { formatAmountMinor } from "./domain/money.ts";
import { DomainError, RULES_VERSION } from "./domain/rules.ts";
import { canonicalDeliveryIds, deliveryFactsFromRows } from "./delivery-writes.ts";
import { invoiceFactsFromRows, invoiceIds, type InvoiceRows } from "./invoice-writes.ts";
import { buildOverviewRemainder, REMAINDER_KINDS, type OverviewRemainder } from "./overview-remainder.ts";
import { BUDGET_RULES_VERSION, buildBudgetReport, rowsAsOf, requestAtCutoff, isSourceSettlement, splitRequestRemainder, type BudgetConfiguration, type BudgetEstimate } from "./reports/budget.ts";
import type { ReportCell, ReportDataset, ReportSection, ReportSource } from "./reports/dataset.ts";
import { buildDispatchListReport } from "./reports/delivery-reports.ts";
import { computeDeliveryRemainder, deliveryIndex, distinctSources, matchesDeliveryScope, textValue, type DeliveryRemainderRow } from "./reports/delivery-reports-remainder.ts";
import { buildPackageInvoiceReport } from "./reports/invoice-reports.ts";
import type { ReportSelection } from "./reports/selection.ts";

// ---------------------------------------------------------------------------
// 契约
// ---------------------------------------------------------------------------

export const OVERVIEW_RULES_VERSION = "overview-metrics@2";
export const OVERVIEW_TEMPLATE_VERSION = "OV1.0";

/** 总览必须绑定的只读实体；任一未绑定即拒绝（不静默少算）。 */
export const OVERVIEW_REQUIRED_ENTITIES = [
  "projects", "parties", "agreements", "packages", "package_agreement_bindings", "materials", "obligations", "column_batches",
  "delivery_series", "delivery_plan_versions", "delivery_plan_logical_items", "delivery_plan_items",
  "delivery_documents", "delivery_lines", "delivery_sources",
  "invoice_requests", "invoice_request_lines", "invoice_request_sources",
  "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments",
] as const;
/** 定额实体缺失时列批完成度整带为未知（其余统计带不受影响）。 */
export const OVERVIEW_QUOTA_ENTITIES = ["batch_quota_uses", "quota_schemes", "quota_items", "obligation_exceptions"] as const;

export const OVERVIEW_COMPLETION_SECTION = "列批完成度";
/** 整列批对象：聚合全部应交物料后判定，按 column_batches.count_unit（列 / 批 / 辆）分别计数；缺失只记为“未标明单位”，不由 group_id 推断。 */
export const OVERVIEW_OBJECT_SECTION = "列批完成度（整列批）";
export const OVERVIEW_COUNT_UNITS = ["列", "批", "辆"] as const;
export type OverviewCountUnit = (typeof OVERVIEW_COUNT_UNITS)[number];
export const OVERVIEW_UNMARKED_UNIT = "未标明单位";
export const OVERVIEW_REQUEST_SECTION = "开票申请剩余";
export const OVERVIEW_DELIVERY_TREND_SECTION = "交付趋势（按月）";
export const OVERVIEW_INVOICE_TREND_SECTION = "开票趋势（按月）";

export type OverviewCompleteness = "complete" | "partial" | "unknown";
export type OverviewAlertKey = "overdue" | "missingPrice" | "unconfirmed" | "unreconciled" | "unassigned" | "notReady";
export type OverviewBandKey =
  | "delivery.actual" | "delivery.plan" | "delivery.pending" | "delivery.completion"
  | "invoice.blue" | "invoice.red" | "invoice.unassigned" | "invoice.pending"
  | "budget.sales" | "budget.cost";
export type OverviewMetricKey =
  | "delivery.actual" | "delivery.plan" | "delivery.pending"
  | "delivery.completion.complete" | "delivery.completion.partial" | "delivery.completion.unstarted" | "delivery.completion.unknown"
  | "invoice.blue" | "invoice.red" | "invoice.net" | "invoice.unassigned" | "invoice.pending" | "invoice.pendingQuantity"
  | "budget.sales" | "budget.cost";
export type OverviewDrilldownLevel = "project" | "agreement" | "package" | "material";

/** basis=period：按 [from,to] 选期，实际发生受 asOf 限制，计划可跨截止日；basis=cumulative：截至日累计（from/to 为 null）。 */
export interface OverviewPeriod {
  readonly from: string | null;
  readonly to: string | null;
  readonly asOf: string;
  readonly basis: "period" | "cumulative";
}

/** 统计带：一组同事实来源、同期间、同单位族、同用途数字的可追溯声明。 */
export interface OverviewBand {
  readonly key: OverviewBandKey;
  readonly label: string;
  readonly factSource: string;
  readonly period: OverviewPeriod;
  /** "物料单位"（按单位分列）/ 币种代码 / "项"。 */
  readonly unit: string;
  readonly purpose: string;
  readonly rulesVersion: string;
  readonly completeness: OverviewCompleteness;
  readonly issues: readonly string[];
  readonly sources: readonly ReportSource[];
}

export interface OverviewScope {
  readonly projectId: string | null;
  readonly agreementId: string | null;
  readonly packageId: string | null;
  readonly materialId: string | null;
}

/** 顶层指标：同一 key 按 单位/币种 各一条；value 为十进制文本（金额为币种主单位），null = 未知。 */
export interface OverviewMetric {
  readonly key: OverviewMetricKey;
  readonly band: OverviewBandKey;
  readonly label: string;
  readonly value: string | null;
  readonly unit: string;
  readonly scope: OverviewScope;
  /** sections 中可下钻的表标题。 */
  readonly drilldown: string | null;
  readonly sources: readonly ReportSource[];
}

export interface OverviewAlert {
  readonly key: OverviewAlertKey;
  readonly label: string;
  readonly action: string;
  /** 定位目标（稳定物理身份）；null = 没有可定位的来源。 */
  readonly source: ReportSource | null;
  readonly detail: string;
  /** 追溯用的全部来源行（逾期待发：计划 + 指令 + 已执行实际）；缺省只用 source。 */
  readonly sources?: readonly ReportSource[];
  /** 定位范围（项目 / 包件按余量行快照）；缺省不限。 */
  readonly scope?: { readonly projectId: string | null; readonly packageId: string | null };
  /** 对应的逐笔余量稳定键（可跳到该笔核对）。 */
  readonly remainderKey?: string;
}

export interface OverviewOptions {
  readonly materialId?: string;
  readonly budget?: { readonly config: BudgetConfiguration; readonly inputs: readonly BudgetEstimate[] };
}

export interface OverviewSelection {
  readonly projectId: string | null;
  readonly agreementId: string | null;
  readonly packageId: string | null;
  readonly materialId: string | null;
  readonly planVersionId: string | null;
  readonly requestId: string | null;
  readonly deliveryDocumentIds: readonly string[] | null;
  readonly deliveryKind: "instruction" | "actual" | null;
  readonly budgetProfileId: string | null;
}

export interface OverviewDataset {
  readonly schemaVersion: 1;
  readonly kind: "overview";
  readonly title: string;
  readonly templateVersion: string;
  readonly rulesVersion: string;
  readonly dataVersion: string;
  readonly period: OverviewPeriod;
  readonly selection: OverviewSelection;
  readonly metadata: readonly (readonly [string, string])[];
  readonly bands: readonly OverviewBand[];
  readonly metrics: readonly OverviewMetric[];
  readonly sections: readonly ReportSection[];
  readonly alerts: readonly OverviewAlert[];
  /** 待发逐笔余量：每笔的归属（本期 / 期前逾期 / 未排期）、依据、稳定定位身份与全部来源；按单位分列合计。 */
  readonly remainder: OverviewRemainder;
  /** 既有报表业务构建器结果（T04 计划发货清单 / T05 包件开票记录 / T06 月度预算，未提供预算时为 null）。 */
  readonly reports: { readonly T04: ReportDataset; readonly T05: ReportDataset; readonly T06: ReportDataset | null };
  readonly issues: readonly string[];
  readonly notes: readonly string[];
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

type Level = OverviewDrilldownLevel;
type Index = ReturnType<typeof deliveryIndex>;
type LabelEntity = "projects" | "agreements" | "packages" | "materials" | "column_batches" | "delivery_plan_versions";
interface FactScope { projectId: string | null; agreementId: string | null; packageId: string | null; materialId: string | null }
interface Amount { net: bigint; tax: bigint; gross: bigint }
interface DeliveryEntry {
  readonly scope: FactScope;
  readonly unit: string;
  readonly actual: Map<LinePurpose, string[]>;
  readonly plan: string[];
  readonly pendingPlan: string[];
  readonly pendingInstruction: string[];
  readonly sources: ReportSource[];
}
interface InvoiceEntry { readonly scope: FactScope; readonly currency: string; blue: Amount; red: Amount; unassigned: Amount; readonly sources: ReportSource[] }
type CompletionStatus = "complete" | "partial" | "unstarted" | null;
interface CompletionRow {
  readonly scope: FactScope; readonly batchId: string; readonly materialId: string | null; readonly unit: string | null;
  readonly required: string | null; readonly basis: string; readonly delivered: string | null; readonly status: CompletionStatus; readonly note: string; readonly sources: ReportSource[];
}
interface CompletionObjectRow {
  readonly scope: FactScope; readonly batchId: string; readonly countUnit: OverviewCountUnit | null;
  readonly total: number; readonly complete: number; readonly partial: number; readonly unknown: number;
  readonly status: CompletionStatus; readonly note: string; readonly sources: ReportSource[];
}

const LEVELS: readonly Level[] = ["project", "agreement", "package", "material"];
const LEVEL_LABEL: Record<Level, string> = { project: "按项目", agreement: "按合同", package: "按包件", material: "按物料" };
const ALERT_LABEL: Record<OverviewAlertKey, string> = { overdue: "逾期", missingPrice: "缺价", unconfirmed: "未确认", unreconciled: "未核对", unassigned: "未分配", notReady: "未就绪" };
const ALERT_ACTION: Record<OverviewAlertKey, string> = {
  overdue: "逐笔核对已交数量和原始单据。",
  missingPrice: "补录价格/税率后重新确认，未知金额不按 0 处理",
  unconfirmed: "确认草稿单据或发布已确认的计划版本",
  unreconciled: "查看来源，核对差异原因并记录处理结果",
  unassigned: "为票面行/交付来源登记显式内部归属（含列批）",
  notReady: "确认预算口径、明确选择计划版本或选用定额方案",
};
const DELIVERY_COLUMNS = ["项目", "合同", "包件", "物料", "单位", "正常交付", "赠品", "售后", "返修回收", "销售退回", "正常净交付", "计划交付", "待发·计划未承接", "待发·指令未执行"] as const;
const INVOICE_COLUMNS = ["项目", "合同", "包件", "物料", "币种", "蓝字无税", "蓝字税额", "蓝字含税", "红字无税", "红字税额", "红字含税", "净开票含税", "票面未分配含税"] as const;
const COMPLETION_COLUMNS = ["项目", "合同", "包件", "列批", "物料", "单位", "应交定额", "定额依据", "已交（截至日累计）", "剩余", "物料完成度（非整列）", "说明"] as const;
const OBJECT_COLUMNS = ["项目", "合同", "包件", "列批", "计数单位", "物料（项）", "完整（项）", "未齐（项）", "未知（项）", "完成度", "说明"] as const;
const REQUEST_COLUMNS = ["项目", "合同", "包件", "申请单号", "方向", "状态", "行", "物料", "单位", "申请数量", "已执行", "已关闭", "剩余数量", "剩余含税金额", "币种", "说明"] as const;
const DELIVERY_TREND_COLUMNS = ["月份", "单位", "正常净交付", "计划交付", "待发·计划未承接", "待发·指令未执行"] as const;
const INVOICE_TREND_COLUMNS = ["月份", "币种", "蓝字含税", "红字含税", "净开票含税", "票面未分配含税"] as const;
const ALL = "全部";

const ZERO: Amount = Object.freeze({ net: 0n, tax: 0n, gross: 0n });
const amount = (net: string, tax: string, gross: string): Amount => ({ net: BigInt(net), tax: BigInt(tax), gross: BigInt(gross) });
const addAmount = (a: Amount, b: Amount): Amount => ({ net: a.net + b.net, tax: a.tax + b.tax, gross: a.gross + b.gross });
const nonZero = (a: Amount) => a.net !== 0n || a.tax !== 0n || a.gross !== 0n;
const sum = (values: readonly string[]): string => (values.length ? sumDecimalStrings(values) : "0");
function negativeQuantity(value: string): string {
  if (value.startsWith("-")) return value.slice(1);
  return value === "0" ? "0" : "-" + value;
}
const numeric = (text: string | null): ReportCell => (text === null ? null : { number: text });
const money = (minor: bigint | null, currency: string): ReportCell => (minor === null ? null : { number: formatAmountMinor(minor, currency) });
const moneyText = (minor: bigint, currency: string): string => formatAmountMinor(minor, currency);
const canonical = (id: string | null | undefined, prefix: string): string | null => (id == null ? null : id.startsWith(prefix) ? id.slice(prefix.length) : id);
const rowsOf = (rows: InvoiceRows, entity: string): readonly AuthorityRow[] => (Array.isArray(rows[entity]) ? rows[entity] : []);
const ref = (entity: string, row: AuthorityRow | undefined): ReportSource | null => (row ? { entity, id: row.id, digest: row.digest } : null);
const refs = (...items: readonly (ReportSource | null | undefined)[]): ReportSource[] => items.filter((item): item is ReportSource => item != null);
const unique = (sources: readonly (ReportSource | null)[]): ReportSource[] => distinctSources(sources.filter((source): source is ReportSource => source !== null));
function grouped<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let entry = map.get(key);
  if (entry === undefined) { entry = create(); map.set(key, entry); }
  return entry;
}
function groupKey(level: Level, scope: FactScope): string {
  switch (level) {
    case "project": return `p|${scope.projectId ?? ""}`;
    case "agreement": return `a|${scope.agreementId ?? ""}`;
    case "package": return `k|${scope.projectId ?? ""}|${scope.packageId ?? ""}`;
    case "material": return `m|${scope.materialId ?? ""}`;
  }
}
function labelOf(index: Index, entity: LabelEntity, id: string | null, empty = ALL): string {
  if (id === null) return empty;
  const record = index.row(entity, id);
  return [textValue(record?.values.code), textValue(record?.values.name) ?? textValue(record?.values.label)].filter(Boolean).join(" · ") || id;
}
/** 层级分组标签（null 快照 = 未归属/未映射，不猜）。 */
function levelLabel(level: Level, scope: FactScope, index: Index): string {
  switch (level) {
    case "project": return scope.projectId === null ? "未归属项目" : labelOf(index, "projects", scope.projectId);
    case "agreement": return scope.agreementId === null ? "未归属合同" : labelOf(index, "agreements", scope.agreementId);
    case "package": return `${scope.projectId === null ? "未归属项目" : labelOf(index, "projects", scope.projectId)} / ${scope.packageId === null ? "未归属包件" : labelOf(index, "packages", scope.packageId)}`;
    case "material": return scope.materialId === null ? "未映射物料" : labelOf(index, "materials", scope.materialId);
  }
}
/** 下钻行的范围列（项目/合同/包件/物料）：只有当前层级列显示分组值，其余为 “—”。 */
function scopeCells(level: Level, scope: FactScope, index: Index): ReportCell[] {
  return LEVELS.map((candidate) => (candidate === level ? levelLabel(candidate, scope, index) : "—"));
}
function validatePeriod(selection: ReportSelection): OverviewPeriod {
  calendarDate(selection.from); calendarDate(selection.to); calendarDate(selection.asOf);
  if (selection.from > selection.to) throw new DomainError("selection_range", `选择范围颠倒：${selection.from} > ${selection.to}`);
  return { from: selection.from, to: selection.to, asOf: selection.asOf, basis: "period" };
}
function monthsBetween(from: string, to: string): string[] {
  const result: string[] = [];
  let year = Number(from.slice(0, 4)), month = Number(from.slice(5, 7));
  const endYear = Number(to.slice(0, 4)), endMonth = Number(to.slice(5, 7));
  while (year < endYear || (year === endYear && month <= endMonth)) {
    result.push(`${year}-${String(month).padStart(2, "0")}`);
    month += 1; if (month > 12) { month = 1; year += 1; }
  }
  return result;
}
const completeness = (issues: readonly string[], hasValue: boolean): OverviewCompleteness => (!hasValue ? "unknown" : issues.length ? "partial" : "complete");
const drilldownTitle = (family: "交付明细" | "开票明细", level: Level) => `${family} · ${LEVEL_LABEL[level]}`;
const newDeliveryEntry = (scope: FactScope, unit: string): DeliveryEntry => ({
  scope, unit, actual: new Map<LinePurpose, string[]>(LINE_PURPOSES.map((p) => [p, []])), plan: [], pendingPlan: [], pendingInstruction: [], sources: [],
});
function normalNet(entry: DeliveryEntry): string {
  return sum([...entry.actual.get("normal")!, ...entry.actual.get("salesReturn")!.map((q) => (q.startsWith("-") ? q.replace("-", "") : `-${q}`))]);
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

type DeliveryKind = "actual" | "plan" | "pendingPlan" | "pendingInstruction";

export function buildOverview(rows: InvoiceRows, selection: ReportSelection, options: OverviewOptions = {}): OverviewDataset {
  const period = validatePeriod(selection);
  const missing = OVERVIEW_REQUIRED_ENTITIES.filter((entity) => !Array.isArray(rows[entity]));
  if (missing.length) throw new DomainError("overview_entities_missing", `总览读模型所需实体未绑定：${missing.join("、")}`);
  const index = deliveryIndex(rows);
  const materialId = typeof options.materialId === "string" && options.materialId !== "" ? options.materialId : null;
  if (materialId !== null && !index.row("materials", materialId)) throw new DomainError("overview_material_missing", `所选物料不存在：${materialId}`);
  const quotaAvailable = OVERVIEW_QUOTA_ENTITIES.every((entity) => Array.isArray(rows[entity]));
  const facts = invoiceFactsFromRows(rows);
  const effects = invoiceEffects(facts);
  const delivery = deliveryFactsFromRows(rows);
  const docFilter = selection.deliveryDocumentIds && selection.deliveryDocumentIds.length ? new Set(selection.deliveryDocumentIds) : null;
  const requestId = selection.requestId ?? null;
  const scheduledInPeriod = (date: string) => date >= selection.from && date <= selection.to;
  const inPeriod = (date: string) => scheduledInPeriod(date) && date <= selection.asOf;
  const byAsOf = (date: string) => date <= selection.asOf;
  const scoped = (scope: FactScope) => matchesDeliveryScope(selection, scope.projectId, scope.agreementId, scope.packageId) && (materialId === null || scope.materialId === materialId);
  const selectionScope: OverviewScope = { projectId: selection.projectId ?? null, agreementId: selection.agreementId ?? null, packageId: selection.packageId ?? null, materialId };
  const projectOfPackage = (packageId: string | null): string | null => textValue(index.row("packages", packageId)?.values.project) ?? null;
  const agreementOfPackage = (packageId: string | null): string | null => {
    const bindings = packageId === null ? [] : index.bindings.get(packageId) ?? [];
    if (bindings.length !== 1) return null;
    const bound = textValue(bindings[0].values.bound_date);
    return bound === null || bound <= selection.asOf ? textValue(bindings[0].values.agreement) : null;
  };
  const issues: string[] = [];
  const alerts: OverviewAlert[] = [];
  const alert = (key: OverviewAlertKey, detail: string, source: ReportSource | null, action = ALERT_ACTION[key],
    extra: Pick<OverviewAlert, "sources" | "scope" | "remainderKey"> = {}) =>
    alerts.push({ key, label: ALERT_LABEL[key], action, source, detail, ...extra });
  const scopeOf = (projectId: string | null, agreementId: string | null, packageId: string | null, material: string | null): FactScope => ({ projectId, agreementId, packageId, materialId: material });

  // -----------------------------------------------------------------------
  // 交付：已确认实际（来源级归属：跨包件合行 package=null 时按来源义务的包件）
  // -----------------------------------------------------------------------
  const documentById = new Map(delivery.documents.map((doc) => [doc.id, doc]));
  const physicalDocument = new Map(rows.delivery_documents.map((row) => [row.id, row]));
  const physicalLine = new Map(rows.delivery_lines.map((row) => [row.id, row]));
  const sourcesByLine = new Map<string, DeliverySource[]>();
  for (const source of delivery.sources) grouped(sourcesByLine, source.ownerLineId, (): DeliverySource[] => []).push(source);
  const packageOfObligation = new Map(rows.obligations.map((row) => [row.id, textValue(row.values.package)]));
  const deliveryEntries = new Map<string, DeliveryEntry>();
  const deliveryTrend = new Map<string, DeliveryEntry>();
  let actualCount = 0;
  const addDelivery = (map: Map<string, DeliveryEntry>, key: string, scope: FactScope, unit: string, kind: DeliveryKind, purpose: LinePurpose, quantity: string, sources: ReportSource[]) => {
    const entry = grouped(map, key, () => newDeliveryEntry(scope, unit));
    if (kind === "actual") entry.actual.get(purpose)!.push(quantity);
    else if (kind === "plan") entry.plan.push(quantity);
    else if (kind === "pendingPlan") entry.pendingPlan.push(quantity);
    else entry.pendingInstruction.push(quantity);
    entry.sources.push(...sources);
  };
  /** 同一事实落到四个下钻层级 + 趋势（趋势不带范围维度，避免重复计数）。 */
  const placeDelivery = (scope: FactScope, unit: string, kind: DeliveryKind, purpose: LinePurpose, quantity: string, month: string | null, sources: readonly ReportSource[]) => {
    for (const level of LEVELS) addDelivery(deliveryEntries, `${groupKey(level, scope)}|${unit}`, scope, unit, kind, purpose, quantity, [...sources]);
    addDelivery(deliveryTrend, `${month ?? "未排期"}|${unit}`, { projectId: null, agreementId: null, packageId: null, materialId: null }, unit, kind, purpose, quantity, [...sources]);
  };
  for (const line of delivery.lines) {
    const doc = documentById.get(line.documentId);
    if (!doc || doc.phase !== "delivery_confirmed" || !inPeriod(doc.date)) continue;
    const docId = canonicalDeliveryIds.document(doc.id), lineId = canonicalDeliveryIds.line(line.id);
    if (docFilter && !docFilter.has(docId)) continue;
    const faceSources = refs(ref("delivery_documents", physicalDocument.get(docId)), ref("delivery_lines", physicalLine.get(lineId)));
    const month = doc.date.slice(0, 7);
    const sources = sourcesByLine.get(line.id) ?? [];
    const remainder = sumDecimalStrings([line.quantity, ...sources.map(source => negativeQuantity(source.quantity))]);
    if (remainder !== "0") {
      const scope = scopeOf(line.projectId, doc.agreementId, line.packageId, line.materialId);
      if (scoped(scope)) {
        actualCount += 1;
        placeDelivery(scope, line.unit, "actual", line.purpose, remainder, month, faceSources);
        alert("unassigned", `已确认交付行有未分配数量 ${remainder} ${line.unit}`, faceSources.find(item => item.entity === "delivery_lines") ?? null);
      } else if (!line.packageId && selection.packageId && scope.projectId === projectOfPackage(selection.packageId)) {
        issues.push("合行交付存在未归属包件的数量，无法计入所选包件");
      }
    }
    for (const source of sources) {
      const scope = scopeOf(line.projectId, doc.agreementId, packageOfObligation.get(source.obligationId) ?? line.packageId, line.materialId);
      if (!scoped(scope)) continue;
      actualCount += 1;
      const sourcesAll = [...faceSources, ...index.sources(["delivery_sources", canonicalDeliveryIds.source(source.id)], ["obligations", source.obligationId || null], ["delivery_plan_items", source.planItemId], ["column_batches", source.columnBatchId], ["packages", scope.packageId], ["projects", scope.projectId], ["materials", scope.materialId])];
      placeDelivery(scope, line.unit, "actual", line.purpose, source.quantity, month, sourcesAll);
    }
  }

  // -----------------------------------------------------------------------
  // 交付：待发 + 计划（computeDeliveryRemainder 统一选版、截至日快照、范围过滤；单据筛选时不越界推导）
  // -----------------------------------------------------------------------
  const remainder = docFilter
    ? { rows: [] as DeliveryRemainderRow[], planVersionIds: [] as string[], issues: [] as string[] }
    : computeDeliveryRemainder(rows, selection, true);
  if (docFilter) issues.push("选择含单据范围筛选：交付实际与列批已交量只计所选单据，计划/待发不推导（不越界）");
  for (const issue of remainder.issues) issues.push(`待发：${issue}`);
  const scopedRemainder = remainder.rows.filter(row => scoped(scopeOf(row.projectId, row.agreementId, row.packageId, row.materialId)));
  const overviewRemainder = buildOverviewRemainder(index, selection, scopedRemainder, remainder.issues);
  let pendingCount = 0;
  for (const item of overviewRemainder.items) {
    const { row, bucket } = item;
    const scope = scopeOf(row.projectId, row.agreementId, row.packageId, row.materialId);
    if (item.overdue) {
      const detail = [labelOf(index, "packages", row.packageId, "未归属包件"), labelOf(index, "materials", row.materialId),
        row.columnBatchId && labelOf(index, "column_batches", row.columnBatchId), item.basis].filter(Boolean).join(" · ");
      const next = row.kind === "instruction-unexecuted" ? "打开指令，核实剩余交付安排。" : "查看计划，核实是否需要下达指令或改期。";
      alert("overdue", `计划发货日 ${row.date} 已过，${REMAINDER_KINDS[row.kind]} ${row.quantity} ${row.unit}（${detail}）`,
        item.target, ALERT_ACTION.overdue + next + (bucket === "prior" ? "这笔排在期前，不计入本期 T04。" : ""),
        { sources: row.sources, scope: { projectId: row.projectId, packageId: row.packageId }, remainderKey: item.key });
    }
    if (bucket === "prior") continue;
    pendingCount += 1;
    const month = row.date === null ? null : row.date.slice(0, 7);
    const kind: DeliveryKind = row.kind === "plan-unaccepted" ? "pendingPlan" : "pendingInstruction";
    placeDelivery(scope, row.unit, kind, row.purpose, row.quantity, month, row.sources);
    if (row.deliveryDocumentId !== null && row.deliverySourceId === null)
      alert("unassigned", `指令单据行有未分配数量 ${row.quantity} ${row.unit}（${labelOf(index, "packages", row.packageId, "未归属包件")}）`, row.sources.find((source) => source.entity === "delivery_lines") ?? row.sources[0] ?? null);
  }
  for (const issue of remainder.issues) {
    if (/缺少可用的已确认版本/.test(issue)) alert("unconfirmed", issue, null);
    if (/未保存版本生效日期/.test(issue)) alert("notReady", issue, null);
    if (/待核对/.test(issue)) alert("unreconciled", issue, null);
  }
  const versionIds = new Set(remainder.planVersionIds);
  let planCount = 0;
  for (const item of rows.delivery_plan_items) {
    const versionId = textValue(item.values.plan_version);
    if (versionId === null || !versionIds.has(versionId) || item.values.confirmed !== "1") continue;
    const version = index.row("delivery_plan_versions", versionId);
    const series = index.row("delivery_series", textValue(version?.values.series));
    const pkg = textValue(series?.values.package) ?? null;
    const project = projectOfPackage(pkg), agreement = agreementOfPackage(pkg);
    const obligation = index.row("obligations", textValue(item.values.obligation));
    const scope = scopeOf(project, agreement, pkg, textValue(obligation?.values.material) ?? null);
    const unit = textValue(obligation?.values.unit);
    const date = textValue(item.values.plan_date);
    if (!scoped(scope) || unit === null || (date !== null && !scheduledInPeriod(date))) continue;
    planCount += 1;
    const month = date === null ? null : date.slice(0, 7);
    const sources = index.sources(["delivery_series", series?.id], ["delivery_plan_versions", version?.id], ["delivery_plan_items", item.id], ["delivery_plan_logical_items", textValue(item.values.logical_item)], ["obligations", obligation?.id], ["packages", pkg], ["projects", project], ["agreements", agreement], ["materials", scope.materialId]);
    placeDelivery(scope, unit, "plan", "normal", String(item.values.quantity), month, sources);
  }

  // 交付侧 缺价 / 未确认（截至日内全部阶段，含草稿）
  for (const line of delivery.lines) {
    const doc = documentById.get(line.documentId);
    if (!doc || !byAsOf(doc.date)) continue;
    const docId = canonicalDeliveryIds.document(doc.id), lineId = canonicalDeliveryIds.line(line.id);
    if (docFilter && !docFilter.has(docId)) continue;
    if (!scoped(scopeOf(line.projectId, doc.agreementId, line.packageId, line.materialId))) continue;
    if (line.unitPrice === null)
      alert("missingPrice", `交付行 ${doc.documentNo} 第 ${line.order} 行 ${labelOf(index, "materials", line.materialId, "未知物料")} 缺价，金额未知`, ref("delivery_lines", physicalLine.get(lineId)));
    if (doc.phase === "delivery_draft" || doc.phase === "instruction_draft")
      alert("unconfirmed", `交付草稿 ${doc.documentNo}（${doc.phase === "delivery_draft" ? "实际交付草稿" : "指令草稿"}，${doc.date}）未确认`, ref("delivery_documents", physicalDocument.get(docId)));
  }
  for (const obligation of rows.obligations) {
    const pkg = textValue(obligation.values.package);
    const material = textValue(obligation.values.material);
    if (textValue(obligation.values.unpriced_currency) !== null && scoped(scopeOf(projectOfPackage(pkg), agreementOfPackage(pkg), pkg, material)))
      alert("missingPrice", `来源义务 ${textValue(obligation.values.source_key) ?? obligation.id}（${labelOf(index, "materials", material, "未知物料")}）未定价`, ref("obligations", obligation));
  }

  // -----------------------------------------------------------------------
  // 显式列批完成度（截至日累计；已保存来源归属 vs 应交定额；完整 / 部分 / null 未知）
  // -----------------------------------------------------------------------
  const delivered = new Map<string, { quantities: string[]; sources: ReportSource[] }>();
  /** 未显式归属列批的已确认数量（行量 − 来源量的余量，或无列批归属的来源）：只用来把相关列批判为未知，不计入任何列批的已交量。 */
  interface LooseQuantity {
    /** 可确定的包件（升序）：恰一个 → 同包件同物料列批未知；多个 → 这些包件的同物料列批都未知；空 = 无法确定包件，只保留来源行的项目快照。 */
    readonly packages: readonly string[];
    readonly projectId: string | null;
    readonly materialId: string;
    readonly unit: string;
    readonly quantities: string[];
    readonly sources: ReportSource[];
  }
  const looseQuantities = new Map<string, LooseQuantity>();
  // 每组余量只记一次（同范围多次出现才累加），绝不按包件复制：候选包件集合本身就是分组范围
  const recordLoose = (packages: readonly string[], projectId: string | null, material: string, unit: string, quantity: string, sources: readonly ReportSource[]) => {
    const scopeKey = packages.length === 1 ? `k|${packages[0]}` : packages.length > 1 ? `m|${packages.join(",")}` : `p|${projectId ?? ""}`;
    const entry = grouped(looseQuantities, `${scopeKey}|${material}|${unit}`, () => ({ packages, projectId, materialId: material, unit, quantities: [], sources: [] }));
    entry.quantities.push(quantity); entry.sources.push(...sources);
  };
  // 包件筛选下仍可能影响所选包件：候选包含所选包件，或包件无法确定但来源行项目快照 = 所选包件所在项目
  const mayAffectSelection = (packages: readonly string[], projectId: string | null): boolean =>
    !selection.packageId || (packages.length > 0 ? packages.includes(selection.packageId) : projectOfPackage(selection.packageId) === projectId);
  const looseText = (entry: LooseQuantity): string => {
    const total = `${sum(entry.quantities)} ${entry.unit}`;
    const packageLabels = entry.packages.map((pkg) => labelOf(index, "packages", pkg, "未归属包件")).join("、");
    if (entry.packages.length === 1) return `同包件同物料有 ${total} 已确认来源未显式归属列批`;
    if (entry.packages.length > 1) return `跨包件合行有 ${total} 已确认来源未显式归属列批（涉及 ${packageLabels}，无法确定所属包件；该余量为合行总余量，不按包件重复计数）`;
    return `无法确定包件（缺来源，仅知项目快照）有 ${total} 已确认来源未显式归属列批（余量不按包件重复计数）`;
  };
  for (const line of delivery.lines) {
    if (line.purpose !== "normal" && line.purpose !== "salesReturn") continue;
    const doc = documentById.get(line.documentId);
    if (!doc || doc.phase !== "delivery_confirmed" || !byAsOf(doc.date)) continue;
    const docId = canonicalDeliveryIds.document(doc.id), lineId = canonicalDeliveryIds.line(line.id);
    if (docFilter && !docFilter.has(docId)) continue;
    const faceSources = refs(ref("delivery_documents", physicalDocument.get(docId)), ref("delivery_lines", physicalLine.get(lineId)));
    const sources = sourcesByLine.get(line.id) ?? [];
    const remainder = sum([line.quantity, ...sources.map(source => negativeQuantity(source.quantity))]);
    // 余量的包件：普通行 = 行包件；跨包件合行（package=null）只从来源义务保守推断——多个包件 → 都不确定；无来源 / 义务无包件 → 包件未知（只保留项目快照）
    const candidates = line.packageId !== null ? [line.packageId]
      : [...new Set(sources.flatMap(source => { const pkg = textValue(index.row("obligations", source.obligationId ?? "")?.values.package); return pkg === null ? [] : [pkg]; }))].sort();
    if (remainder !== "0" && mayAffectSelection(candidates, line.projectId) && matchesDeliveryScope(selection, line.projectId, doc.agreementId))
      recordLoose(candidates, line.projectId, line.materialId, line.unit, line.purpose === "salesReturn" ? negativeQuantity(remainder) : remainder, faceSources);
    for (const source of sources) {
      const obligationRow = source.obligationId ? index.row("obligations", source.obligationId) : undefined;
      const material = textValue(obligationRow?.values.material) ?? line.materialId;
      const pkg = textValue(obligationRow?.values.package) ?? line.packageId;
      const sourcePackages = pkg === null ? [] : [pkg];
      if (!mayAffectSelection(sourcePackages, line.projectId) || !matchesDeliveryScope(selection, line.projectId, doc.agreementId)) continue;
      const sourcesAll = [...faceSources, ...index.sources(["delivery_sources", canonicalDeliveryIds.source(source.id)], ["obligations", source.obligationId || null])];
      const quantity = line.purpose === "salesReturn" ? negativeQuantity(source.quantity) : source.quantity;
      if (source.columnBatchId) {
        const target = grouped(delivered, `${source.columnBatchId}|${material}|${line.unit}`, () => ({ quantities: [], sources: [] }));
        target.quantities.push(quantity); target.sources.push(...sourcesAll);
      } else recordLoose(sourcePackages, line.projectId, material, line.unit, quantity, sourcesAll);
    }
  }
  for (const entry of looseQuantities.values()) {
    if (materialId !== null && materialId !== entry.materialId) continue;
    const materialLabel = labelOf(index, "materials", entry.materialId, "未知物料");
    const packageLabels = entry.packages.map((pkg) => labelOf(index, "packages", pkg, "未归属包件")).join("、");
    const source = entry.sources.find((item) => item.entity === "delivery_sources") ?? entry.sources[0] ?? null;
    const total = `${sum(entry.quantities)} ${entry.unit}`;
    const detail = entry.packages.length === 1
      ? `${packageLabels} ${materialLabel} 有 ${total} 已确认交付来源未显式归属列批，相关列批完成度为未知`
      : entry.packages.length > 1
        ? `跨包件合行（${packageLabels}）${materialLabel} 有 ${total} 已确认交付来源未显式归属列批，无法确定所属包件，相关列批完成度为未知（余量为合行总余量，只记一次，不按包件重复计数）`
        : `${labelOf(index, "projects", entry.projectId, "未归属项目")} ${materialLabel} 有 ${total} 已确认交付来源未显式归属列批且无法确定包件（缺来源），该项目同物料列批完成度为未知（余量只记一次，不按包件重复计数）`;
    alert("unassigned", detail, source);
  }
  const completionRows: CompletionRow[] = [];
  const completionObjects: CompletionObjectRow[] = [];
  const completionIssues: string[] = [];
  // 计数单位只认 column_batches.count_unit 的明确事实（列 / 批 / 辆）；历史空值 → 未标明单位，绝不由 group_id（编组）推断
  const countUnitOf = (batch: AuthorityRow): OverviewCountUnit | null => { const value = textValue(batch.values.count_unit); return OVERVIEW_COUNT_UNITS.find((unit) => unit === value) ?? null; };
  const STATUS_TEXT = (status: CompletionStatus): string => (status === "complete" ? "完整" : status === "partial" ? "部分" : status === "unstarted" ? "未执行" : "未知");
  if (!quotaAvailable) completionIssues.push("定额实体未绑定，列批完成度整带未知");
  if (docFilter) completionIssues.push("按单据筛选：已交量只计所选单据");
  function rowsByReference(entity: string, field: string, confirmedOnly = false): Map<string, AuthorityRow[]> {
    const groups = new Map<string, AuthorityRow[]>();
    for (const row of rowsOf(rows, entity)) {
      const key = row.values[field];
      if (typeof key === "string" && (!confirmedOnly || row.values.confirmed === "1")) {
        grouped(groups, key, () => []).push(row);
      }
    }
    return groups;
  }
  const usesByBatch = rowsByReference("batch_quota_uses", "batch");
  const itemsByScheme = rowsByReference("quota_items", "scheme", true);
  const exceptionsByBatch = rowsByReference("obligation_exceptions", "column_batch");
  for (const batch of rows.column_batches) {
    const pkg = textValue(batch.values.package);
    const project = projectOfPackage(pkg), agreement = agreementOfPackage(pkg);
    if (!matchesDeliveryScope(selection, project, agreement, pkg)) continue;
    const batchLabel = labelOf(index, "column_batches", batch.id);
    const countUnit = countUnitOf(batch);
    if (pkg === null || index.row("packages", pkg) === undefined) {
      // 列批引用的包件不存在：不猜范围，不进表；提醒而非静默丢弃
      completionIssues.push(`列批 ${batchLabel} 引用的包件不存在，完成度未知`);
      alert("notReady", `列批 ${batchLabel} 引用的包件不存在，完成度未知`, ref("column_batches", batch));
      continue;
    }
    const use = usesByBatch.get(batch.id)?.sort((a, b) => Number(b.values.seq) - Number(a.values.seq))[0];
    const scheme = use ? index.row("quota_schemes", textValue(use.values.quota_scheme)) : undefined;
    const schemeItems = (scheme && itemsByScheme.get(scheme.id)) ?? [];
    const exceptions = exceptionsByBatch.get(batch.id) ?? [];
    const quota = quotaMaterialSuggestions(
      schemeItems.map((row) => ({ materialId: String(row.values.material), unitQuantity: String(row.values.unit_quantity) })),
      exceptions.map((row) => ({ materialId: String(row.values.material), unitQuantityOverride: String(row.values.unit_quantity) })),
    );
    const deliveredMaterials = [...delivered.keys()].filter((key) => key.startsWith(`${batch.id}|`)).map((key) => key.slice(batch.id.length + 1, key.lastIndexOf("|")));
    const materials = new Set([...quota.map((item) => item.materialId), ...deliveredMaterials]);
    // 无定额方案且无已交 / 方案无已确认明细且无已交：仍出一行（物料 “—”）承接“未知”，不静默跳过
    const materialList: (string | null)[] = materials.size === 0 ? [null] : [...materials];
    if (!use || !scheme) {
      completionIssues.push(`列批 ${batchLabel} 未选用定额方案，完成度未知`);
      alert("notReady", `列批 ${batchLabel} 未选用定额方案，完成度未知`, ref("column_batches", batch));
    }
    // 整列批对象的判定必须聚合该列批的全部物料（不受物料筛选影响）；筛选只收窄展示的物料行
    const allRows: CompletionRow[] = [];
    for (const material of materialList) {
      const unit = textValue(index.row("materials", material)?.values.unit);
      const item = quota.find((candidate) => candidate.materialId === material);
      const doneKeys = [...delivered.keys()].filter((key) => key.startsWith(`${batch.id}|${material}|`));
      const doneUnits = new Set(doneKeys.map((key) => key.slice(key.lastIndexOf("|") + 1)));
      const comparable = unit !== null && (doneUnits.size === 0 || (doneUnits.size === 1 && doneUnits.has(unit)));
      const doneQuantity = comparable ? sum(delivered.get(`${batch.id}|${material}|${unit}`)?.quantities ?? []) : null;
      // 余量影响的列批：候选包件之一，或包件未知但项目快照 = 本列批包件所在项目
      const loose = [...looseQuantities.values()].filter((entry) => entry.materialId === material && (entry.packages.includes(pkg) || (entry.packages.length === 0 && entry.projectId === project)));
      const sources = unique([
        ...index.sources(["column_batches", batch.id], ["batch_quota_uses", use?.id], ["quota_schemes", scheme?.id], ["packages", pkg], ["projects", project], ["agreements", agreement], ["materials", material]),
        ...schemeItems.map((row) => ref("quota_items", row)), ...exceptions.map((row) => ref("obligation_exceptions", row)),
        ...doneKeys.flatMap((key) => delivered.get(key)!.sources), ...loose.flatMap(group => group.sources),
      ]);
      let status: CompletionStatus = null, note: string;
      const required = item ? item.suggestedQuantity : null;
      if (!quotaAvailable) note = "未知：定额实体未绑定";
      else if (!use || !scheme) note = "未知：列批未选用定额方案";
      else if (material === null) note = "未知：定额方案无已确认明细且无已交";
      else if (doneQuantity === null) note = "未知：物料单位缺失或与交付来源单位不一致，不混单位比较";
      else if (!item) note = "未知：方案无此物料且无例外定额（已交不等于应交）";
      else if (loose.length) note = `未知：${loose.map(looseText).join("、")}`;
      else if (!sum([doneQuantity, negativeQuantity(required!)]).startsWith("-")) { status = "complete"; note = "已交 ≥ 应交定额"; }
      else if (doneQuantity === "0") { status = "unstarted"; note = "尚无已交净量"; }
      else { status = "partial"; note = "已交 < 应交定额"; }
      allRows.push({ scope: scopeOf(project, agreement, pkg, material), batchId: batch.id, materialId: material, unit, required, basis: item ? item.basis : "—", delivered: doneQuantity, status, note, sources });
    }
    // 按物料下钻的局部完整不得冒充整列：例如两列各要求 A+B，第一列仅 A 齐、第二列仅 B 齐 → 合计完整 0、部分 2。
    const objectStatus: CompletionStatus = allRows.some((row) => row.status === null) ? null : allRows.length > 0 && allRows.every((row) => row.status === "complete") ? "complete" : allRows.some(row => row.delivered !== null && row.delivered !== "0" && !row.delivered.startsWith("-")) ? "partial" : "unstarted";
    const objectNote = allRows.map((row) => `${labelOf(index, "materials", row.materialId, "未知物料")} ${STATUS_TEXT(row.status)}（${row.note}）`).join("；");
    completionObjects.push({
      scope: scopeOf(project, agreement, pkg, null), batchId: batch.id, countUnit,
      total: allRows.length, complete: allRows.filter((row) => row.status === "complete").length, partial: allRows.filter((row) => row.status === "partial" || row.status === "unstarted").length, unknown: allRows.filter((row) => row.status === null).length,
      status: objectStatus, note: objectNote, sources: unique(allRows.flatMap((row) => row.sources)),
    });
    for (const row of allRows) {
      if (materialId !== null && row.materialId !== materialId) continue;
      completionRows.push({ ...row, note: `${row.note}；所属列批「${batchLabel}」整体：${STATUS_TEXT(objectStatus)}` });
    }
  }

  // -----------------------------------------------------------------------
  // 开票：invoiceEffects 唯一规范效果（归属金额已带符号：蓝正红负），按归属快照定范围；票面未分配按票头
  // -----------------------------------------------------------------------
  const invoiceById = new Map<string, (typeof facts.invoices)[number]>(facts.invoices.map((invoice) => [invoice.id, invoice]));
  const faceLineById = new Map<string, (typeof facts.invoiceLines)[number]>(facts.invoiceLines.map((line) => [line.id, line]));
  const physicalInvoice = new Map<string, AuthorityRow>(rows.actual_invoices.map((row) => [invoiceIds.invoice(row.id), row]));
  const physicalInvoiceLine = new Map<string, AuthorityRow>(rows.actual_invoice_lines.map((row) => [invoiceIds.actualLine(row.id), row]));
  const physicalAllocation = new Map(rows.invoice_allocations.map((row) => [invoiceIds.allocation(row.id), row]));
  const physicalRequest = new Map(rows.invoice_requests.map((row) => [invoiceIds.request(row.id), row]));
  const physicalRequestLine = new Map<string, AuthorityRow>(rows.invoice_request_lines.map((row) => [invoiceIds.requestLine(row.id), row]));
  const allocationsByLine = new Map<string, InvoiceAllocation[]>();
  for (const allocation of facts.allocations) grouped(allocationsByLine, allocation.lineId, (): InvoiceAllocation[] => []).push(allocation);
  const materialByObligation = new Map(rows.obligations.map((row) => [invoiceIds.obligation(row.id), textValue(row.values.material)]));
  const invoiceEntries = new Map<string, InvoiceEntry>();
  const invoiceTrend = new Map<string, InvoiceEntry>();
  const newInvoiceEntry = (scope: FactScope, currency: string): InvoiceEntry => ({ scope, currency, blue: ZERO, red: ZERO, unassigned: ZERO, sources: [] });
  const placeInvoice = (scope: FactScope, currency: string, kind: "blue" | "red" | "unassigned", value: Amount, month: string, sources: readonly ReportSource[]) => {
    const apply = (map: Map<string, InvoiceEntry>, key: string) => {
      const entry = grouped(map, key, () => newInvoiceEntry(scope, currency));
      if (kind === "blue") entry.blue = addAmount(entry.blue, value);
      else if (kind === "red") entry.red = addAmount(entry.red, value);
      else entry.unassigned = addAmount(entry.unassigned, value);
      entry.sources.push(...sources);
    };
    for (const level of LEVELS) apply(invoiceEntries, `${groupKey(level, scope)}|${currency}`);
    apply(invoiceTrend, `${month}|${currency}`);
  };
  let invoiceCount = 0;
  for (const line of effects.lines) {
    const invoice = invoiceById.get(line.invoiceId), face = faceLineById.get(line.lineId);
    if (!invoice || !face) throw new DomainError("overview_invoice_effect_orphan", `开票效果缺少票头/票面行：${line.invoiceId} / ${line.lineId}`);
    if (!inPeriod(invoice.date)) continue;
    const month = invoice.date.slice(0, 7);
    const invoiceRow = physicalInvoice.get(line.invoiceId), faceRow = physicalInvoiceLine.get(line.lineId);
    const faceSources = refs(ref("actual_invoices", invoiceRow), ref("actual_invoice_lines", faceRow));
    const faceMaterial = canonical(face.materialId, "mat_");
    let hasScopedAllocation = false;
    for (const allocation of allocationsByLine.get(line.lineId) ?? []) {
      const resolved = invoiceAllocationScope(facts, allocation);
      const project = canonical(resolved.projectId, "prj_"), pkg = canonical(resolved.packageId, "pkg_"), obligation = canonical(resolved.obligationId, "obl_");
      const agreement = canonical(allocation.agreementId ?? invoice.agreementId, "agr_");
      const material = (resolved.obligationId ? materialByObligation.get(resolved.obligationId) : undefined) ?? faceMaterial;
      const scope = scopeOf(project, agreement, pkg, material);
      if (!scoped(scope)) continue;
      hasScopedAllocation = true;
      invoiceCount += 1;
      const sources = [...faceSources, ...refs(ref("invoice_allocations", physicalAllocation.get(allocation.id))), ...index.sources(["obligations", obligation], ["column_batches", allocation.owner.kind === "columnBatch" ? canonical(allocation.owner.columnBatchId, "col_") : null], ["packages", pkg], ["projects", project], ["agreements", agreement], ["materials", material])];
      placeInvoice(scope, invoice.currency, line.direction, amount(allocation.netAmount, allocation.taxAmount, allocation.grossAmount), month, sources);
    }
    const remaining = amount(line.remainingNetAmount, line.remainingTaxAmount, line.remainingGrossAmount);
    const headerScope = scopeOf(projectOfPackage(canonical(invoice.packageId, "pkg_")), canonical(invoice.agreementId, "agr_"), canonical(invoice.packageId, "pkg_"), faceMaterial);
    if (nonZero(remaining) && scoped(headerScope)) {
      invoiceCount += 1;
      placeInvoice(headerScope, invoice.currency, "unassigned", remaining, month, faceSources);
      alert("unassigned", `票据 ${invoice.invoiceNo} 票面行「${face.faceName}」未分配 ${moneyText(remaining.gross < 0n ? -remaining.gross : remaining.gross, invoice.currency)} ${invoice.currency}，待登记内部归属`, ref("actual_invoice_lines", faceRow));
    }
    if (nonZero(remaining) && hasScopedAllocation && !scoped(headerScope)) issues.push("所选归属的票面行仍有未分配金额，未计入当前范围");
    if (line.direction === "red" && line.redKind === null && (scoped(headerScope) || hasScopedAllocation))
      alert("unreconciled", `红票 ${invoice.invoiceNo} 票面行「${face.faceName}」未分类，请核对红票原因是价格折让还是数量红冲`, ref("actual_invoice_lines", faceRow));
  }

  // -----------------------------------------------------------------------
  // 欠开：invoiceRequestRemainder（仅 draft/confirmed 申请，申请日 ≤ 截至日；蓝正红负；draft 金额 null ≠ 0）
  // -----------------------------------------------------------------------
  type SourceSettlement = Extract<InvoiceAdjustment, { type: "closeQuantity" | "closeRemaining" | "fulfillAmount" }>;
  /** 欠开来源组截至日不可判定的部分及成因（null ≠ 0）：数量只看该来源自己的缺日期处置；金额——金额型只看该来源，数量型随整行剩余量权重分摊（T06 同一识别）。 */
  interface PendingUnknown { readonly quantity: boolean; readonly amount: boolean; readonly events: readonly SourceSettlement[] }
  const unknownParts = (unknown: PendingUnknown): string => [unknown.quantity ? "剩余数量" : null, unknown.amount ? "剩余金额" : null].filter(Boolean).join("与");
  interface PendingRow {
    readonly scope: FactScope; readonly currency: string; readonly unit: string; readonly direction: "blue" | "red"; readonly requestNo: string;
    readonly status: string; readonly order: number; readonly materialName: string; readonly line: InvoiceRequestRemainderLine; readonly sources: ReportSource[];
    readonly signedQuantity: string | null; readonly signedGross: bigint | null;
    /** 非 null：该来源组存在缺日期的来源级兑现/关闭事件，quantity/amount 标明截至日不可判定的部分，events 为成因。 */
    readonly unknown: PendingUnknown | null;
  }
  const pendingRows: PendingRow[] = [];
  const pendingByCurrency = new Map<string, { gross: (bigint | null)[]; sources: ReportSource[] }>();
  // 在范围内的合同币种先置 0（无欠开 = 明确 0，而非缺行）；草稿 null 仍随后并入
  for (const binding of rows.package_agreement_bindings) {
    if (binding.values.state !== "bound" || String(binding.values.bound_date ?? "") > selection.asOf) continue;
    const pkg = textValue(binding.values.package);
    if (!matchesDeliveryScope(selection, projectOfPackage(pkg), agreementOfPackage(pkg), pkg)) continue;
    const currency = textValue(index.row("agreements", textValue(binding.values.agreement))?.values.currency);
    if (currency !== null) grouped(pendingByCurrency, currency, () => ({ gross: [], sources: [] })).gross.push(0n);
  }
  const pendingByUnit = new Map<string, { quantities: string[]; sources: ReportSource[] }>();
  // 截至日快照（与 T06 同一 rowsAsOf 重建）：截至日后的票据/处置不参与；申请状态按截至日前的事件判定（事件无日期 → 问题，按当前状态）
  const snapshot = rowsAsOf(rows, selection.asOf).rows;
  const factsAsOf = invoiceFactsFromRows(snapshot);
  // 来源级关闭/兑现缺日期（isSourceSettlement && date === null；宿主空串日期读入即 null）：rowsAsOf 无法定位其时点而保留在截至日快照里，
  // 若直接参与剩余推导就等于把它当作截至日前已发生。与 T06 同一处理：只拿有日期的事实推导剩余，受影响来源标未知。
  const timedFactsAsOf: InvoiceFacts = { ...factsAsOf, adjustments: factsAsOf.adjustments.filter(event => !isSourceSettlement(event) || event.date !== null) };
  const undatedBySource = new Map<string, SourceSettlement[]>();
  for (const event of factsAsOf.adjustments)
    if (isSourceSettlement(event) && event.date === null) grouped(undatedBySource, event.requestSourceId, (): SourceSettlement[] => []).push(event);
  const physicalAdjustment = new Map(rows.invoice_adjustments.map(row => ["evt_" + row.id, row]));
  const requestLineAsOf = new Map<string, (typeof factsAsOf.requestLines)[number]>(factsAsOf.requestLines.map((line) => [line.id, line]));
  const requestSourceAsOf = new Map(factsAsOf.requestSources.map((source) => [source.id, source]));
  const requestsWithAmounts = new Set(facts.requestLines.filter(line => line.expectedNetAmount !== null).map(line => line.requestId));
  const uncertainUnits = new Set<string>();
  for (const request of factsAsOf.requests) {
    if (request.date > selection.asOf || (requestId !== null && physicalRequest.get(request.id)?.id !== requestId)) continue;
    const events = rows.invoice_adjustments.filter(event => event.values.request === canonical(request.id, "req_"));
    // 截至日状态由共享的 requestAtCutoff 按真实金额 / 事件日期判定（终止缺日期 → 未知；不虚报 hasStoredAmounts）：已取消 / 已关闭 → 不在欠开
    const window = requestAtCutoff(request, events, selection.asOf, requestsWithAmounts.has(request.id));
    if (window.status === "cancelled" || window.status === "closed") continue;
    const status = window.status;
    const requestRow = physicalRequest.get(request.id);
    const headerScope = scopeOf(canonical(request.projectId, "prj_"), canonical(request.agreementId, "agr_"), canonical(request.packageId, "pkg_"), null);
    const report = invoiceRequestRemainder(timedFactsAsOf, request.id);
    let requestInScope = false;
    for (const line of report.lines) {
      const lineRow = physicalRequestLine.get(line.lineId);
      const requestLine = requestLineAsOf.get(line.lineId);
      if (requestLine === undefined) continue;
      const material = canonical(requestLine.materialId, "mat_");
      if (materialId !== null && material !== materialId) continue;
      const allocations = line.sources.map(item => {
        const source = requestSourceAsOf.get(item.sourceId);
        if (!source) throw new DomainError("overview_request_source", "无法定位申请归属 " + item.sourceId);
        return source;
      });
      const attributed = allocations.map(source => scopeOf(
        canonical(source.projectId, "prj_") ?? headerScope.projectId,
        canonical(source.agreementId, "agr_") ?? headerScope.agreementId,
        canonical(source.packageId, "pkg_") ?? headerScope.packageId, material));
      const matched = attributed.flatMap((scope, index) => scoped(scope) ? [index] : []);
      const scopeFor = (indices: readonly number[]): FactScope => {
        const common = (field: keyof FactScope) => {
          if (!indices.length) return headerScope[field];
          const values = new Set(indices.map(i => attributed[i]![field]));
          return values.size === 1 ? attributed[indices[0]!]![field] : null;
        };
        return scopeOf(common("projectId"), common("agreementId"), common("packageId"), material);
      };
      const scope = scopeFor(matched);
      if (allocations.length ? !matched.length : !scoped(scope)) continue;
      requestInScope = true;
      if (window.status === "unknown") {
        const note = `申请 ${request.requestNo} 截止日状态无法确定：${window.reason}`;
        issues.push(note);
        const entry = grouped(pendingByCurrency, requestLine.currency, () => ({gross: [], sources: []}));
        entry.gross.push(null);
        entry.sources.push(...refs(ref("invoice_requests", requestRow)));
        if (requestLine.basis === "quantity") {
          uncertainUnits.add(requestLine.materialUnit);
          grouped(pendingByUnit, requestLine.materialUnit, () => ({quantities: [], sources: []})).sources.push(...refs(ref("invoice_request_lines", lineRow)));
        }
        alert("notReady", note, ref("invoice_requests", requestRow));
        continue;
      }
      // 来源级兑现/关闭缺日期的可判定性分开看：剩余数量只取决于该来源自己的缺日期处置；剩余金额——金额型各来源余额独立，只看该来源，
      // 数量型随整行剩余量权重分摊 → 任一来源缺日期则整行金额未知（T06 同一识别）。只按 matched（筛选命中）分组，不越过申请/物料/项目/合同/包件范围。
      const undatedOf = (index: number): SourceSettlement[] => undatedBySource.get(allocations[index]!.id) ?? [];
      const lineUndated = allocations.flatMap((_, index) => undatedOf(index));
      // 两组封顶：自己有缺日期处置的来源 / 其余来源（无来源分配的草稿行归入其余组）
      const own = matched.filter(index => undatedOf(index).length > 0);
      const rest = matched.filter(index => undatedOf(index).length === 0);
      const ownEvents = own.flatMap(undatedOf);
      const groups: { indices: number[]; unknown: PendingUnknown | null }[] = [];
      if (own.length) groups.push({ indices: own, unknown: { quantity: line.basis === "quantity", amount: true, events: ownEvents } });
      if (rest.length || !allocations.length)
        groups.push({ indices: rest, unknown: line.basis === "quantity" && lineUndated.length > 0 ? { quantity: false, amount: true, events: lineUndated } : null });
      const order = requestLine.order;
      const sign = request.direction === "red" ? -1n : 1n;
      /** 按同一可判定性的来源下标子集出一行欠开（全部来源命中时直接用行报告，否则按仍开放来源守恒拆分）；unknown 非 null → 有日期事实仍展示，不可判定的部分标未知并提醒。 */
      const emit = (indices: readonly number[], unknown: PendingUnknown | null) => {
        const groupScope = scopeFor(indices);
        const selectedSources = line.sources.filter((_, index) => indices.includes(index));
        let selectedLine = line;
        if (indices.length !== allocations.length) {
          // 拆分只喂有日期的来源级事实（与行报告同一截至日口径），缺日期事件不冒充截至日前已发生
          const events = timedFactsAsOf.adjustments.filter(isSourceSettlement);
          const parts = line.draft ? null : splitRequestRemainder(line, allocations,
            allocations.map(source => events.filter(event => event.requestSourceId === source.id)));
          selectedLine = {...line, sources: selectedSources,
            requestedQuantity: sum(selectedSources.map(source => source.quantity)),
            executedQuantity: sum(selectedSources.map(source => source.executedQuantity)),
            closedQuantity: sum(selectedSources.map(source => source.closedQuantity)),
            remainingQuantity: sum(selectedSources.map(source => source.remainingQuantity)),
            remainingGrossAmount: parts ? indices.reduce((total, index) => total + parts[index]!.net + parts[index]!.tax, 0n).toString() : null,
          };
        }
        if (status === "draft") selectedLine = {...selectedLine, draft: true, remainingGrossAmount: null, remainingNetAmount: null, remainingTaxAmount: null};
        const sources = refs(ref("invoice_requests", requestRow), ref("invoice_request_lines", lineRow), ...selectedSources.flatMap(source => index.sources(["invoice_request_sources", canonical(source.sourceId, "rs_")])), ...index.sources(["projects", groupScope.projectId], ["packages", groupScope.packageId], ["agreements", groupScope.agreementId], ["materials", material]), ...(unknown?.events ?? []).flatMap(event => refs(ref("invoice_adjustments", physicalAdjustment.get(event.id)))));
        // 明细和指标共用同一范围、方向和缺日期判定。提醒用业务动作说明原始数量的方向。
        const signedQuantity = unknown?.quantity ? null : sign < 0n ? negativeQuantity(selectedLine.remainingQuantity) : selectedLine.remainingQuantity;
        const signedGross = selectedLine.remainingGrossAmount === null || unknown?.amount ? null : sign * BigInt(selectedLine.remainingGrossAmount);
        pendingRows.push({ scope: groupScope, currency: requestLine.currency, unit: requestLine.materialUnit, direction: request.direction,
          requestNo: request.requestNo, status, order, materialName: requestLine.materialName, line: selectedLine, signedQuantity, signedGross, unknown, sources });
        if (requestLine.basis === "quantity") {
          const pending = grouped(pendingByUnit, requestLine.materialUnit, () => ({ quantities: [], sources: [] }));
          // 件数只看该来源自己的缺日期处置：可判定时照常计入并保留来源（不把整行金额的不确定性扩大到件数）
          if (signedQuantity === null) uncertainUnits.add(requestLine.materialUnit);
          else pending.quantities.push(signedQuantity);
          pending.sources.push(...sources);
        }
        const currency = grouped(pendingByCurrency, requestLine.currency, () => ({ gross: [], sources: [] }));
        currency.gross.push(signedGross);
        currency.sources.push(...sources);
        if (unknown) {
          // 有日期事实（已执行、有日期关闭）仍按行展示；缺日期的事件只作提醒与来源，不冒充截至日前已发生
          const sourceIds = selectedSources.map(source => "invoice_request_sources/" + canonical(source.sourceId, "rs_")).join("、");
          const eventOwners = [...new Set(unknown.events.map(event => "invoice_request_sources/" + canonical(event.requestSourceId, "rs_")))].join("、");
          const eventIds = unknown.events.map(event => "invoice_adjustments/" + canonical(event.id, "evt_")).join("、");
          const note = `开票申请 ${request.requestNo} 行 ${order} 来源 ${sourceIds} 截至 ${selection.asOf} 的${unknownParts(unknown)}无法判断：${eventOwners} 的兑现或关闭事件 ${eventIds} 缺日期`;
          issues.push(note);
          alert("notReady", note, ref("invoice_adjustments", physicalAdjustment.get(unknown.events[0]!.id)));
          return;
        }
        const difference = line.amountDifferenceGross === null ? 0n : BigInt(line.amountDifferenceGross);
        if (difference !== 0n)
          alert("unreconciled", `开票申请 ${request.requestNo} 行 ${order} 金额差异 ${moneyText(difference, requestLine.currency)} ${requestLine.currency} 待核对（数量已执行/关闭，不构成欠开）`, ref("invoice_request_lines", lineRow));
        if (selectedLine.draft) {
          const direction = request.direction === "red" ? "红字待冲" : "蓝字待开";
          const [remaining, fields] = selectedLine.basis === "quantity"
            ? [`${direction} ${selectedLine.remainingQuantity} ${requestLine.materialUnit}`, "单价和税率"]
            : [direction + "，按金额核算", "票面净额、税额和总额"];
          alert("missingPrice", `开票申请 ${request.requestNo}（草稿）第 ${order} 行金额未知，不按 0 计入。${remaining}`,
            ref("invoice_request_lines", lineRow), `若申请仍是草稿，请核对${fields}。如需修改，选择“编辑行”，修改后点击“更新选中行”`);
        }
      };
      for (const { indices, unknown } of groups) emit(indices, unknown);
    }
    if (requestInScope && status === "draft") alert("unconfirmed", `开票申请 ${request.requestNo}（草稿，${request.date}）未确认`,
      ref("invoice_requests", requestRow), "核对申请当前状态。仍为草稿时，检查明细、来源和确认依据，再选择“预览确认申请”");
  }

  // -----------------------------------------------------------------------
  // 既有报表业务构建器：T04 / T05 / T06（只引用结果，不复制金额；DomainError 直接抛出）
  // -----------------------------------------------------------------------
  const t04 = buildDispatchListReport(rows, selection);
  const t05 = buildPackageInvoiceReport(rows, selection);
  for (const issue of t05.issues) alert("notReady", `包件开票记录：${issue}`, null);
  let t06: ReportDataset | null = null;
  const budgetCells = { sales: null as ReportCell, cost: null as ReportCell };
  if (options.budget) {
    t06 = buildBudgetReport(rows, selection, options.budget.config, options.budget.inputs);
    for (const issue of t06.issues) { issues.push(`预算：${issue}`); alert("notReady", `预算口径未就绪：${issue}`, null); }
    const totals = t06.sections.find((section) => section.totals?.length)?.totals?.[0];
    budgetCells.sales = totals?.cells[4] ?? null;
    budgetCells.cost = totals?.cells[5] ?? null;
  }

  // -----------------------------------------------------------------------
  // 下钻表（ReportSection[]：UI 可直接渲染；数量按单位分列、金额按币种分列）
  // -----------------------------------------------------------------------
  const LEVEL_PREFIX: Record<Level, string> = { project: "p|", agreement: "a|", package: "k|", material: "m|" };
  const emptyScope: FactScope = { projectId: null, agreementId: null, packageId: null, materialId: null };
  const byLabel = (level: Level) => (a: FactScope, b: FactScope) => levelLabel(level, a, index).localeCompare(levelLabel(level, b, index), "zh-Hans-CN");
  const sections: ReportSection[] = [];
  const deliveryQuantityCells = (entry: DeliveryEntry): ReportCell[] => [
    entry.unit, numeric(sum(entry.actual.get("normal")!)), numeric(sum(entry.actual.get("gift")!)), numeric(sum(entry.actual.get("afterSales")!)), numeric(sum(entry.actual.get("repairRecycle")!)),
    numeric(sum(entry.actual.get("salesReturn")!)), numeric(normalNet(entry)), numeric(docFilter ? null : sum(entry.plan)), numeric(docFilter ? null : sum(entry.pendingPlan)), numeric(docFilter ? null : sum(entry.pendingInstruction)),
  ];
  // 顶层交付指标直接复用物料明细的分单位合计，避免再次汇总产生口径差异。
  const unitTotals = new Map<string, DeliveryEntry>();
  const mergeDelivery = (unit: string, list: readonly DeliveryEntry[]): DeliveryEntry => {
    const merged = newDeliveryEntry(emptyScope, unit);
    for (const entry of list) {
      for (const purpose of LINE_PURPOSES) merged.actual.get(purpose)!.push(...entry.actual.get(purpose)!);
      merged.plan.push(...entry.plan); merged.pendingPlan.push(...entry.pendingPlan); merged.pendingInstruction.push(...entry.pendingInstruction); merged.sources.push(...entry.sources);
    }
    return merged;
  };
  for (const level of LEVELS) {
    const entries = [...deliveryEntries.entries()].filter(([key]) => key.startsWith(LEVEL_PREFIX[level])).map(([, entry]) => entry).sort((a, b) => byLabel(level)(a.scope, b.scope));
    const byUnit = new Map<string, DeliveryEntry[]>();
    for (const entry of entries) grouped(byUnit, entry.unit, (): DeliveryEntry[] => []).push(entry);
    sections.push({
      title: drilldownTitle("交付明细", level), columns: [...DELIVERY_COLUMNS],
      rows: entries.map((entry) => ({ cells: [...scopeCells(level, entry.scope, index), ...deliveryQuantityCells(entry)], sources: unique(entry.sources) })),
      totals: [...byUnit.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([unit, list]) => {
        const total = mergeDelivery(unit, list);
        if (level === "material") unitTotals.set(unit, total);
        return { cells: ["合计", "—", "—", "—", ...deliveryQuantityCells(total)], sources: unique(total.sources) };
      }),
    });
  }
  const moneyCells = (entry: InvoiceEntry): ReportCell[] => {
    const c = entry.currency;
    return [c, money(entry.blue.net, c), money(entry.blue.tax, c), money(entry.blue.gross, c), money(entry.red.net, c), money(entry.red.tax, c), money(entry.red.gross, c), money(entry.blue.gross + entry.red.gross + entry.unassigned.gross, c), money(entry.unassigned.gross, c)];
  };
  const mergeInvoice = (currency: string, list: readonly InvoiceEntry[]): InvoiceEntry => {
    const merged = newInvoiceEntry(emptyScope, currency);
    for (const entry of list) { merged.blue = addAmount(merged.blue, entry.blue); merged.red = addAmount(merged.red, entry.red); merged.unassigned = addAmount(merged.unassigned, entry.unassigned); merged.sources.push(...entry.sources); }
    return merged;
  };
  for (const level of LEVELS) {
    const entries = [...invoiceEntries.entries()].filter(([key]) => key.startsWith(LEVEL_PREFIX[level])).map(([, entry]) => entry).sort((a, b) => byLabel(level)(a.scope, b.scope));
    const byCurrency = new Map<string, InvoiceEntry[]>();
    for (const entry of entries) grouped(byCurrency, entry.currency, (): InvoiceEntry[] => []).push(entry);
    sections.push({
      title: drilldownTitle("开票明细", level), columns: [...INVOICE_COLUMNS],
      rows: entries.map((entry) => ({ cells: [...scopeCells(level, entry.scope, index), ...moneyCells(entry)], sources: unique(entry.sources) })),
      totals: [...byCurrency.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, list]) => ({ cells: ["合计", "—", "—", "—", ...moneyCells(mergeInvoice(currency, list))], sources: unique(list.flatMap((entry) => entry.sources)) })),
    });
  }
  const rowCount = { complete: 0, partial: 0, unknown: 0 };
  for (const row of completionRows) { if (row.status === "complete") rowCount.complete += 1; else if (row.status !== null) rowCount.partial += 1; else rowCount.unknown += 1; }
  sections.push({
    title: OVERVIEW_COMPLETION_SECTION, columns: [...COMPLETION_COLUMNS],
    rows: [...completionRows].sort((a, b) => byLabel("package")(a.scope, b.scope) || labelOf(index, "column_batches", a.batchId).localeCompare(labelOf(index, "column_batches", b.batchId), "zh-Hans-CN") || labelOf(index, "materials", a.materialId, "未知物料").localeCompare(labelOf(index, "materials", b.materialId, "未知物料"), "zh-Hans-CN")).map((row) => ({
      cells: [levelLabel("project", row.scope, index), levelLabel("agreement", row.scope, index), levelLabel("package", row.scope, index), labelOf(index, "column_batches", row.batchId), levelLabel("material", row.scope, index), row.unit ?? "未知", numeric(row.required), row.basis, numeric(row.delivered), numeric(row.required === null || row.delivered === null ? null : sum([row.required, negativeQuantity(row.delivered)])), STATUS_TEXT(row.status), row.note],
      sources: row.sources,
    })),
    totals: [{ cells: ["合计（物料行，非整列）", "—", "—", `${completionRows.length} 行`, `完整 ${rowCount.complete} · 未齐 ${rowCount.partial} · 未知 ${rowCount.unknown}；整列批对象见「${OVERVIEW_OBJECT_SECTION}」`, "—", null, null, null, null, null, null], sources: [] }],
  });
  // 整列批对象：按计数单位分别统计（列 / 批 / 辆 / 未标明单位），不互相合计
  const UNIT_ORDER: readonly string[] = [...OVERVIEW_COUNT_UNITS, OVERVIEW_UNMARKED_UNIT];
  const objectRows = [...completionObjects].sort((a, b) => byLabel("package")(a.scope, b.scope) || labelOf(index, "column_batches", a.batchId).localeCompare(labelOf(index, "column_batches", b.batchId), "zh-Hans-CN"));
  const objectUnit = (row: CompletionObjectRow): string => row.countUnit ?? OVERVIEW_UNMARKED_UNIT;
  const objectByUnit = new Map<string, CompletionObjectRow[]>();
  for (const row of objectRows) grouped(objectByUnit, objectUnit(row), (): CompletionObjectRow[] => []).push(row);
  const objectCells = (list: readonly CompletionObjectRow[]): ReportCell[] => [numeric(String(list.reduce((total, row) => total + row.total, 0))), numeric(String(list.reduce((total, row) => total + row.complete, 0))), numeric(String(list.reduce((total, row) => total + row.partial, 0))), numeric(String(list.reduce((total, row) => total + row.unknown, 0)))];
  sections.push({
    title: OVERVIEW_OBJECT_SECTION, columns: [...OBJECT_COLUMNS],
    rows: objectRows.map((row) => ({
      cells: [levelLabel("project", row.scope, index), levelLabel("agreement", row.scope, index), levelLabel("package", row.scope, index), labelOf(index, "column_batches", row.batchId), objectUnit(row), ...objectCells([row]), STATUS_TEXT(row.status), row.note],
      sources: row.sources,
    })),
    totals: [...objectByUnit.entries()].sort(([a], [b]) => UNIT_ORDER.indexOf(a) - UNIT_ORDER.indexOf(b)).map(([unit, list]) => ({
      cells: [`合计（${unit}）`, "—", "—", `${list.length} 个`, unit, ...objectCells(list), null, null],
      sources: unique(list.flatMap((row) => row.sources)),
    })),
  });
  const DIRECTION_LABEL = { blue: "蓝字", red: "红字" } as const;
  const STATUS_LABEL: Record<string, string> = { draft: "草稿", confirmed: "已确认", closed: "已关闭", cancelled: "已取消" };
  sections.push({
    title: OVERVIEW_REQUEST_SECTION, columns: [...REQUEST_COLUMNS],
    rows: pendingRows.sort((a, b) => a.requestNo.localeCompare(b.requestNo, "zh-Hans-CN") || a.order - b.order).map((row) => {
      const note = [
        row.unknown ? `来源兑现或关闭记录缺日期，截至日${unknownParts(row.unknown)}未知，不按 0 计入` : null,
        row.line.draft ? "草稿金额未知，不按 0 计入" : null,
        row.line.basis === "amount" ? "价格折让，按金额核算" : null,
        row.line.closedRemaining ? "余量已整体关闭" : null,
      ].filter(Boolean).join("；") || "—";
      return { cells: [...scopeCells("package", row.scope, index).slice(0, 3), row.requestNo, DIRECTION_LABEL[row.direction], STATUS_LABEL[row.status] ?? row.status, String(row.order), row.materialName, row.unit, numeric(row.line.requestedQuantity), numeric(row.line.executedQuantity), numeric(row.line.closedQuantity), numeric(row.signedQuantity), money(row.signedGross, row.currency), row.currency, note], sources: unique(row.sources) };
    }),
  });
  const months = monthsBetween(selection.from, selection.to);
  const unscheduled = [...deliveryTrend.keys()].some((key) => key.startsWith("未排期")) ? ["未排期"] : [];
  const deliveryTrendUnits = [...new Set([...deliveryTrend.values()].map((entry) => entry.unit))].sort();
  sections.push({
    title: OVERVIEW_DELIVERY_TREND_SECTION, columns: [...DELIVERY_TREND_COLUMNS],
    rows: [...months, ...unscheduled].flatMap((month) => deliveryTrendUnits.map((unit) => {
      const entry = deliveryTrend.get(`${month}|${unit}`) ?? newDeliveryEntry(emptyScope, unit);
      return { cells: [month, unit, numeric(normalNet(entry)), numeric(docFilter ? null : sum(entry.plan)), numeric(docFilter ? null : sum(entry.pendingPlan)), numeric(docFilter ? null : sum(entry.pendingInstruction))], sources: unique(entry.sources) };
    })),
  });
  const invoiceTrendCurrencies = [...new Set([...invoiceTrend.values()].map((entry) => entry.currency))].sort();
  sections.push({
    title: OVERVIEW_INVOICE_TREND_SECTION, columns: [...INVOICE_TREND_COLUMNS],
    rows: months.flatMap((month) => invoiceTrendCurrencies.map((currency) => {
      const entry = invoiceTrend.get(`${month}|${currency}`) ?? newInvoiceEntry(emptyScope, currency);
      return { cells: [month, currency, money(entry.blue.gross, currency), money(entry.red.gross, currency), money(entry.blue.gross + entry.red.gross + entry.unassigned.gross, currency), money(entry.unassigned.gross, currency)], sources: unique(entry.sources) };
    })),
  });

  // -----------------------------------------------------------------------
  // 顶层指标 + 统计带（每条数字都带来源；按单位/币种各一条，不跨单位/币种合计）
  // -----------------------------------------------------------------------
  const metrics: OverviewMetric[] = [];
  const metric = (key: OverviewMetricKey, band: OverviewBandKey, label: string, value: string | null, unit: string, drilldown: string | null, sources: readonly ReportSource[]) =>
    metrics.push({ key, band, label, value, unit, scope: selectionScope, drilldown, sources: unique(sources) });
  // 为范围内没有交付事实的义务补齐物料单位（明确 0，而非缺行）。
  for (const obligation of rows.obligations) {
    const pkg = textValue(obligation.values.package);
    if (!matchesDeliveryScope(selection, projectOfPackage(pkg), agreementOfPackage(pkg), pkg)) continue;
    const material = textValue(obligation.values.material);
    if (materialId !== null && material !== materialId) continue;
    const unit = textValue(obligation.values.unit) ?? textValue(index.row("materials", material)?.values.unit);
    if (unit !== null) grouped(unitTotals, unit, () => newDeliveryEntry(emptyScope, unit));
  }
  for (const [unit, entry] of [...unitTotals.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    metric("delivery.actual", "delivery.actual", "已确认实际交付（正常净量 = 正常 − 销售退回）", normalNet(entry), unit, drilldownTitle("交付明细", "project"), entry.sources);
    metric("delivery.plan", "delivery.plan", "已确认计划交付（与待发同一选版）", docFilter ? null : sum(entry.plan), unit, drilldownTitle("交付明细", "project"), entry.sources);
    metric("delivery.pending", "delivery.pending", "待发（计划未承接 + 指令未执行，截至日）", docFilter ? null : sumDecimalStrings([sum(entry.pendingPlan), sum(entry.pendingInstruction)]), unit, drilldownTitle("交付明细", "project"), entry.sources);
  }
  for (const unit of UNIT_ORDER) {
    const objects = completionObjects.filter((row) => objectUnit(row) === unit);
    const objectSources = unique(objects.flatMap((row) => row.sources));
    const countOf = (status: CompletionStatus): string => String(objects.filter((row) => row.status === status).length);
    metric("delivery.completion.complete", "delivery.completion", `整列批对象 = 完整（全部应交物料均完整；计数单位：${unit}）`, countOf("complete"), unit, OVERVIEW_OBJECT_SECTION, objectSources);
    metric("delivery.completion.partial", "delivery.completion", `整列批对象 = 部分（存在已交 < 应交的物料且无未知物料；计数单位：${unit}）`, countOf("partial"), unit, OVERVIEW_OBJECT_SECTION, objectSources);
    metric("delivery.completion.unstarted", "delivery.completion", "尚未执行", countOf("unstarted"), unit, OVERVIEW_OBJECT_SECTION, objectSources);
    metric("delivery.completion.unknown", "delivery.completion", `整列批对象 = 未知（不猜测；计数单位：${unit}）`, countOf(null), unit, OVERVIEW_OBJECT_SECTION, objectSources);
  }
  const currencyTotals = new Map<string, InvoiceEntry>();
  for (const binding of rows.package_agreement_bindings) {
    if (binding.values.state !== "bound" || String(binding.values.bound_date ?? "") > selection.asOf) continue;
    const pkg = textValue(binding.values.package);
    if (!matchesDeliveryScope(selection, projectOfPackage(pkg), agreementOfPackage(pkg), pkg)) continue;
    const currency = textValue(index.row("agreements", textValue(binding.values.agreement))?.values.currency);
    if (currency !== null) grouped(currencyTotals, currency, () => newInvoiceEntry(emptyScope, currency));
  }
  for (const [key, entry] of invoiceEntries) if (key.startsWith(LEVEL_PREFIX.material)) { const merged = grouped(currencyTotals, entry.currency, () => newInvoiceEntry(emptyScope, entry.currency)); merged.blue = addAmount(merged.blue, entry.blue); merged.red = addAmount(merged.red, entry.red); merged.unassigned = addAmount(merged.unassigned, entry.unassigned); merged.sources.push(...entry.sources); }
  for (const [currency, entry] of [...currencyTotals.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const drill = drilldownTitle("开票明细", "project");
    metric("invoice.blue", "invoice.blue", "蓝字开票（含税，已归属）", moneyText(entry.blue.gross, currency), currency, drill, entry.sources);
    metric("invoice.red", "invoice.red", "红字开票（含税，负数）", moneyText(entry.red.gross, currency), currency, drill, entry.sources);
    metric("invoice.net", "invoice.blue", "净开票（含税 = 蓝 + 红 + 票面未分配）", moneyText(entry.blue.gross + entry.red.gross + entry.unassigned.gross, currency), currency, drill, entry.sources);
    metric("invoice.unassigned", "invoice.unassigned", "票面未分配（含税，待登记内部归属）", moneyText(entry.unassigned.gross, currency), currency, drill, entry.sources);
  }
  const pendingDraftIssues = pendingRows.some((row) => row.line.draft) ? ["含草稿申请，金额未知，不按 0 计入"] : [];
  const pendingUndatedIssues = pendingRows.some((row) => row.unknown !== null) ? ["部分来源的兑现或关闭记录缺日期，无法确定截至日的剩余数量或金额，不按 0 计入"] : [];
  for (const [currency, pending] of [...pendingByCurrency.entries()].sort(([a], [b]) => a.localeCompare(b)))
    metric("invoice.pending", "invoice.pending", "欠开（申请剩余含税，蓝正红负）", pending.gross.some((value) => value === null) ? null : moneyText(pending.gross.reduce<bigint>((total, value) => total + (value ?? 0n), 0n), currency), currency, OVERVIEW_REQUEST_SECTION, pending.sources);
  for (const [unit, pending] of [...pendingByUnit.entries()].sort(([a], [b]) => a.localeCompare(b)))
    metric("invoice.pendingQuantity", "invoice.pending", "欠开数量（蓝正红负）", uncertainUnits.has(unit) ? null : sum(pending.quantities), unit, OVERVIEW_REQUEST_SECTION, pending.sources);
  const budgetValue = (cell: ReportCell): string | null => (cell !== null && typeof cell === "object" ? cell.number : null);
  if (options.budget && t06) {
    const config = options.budget.config;
    const unit = config.displayUnit === "minor" ? `${config.currency ?? "CNY"}·最小单位` : (config.currency ?? "币种未确认");
    const sources = t06.sections.flatMap((section) => section.totals?.flatMap((row) => row.sources) ?? []);
    metric("budget.sales", "budget.sales", "销售预算（T06 合计）", budgetValue(budgetCells.sales), unit, t06.sections[0]?.title ?? null, sources);
    metric("budget.cost", "budget.cost", "成本预算（T06 合计）", budgetValue(budgetCells.cost), unit, t06.sections[0]?.title ?? null, sources);
  }

  const rules = `${OVERVIEW_RULES_VERSION}+${RULES_VERSION}`;
  const cumulative: OverviewPeriod = { from: null, to: null, asOf: selection.asOf, basis: "cumulative" };
  const filterIssues = docFilter ? ["按单据筛选：只计所选单据"] : [];
  const deliverySources = [...unitTotals.values()].flatMap((entry) => entry.sources);
  const invoiceSources = [...currencyTotals.values()].flatMap((entry) => entry.sources);
  const bands: OverviewBand[] = [];
  const band = (key: OverviewBandKey, label: string, factSource: string, bandPeriod: OverviewPeriod, unit: string, purpose: string, rulesVersion: string, bandIssues: readonly string[], hasValue: boolean, sources: readonly ReportSource[]) =>
    bands.push({ key, label, factSource, period: bandPeriod, unit, purpose, rulesVersion, completeness: completeness(bandIssues, hasValue), issues: [...bandIssues], sources: unique(sources) });
  // 完整性：实体已绑定即可确定数值（含明确 0）；只有“不推导”（按单据筛选）或值为 null（预算口径未确认）才是 unknown
  const determined = !docFilter;
  band("delivery.actual", "实际交付", `delivery_documents(delivery_confirmed) + delivery_lines + delivery_sources：来源级归属，单据日在期间内且 ≤ 截至日；本期 ${actualCount} 条来源事实`, period, "物料单位", "实际交付进度：正常净量为主，赠品/售后/返修回收/销售退回分列", rules, filterIssues, true, deliverySources);
  band("delivery.plan", "计划交付", `delivery_plan_items：computeDeliveryRemainder 实际选用的已确认版本份额（plan_date 在期间内；本期 ${planCount} 条计划份额）`, period, "物料单位", "与待发同一选版的计划份额，不重复计版", rules, docFilter ? ["按单据筛选：不推导计划"] : remainder.issues, determined, deliverySources);
  band("delivery.pending", "待发", `computeDeliveryRemainder（截至日快照：计划未承接 + 指令未执行；${pendingCount} 条）`, period, "物料单位", "期间排期及未排期的待发量；逾期提醒另含期间前仍未完成的份额", rules, docFilter ? ["按单据筛选：不推导待发（不越界）"] : remainder.issues, determined, deliverySources);
  band("delivery.completion", "列批完成度", "delivery_sources.column_batch（已确认实际，截至日累计）对比当前选用定额 batch_quota_uses → quota_items / obligation_exceptions（quotaMaterialSuggestions）；整列批对象按 column_batches.count_unit 分别计数，缺失 → 未标明单位，不由 group_id 推断", cumulative, `计数单位：${UNIT_ORDER.join(" / ")}（不互相合计）`, "整列批对象聚合全部应交物料后判定：完整、部分、未知不猜测；物料行仅用于查看明细", rules, completionIssues, quotaAvailable, completionRows.flatMap((row) => row.sources));
  band("invoice.blue", "蓝字开票", `actual_invoices / actual_invoice_lines / invoice_allocations → invoiceEffects（归属快照定范围，票头补票面未分配；本期 ${invoiceCount} 条效果）`, period, "币种", "蓝字开票额（已归属；票面未分配单列）", rules, [], true, invoiceSources);
  band("invoice.red", "红字开票", "同上（红票归属效果为负数）", period, "币种", "红字开票额（负数，不取绝对值）", rules, [], true, invoiceSources);
  band("invoice.unassigned", "票面未分配", "invoiceEffects 行效果 − 已归属（范围取票头包件→项目/合同）", period, "币种", "待登记内部归属的票面金额", rules, [], true, invoiceSources);
  band("invoice.pending", "欠开", "invoice_requests / invoice_request_sources / invoice_adjustments → invoiceRequestRemainder（draft/confirmed 申请，申请日 ≤ 截至日；来源级关闭/兑现缺日期 → 该来源截至日剩余未知）", cumulative, "币种", "仍需开票的申请剩余（蓝正红负）；数量已执行/关闭的金额差异不构成欠开", rules, [...pendingDraftIssues, ...pendingUndatedIssues], true, pendingRows.flatMap((row) => row.sources));
  if (options.budget && t06) {
    const unit = options.budget.config.displayUnit === "minor" ? `${options.budget.config.currency ?? "CNY"}·最小单位` : (options.budget.config.currency ?? "币种未确认");
    const sources = t06.sections.flatMap((section) => section.totals?.flatMap((row) => row.sources) ?? []);
    band("budget.sales", "销售预算", `T06 buildBudgetReport（${t06.templateVersion}，${options.budget.config.id}）`, period, unit, "月度销售预算合计（引用，不复制）", `${rules}+${BUDGET_RULES_VERSION}`, t06.issues, budgetValue(budgetCells.sales) !== null, sources);
    band("budget.cost", "成本预算", `T06 buildBudgetReport（${t06.templateVersion}，${options.budget.config.id}）`, period, unit, "月度成本预算合计（引用，不复制）", `${rules}+${BUDGET_RULES_VERSION}`, t06.issues, budgetValue(budgetCells.cost) !== null, sources);
  }
  const ALERT_ORDER: Record<OverviewAlertKey, number> = { overdue: 0, missingPrice: 1, unconfirmed: 2, unreconciled: 3, unassigned: 4, notReady: 5 };
  alerts.sort((a, b) => ALERT_ORDER[a.key] - ALERT_ORDER[b.key] || a.detail.localeCompare(b.detail, "zh-Hans-CN"));

  const metadata: (readonly [string, string])[] = [
    ["期间", `${selection.from} 至 ${selection.to}`], ["截至日", selection.asOf],
    ["项目", selection.projectId ? labelOf(index, "projects", selection.projectId) : ALL], ["合同", selection.agreementId ? labelOf(index, "agreements", selection.agreementId) : ALL],
    ["包件", selection.packageId ? labelOf(index, "packages", selection.packageId) : ALL], ["物料", materialId ? labelOf(index, "materials", materialId) : ALL],
    ["交付计划版本", selection.planVersionId ?? "当前有效版本"], ["交付计划选用版本", docFilter ? "不推导" : remainder.planVersionIds.map((id) => labelOf(index, "delivery_plan_versions", id)).join("、") || "无"],
    ["开票申请", requestId ?? ALL], ["交付单据范围", docFilter ? `${docFilter.size} 张` : ALL],
    ["预算版本", options.budget ? `${options.budget.config.id}（${options.budget.config.label}）` : "未选择"],
    ["数据版本", selection.dataVersion], ["规则版本", `${rules}${options.budget ? `+${BUDGET_RULES_VERSION}` : ""}`], ["模板版本", OVERVIEW_TEMPLATE_VERSION],
  ];
  const overviewSelection: OverviewSelection = {
    ...selectionScope, planVersionId: selection.planVersionId ?? null, requestId, deliveryDocumentIds: selection.deliveryDocumentIds ? [...selection.deliveryDocumentIds] : null,
    deliveryKind: selection.deliveryKind ?? null, budgetProfileId: options.budget ? options.budget.config.id : null,
  };
  return {
    schemaVersion: 1, kind: "overview", title: "项目总览", templateVersion: OVERVIEW_TEMPLATE_VERSION, rulesVersion: rules, dataVersion: selection.dataVersion, period, selection: overviewSelection,
    metadata, bands, metrics, sections, alerts, remainder: overviewRemainder,
    reports: { T04: t04, T05: t05, T06: t06 },
    issues,
    notes: [
      "因缺价、草稿或未绑定而无法确定的金额与数量显示为未知，不按 0 计入",
      "数量按物料单位分列、金额按币种分列：不跨单位合计、不换算币种",
      "待发、欠开和列批完成度按截至日统计。计划按所选期间的排期展示，实际交付和票据只统计期间内且不晚于截至日的记录",
      "筛选只收窄不放宽：按单据筛选时不推导计划/待发；按物料筛选时排除物料未知的事实",
      `报表引用：T04 ${t04.templateVersion} / T05 ${t05.templateVersion} / T06 ${t06 ? t06.templateVersion : "未选择预算"}`,
    ],
  };
}
