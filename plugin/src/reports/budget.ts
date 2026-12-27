/**
 * T06 月度销售预算纯投影。纯函数：只读真实仓库行，不写、不查库、不成第二账本。
 * 口径任一未确认（null）→ 含缺项草稿（issues + null 单元格）；损坏输入抛 DomainError。
 * 去重：按 项目|包件|物料|期间 单元格；实际按事实日期归原月；开放指令/申请只计剩余；已完数量分差不再预测；
 * 红票 priceDiscount 永久折让不回补预测；成本 unitCost/periodCost 互斥；售价不驱动成本；手填不自动累计。
 * 开票链剩余逐来源投影：金额型 = 来源金额 − 按来源兑现 − 按来源关闭（绝不等分）；数量型 = 行级剩余按来源剩余量守恒分摊；
 * 整单关闭/取消后其余量不再预测；截止日后的关闭/取消回退为截止日时的开放状态；无日期的处置事件无法定位 → 对应范围未知。
 * 交付行按已保存来源归属（跨包件合行 package=null 按来源义务包件），未分配残余（allocateLineSources）留在行自身范围；开放指令残余纳入预测；
 * 成本依据须覆盖当月同范围内全部交付计数；未归属票据/包件未知残余只在其可能属于所选范围时报缺项，不阻塞其他范围冻结。
 */
import type { AuthorityRow } from "../authority.ts";
import type { InvoiceAdjustment } from "../domain/invoice-model.ts";
import type { InvoiceRows } from "../invoice-writes.ts";
import { invoiceFactsFromRows, invoiceIds } from "../invoice-writes.ts";
import { authorityDeliveryIds, currentPlanItems, deliveryFactsFromRows } from "../delivery-writes.ts";
import { distributeInteger } from "../domain/allocation.ts";
import { divideRoundHalfAway, formatScaled, parseDecimal, rescaleRoundHalfAway, toScaled } from "../domain/decimal.ts";
import { calendarDate } from "../domain/dates.ts";
import { groupBy } from "../domain/indexes.ts";
import { allocateLineSources, openInstructionSources, reservationBalance, type DeliveryFacts, type DeliverySource } from "../domain/delivery.ts";
import { invoiceAllocationScope, invoiceEffects, invoiceRequestRemainder, type InvoiceFacts, type InvoiceRequestRemainderLine } from "../domain/invoice.ts";
import { computeLineAmounts, formatAmountMinor, parseAmountMinor } from "../domain/money.ts";
import { CURRENCIES, DomainError, PRICE_MAX_SCALE, QUANTITY_MAX_SCALE, TAX_RATE_MAX_SCALE, currencyMinorScale } from "../domain/rules.ts";
import type { ReportCell, ReportDataset, ReportRow, ReportSection, ReportSource } from "./dataset.ts";
import { budgetEvidenceLabels, budgetEvidenceSection, type BudgetEvidenceRow } from "./budget-evidence.ts";
import { bindingInEffect, type ReportSelection } from "./selection.ts";

// ---------------------------------------------------------------------------
// 最小输入契约（对齐冻结实体 budget_profiles / budget_estimates）
// ---------------------------------------------------------------------------

export type BudgetSalesBasis = "deliveryForecast" | "invoiceForecast" | "manualEstimate";
export type BudgetTaxBasis = "exclusive" | "inclusive";
/** minor = 最小币种单位整数文本；major = 主单位十进制文本（formatAmountMinor）。 */
export type BudgetDisplayUnit = "minor" | "major";
export type BudgetEstimateKind = "unitCost" | "periodCost" | "periodSales";

export type BudgetScope =
  | { readonly kind: "project"; readonly project: string }
  | { readonly kind: "package"; readonly project: string; readonly package: string }
  | { readonly kind: "packageMaterial"; readonly project: string; readonly package: string; readonly material: string };

/** budget_profiles 行；null = 未确认（只出草稿）。cutoff = 事实截止日 YYYY-MM-DD；digest = 宿主行摘要，null = 未保存。 */
export interface BudgetConfiguration {
  readonly id: string;
  /** frozen = 已保存配置；其他值表示未保存（结果标草稿）。 */
  readonly state: string;
  readonly versionKey: string;
  readonly label: string;
  readonly basis: BudgetSalesBasis | null;
  readonly taxBasis: BudgetTaxBasis | null;
  readonly currency: string | null;
  readonly displayUnit: BudgetDisplayUnit | null;
  /** YYYY-MM */
  readonly month: string | null;
  readonly cutoff: string | null;
  readonly digest: string | null;
}

/** budget_estimates 行：periodMinor 与 unitCost 按 kind 互斥；null = 未填（未知），不是 0。 */
export interface BudgetEstimate {
  readonly id: string;
  readonly profile: string;
  readonly kind: BudgetEstimateKind;
  /** 同 profile 内的范围键；与 project/package/material 必须一致，用于去重而非累计。 */
  readonly scopeKey: string;
  /** YYYY-MM */
  readonly month: string;
  readonly currency: string;
  /** 整数最小币种单位（periodSales / periodCost）。 */
  readonly periodMinor: string | null;
  /** 精确成本单价 ≤4 位小数（unitCost）。 */
  readonly unitCost: string | null;
  /** 依据说明（periodCost 必填）。 */
  readonly basis: string | null;
  readonly project: string | null;
  readonly package: string | null;
  readonly material: string | null;
  /** 宿主 budget_estimates 行摘要；null = 未保存输入（结果标草稿，且不列为来源）。 */
  readonly digest: string | null;
}

export const T06_COLUMNS = ["序号", "项目类型", "客户", "项目", "销售价", "材料成本", "备注"] as const;
export const T06_TEMPLATE_VERSION = "T06.2";
export const BUDGET_RULES_VERSION = "budget-rules@1.2";
export const budgetReadEntities = [
  "projects", "parties", "packages", "package_agreement_bindings", "materials", "obligations",
  "delivery_series", "delivery_plan_versions", "delivery_plan_logical_items", "delivery_plan_items",
  "delivery_documents", "delivery_lines", "delivery_sources",
  "invoice_series", "invoice_plan_versions", "invoice_plan_logical_items", "invoice_plan_items",
  "invoice_requests", "invoice_request_lines", "invoice_request_sources",
  "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments",
] as const;

const SALES_BASES: readonly BudgetSalesBasis[] = ["deliveryForecast", "invoiceForecast", "manualEstimate"];
const TAX_BASES: readonly BudgetTaxBasis[] = ["exclusive", "inclusive"];
const DISPLAY_UNITS: readonly BudgetDisplayUnit[] = ["minor", "major"];
const KINDS: readonly BudgetEstimateKind[] = ["unitCost", "periodCost", "periodSales"];
const INVOICE_ENTITIES = ["invoice_requests", "invoice_request_lines", "invoice_request_sources", "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments"] as const;
const DELIVERY_FACT_ENTITIES = ["delivery_documents", "delivery_lines", "delivery_sources"] as const;
const DELIVERY_PLAN_ENTITIES = ["delivery_series", "delivery_plan_versions", "delivery_plan_logical_items", "delivery_plan_items"] as const;
const INVOICE_PLAN_ENTITIES = ["invoice_series", "invoice_plan_versions", "invoice_plan_logical_items", "invoice_plan_items"] as const;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

// ---------------------------------------------------------------------------
// 校验：损坏抛 DomainError；未确认是草稿缺项，由 buildBudgetReport 记 issue
// ---------------------------------------------------------------------------

function text(value: unknown, code: string, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new DomainError(code, `${label}必须是非空字符串`);
  return value;
}
function pick<T extends string>(value: unknown, allowed: readonly T[], code: string, label: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new DomainError(code, `${label}非法：${JSON.stringify(value)}`);
  return value as T;
}
function optionalPick<T extends string>(value: unknown, allowed: readonly T[], code: string, label: string): T | null {
  return value === null || value === undefined ? null : pick(value, allowed, code, label);
}
export function budgetMonth(value: unknown, code = "budget_month", label = "月份"): string {
  const month = text(value, code, label);
  if (!MONTH_PATTERN.test(month)) throw new DomainError(code, `${label}必须是 YYYY-MM：${month}`);
  calendarDate(`${month}-01`);
  return month;
}
/** 由 project/package/material 列导出范围；三者全空为损坏。 */
export function budgetScopeOf(input: { readonly project: string | null; readonly package: string | null; readonly material: string | null }): BudgetScope {
  const project = text(input.project, "budget_scope", "手填 project");
  if (input.package === null) {
    if (input.material !== null) throw new DomainError("budget_scope", "手填有物料无包件");
    return { kind: "project", project };
  }
  const pkg = text(input.package, "budget_scope", "手填 package");
  if (input.material === null) return { kind: "package", project, package: pkg };
  return { kind: "packageMaterial", project, package: pkg, material: text(input.material, "budget_scope", "手填 material") };
}
export function budgetScopeKey(scope: BudgetScope): string {
  return scope.kind === "project" ? `project:${scope.project}` : scope.kind === "package" ? `package:${scope.project}/${scope.package}` : `material:${scope.project}/${scope.package}/${scope.material}`;
}

export function validateBudgetConfiguration(config: BudgetConfiguration): void {
  text(config.id, "budget_profile", "配置 id");
  text(config.state, "budget_profile", "配置 state");
  text(config.versionKey, "budget_profile", "配置 version_key");
  text(config.label, "budget_profile", "配置 label");
  optionalPick(config.basis, SALES_BASES, "budget_sales_basis", "销售依据");
  optionalPick(config.taxBasis, TAX_BASES, "budget_tax_basis", "税口径");
  if (config.currency !== null) pick(config.currency, Object.keys(CURRENCIES), "currency_unknown", "币种");
  optionalPick(config.displayUnit, DISPLAY_UNITS, "budget_display_unit", "金额单位");
  if (config.month !== null) budgetMonth(config.month, "budget_month", "月份截止");
  if (config.cutoff !== null) calendarDate(text(config.cutoff, "budget_cutoff", "截止日"));
}

export function validateBudgetEstimates(inputs: readonly BudgetEstimate[]): void {
  const seen = new Set<string>();
  for (const input of inputs) {
    const id = text(input.id, "budget_estimate", "手填 id");
    if (seen.has(id)) throw new DomainError("budget_estimate_duplicate", `手填输入 ID 重复：${id}`);
    seen.add(id);
    text(input.profile, "budget_estimate", "手填 profile");
    const kind = pick(input.kind, KINDS, "budget_estimate", "手填 kind");
    text(input.scopeKey, "budget_estimate", "手填 scope_key");
    budgetMonth(input.month, "budget_estimate", "手填月份");
    const currency = pick(input.currency, Object.keys(CURRENCIES), "currency_unknown", "手填币种");
    const scope = budgetScopeOf(input);
    if (input.scopeKey.trim() !== budgetScopeKey(scope)) throw new DomainError("budget_scope", `手填 ${id} scope_key 与 project/package/material 不一致`);
    if (input.periodMinor !== null) parseAmountMinor(input.periodMinor, currency);
    if (input.unitCost !== null) parseDecimal(input.unitCost, { maxScale: PRICE_MAX_SCALE, allowNegative: false });
    if (kind === "unitCost") {
      if (scope.kind !== "packageMaterial") throw new DomainError("budget_estimate", `手填 ${id}：unitCost 必须是包件物料范围`);
      if (input.unitCost === null || input.periodMinor !== null) throw new DomainError("budget_estimate", `手填 ${id}：unitCost 只携带 unit_cost`);
    } else {
      if (kind === "periodCost" && scope.kind === "packageMaterial") throw new DomainError("budget_estimate", `手填 ${id}：periodCost 范围为项目或包件`);
      if (input.periodMinor === null || input.unitCost !== null) throw new DomainError("budget_estimate", `手填 ${id}：${kind} 只携带 period_minor`);
    }
  }
}

/** 交付计数链读取判定（R1 只读实际使用的链 + F1 覆盖检查），报表与面板取数同口径。
 * ① 本月范围内有 unitCost → 必读（成本按同格计数计价）；② 本月范围内有 periodCost 且未覆盖选择范围的全部可能计数 → 必读
 * （覆盖检查需要当月同范围全部交付计数，否则项目内另一包件"有计数无依据"会被静默当 0）。
 * 快路径（依据已覆盖全部可能计数，不必读链）：有 periodCost 的项目要么有项目级 periodCost，要么（按包件/合同选择时）
 * 所选包件各有包级 periodCost；无任何 periodCost 的项目只会报 cost_basis_missing，同样不必读链。
 * scope=null 表示选择范围未知（面板取数）：只认项目级 periodCost 为覆盖，有包级 periodCost 即读链 —— 宁多读不漏读。 */
export function budgetUsesDeliveryCount(month: string | null, inputs: readonly (Pick<BudgetEstimate, "kind" | "month" | "package"> & { readonly project?: string | null })[],
  scope: { readonly projectIds: readonly string[]; readonly packageOf: (packageId: string) => string | null; readonly allowedPackageIds: ReadonlySet<string> | null } | null): boolean {
  if (month === null) return false;
  const inMonth = inputs.filter((input) => input.month === month && (input.kind === "unitCost" || input.kind === "periodCost"));
  if (inMonth.some((input) => input.kind === "unitCost")) return true;
  const periodCosts = inMonth.filter((input) => input.kind === "periodCost");
  if (scope === null) return periodCosts.some((input) => input.package !== null);
  return !scope.projectIds.every((project) => {
    const applies = (input: Pick<BudgetEstimate, "package"> & { readonly project?: string | null }): boolean => input.project === project
      && (scope.allowedPackageIds === null || (input.package !== null && scope.allowedPackageIds.has(input.package)));
    const own = periodCosts.filter(applies);
    if (own.length === 0 || own.some((input) => input.package === null)) return true;
    if (scope.allowedPackageIds === null) return false;
    const packages = [...scope.allowedPackageIds].filter((id) => scope.packageOf(id) === project);
    return packages.length === 0 || packages.every((id) => own.some((input) => input.package === id));
  });
}

// ---------------------------------------------------------------------------
// 内部结构
// ---------------------------------------------------------------------------

interface Cell { readonly projectId: string; readonly packageId: string; readonly materialId: string }
interface Component {
  readonly cell: Cell;
  readonly month: string;
  readonly quantity: bigint;
  readonly net: bigint | null;
  readonly tax: bigint | null;
  readonly sources: readonly ReportSource[];
}
interface CostDeduction {
  readonly label: string;
  readonly sources: readonly ReportSource[];
}
interface DeliveryCount {
  readonly cell: Cell;
  readonly month: string;
  readonly unit: string | null;
  readonly kind: "actual" | "salesReturn" | "open" | "uninstructed";
  /** 计数所用原始数量（行、来源或计划份额）与本项应扣量。 */
  readonly originalQuantity: string;
  readonly deducted: bigint;
  readonly unallocated?: boolean;
  readonly sources: readonly ReportSource[];
  readonly deductions?: readonly CostDeduction[];
}
interface UnitCount {
  readonly unit: string | null;
  readonly parts: { readonly part: DeliveryCount; readonly quantity: bigint }[];
  quantity: bigint;
}
interface CostCountCell {
  readonly cell: Cell;
  readonly units: Map<string | DeliveryCount, UnitCount>;
}
interface Uninstructed { readonly cell: Cell; readonly month: string; readonly quantity: bigint; readonly unit: string | null; readonly planItem: ReportSource }
/** 非预算币种的事实：不换算、不计入金额；销售价是明确的部分数值（行备注 + currency_mismatch 说明），不以看似完整的值呈现。 */
interface Excluded { readonly cell: Cell; readonly month: string }
interface Chain { readonly actuals: readonly Component[]; readonly remainders: readonly Component[]; readonly uninstructed: readonly Uninstructed[]; readonly excluded: readonly Excluded[] }
interface DeliveryChain extends Chain { readonly counts: readonly DeliveryCount[] }
const EMPTY_CHAIN: Chain = { actuals: [], remainders: [], uninstructed: [], excluded: [] };

export interface IssueLog { add(code: string, detail: string): void; readonly items: readonly { readonly code: string; readonly detail: string }[] }
function issueLog(): IssueLog {
  const seen = new Set<string>();
  const items: { code: string; detail: string }[] = [];
  return {
    items,
    add(code, detail) { const key = `${code}|${detail}`; if (!seen.has(key)) { seen.add(key); items.push({ code, detail }); } },
  };
}

