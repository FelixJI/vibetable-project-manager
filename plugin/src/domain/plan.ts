import { compareDecimal, parseDecimal } from "./decimal.ts";
import { calendarDate } from "./dates.ts";
import { ids } from "./ids.ts";
import { DomainError, QUANTITY_MAX_SCALE } from "./rules.ts";
import { parseAmountMinor } from "./money.ts";
import { allocateSources, validateSourceRef, type AllocationShare } from "./allocation.ts";
import type { ActualInvoiceId, ApplicationId, ColumnBatchId, DeliveryId, InstructionId, LineId, MaterialId, PackageId, PlanItemId, PlanVersionId } from "./ids.ts";
import type { PackageMaterialObligation, PlanItem, PlanVersion } from "./model.ts";

export type PlanKind = "delivery" | "invoice";
export type PlanStatus = "draft" | "active" | "closed";
export type InstructionStatus = "open" | "closed" | "transferred";

const PLAN_KINDS: readonly PlanKind[] = ["delivery", "invoice"];
const PLAN_STATUSES: readonly PlanStatus[] = ["draft", "active", "closed"];
const INSTRUCTION_STATUSES: readonly InstructionStatus[] = ["open", "closed", "transferred"];

function qtyAtBase(value: string): bigint {
  const parsed = parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
  return BigInt(parsed.digits) * 10n ** BigInt(QUANTITY_MAX_SCALE - parsed.scale);
}

function formatQty(base: bigint): string {
  const negative = base < 0n;
  const abs = negative ? -base : base;
  const digits = abs.toString().padStart(QUANTITY_MAX_SCALE + 1, "0");
  const whole = digits.slice(0, digits.length - QUANTITY_MAX_SCALE) || "0";
  const text = `${whole}.${digits.slice(digits.length - QUANTITY_MAX_SCALE)}`.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return negative && abs !== 0n ? `-${text}` : text;
}

const isZeroQty = (value: string): boolean =>
  parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false }).digits === "0";

// ---------------------------------------------------------------------------
// 计划系列与版本（AC4）：seriesId 稳定逻辑身份；每系列版本唯一；草稿不占用；历史可查。
// ---------------------------------------------------------------------------

export function validatePlanVersion(version: PlanVersion): void {
  ids.planVersion(version.id);
  if (version.packageId !== null) ids.package(version.packageId);
  if (!PLAN_KINDS.includes(version.kind as PlanKind))
    throw new DomainError("plan_kind", `计划方向必须是 delivery/invoice；旧数据缺方向不推断：${JSON.stringify(version.kind)}`);
  if (typeof version.seriesId !== "string" || version.seriesId.length === 0 || version.seriesId.length > 64)
    throw new DomainError("plan_series", "计划系列 seriesId 必须是非空 ≤64 字符的稳定逻辑身份");
  if (!PLAN_STATUSES.includes(version.status as PlanStatus))
    throw new DomainError("plan_status", `计划状态非法：${JSON.stringify(version.status)}`);
  if (!Number.isInteger(version.version) || version.version < 1)
    throw new DomainError("plan_version_number", "计划版本号必须 ≥1");
}

/** 版本集合校验：ID 唯一；同一 seriesId 内版本号唯一且 active 至多一个；同包件同方向允许多系列并行。 */
export function validatePlanVersions(versions: readonly PlanVersion[]): void {
  const seenIds = new Set<string>();
  const seenNumbers = new Set<string>();
  const activeSeries = new Set<string>();
  for (const version of versions) {
    validatePlanVersion(version);
    if (seenIds.has(version.id)) throw new DomainError("plan_version_id_duplicate", `计划版本 ID 重复：${version.id}`);
    seenIds.add(version.id);
    const numberKey = `${version.seriesId}|${version.version}`;
    if (seenNumbers.has(numberKey))
      throw new DomainError("plan_version_number_duplicate", `同一计划系列内版本号重复：${numberKey}`);
    seenNumbers.add(numberKey);
    if (version.status === "active") {
      if (activeSeries.has(version.seriesId))
        throw new DomainError("plan_version_active_conflict", `计划系列 ${version.seriesId} 已有 active 版本；当前版本每系列唯一`);
      activeSeries.add(version.seriesId);
    }
  }
}

export interface PlanScope {
  readonly kind: PlanKind;
  readonly packageId: PackageId | null;
}

/** 范围内全部 active 计划版本（每系列一个；多系列并行共同占用同一义务）。 */
export function activePlanVersions(versions: readonly PlanVersion[], scope: PlanScope): readonly PlanVersion[] {
  validatePlanVersions(versions);
  return versions.filter((version) => version.kind === scope.kind && version.packageId === scope.packageId && version.status === "active");
}

/** 系列历史（含 active 与 closed，不含草稿），按版本号降序；逻辑项跨版本按 seriesId 关联，行身份仍是各版本 planItemId。 */
export function planVersionHistory(versions: readonly PlanVersion[], seriesId: string): readonly PlanVersion[] {
  return versions.filter((version) => version.seriesId === seriesId && version.status !== "draft").sort((a, b) => b.version - a.version);
}

// ---------------------------------------------------------------------------
// 计划项（AC3/AC4）：定额只是建议来源；直接录入合法；跨日/跨月拆分；未执行改期。
// ---------------------------------------------------------------------------

type PlanIdentity = Pick<PlanItem, "logicalItemId" | "share">;

function stableIdentity(logicalItemId?: string, share?: number): PlanIdentity {
  if (logicalItemId === undefined && share === undefined) return {};
  if (typeof logicalItemId !== "string" || !logicalItemId.trim() || typeof share !== "number" || !Number.isSafeInteger(share) || share < 1)
    throw new DomainError("plan_share_identity", "跨版本计划行须同时有稳定逻辑项和正整数份额");
  return { logicalItemId, share };
}