interface Context {
  readonly rows: InvoiceRows;
  readonly issues: IssueLog;
  readonly currency: string | null;
  readonly month: string | null;
  readonly asOf: string;
  /** 截止日可信且口径完整时为 true；false 时金额一律未知（不报看似完整的值）。 */
  amountsKnown: boolean;
  readonly allowedPackageIds: ReadonlySet<string> | null;
  /** 选择的合同（物理 id）；票头合同明确指向其他合同时，未归属票据不影响本选择。 */
  readonly agreementId: string | null;
  readonly projectId: string | null;
  readonly allowedDeliveryDocumentIds: ReadonlySet<string> | null;
  readonly deliveryKind: "instruction" | "actual" | null;
  readonly requestId: string | null;
  /** 截止日截取后引用跨截止日、无法还原的项目：该项目金额一律未知（不静默 0）。 */
  readonly asofUnknownProjects: ReadonlySet<string>;
}

export function budgetQuantityText(base: bigint): string {
  const negative = base < 0n;
  const digits = (negative ? -base : base).toString().padStart(QUANTITY_MAX_SCALE + 1, "0");
  const text = `${whole(digits)}.${digits.slice(digits.length - QUANTITY_MAX_SCALE)}`.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return negative && base !== 0n ? `-${text}` : text;
  function whole(d: string): string { return d.slice(0, d.length - QUANTITY_MAX_SCALE) || "0"; }
}
function qtyBase(value: string): bigint {
  const parsed = parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
  return BigInt(parsed.sign) * BigInt(parsed.digits) * 10n ** BigInt(QUANTITY_MAX_SCALE - parsed.scale);
}
const monthOf = (date: string): string => date.slice(0, 7);
function rowsOf(rows: InvoiceRows, entity: string): readonly AuthorityRow[] {
  const list = rows[entity];
  return Array.isArray(list) ? list : [];
}
const sourceOf = (entity: string, row: AuthorityRow | undefined): ReportSource[] => (row ? [{ entity, id: row.id, digest: row.digest }] : []);
function indexRows(rows: InvoiceRows, entity: string, toDomainId: (id: string) => string): Map<string, AuthorityRow> {
  return new Map(rowsOf(rows, entity).map((row) => [toDomainId(row.id), row]));
}
const canonicalId = (domainId: string, prefix: string): string => (domainId.startsWith(prefix) ? domainId.slice(prefix.length) : domainId);
function projectOfPackage(rows: InvoiceRows, packageId: string): string | null {
  const project = rowsOf(rows, "packages").find((row) => row.id === packageId)?.values.project;
  return typeof project === "string" && project !== "" ? project : null;
}
function costMinor(quantity: bigint, unitCost: string, currency: string): bigint {
  const price = toScaled(parseDecimal(unitCost, { maxScale: PRICE_MAX_SCALE, allowNegative: false }));
  return rescaleRoundHalfAway({ value: quantity * price.value, scale: QUANTITY_MAX_SCALE + price.scale }, currencyMinorScale(currency));
}

// ---------------------------------------------------------------------------
// 按截止日重建读投影输入（纯函数；不改原行）
// ---------------------------------------------------------------------------

/**
 * 截止日重建（纯函数，不改原行）：截止后的交付/票据/申请/调整剔除；截止后的指令关闭与调拨回退为开放（剩余仍归原指令）；
 * 截止后或无日期的申请状态事件于开票链单独判定。事实图保留当前申请状态和来源关联，用于校验真实归属；
 * 无日期的指令关闭不会到达这里：正式数据由读投影拒绝（delivery_close_fields）。
 */
/** 截止日截取后仍保留的行引用了被截止日剪掉的行（原始资料中存在）：该引用无法在截止日资料中还原（调用方输出有明确原因的未知草稿，不静默按 0 / 无归属处理）。projectId = 可定位的受影响项目；null = 无法定位。原始资料中本就不存在的引用不在此列（由读投影按原始无效拒绝）。 */
export interface AsOfDangling { readonly entity: string; readonly id: string; readonly reason: string; readonly projectId: string | null }

export function rowsAsOf(rows: InvoiceRows, cutoff: string): { readonly rows: InvoiceRows; readonly dangling: readonly AsOfDangling[] } {
  const documents = rowsOf(rows, "delivery_documents");
  const documentById = new Map(documents.map((doc) => [doc.id, doc]));
  const keptDocuments = new Map<string, AuthorityRow>();
  const reverted = (row: AuthorityRow, patch: { readonly [key: string]: string | null }): AuthorityRow => ({ ...row, values: { ...row.values, ...patch } });
  for (const doc of documents) {
    if (String(doc.values.date ?? "") > cutoff) continue;
    const phase = String(doc.values.phase ?? "");
    const closedDate = doc.values.closed_date;
    const undated = typeof closedDate !== "string" || closedDate === "";
    if (phase === "instruction_closed" && !undated && closedDate > cutoff) keptDocuments.set(doc.id, reverted(doc, { phase: "instruction_open", closed_date: null, closed_reason: null }));
    else if (phase === "instruction_transferred") {
      const target = documentById.get(String(doc.values.transferred_to ?? ""));
      const transferDate = typeof target?.values.date === "string" ? target.values.date : "";
      keptDocuments.set(doc.id, transferDate > cutoff ? reverted(doc, { phase: "instruction_open", transferred_to: null }) : doc);
    } else keptDocuments.set(doc.id, doc);
  }
  const lines = rowsOf(rows, "delivery_lines").filter((line) => keptDocuments.has(String(line.values.document)));
  const lineIds = new Set(lines.map((line) => line.id));
  const sources = rowsOf(rows, "delivery_sources").filter((source) => lineIds.has(String(source.values.owner_line)));
  const byDate = (entity: string): AuthorityRow[] => rowsOf(rows, entity).filter((row) => String(row.values.date ?? "") <= cutoff);
  const invoices = byDate("actual_invoices");
  const invoiceIds = new Set(invoices.map((invoice) => invoice.id));
  const invoiceLines = rowsOf(rows, "actual_invoice_lines").filter((line) => invoiceIds.has(String(line.values.invoice)));
  const requests = byDate("invoice_requests");
  const requestIds = new Set(requests.map((request) => request.id));
  const requestLines = rowsOf(rows, "invoice_request_lines").filter((line) => requestIds.has(String(line.values.request)));
  const requestLineIds = new Set(requestLines.map((line) => line.id));
  const requestSources = rowsOf(rows, "invoice_request_sources").filter((source) => requestLineIds.has(String(source.values.request_line)));
  const requestSourceIds = new Set(requestSources.map((source) => source.id));
  const allocations = rowsOf(rows, "invoice_allocations").filter((allocation) => invoiceIds.has(String(allocation.values.invoice)) && (allocation.values.application_source == null || requestSourceIds.has(String(allocation.values.application_source))));
  const allocationIds = new Set(allocations.map((allocation) => allocation.id));
  const adjustments = byDate("invoice_adjustments").filter((adj) =>
    (!adj.values.request || requestIds.has(String(adj.values.request)))
    && (!adj.values.request_source || requestSourceIds.has(String(adj.values.request_source)))
    && (!adj.values.actual_invoice || invoiceIds.has(String(adj.values.actual_invoice)))
    && (!adj.values.actual_allocation || allocationIds.has(String(adj.values.actual_allocation))));
  // 跨截止日引用：保留行指向被截止日剪掉的行（承接指令源 / 调拨来源 / 原行 / 原蓝票 / 原蓝归属），或保留票据的归属指向截止日后申请 → 无法还原。
  // 只处理“原始资料中存在、仅因截止日被剪掉”的引用：交付引用在重建行中断开（置 null），红票连同其行与归属整体移出重建行（红冲对象截至截止日不存在），
  // 并记为 dangling —— 调用方必须输出有明确原因的未知，不得静默按无承接 / 无红冲处理。原始资料中本就不存在的引用不是截取造成的：不改写，留给读投影按原始无效拒绝。
  const dangling: AsOfDangling[] = [];
  const patches = new Map<string, Record<string, null>>();
  const broken = (entity: string, row: AuthorityRow, column: string, reason: string, projectId: string | null): void => {
    const key = `${entity}|${row.id}`;
    patches.set(key, { ...(patches.get(key) ?? {}), [column]: null });
    dangling.push({ entity, id: row.id, reason, projectId });
  };
  const project = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  const obligationProject = new Map(rowsOf(rows, "obligations").map((row) => [row.id, projectOfPackage(rows, String(row.values.package ?? ""))]));
  // 交付引用断链的受影响项目：先取承载交付行保存的项目快照（与交付链按行快照归属同口径），再回退行包件、义务的当前项目；包件改属后不把历史未知记到新项目
  const lineById = new Map(lines.map((line) => [line.id, line]));
  const lineProject = (line: AuthorityRow): string | null => project(line.values.project) ?? projectOfPackage(rows, String(line.values.package ?? ""));
  const sourceProject = (source: AuthorityRow): string | null => (lineById.has(String(source.values.owner_line)) ? lineProject(lineById.get(String(source.values.owner_line))!) : null) ?? obligationProject.get(String(source.values.obligation ?? "")) ?? null;
  const allocationProject = (allocation: AuthorityRow): string | null => project(allocation.values.project) ?? obligationProject.get(String(allocation.values.obligation ?? "")) ?? null;
  const invoiceProject = (invoiceId: string): string | null => {
    const found = new Set(rowsOf(rows, "invoice_allocations").filter((allocation) => String(allocation.values.invoice ?? "") === invoiceId).map(allocationProject).filter((value): value is string => value !== null));
    return found.size === 1 ? [...found][0]! : null;
  };
  const fullIds = (entity: string): Set<string> => new Set(rowsOf(rows, entity).map((row) => row.id));
  // 仅当目标在原始资料中存在、只是被截止日剪掉时才算截取造成的断链
  const cut = (ref: unknown, kept: Set<string>, all: Set<string>): ref is string => typeof ref === "string" && ref !== "" && !kept.has(ref) && all.has(ref);
  const allSources = fullIds("delivery_sources");
  const keptSourceIds = new Set(sources.map((source) => source.id));
  for (const source of sources) {
    for (const [column, label] of [["instruction_source", "承接指令源"], ["transferred_from", "调拨来源"]] as const) {
      const ref = source.values[column];
      if (!cut(ref, keptSourceIds, allSources)) continue;
      broken("delivery_sources", source, column, `交付来源 ${source.id} 的${label} ${ref} 在截止日 ${cutoff} 之后，承接关系无法还原`, sourceProject(source));
    }
  }
  const keptLineIds = new Set(lines.map((line) => line.id));
  const allLines = fullIds("delivery_lines");
  for (const line of lines) {
    const ref = line.values.original_line;
    if (!cut(ref, keptLineIds, allLines)) continue;
    broken("delivery_lines", line, "original_line", `交付行 ${line.id} 的原行 ${ref} 在截止日 ${cutoff} 之后，退换关系无法还原`, lineProject(line));
  }
  const keptInvoiceIds = new Set(invoices.map((invoice) => invoice.id));
  const allInvoices = fullIds("actual_invoices");
  // 原蓝票 / 原蓝归属被剪掉的红票：红冲对象截至截止日不存在，整票（含行与归属）移出重建行，金额按 dangling 记未知
  const droppedInvoices = new Set<string>();
  for (const invoice of invoices) {
    const ref = invoice.values.original_invoice;
    if (!cut(ref, keptInvoiceIds, allInvoices)) continue;
    droppedInvoices.add(invoice.id);
    dangling.push({ entity: "actual_invoices", id: invoice.id, reason: `红票 ${invoice.values.invoice_no ?? invoice.id} 的原蓝票 ${ref} 在截止日 ${cutoff} 之后，红冲关系无法还原`, projectId: invoiceProject(invoice.id) });
  }
  const keptAllocationIds = new Set(allocations.map((allocation) => allocation.id));
  const allAllocations = fullIds("invoice_allocations");
  const allRequestSources = fullIds("invoice_request_sources");
  for (const allocation of rowsOf(rows, "invoice_allocations")) {
    const invoiceId = String(allocation.values.invoice ?? "");
    if (!keptInvoiceIds.has(invoiceId)) continue;
    const owner = allocationProject(allocation);
    if (keptAllocationIds.has(allocation.id) && cut(allocation.values.original_blue_allocation, keptAllocationIds, allAllocations)) {
      droppedInvoices.add(invoiceId);
      dangling.push({ entity: "invoice_allocations", id: allocation.id, reason: `票据归属 ${allocation.id} 的原蓝归属 ${String(allocation.values.original_blue_allocation)} 在截止日 ${cutoff} 之后，红冲归属无法还原`, projectId: owner });
    }
    // 保留票据的归属被剪掉（它执行的申请来源在截止日之后）：该票据金额的归属无法还原
    const application = allocation.values.application_source;
    if (!keptAllocationIds.has(allocation.id) && cut(application, requestSourceIds, allRequestSources))
      dangling.push({ entity: "invoice_allocations", id: allocation.id, reason: `票据 ${invoiceId} 的归属 ${allocation.id} 引用截止日 ${cutoff} 之后的申请来源 ${application}，该票据金额的归属无法还原`, projectId: owner });
  }
  const keptInvoices = invoices.filter((invoice) => !droppedInvoices.has(invoice.id));
  const survivingInvoiceIds = new Set(keptInvoices.map((invoice) => invoice.id));
  const keptInvoiceLines = invoiceLines.filter((line) => survivingInvoiceIds.has(String(line.values.invoice)));
  const keptAllocations = allocations.filter((allocation) => survivingInvoiceIds.has(String(allocation.values.invoice)));
  const survivingAllocationIds = new Set(keptAllocations.map((allocation) => allocation.id));
  const keptAdjustments = adjustments.filter((adj) => (!adj.values.actual_invoice || survivingInvoiceIds.has(String(adj.values.actual_invoice))) && (!adj.values.actual_allocation || survivingAllocationIds.has(String(adj.values.actual_allocation))));
  const patchedRows = (entity: string, list: readonly AuthorityRow[]): AuthorityRow[] => list.map((row) => { const patch = patches.get(`${entity}|${row.id}`); return patch ? reverted(row, patch) : row; });
  return { rows: { ...rows, delivery_documents: [...keptDocuments.values()], delivery_lines: patchedRows("delivery_lines", lines), delivery_sources: patchedRows("delivery_sources", sources), actual_invoices: keptInvoices, actual_invoice_lines: keptInvoiceLines, invoice_allocations: keptAllocations, invoice_adjustments: keptAdjustments, invoice_requests: requests, invoice_request_lines: requestLines, invoice_request_sources: requestSources }, dangling };
}

// ---------------------------------------------------------------------------
// 装配
// ---------------------------------------------------------------------------

interface Totals { quantity: bigint; net: bigint; tax: bigint; unknown: boolean; count: number }
const emptyTotals = (): Totals => ({ quantity: 0n, net: 0n, tax: 0n, unknown: false, count: 0 });
function addComponent(totals: Totals, component: Component): void {
  totals.quantity += component.quantity;
  totals.count += 1;
  if (component.net === null || component.tax === null) { totals.unknown = true; return; }
  totals.net += component.net;
  totals.tax += component.tax;
}
const withinScope = (cell: Cell, scope: BudgetScope): boolean =>
  scope.kind === "project" ? cell.projectId === scope.project
    : scope.kind === "package" ? cell.projectId === scope.project && cell.packageId === scope.package
      : cell.projectId === scope.project && cell.packageId === scope.package && cell.materialId === scope.material;

function collectCostCounts(counts: readonly DeliveryCount[], includes: (part: DeliveryCount) => boolean): Map<string, CostCountCell> {
  const cells = new Map<string, CostCountCell>();
  for (const part of counts) {
    if (!includes(part)) continue;
    const key = JSON.stringify(part.cell);
    const cell = cells.get(key) ?? { cell: part.cell, units: new Map<string | DeliveryCount, UnitCount>() };
    cells.set(key, cell);
    // 未知单位没有共同口径，即使两条未知记录也不能相加或抵消。
    const unitKey = part.unit ?? part;
    const count = cell.units.get(unitKey) ?? { unit: part.unit, parts: [], quantity: 0n };
    cell.units.set(unitKey, count);
    const quantity = qtyBase(part.originalQuantity) - part.deducted;
    const signed = part.kind === "salesReturn" ? -quantity : quantity;
    count.parts.push({ part, quantity: signed });
    count.quantity += signed;
  }
  return cells;
}

function allUnitsNetZero(count: CostCountCell): boolean {
  return count.units.size > 0 && [...count.units.values()].every(unit => unit.unit !== null && unit.quantity === 0n);
}

function costCountText(count: CostCountCell): string {
  return [...count.units.values()].map(unit => `${budgetQuantityText(unit.quantity)} ${unit.unit ?? "单位待补"}`).join("、");
}

function evidenceCountText(count: CostCountCell): string {
  return `${count.units.size === 1 ? "合计" : "分单位净量"} ${costCountText(count)}`;
}

const ESTIMATE_LABELS: Readonly<Record<BudgetEstimateKind, string>> = {
  unitCost: "单价材料成本", periodCost: "期间材料成本", periodSales: "人工期间销售",
};
const COUNT_LABELS: Readonly<Record<DeliveryCount["kind"], string>> = {
  actual: "本期实际交付", salesReturn: "本期销售退回", open: "开放指令剩余", uninstructed: "未下达计划",
};
interface RowResult {
  readonly row: ReportRow;
  readonly sales: bigint | null;
  readonly cost: bigint | null;
  readonly evidence: readonly BudgetEvidenceRow[];
}

function budgetAmountCell(minor: bigint | null, config: BudgetConfiguration): ReportCell {
  if (minor === null || config.displayUnit === null || config.currency === null) return null;
  return { number: config.displayUnit === "minor" ? minor.toString() : formatAmountMinor(minor, config.currency) };
}

/** 同范围同 kind 同月多条手填：不累计；冲突记缺项（该范围金额置未知，不静默取首条）。 */
function estimatesByScope(issues: IssueLog, inputs: readonly BudgetEstimate[], kind: BudgetEstimateKind, month: string): {
  readonly picks: BudgetEstimate[];
  readonly conflicts: ReadonlyMap<string, readonly BudgetEstimate[]>;
} {
  const byScope = new Map<string, BudgetEstimate[]>();
  for (const input of inputs) {
    if (input.kind !== kind || input.month !== month) continue;
    // 校验允许历史 scope_key 两端有空白。按实际业务关联归组，保留原记录和摘要。
    const key = budgetScopeKey(budgetScopeOf(input));
    const list = byScope.get(key) ?? [];
    list.push(input.scopeKey === key ? input : { ...input, scopeKey: key });
    byScope.set(key, list);
  }
  const picks: BudgetEstimate[] = [];
  const conflicts = new Map<string, readonly BudgetEstimate[]>();
  for (const [scopeKey, list] of byScope) {
    picks.push(list.sort((a, b) => (a.id < b.id ? -1 : 1))[0]!);
    if (list.length > 1) { conflicts.set(scopeKey, list); issues.add("estimate_scope_conflict", `${scopeKey} ${month} ${kind} 有 ${list.length} 条手填（${list.map((item) => item.id).join("/")}），不累计，该范围金额为未知`); }
  }
  return { picks, conflicts };
}

function buildProjectRow(ctx: Context, project: AuthorityRow, index: number, delivery: Chain, counts: readonly DeliveryCount[], invoice: Chain,
  inputs: readonly BudgetEstimate[], config: BudgetConfiguration, labels: ReturnType<typeof budgetEvidenceLabels>): RowResult {
  const { issues, month, currency } = ctx;
  const projectId = project.id;
  const code = String(project.values.code ?? projectId);
  const sources = new Map<string, ReportSource>();
  const addSources = (list: readonly ReportSource[]): void => { for (const source of list) sources.set(`${source.entity}|${source.id}`, source); };
  addSources(sourceOf("projects", project));
  if (config.digest !== null) addSources([{ entity: "budget_profiles", id: config.id, digest: config.digest }]);
  const partyId = project.values.customer;
  // 客户列以关联 parties 行的「编码 · 名称」呈现（与 T01 等报表同口径）；关联缺失或不可解析保留“待补”，不把外键当客户名打印
  const party = typeof partyId === "string" ? rowsOf(ctx.rows, "parties").find((row) => row.id === partyId) : undefined;
  addSources(sourceOf("parties", party));
  const customer = [party?.values.code, party?.values.name].filter((value) => typeof value === "string" && value.trim() !== "").join(" · ") || "待补";
  const inProject = (cell: Cell): boolean => cell.projectId === projectId && (ctx.allowedPackageIds === null || ctx.allowedPackageIds.has(cell.packageId));
  const inMonth = (component: Pick<Component, "month" | "cell">): boolean => month !== null && component.month === month && inProject(component.cell);
  const notes: string[] = [];
  const evidence: BudgetEvidenceRow[] = [];
  const scopeText = (pkg?: string | null, material?: string | null) => labels.scope(project, pkg, material);
  const estimateRefs = (input: BudgetEstimate): ReportSource[] => input.digest === null
    ? [] : [{ entity: "budget_estimates", id: input.id, digest: input.digest }];
  const describeEstimate = (input: BudgetEstimate, decision: string, applied?: bigint, count?: CostCountCell): void => {
    const zeroByUnit = applied === 0n && count !== undefined && count.units.size > 1;
    const unit = count?.units.size === 1 ? [...count.units.values()][0]?.unit : null;
    let price: ReportCell = null;
    if (input.unitCost !== null) {
      const value = formatScaled(toScaled(parseDecimal(input.unitCost, { maxScale: PRICE_MAX_SCALE })));
      const [whole, fraction = ""] = value.split(".");
      const displayed = fraction.padEnd(currencyMinorScale(input.currency), "0");
      price = { number: displayed ? `${whole}.${displayed}` : whole! };
    }
    evidence.push({
      scope: scopeText(input.package, input.material),
      item: `${ESTIMATE_LABELS[input.kind]}（${input.currency} · ${input.id}）`,
      quantity: count ? evidenceCountText(count) : undefined,
      unit: input.kind === "unitCost" ? unit ?? (zeroByUnit ? "分单位" : "待核") : "按期间",
      price,
      declared: input.periodMinor === null ? null : budgetAmountCell(BigInt(input.periodMinor), { ...config, currency: input.currency }),
      applied: applied === undefined ? null : budgetAmountCell(applied, config),
      decision,
      basis: applied === undefined || zeroByUnit ? null : input.basis?.trim() ? input.basis : "未填写说明",
      sources: estimateRefs(input),
    });
  };
  const describeConflict = (estimates: readonly BudgetEstimate[], decision: string, count?: CostCountCell): void => {
    for (const input of estimates) describeEstimate(input, decision, undefined, count);
  };
  const projectEvidence = (item: string, decision: string): void => {
    const pkg = ctx.allowedPackageIds?.size === 1 ? ctx.allowedPackageIds.values().next().value : null;
    evidence.push({ scope: scopeText(pkg), item, decision, sources: sourceOf("projects", project) });
  };

  // ----- 销售 -----
  const salesChain = config.basis === "invoiceForecast" ? invoice : delivery;
  const actual = emptyTotals();
  const remainder = emptyTotals();
  // 先划定本项目的选中范围，避免其他项目或包件的重复填报阻止本次冻结。
  const selectedInputs = inputs.filter(input => input.project === projectId &&
    (ctx.allowedPackageIds === null || (input.package !== null && ctx.allowedPackageIds.has(input.package))));
  // 来源只取真实宿主行摘要；未保存（无摘要）的手填不列为来源，只记草稿。
  const estimateSource = (input: BudgetEstimate, adopted = true): void => {
    if (input.digest === null) { issues.add("estimate_unsaved", `手填 ${input.id} 未保存（无宿主行摘要），结果为草稿`); return; }
    if (adopted) addSources(estimateRefs(input));
  };
  let sales: bigint | null = null;
  // 截止日截取后引用无法还原的项目：金额一律未知（issue 已记原因），不以剩余可算部分冒充
  const asofUnknown = ctx.asofUnknownProjects.has(projectId);
  const confirmed = ctx.amountsKnown && !asofUnknown && config.basis !== null && config.taxBasis !== null && currency !== null && month !== null;
  if (asofUnknown) notes.push("截止日截取后引用无法还原，金额未知");
  if (!confirmed) {
    projectEvidence("预算口径", "待核：口径未确认或无法按截止日还原。请先处理预览列出的缺项。");
    sales = null;
  } else if (config.basis === "manualEstimate") {
    const salesPick = estimatesByScope(issues, selectedInputs, "periodSales", month);
    const picks = salesPick.picks;
    let total = 0n;
    let unknown = false;
    const applied: BudgetEstimate[] = [];
    const scopeRank = (input: BudgetEstimate): number => (input.package === null ? 0 : input.material === null ? 1 : 2);
    picks.sort((a, b) => scopeRank(a) - scopeRank(b));
    for (const input of picks) {
      const cell: Cell = { projectId, packageId: input.package ?? "", materialId: input.material ?? "" };
      const covering = applied.find(other => withinScope(cell, budgetScopeOf(other)));
      const conflict = salesPick.conflicts.get(input.scopeKey);
      if (covering) {
        issues.add("estimate_scope_superseded", `手填 ${input.id} 范围已被更宽范围手填覆盖，不累计`);
        estimateSource(input, false);
        const reason = `未采用：已被更宽范围 ${covering.id} 覆盖。`;
        if (conflict) describeConflict(conflict, reason + "该范围还存在多条填报，请核对冲突。");
        else describeEstimate(input, reason);
        continue;
      }
      if (conflict) {
        describeConflict(conflict, "待核：同范围期间销售有多条填报。请确认保留的预计。");
        continue;
      }
      // 币种不匹配的范围不换算也不计 0：总额保持未知，不能以剩余范围冒充完整值
      if (input.currency !== currency) {
        issues.add("currency_mismatch", `手填 ${input.id} 币种 ${input.currency} ≠ 预算币种 ${currency}，该范围金额未知`);
        describeEstimate(input, `待核：填报币种与预算 ${currency} 不同。请核对币种后修订对应范围的预计。`);
        unknown = true;
        continue;
      }
      const amount = BigInt(input.periodMinor!);
      total += amount;
      applied.push(input);
      estimateSource(input);
      describeEstimate(input, "采用：本范围人工期间销售。", amount);
    }
    if (picks.length === 0) {
      issues.add("sales_basis_missing", `项目 ${code} ${month} 缺人工期间销售金额，销售价为未知`);
      projectEvidence("人工期间销售", "待补：所选范围无人工期间销售。请核对覆盖范围并补录金额和说明。");
    } else {
      sales = unknown || picks.some((item) => salesPick.conflicts.has(item.scopeKey)) ? null : total;
      if (applied.length) notes.push(`人工估价 ${applied.map((p) => p.id).join("/")}`);
    }
  } else {
    for (const component of salesChain.actuals) if (inMonth(component)) { addComponent(actual, component); addSources(component.sources); }
    for (const component of salesChain.remainders) if (inMonth(component)) { addComponent(remainder, component); addSources(component.sources); }
    if (actual.count + remainder.count === 0) issues.add("sales_basis_missing", `项目 ${code} ${month} 无${config.basis === "deliveryForecast" ? "交付" : "开票"}事实或剩余，销售价为未知`);
    else if (actual.unknown || remainder.unknown) sales = null;
    else { sales = config.taxBasis === "exclusive" ? actual.net + remainder.net : actual.net + remainder.tax + remainder.net + actual.tax; notes.push(`${config.basis === "deliveryForecast" ? "交付" : "开票"}预测 = 实际 + 开放剩余`); }
    // 非预算币种的事实不换算也不计入：销售价是明确的部分数值（行备注说明），不以看似完整的值呈现
    const excludedCount = salesChain.excluded.filter((item) => month !== null && item.month === month && inProject(item.cell)).length;
    if (excludedCount > 0) notes.push(`含 ${excludedCount} 项非预算币种事实未计入（不换算），销售价为部分数值`);
  }
  const uninstructed = salesChain.uninstructed.filter((item) => month !== null && item.month === month && item.cell.projectId === projectId && (ctx.allowedPackageIds === null || ctx.allowedPackageIds.has(item.cell.packageId)));
  if (uninstructed.length > 0) {
    const how = !ctx.amountsKnown ? "截止日未确认，不计金额" : config.basis !== "deliveryForecast" ? "交付链仅为成本计数，未下达量不计销售金额" : ctx.allowedDeliveryDocumentIds !== null || ctx.deliveryKind !== null ? "按单据/类别筛选，未下达部分不计金额" : "按此义务已批准单价计入预测；缺价/多价为未知";
    const quantities = new Map<string, { quantity: bigint; unit: string }>();
    for (const item of uninstructed) {
      if (config.basis !== "deliveryForecast" || (ctx.allowedDeliveryDocumentIds === null && ctx.deliveryKind === null)) addSources([item.planItem]);
      const key = JSON.stringify([item.cell.materialId, item.unit, item.unit ? null : item.planItem.id]);
      const subtotal = quantities.get(key) ?? {quantity: 0n, unit: item.unit ?? "单位待补"};
      subtotal.quantity += item.quantity;
      quantities.set(key, subtotal);
    }
    const byUnit = [...quantities.values()].map(item => budgetQuantityText(item.quantity) + " " + item.unit);
    notes.push(`${config.basis === "invoiceForecast" ? "计划未被申请占用" : "计划未下达"} ${byUnit.join("、")}（${how}）`);
  }

  // ----- 成本：不相交范围可分别用 unitCost / periodCost；只有范围重叠才冲突（冲突 → 未知，不取其一） -----
  let cost: bigint | null = null;
  const unitCostPick = estimatesByScope(issues, selectedInputs, "unitCost", month ?? "");
  const periodCostPick = estimatesByScope(issues, selectedInputs, "periodCost", month ?? "");
  const unitCosts = unitCostPick.picks;
  const periodCosts = periodCostPick.picks;
  if (!confirmed) cost = null;
  else if (unitCosts.length === 0 && periodCosts.length === 0) {
    issues.add("cost_basis_missing", `项目 ${code} ${month} 缺成本依据，材料成本为未知`);
    projectEvidence("材料成本", "待补：所选范围没有成本依据。请核对包件、物料及其原始单位，补录同口径单价或有依据的期间成本预计。");
  } else {
    let total = 0n;
    let unknown = false;
    const projectPeriod = periodCosts.filter((input) => input.package === null);
    const packagePeriods = new Map(periodCosts.filter(input => input.package !== null).map(input => [input.package, input]));
    const deliveryCount = collectCostCounts(counts, inMonth);
    const deductionLabels = new Set<string>();
    const addCountSources = (count: CostCountCell): void => {
      for (const unit of count.units.values()) for (const { part } of unit.parts) {
        addSources(part.sources);
        for (const deduction of part.deductions ?? []) {
          addSources(deduction.sources);
          deductionLabels.add(deduction.label);
        }
      }
    };
    const describeCount = (count: CostCountCell): void => {
      const scope = scopeText(count.cell.packageId, count.cell.materialId);
      for (const unit of count.units.values()) for (const { part, quantity } of unit.parts) {
        const reason = part.unallocated ? "已分配" : part.kind === "open" ? "已执行" : "已占用";
        evidence.push({
          scope, item: COUNT_LABELS[part.kind],
          quantity: budgetQuantityText(quantity) + (part.deducted === 0n ? "" : `（原量 ${part.originalQuantity} − ${reason} ${budgetQuantityText(part.deducted)}）`),
          unit: unit.unit ?? "单位待补",
          decision: labels.describeFacts(part.sources, part.unallocated),
          sources: part.sources,
        });
        for (const deduction of part.deductions ?? []) {
          evidence.push({
            scope, item: "余量扣减来源",
            decision: `${deduction.label}；用于核对上方余量扣减，本行无单独计数或金额。`,
            sources: deduction.sources,
          });
        }
      }
    };
    const unitKeys = new Set(unitCosts.map((input) => JSON.stringify({ projectId, packageId: input.package, materialId: input.material })));
    // 期间成本覆盖的范围无需用计数估价。未覆盖范围仅在各已知单位净量均为零时无须成本依据。
    for (const [key, count] of deliveryCount) {
      if (projectPeriod.length > 0 || unitKeys.has(key) || packagePeriods.has(count.cell.packageId)) continue;
      addCountSources(count);
      const scope = scopeText(count.cell.packageId, count.cell.materialId);
      const quantity = evidenceCountText(count);
      if (allUnitsNetZero(count)) {
        evidence.push({ scope, item: "材料成本", quantity, applied: budgetAmountCell(0n, config), decision: "各已知单位的净量均为零，无需成本依据。" });
      } else {
        const detail = `${scope} ${month} 交付计数 ${costCountText(count)} 缺成本依据，材料成本为未知。请核对交付与计划计量单位，补录同口径单价或有依据的期间成本预计`;
        issues.add("cost_scope_uncovered", detail);
        notes.push(detail);
        evidence.push({ scope, item: "材料成本", quantity, decision: "待补：此范围的交付计数无成本依据。请核对交付与计划的原始单位，补录同口径单价或有依据的期间成本预计。" });
        unknown = true;
      }
      describeCount(count);
    }
    let pricedByUnit = false;
    const overlappingPeriods = new Set<string>();
    for (const input of unitCosts) {
      const key = JSON.stringify({ projectId, packageId: input.package, materialId: input.material });
      const count = deliveryCount.get(key);
      const conflict = unitCostPick.conflicts.get(input.scopeKey);
      const covering = projectPeriod[0] ?? packagePeriods.get(input.package);
      if (conflict || covering) {
        const reasons: string[] = [];
        if (conflict) reasons.push("同范围有多个成本单价，请确认保留的报价");
        if (covering) {
          const periods = periodCostPick.conflicts.get(covering.scopeKey) ?? [covering];
          issues.add("cost_basis_conflict", `手填 ${input.id}（${input.scopeKey}）与同期 periodCost 范围重叠，该范围成本为未知`);
          overlappingPeriods.add(covering.scopeKey);
          reasons.push(`与期间成本预计 ${periods.map(item => item.id).join("、")} 的范围重叠，请确认采用哪一种成本依据`);
        }
        describeConflict(conflict ?? [input], `待核：${reasons.join("；")}。`, count);
        if (count) describeCount(count);
        unknown = true;
        continue;
      }
      let applied: bigint | undefined;
      let decision: string;
      if (input.currency !== currency) {
        issues.add("currency_mismatch", `手填 ${input.id} 币种 ${input.currency} ≠ 预算币种 ${currency}`);
        decision = `待核：填报币种与预算 ${currency} 不同。请按预算币种核对原报价。`;
        unknown = true;
      } else if (count === undefined) {
        issues.add("cost_count_missing", `手填 ${input.id} ${month} 无同格交付计数，成本为未知`);
        decision = "待补：本期无同范围交付计数。请核对筛选、实际单据、开放指令和计划份额的范围、月份及原始单位。";
        unknown = true;
      } else {
        addCountSources(count);
        const units = [...count.units.values()];
        const unit = units[0]!;
        if (units.length === 1 && unit.unit !== null) {
          applied = costMinor(unit.quantity, input.unitCost!, currency);
          pricedByUnit = true;
          total += applied;
          decision = "采用：同范围同单位的净量乘填报成本单价，整格舍入一次。";
        } else if (allUnitsNetZero(count)) {
          applied = 0n;
          decision = "各单位分别归零，材料成本为零，无需采用报价或跨单位换算。";
          notes.push(`${scopeText(count.cell.packageId, count.cell.materialId)} ${evidenceCountText(count)}，${decision}`);
        } else {
          const reason = units.some(item => item.unit === null) ? "有交付计数缺计量单位" : "交付计数单位不一致";
          const detail = `${scopeText(count.cell.packageId, count.cell.materialId)} ${month} ${reason}，分单位净量 ${costCountText(count)}，材料成本为未知。请核对原交付行与义务单位，或改填有依据的期间成本预计`;
          issues.add("cost_count_unit_unconfirmed", detail);
          notes.push(detail);
          decision = `待核：${reason}。请核对原交付行与义务单位，或改填有依据的期间成本预计。`;
          unknown = true;
        }
      }
      estimateSource(input, applied !== undefined && count?.units.size === 1);
      describeEstimate(input, decision, applied, count);
      if (count) describeCount(count);
    }
    for (const input of periodCosts) {
      const conflict = periodCostPick.conflicts.get(input.scopeKey);
      if (conflict) {
        const overlap = overlappingPeriods.has(input.scopeKey) ? "还与单价成本范围重叠。" : "";
        describeConflict(conflict, `待核：同范围有多个期间成本预计。${overlap}请核对原报价，确认保留的预计。`);
        unknown = true;
        continue;
      }
      if (input !== projectPeriod[0] && (input.package === null || projectPeriod.length > 0)) {
        issues.add("cost_scope_superseded", `手填 ${input.id} 范围已被更宽范围 periodCost 覆盖，不累计`);
        describeEstimate(input, `未采用：已被项目期间成本预计 ${projectPeriod[0]!.id} 覆盖。`);
        continue;
      }
      const reasons: string[] = [];
      if (!input.basis || input.basis.trim() === "") {
        issues.add("cost_basis_missing", `手填 ${input.id} 期间成本预计缺依据说明`);
        reasons.push("缺依据说明，请补录原报价或实际调整依据");
      }
      const amount = BigInt(input.periodMinor!);
      if (input.currency !== currency) {
        reasons.push(`填报币种与预算 ${currency} 不同，请核对币种`);
        issues.add("currency_mismatch", `手填 ${input.id} 币种 ${input.currency} ≠ 预算币种 ${currency}`);
      }
      if (overlappingPeriods.has(input.scopeKey)) reasons.push("与单价成本范围重叠，请确认采用哪一种成本依据");
      const applied = reasons.length ? undefined : amount;
      if (applied === undefined) unknown = true;
      else total += applied;
      describeEstimate(input, reasons.length ? `待核：${reasons.join("；")}。` : "采用：独立期间成本预计，取填报总额。", applied);
      estimateSource(input, applied !== undefined);
    }
    cost = unknown ? null : total;
    if (deductionLabels.size > 0) {
      const labels = [...deductionLabels].slice(0, 3).join("、");
      const more = deductionLabels.size > 3 ? `等 ${deductionLabels.size} 行（见来源索引）` : "";
      notes.push(`余量扣减依据：${labels}${more}。执行记录仅在属于本期且命中筛选时计入实际量`);
    }
    if (overlappingPeriods.size) notes.push("单价与期间成本范围重叠，材料成本待核（见预算核对）");
    else if (unknown) notes.push("材料成本待核，缺项与取舍见预算核对");
    else if (pricedByUnit) notes.push("成本 = 包件物料成本单价 × 同格交付计数" + (periodCosts.length ? " + 其他范围期间成本预计" : ""));
    else if (periodCosts.length) notes.push("期间成本预计的依据与取舍见预算核对");
  }

  const category = project.values.category;
  const row: ReportRow = {
    cells: [{ number: String(index + 1) }, category == null ? null : String(category), customer, `${code} ${String(project.values.name ?? "")}`.trim(),
      budgetAmountCell(sales, config), budgetAmountCell(cost, config), notes.join("；")],
    sources: [...sources.values()],
  };
  return { row, sales, cost, evidence };
}