export interface PlanItemDraftInput extends PlanIdentity {
  readonly materialId: MaterialId;
  readonly quantity: string;
  readonly planDate?: string | null;
  /** 列批只是可选归属；不要求定额建议覆盖（A10 直接录入合法，A2 单独安排不要求齐套）。 */
  readonly columnBatchId?: ColumnBatchId | null;
}

/** 生成计划项：只校验量/日期/引用合法性，不校验定额建议或齐套——定额是建议来源，不是业务量。 */
export function buildPlanItems(
  planVersionId: PlanVersionId,
  drafts: readonly PlanItemDraftInput[],
  allocateId: () => PlanItemId,
): readonly PlanItem[] {
  ids.planVersion(planVersionId);
  const items: PlanItem[] = drafts.map((draft) => {
    ids.material(draft.materialId);
    if (isZeroQty(draft.quantity))
      throw new DomainError("plan_item_zero", "零数量计划项没有业务意义；未安排量由占用计算呈现，不造零行");
    if (draft.planDate != null) calendarDate(draft.planDate);
    if (draft.columnBatchId != null) ids.columnBatch(draft.columnBatchId);
    return {
      id: ids.planItem(allocateId()),
      planVersionId,
      ...stableIdentity(draft.logicalItemId, draft.share),
      materialId: draft.materialId,
      quantity: draft.quantity,
      planDate: draft.planDate ?? null,
      columnBatchId: draft.columnBatchId ?? null,
    };
  });
  const idSet = new Set(items.map((item) => item.id));
  if (idSet.size !== items.length) throw new DomainError("plan_item_id_duplicate", "计划项 ID 必须唯一");
  return items;
}

export interface PlanItemSplitPart {
  readonly quantity: string;
  /** 拆分可跨日/跨月（6+4 分到两日/两月）；null=暂未安排日期。 */
  readonly planDate: string | null;
}

/** 同物料跨日期拆分（显式份额）：份额之和必须与原项数量精确相等；原项不变，返回新项集合。 */
export function splitPlanItemDates(
  item: PlanItem,
  parts: readonly (PlanItemSplitPart & { readonly share?: number })[],
  newIds: readonly PlanItemId[],
): readonly PlanItem[] {
  if (parts.length !== newIds.length || parts.length < 1)
    throw new DomainError("plan_split_parts", "拆分份额与 ID 数量必须一致且至少 1 份");
  const idSet = new Set(newIds.map((id) => ids.planItem(id)));
  if (idSet.size !== newIds.length) throw new DomainError("plan_item_id_duplicate", "拆分计划项 ID 必须唯一");
  stableIdentity(item.logicalItemId, item.share);
  if (item.share !== undefined) {
    const shares = new Set(parts.map(part => part.share));
    if (!shares.has(item.share) || shares.size !== parts.length)
      throw new DomainError("plan_share_identity", "拆分须保留原份额，其他份额身份必须唯一");
  }
  let running = 0n;
  for (const part of parts) {
    if (isZeroQty(part.quantity)) throw new DomainError("plan_split_part_zero", "零份额没有计划意义，不造零行");
    if (part.planDate !== null) calendarDate(part.planDate);
    running += qtyAtBase(part.quantity);
  }
  if (running !== qtyAtBase(item.quantity))
    throw new DomainError("plan_split_mismatch", "拆分份额之和必须等于原计划项数量（精确相等，不吞不补）");
  return parts.map((part, index) => ({
    ...stableIdentity(item.logicalItemId, part.share),
    id: newIds[index],
    planVersionId: item.planVersionId,
    materialId: item.materialId,
    quantity: part.quantity,
    planDate: part.planDate,
    columnBatchId: item.columnBatchId ?? null,
  }));
}

export function planTotalsByMaterial(items: readonly PlanItem[]): ReadonlyArray<{ materialId: MaterialId; quantity: string }> {
  const order: MaterialId[] = [];
  const quantities = new Map<MaterialId, bigint>();
  for (const item of items) {
    if (!quantities.has(item.materialId)) {
      quantities.set(item.materialId, 0n);
      order.push(item.materialId);
    }
    quantities.set(item.materialId, quantities.get(item.materialId)! + qtyAtBase(item.quantity));
  }
  return order.map((materialId) => ({ materialId, quantity: formatQty(quantities.get(materialId)!) }));
}

/** 计划总量守恒断言：按物料精确相等（改期/拆分等不改变业务量的操作后必须通过）。 */
export function assertPlanQuantityConserved(before: readonly PlanItem[], after: readonly PlanItem[]): void {
  const totalsOf = (items: readonly PlanItem[]) => new Map(planTotalsByMaterial(items).map((row) => [row.materialId, row.quantity]));
  const beforeTotals = totalsOf(before);
  const afterTotals = totalsOf(after);
  for (const [materialId, quantity] of beforeTotals) {
    const changed = afterTotals.get(materialId);
    if (changed === undefined) throw new DomainError("plan_not_conserved", `调整后物料 ${materialId} 的计划量消失`);
    if (compareDecimal(
      parseDecimal(quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false }),
      parseDecimal(changed, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false }),
    ) !== 0)
      throw new DomainError("plan_not_conserved", `物料 ${materialId} 计划总量不守恒：${quantity} → ${changed}`);
  }
  for (const materialId of afterTotals.keys())
    if (!beforeTotals.has(materialId)) throw new DomainError("plan_not_conserved", `调整后多出物料 ${materialId} 的计划量`);
}

export interface AmountFields {
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
}