/** 预算范围沿所选包件或截止日合同绑定取集合，保留事实行自身的项目归属。 */
export function budgetPackageIds(rows: InvoiceRows, selection: Pick<ReportSelection, "packageId" | "agreementId">, asOf: string): ReadonlySet<string> | null {
  if (!selection.agreementId) return selection.packageId ? new Set([selection.packageId]) : null;
  const bindings = rowsOf(rows, "package_agreement_bindings").filter(({ values }) =>
    values.agreement === selection.agreementId && (!selection.packageId || values.package === selection.packageId)
    && bindingInEffect(values.bound_date, asOf));
  return new Set(bindings.map(({ values }) => String(values.package)));
}

export function buildBudgetReport(rows: InvoiceRows, selection: ReportSelection, config: BudgetConfiguration, inputs: readonly BudgetEstimate[]): ReportDataset {
  validateBudgetConfiguration(config);
  validateBudgetEstimates(inputs);
  const issues = issueLog();
  const selectionAsOf = calendarDate(selection.asOf);
  calendarDate(selection.from);
  calendarDate(selection.to);
  if (selection.from > selection.to) throw new DomainError("selection_range", `选择范围颠倒：${selection.from} > ${selection.to}`);
  for (const field of ["basis", "taxBasis", "currency", "displayUnit", "month"] as const) if (config[field] === null) issues.add("config_unconfirmed", `预算口径未确认：${field}（草稿，对应金额为 null）`);
  // 保存状态：仅 state=frozen 且有宿主行摘要才算已保存配置；否则明确标为未保存（草稿，金额仍按声明口径计算）。
  const profileSaved = config.state === "frozen" && config.digest !== null;
  if (!profileSaved) issues.add("profile_unsaved", `预算配置 ${config.id} 未保存（state=${config.state}，digest=${config.digest === null ? "无" : "有"}），结果为草稿`);
  // 截止日：未确认 = 草稿且金额未知；与 selection.asOf 不同 = 冲突且金额未知；否则按 cutoff 重建两条链。
  let amountsKnown = true;
  let asOf = selectionAsOf;
  let rebuilt: { readonly rows: InvoiceRows; readonly dangling: readonly AsOfDangling[] } = { rows, dangling: [] };
  const isRebuilt = config.cutoff !== null && config.cutoff === selectionAsOf;
  if (config.cutoff === null) { amountsKnown = false; issues.add("config_unconfirmed", "预算口径未确认：cutoff（草稿，对应金额为 null）"); }
  else if (config.cutoff !== selectionAsOf) { amountsKnown = false; asOf = config.cutoff; issues.add("cutoff_conflict", `配置截止日 ${config.cutoff} 与选择截止日 ${selectionAsOf} 不同，无法确定重建基准，金额为未知`); }
  else { asOf = config.cutoff; rebuilt = rowsAsOf(rows, config.cutoff); }
  const readRows = rebuilt.rows;
  const allowedPackageIds = budgetPackageIds(rows, selection, asOf);
  const packageInSelection = (packageId: string | null): boolean => allowedPackageIds === null || (packageId !== null && allowedPackageIds.has(packageId));
  // 选择范围内的项目行（成本覆盖快路径与行构建共用；按原始行取，与重建无关）。
  // 包件改派后事实仍保留原项目快照：按包件/合同筛选时项目集合 = 包件当前项目 ∪ 本月有事实/手填的快照项目，后者在链计算后补判。
  const currentProjects = allowedPackageIds ? new Set([...allowedPackageIds].map((id) => projectOfPackage(rows, id)).filter((id): id is string => id !== null)) : null;
  let projects = rowsOf(rows, "projects").slice();
  if (selection.projectId) projects = projects.filter((row) => row.id === selection.projectId);
  else if (currentProjects) projects = projects.filter((row) => currentProjects.has(row.id));
  projects.sort((a, b) => (String(a.values.code ?? a.id) < String(b.values.code ?? b.id) ? -1 : 1));
  // R1：只读实际使用的链 —— 交付销售链仅 deliveryForecast；开票链仅 invoiceForecast；
  // 交付计数链（只计数，不算销售价）：本月范围内有 unitCost，或有 periodCost 且未覆盖选择范围的全部可能计数（F1 覆盖检查），判定见 budgetUsesDeliveryCount。
  const usesDeliverySales = config.basis === "deliveryForecast";
  // 所选包件的手填不论归属哪个项目（含历史快照项目）都参与计数链判定：unitCost 须读链计价，periodCost 参与覆盖检查。
  const usesDeliveryCount = budgetUsesDeliveryCount(config.month, inputs.filter((input) => (input.project === null || !selection.projectId || input.project === selection.projectId) && packageInSelection(input.package)),
    { projectIds: projects.map((row) => row.id), packageOf: (id) => projectOfPackage(rows, id), allowedPackageIds });
  const usesInvoice = config.basis === "invoiceForecast";
  // 跨截止日引用：可定位项目的只让该项目金额未知；无法定位的全部未知。只对选择范围内的项目记 issue（判定移到链计算之后，含快照补入的项目）。
  const asofUnknownProjects = new Set<string>();
  let asofGlobalUnknown = false;
  const ctx: Context = { rows: readRows, issues, currency: config.currency, month: config.month, asOf, amountsKnown, allowedPackageIds, projectId: selection.projectId ?? null, agreementId: selection.agreementId ?? null, allowedDeliveryDocumentIds: selection.deliveryDocumentIds ? new Set(selection.deliveryDocumentIds) : null, deliveryKind: selection.deliveryKind ?? null, requestId: selection.requestId ?? null, asofUnknownProjects };
  if (config.month !== null && (config.month < monthOf(selection.from) || config.month > monthOf(selection.to))) issues.add("month_outside_selection", `月份截止 ${config.month} 不在选择范围 ${selection.from}..${selection.to}`);

  // 缺表守卫看原始行：rowsAsOf 总会把重建实体物化为数组，看重建行永远“有表”，守卫形同虚设；
  // 所用链的事实表 + 计划表 + 义务表任一未绑定即拒绝（不静默少算未下达/未申请部分）。
  const missing = (entities: readonly string[]): string[] => entities.filter((entity) => !Array.isArray(rows[entity]));
  const deliveryMissing = missing([...DELIVERY_FACT_ENTITIES, ...DELIVERY_PLAN_ENTITIES, "obligations"]);
  const invoiceMissing = missing([...INVOICE_ENTITIES, ...INVOICE_PLAN_ENTITIES, "obligations"]);
  const hasDelivery = deliveryMissing.length === 0;
  const hasInvoice = invoiceMissing.length === 0;
  if (!hasDelivery && (usesDeliverySales || usesDeliveryCount)) throw new Error(`budget_delivery_entities_missing: 交付实体未绑定（${deliveryMissing.join("/")}），无法读取交付链（交付预测 / unitCost 计数 / periodCost 覆盖检查）`);
  if (!hasInvoice && usesInvoice) throw new Error(`budget_invoice_entities_missing: 开票实体未绑定（${invoiceMissing.join("/")}），无法读取开票链`);
  // 计划版本按方向：selection.planVersionId 只传给与销售依据同方向的链；交付成本链在非交付依据下取自身当前有效版本。
  const deliveryVersion = usesDeliverySales ? selection.planVersionId ?? null : null;
  const invoiceVersion = usesInvoice ? selection.planVersionId ?? null : null;
  // 原始资料非法直接抛出，不被截止日重建兜底遮掉：同一计算在原始资料上也失败 → 原样抛出；仅截取后才失败 → 有明确原因的未知草稿（全部金额 null）。
  const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  let rebuildFailure: string | null = null;
  const fullCtx: Context = { ...ctx, rows, issues: issueLog() };
  const guarded = <T>(run: (context: Context) => T): T | null => {
    try { return run(ctx); } catch (error) {
      if (!isRebuilt) throw error;
      run(fullCtx);
      rebuildFailure ??= describe(error);
      return null;
    }
  };
  const deliveryComputed = hasDelivery && (usesDeliverySales || usesDeliveryCount);
  const delivery = deliveryComputed ? guarded((context) => {
    const facts = deliveryFactsFromRows(context.rows);
    return {
      sales: usesDeliverySales ? projectDeliveryChain(context, facts, deliveryVersion, "sales") : EMPTY_CHAIN,
      counts: usesDeliveryCount ? projectDeliveryChain(context, facts, deliveryVersion, "count").counts : [],
    };
  }) : null;
  const invoice = hasInvoice && usesInvoice
    ? guarded((context) => projectInvoiceChain(context, invoiceFactsFromRows(context.rows), invoiceVersion, rowsOf(rows, "invoice_adjustments"))) ?? EMPTY_CHAIN
    : EMPTY_CHAIN;
  // 包件改派：补入本月有事实/手填的历史快照项目，只加有内容者（不做全表历史项目笛卡尔积、不出无关项目零行）；显式项目下无当月内容者不出行。
  // 快照项目已不在项目表 → 报缺项，不静默丢弃。合同按截止日已绑定包件取集合，日期不匹配的绑定不带出行。
  const projectRows = new Map(rowsOf(rows, "projects").map((project) => [project.id, project]));
  const snapshotProjects = new Set<string>();
  if (config.month !== null) {
    const missing = new Set<string>();
    const groups = [delivery?.counts ?? [], ...[delivery?.sales ?? EMPTY_CHAIN, invoice].flatMap(chain =>
      [chain.actuals, chain.remainders, chain.uninstructed, chain.excluded])];
    for (const group of groups)
      for (const component of group) {
        if (component.month !== config.month) continue;
        const { projectId } = component.cell;
        if (projectRows.has(projectId)) snapshotProjects.add(projectId);
        else if (!missing.has(projectId) && (!selection.projectId || projectId === selection.projectId)) { missing.add(projectId); issues.add("project_snapshot_missing", `项目 ${projectId} 不在项目表中，本月归属到该项目的事实无法归入任何行，未计入`); }
      }
    for (const input of inputs)
      if (input.month === config.month && input.project !== null && input.package !== null && packageInSelection(input.package) && (input.kind !== "periodSales" || config.basis === "manualEstimate")) snapshotProjects.add(input.project);
  }
  if (currentProjects) {
    projects = projects.filter((project) => currentProjects.has(project.id) || snapshotProjects.has(project.id));
    if (!selection.projectId) for (const id of snapshotProjects) { const project = projectRows.get(id); if (project && !projects.includes(project)) projects.push(project); }
    projects.sort((a, b) => (String(a.values.code ?? a.id) < String(b.values.code ?? b.id) ? -1 : 1));
  }
  const projectIds = new Set(projects.map((project) => project.id));
  for (const item of rebuilt.dangling) {
    const usedByBudget = item.entity.startsWith("delivery_") ? usesDeliverySales || usesDeliveryCount : usesInvoice;
    if (!usedByBudget) continue;
    if (item.projectId === null) { asofGlobalUnknown = true; issues.add("asof_unrebuildable", `${item.reason}；受影响范围无法定位，全部金额为未知`); continue; }
    if (!projectIds.has(item.projectId)) continue;
    asofUnknownProjects.add(item.projectId);
    issues.add("asof_unrebuildable", `${item.reason}；该项目金额为未知`);
  }
  if (rebuildFailure !== null) { ctx.amountsKnown = false; issues.add("asof_unrebuildable", `截止日 ${asOf} 截取后事实不一致：${rebuildFailure}；全部金额为未知`); }
  if (asofGlobalUnknown) ctx.amountsKnown = false;

  if (projects.length === 0) issues.add("projects_missing", "选择范围内没有项目");
  const labels = budgetEvidenceLabels(readRows);
  const results = projects.map((project, index) =>
    buildProjectRow(ctx, project, index, delivery?.sales ?? EMPTY_CHAIN, delivery?.counts ?? [], invoice, inputs, config, labels));
  const sum = (pick: (item: RowResult) => bigint | null): ReportCell => {
    const values = results.map(pick);
    if (values.length === 0 || values.some((value) => value === null)) return null;
    const total = values.reduce<bigint>((acc, value) => acc + (value as bigint), 0n);
    return budgetAmountCell(total, config);
  };
  const metadata: (readonly [string, string])[] = [
    ["profileId", config.id], ["profileState", config.state], ["versionKey", config.versionKey], ["label", config.label],
    ["salesBasis", config.basis ?? "null"], ["taxBasis", config.taxBasis ?? "null"], ["currency", config.currency ?? "null"], ["displayUnit", config.displayUnit ?? "null"],
    ["month", config.month ?? "null"], ["cutoff", config.cutoff ?? "null"], ["selectionAsOf", selectionAsOf], ["asOfUsed", asOf], ["profileSaved", profileSaved ? "true" : "false"], ["range", `${selection.from}..${selection.to}`], ["dataVersion", selection.dataVersion],
    ["rulesVersion", BUDGET_RULES_VERSION], ["deliveryPlanVersion", deliveryComputed ? deliveryVersion ?? "current" : "n/a"], ["invoicePlanVersion", config.basis === "invoiceForecast" ? invoiceVersion ?? "current" : "n/a"], ["draft", issues.items.length > 0 ? "true" : "false"],
  ];
  const totalSources = new Map<string, ReportSource>();
  for (const { row } of results)
    for (const source of row.sources) totalSources.set(`${source.entity}|${source.id}`, source);
  const section: ReportSection = { title: `月度销售预算 ${config.month ?? ""}`.trim(), columns: [...T06_COLUMNS], rows: results.map((item) => item.row), totals: [{ cells: [null, null, null, "合计", sum((item) => item.sales), sum((item) => item.cost), null], sources: [...totalSources.values()] }] };
  return {
    schemaVersion: 1, template: "T06", title: `月度销售预算（${config.month ?? "未确认月份"}）`, templateVersion: T06_TEMPLATE_VERSION, dataVersion: selection.dataVersion,
    metadata, issues: issues.items.map((item) => `[${item.code}] ${item.detail}`), sections: [section, budgetEvidenceSection(results.flatMap(item => item.evidence))],
    notes: [
      "在预算核对按范围查看本期计数、采用金额及填报依据。计数明细与余量扣减来源用于复核，仅整格计价；期间预计独立取其填报金额。未采用的填报金额只供核对。",
      "缺依据为 null 而非 0；销售依据与成本依据分别声明；不默认开票预算 / 回款 / 会计收入。",
      "实际按事实日期归原月只计一次；开放指令/申请只计剩余；已完数量金额分差不再预测；红票永久折让不回补预测。",
      "两条链均按配置截止日重建：截止后的执行/关闭/取消/调拨回退为截止日时状态，不减少历史剩余；整单关闭/取消的申请不再预测其余量；无日期的开票处置事件无法定位，对应范围金额为未知。",
      "计划未承接部分纳入预测：仅当同格真实事实无单一单价时为未知；同范围互斥：实际只替代同口径预测；手填同范围不累计；售价不驱动成本。",
    ],
    signatures: [],
  };
}

// --- CHAINS ---

type FactLine = DeliveryFacts["lines"][number];

/** 交付链：已确认实际（事实日归月）+ 开放指令剩余（Q−X，承接指令只余量）+ 计划未下达（只报数量）。mode=count 只为成本计数（不算销售价、不报缺价/币种/计划 issue）。 */
function projectDeliveryChain(ctx: Context, facts: DeliveryFacts, planVersionId: string | null, mode: "sales" | "count"): DeliveryChain {
  const { rows, issues, currency, asOf } = ctx;
  const countOnly = mode === "count";
  const selectedDocumentsOnly = ctx.allowedDeliveryDocumentIds !== null || ctx.deliveryKind !== null;
  const counts: DeliveryCount[] = [];
  const recordCount = (part: Omit<DeliveryCount, "unit">, unit: unknown): void => {
    counts.push({ ...part, unit: typeof unit === "string" && unit.trim() !== "" ? unit : null });
  };
  const documents = new Map<string, DeliveryFacts["documents"][number]>(facts.documents.map((document) => [document.id, document]));
  const lineById = new Map(facts.lines.map((line) => [line.id, line]));
  const sourceById = new Map(facts.sources.map((source) => [source.id, source]));
  const documentRows = indexRows(rows, "delivery_documents", authorityDeliveryIds.document);
  const lineRows = indexRows(rows, "delivery_lines", authorityDeliveryIds.line);
  const sourceRows = indexRows(rows, "delivery_sources", authorityDeliveryIds.source);
  const refsOfLine = (line: FactLine): ReportSource[] => [
    ...sourceOf("delivery_documents", documentRows.get(line.documentId)),
    ...sourceOf("delivery_lines", lineRows.get(line.id)),
  ];
  const refsOfSource = (source: DeliverySource): ReportSource[] => [
    ...refsOfLine(lineById.get(source.ownerLineId)!),
    ...sourceOf("delivery_sources", sourceRows.get(source.id)),
  ];
  const deductionOf = (source: DeliverySource, context: readonly ReportSource[] = []): CostDeduction => {
    const line = lineById.get(source.ownerLineId)!;
    const document = documents.get(line.documentId)!;
    const role = document.phase === "delivery_confirmed" ? "已执行" : "开放占用";
    return { label: `${role} ${document.date} ${document.documentNo} 第 ${line.order} 行`, sources: [...refsOfSource(source), ...context] };
  };
  const confirmedSources = facts.sources.filter(source => {
    const line = lineById.get(source.ownerLineId)!;
    return line.purpose === "normal" && documents.get(line.documentId)?.phase === "delivery_confirmed";
  });
  const executionsByInstruction = countOnly ? groupBy(confirmedSources, source => source.instructionSourceId) : null;
  const executionDeductions = (instruction: DeliverySource): CostDeduction[] =>
    (executionsByInstruction?.get(instruction.id) ?? []).map(source => deductionOf(source));
  const planRows = new Map(rowsOf(rows, "delivery_plan_items").map((row) => [row.id, row]));
  const obligationRows = new Map(rowsOf(rows, "obligations").map((row) => [row.id, row]));
  const docAllowed = (id: string, phase: string): boolean => (ctx.allowedDeliveryDocumentIds === null || ctx.allowedDeliveryDocumentIds.has(canonicalId(id, "dld_")))
    && (ctx.deliveryKind === null || (ctx.deliveryKind === "actual" ? phase === "delivery_confirmed" : phase.startsWith("instruction_")));
  // R1：链与 issue 只针对选定月、选定项目/合同/包件；其他月/项目的组件不进链（行装配也只取本月）。
  const cellAllowed = (cell: Cell): boolean => (ctx.projectId === null || cell.projectId === ctx.projectId) && (ctx.allowedPackageIds === null || ctx.allowedPackageIds.has(cell.packageId));
  const affectsMonth = (month: string): boolean => ctx.month === null || ctx.month === month;
  // --- 计划稳定桶（series/logical/share，与 reservationBalance 同口径）：换版后旧项已承接量归同一桶，不重复计入新物理份额 ---
  const allItems = currentPlanItems(rows);
  const itemById = new Map(allItems.map((item) => [item.id, item]));
  const planVersionOf = new Map(rowsOf(rows, "delivery_plan_items").map((row) => [row.id, String(row.values.plan_version ?? "")]));
  // 所选版（无选版 = 当前版）的项；只有这些项的计划量参与未下达计算
  const effective = allItems.filter((item) => (planVersionId === null ? item.current : planVersionOf.get(item.id) === planVersionId));
  const effectiveIds = new Set(effective.map((item) => item.id));
  const bucketKey = (item: { readonly seriesId: string; readonly logicalItemId: string; readonly share: number }): string => `${item.seriesId}/${item.logicalItemId}/${item.share}`;
  const bucketItems = new Map<string, AuthorityRow[]>();
  for (const item of effective) {
    const row = planRows.get(item.id);
    if (!row) continue;
    const list = bucketItems.get(bucketKey(item)) ?? [];
    list.push(row);
    bucketItems.set(bucketKey(item), list);
  }
  for (const list of bucketItems.values()) list.sort((a, b) => String(a.values.plan_date ?? "").localeCompare(String(b.values.plan_date ?? "")));
  const planItemOf = (source: DeliverySource): AuthorityRow | undefined => {
    const ids = [source.planItemId, source.instructionSourceId === null ? null : sourceById.get(source.instructionSourceId)?.planItemId ?? null, source.transferredFrom === null ? null : sourceById.get(source.transferredFrom)?.planItemId ?? null];
    for (const id of ids) if (id !== null) { const row = planRows.get(id); if (row) return row; }
    return undefined;
  };
  // 开放量归所选版日期：来源所指计划项在所选版内用其日期；否则经稳定桶映射到所选版项（最早日期）；无映射回退单据月。
  const adoptedPlanOf = (source: DeliverySource): AuthorityRow | undefined => {
    const row = planItemOf(source);
    if (!row || effectiveIds.has(row.id)) return row;
    const item = itemById.get(row.id);
    return item ? bucketItems.get(bucketKey(item))?.[0] : undefined;
  };
  const cellOf = (line: FactLine, obligationId?: string | null): Cell | null => {
    const pkg = line.packageId ?? String((obligationId ? obligationRows.get(obligationId) : undefined)?.values.package ?? "");
    const projectId = line.projectId ?? projectOfPackage(rows, pkg);
    return projectId === null ? null : { projectId, packageId: pkg, materialId: String(line.materialId) };
  };
  // 行来源（行内顺序）与未分配残余：跨包件合行（package=null）按已保存来源的数量与金额归到各义务所在包件；残余留在行自身范围。
  const sourcesOfLine = new Map<string, DeliverySource[]>();
  for (const source of facts.sources) { const list = sourcesOfLine.get(source.ownerLineId) ?? []; list.push(source); sourcesOfLine.set(source.ownerLineId, list); }
  for (const list of sourcesOfLine.values()) list.sort((a, b) => a.order - b.order);
  // 复用领域分摊（allocateLineSources，与读投影校验同一调用）取未分配残余：数量守恒、金额 = 整行 − 已分配来源（最终整数差额）；行金额未知时为 null。
  const residualOf = (line: FactLine): { readonly quantity: string; readonly netAmount: string | null; readonly taxAmount: string | null } => {
    const own = sourcesOfLine.get(line.id) ?? [];
    if (own.length === 0) return { quantity: line.quantity, netAmount: line.netAmount, taxAmount: line.taxAmount };
    let index = 0;
    return allocateLineSources(line, own, () => own[index++]!.id).unallocated;
  };
  // 合行（package=null）的未分配残余包件未知、可能属于所选包件：按包筛选时不静默丢弃，报缺项并只计已归属部分（项目级仍计入项目）。
  const skipPart = (cell: Cell, residual: boolean, tag: string, quantity: bigint, unit: string, what: string): boolean => {
    if (cellAllowed(cell)) return false;
    if (residual && ctx.allowedPackageIds !== null && cell.packageId === "" && (ctx.projectId === null || cell.projectId === ctx.projectId))
      issues.add("delivery_unallocated", `${tag} 的${what}未分配残余 ${budgetQuantityText(quantity)} ${unit}，包件归属未知、可能属于所选包件；未计入，只计已归属部分`);
    return true;
  };

  const actuals: Component[] = [];
  const excluded: Excluded[] = [];
  for (const line of facts.lines) {
    const document = documents.get(line.documentId);
    if (!document || document.phase !== "delivery_confirmed" || (line.purpose !== "normal" && line.purpose !== "salesReturn")) continue;
    if (!docAllowed(document.id, document.phase) || document.date > asOf) continue;
    const month = monthOf(document.date);
    if (!affectsMonth(month)) continue;
    const sign = line.purpose === "salesReturn" ? -1n : 1n;
    const tag = `交付单 ${document.documentNo} 行 ${canonicalId(line.id, "ln_")}`;
    const docSources = refsOfLine(line);
    const own = sourcesOfLine.get(line.id) ?? [];
    // 行拆为已分配来源（按来源义务包件归属）+ 未分配残余（留在行自身范围）；金额用已保存的来源金额，不重定价
    const parts: { readonly cell: Cell | null; readonly quantity: bigint; readonly originalQuantity: string; readonly net: bigint | null; readonly tax: bigint | null; readonly refs: ReportSource[]; readonly residual: boolean }[] = [];
    for (const source of own) parts.push({ cell: cellOf(line, source.obligationId), quantity: qtyBase(source.quantity), originalQuantity: source.quantity, net: source.netAmount === null ? null : BigInt(source.netAmount), tax: source.taxAmount === null ? null : BigInt(source.taxAmount), refs: sourceOf("delivery_sources", sourceRows.get(source.id)), residual: false });
    const residual = residualOf(line);
    if (qtyBase(residual.quantity) > 0n) parts.push({ cell: cellOf(line), quantity: qtyBase(residual.quantity), originalQuantity: line.quantity, net: residual.netAmount === null ? null : BigInt(residual.netAmount), tax: residual.taxAmount === null ? null : BigInt(residual.taxAmount), refs: [], residual: true });
    let inBudget = false;
    for (const part of parts) {
      if (part.cell === null || skipPart(part.cell, part.residual, tag, part.quantity, line.unit, "实际")) continue;
      inBudget = true;
      // 成本只计数：数量与销售价/币种无关，照常计数
      if (countOnly) {
        recordCount({
          cell: part.cell, month, kind: sign < 0n ? "salesReturn" : "actual",
          originalQuantity: part.originalQuantity, deducted: qtyBase(part.originalQuantity) - part.quantity, unallocated: part.residual,
          sources: [...docSources, ...(part.residual ? own.flatMap(source => sourceOf("delivery_sources", sourceRows.get(source.id))) : part.refs)],
        }, lineRows.get(line.id)?.values.unit);
        continue;
      }
      if (currency !== null && line.currency !== currency) { excluded.push({ cell: part.cell, month }); continue; }
      actuals.push({ cell: part.cell, month, quantity: sign * part.quantity, net: part.net === null ? null : sign * part.net, tax: part.tax === null ? null : sign * part.tax, sources: [...docSources, ...part.refs] });
    }
    // 币种/缺价 issue 只对该行有部分进入本预算时报一次
    if (!inBudget || countOnly) continue;
    if (currency !== null && line.currency !== currency) { issues.add("currency_mismatch", `${tag} 币种 ${line.currency} ≠ 预算币种 ${currency}，不换算，该金额未计入（销售价为部分数值）`); continue; }
    if (line.netAmount === null || line.taxAmount === null) issues.add("price_unknown", `${tag} 价格未知，销售价含未知项`);
  }

  const remainders: Component[] = [];
  const openStatuses = openInstructionSources(facts);
  for (const status of openStatuses) {
    const line = lineById.get(status.lineId);
    const document = documents.get(status.documentId);
    if (!line || !document || line.purpose !== "normal" || !docAllowed(document.id, document.phase)) continue;
    const remaining = qtyBase(status.remainingQuantity);
    if (remaining <= 0n) continue;
    const cell = cellOf(line, status.source.obligationId);
    const adoptedPlan = adoptedPlanOf(status.source);
    const date = adoptedPlan?.values.plan_date;
    const dated = typeof date === "string" && date.length >= 7;
    const month = monthOf(dated ? date : document.date);
    if (cell === null || !cellAllowed(cell) || !affectsMonth(month)) continue;
    const openRefs = refsOfSource(status.source);
    if (countOnly) {
      recordCount({
        cell, month, kind: "open", originalQuantity: status.acceptedQuantity, deducted: qtyBase(status.executedQuantity),
        sources: [...openRefs, ...sourceOf("delivery_plan_items", dated ? adoptedPlan : undefined)],
        deductions: executionDeductions(status.source),
      }, lineRows.get(line.id)?.values.unit);
      continue;
    }
    const tag = `指令 ${document.documentNo} 行 ${canonicalId(line.id, "ln_")}`;
    if (currency !== null && line.currency !== currency) { issues.add("currency_mismatch", `${tag} 币种 ${line.currency} ≠ 预算币种 ${currency}，不换算，该剩余未计入（销售价为部分数值）`); excluded.push({ cell, month }); continue; }
    // 改期仅剩余：承接指令来源数量已是 Q−X；统一按 N − round(N×X/Q) 取剩余金额。
    const accepted = qtyBase(status.source.quantity);
    const executed = qtyBase(status.executedQuantity);
    const rest = (amount: string | null): bigint | null => (amount === null ? null : BigInt(amount) - divideRoundHalfAway(BigInt(amount) * executed, accepted));
    const net = rest(status.source.netAmount);
    const tax = rest(status.source.taxAmount);
    if (net === null || tax === null) issues.add("price_unknown", `${tag} 价格未知，剩余 ${status.remainingQuantity} 无法预测金额`);
    remainders.push({ cell, month, quantity: remaining, net, tax,
      sources: [...openRefs, ...sourceOf("delivery_plan_items", planItemOf(status.source))] });
  }
  // 开放指令行的未分配残余（无来源或来源未分配满的部分）：没有可被实际承接的身份，整段保持开放；无计划项 → 按单据月归月。
  for (const document of facts.documents) {
    if (document.phase !== "instruction_open" || !docAllowed(document.id, document.phase)) continue;
    for (const line of facts.lines) {
      if (line.documentId !== document.id || line.purpose !== "normal") continue;
      const residual = residualOf(line);
      const quantity = qtyBase(residual.quantity);
      const month = monthOf(document.date);
      const cell = cellOf(line);
      if (quantity <= 0n || cell === null || !affectsMonth(month)) continue;
      const tag = `指令 ${document.documentNo} 行 ${canonicalId(line.id, "ln_")}`;
      if (skipPart(cell, true, tag, quantity, line.unit, "开放指令")) continue;
      if (countOnly) {
        recordCount({
          cell, month, kind: "open", originalQuantity: line.quantity, deducted: qtyBase(line.quantity) - quantity, unallocated: true,
          sources: [...refsOfLine(line), ...(sourcesOfLine.get(line.id) ?? []).flatMap(source => sourceOf("delivery_sources", sourceRows.get(source.id)))],
        }, lineRows.get(line.id)?.values.unit);
        continue;
      }
      if (currency !== null && line.currency !== currency) { issues.add("currency_mismatch", `${tag} 币种 ${line.currency} ≠ 预算币种 ${currency}，不换算，该剩余未计入（销售价为部分数值）`); excluded.push({ cell, month }); continue; }
      const net = residual.netAmount === null ? null : BigInt(residual.netAmount);
      const tax = residual.taxAmount === null ? null : BigInt(residual.taxAmount);
      if (net === null || tax === null) issues.add("price_unknown", `${tag} 价格未知，未分配剩余 ${residual.quantity} 无法预测金额`);
      remainders.push({ cell, month, quantity, net, tax, sources: [...sourceOf("delivery_documents", documentRows.get(document.id)), ...sourceOf("delivery_lines", lineRows.get(line.id))] });
    }
  }
  // 单据或单据类别筛选只计命中事实。销售仍保留未下达提示，成本不取该选择之外的计划量。
  if (countOnly && selectedDocumentsOnly) return { actuals, remainders, uninstructed: [], excluded, counts };
  // 无日期的指令关闭到不了这里：正式数据由读投影拒绝（delivery_close_fields），不存在“已关闭但无关闭日期”的行。
  // 价格依据：仅此义务自身已发出事实（非草稿、normal 用途，预算币种）的单一单价；赠品/退货价、同料他包/他合同价不挪用，缺价 → 未知。
  // 同一行挂多个义务来源时价格归属不明确：按实际来源集合判断，仅单一义务的行可作价，不以 Map 后写覆盖。
  const obligationsOfLine = new Map<string, Set<string>>();
  for (const source of facts.sources) {
    if (source.obligationId === null) continue;
    const set = obligationsOfLine.get(source.ownerLineId) ?? new Set<string>();
    set.add(source.obligationId); // 交付事实的义务 id 即物理行 id，原样使用
    obligationsOfLine.set(source.ownerLineId, set);
  }
  const prices = new Map<string, Map<string, { readonly line: FactLine }>>();
  for (const line of facts.lines) {
    const document = documents.get(line.documentId);
    const obligations = obligationsOfLine.get(line.id);
    if (!document || document.phase === "instruction_draft" || document.phase === "delivery_draft" || line.purpose !== "normal" || line.unitPrice === null || obligations === undefined || obligations.size !== 1 || (currency !== null && line.currency !== currency)) continue;
    const obligation = [...obligations][0];
    const entry = prices.get(obligation) ?? new Map<string, { readonly line: FactLine }>();
    entry.set(JSON.stringify([line.unitPrice, line.taxBasis, line.taxRate]), { line });
    prices.set(obligation, entry);
  }
  const priced = (obligation: string, quantity: bigint, label: string): { readonly net: bigint | null; readonly tax: bigint | null; readonly sources: ReportSource[] } => {
    const candidates = prices.get(obligation);
    if (candidates === undefined || candidates.size === 0) { issues.add("price_unavailable", `${label} 无此义务已批准单价，预测为未知`); return { net: null, tax: null, sources: [] }; }
    if (candidates.size > 1) { issues.add("price_ambiguous", `${label} 此义务已发出事实有 ${candidates.size} 种单价，无法选定，预测为未知`); return { net: null, tax: null, sources: [] }; }
    const { line } = [...candidates.values()][0]!;
    const priceRow = lineRows.get(line.id);
    const sources = priceRow ? [{ entity: "delivery_lines", id: priceRow.id, digest: priceRow.digest }] : [];
    if (line.taxRate === null || currency === null) { issues.add("price_unknown", `${label} 单价 ${line.unitPrice} 的税率未知，预测为未知`); return { net: null, tax: null, sources }; }
    const amounts = computeLineAmounts({ quantity: budgetQuantityText(quantity), unitPrice: line.unitPrice!, taxBasis: line.taxBasis, taxRate: line.taxRate, currency },
      { quantity: { value: quantity, scale: QUANTITY_MAX_SCALE }, unitPrice: toScaled(parseDecimal(line.unitPrice!, { maxScale: PRICE_MAX_SCALE, allowNegative: false })), taxRate: toScaled(parseDecimal(line.taxRate, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false })) });
    return { net: amounts.net, tax: amounts.tax, sources };
  };
  const uninstructed: Uninstructed[] = [];
  // 直接占用保留物理份额关系。旧版引用参与同一稳定桶的合计，不臆造它与新版份额逐笔对应。
  const directUse = new Map<string, bigint>();
  const directDeductions = new Map<string, CostDeduction[]>();
  const bucketDeductions = new Map<string, CostDeduction[]>();
  const occupationKey = (obligationId: string, bucket: string): string => JSON.stringify([obligationId, bucket]);
  const addOccupation = (source: DeliverySource, quantity: bigint): void => {
    // 正常计划只由正常指令和履约占用，赠品等即使引用了同一计划项，也不抵减有日期的份额。
    if (quantity <= 0n || lineById.get(source.ownerLineId)?.purpose !== "normal") return;
    const row = planItemOf(source);
    if (!row) return;
    const direct = effectiveIds.has(row.id);
    if (direct) directUse.set(row.id, (directUse.get(row.id) ?? 0n) + quantity);
    if (!countOnly) return;
    // 与 reservationBalance 的桶级口径一致：执行优先用自身计划项，无计划项才沿承接指令源追溯；已关闭仍保留实际占用。
    const instruction = source.instructionSourceId === null ? undefined : sourceById.get(source.instructionSourceId);
    const planId = source.planItemId ?? instruction?.planItemId;
    const item = planId === null || planId === undefined ? undefined : itemById.get(planId);
    if (!item || item.obligationId !== source.obligationId) return;
    const index = direct ? directDeductions : bucketDeductions;
    const key = direct ? row.id : occupationKey(source.obligationId, bucketKey(item));
    const deductions = index.get(key) ?? [];
    const viaInstruction = source.planItemId === null && instruction !== undefined ? refsOfSource(instruction) : [];
    deductions.push(deductionOf(source, [...sourceOf("delivery_plan_items", row), ...viaInstruction]),
      ...executionDeductions(source));
    index.set(key, deductions);
  };
  for (const source of confirmedSources) addOccupation(source, qtyBase(source.quantity));
  for (const status of openStatuses) addOccupation(status.source, qtyBase(status.remainingQuantity));
  for (const obligationId of new Set(effective.map((item) => item.obligationId))) {
    const obligation = obligationRows.get(obligationId);
    const pkg = String(obligation?.values.package ?? "");
    const projectId = projectOfPackage(rows, pkg);
    if (obligation === undefined || projectId === null) continue;
    const cell: Cell = { projectId, packageId: pkg, materialId: String(obligation.values.material ?? "") };
    if (!cellAllowed(cell)) continue;
    // reservationBalance 只让 current 项贡献 P：此处把所选版项视为 current，其余历史项仅参与桶身份解析
    const report = reservationBalance({ obligation: { id: obligationId, quantity: String(obligation.values.quantity ?? "0") }, planItems: allItems.map((item) => ({ ...item, current: effectiveIds.has(item.id) })), facts });
    // 违规只在该义务于选定月有活动（所选版计划项或事实落在本月）时报告；其他月份的计划违规不影响本月预算能否冻结
    const active = effective.some((item) => item.obligationId === obligationId && affectsMonth(monthOf(String(planRows.get(item.id)?.values.plan_date ?? ""))))
      || facts.sources.some((source) => source.obligationId === obligationId && affectsMonth(monthOf(String(documents.get(lineById.get(source.ownerLineId)?.documentId ?? "")?.date ?? ""))));
    for (const violation of report.violations) if (active && !countOnly) issues.add(violation.code, `义务 ${obligationId} ${violation.message}；请核对计划与占用，当前预算为草稿`);
    // 违规只报告（草稿）：桶级 P−E−R 仍可明确；义务级超额（如无计划的直接执行）不掩盖桶内未下达量
    for (const bucket of report.buckets) {
      const bucketFree = qtyBase(bucket.planned) - qtyBase(bucket.executed) - qtyBase(bucket.openReserved);
      if (bucketFree <= 0n) continue;
      const items = bucketItems.get(bucket.key) ?? [];
      // 桶内：先扣各项直接占用量，再按日期先后分摊未归属占用量，剩余即未下达量
      let unattributed = qtyBase(bucket.executed) + qtyBase(bucket.openReserved) - items.reduce((acc, row) => acc + (directUse.get(row.id) ?? 0n), 0n);
      if (unattributed < 0n) unattributed = 0n;
      let left = bucketFree;
      for (const row of items) {
        const date = row.values.plan_date;
        const originalQuantity = String(row.values.quantity ?? "0");
        const capacity = qtyBase(originalQuantity);
        const direct = directUse.get(row.id) ?? 0n;
        const available = capacity - direct;
        const fromBucket = available <= 0n ? 0n : unattributed < available ? unattributed : available;
        unattributed -= fromBucket;
        const used = direct + fromBucket;
        const free = capacity - used;
        if (free <= 0n) continue;
        if (typeof date !== "string" || date.length < 7) continue;
        left -= free;
        const planSource = { entity: "delivery_plan_items", id: row.id, digest: row.digest };
        const unit = typeof obligation.values.unit === "string" ? obligation.values.unit : null;
        if (countOnly) {
          if (affectsMonth(monthOf(date))) recordCount({
            cell, month: monthOf(date), kind: "uninstructed", originalQuantity, deducted: used,
            sources: [planSource, ...sourceOf("obligations", obligation)],
            deductions: [...(directDeductions.get(row.id) ?? []),
              ...(fromBucket > 0n ? bucketDeductions.get(occupationKey(obligationId, bucket.key)) ?? [] : [])],
          }, unit);
          continue;
        }
        uninstructed.push({ cell, month: monthOf(date), quantity: free, unit, planItem: planSource });
        // 其他月份的未下达量不取价、不报缺价 issue（与本预算无关）
        if (!affectsMonth(monthOf(date))) continue;
        if (!ctx.amountsKnown || ctx.allowedDeliveryDocumentIds !== null || ctx.deliveryKind !== null) continue;
        const price = priced(obligationId, free, `计划项 ${row.id} 未下达 ${budgetQuantityText(free)}`);
        remainders.push({ cell, month: monthOf(date), quantity: free, net: price.net, tax: price.tax, sources: [planSource, ...price.sources] });
      }
      if (left > 0n) issues.add("plan_date_missing", `义务 ${obligationId} 桶 ${bucket.key} 有 ${budgetQuantityText(left)} 未下达量无计划日期，无法归月`);
    }
  }
  return { actuals, remainders, uninstructed, excluded, counts };
}