/** 金额适用时 currency 是义务币种；null 表示只跟踪数量。 */
export interface OccupationScope {
  readonly obligationId: string;
  readonly packageId: PackageId;
  readonly materialId: MaterialId;
  readonly unit: string;
  readonly direction: PlanKind;
  readonly currency: string | null;
}

export function obligationScope(obligation: PackageMaterialObligation, direction: PlanKind, trackAmounts: boolean): OccupationScope {
  ids.obligation(obligation.id);
  ids.package(obligation.packageId);
  ids.material(obligation.materialId);
  if (!obligation.unit?.trim()) throw new DomainError("occupation_unit", "确认义务缺少计量单位");
  if (!PLAN_KINDS.includes(direction)) throw new DomainError("plan_kind", "确认义务的计划方向无效");
  if (trackAmounts) parseAmountMinor("0", obligation.currency);
  return { obligationId: obligation.id, packageId: obligation.packageId, materialId: obligation.materialId,
    unit: obligation.unit, direction, currency: trackAmounts ? obligation.currency : null };
}

function checkScope(actual: OccupationScope, expected: OccupationScope): void {
  if (!actual || actual.obligationId !== expected.obligationId || actual.packageId !== expected.packageId
    || actual.materialId !== expected.materialId || actual.unit !== expected.unit
    || actual.direction !== expected.direction || actual.currency !== expected.currency)
    throw new DomainError("occupation_scope_mismatch", "行的确认义务、包件、物料、单位、方向或币种与本范围不同");
}

interface ScopedQuantity {
  readonly scope: OccupationScope;
  readonly quantity: string;
  readonly amounts?: AmountFields;
}

/** 改期只新增当时生效的边界。原项、原承接与实际行的引用均保留。 */
interface DateChange {
  /** 改期事实在同一工作区事件序列中的位置。 */
  readonly effectiveAt?: number;
  readonly afterExecuted: string;
  readonly planDate: string | null;
}

export interface ScopePlanLine extends PlanItem, ScopedQuantity {
  readonly dateChanges?: readonly DateChange[];
}

type RequestId = InstructionId | ApplicationId;

function requestId(value: RequestId, direction: PlanKind): RequestId {
  return direction === "delivery" ? ids.instruction(value) : ids.application(value);
}

export interface UndertakingLine extends ScopedQuantity {
  readonly lineId: LineId;
  readonly documentId: RequestId;
  readonly instructionStatus: InstructionStatus;
  /** 稳定逻辑项采用同一工作区事件序号，转移时原行结束与新行创建属于同一事件。 */
  readonly openedAt?: number;
  readonly endedAt?: number;
  readonly transferredFrom?: LineId;
  readonly planVersionId: string;
  readonly planItemId: string;
}

/** 本范围的合成执行输入。真实行只进一次，按原有的来源份额分配已确定的行量/金额。 */
export interface ScopeExecutionLine extends ScopedQuantity {
  readonly documentId: DeliveryId | ActualInvoiceId;
  readonly lineId: LineId;
  /** 可与计划版本生效、改期先后比较的执行顺序。 */
  readonly at?: number;
  readonly shares: readonly (AllocationShare & {
    readonly placements?: readonly { readonly planVersionId: string; readonly planItemId: string; readonly quantity: string }[];
  })[];
}

/** 合成适配器提供生效边界，同系列下一版的生效可作为上一版结束的依据。 */
export interface EffectiveVersion extends PlanVersion {
  readonly effectiveAt?: number;
  readonly effectiveUntil?: number;
}

export interface ScopeOccupationInput {
  readonly scope: OccupationScope;
  readonly confirmed: { readonly obligation: PackageMaterialObligation; readonly amounts?: AmountFields };
  readonly plans: readonly EffectiveVersion[];
  readonly planLines: readonly ScopePlanLine[];
  readonly undertakings: readonly UndertakingLine[];
  readonly executions: readonly ScopeExecutionLine[];
}

interface Balance { quantity: bigint; net: bigint; tax: bigint; gross: bigint }
const ZERO: Balance = { quantity: 0n, net: 0n, tax: 0n, gross: 0n };

function balance(quantity: string, amounts: AmountFields | undefined, currency: string | null): Balance {
  const q = qtyAtBase(quantity);
  if (currency === null) {
    if (amounts !== undefined) throw new DomainError("occupation_currency_missing", "数量范围中存在金额");
    return { ...ZERO, quantity: q };
  }
  if (!amounts) throw new DomainError("occupation_amounts_partial", "金额适用的来源、计划、承接及执行均须提供净额、税额、总额");
  const net = parseAmountMinor(amounts.netAmount, currency);
  const tax = parseAmountMinor(amounts.taxAmount, currency);
  const gross = parseAmountMinor(amounts.grossAmount, currency);
  if (net + tax !== gross) throw new DomainError("amount_inconsistent", "净额加税额必须等于总额");
  if (net < 0n || tax < 0n || gross < 0n) throw new DomainError("occupation_amount_negative", "计划占用只接受非负金额");
  return { quantity: q, net, tax, gross };
}

function add(a: Balance, b: Balance): Balance {
  return { quantity: a.quantity + b.quantity, net: a.net + b.net, tax: a.tax + b.tax, gross: a.gross + b.gross };
}

function subtract(a: Balance, b: Balance): Balance {
  return { quantity: a.quantity - b.quantity, net: a.net - b.net, tax: a.tax - b.tax, gross: a.gross - b.gross };
}

function remaining(a: Balance, b: Balance, code: string): Balance {
  if (b.quantity > a.quantity || b.net > a.net || b.tax > a.tax || b.gross > a.gross)
    throw new DomainError(code, "数量、净额、税额或总额超出来源额度");
  return subtract(a, b);
}