type Request = InvoiceFacts["requests"][number];
type RequestWindow =
  | { readonly status: Request["status"] }
  | { readonly status: "unknown"; readonly reason: string };

/**
 * 申请在截止日（含）的状态窗口（T06 预算与项目总览共用同一语义）。hasStoredAmounts 必须是真实值（申请行是否保存金额），不得为了绕过推断而虚报。
 * - 已取消且未保存金额（草稿直接取消、从未确认）：不再直接判「草稿」，而是先走同一套终止事件 / 日期校验——截至日前已取消 → 已取消；
 *   取消晚于截止日 → 截至日仍是草稿；取消缺日期（null / ""）或事件不一致 → 未知，不按当前状态猜；
 * - 其他状态（已确认 / 已关闭，含保存过金额后取消）：原语义不变——终止事件先按日期判，再按确认事件推断草稿 / 已确认。
 */
export function requestAtCutoff(request: Request, events: readonly AuthorityRow[], cutoff: string, hasStoredAmounts: boolean): RequestWindow {
  if (request.status === "draft") return { status: "draft" };
  const confirmations = events.filter(event => event.values.type === "confirmRequest");
  const terminals = events.filter(event => event.values.type === "closeRequest" || event.values.type === "cancelRequest");
  const expectedTerminal = request.status === "closed" ? "closeRequest" : request.status === "cancelled" ? "cancelRequest" : null;
  const eventDate = (event: AuthorityRow | undefined): string | null => {
    const value = event?.values.date;
    return typeof value === "string" && value !== "" ? calendarDate(value) : null;
  };
  const confirmedOn = eventDate(confirmations[0]);
  const terminatedOn = eventDate(terminals[0]);
  if (confirmations.length > 1 || terminals.length > 1 || (terminals.length > 0 && terminals[0].values.type !== expectedTerminal)
    || (confirmedOn && confirmedOn < request.date) || (terminatedOn && terminatedOn < request.date)
    || (confirmedOn && terminatedOn && confirmedOn > terminatedOn))
    return { status: "unknown", reason: "确认或终止事件与单据状态或日期不一致" };
  if (terminatedOn && terminatedOn <= cutoff) return { status: request.status };
  // 原「已取消且未保存金额 → 草稿」捷径只保留为终止晚于截止日时的推断（从未确认，截至日只能是草稿）；缺取消日期 → 未知，不再静默当草稿
  if (request.status === "cancelled" && !hasStoredAmounts) return terminatedOn ? { status: "draft" } : { status: "unknown", reason: "关闭或取消缺处置日期" };
  if (confirmedOn && confirmedOn > cutoff) return { status: "draft" };
  if (expectedTerminal && !terminatedOn) return { status: "unknown", reason: "关闭或取消缺处置日期" };
  if (confirmations.length && !confirmedOn) return { status: "unknown", reason: "确认事件缺日期" };
  // 直接登记为已确认的申请无独立确认事件，头部业务日期就是此申请的依据日期。
  return { status: "confirmed" };
}

type SourceSettlement = Extract<InvoiceAdjustment, { type: "closeQuantity" | "closeRemaining" | "fulfillAmount" }>;
export function isSourceSettlement(adjustment: InvoiceAdjustment): adjustment is SourceSettlement {
  return adjustment.type === "closeQuantity" || adjustment.type === "closeRemaining" || adjustment.type === "fulfillAmount";
}

/** 金额型来源剩余按明确的兑现与关闭事件核减，保留原金额的归属。 */
function sourceAmountRemainder(events: readonly SourceSettlement[], source: InvoiceFacts["requestSources"][number]) {
  let net = BigInt(source.netAmount);
  let tax = BigInt(source.taxAmount);
  for (const event of events) {
    if (event.date === null || event.type === "closeQuantity") continue;
    net -= BigInt(event.netAmount);
    tax -= BigInt(event.taxAmount);
  }
  return { net, tax };
}

/** 已定价的申请行按仍开放的来源拆分剩余净额和税额。 */
export function splitRequestRemainder(line: InvoiceRequestRemainderLine, sources: readonly InvoiceFacts["requestSources"][number][], settlements: readonly (readonly SourceSettlement[])[]) {
  if (line.basis === "amount") return sources.map((source, index) => sourceAmountRemainder(settlements[index]!, source));
  const weights = line.sources.map(source => qtyBase(source.remainingQuantity));
  const net = BigInt(line.remainingNetAmount!), tax = BigInt(line.remainingTaxAmount!);
  if (net === 0n && tax === 0n) return sources.map(() => ({net: 0n, tax: 0n}));
  const netParts = distributeInteger(net, weights), taxParts = distributeInteger(tax, weights);
  return sources.map((_, index) => ({net: netParts[index]!, tax: taxParts[index]!}));
}