function money(b: Balance): AmountFields {
  return { netAmount: String(b.net), taxAmount: String(b.tax), grossAmount: String(b.gross) };
}

function datedParts(item: ScopePlanLine, executed: bigint): readonly PlanItemSplitPart[] {
  let boundary = 0n;
  let date = item.planDate;
  if (date !== null) calendarDate(date);
  const parts: PlanItemSplitPart[] = [];
  const total = qtyAtBase(item.quantity);
  for (const change of item.dateChanges ?? []) {
    const next = qtyAtBase(change.afterExecuted);
    if (next < boundary || next > executed || next >= total)
      throw new DomainError("plan_reschedule_boundary", "改期历史须按已执行量递增，且当时须有待执行余量");
    if (change.planDate !== null) calendarDate(change.planDate);
    if (next > boundary) parts.push({ quantity: formatQty(next - boundary), planDate: date });
    boundary = next;
    date = change.planDate;
  }
  parts.push({ quantity: formatQty(total - boundary), planDate: date });
  return parts;
}

interface Claim {
  line: UndertakingLine;
  accepted: Balance;
  executed: Balance;
  uses: { at: number; part: Balance }[];
}

interface ItemOccupation {
  item: ScopePlanLine;
  planned: Balance;
  executed: Balance;
  open: Balance;
  legacy: Balance;
  priorExecuted: bigint;
  sourceTaken: Balance;
  claims: Claim[];
  events: { at: number; part: Balance }[];
}

/** 按原日程顺序取指定数量的前缀，用原计划日期呈现已执行部分。 */
function firstParts(parts: readonly PlanItemSplitPart[], quantity: bigint): PlanItemSplitPart[] {
  const result: PlanItemSplitPart[] = [];
  for (const part of parts) {
    if (quantity === 0n) break;
    const planned = qtyAtBase(part.quantity);
    const used = planned < quantity ? planned : quantity;
    result.push({ quantity: formatQty(used), planDate: part.planDate });
    quantity -= used;
  }
  return result;
}

interface Window { start: number; end: number }

function sequence(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new DomainError("plan_event_order", "稳定计划份额须有可核实的生效与执行顺序");
  return value;
}

function versionWindows(plans: readonly EffectiveVersion[], series: Set<string>): Map<string, Window> {
  const windows = new Map<string, Window>();
  for (const id of series) {
    const published = plans.filter(p => p.seriesId === id && p.status !== "draft").sort((a, b) => a.version - b.version);
    for (const [index, version] of published.entries()) {
      const start = sequence(version.effectiveAt);
      const next = published[index + 1];
      const nextStart = next ? sequence(next.effectiveAt) : Infinity;
      const end = version.effectiveUntil === undefined ? nextStart : sequence(version.effectiveUntil);
      if (start >= end || end > nextStart || (version.status === "active") !== (end === Infinity))
        throw new DomainError("plan_event_order", "版本须有互不重叠的生效区间，已结束版本须有结束依据");
      windows.set(version.id, { start, end });
    }
  }
  return windows;
}

function eventInWindow(at: number, window: Window | undefined): void {
  if (!window || at <= window.start || at >= window.end)
    throw new DomainError("plan_event_order", "事实发生时指定的计划版本尚未生效或已经结束");
}

/** 按发生顺序核实每次改期时该物理行已执行的数量。 */
function verifyDateChanges(row: ItemOccupation, window: Window): void {
  let previous = window.start;
  let used = 0n, i = 0;
  const events = row.events.sort((a, b) => a.at - b.at);
  for (const change of row.item.dateChanges ?? []) {
    const at = sequence(change.effectiveAt);
    eventInWindow(at, window);
    while (i < events.length && events[i].at < at) used += events[i++].part.quantity;
    if (at <= previous || events[i]?.at === at || used !== qtyAtBase(change.afterExecuted))
      throw new DomainError("plan_event_order", "改期先后或已执行边界与物理行的执行归属不符");
    previous = at;
  }
}

function attributeExecution(share: ScopeExecutionLine["shares"][number], part: Balance, executedAt: number | undefined,
  status: InstructionStatus, origin: ItemOccupation, currency: string | null,
  items: ReadonlyMap<string, ItemOccupation>, versions: ReadonlyMap<string, EffectiveVersion>, windows: ReadonlyMap<string, Window>): void {
  if (origin.item.logicalItemId === undefined) {
    if (share.placements !== undefined) throw new DomainError("execution_placement", "旧快照缺少跨版逻辑身份");
    origin.executed = add(origin.executed, part);
    if (status !== "open") origin.legacy = add(origin.legacy, part);
    return;
  }
  const at = sequence(executedAt);
  const placements = share.placements;
  if (!Array.isArray(share.placements) || !placements?.length) throw new DomainError("execution_placement", "每份承接来源须指定执行时生效的计划份额");
  const originVersion = versions.get(origin.item.planVersionId)!;
  const destinations = new Set<string>();
  // 先固定来源净税份额，再只拆分该来源的已分配金额。
  const slices = currency !== null ? allocateSources({ quantity: share.quantity, ...money(part) }, placements.map(p => ({
    quantity: p.quantity, source: { kind: "planItem", planVersionId: p.planVersionId, planItemId: p.planItemId },
  }))).allocations : undefined;
  let assignedQuantity = 0n;
  for (const [j, placement] of placements.entries()) {
    const row = items.get(placement.planItemId);
    const version = versions.get(placement.planVersionId);
    if (!row || !version || row.item.planVersionId !== version.id || version.seriesId !== originVersion.seriesId
      || version.version < originVersion.version || row.item.logicalItemId !== origin.item.logicalItemId || destinations.has(row.item.id))
      throw new DomainError("execution_placement", "执行份额须唯一，属于原承接的系列和逻辑项，且不能早于承接版本");
    eventInWindow(at, windows.get(version.id));
    destinations.add(row.item.id);
    const slice = balance(placement.quantity, slices?.[j], currency);
    if (!slice.quantity) throw new DomainError("execution_placement", "执行份额须为正数量");
    assignedQuantity += slice.quantity;
    row.executed = add(row.executed, slice);
    row.events.push({ at, part: slice });
  }
  if (assignedQuantity !== part.quantity) throw new DomainError("execution_placement", "执行日程份额须完整覆盖承接来源份额");
}