/** 开票链：票据 signed 效果按归属拆到单元格（事实日归月）+ 开放申请剩余逐来源投影（金额型 = 来源金额 − 兑现 − 关闭，数量型按剩余量守恒分摊；红申请为负向）+ 整单关闭/取消后不再预测。 */
function projectInvoiceChain(ctx: Context, facts: InvoiceFacts, planVersionId: string | null, recordedEvents: readonly AuthorityRow[]): Chain {
  const { issues, currency, asOf } = ctx;
  const rows = ctx.rows;
  const invoiceById = new Map<string, InvoiceFacts["invoices"][number]>(facts.invoices.map((invoice) => [invoice.id, invoice]));
  const invoiceRows = indexRows(rows, "actual_invoices", invoiceIds.invoice);
  const lineRows = indexRows(rows, "actual_invoice_lines", invoiceIds.actualLine);
  const allocationRows = new Map(rowsOf(rows, "invoice_allocations").map((row) => [invoiceIds.allocation(row.id), row]));
  const requestRows = indexRows(rows, "invoice_requests", invoiceIds.request);
  const requestLineRows = indexRows(rows, "invoice_request_lines", invoiceIds.requestLine);
  const requestSourceRows = indexRows(rows, "invoice_request_sources", invoiceIds.source);
  const planRows = indexRows(rows, "invoice_plan_items", invoiceIds.planItem);
  const obligationRows = new Map(rowsOf(rows, "obligations").map((row) => [row.id, row]));
  const actualLineById = new Map(facts.invoiceLines.map(line => [line.id, line]));
  const allocationRefs = (allocation: InvoiceFacts["allocations"][number]): ReportSource[] =>
    [...sourceOf("actual_invoices", invoiceRows.get(allocation.invoiceId)),
      ...sourceOf("actual_invoice_lines", lineRows.get(allocation.lineId)), ...sourceOf("invoice_allocations", allocationRows.get(allocation.id)),
      ...sourceOf("invoice_plan_items", allocation.owner.kind === "planItem" ? planRows.get(allocation.owner.planItemId) : undefined)];
  // R1：链与 issue 只针对选定月、选定项目/合同/包件；其他月/项目的组件不进链（行装配也只取本月）。
  const cellAllowed = (cell: Cell): boolean => (ctx.projectId === null || cell.projectId === ctx.projectId) && (ctx.allowedPackageIds === null || ctx.allowedPackageIds.has(cell.packageId));
  const affectsMonth = (month: string): boolean => ctx.month === null || ctx.month === month;
  const cellOf = (projectId: string | null, packageId: string | null, obligationId: string | null): Cell | null => {
    if (projectId === null) return null;
    const obligation = obligationId === null ? undefined : obligationRows.get(canonicalId(obligationId, "obl_"));
    return { projectId: canonicalId(projectId, "prj_"), packageId: packageId === null ? String(obligation?.values.package ?? "") : canonicalId(packageId, "pkg_"), materialId: String(obligation?.values.material ?? "") };
  };
  const allocationCell = (allocation: InvoiceFacts["allocations"][number]): Cell | null => {
    const scope = invoiceAllocationScope(facts, allocation);
    return cellOf(scope.projectId ?? allocation.projectId, scope.packageId ?? allocation.packageId, scope.obligationId ?? allocation.obligationId);
  };
  // 票头范围（包件/合同）与选择的对照：here = 明确指向本选择；elsewhere = 明确指向其他包件/合同/项目（未归属部分可排除）。
  const headerScope = (invoice: InvoiceFacts["invoices"][number]): { readonly here: boolean; readonly elsewhere: boolean } => {
    const pkg = invoice.packageId === null ? null : canonicalId(invoice.packageId, "pkg_");
    const agreement = invoice.agreementId === null ? null : canonicalId(invoice.agreementId, "agr_");
    const project = pkg === null ? null : projectOfPackage(rows, pkg);
    if (ctx.allowedPackageIds !== null && pkg !== null) {
      const selected = ctx.allowedPackageIds.has(pkg);
      return { here: selected, elsewhere: !selected };
    }
    return {
      here: (ctx.agreementId !== null && agreement !== null && agreement === ctx.agreementId)
        || (ctx.allowedPackageIds === null && ctx.projectId !== null && project !== null && project === ctx.projectId),
      elsewhere: (ctx.agreementId !== null && agreement !== null && agreement !== ctx.agreementId)
        || (ctx.allowedPackageIds === null && ctx.projectId !== null && project !== null && project !== ctx.projectId),
    };
  };

  const actuals: Component[] = [];
  const excluded: Excluded[] = [];
  for (const entry of invoiceEffects(facts).lines) {
    const invoice = invoiceById.get(entry.invoiceId);
    if (!invoice || invoice.date > asOf) continue;
    // 非报表月份的票据与本月预算无关：不进链、不报任何 issue（含未归属 / 未归属金额）
    if (!affectsMonth(monthOf(invoice.date))) continue;
    const tag = `票据 ${invoice.invoiceNo} 行 ${canonicalId(entry.lineId, "ln_al_")}`;
    let entryInBudget = false;
    for (const allocation of facts.allocations) {
      if (allocation.invoiceId !== invoice.id || allocation.lineId !== entry.lineId) continue;
      const cell = allocationCell(allocation);
      if (cell === null) { issues.add("invoice_unassigned", `${tag} 存在未归属项目的金额，销售价不含该部分`); continue; }
      if (!cellAllowed(cell) || !affectsMonth(monthOf(invoice.date))) continue;
      entryInBudget = true;
      // 币种不一致：不换算、不计入；销售价是明确的部分数值（行备注说明），不以看似完整的值呈现
      if (currency !== null && invoice.currency !== currency) { issues.add("currency_mismatch", `${tag} 币种 ${invoice.currency} ≠ 预算币种 ${currency}，不换算，该金额未计入（销售价为部分数值）`); excluded.push({ cell, month: monthOf(invoice.date) }); continue; }
      actuals.push({ cell, month: monthOf(invoice.date), quantity: qtyBase(allocation.quantityEffect), net: BigInt(allocation.netAmount), tax: BigInt(allocation.taxAmount),
        sources: allocationRefs(allocation) });
    }
    if (entryInBudget && invoice.direction === "red" && entry.redKind === null) issues.add("red_kind_unclassified", `${tag} 红票未分类（永久折让/退货），按登记效果计入待核对`);
    if (BigInt(entry.attributedNetAmount) !== BigInt(entry.netEffect) || BigInt(entry.attributedTaxAmount) !== BigInt(entry.taxEffect)) {
      // 未归属部分只在其可能属于本选择时报缺项：本行已有归属进入本预算，或票头未明确指向别处且已有归属也未全部明确指向其他范围。
      // 票头/归属明确指向其他包件、合同或项目的票据不阻塞本范围冻结。
      const header = headerScope(invoice);
      const lineAllocations = facts.allocations.filter((allocation) => allocation.invoiceId === invoice.id && allocation.lineId === entry.lineId);
      const allocationsElsewhere = lineAllocations.length > 0 && lineAllocations.every((allocation) => { const cell = allocationCell(allocation); return cell !== null && !cellAllowed(cell); });
      if (entryInBudget || header.here || !(header.elsewhere || allocationsElsewhere))
        issues.add("invoice_unattributed", `${tag} 尚有未归属金额（净 ${entry.netEffect} 已归属 ${entry.attributedNetAmount}），销售价只含已归属部分`);
    }
  }
  const remainders: Component[] = [];
  // planItem 来源未存义务列时经计划项定位义务（行 id 形式）
  const planObligation = (source: InvoiceFacts["requestSources"][number]): string | null => { const row = source.planItemId === null ? undefined : planRows.get(source.planItemId); return row ? String(row.values.obligation ?? "") : null; };
  const obligationOf = (source: InvoiceFacts["requestSources"][number]): AuthorityRow | undefined => {
    const key = source.obligationId !== null ? canonicalId(source.obligationId, "obl_") : planObligation(source);
    return key === null ? undefined : obligationRows.get(key);
  };
  const cellFor = (source: InvoiceFacts["requestSources"][number]): Cell | null => {
    const obligation = obligationOf(source);
    if (source.projectId === null) return null;
    return { projectId: canonicalId(source.projectId, "prj_"), packageId: source.packageId === null ? String(obligation?.values.package ?? "") : canonicalId(source.packageId, "pkg_"), materialId: String(obligation?.values.material ?? "") };
  };
  // 数量口径与领域 assertQuantityMatch 同规则：单位须明确一致（不猜换算/别名），已知物料须一致；金额型行无数量含义，不占用计划也不取价。
  const quantityScopeMismatch = (line: InvoiceFacts["requestLines"][number], obligation: AuthorityRow | undefined): string | null => {
    if (obligation === undefined) return null;
    const unit = obligation.values.unit, material = obligation.values.material;
    if (typeof unit === "string" && unit !== "" && line.materialUnit !== unit) return `单位 ${line.materialUnit} ≠ 义务 ${unit}`;
    if (line.materialId !== null && typeof material === "string" && material !== "" && canonicalId(line.materialId, "mat_") !== material) return `物料 ${canonicalId(line.materialId, "mat_")} ≠ 义务 ${material}`;
    return null;
  };
  // --- 开票计划稳定桶（series/logical/share，同交付）：换版后旧物理项的申请占用归同一桶并映射到所选版项；已执行留原月，开放申请与未承接量定位所选版 ---
  const uninstructed: Uninstructed[] = [];
  const invoicePlanRows = rowsOf(rows, "invoice_plan_items");
  const invoiceCurrentVersions = new Set(rowsOf(rows, "invoice_series").map((row) => row.values.current_version).filter(Boolean));
  const invoicePlanById = new Map(invoicePlanRows.map((row) => [row.id, row]));
  const invoiceLogicalById = new Map(rowsOf(rows, "invoice_plan_logical_items").map((row) => [row.id, row]));
  // 无逻辑项的行（旧数据）只能以自身物理 id 为身份，不跳版映射
  const bucketOfPlan = (row: AuthorityRow): string => {
    const logical = invoiceLogicalById.get(String(row.values.logical_item ?? ""));
    return logical ? JSON.stringify([logical.values.series, logical.id, row.values.share ?? 1]) : `physical:${row.id}`;
  };
  const selectedPlan = invoicePlanRows.filter((row) => (planVersionId === null ? invoiceCurrentVersions.has(row.values.plan_version) : String(row.values.plan_version ?? "") === planVersionId))
    .sort((a, b) => String(a.values.plan_date ?? "").localeCompare(String(b.values.plan_date ?? "")) || (a.id < b.id ? -1 : 1));
  const selectedShares = new Map<string, AuthorityRow>();
  for (const row of selectedPlan) {
    const key = bucketOfPlan(row);
    if (selectedShares.has(key)) throw new Error("所选开票计划存在重复日期份额，请核对计划版本");
    selectedShares.set(key, row);
  }
  const selectedFor = (source: InvoiceFacts["requestSources"][number]): AuthorityRow | undefined => {
    const original = source.planItemId === null ? undefined : planRows.get(source.planItemId);
    return original && selectedShares.get(bucketOfPlan(original));
  };
  const planDateOf = (source: InvoiceFacts["requestSources"][number]): string | undefined => {
    const date = selectedFor(source)?.values.plan_date;
    return typeof date === "string" ? date : undefined;
  };
  const eventsByRequest = new Map<string, AuthorityRow[]>();
  for (const event of recordedEvents) {
    const request = event.values.request;
    if (typeof request !== "string" || !request) continue;
    const events = eventsByRequest.get(request) ?? [];
    events.push(event);
    eventsByRequest.set(request, events);
  }
  const settlementsBySource = new Map<string, SourceSettlement[]>();
  for (const event of facts.adjustments) {
    if (!isSourceSettlement(event)) continue;
    const settlements = settlementsBySource.get(event.requestSourceId) ?? [];
    settlements.push(event);
    settlementsBySource.set(event.requestSourceId, settlements);
  }
  const adjustmentRows = indexRows(rows, "invoice_adjustments", id => "evt_" + id);
  const requestEvents = (request: Request) => eventsByRequest.get(canonicalId(request.id, "req_")) ?? [];
  const affectsBudget = (cell: Cell, month: string): boolean => affectsMonth(month) && cellAllowed(cell);
  const requestsWithAmounts = new Set(facts.requestLines.filter(line => line.expectedNetAmount !== null).map(line => line.requestId));
  const windows = new Map(facts.requests.map(request => [request.id,
    requestAtCutoff(request, requestEvents(request), asOf, requestsWithAmounts.has(request.id))]));
  const timedFacts: InvoiceFacts = {
    ...facts, adjustments: facts.adjustments.filter(event => !isSourceSettlement(event) || event.date !== null),
  };
  const reports = new Map(facts.requests.filter(request => request.status !== "draft")
    .map(request => [request.id, invoiceRequestRemainder(timedFacts, request.id)]));
  const sourceRemainders = new Map([...reports.values()].flatMap(report =>
    report.lines.flatMap(line => line.sources.map(source => [source.sourceId, source] as const))));
  const monthOfRequestSource = (source: InvoiceFacts["requestSources"][number], request: Request): string => {
    const planDate = planDateOf(source);
    return typeof planDate === "string" && planDate.length >= 7 ? monthOf(planDate) : monthOf(request.date);
  };
  const requestSourceRefs = (request: Request, lineId: string, source: InvoiceFacts["requestSources"][number]): ReportSource[] =>
    [...sourceOf("invoice_requests", requestRows.get(request.id)), ...sourceOf("invoice_request_lines", requestLineRows.get(lineId)),
      ...sourceOf("invoice_request_sources", requestSourceRows.get(source.id)),
      ...sourceOf("invoice_plan_items", selectedFor(source)),
      ...requestEvents(request).flatMap(event => sourceOf("invoice_adjustments", event)),
      ...(settlementsBySource.get(source.id) ?? []).flatMap(event => sourceOf("invoice_adjustments", adjustmentRows.get(event.id)))];

  for (const request of facts.requests) {
    if (ctx.requestId !== null && canonicalId(request.id, "req_") !== ctx.requestId) continue;
    const window = windows.get(request.id)!;
    if (window.status !== "confirmed" && window.status !== "unknown") continue;
    for (const line of reports.get(request.id)?.lines ?? []) {
      const tag = `申请 ${request.requestNo} 行 ${canonicalId(line.lineId, "ln_rl_")}`;
      const sources = facts.requestSources.filter(source => source.requestLineId === line.lineId);
      // 申请行是否触及选定月：申请日所在月，或任一来源所选版计划项所在月；其他月份的申请不进链、不报 issue
      const sourceMonth = (source: InvoiceFacts["requestSources"][number]): string => { const planDate = planDateOf(source); return monthOf(typeof planDate === "string" && planDate.length >= 7 ? planDate : request.date); };
      if (!affectsMonth(monthOf(request.date)) && !sources.some(source => affectsMonth(sourceMonth(source)))) continue;
      if (line.draft) { if (qtyBase(line.remainingQuantity) > 0n) issues.add("price_unknown", `${tag}${window.status === "unknown" ? ` ${window.reason}，` : ""}金额未知，无法预测`); continue; }
      const net = BigInt(line.remainingNetAmount!);
      const tax = BigInt(line.remainingTaxAmount!);
      if (net === 0n && tax === 0n && qtyBase(line.remainingQuantity) === 0n) continue;
      if (!sources.length) {
        if (window.status === "unknown") issues.add("asof_unrebuildable", `${tag} ${window.reason}，无法判断截至 ${asOf} 的预测金额`);
        issues.add("request_source_missing", `${tag} 剩余无来源范围，无法归入项目`);
        continue;
      }
      const weights = line.sources.map(source => qtyBase(source.remainingQuantity));
      const settlements = sources.map(source => settlementsBySource.get(source.id) ?? []);
      const undated = settlements.map(events => events.some(event => event.date === null));
      const parts = splitRequestRemainder(line, sources, settlements);
      const conserved = parts.reduce((sum, part) => sum + part.net, 0n) === net && parts.reduce((sum, part) => sum + part.tax, 0n) === tax;
      if (!conserved) issues.add("request_remainder_inconsistent", `${tag} 来源金额剩余与申请行不守恒，该行各来源预测为未知`);
      const sign = request.direction === "red" ? -1n : 1n;
      for (const [index, source] of sources.entries()) {
        const part = parts[index]!, quantity = line.basis === "quantity" ? weights[index]! : 0n;
        if (conserved && part.net === 0n && part.tax === 0n && quantity === 0n) continue;
        const cell = cellFor(source);
        if (cell === null) {
          issues.add("request_source_unassigned", `${tag} 来源 ${canonicalId(source.id, "rs_")} 未归属项目，剩余无法归入项目`);
          continue;
        }
        if (!cellAllowed(cell)) continue;
        const month = monthOfRequestSource(source, request);
        // 其他月/项目的来源剩余与本预算无关：不进链、不报币种 issue
        if (!affectsBudget(cell, month)) continue;
        if (currency !== null && request.currency !== currency) {
          issues.add("currency_mismatch", `${tag} 币种 ${request.currency} ≠ 预算币种 ${currency}，不换算，其余额未计入（销售价为部分数值）`);
          excluded.push({ cell, month });
          continue;
        }
        const sourceDateUnknown = line.basis === "amount" ? undated[index] : undated.some(Boolean);
        const reason = window.status === "unknown" ? window.reason : sourceDateUnknown ? "来源兑现或关闭事件缺日期" : null;
        if (reason && affectsBudget(cell, month)) issues.add("asof_unrebuildable", `${tag} 来源 ${canonicalId(source.id, "rs_")}${reason}，无法判断截至 ${asOf} 的预测金额`);
        const known = conserved && !reason;
        remainders.push({ cell, month, quantity: sign * quantity, net: known ? sign * part.net : null,
          tax: known ? sign * part.tax : null, sources: requestSourceRefs(request, line.lineId, source) });
      }
    }
  }
  const requestsById = new Map(facts.requests.map(request => [request.id, request]));
  const hasApprovedPrice = (requestId: string): boolean => {
    const status = windows.get(requestId)?.status;
    return requestsById.get(requestId)?.direction === "blue" && (status === "confirmed" || status === "closed");
  };
  // 已执行份额继续占计划，只有已确认且仍开放的份额另外占用；关闭释放的是未执行余量。
  // 精确来源优先按项扣除，仅指明义务的来源不猜它属于哪一个日期。
  const linked = new Map<string, bigint>();
  const unlinked = new Map<string, bigint>();
  const uncertainLinked = new Set<string>();
  const uncertainUnlinked = new Set<string>();
  const directRefs = new Map<string, ReportSource[]>();
  // 口径冲突（申请行单位/已知物料 ≠ 义务）的来源：不按数量抵扣；相关未兑现计划的未申请余量标为未知，不拿冲突来源的数量或价格抵扣/计价。
  const scopeMismatches = new Map<string, string>();
  const mismatchLinked = new Set<string>();
  const mismatchUnlinked = new Set<string>();
  const addDirectUse = (kind: "plan" | "obligation", key: string, quantity: bigint, ambiguous: boolean, sources: readonly ReportSource[]): void => {
    const proofKey = JSON.stringify([kind, key]);
    const proof = directRefs.get(proofKey) ?? [];
    proof.push(...sources);
    directRefs.set(proofKey, proof);
    const used = kind === "plan" ? linked : unlinked;
    const uncertain = kind === "plan" ? uncertainLinked : uncertainUnlinked;
    if (ambiguous) uncertain.add(key);
    else used.set(key, (used.get(key) ?? 0n) + quantity);
  };
  // 申请归属的实际已由源余量扣除（含兑现该来源的票据）。其余直接归属的正向蓝票按已保存关系扣减计划：精确计划项按桶；
  // 列批/项目/义务归属带义务关联的按义务累计（义务级歧义处理）；无义务关联的可能本就无计划，不扣减。
  for (const allocation of facts.allocations) {
    const { owner } = allocation;
    if (owner.kind === "requestSource") continue;
    const invoice = invoiceById.get(allocation.invoiceId);
    if (invoice?.direction !== "blue" || invoice.date > asOf) continue;
    const quantity = qtyBase(allocation.quantityEffect);
    if (quantity <= 0n) continue;
    const original = owner.kind === "planItem" ? planRows.get(owner.planItemId) : undefined;
    const snapshotObligation = allocation.obligationId === null ? null : canonicalId(allocation.obligationId, "obl_");
    const obligationId = owner.kind === "obligation" ? canonicalId(owner.obligationId, "obl_")
      : typeof original?.values.obligation === "string" ? original.values.obligation : snapshotObligation;
    if (owner.kind !== "planItem" && obligationId === null) continue;
    const obligation = obligationId === null ? undefined : obligationRows.get(obligationId);
    const line = actualLineById.get(allocation.lineId)!;
    const packageId = allocation.packageId === null ? null : canonicalId(allocation.packageId, "pkg_");
    const validScope = typeof obligation?.values.unit === "string" && obligation.values.unit !== "" && obligation.values.unit === line.faceUnit
      && (line.materialId === null || canonicalId(line.materialId, "mat_") === obligation.values.material)
      && (packageId === null || packageId === obligation.values.package)
      && (snapshotObligation === null || snapshotObligation === obligationId)
      && (owner.kind !== "planItem" || (original && original.values.plan_version === canonicalId(owner.planVersionId, "plv_")));
    const sources = allocationRefs(allocation);
    if (owner.kind === "planItem" && original) {
      addDirectUse("plan", bucketOfPlan(original), quantity, !validScope, sources);
    } else if (obligationId !== null) {
      addDirectUse("obligation", obligationId, quantity, !validScope, sources);
    } else {
      issues.add("invoice_plan_source_missing", `票据 ${invoice.invoiceNo} 行缺少可核对的计划项或义务，实际数量无法抵扣计划`);
    }
  }
  for (const source of facts.requestSources) {
    const line = facts.requestLines.find(item => item.id === source.requestLineId);
    if (!line || requestsById.get(line.requestId)?.direction !== "blue") continue;
    const status = windows.get(line.requestId)?.status;
    const remainder = sourceRemainders.get(source.id);
    if (!remainder) continue;
    const executed = qtyBase(remainder.executedQuantity), open = qtyBase(remainder.remainingQuantity);
    const undatedClosure = (settlementsBySource.get(source.id) ?? []).some(event => event.date === null);
    const uncertain = open > 0n && (status === "unknown" || (status === "confirmed" && undatedClosure));
    const used = executed + (status === "confirmed" && !uncertain ? open : 0n);
    if (used === 0n && !uncertain) continue;
    // 金额型行无数量含义：不占用计划、不取价（其来源数量恒为 0，此处显式跳过）
    if (line.basis !== "quantity") continue;
    const kind = source.source?.kind;
    const obligationKey = source.obligationId !== null ? canonicalId(source.obligationId, "obl_") : planObligation(source);
    const physical = kind === "planItem" && source.planItemId !== null ? canonicalId(source.planItemId, "pli_") : null;
    const planKey = physical === null ? null : invoicePlanById.has(physical) ? bucketOfPlan(invoicePlanById.get(physical)!) : `physical:${physical}`;
    const mismatch = quantityScopeMismatch(line, obligationOf(source));
    if (mismatch !== null && obligationKey !== null) {
      scopeMismatches.set(obligationKey, `申请 ${requestsById.get(line.requestId)?.requestNo ?? line.requestId} 行 ${line.id} ${mismatch}`);
      (planKey === null ? mismatchUnlinked : mismatchLinked).add(planKey ?? obligationKey);
      continue;
    }
    if (planKey !== null) {
      linked.set(planKey, (linked.get(planKey) ?? 0n) + used);
      if (uncertain) uncertainLinked.add(planKey);
    } else if (obligationKey !== null) {
      // 列批/交付行等来源也保存了义务关联：同样占用该义务计划（义务级歧义处理），不因来源类型漏扣
      unlinked.set(obligationKey, (unlinked.get(obligationKey) ?? 0n) + used);
      if (uncertain) uncertainUnlinked.add(obligationKey);
    }
  }
  // 价格快照只按申请来源所属义务采纳（同料他包/他合同价不挪用）；缺价、金额型行或口径冲突 → 未知。
  const snapshots = new Map<string, Map<string, { readonly line: InvoiceFacts["requestLines"][number] }>>();
  for (const source of facts.requestSources) {
    const line = facts.requestLines.find((item) => item.id === source.requestLineId);
    const price = line?.priceSnapshot.unitPrice ?? null;
    const obligationKey = source.obligationId !== null ? canonicalId(source.obligationId, "obl_") : planObligation(source);
    if (obligationKey === null || !line || line.basis !== "quantity" || price === null || quantityScopeMismatch(line, obligationOf(source)) !== null || !hasApprovedPrice(line.requestId) || (currency !== null && line.currency !== currency)) continue;
    const key = obligationKey;
    const entry = snapshots.get(key) ?? new Map<string, { readonly line: InvoiceFacts["requestLines"][number] }>();
    entry.set(JSON.stringify([price, line.priceSnapshot.taxBasis, line.priceSnapshot.taxRate]), { line });
    snapshots.set(key, entry);
  }
  // 先扣减已指明逻辑份额的占用。仅指明义务时，无法定位到具体月份的余量保留未知。
  type Pending = { readonly row: AuthorityRow; readonly cell: Cell; readonly date: string; readonly free: bigint;
    readonly ambiguous: boolean; readonly directSources: readonly ReportSource[] };
  const pending: Pending[] = [];
  const groups = new Map<string, AuthorityRow[]>();
  for (const row of selectedPlan) {
    const key = String(row.values.obligation ?? "");
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  for (const [obligationKey, items] of groups) {
    const freeOf = items.map(row => {
      const planned = qtyBase(String(row.values.quantity ?? "0"));
      const used = linked.get(bucketOfPlan(row)) ?? 0n;
      return planned > used ? planned - used : 0n;
    });
    const totalFree = freeOf.reduce((acc, value) => acc + value, 0n);
    let unattributed = unlinked.get(obligationKey) ?? 0n;
    const candidates = items.filter((_, index) => freeOf[index] > 0n);
    const exact = unattributed === 0n || unattributed >= totalFree || candidates.length <= 1;
    let affectedMonth = false;
    for (const [index, row] of items.entries()) {
      const obligation = obligationRows.get(String(row.values.obligation ?? ""));
      const pkg = String(obligation?.values.package ?? "");
      const projectId = projectOfPackage(rows, pkg);
      const date = row.values.plan_date;
      if (projectId === null) continue;
      const cell: Cell = { projectId, packageId: pkg, materialId: String(obligation?.values.material ?? "") };
      if (!cellAllowed(cell)) continue;
      let free = freeOf[index]!;
      if (free <= 0n) continue;
      if (exact) { const covered = unattributed < free ? unattributed : free; free -= covered; unattributed -= covered; }
      if (free <= 0n) continue;
      const bucket = bucketOfPlan(row);
      const directSources = [...(directRefs.get(JSON.stringify(["plan", bucket])) ?? []), ...(directRefs.get(JSON.stringify(["obligation", obligationKey])) ?? [])];
      // 仍有未申请余量却无计划日期 → 无法归月：报缺项且该部分金额未知，不静默跳过（余量已占用完的空日期项无需日期；与交付链同口径）
      if (typeof date !== "string" || date.length < 7) {
        issues.add("plan_date_missing", `开票计划项 ${row.id} 未申请 ${budgetQuantityText(free)} 无计划日期，无法归月，该部分预测为未知`);
        remainders.push({ cell, month: ctx.month ?? "", quantity: free, net: null, tax: null, sources: [...sourceOf("invoice_plan_items", row), ...directSources] });
        continue;
      }
      const mismatch = mismatchLinked.has(bucket) || mismatchUnlinked.has(obligationKey);
      const uncertain = mismatch || uncertainLinked.has(bucket) || uncertainUnlinked.has(obligationKey);
      const inBudget = affectsBudget(cell, monthOf(date));
      affectedMonth ||= inBudget;
      if (mismatch && inBudget) issues.add("request_scope_mismatch", `开票计划项 ${row.id}：${scopeMismatches.get(obligationKey) ?? "申请行与义务数量口径不一致"}，不按数量抵扣，未申请余量未知`);
      else if (uncertain && inBudget)
        issues.add("plan_asof_unrebuildable", `开票计划项 ${row.id} 的占用时点、来源范围或数量口径待核对，未申请余量未知`);
      if (inBudget) pending.push({ row, cell, date, free, ambiguous: !exact || uncertain, directSources });
    }
    if (!exact && affectedMonth) issues.add("plan_attribution_ambiguous", `义务 ${obligationKey} 仅指明义务的占用量 ${budgetQuantityText(unlinked.get(obligationKey) ?? 0n)} 无法定位到具体计划项（${candidates.map((row) => String(row.values.plan_date)).join("/")}），未申请余量分月未知`);
  }
  for (const entry of pending) {
    const { row, cell, date } = entry;
    const free = entry.free;
    const planSource = { entity: "invoice_plan_items", id: row.id, digest: row.digest };
    const planSources = [planSource, ...entry.directSources];
    // 分月未知：受影响月份金额置未知，不按 FIFO 猜
    if (entry.ambiguous) { remainders.push({ cell, month: monthOf(date), quantity: 0n, net: null, tax: null, sources: planSources }); continue; }
    const unit = obligationRows.get(String(row.values.obligation))?.values.unit;
    uninstructed.push({ cell, month: monthOf(date), quantity: free, unit: typeof unit === "string" ? unit : null, planItem: planSource });
    if (!ctx.amountsKnown) continue;
    const label = `开票计划项 ${row.id} 未申请 ${budgetQuantityText(free)}`;
    const obligationKey = String(row.values.obligation ?? ""); // 外键即物理行 id，原样
    const candidates = snapshots.get(obligationKey);
    if (candidates === undefined || candidates.size === 0) { issues.add("price_unavailable", `${label} 无此义务已批准申请价快照，预测为未知`); remainders.push({ cell, month: monthOf(date), quantity: free, net: null, tax: null, sources: planSources }); continue; }
    if (candidates.size > 1) { issues.add("price_ambiguous", `${label} 此义务申请价快照有 ${candidates.size} 种，无法选定，预测为未知`); remainders.push({ cell, month: monthOf(date), quantity: free, net: null, tax: null, sources: planSources }); continue; }
    const { line } = [...candidates.values()][0]!;
    const priceSources = [...sourceOf("invoice_request_lines", requestLineRows.get(line.id))];
    const snapshot = line.priceSnapshot;
    if (snapshot.taxRate === null || currency === null) { issues.add("price_unknown", `${label} 单价 ${snapshot.unitPrice} 的税率未知，预测为未知`); remainders.push({ cell, month: monthOf(date), quantity: free, net: null, tax: null, sources: [...planSources, ...priceSources] }); continue; }
    const amounts = computeLineAmounts({ quantity: budgetQuantityText(free), unitPrice: snapshot.unitPrice!, taxBasis: snapshot.taxBasis, taxRate: snapshot.taxRate, currency }, { quantity: { value: free, scale: QUANTITY_MAX_SCALE }, unitPrice: toScaled(parseDecimal(snapshot.unitPrice!, { maxScale: PRICE_MAX_SCALE, allowNegative: false })), taxRate: toScaled(parseDecimal(snapshot.taxRate, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false })) });
    remainders.push({ cell, month: monthOf(date), quantity: free, net: amounts.net, tax: amounts.tax, sources: [...planSources, ...priceSources] });
  }
  return { actuals, remainders, uninstructed, excluded };
}