/** 从承接事实构造一次性的增减量。同序号的转出、转入在校验额度前一并应用。 */
function claimEvents(rows: readonly ItemOccupation[]) {
  const byTime = new Map<number, { started: Balance; ended: Balance; legacy: Balance }>();
  function change(at: number) {
    let entry = byTime.get(at);
    if (!entry) {
      entry = { started: ZERO, ended: ZERO, legacy: ZERO };
      byTime.set(at, entry);
    }
    return entry;
  }
  for (const row of rows) for (const claim of row.claims) {
    const start = change(claim.line.openedAt!);
    start.started = add(start.started, claim.accepted);
    if (claim.line.endedAt !== undefined) {
      const end = change(claim.line.endedAt);
      end.ended = add(end.ended, claim.accepted);
      end.legacy = add(end.legacy, claim.executed);
    }
  }
  return [...byTime].sort(([a], [b]) => a - b);
}

/** 本物理份额的已执行量与自己尚未执行的承接同时受限，后续版本的转移不回算此版。 */
function checkShareCapacity(row: ItemOccupation, inherited: Balance, until: number): void {
  const changes = new Map<number, Balance>();
  function adjust(at: number, part: Balance) {
    if (at < until) changes.set(at, add(changes.get(at) ?? ZERO, part));
  }
  for (const { line, accepted, executed, uses } of row.claims) {
    adjust(line.openedAt!, accepted);
    for (const event of uses) adjust(event.at, subtract(ZERO, event.part));
    if (line.endedAt !== undefined) adjust(line.endedAt, subtract(executed, accepted));
  }
  for (const event of row.events) adjust(event.at, event.part);
  let used = inherited;
  remaining(row.planned, used, "undertaking_exceeds_plan");
  for (const [, delta] of [...changes].sort(([a], [b]) => a - b)) {
    used = add(used, delta);
    remaining(row.planned, used, "undertaking_exceeds_plan");
  }
}

function inspectScope(input: ScopeOccupationInput) {
  const { scope, confirmed, plans, planLines, undertakings, executions } = input;
  checkScope(scope, obligationScope(confirmed.obligation, scope.direction, scope.currency !== null));
  const total = balance(confirmed.obligation.quantity, confirmed.amounts, scope.currency);
  if (!Array.isArray(undertakings) || !Array.isArray(executions))
    throw new DomainError("occupation_facts_missing", "需要完整的承接行与执行行集合");
  validatePlanVersions(plans);
  const versions = new Map(plans.map((p) => [p.id, p]));
  for (const p of plans) {
    if (p.packageId !== scope.packageId || p.kind !== scope.direction)
      throw new DomainError("occupation_scope_mismatch", "计划版本的方向或包件与确认义务范围不同");
  }

  const items = new Map<string, ItemOccupation>();
  for (const item of planLines) {
    checkScope(item.scope, scope);
    ids.planItem(item.id);
    stableIdentity(item.logicalItemId, item.share);
    if (item.materialId !== scope.materialId) throw new DomainError("occupation_scope_mismatch", "计划项物料与来源不同");
    if (!versions.has(item.planVersionId)) throw new DomainError("plan_version_missing", "计划项的版本不存在");
    if (items.has(item.id)) throw new DomainError("planned_line_duplicate", "计划项身份重复");
    if (item.columnBatchId !== null) ids.columnBatch(item.columnBatchId);
    const planned = balance(item.quantity, item.amounts, scope.currency);
    if (planned.quantity === 0n) throw new DomainError("plan_item_zero", "计划项数量必须大于零");
    items.set(item.id, { item, planned, executed: ZERO, open: ZERO, legacy: ZERO, priorExecuted: 0n, sourceTaken: ZERO, claims: [], events: [] });
  }

  const tracked = new Set([...items.values()].filter(r => r.item.logicalItemId !== undefined)
    .map(r => versions.get(r.item.planVersionId)!.seriesId));
  const windows = versionWindows(plans, tracked);
  const lines = new Map<string, Claim>();
  const endings = new Map<string, number | undefined>();
  const instructionStatuses = new Map<string, InstructionStatus>();
  for (const line of undertakings) {
    checkScope(line.scope, scope);
    if ("executedQuantity" in line || "executedAmounts" in line)
      throw new DomainError("execution_source", "执行量和金额须来自真实行及其来源份额，不能同时传入汇总数");
    ids.line(line.lineId);
    requestId(line.documentId, scope.direction);
    if (lines.has(line.lineId)) throw new DomainError("undertaking_line_duplicate", "承接行身份重复");
    const status = instructionStatuses.get(line.documentId);
    if (!INSTRUCTION_STATUSES.includes(line.instructionStatus) || (status && status !== line.instructionStatus))
      throw new DomainError("undertaking_status", "同一指令必须有唯一合法状态");
    instructionStatuses.set(line.documentId, line.instructionStatus);
    const item = items.get(line.planItemId);
    if (!item || item.item.planVersionId !== line.planVersionId)
      throw new DomainError("undertaking_plan_missing", "承接来源必须是指定版本中的计划项");
    if (versions.get(line.planVersionId)!.status === "draft") throw new DomainError("undertaking_draft_plan", "草稿不可承接");
    const accepted = balance(line.quantity, line.amounts, scope.currency);
    if (accepted.quantity === 0n) throw new DomainError("undertaking_zero", "承接量必须大于零");
    remaining(item.planned, accepted, "undertaking_exceeds_plan");
    const claim: Claim = { line, accepted, executed: ZERO, uses: [] };
    if (item.item.logicalItemId !== undefined) {
      const start = sequence(line.openedAt);
      const end = line.instructionStatus === "open" ? Infinity : sequence(line.endedAt);
      if (start >= end || (line.instructionStatus === "open" && line.endedAt !== undefined)
        || (endings.has(line.documentId) && endings.get(line.documentId) !== line.endedAt))
        throw new DomainError("undertaking_event_order", "同一指令的结束事实必须一致并晚于所属行的创建");
      endings.set(line.documentId, line.endedAt);
      const source = windows.get(line.planVersionId)!;
      if (start < source.start || (start >= source.end && line.transferredFrom === undefined))
        throw new DomainError("undertaking_event_order", "首次承接须在来源计划版生效时创建");
      item.claims.push(claim);
    }
    lines.set(line.lineId, claim);
  }

  const realIds = new Set(lines.keys());
  let executed = ZERO;
  for (const fact of executions) {
    checkScope(fact.scope, scope);
    ids.line(fact.lineId);
    if (scope.direction === "delivery") ids.delivery(fact.documentId);
    else ids.actualInvoice(fact.documentId);
    if (realIds.has(fact.lineId)) throw new DomainError("plan_execution_duplicate", "同一真实行只能计入一次");
    realIds.add(fact.lineId);
    const actual = balance(fact.quantity, fact.amounts, scope.currency);
    if (actual.quantity === 0n) throw new DomainError("execution_zero", "普通计划执行须有正数量；纯金额调整需另行核对");
    const seen = new Set<string>();
    let assigned = ZERO;
    // 金额适用时以真实行边界分摊；只跟踪数量时无需制造金额。
    const amounts = scope.currency !== null ? allocateSources({ quantity: fact.quantity, ...fact.amounts! }, fact.shares).allocations : null;
    for (const [i, share] of fact.shares.entries()) {
      validateSourceRef(share.source);
      if (share.source.kind !== "instructionLine" && share.source.kind !== "application")
        throw new DomainError("execution_source", "执行份额必须指向指令行或开票申请行");
      if (share.source.kind !== (scope.direction === "delivery" ? "instructionLine" : "application"))
        throw new DomainError("execution_source", "执行来源单据与计划方向不符");
      const { lineId, documentId } = share.source;
      const target = lines.get(lineId);
      if (!target || target.line.documentId !== documentId) throw new DomainError("execution_source", "执行来源与承接单据或行不匹配");
      if (seen.has(lineId)) throw new DomainError("execution_source_duplicate", "同一执行行重复分配到同一承接行");
      seen.add(lineId);
      const part = balance(share.quantity, amounts?.[i], scope.currency);
      if (part.quantity === 0n) throw new DomainError("share_quantity_zero", "普通执行份额必须有正数量");
      const origin = items.get(target.line.planItemId)!;
      if (origin.item.logicalItemId !== undefined) {
        const at = sequence(fact.at);
        if (at <= target.line.openedAt! || at >= (target.line.endedAt ?? Infinity))
          throw new DomainError("undertaking_event_order", "执行须发生在原承接创建后、结束前");
        target.uses.push({ at, part });
      }
      attributeExecution(share, part, fact.at, target.line.instructionStatus, origin, scope.currency,
        items, versions, windows);
      target.executed = add(target.executed, part);
      assigned = add(assigned, part);
    }
    if (actual.quantity !== assigned.quantity || actual.net !== assigned.net || actual.tax !== assigned.tax || actual.gross !== assigned.gross)
      throw new DomainError("execution_unallocated", "本范围的执行量和金额必须完整归属到来源");
    executed = add(executed, actual);
  }

  let openCommitted = ZERO;
  for (const { line, accepted, executed: used } of lines.values()) {
    const rest = remaining(accepted, used, "undertaking_overexecuted");
    if (rest.quantity === 0n && rest.gross !== 0n)
      throw new DomainError("execution_amount_reconciliation", "数量全部执行后仍有金额差异，需要核对");
    const item = items.get(line.planItemId)!;
    item.sourceTaken = add(item.sourceTaken, line.instructionStatus === "open" ? accepted : used);
    if (line.instructionStatus === "open") {
      item.open = add(item.open, accepted);
      openCommitted = add(openCommitted, rest);
    }
  }

  const successors = new Set<string>();
  for (const { line, accepted } of lines.values()) {
    if (line.transferredFrom === undefined) continue;
    const prior = lines.get(line.transferredFrom);
    if (!prior || prior.line.instructionStatus !== "transferred" || prior.line.endedAt !== line.openedAt
      || line.openedAt === undefined || prior.line.planItemId !== line.planItemId || prior.line.documentId === line.documentId
      || successors.has(prior.line.lineId))
      throw new DomainError("undertaking_transfer_source", "转入份额须唯一承接同一来源的转出事件");
    const rest = remaining(prior.accepted, prior.executed, "undertaking_overexecuted");
    if (rest.quantity !== accepted.quantity || rest.net !== accepted.net || rest.tax !== accepted.tax || rest.gross !== accepted.gross)
      throw new DomainError("undertaking_transfer_source", "转入数量和金额须等于原行剩余份额");
    successors.add(prior.line.lineId);
  }
  for (const { line, accepted, executed } of lines.values()) {
    if (items.get(line.planItemId)!.item.logicalItemId !== undefined && line.instructionStatus === "transferred"
      && accepted.quantity > executed.quantity && !successors.has(line.lineId))
      throw new DomainError("undertaking_transfer_source", "转出未执行余量须有同一事件创建的转入行");
  }

  let activeUnaccepted = ZERO;
  const perVersion = new Map(plans.map((p) => [p.id, { planned: ZERO, open: ZERO, legacy: ZERO, free: ZERO }]));
  const logicals = new Map<string, ItemOccupation[]>();
  const partsByItem = new Map<string, readonly PlanItemSplitPart[]>();
  for (const row of items.values()) {
    const { item, planned, open, legacy, executed } = row;
    const version = versions.get(item.planVersionId)!;
    if (item.logicalItemId !== undefined && item.dateChanges?.length) {
      const window = windows.get(version.id);
      if (!window) throw new DomainError("plan_event_order", "草稿没有已生效的改期事实");
      verifyDateChanges(row, window);
    }
    const parts = datedParts(item, executed.quantity);
    partsByItem.set(item.id, parts);
    const free = remaining(planned, row.sourceTaken, "undertaking_exceeds_plan");
    const report = perVersion.get(version.id)!;
    report.planned = add(report.planned, planned);
    if (item.logicalItemId !== undefined) {
      const key = JSON.stringify([version.seriesId, item.logicalItemId]);
      const group = logicals.get(key) ?? [];
      group.push(row);
      logicals.set(key, group);
      if (version.status !== "draft") continue; // 发布和归档按同一口径累计截至该版的事实。
    }
    report.open = add(report.open, open);
    report.legacy = add(report.legacy, legacy);
    report.free = add(report.free, free);
    if (version.status === "active") activeUnaccepted = add(activeUnaccepted, free);
  }

  for (const group of logicals.values()) {
    const seenShares = new Set<string>();
    const revisions = new Map<EffectiveVersion, ItemOccupation[]>();
    for (const row of group) {
      const { item } = row;
      const key = JSON.stringify([item.planVersionId, item.share]);
      if (seenShares.has(key)) throw new DomainError("plan_share_duplicate", "同一版本中逻辑项的份额重复");
      seenShares.add(key);
      if (item.columnBatchId !== group[0].item.columnBatchId)
        throw new DomainError("plan_logical_source", "同一逻辑项不能变更来源列批");
      const version = versions.get(item.planVersionId)!;
      if (version.status === "draft") continue;
      const rows = revisions.get(version) ?? [];
      rows.push(row);
      revisions.set(version, rows);
    }
    const inherited = new Map<number, { used: Balance; dates: PlanItemSplitPart[] }>();
    const events = claimEvents(group);
    let index = 0, open = ZERO, legacy = ZERO;
    for (const [version, rows] of [...revisions].sort(([a], [b]) => a.version - b.version)) {
      const window = windows.get(version.id)!;
      const shares = new Set(rows.map(r => r.item.share!));
      for (const share of inherited.keys())
        if (!shares.has(share)) throw new DomainError("plan_executed_share_missing", "计划须保留已有执行事实的份额");
      let capacity = ZERO;
      for (const row of rows) {
        const share = row.item.share!;
        const history = inherited.get(share) ?? { used: ZERO, dates: [] };
        const ownDates = partsByItem.get(row.item.id)!;
        checkShareCapacity(row, history.used, window.end);
        row.priorExecuted = history.used.quantity;
        if (row.item.dateChanges?.some(change => row.priorExecuted + qtyAtBase(change.afterExecuted) >= row.planned.quantity))
          throw new DomainError("plan_reschedule_boundary", "份额含继承的已执行量，改期时必须仍有待执行量");
        if (row.priorExecuted > 0n)
          partsByItem.set(row.item.id, [...history.dates, ...firstParts(ownDates, row.planned.quantity - row.priorExecuted)]);
        if (row.executed.quantity > 0n) {
          history.used = add(history.used, row.executed);
          history.dates.push(...firstParts(ownDates, row.executed.quantity));
          inherited.set(share, history);
        }
        capacity = add(capacity, row.planned);
      }
      while (index < events.length && events[index][0] < window.end) {
        const [at, change] = events[index++];
        if (at > window.start) remaining(capacity, add(open, legacy), "undertaking_exceeds_plan");
        open = remaining(add(open, change.started), change.ended, "undertaking_event_order");
        legacy = add(legacy, change.legacy);
      }
      const free = remaining(capacity, add(open, legacy), "undertaking_exceeds_plan");
      const report = perVersion.get(version.id)!;
      report.open = add(report.open, open);
      report.legacy = add(report.legacy, legacy);
      report.free = add(report.free, free);
      if (version.status === "active") activeUnaccepted = add(activeUnaccepted, free);
    }
  }
  const schedule = [...partsByItem].map(([planItemId, parts]) => ({ planItemId, parts }));
  const available = remaining(total, add(add(executed, openCommitted), activeUnaccepted), "occupation_overcommitted");
  const perPlan = plans.map((p) => {
    const row = perVersion.get(p.id)!;
    return { planVersionId: p.id, seriesId: p.seriesId, status: p.status, planned: formatQty(row.planned.quantity),
      openAccepted: formatQty(row.open.quantity), legacyExecuted: formatQty(row.legacy.quantity), unaccepted: formatQty(row.free.quantity) };
  });
  const report = { scope, confirmedQuantity: formatQty(total.quantity), executedQuantity: formatQty(executed.quantity),
    openCommittedQuantity: formatQty(openCommitted.quantity), activeUnacceptedQuantity: formatQty(activeUnaccepted.quantity),
    availableQuantity: formatQty(available.quantity), perPlan, schedule,
    amounts: scope.currency === null ? null : { confirmed: money(total), executed: money(executed), openCommitted: money(openCommitted),
      activeUnaccepted: money(activeUnaccepted), available: money(available) } };
  return { report, lines, items, versions, windows };
}

export function computeScopeOccupation(input: ScopeOccupationInput) {
  return inspectScope(input).report;
}

/** 追加未执行部分的计划日期。不会拆改实际行、承接行或发布另一份相同占用。 */
export function rescheduleUnexecuted(input: ScopeOccupationInput, planItemId: PlanItemId, newDate: string | null, effectiveAt?: number): ScopeOccupationInput {
  if (newDate !== null) calendarDate(newDate);
  const { items, versions, windows } = inspectScope(input);
  const row = items.get(planItemId);
  if (!row) throw new DomainError("plan_execution_unknown", "改期计划项不存在");
  if (versions.get(row.item.planVersionId)!.status !== "active") throw new DomainError("plan_not_active", "只可调整当前生效计划");
  if (row.priorExecuted + row.executed.quantity === row.planned.quantity) return input;
  const changes = row.item.dateChanges ?? [];
  const currentDate = changes.length ? changes[changes.length - 1].planDate : row.item.planDate;
  if (currentDate === newDate) return input;
  const change: DateChange = { afterExecuted: formatQty(row.executed.quantity), planDate: newDate };
  if (row.item.logicalItemId !== undefined) {
    const at = sequence(effectiveAt);
    eventInWindow(at, windows.get(row.item.planVersionId));
    if ((changes[changes.length - 1]?.effectiveAt ?? 0) >= at || row.events.some(e => e.at >= at))
      throw new DomainError("plan_event_order", "新改期须晚于该份额已知的执行和改期事实");
  }
  const next = { ...row.item, dateChanges: [...changes, effectiveAt === undefined ? change : { ...change, effectiveAt }] };
  return { ...input, planLines: input.planLines.map((item) => item.id === planItemId ? next : item) };
}

/** 模拟本范围中指令的关闭或转移；真实跨来源事务归执行任务。 */
export function closeInstruction(input: ScopeOccupationInput, instructionId: RequestId, closedDate: string | null, effectiveAt?: number) {
  if (closedDate !== null) calendarDate(closedDate);
  const { lines, items } = inspectScope(input);
  requestId(instructionId, input.scope.direction);
  const accepted = [...lines.values()].filter(({ line }) => line.documentId === instructionId);
  if (!accepted.length) throw new DomainError("instruction_not_found", "指令没有承接行");
  if (accepted.some(({ line }) => line.instructionStatus !== "open")) throw new DomainError("instruction_not_open", "只能关闭或转移有效承接");
  if (accepted.some(({ line }) => items.get(line.planItemId)!.item.logicalItemId !== undefined)) {
    const at = sequence(effectiveAt);
    const notEarlier = (value?: number) => value !== undefined && value >= at;
    if (input.plans.some(p => notEarlier(p.effectiveAt) || notEarlier(p.effectiveUntil))
      || input.planLines.some(p => p.dateChanges?.some(c => notEarlier(c.effectiveAt)))
      || input.executions.some(e => notEarlier(e.at)) || input.undertakings.some(u => notEarlier(u.openedAt) || notEarlier(u.endedAt)))
      throw new DomainError("plan_event_order", "新关闭或转移须晚于本范围已知的事实");
  }
  const released = accepted.map(({ line, accepted: cap, executed }) => {
    const rest = remaining(cap, executed, "undertaking_overexecuted");
    return { lineId: line.lineId, planVersionId: line.planVersionId, planItemId: line.planItemId,
      quantity: formatQty(rest.quantity), amounts: input.scope.currency === null ? null : money(rest) };
  });
  const state = { ...input, undertakings: input.undertakings.map((line) => line.documentId === instructionId ? { ...line, instructionStatus: "closed" as const, ...(effectiveAt === undefined ? {} : { endedAt: effectiveAt }) } : line) };
  return { state, released, closedDate };
}

export function transferInstruction(input: ScopeOccupationInput, from: RequestId, to: RequestId, allocateId: () => LineId, effectiveAt?: number) {
  requestId(to, input.scope.direction);
  if (from === to) throw new DomainError("instruction_transfer_self", "不能转移到原指令");
  const closed = closeInstruction(input, from, null, effectiveAt);
  const { released } = closed;
  if (input.undertakings.some((line) => line.documentId === to && line.instructionStatus !== "open"))
    throw new DomainError("instruction_transfer_target_closed", "转移目标已关闭或已转移");
  const usedIds = new Set([...input.undertakings, ...input.executions].map((line) => line.lineId));
  const moved: UndertakingLine[] = [];
  for (const rest of released) {
    if (isZeroQty(rest.quantity)) continue;
    const lineId = ids.line(allocateId());
    if (usedIds.has(lineId)) throw new DomainError("undertaking_line_duplicate", "转移承接的新行身份已被使用");
    usedIds.add(lineId);
    moved.push({ scope: input.scope, lineId, documentId: to, instructionStatus: "open", planVersionId: rest.planVersionId,
      planItemId: rest.planItemId, quantity: rest.quantity, amounts: rest.amounts ?? undefined,
      ...(effectiveAt === undefined ? {} : { openedAt: effectiveAt, transferredFrom: rest.lineId }) });
  }
  const history = closed.state.undertakings.map((line) => line.documentId === from ? { ...line, instructionStatus: "transferred" as const } : line);
  return { state: { ...input, undertakings: [...history, ...moved] }, moved };
}
