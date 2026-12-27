/**
 * 实际票据的红/蓝效果与欠开分类（纯计算）。
 * 红字行的数量效果与金额效果彼此独立：价格折让数量效果为 0，仅金额取负；
 * 实物退回（不再重复开票的退回）数量与金额都取负；二者与"退回登记"分开记录，不双重取负。
 * 数量已开完而金额存在分差时，该分差不构成新的欠开数量。
 */
import { allocateSources, distributeInteger, validateSourceLineOwnership, validateSourceRef, type DocumentLineIndex, type SourceRef } from "./allocation.ts";
import { compareDecimal, divideRoundHalfAway, parseDecimal, toScaled } from "./decimal.ts";
import { ids } from "./ids.ts";
import { byId, groupBy } from "./indexes.ts";
import {
  parseMinorUnits,
  requestLineAmountsKnown,
  validateActualInvoice,
  validateActualInvoiceLine,
  validateAllocationOwner,
  validateInvoiceAdjustment,
  validateInvoiceAllocation,
  validateInvoiceRequest,
  validateInvoiceRequestLine,
  validateInvoiceRequestSource,
  type ActualInvoice,
  type ActualInvoiceLine,
  type AllocationOwner,
  type AmountSignConvention,
  type InvoiceAdjustment,
  type InvoiceAllocation,
  type InvoiceDirection,
  type InvoiceFacts,
  type InvoiceRequest,
  type InvoiceRequestLine,
  type InvoiceRequestSource,
  type RequestLineBasis,
  type RequestStatus,
} from "./invoice-model.ts";
import { DomainError, QUANTITY_MAX_SCALE } from "./rules.ts";

export { emptyInvoiceFacts } from "./invoice-model.ts";
export type {
  ActualInvoiceLine,
  AllocationOwner,
  AmountSignConvention,
  InvoiceAdjustment,
  InvoiceAllocation,
  InvoiceDirection,
  InvoiceFacts,
  InvoiceRequest,
  InvoiceRequestLine,
  InvoiceRequestSource,
  RequestLineBasis,
  RequestPriceSnapshot,
  RequestStatus,
} from "./invoice-model.ts";

export type RedKind = "priceDiscount" | "physicalReturn";

function negate(decimal: string): string {
  const parsed = parseDecimal(decimal, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
  if (parsed.digits === "0") return "0";
  return `-${decimal}`;
}

export interface RedEffect {
  readonly quantityEffect: string;
  readonly amountEffect: string;
}

/** 归一化金额字符串："-0" → "0"。 */
function normalizeZero(value: string): string {
  return value === "-0" ? "0" : value;
}

/** 红字行效果：输入为红字行记录的数量/总额（登记为正数票面），输出对净开量/净开额的带符号效果。 */
export function redLineEffects(kind: RedKind, quantity: string, grossAmountMinor: string): RedEffect {
  if (kind !== "priceDiscount" && kind !== "physicalReturn")
    throw new DomainError("red_kind", `未知红字类型：${JSON.stringify(kind)}（仅 priceDiscount/physicalReturn）`);
  parseDecimal(quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
  if (!/^\d+$/.test(grossAmountMinor)) throw new DomainError("amount_format", "红字金额必须是非负最小单位整数字符串");
  if (kind === "priceDiscount") {
    // 价格折让：只有金额效果，数量效果恒为 0。
    return { quantityEffect: "0", amountEffect: normalizeZero(`-${grossAmountMinor}`) };
  }
  // 实物退回：数量与金额同时取负；与退回登记分开，不在这里重复扣减库存或交付事实。
  return { quantityEffect: negate(quantity), amountEffect: normalizeZero(`-${grossAmountMinor}`) };
}

export interface OutstandingInput {
  readonly expectedQuantity: string;
  readonly invoicedQuantity: string;
  readonly expectedGrossMinor: string;
  readonly invoicedGrossMinor: string;
}

export interface OutstandingResult {
  /** 欠开数量（≥0）：只有数量未开完才产生。 */
  readonly owedQuantity: string;
  /** 金额分差 = 预期总额 − 已开总额（最小单位，带符号）。 */
  readonly amountDifferenceMinor: string;
  /** true = 数量已开完、仅剩金额分差：呈现为待核对差异，不是未来欠开。 */
  readonly isAmountOnlyDifference: boolean;
}

export function classifyOutstanding(input: OutstandingInput): OutstandingResult {
  const expected = parseDecimal(input.expectedQuantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
  const invoiced = parseDecimal(input.invoicedQuantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
  const expectedGross = BigInt(input.expectedGrossMinor);
  const invoicedGross = BigInt(input.invoicedGrossMinor);
  const cmp = compareDecimal(expected, invoiced);
  const owedQty = cmp > 0 ? subtractDecimal(expected, invoiced) : "0";
  const amountDifference = (expectedGross - invoicedGross).toString();
  // 金额差异无论方向都显式呈现；只有"数量已完且金额低于预期"才标记 amount-only 欠差异（多开是超开差异，不欠开）。
  const isAmountOnly = cmp <= 0 && expectedGross > invoicedGross;
  return { owedQuantity: owedQty, amountDifferenceMinor: normalizeZero(amountDifference), isAmountOnlyDifference: isAmountOnly };
}

function subtractDecimal(a: ReturnType<typeof parseDecimal>, b: ReturnType<typeof parseDecimal>): string {
  const scale = Math.max(a.scale, b.scale);
  const va = toScaled(a);
  const vb = toScaled(b);
  const diff = va.value * 10n ** BigInt(scale - va.scale) - vb.value * 10n ** BigInt(scale - vb.scale);
  const negative = diff < 0n;
  const digits = (negative ? -diff : diff).toString();
  const whole = digits.slice(0, Math.max(0, digits.length - scale)) || "0";
  const fraction = scale === 0 ? "" : `.${digits.slice(Math.max(0, digits.length - scale)).padStart(scale, "0")}`;
  const text = (fraction === "" ? whole : `${whole}${fraction}`).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return negative && diff !== 0n ? `-${text}` : text;
}

// ============================================================================================
// Task6 开票循环（自然七实体纯领域行为）：登记/确认/来源/归属/事件/效果/剩余/共桶预算/全图验证。
// - 票据唯一性 = 明确票据号码 + 存在的票据代码规范字段组合（无 hash、无自造业务键）；
// - 票面 raw carrier + signed/magnitude 声明只在 actualLineEffects 规范一次（signed 原值保留、
//   magnitude 红票取负一次、已负红额不再取负、priceDiscount 数量效果恒 0）；异常 signed 红票
//   可登记待核对，内部归属拒绝不一致效果；实际负数不再取负；
// - 数量型申请 Q>0：E=同源实际匹配量（蓝不被后续红票倒扣、红取效果幅值）、C=有依据按来源明确关闭量、
//   E+C≤Q；剩余 N=N−roundHalfAway(N×(E+C)/Q)，T 同式，G=剩余N+T；金额分差单列不预测；
// - 金额型申请兑现/关闭只用按来源的明确金额范围事件或明确关闭剩余事件（独立处置事实，不是缓存余额）；
// - 红冲共桶 = 实际红归属幅值 + 开放红申请未执行预留（qty/net/tax/gross 四维、所有红用途共桶），
//   锚点是原蓝内部归属（blue allocation）：红申请来源与红实际归属都显式引用；
//   只有内部归属/预留需要严格预算：缺原蓝或超限真实红票仍可仅登记待核对；
// - 更正是显式命令/依据事件，保持原票唯一身份；领域验证更正后最终全图；旧值历史由宿主 audit 负责。
// ============================================================================================

export interface InvoiceLineEffect {
  readonly quantityEffect: string;
  readonly netEffect: string;
  readonly taxEffect: string;
  readonly grossEffect: string;
}

export interface ActualInvoiceEffectCarrier {
  readonly direction: InvoiceDirection;
  readonly signConvention: AmountSignConvention;
}

export interface ActualLineEffectCarrier {
  readonly redKind: RedKind | null;
  readonly quantity: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
}

/** 唯一规范效果转换（全领域只在此按 signConvention 转换一次）。
 * 红行 redKind=priceDiscount 数量效果恒 "0"（真实票面数量保留在载体上）；
 * redKind=null（未分类）仅作登记视图原样透传，settlement 选中时由归属守卫拒绝。 */
export function actualLineEffects(invoice: ActualInvoiceEffectCarrier, line: ActualLineEffectCarrier): InvoiceLineEffect {
  const quantityEffect =
    invoice.direction === "red" && line.redKind === "priceDiscount"
      ? "0" // 价格折让数量效果恒 0；真实票面数量保留在载体上
      : canonicalDecimal(invoice, line.quantity, "票面数量");
  return {
    quantityEffect,
    netEffect: canonicalMinor(invoice, line.netAmount, "票面净额"),
    taxEffect: canonicalMinor(invoice, line.taxAmount, "票面税额"),
    grossEffect: canonicalMinor(invoice, line.grossAmount, "票面总额"),
  };
}

function canonicalDecimal(invoice: ActualInvoiceEffectCarrier, value: string, field: string): string {
  if (invoice.signConvention === "magnitude") {
    const parsed = parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
    if (parsed.sign < 0 && parsed.digits !== "0")
      throw new DomainError("magnitude_negative", `${field} 幅值载体携带负数（已经负的红额不能再取负）：${value}`);
    return parsed.digits === "0" ? "0" : invoice.direction === "red" ? `-${value}` : value;
  }
  return value;
}

function canonicalMinor(invoice: ActualInvoiceEffectCarrier, value: string, field: string): string {
  if (invoice.signConvention === "magnitude") {
    const amount = parseMinorUnits(value, field);
    if (amount < 0n) throw new DomainError("magnitude_negative", `${field} 幅值载体携带负数（已经负的红额不能再取负）：${value}`);
    return (invoice.direction === "red" ? -amount : amount).toString();
  }
  return value;
}

function absBig(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function qtyScaled(value: string): bigint {
  const parsed = parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
  return BigInt(parsed.sign) * BigInt(parsed.digits) * 10n ** BigInt(QUANTITY_MAX_SCALE - parsed.scale);
}

function qtyText(value: bigint): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  const whole = digits.slice(0, Math.max(0, digits.length - QUANTITY_MAX_SCALE)) || "0";
  const fraction = `.${digits.slice(Math.max(0, digits.length - QUANTITY_MAX_SCALE)).padStart(QUANTITY_MAX_SCALE, "0")}`;
  const text = `${whole}${fraction}`.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return negative && value !== 0n ? `-${text}` : text;
}

interface Dim4 {
  readonly quantity: bigint;
  readonly net: bigint;
  readonly tax: bigint;
  readonly gross: bigint;
}

const ZERO_DIM: Dim4 = { quantity: 0n, net: 0n, tax: 0n, gross: 0n };
const RED_SCOPE_DIMENSIONS = [["projectId", "项目"], ["packageId", "包件"], ["obligationId", "商业义务"]] as const;

function addDim(a: Dim4, b: Dim4): Dim4 {
  return { quantity: a.quantity + b.quantity, net: a.net + b.net, tax: a.tax + b.tax, gross: a.gross + b.gross };
}

/** 归属有效文档：外部 documents（application/delivery/instruction 等宿主侧真实单据）
 * + 由当前事实集内票据现势派生的 invoice 条目（票据行集合是唯一权威：更正换行后旧快照不得残留/遮蔽）。 */
export function effectiveDocuments(facts: InvoiceFacts): DocumentLineIndex[] {
  const merged = new Map<string, DocumentLineIndex>();
  for (const document of facts.documents) {
    if (document.kind === "invoice") continue; // 忽略调用方携带的 invoice 快照，一律以当前事实派生
    merged.set(`${document.kind}|${document.documentId}`, document);
  }
  for (const invoice of facts.invoices) merged.set(`invoice|${invoice.id}`, { kind: "invoice", documentId: invoice.id, lineIds: invoice.lineIds });
  return [...merged.values()];
}

function requestOf(facts: InvoiceFacts, id: string): InvoiceRequest | undefined {
  return facts.requests.find((candidate) => candidate.id === id);
}

function requestLineOf(facts: InvoiceFacts, id: string): InvoiceRequestLine | undefined {
  return facts.requestLines.find((candidate) => candidate.id === id);
}

function invoiceOf(facts: InvoiceFacts, id: string): ActualInvoice | undefined {
  return facts.invoices.find((candidate) => candidate.id === id);
}

function sourcesOfLine(facts: InvoiceFacts, lineId: string): InvoiceRequestSource[] {
  return facts.requestSources.filter((candidate) => candidate.requestLineId === lineId);
}

/** 同源实际匹配量 E（幅值）：蓝不被后续红票倒扣、红取效果幅值。 */
function allocationBoundToSource(allocation: InvoiceAllocation, sourceId: string): boolean {
  return allocation.owner.kind === "requestSource" && allocation.owner.requestSourceId === sourceId;
}

function executedQuantityOfSource(facts: InvoiceFacts, source: InvoiceRequestSource): bigint {
  const line = requestLineOf(facts, source.requestLineId);
  if (!line) throw new DomainError("reference_broken", `申请来源 ${source.id} 引用的申请行不存在`);
  const request = requestOf(facts, line.requestId);
  if (!request) throw new DomainError("reference_broken", `申请行 ${line.id} 引用的申请不存在`);
  let total = 0n;
  for (const allocation of facts.allocations) {
    if (!allocationBoundToSource(allocation, source.id)) continue;
    const invoice = invoiceOf(facts, allocation.invoiceId);
    if (invoice?.direction !== request.direction) continue;
    const quantity = qtyScaled(allocation.quantityEffect);
    if (request.direction === "blue" && quantity < 0n)
      throw new DomainError("request_quantity_direction", "蓝申请不能以负向实际数量结清");
    total += request.direction === "red" ? absBig(quantity) : quantity;
  }
  return total;
}

function executedQuantityOfLine(facts: InvoiceFacts, line: InvoiceRequestLine): bigint {
  return sourcesOfLine(facts, line.id).reduce((acc, source) => acc + executedQuantityOfSource(facts, source), 0n);
}

/** 同源实际归属金额：蓝保留 signed，红对合法效果取幅值；仅供差额单列。 */
function executedAmountsOfLine(facts: InvoiceFacts, line: InvoiceRequestLine): { net: bigint; tax: bigint; gross: bigint } {
  const request = requestOf(facts, line.requestId);
  let net = 0n;
  let tax = 0n;
  let gross = 0n;
  for (const source of sourcesOfLine(facts, line.id)) {
    for (const allocation of facts.allocations) {
      if (!allocationBoundToSource(allocation, source.id)) continue;
      const invoice = invoiceOf(facts, allocation.invoiceId);
      if (!request || !invoice || invoice.direction !== request.direction) continue;
      const amount = (value: string): bigint => request.direction === "red" ? absBig(BigInt(value)) : BigInt(value);
      net += amount(allocation.netAmount);
      tax += amount(allocation.taxAmount);
      gross += amount(allocation.grossAmount);
    }
  }
  return { net, tax, gross };
}

function closuresOfSource(facts: InvoiceFacts, sourceId: string): { closedQuantity: bigint; closedNet: bigint; closedTax: bigint; closedGross: bigint; closeRemainingCount: number } {
  // 关闭是不可变当时范围：closeRemaining 的四范围在事件时捕获，不再随 E 浮动派生。
  let closedQuantity = 0n;
  let closedNet = 0n;
  let closedTax = 0n;
  let closedGross = 0n;
  let closeRemainingCount = 0;
  for (const adjustment of facts.adjustments) {
    if (adjustment.type === "closeQuantity" && adjustment.requestSourceId === sourceId) closedQuantity += qtyScaled(adjustment.quantity);
    else if (adjustment.type === "closeRemaining" && adjustment.requestSourceId === sourceId) {
      closeRemainingCount += 1;
      closedQuantity += qtyScaled(adjustment.quantity);
      closedNet += BigInt(adjustment.netAmount);
      closedTax += BigInt(adjustment.taxAmount);
      closedGross += BigInt(adjustment.grossAmount);
    }
  }
  return { closedQuantity, closedNet, closedTax, closedGross, closeRemainingCount };
}

/** 来源级有效关闭量 C（不可变事实之和；不随后续 E 重算、不释放已执行历史）。 */
function effectiveClosedOfSource(facts: InvoiceFacts, source: InvoiceRequestSource): bigint {
  return closuresOfSource(facts, source.id).closedQuantity;
}

function fulfillmentsOfSource(facts: InvoiceFacts, sourceId: string): { net: bigint; tax: bigint; gross: bigint } {
  let net = 0n;
  let tax = 0n;
  let gross = 0n;
  for (const adjustment of facts.adjustments) {
    if (adjustment.type !== "fulfillAmount" || adjustment.requestSourceId !== sourceId) continue;
    net += BigInt(adjustment.netAmount);
    tax += BigInt(adjustment.taxAmount);
    gross += BigInt(adjustment.grossAmount);
  }
  return { net, tax, gross };
}

function requireNonEmptyId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new DomainError("fact_id_format", `${field} 必须是非空字符串`);
  return value;
}

/** 可空 typed ID：null/缺省保留为 null，非空时经 ids.* 规范化（typed FK 不接受裸字符串）。 */
function optId<T extends string>(value: string | null | undefined, validate: (value: string) => T): T | null {
  return value === undefined || value === null ? null : validate(value);
}

function assertUniqueLineIds(facts: InvoiceFacts, idsToAdd: readonly string[]): void {
  const seen = new Set<string>();
  for (const existing of [...facts.requestLines, ...facts.invoiceLines]) seen.add(existing.id);
  for (const id of idsToAdd) {
    if (seen.has(id)) throw new DomainError("line_id_duplicate", `行 id 已存在：${id}`);
    seen.add(id);
  }
}

function assertContiguousOrders(lines: readonly { order: number }[]): void {
  const orders = new Set(lines.map((line) => line.order));
  if (orders.size !== lines.length || lines.some((_, index) => !orders.has(index + 1)))
    throw new DomainError("line_order", "行 order 必须连续覆盖 1..n");
}

// ============================== 申请（通知）登记与确认 ==============================

export interface InvoiceRequestLineInput extends Omit<InvoiceRequestLine, "requestId"> {}

export interface InvoiceRequestRegistration {
  readonly id: string;
  readonly direction: InvoiceDirection;
  readonly requestNo: string;
  readonly date: string;
  readonly currency: string;
  readonly projectId?: string | null;
  readonly packageId?: string | null;
  readonly agreementId?: string | null;
  readonly customerCode?: string | null;
  /** draft=数量已知金额未知；confirmed=金额齐全。closed/cancelled 只经显式事件进入。 */
  readonly status: "draft" | "confirmed";
  readonly lines: readonly InvoiceRequestLineInput[];
}

export function registerInvoiceRequest(facts: InvoiceFacts, input: InvoiceRequestRegistration): InvoiceFacts {
  if (facts.requests.some((candidate) => candidate.id === input.id))
    throw new DomainError("request_id_duplicate", `申请 id 已存在：${input.id}`);
  if (input.lines.length === 0) throw new DomainError("request_lines_empty", "开票申请至少包含一行");
  const request: InvoiceRequest = {
    id: input.id,
    kind: "invoiceRequest",
    direction: input.direction,
    requestNo: input.requestNo,
    date: input.date,
    currency: input.currency,
    projectId: input.projectId === undefined || input.projectId === null ? null : ids.project(input.projectId),
    packageId: input.packageId === undefined || input.packageId === null ? null : ids.package(input.packageId),
    agreementId: input.agreementId === undefined || input.agreementId === null ? null : ids.agreement(input.agreementId),
    customerCode: input.customerCode ?? null,
    status: input.status,
    lineIds: input.lines.map((line) => ids.line(line.id)),
  };
  validateInvoiceRequest(request);
  const lines: InvoiceRequestLine[] = input.lines.map((line): InvoiceRequestLine => ({ ...line, requestId: request.id }));
  assertUniqueLineIds(facts, lines.map((line) => line.id));
  assertContiguousOrders(lines);
  for (const line of lines) {
    if (line.currency !== request.currency)
      throw new DomainError("currency_mixed", `申请行 ${line.id} 币种与申请头不一致：${line.currency} vs ${request.currency}`);
    validateInvoiceRequestLine(line);
    const known = requestLineAmountsKnown(line);
    if (request.status === "draft" && known)
      throw new DomainError("request_status_amounts", "draft 申请行金额必须全 null（数量已知、金额未知）");
    if (request.status === "confirmed" && !known)
      throw new DomainError("request_status_amounts", "confirmed 申请行金额三项必须齐全（先登记 draft 再经确认事件补齐）");
  }
  return { ...facts, requests: [...facts.requests, request], requestLines: [...facts.requestLines, ...lines] };
}

/** draft → confirmed：为每一行补齐金额事实（事件只存依据/目标；金额落在行实体，旧值历史由宿主 audit 负责）。 */
export function confirmRequest(
  facts: InvoiceFacts,
  input: {
    readonly id: string;
    readonly requestId: string;
    readonly evidence: string;
    readonly date?: string | null;
    readonly lineAmounts: ReadonlyArray<{ readonly lineId: string; readonly netAmount: string; readonly taxAmount: string; readonly grossAmount: string }>;
  },
): InvoiceFacts {
  const request = requestOf(facts, input.requestId);
  if (!request) throw new DomainError("request_missing", `申请不存在：${input.requestId}`);
  if (request.status !== "draft") throw new DomainError("request_status", `申请状态为 ${request.status}，只有 draft 可确认`);
  if (facts.adjustments.some((adjustment) => adjustment.id === input.id))
    throw new DomainError("adjustment_id_duplicate", `处置事件 id 已存在：${input.id}`);
  const lines = facts.requestLines.filter((line) => line.requestId === request.id);
  const byId = new Map(input.lineAmounts.map((entry) => [entry.lineId, entry]));
  if (input.lineAmounts.length !== lines.length || lines.some((line) => !byId.has(line.id)))
    throw new DomainError("request_confirm_coverage", "确认事件必须为申请的每一行恰好补齐一份金额");
  const nextLines = facts.requestLines.map((line): InvoiceRequestLine => {
    const entry = byId.get(line.id);
    if (!entry) return line;
    if (requestLineAmountsKnown(line))
      throw new DomainError("request_status_amounts", `申请行 ${line.id} 已有金额；仅金额全 null 的 draft 行可补齐`);
    const updated: InvoiceRequestLine = {
      ...line,
      // 金额型正式行数量按类型定式归一为显式 "0"（basis 已区分类型；不引入第二数值字段，不猜实际票面数量）。
      quantity: line.basis === "amount" && line.quantity === null ? "0" : line.quantity,
      expectedNetAmount: entry.netAmount,
      expectedTaxAmount: entry.taxAmount,
      expectedGrossAmount: entry.grossAmount,
    };
    validateInvoiceRequestLine(updated);
    return updated;
  });
  const event: InvoiceAdjustment = { id: input.id, type: "confirmRequest", requestId: request.id, evidence: input.evidence, date: input.date ?? null };
  validateInvoiceAdjustment(event);
  return {
    ...facts,
    requests: facts.requests.map((candidate) => (candidate.id === request.id ? { ...candidate, status: "confirmed" } : candidate)),
    requestLines: nextLines,
    adjustments: [...facts.adjustments, event],
  };
}

// ============================== 实际票据登记 ==============================

export interface ActualInvoiceLineInput extends Omit<ActualInvoiceLine, "invoiceId"> {}

export interface ActualInvoiceRegistration {
  readonly id: string;
  readonly direction: InvoiceDirection;
  readonly invoiceNo: string;
  readonly invoiceCode?: string | null;
  readonly date: string;
  readonly currency: string;
  readonly signConvention: AmountSignConvention;
  readonly originalInvoiceId?: string | null;
  readonly agreementId?: string | null;
  readonly packageId?: string | null;
  readonly lines: readonly ActualInvoiceLineInput[];
}

/** 和全图校验相同的代码、号码组合，仅用于查重，不能据此推断业务归属。 */
export function invoiceIdentityKey(invoiceCode: string | null, invoiceNo: string): string {
  return JSON.stringify([invoiceCode, invoiceNo]);
}

function sameInvoiceIdentity(
  left: Pick<ActualInvoice, "invoiceCode" | "invoiceNo">,
  right: { readonly invoiceCode?: string | null; readonly invoiceNo: string },
): boolean {
  return (left.invoiceCode ?? null) === (right.invoiceCode ?? null) && left.invoiceNo === right.invoiceNo;
}

/** 登记实际票据（蓝/红）：只做结构/唯一性/谱系校验，不做预算与归属约束——
 * 无申请/无原蓝/未映射/异常 signed 红票仍可唯一登记待核对，不造通知/项目/物料。 */
export function registerActualInvoice(facts: InvoiceFacts, input: ActualInvoiceRegistration): InvoiceFacts {
  if (facts.invoices.some((candidate) => candidate.id === input.id))
    throw new DomainError("invoice_id_duplicate", `票据 id 已存在：${input.id}`);
  if (input.lines.length === 0) throw new DomainError("invoice_lines_empty", "实际票据至少包含一行");
  if (facts.invoices.some((candidate) => sameInvoiceIdentity(candidate, input)))
    throw new DomainError("invoice_duplicate_identity", `票据号码+代码组合已存在：${JSON.stringify([input.invoiceCode ?? null, input.invoiceNo])}`);
  const invoice: ActualInvoice = {
    id: ids.actualInvoice(input.id),
    kind: "actualInvoice",
    direction: input.direction,
    invoiceNo: input.invoiceNo,
    invoiceCode: input.invoiceCode ?? null,
    date: input.date,
    currency: input.currency,
    signConvention: input.signConvention,
    originalInvoiceId: input.originalInvoiceId === undefined || input.originalInvoiceId === null ? null : ids.actualInvoice(input.originalInvoiceId),
    agreementId: input.agreementId === undefined || input.agreementId === null ? null : ids.agreement(input.agreementId),
    packageId: input.packageId === undefined || input.packageId === null ? null : ids.package(input.packageId),
    lineIds: input.lines.map((line) => ids.line(line.id)),
  };
  validateActualInvoice(invoice);
  if (invoice.direction === "red" && invoice.originalInvoiceId !== null) {
    const original = invoiceOf(facts, invoice.originalInvoiceId);
    if (!original) throw new DomainError("invoice_original_missing", `红票引用的原蓝不存在：${invoice.originalInvoiceId}`);
    if (original.direction !== "blue") throw new DomainError("invoice_original_not_blue", `红票引用的原蓝必须是蓝票：${invoice.originalInvoiceId}`);
  }
  const lines: ActualInvoiceLine[] = input.lines.map((line): ActualInvoiceLine => ({ ...line, invoiceId: invoice.id }));
  assertUniqueLineIds(facts, lines.map((line) => line.id));
  assertContiguousOrders(lines);
  for (const line of lines) validateActualInvoiceLine(line, invoice);
  // 不写 documents：票据行归属闭合一律由 effectiveDocuments 从当前事实派生（无第二快照索引）。
  return { ...facts, invoices: [...facts.invoices, invoice], invoiceLines: [...facts.invoiceLines, ...lines] };
}

// ============================== 申请来源分配（request_sources） ==============================

export interface RequestSourceShare {
  readonly id: string;
  /** 蓝申请来源：真实申请/交付/指令/票据行、计划项、列批、商业义务（typed 联合，保留源结构）。 */
  readonly source?: SourceRef;
  /** 红申请来源：被冲原蓝内部归属（blue allocation）引用，共桶上限锚点。 */
  readonly blueAllocationId?: string;
  readonly quantity?: string;
  readonly weight?: number;
  /** 逐来源归属快照与真实关系（可省略=null；kind=obligation/planItem 时必填且与 SourceRef 一致）。 */
  readonly projectId?: string | null;
  readonly packageId?: string | null;
  readonly agreementId?: string | null;
  readonly obligationId?: string | null;
  readonly planVersionId?: string | null;
  readonly planItemId?: string | null;
}

/** 原蓝归属解析：存在、属于蓝票行，且行属于该票据。 */
function blueAllocationOf(facts: InvoiceFacts, allocationId: string): { allocation: InvoiceAllocation; invoice: ActualInvoice; line: ActualInvoiceLine } | undefined {
  const allocation = facts.allocations.find((candidate) => candidate.id === allocationId);
  if (!allocation || allocation.originalBlueAllocationId !== null) return undefined;
  const invoice = invoiceOf(facts, allocation.invoiceId);
  if (!invoice || invoice.direction !== "blue") return undefined;
  const line = facts.invoiceLines.find((candidate) => candidate.id === allocation.lineId && candidate.invoiceId === invoice.id);
  if (!line) return undefined;
  return { allocation, invoice, line };
}

export function allocateRequestSources(
  facts: InvoiceFacts,
  input: { readonly requestId: string; readonly lineId: string; readonly shares: readonly RequestSourceShare[] },
): { readonly facts: InvoiceFacts; readonly sources: readonly InvoiceRequestSource[] } {
  const request = requestOf(facts, input.requestId);
  if (!request) throw new DomainError("request_missing", `申请不存在：${input.requestId}`);
  if (request.status !== "confirmed")
    throw new DomainError("request_not_confirmed", `申请状态为 ${request.status}；draft 先经确认事件补齐金额，closed/cancelled 不接受来源分配`);
  const line = requestLineOf(facts, input.lineId);
  if (!line) throw new DomainError("line_missing", `申请行不存在：${input.lineId}`);
  if (line.requestId !== request.id) throw new DomainError("request_line_not_in_request", `申请行 ${line.id} 不属于申请 ${request.id}`);
  if (!requestLineAmountsKnown(line))
    throw new DomainError("request_amount_missing", "申请行金额未知（draft）：先确认金额事实再来源分配；null 不当作 0");
  if (facts.requestSources.some((candidate) => candidate.requestLineId === line.id))
    throw new DomainError("request_source_exists", `申请行 ${line.id} 已有来源分配；更正需走显式依据事件`);
  if (input.shares.length === 0) throw new DomainError("request_source_shares_empty", "来源分配至少需要一份 share");

  const seenIds = new Set<string>();
  const anchors = new Map<string, InvoiceAllocation>();
  const documents = effectiveDocuments(facts);
  for (const share of input.shares) {
    requireNonEmptyId(share.id, "来源 share id");
    if (seenIds.has(share.id) || facts.requestSources.some((candidate) => candidate.id === share.id))
      throw new DomainError("request_source_id_duplicate", `来源 id 重复或已存在：${share.id}`);
    seenIds.add(share.id);
    if (request.direction === "red") {
      if (share.source !== undefined || share.blueAllocationId === undefined)
        throw new DomainError("red_request_source", "红申请来源必须显式引用原蓝内部归属（blueAllocationId），不用模糊 SourceRef");
      requireNonEmptyId(share.blueAllocationId, "blueAllocationId");
      if (anchors.has(share.blueAllocationId))
        throw new DomainError("request_source_duplicate", `同一次分配内原蓝归属引用重复：${share.blueAllocationId}`);
      const anchor = assertBlueAnchor(facts, share.blueAllocationId);
      anchors.set(share.blueAllocationId, anchor.allocation);
      for (const [field, label] of RED_SCOPE_DIMENSIONS) {
        const known = anchor.allocation[field];
        if (known !== null && share[field] != null && share[field] !== known)
          throw new DomainError("red_request_anchor_scope_mismatch", `红字申请来源的${label}与当前原蓝归属不一致，请重新选择原蓝归属。`);
      }
      if (anchor.invoice.currency !== request.currency)
        throw new DomainError("currency_mixed", `红申请与原蓝币种不一致：${request.currency} vs ${anchor.invoice.currency}`);
      if (request.agreementId !== null && anchor.invoice.agreementId !== null && request.agreementId !== anchor.invoice.agreementId)
        throw new DomainError("red_contract_mismatch", "红申请来源与申请不同合同（同合同约束）");
      assertInvoiceContracts(facts, anchor.invoice, [request.agreementId, share.agreementId ?? null]);
      if (line.basis === "quantity") assertQuantityMatch(facts, line.materialId, line.materialUnit, [anchor.line]);
    } else {
      if (share.blueAllocationId !== undefined || share.source === undefined)
        throw new DomainError("request_source_ref", "蓝申请来源必须是 typed SourceRef（真实申请/交付/票据/指令行、计划项、列批、商业义务）");
      validateSourceRef(share.source);
      if (["delivery", "application", "invoice", "instructionLine"].includes(share.source.kind))
        validateSourceLineOwnership(share.source, documents);
    }
  }

  const sources: InvoiceRequestSource[] = [];
  if (request.direction === "blue") {
    // 蓝申请：复用 allocateSources 守恒分摊（数量权重/零数量显式权重），要求全额覆盖。
    if (line.basis === "quantity" && input.shares.some((share) => share.quantity === undefined))
      throw new DomainError("share_quantity_required", "数量型申请行的来源份额必须提供数量");
    const result = allocateSources(
      {
        quantity: line.basis === "quantity" ? (line.quantity ?? "0") : "0",
        netAmount: line.expectedNetAmount as string,
        taxAmount: line.expectedTaxAmount as string,
        grossAmount: line.expectedGrossAmount as string,
      },
      input.shares.map((share) =>
        line.basis === "quantity"
          ? { source: share.source as SourceRef, quantity: share.quantity as string }
          : { source: share.source as SourceRef, quantity: "0", weight: share.weight },
      ),
    );
    const unallocated = result.unallocated;
    const residualZero =
      parseDecimal(unallocated.quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true }).digits === "0" &&
      BigInt(unallocated.netAmount) === 0n &&
      BigInt(unallocated.taxAmount) === 0n &&
      BigInt(unallocated.grossAmount) === 0n;
    if (!residualZero)
      throw new DomainError("request_source_coverage", "申请行来源必须全额覆盖（数量与金额守恒）；缺额/超额请调整申请或来源份额");
    sources.push(
      ...result.allocations.map((allocation, index): InvoiceRequestSource => ({
        id: input.shares[index].id,
        requestLineId: line.id,
        source: input.shares[index].source as SourceRef,
        originalBlueAllocationId: null,
        quantity: allocation.quantity,
        netAmount: allocation.netAmount,
        taxAmount: allocation.taxAmount,
        grossAmount: allocation.grossAmount,
        projectId: optId(input.shares[index].projectId, ids.project),
        packageId: optId(input.shares[index].packageId, ids.package),
        agreementId: optId(input.shares[index].agreementId, ids.agreement),
        obligationId: optId(input.shares[index].obligationId, ids.obligation),
        planVersionId: optId(input.shares[index].planVersionId, ids.planVersion),
        planItemId: optId(input.shares[index].planItemId, ids.planItem),
      })),
    );
  } else {
    // 红申请：来源是原蓝归属；数量型份额必须恰好全额覆盖，金额型用显式权重全额分摊（复用 distributeInteger）。
    let weights: bigint[];
    if (line.basis === "quantity") {
      const total = qtyScaled(line.quantity as string);
      weights = input.shares.map((share) => {
        if (share.quantity === undefined) throw new DomainError("share_quantity_required", "数量型申请行的来源份额必须提供数量");
        const value = qtyScaled(share.quantity);
        if (value === 0n) throw new DomainError("share_quantity_zero", "零数量份额没有归属意义");
        if (value < 0n) throw new DomainError("share_sign", "红申请（Q>0）来源份额数量必须为正幅值");
        return value;
      });
      if (weights.reduce((a, b) => a + b, 0n) !== total)
        throw new DomainError("request_source_coverage", "红申请来源数量必须恰好全额覆盖申请量（无欠量/无超额）");
    } else {
      weights = input.shares.map((share) => {
        if (share.weight === undefined || !Number.isInteger(share.weight) || share.weight <= 0)
          throw new DomainError("share_weight_required", "金额型申请来源必须提供显式正整数权重（不造数量、不除零）");
        return BigInt(share.weight);
      });
    }
    const weightSum = weights.reduce((a, b) => a + b, 0n);
    if (weightSum === 0n) throw new DomainError("allocation_weight_zero", "权重总和不能为 0");
    const netParts = distributeInteger(BigInt(line.expectedNetAmount as string), weights);
    const taxParts = distributeInteger(BigInt(line.expectedTaxAmount as string), weights);
    sources.push(
      ...input.shares.map((share, index): InvoiceRequestSource => {
        const anchor = anchors.get(share.blueAllocationId!)!;
        return {
          id: share.id,
          requestLineId: line.id,
          source: null,
          originalBlueAllocationId: anchor.id,
          quantity: line.basis === "quantity" ? (share.quantity as string) : "0",
          netAmount: netParts[index].toString(),
          taxAmount: taxParts[index].toString(),
          grossAmount: (netParts[index] + taxParts[index]).toString(),
          projectId: anchor.projectId ?? optId(share.projectId, ids.project),
          packageId: anchor.packageId ?? optId(share.packageId, ids.package),
          agreementId: optId(share.agreementId, ids.agreement),
          obligationId: anchor.obligationId ?? optId(share.obligationId, ids.obligation),
          planVersionId: optId(share.planVersionId, ids.planVersion),
          planItemId: optId(share.planItemId, ids.planItem),
        };
      }),
    );
  }
  const next: InvoiceFacts = { ...facts, requestSources: [...facts.requestSources, ...sources] };
  for (const source of sources) validateInvoiceRequestSource(source, line.basis, request.agreementId);
  // 红申请预留也受限：即使尚无任何实际归属，也对全部锚点做共桶预算（异常 raw 原票登记豁免不扩及申请预留）。
  for (const anchorId of anchors.keys()) assertRedBudgetBucket(next, anchorId);
  return { facts: next, sources };
}

// ============================== 实际行内部归属（invoice_allocations）与红冲共桶 ==============================

export interface InvoiceAllocationShare {
  readonly id: string;
  readonly owner: AllocationOwner;
  /** 红票归属必填：消耗的原蓝内部归属（共桶上限锚点）；蓝票必须缺省。 */
  readonly originalBlueAllocationId?: string;
  /** 数量效果非 0 的行：按数量份额（与行效果同向 signed）。 */
  readonly quantity?: string;
  /** 零数量效果行（priceDiscount/纯金额）：明确 covered 金额（同向，部分分摊不强制分完）。 */
  readonly netAmount?: string;
  readonly taxAmount?: string;
  readonly grossAmount?: string;
  /** 逐归属快照与真实关系（可省略=null）。 */
  readonly projectId?: string | null;
  readonly packageId?: string | null;
  readonly agreementId?: string | null;
  readonly obligationId?: string | null;
  /** requestSource owner 缺省自动派生；显式值必须同源，其它 owner 只能为 null。 */
  readonly applicationSourceId?: string | null;
}

function allocationRelationFields(share: InvoiceAllocationShare): Pick<InvoiceAllocation, "projectId" | "packageId" | "agreementId" | "obligationId" | "applicationSourceId"> {
  return {
    projectId: optId(share.projectId, ids.project),
    packageId: optId(share.packageId, ids.package),
    agreementId: optId(share.agreementId, ids.agreement),
    obligationId: optId(share.obligationId, ids.obligation),
    applicationSourceId: share.owner.kind === "requestSource" ? share.owner.requestSourceId : null,
  };
}

function assertAllocationRelations(share: InvoiceAllocationShare): void {
  const sourceId = share.owner.kind === "requestSource" ? share.owner.requestSourceId : null;
  if (share.applicationSourceId !== undefined && share.applicationSourceId !== sourceId)
    throw new DomainError("allocation_source_mismatch", "applicationSourceId 只能从 requestSource owner 派生；其它 owner 必须为 null");
}

export interface InvoiceLineAttribution {
  readonly facts: InvoiceFacts;
  readonly allocations: readonly InvoiceAllocation[];
  readonly remaining: { readonly quantityEffect: string; readonly netAmount: string; readonly taxAmount: string; readonly grossAmount: string };
}

/** 红票行效果一致性（settlement 选中前置）：redKind 未分类（null/未知）必须拒绝、不能当 skip；
 * signed 效果金额非正、实物退回数量非正；否则仅登记待核对，拒绝内部归属。 */
function assertRedEffectsAttributable(invoice: ActualInvoice, line: ActualInvoiceLine): void {
  if (invoice.direction !== "red") return;
  if (line.redKind !== "priceDiscount" && line.redKind !== "physicalReturn")
    throw new DomainError("red_kind_required", "红票行未分类（redKind null/未知）：settlement 选中后必须拒绝，不能当 skip；仅登记待核对");
  const effect = actualLineEffects(invoice, line);
  const net = BigInt(effect.netEffect);
  const tax = BigInt(effect.taxEffect);
  const gross = BigInt(effect.grossEffect);
  if (net > 0n || tax > 0n || gross > 0n)
    throw new DomainError("red_effect_inconsistent", "红票行 signed 效果金额必须非正；异常 signed 红票仅登记待核对，不做内部归属");
  if (line.redKind === "physicalReturn" && qtyScaled(effect.quantityEffect) > 0n)
    throw new DomainError("red_effect_inconsistent", "红票实物退回数量效果必须非正；异常票面仅登记待核对");
}

function assertInvoiceContracts(facts: InvoiceFacts, invoice: ActualInvoice, additional: readonly (string | null)[]): void {
  const known = new Set<string>();
  const remember = (value: string | null | undefined): void => { if (value != null) known.add(value); };
  const rememberAllocation = (allocation: InvoiceAllocation): void => {
    remember(allocation.agreementId);
    if (allocation.owner.kind === "requestSource") {
      const sourceId = allocation.owner.requestSourceId;
      const source = facts.requestSources.find((source) => source.id === sourceId);
      const line = source ? requestLineOf(facts, source.requestLineId) : undefined;
      remember(source?.agreementId);
      remember(line ? requestOf(facts, line.requestId)?.agreementId : null);
    }
  };
  remember(invoice.agreementId);
  for (const value of additional) remember(value);
  for (const allocation of facts.allocations) {
    if (allocation.invoiceId !== invoice.id) continue;
    rememberAllocation(allocation);
    if (allocation.originalBlueAllocationId !== null) {
      const anchor = blueAllocationOf(facts, allocation.originalBlueAllocationId);
      if (anchor) rememberAllocation(anchor.allocation);
      remember(anchor?.invoice.agreementId);
    }
  }
  if (known.size > 1)
    throw new DomainError("allocation_contract_mismatch", "同一实际票据的明确合同归属不能冲突");
}

function assertQuantityMatch(facts: InvoiceFacts, materialId: string | null, unit: string | null, actualLines: readonly ActualInvoiceLine[]): void {
  const known = new Set<string>();
  if (materialId !== null) known.add(materialId);
  for (const actualLine of actualLines) {
    if (unit === null || actualLine.faceUnit !== unit)
      throw new DomainError("allocation_unit_mismatch", "数量执行单位必须明确一致，不能猜测换算或别名");
    if (actualLine.materialId !== null) known.add(actualLine.materialId);
    for (const allocation of facts.allocations) {
      if (allocation.lineId !== actualLine.id || allocation.invoiceId !== actualLine.invoiceId || allocation.owner.kind !== "requestSource") continue;
      const sourceId = allocation.owner.requestSourceId;
      const source = facts.requestSources.find((source) => source.id === sourceId);
      const line = source ? requestLineOf(facts, source.requestLineId) : undefined;
      if (line?.basis !== "quantity") continue;
      if (line.materialUnit !== unit)
        throw new DomainError("allocation_unit_mismatch", "同一实际行的明确数量归属单位不能冲突");
      if (line.materialId !== null) known.add(line.materialId);
    }
  }
  if (known.size > 1)
    throw new DomainError("allocation_material_mismatch", "数量执行的已知物料必须一致");
}

/** requestSource owner 关系闭合；同合同跨包件合法，不猜物料/单位换算。 */
function requestSourceOwnerBinding(
  facts: InvoiceFacts,
  invoice: ActualInvoice,
  owner: AllocationOwner & { kind: "requestSource" },
  actualLine: ActualInvoiceLine,
): { request: InvoiceRequest; source: InvoiceRequestSource; line: InvoiceRequestLine } {
  const request = requestOf(facts, owner.requestId);
  if (!request) throw new DomainError("owner_request_missing", `归属引用的申请不存在：${owner.requestId}`);
  const source = facts.requestSources.find((candidate) => candidate.id === owner.requestSourceId);
  if (!source) throw new DomainError("owner_request_source_missing", `归属引用的申请来源不存在：${owner.requestSourceId}`);
  const line = requestLineOf(facts, source.requestLineId);
  if (!line) throw new DomainError("reference_broken", `申请来源 ${source.id} 引用的申请行不存在`);
  if (line.requestId !== request.id) throw new DomainError("owner_request_source_mismatch", `申请来源 ${source.id} 不属于申请 ${request.id}`);
  if (line.currency !== invoice.currency)
    throw new DomainError("currency_mixed", `申请行 ${line.id} 币种与票据不一致：${line.currency} vs ${invoice.currency}`);
  if (request.direction !== invoice.direction)
    throw new DomainError("owner_direction_mismatch", "归属的申请方向必须与票据方向一致（蓝执行蓝申请、红执行红申请）");
  assertInvoiceContracts(facts, invoice, [request.agreementId, source.agreementId]);
  if (line.basis === "quantity") {
    const anchor = source.originalBlueAllocationId === null ? null : assertBlueAnchor(facts, source.originalBlueAllocationId);
    assertQuantityMatch(facts, line.materialId, line.materialUnit, anchor ? [actualLine, anchor.line] : [actualLine]);
  }
  return { request, source, line };
}

function quantityRemainingRange(source: InvoiceRequestSource, remaining: bigint): Dim4 {
  const total = qtyScaled(source.quantity);
  if (total <= 0n) throw new DomainError("source_quantity_basis", "数量型来源必须 Q>0");
  if (remaining < 0n || remaining > total)
    throw new DomainError("closure_exceeds_remaining", "明确剩余数量超出来源范围");
  const net = BigInt(source.netAmount) - divideRoundHalfAway(BigInt(source.netAmount) * (total - remaining), total);
  const tax = BigInt(source.taxAmount) - divideRoundHalfAway(BigInt(source.taxAmount) * (total - remaining), total);
  return { quantity: remaining, net, tax, gross: net + tax };
}

function redSourceReservation(
  facts: InvoiceFacts,
  line: InvoiceRequestLine,
  source: InvoiceRequestSource,
  closures = closuresOfSource(facts, source.id),
): Dim4 {
  if (line.basis === "quantity") {
    const executed = executedQuantityOfSource(facts, source);
    return quantityRemainingRange(source, qtyScaled(source.quantity) - executed - closures.closedQuantity);
  }
  const fulfilled = fulfillmentsOfSource(facts, source.id);
  const remainingNet = BigInt(source.netAmount) - fulfilled.net - closures.closedNet;
  const remainingTax = BigInt(source.taxAmount) - fulfilled.tax - closures.closedTax;
  return { quantity: 0n, net: absBig(remainingNet), tax: absBig(remainingTax), gross: absBig(remainingNet + remainingTax) };
}

/** 红冲共桶预留：开放（confirmed）红申请按来源的未执行剩余（幅值）。 */
function redReservations(facts: InvoiceFacts): Map<string, Dim4> {
  const map = new Map<string, Dim4>();
  const reserve = (anchorId: string, dim: Dim4): void => {
    map.set(anchorId, addDim(map.get(anchorId) ?? ZERO_DIM, dim));
  };
  for (const request of facts.requests) {
    if (request.direction !== "red" || request.status !== "confirmed") continue;
    for (const line of facts.requestLines) {
      if (line.requestId !== request.id || !requestLineAmountsKnown(line)) continue;
      for (const source of sourcesOfLine(facts, line.id)) {
        const anchorId = source.originalBlueAllocationId;
        if (!anchorId) continue;
        reserve(anchorId, redSourceReservation(facts, line, source));
      }
    }
  }
  return map;
}

function redBucketUsage(facts: InvoiceFacts, anchorId: string): Dim4 {
  let total = ZERO_DIM;
  for (const allocation of facts.allocations) {
    if (allocation.originalBlueAllocationId !== anchorId) continue;
    total = addDim(total, {
      quantity: absBig(qtyScaled(allocation.quantityEffect)),
      net: absBig(BigInt(allocation.netAmount)),
      tax: absBig(BigInt(allocation.taxAmount)),
      gross: absBig(BigInt(allocation.grossAmount)),
    });
  }
  return total;
}

/** 原蓝容量锚点校验：存在、属于蓝票、且四量非负（异常 signed 符号不得被 ABS 洗掉后充当容量）。 */
function assertBlueAnchor(facts: InvoiceFacts, anchorId: string): { allocation: InvoiceAllocation; invoice: ActualInvoice; line: ActualInvoiceLine } {
  const anchor = blueAllocationOf(facts, anchorId);
  if (!anchor) throw new DomainError("red_anchor_missing", `原蓝归属不存在：${anchorId}`);
  const quantity = qtyScaled(anchor.allocation.quantityEffect);
  const net = BigInt(anchor.allocation.netAmount);
  const tax = BigInt(anchor.allocation.taxAmount);
  const gross = BigInt(anchor.allocation.grossAmount);
  if (quantity < 0n || net < 0n || tax < 0n || gross < 0n)
    throw new DomainError("red_anchor_invalid", `原蓝归属 ${anchorId} 四量必须非负才能作为红冲容量（异常符号不得 ABS 洗掉）`);
  return anchor;
}

function assertRedAnchorDimensions(allocation: InvoiceAllocation, anchor: InvoiceAllocation): void {
  for (const [field, label] of [["projectId", "项目"], ["packageId", "包件"]] as const) {
    const known = anchor[field];
    if (known !== null && allocation[field] !== null && allocation[field] !== known)
      throw new DomainError("red_anchor_dimension_mismatch",
        `红票归属的${label}必须与原蓝归属 ${anchor.id} 一致。`);
  }
  if (anchor.obligationId !== null && allocation.obligationId !== null && allocation.obligationId !== anchor.obligationId)
    throw new DomainError("red_anchor_dimension_mismatch",
      `红票归属的商业义务必须与原蓝归属 ${anchor.id} 一致。`);
}

function changedFrozenScope(previous: InvoiceAllocation, replacement: InvoiceAllocation, snapshot: InvoiceAllocationScope): string | undefined {
  return RED_SCOPE_DIMENSIONS.find(([field]) => {
    const frozen = snapshot[field] ?? previous[field];
    return previous[field] !== replacement[field] && frozen !== null && replacement[field] !== frozen;
  })?.[1];
}

function assertBlueScopeCorrection(facts: InvoiceFacts, previous: InvoiceAllocation, replacement: InvoiceAllocation): void {
  if (RED_SCOPE_DIMENSIONS.every(([field]) => previous[field] === replacement[field])) return;
  for (const source of facts.requestSources) {
    if (source.originalBlueAllocationId !== previous.id) continue;
    const line = requestLineOf(facts, source.requestLineId);
    const request = line && requestOf(facts, line.requestId);
    if (!line || request?.direction !== "red" || request.status !== "confirmed") continue;
    const conflict = changedFrozenScope(previous, replacement, source);
    if (!conflict) continue;
    const closures = closuresOfSource(facts, source.id);
    // 显式关闭后由更正恢复的算术余量继续参与共桶预算。
    if (closures.closeRemainingCount > 0) continue;
    if (Object.values(redSourceReservation(facts, line, source, closures)).some(value => value > 0n))
      throw new DomainError("red_request_anchor_scope_in_use",
        `红字申请 ${request.requestNo} 第 ${line.order} 行的来源仍有余额，请先关闭该来源剩余范围，再更正原蓝归属的${conflict}。`);
  }
  for (const allocation of facts.allocations) {
    if (allocation.originalBlueAllocationId !== previous.id) continue;
    const conflict = changedFrozenScope(previous, replacement, allocation);
    if (conflict)
      throw new DomainError("red_allocation_anchor_scope_in_use",
        `已有实际红票归属使用原蓝归属的${conflict}。请先核对对应红票的实际归属，再更正原蓝归属。`);
  }
}

/** 共桶断言：实际红归属幅值 + 开放红申请预留 ≤ 原蓝归属四量（所有红用途共桶；仅登记无锚点 raw 票不适用）。 */
function assertRedBudgetBucket(facts: InvoiceFacts, anchorId: string): void {
  const anchor = assertBlueAnchor(facts, anchorId);
  const capacity: Dim4 = {
    quantity: qtyScaled(anchor.allocation.quantityEffect),
    net: BigInt(anchor.allocation.netAmount),
    tax: BigInt(anchor.allocation.taxAmount),
    gross: BigInt(anchor.allocation.grossAmount),
  };
  const usage = redBucketUsage(facts, anchorId);
  const reservation = redReservations(facts).get(anchorId) ?? ZERO_DIM;
  const dims: ReadonlyArray<[keyof Dim4, string]> = [["quantity", "数量"], ["net", "净额"], ["tax", "税额"], ["gross", "总额"]];
  for (const [key, label] of dims) {
    if (usage[key] + reservation[key] > capacity[key])
      throw new DomainError(
        "red_budget_exceeded",
        `原蓝归属 ${anchorId} 红冲共桶超限（${label}：已归属 ${usage[key]} + 开放红申请预留 ${reservation[key]} > 原蓝 ${capacity[key]}）；请显式关闭/调整开放红申请余量后再归属，真实票面仍保留登记`,
      );
  }
}

function assertRequestExecution(facts: InvoiceFacts, added: readonly InvoiceAllocation[]): void {
  const affectedLines = new Set<string>();
  for (const allocation of added) {
    const boundSourceId = allocation.owner.kind === "requestSource" ? allocation.owner.requestSourceId : null;
    if (boundSourceId === null) continue;
    const source = facts.requestSources.find((candidate) => candidate.id === boundSourceId);
    if (!source) throw new DomainError("owner_request_source_missing", `归属引用的申请来源不存在：${boundSourceId}`);
    const line = requestLineOf(facts, source.requestLineId);
    if (!line) throw new DomainError("reference_broken", `申请来源 ${source.id} 引用的申请行不存在`);
    if (line.basis !== "quantity") {
      if (qtyScaled(allocation.quantityEffect) !== 0n)
        throw new DomainError("share_quantity_zero_required", "金额型申请来源不承接数量效果（数量效果恒 0）");
      continue;
    }
    const executed = executedQuantityOfSource(facts, source);
    const closed = effectiveClosedOfSource(facts, source);
    if (executed + closed > qtyScaled(source.quantity))
      throw new DomainError("allocation_exceeds_source", `申请来源 ${source.id} 执行 E + 关闭 C 超过来源份额数量（E+C≤份额）`);
    affectedLines.add(line.id);
  }
  for (const lineId of affectedLines) {
    const line = requestLineOf(facts, lineId);
    if (!line || line.basis !== "quantity" || line.quantity === null) continue;
    const total = qtyScaled(line.quantity);
    const executed = executedQuantityOfLine(facts, line);
    const closed = sourcesOfLine(facts, line.id).reduce((acc, source) => acc + effectiveClosedOfSource(facts, source), 0n);
    if (executed + closed > total)
      throw new DomainError("request_over_execution", `申请行 ${line.id} 执行 E + 关闭 C 超过申请数量 Q（E+C≤Q）`);
  }
}

/** 可同次提交明确金额兑现；只验证归属与兑现共同构成的最终候选图。 */
export function allocateInvoiceLine(
  facts: InvoiceFacts,
  input: { readonly invoiceId: string; readonly lineId: string; readonly shares: readonly InvoiceAllocationShare[]; readonly fulfillments?: readonly InvoiceAmountFulfillmentInput[] },
): InvoiceLineAttribution {
  return buildInvoiceLineAttribution(facts, input);
}

function buildInvoiceLineAttribution(
  facts: InvoiceFacts,
  input: Parameters<typeof allocateInvoiceLine>[1],
  previous?: InvoiceAllocation,
): InvoiceLineAttribution {
  const invoice = invoiceOf(facts, input.invoiceId);
  if (!invoice) throw new DomainError("invoice_missing", `票据不存在：${input.invoiceId}`);
  const line = facts.invoiceLines.find((candidate) => candidate.id === input.lineId);
  if (!line) throw new DomainError("line_missing", `票据行不存在：${input.lineId}`);
  if (line.invoiceId !== invoice.id)
    throw new DomainError("allocation_line_not_in_invoice", `行 ${line.id} 不属于票据 ${invoice.id}（跨单据行身份必须验证，不只查前缀）`);
  if (input.shares.length === 0) throw new DomainError("allocation_shares_empty", "归属至少需要一份 share");
  if (invoice.direction === "red") assertRedEffectsAttributable(invoice, line);

  const ownerKeyOf = (owner: AllocationOwner): string => {
    switch (owner.kind) {
      case "requestSource":
        return JSON.stringify(["requestSource", owner.requestId, owner.requestSourceId]);
      case "planItem":
        return JSON.stringify(["planItem", owner.planVersionId, owner.planItemId]);
      case "columnBatch":
        return JSON.stringify(["columnBatch", owner.columnBatchId]);
      case "obligation":
        return JSON.stringify(["obligation", owner.obligationId]);
      case "project":
        return JSON.stringify(["project", owner.projectId]);
    }
  };
  const seenIds = new Set<string>();
  const seenOwners = new Set<string>();
  const anchors = new Map<string, { allocation: InvoiceAllocation; invoice: ActualInvoice }>();
  let closedSourceError: DomainError | null = null;
  for (const share of input.shares) {
    requireNonEmptyId(share.id, "归属 share id");
    if (seenIds.has(share.id) || facts.allocations.some((candidate) => candidate.id === share.id))
      throw new DomainError("allocation_id_duplicate", `归属 id 重复或已存在：${share.id}`);
    seenIds.add(share.id);
    validateAllocationOwner(share.owner);
    assertAllocationRelations(share);
    const ownerKey = ownerKeyOf(share.owner);
    if (seenOwners.has(ownerKey)) throw new DomainError("allocation_owner_duplicate", `同一次归属内 owner 重复：${ownerKey}`);
    seenOwners.add(ownerKey);
    if (share.owner.kind === "requestSource") {
      const binding = requestSourceOwnerBinding(facts, invoice, share.owner, line);
      const denied = binding.request.status !== "confirmed"
        ? new DomainError("request_not_confirmed", `申请 ${binding.request.id} 状态为 ${binding.request.status}，不接受新增或增加归属`)
        : closuresOfSource(facts, binding.source.id).closeRemainingCount > 0
          ? new DomainError("allocation_exceeds_source", `申请来源 ${binding.source.id} 已关闭，不接受新增或增加归属`)
          : null;
      if (denied) {
        if (binding.request.status === "draft" || previous?.id !== share.id || previous.owner.kind !== "requestSource" ||
          previous.owner.requestId !== binding.request.id || previous.owner.requestSourceId !== binding.source.id ||
          previous.originalBlueAllocationId !== (share.originalBlueAllocationId ?? null))
          throw denied;
        closedSourceError = denied;
      }
      if (share.obligationId != null && binding.source.obligationId !== null && share.obligationId !== binding.source.obligationId)
        throw new DomainError("allocation_source_mismatch", "归属的义务关系必须与申请来源一致");
      if (invoice.direction === "red" && binding.source.originalBlueAllocationId !== (share.originalBlueAllocationId ?? null))
        throw new DomainError("red_anchor_mismatch", "红票归属的原蓝锚点必须与其执行的申请来源锚点一致");
    }
    if (invoice.direction === "blue") {
      if (share.originalBlueAllocationId !== undefined)
        throw new DomainError("blue_allocation_anchor", "蓝票归属不携带原蓝锚点（originalBlueAllocationId 必须为 null）");
    } else {
      if (share.originalBlueAllocationId === undefined || share.originalBlueAllocationId === null)
        throw new DomainError("red_anchor_required", "红票归属必须显式引用原蓝内部归属（originalBlueAllocationId，共桶上限锚点）");
      requireNonEmptyId(share.originalBlueAllocationId, "originalBlueAllocationId");
      const anchor = assertBlueAnchor(facts, share.originalBlueAllocationId);
      if (invoice.originalInvoiceId === null || anchor.invoice.id !== invoice.originalInvoiceId)
        throw new DomainError("red_original_mismatch", "红票归属的原蓝锚点必须属于该红票关联的原蓝票据");
      if (anchor.invoice.currency !== invoice.currency)
        throw new DomainError("currency_mixed", `红票与原蓝币种不一致：${invoice.currency} vs ${anchor.invoice.currency}`);
      if (invoice.agreementId !== null && anchor.invoice.agreementId !== null && invoice.agreementId !== anchor.invoice.agreementId)
        throw new DomainError("red_contract_mismatch", "红票归属与原蓝不同合同（同合同约束）");
      anchors.set(share.originalBlueAllocationId, anchor);
    }
  }

  const effect = actualLineEffects(invoice, line);
  const effectQty = qtyScaled(effect.quantityEffect);
  const effectNet = BigInt(effect.netEffect);
  const effectTax = BigInt(effect.taxEffect);
  const effectGross = BigInt(effect.grossEffect);

  let usedQty = 0n;
  let usedNet = 0n;
  let usedTax = 0n;
  let usedGross = 0n;
  for (const allocation of facts.allocations) {
    if (allocation.invoiceId !== invoice.id || allocation.lineId !== line.id) continue;
    usedQty += qtyScaled(allocation.quantityEffect);
    usedNet += BigInt(allocation.netAmount);
    usedTax += BigInt(allocation.taxAmount);
    usedGross += BigInt(allocation.grossAmount);
  }
  const residualQty = effectQty - usedQty;
  const residualNet = effectNet - usedNet;
  const residualTax = effectTax - usedTax;
  const residualGross = effectGross - usedGross;
  const dimStateOk = (total: bigint, residual: bigint): boolean =>
    total === 0n ? residual === 0n : absBig(residual) <= absBig(total) && (residual === 0n || (residual < 0n) === (total < 0n));
  if (!dimStateOk(effectQty, residualQty) || !dimStateOk(effectNet, residualNet) || !dimStateOk(effectTax, residualTax) || !dimStateOk(effectGross, residualGross))
    throw new DomainError("allocation_state_inconsistent", "既有归属与行效果不一致；先核对既有归属事实再继续");

  const entities: InvoiceAllocation[] = [];
  let remainingQty = residualQty;
  let remainingNet = residualNet;
  let remainingTax = residualTax;
  if (effectQty !== 0n) {
    // 数量份额模式：按数量权重守恒分摊（复用 distributeInteger），部分归属保留残余。
    const weights: bigint[] = [];
    const shareQtys: bigint[] = [];
    for (const share of input.shares) {
      if (share.quantity === undefined)
        throw new DomainError("share_quantity_required", "数量效果非 0 的行必须按数量份额归属；纯金额份额用明确 covered 金额");
      const value = qtyScaled(share.quantity);
      if (value === 0n) throw new DomainError("share_quantity_zero", "零数量份额没有归属意义");
      if ((value < 0n) !== (effectQty < 0n)) throw new DomainError("share_sign", "归属数量符号必须与行数量效果一致");
      weights.push(absBig(value));
      shareQtys.push(value);
    }
    const covered = weights.reduce((a, b) => a + b, 0n);
    if (covered > absBig(residualQty))
      throw new DomainError("allocation_exceeds_line", "归属数量之和超过行剩余数量效果（不能超行分配）");
    const base = absBig(residualQty);
    const targetNet = residualNet === 0n ? 0n : divideRoundHalfAway(residualNet * covered, base);
    const targetTax = residualTax === 0n ? 0n : divideRoundHalfAway(residualTax * covered, base);
    const netParts = distributeInteger(targetNet, weights);
    const taxParts = distributeInteger(targetTax, weights);
    const directionOk = (part: bigint, total: bigint): boolean => part === 0n || total === 0n || (part < 0n) === (total < 0n);
    for (const [index, share] of input.shares.entries()) {
      const grossPart = netParts[index] + taxParts[index];
      if (!directionOk(netParts[index], effectNet) || !directionOk(taxParts[index], effectTax) || !directionOk(grossPart, effectGross))
        throw new DomainError("allocation_direction", "归属份额会改变原金额方向；保留票面事实，来源归属待核对");
      entities.push({
        id: share.id,
        invoiceId: invoice.id,
        lineId: line.id,
        owner: share.owner,
        ...allocationRelationFields(share),
        originalBlueAllocationId: invoice.direction === "red" ? (share.originalBlueAllocationId as string) : null,
        quantityEffect: qtyText(shareQtys[index]),
        netAmount: netParts[index].toString(),
        taxAmount: taxParts[index].toString(),
        grossAmount: grossPart.toString(),
      });
    }
    if (!directionOk(residualNet - targetNet, effectNet) || !directionOk(residualTax - targetTax, effectTax) || !directionOk(residualGross - targetNet - targetTax, effectGross))
      throw new DomainError("allocation_direction", "归属后残余会改变原金额方向；保留票面事实，归属待核对");
    remainingQty = residualQty - shareQtys.reduce((a, b) => a + b, 0n);
    remainingNet = residualNet - targetNet;
    remainingTax = residualTax - targetTax;
  } else {
    // 零数量效果（priceDiscount/纯金额行）：明确 covered 金额，部分分摊不强制分完（不除 0、不造数量）。
    const explicit = input.shares.map((share) => {
      if (share.netAmount === undefined || share.taxAmount === undefined || share.grossAmount === undefined)
        throw new DomainError("share_amount_required", "零数量效果的行必须提供明确 covered 净/税/总金额");
      if (share.quantity !== undefined && qtyScaled(share.quantity) !== 0n)
        throw new DomainError("share_quantity_zero_required", "零数量效果行的归属数量效果恒 0（priceDiscount 不除 0、不造数量）");
      const net = parseMinorUnits(share.netAmount, "covered 净额");
      const tax = parseMinorUnits(share.taxAmount, "covered 税额");
      const gross = parseMinorUnits(share.grossAmount, "covered 总额");
      if (net + tax !== gross) throw new DomainError("amount_inconsistent", "covered 净额+税额必须等于总额");
      const signOk = (part: bigint, total: bigint): boolean => part === 0n || (total !== 0n && (part < 0n) === (total < 0n));
      if (!signOk(net, effectNet) || !signOk(tax, effectTax) || !signOk(gross, effectGross))
        throw new DomainError("allocation_direction", "covered 金额方向必须与行金额一致（不能反向归属）");
      return { share, net, tax, gross };
    });
    const sumNet = explicit.reduce((acc, item) => acc + item.net, 0n);
    const sumTax = explicit.reduce((acc, item) => acc + item.tax, 0n);
    const sumGross = explicit.reduce((acc, item) => acc + item.gross, 0n);
    if (absBig(sumNet) > absBig(residualNet) || absBig(sumTax) > absBig(residualTax) || absBig(sumGross) > absBig(residualGross))
      throw new DomainError("allocation_exceeds_line", "covered 金额之和超过行剩余金额（不能超行分配）");
    for (const item of explicit)
      entities.push({
        id: item.share.id,
        invoiceId: invoice.id,
        lineId: line.id,
        owner: item.share.owner,
        ...allocationRelationFields(item.share),
        originalBlueAllocationId: invoice.direction === "red" ? (item.share.originalBlueAllocationId as string) : null,
        quantityEffect: "0",
        netAmount: item.share.netAmount as string,
        taxAmount: item.share.taxAmount as string,
        grossAmount: item.share.grossAmount as string,
      });
    remainingNet = residualNet - sumNet;
    remainingTax = residualTax - sumTax;
  }
  const remainingGross = remainingNet + remainingTax;
  if (previous && closedSourceError) {
    const replacement = entities.find(entity => entity.id === previous.id)!;
    if (absBig(qtyScaled(replacement.quantityEffect)) > absBig(qtyScaled(previous.quantityEffect)) ||
      (["netAmount", "taxAmount", "grossAmount"] as const).some(key => absBig(BigInt(replacement[key])) > absBig(BigInt(previous[key]))))
      throw closedSourceError;
  }

  let next: InvoiceFacts = { ...facts, allocations: [...facts.allocations, ...entities] };
  if (previous && invoice.direction === "blue")
    assertBlueScopeCorrection(next, previous, entities[0]);
  for (const fulfillment of input.fulfillments ?? []) {
    if (!entities.some((allocation) => allocation.id === fulfillment.allocationId))
      throw new DomainError("fulfill_allocation_mismatch", "同次兑现金额必须关联本次创建的真实归属");
    next = fulfillRequestAmount(next, fulfillment);
  }
  assertRequestExecution(next, entities);
  for (const [anchorId] of anchors) assertRedBudgetBucket(next, anchorId);
  validateInvoiceFacts(next);
  return {
    facts: next,
    allocations: entities,
    remaining: {
      quantityEffect: qtyText(remainingQty),
      netAmount: remainingNet.toString(),
      taxAmount: remainingTax.toString(),
      grossAmount: remainingGross.toString(),
    },
  };
}

// ============================== 不可变处置事件（invoice_adjustments） ==============================

function appendAdjustment(facts: InvoiceFacts, adjustment: InvoiceAdjustment): InvoiceFacts {
  if (facts.adjustments.some((existing) => existing.id === adjustment.id))
    throw new DomainError("adjustment_id_duplicate", `处置事件 id 已存在：${adjustment.id}`);
  validateInvoiceAdjustment(adjustment);
  return { ...facts, adjustments: [...facts.adjustments, adjustment] };
}

/** 事件目标申请来源：存在 + 申请 confirmed（closed/cancelled 不接受新事件）。 */
function confirmedSourceOf(facts: InvoiceFacts, requestSourceId: string): { request: InvoiceRequest; source: InvoiceRequestSource; line: InvoiceRequestLine } {
  const source = facts.requestSources.find((candidate) => candidate.id === requestSourceId);
  if (!source) throw new DomainError("adjustment_target_missing", `申请来源不存在：${requestSourceId}`);
  const line = requestLineOf(facts, source.requestLineId);
  if (!line) throw new DomainError("reference_broken", `申请来源 ${source.id} 引用的申请行不存在`);
  const request = requestOf(facts, line.requestId);
  if (!request) throw new DomainError("reference_broken", `申请行 ${line.id} 引用的申请不存在`);
  if (request.status !== "confirmed")
    throw new DomainError("request_not_confirmed", `申请 ${request.id} 状态为 ${request.status}，不接受新的处置事件`);
  validateInvoiceRequestSource(source, line.basis, request.agreementId);
  return { request, source, line };
}

/** 按来源明确关闭数量（不可变范围事件；E_S+C_S≤份额，不释放已执行历史）。 */
export function closeRequestQuantity(
  facts: InvoiceFacts,
  input: { readonly id: string; readonly requestSourceId: string; readonly quantity: string; readonly evidence: string; readonly date?: string | null },
): InvoiceFacts {
  const { source, line } = confirmedSourceOf(facts, input.requestSourceId);
  if (line.basis !== "quantity")
    throw new DomainError("request_basis_mismatch", "金额型申请来源不能按数量关闭；用 fulfillAmount/closeRemaining");
  const closing = qtyScaled(input.quantity);
  if (closing <= 0n) throw new DomainError("closure_quantity", "关闭数量必须 Q>0");
  const total = qtyScaled(source.quantity);
  const executed = executedQuantityOfSource(facts, source);
  const closed = effectiveClosedOfSource(facts, source);
  if (executed + closed + closing > total)
    throw new DomainError("closure_exceeds_remaining", `来源 ${source.id} 关闭数量超过剩余（E+C≤份额；不能释放已执行历史）`);
  return appendAdjustment(facts, { id: input.id, type: "closeQuantity", requestSourceId: input.requestSourceId, quantity: input.quantity, evidence: input.evidence, date: input.date ?? null });
}

/** 按来源明确关闭剩余（每来源至多一次）：捕获关闭当时的明确四范围（不可变当时范围，不用浮动派生）；
 * 关闭可以无 actual 关联；关闭后同源新增消费被 E+C≤份额拒绝，不释放已执行历史。 */
export function closeRequestRemaining(
  facts: InvoiceFacts,
  input: { readonly id: string; readonly requestSourceId: string; readonly evidence: string; readonly date?: string | null },
): InvoiceFacts {
  const { source, line } = confirmedSourceOf(facts, input.requestSourceId);
  const closures = closuresOfSource(facts, source.id);
  if (closures.closeRemainingCount > 0)
    throw new DomainError("closure_duplicate", `来源 ${source.id} 已有关闭剩余事件（不可重复）`);
  let quantity = "0";
  let netAmount = "0";
  let taxAmount = "0";
  let grossAmount = "0";
  if (line.basis === "quantity") {
    const total = qtyScaled(source.quantity);
    const executed = executedQuantityOfSource(facts, source);
    const remainingQty = total - executed - closures.closedQuantity;
    if (remainingQty <= 0n)
      throw new DomainError("closure_exceeds_remaining", `来源 ${source.id} 无剩余可关闭（E+C 已满；不能重复关闭/释放已执行历史）`);
    const range = quantityRemainingRange(source, remainingQty);
    quantity = qtyText(remainingQty);
    netAmount = range.net.toString();
    taxAmount = range.tax.toString();
    grossAmount = range.gross.toString();
  } else {
    const fulfilled = fulfillmentsOfSource(facts, source.id);
    const remainingNet = BigInt(source.netAmount) - fulfilled.net - closures.closedNet;
    const remainingTax = BigInt(source.taxAmount) - fulfilled.tax - closures.closedTax;
    if (remainingNet <= 0n && remainingTax <= 0n)
      throw new DomainError("closure_exceeds_remaining", `来源 ${source.id} 无剩余金额可关闭`);
    netAmount = remainingNet.toString();
    taxAmount = remainingTax.toString();
    grossAmount = (remainingNet + remainingTax).toString();
  }
  return appendAdjustment(facts, { id: input.id, type: "closeRemaining", requestSourceId: source.id, quantity, netAmount, taxAmount, grossAmount, evidence: input.evidence, date: input.date ?? null });
}

/** 金额型申请按来源的明确金额范围兑现事件：必须关联真实 actual 归属并校验同申请来源/同原蓝容量；
 * 累计不超来源金额，且单一归属累计兑现不超其归属金额（不凭孤立金额事件伪称已兑现）。 */
export interface InvoiceAmountFulfillmentInput {
  readonly id: string;
  readonly requestSourceId: string;
  readonly allocationId: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
  readonly evidence: string;
  readonly date?: string | null;
}

export function fulfillRequestAmount(
  facts: InvoiceFacts,
  input: InvoiceAmountFulfillmentInput,
): InvoiceFacts {
  const { request, source, line } = confirmedSourceOf(facts, input.requestSourceId);
  if (line.basis !== "amount")
    throw new DomainError("request_basis_mismatch", "数量型申请来源不能用金额兑现事件；用实际归属或 closeQuantity");
  const closures = closuresOfSource(facts, source.id);
  if (closures.closeRemainingCount > 0)
    throw new DomainError("request_source_closed", `申请来源 ${source.id} 已关闭，不接受新的金额兑现`);
  const allocation = facts.allocations.find((candidate) => candidate.id === input.allocationId);
  if (!allocation)
    throw new DomainError("fulfill_allocation_missing", "金额兑现事件必须关联真实 actual 归属（allocationId）");
  if (allocation.owner.kind !== "requestSource" || allocation.owner.requestSourceId !== source.id)
    throw new DomainError("fulfill_allocation_mismatch", "兑现事件关联的归属必须绑定同一申请来源");
  const allocationInvoice = invoiceOf(facts, allocation.invoiceId);
  if (!allocationInvoice || allocationInvoice.direction !== request.direction)
    throw new DomainError("fulfill_allocation_mismatch", "兑现事件关联的归属方向必须与申请一致");
  if (request.direction === "red" && (allocation.originalBlueAllocationId === null || source.originalBlueAllocationId === null || allocation.originalBlueAllocationId !== source.originalBlueAllocationId))
    throw new DomainError("fulfill_allocation_mismatch", "红申请兑现事件必须与归属同原蓝容量锚点");
  const net = parseMinorUnits(input.netAmount, "兑现净额");
  const tax = parseMinorUnits(input.taxAmount, "兑现税额");
  const gross = parseMinorUnits(input.grossAmount, "兑现总额");
  if (net + tax !== gross) throw new DomainError("amount_inconsistent", "兑现净额+税额必须等于总额");
  if (net < 0n || tax < 0n || gross < 0n)
    throw new DomainError("fulfill_direction", "兑现金额必须是非负幅值（申请范围按幅值记录，蓝/红语义由申请 direction 区分）");
  const fulfilled = fulfillmentsOfSource(facts, source.id);
  if (fulfilled.net + closures.closedNet + net > BigInt(source.netAmount) || fulfilled.tax + closures.closedTax + tax > BigInt(source.taxAmount) || fulfilled.gross + closures.closedGross + gross > BigInt(source.grossAmount))
    throw new DomainError("fulfill_exceeds_expected", `来源 ${source.id} 累计兑现超过其金额范围（不可变事件不得超范围）`);
  const fulfilledOfAllocation = facts.adjustments.filter((adjustment): adjustment is Extract<InvoiceAdjustment, { type: "fulfillAmount" }> => adjustment.type === "fulfillAmount" && adjustment.allocationId === input.allocationId);
  const allocationNet = fulfilledOfAllocation.reduce((acc, adjustment) => acc + BigInt(adjustment.netAmount), 0n);
  const allocationTax = fulfilledOfAllocation.reduce((acc, adjustment) => acc + BigInt(adjustment.taxAmount), 0n);
  const allocationGross = fulfilledOfAllocation.reduce((acc, adjustment) => acc + BigInt(adjustment.grossAmount), 0n);
  if (allocationNet + net > absBig(BigInt(allocation.netAmount)) || allocationTax + tax > absBig(BigInt(allocation.taxAmount)) || allocationGross + gross > absBig(BigInt(allocation.grossAmount)))
    throw new DomainError("fulfill_exceeds_expected", `归属 ${input.allocationId} 累计兑现超过其归属金额（真实归属才能兑现）`);
  return appendAdjustment(facts, { id: input.id, type: "fulfillAmount", requestSourceId: source.id, allocationId: input.allocationId, netAmount: input.netAmount, taxAmount: input.taxAmount, grossAmount: input.grossAmount, evidence: input.evidence, date: input.date ?? null });
}

/** 关闭整个申请（confirmed → closed）：不再新增或增加归属；重开只能用新的有依据申请。 */
export function closeRequest(
  facts: InvoiceFacts,
  input: { readonly id: string; readonly requestId: string; readonly evidence: string; readonly date?: string | null },
): InvoiceFacts {
  const request = requestOf(facts, input.requestId);
  if (!request) throw new DomainError("request_missing", `申请不存在：${input.requestId}`);
  if (request.status !== "confirmed")
    throw new DomainError("request_status", `申请状态为 ${request.status}，只有 confirmed 可显式关闭`);
  const next = appendAdjustment(facts, { id: input.id, type: "closeRequest", requestId: request.id, evidence: input.evidence, date: input.date ?? null });
  return { ...next, requests: next.requests.map((candidate) => (candidate.id === request.id ? { ...candidate, status: "closed" } : candidate)) };
}

/** 永久取消：保留范围/依据（实体不删），不伪造实际红票；draft/confirmed → cancelled。 */
export function cancelRequest(
  facts: InvoiceFacts,
  input: { readonly id: string; readonly requestId: string; readonly evidence: string; readonly date?: string | null },
): InvoiceFacts {
  const request = requestOf(facts, input.requestId);
  if (!request) throw new DomainError("request_missing", `申请不存在：${input.requestId}`);
  if (request.status !== "draft" && request.status !== "confirmed")
    throw new DomainError("request_status", `申请状态为 ${request.status}，不能取消`);
  const next = appendAdjustment(facts, { id: input.id, type: "cancelRequest", requestId: request.id, evidence: input.evidence, date: input.date ?? null });
  return { ...next, requests: next.requests.map((candidate) => (candidate.id === request.id ? { ...candidate, status: "cancelled" } : candidate)) };
}

/** 抄录更正：显式命令/依据事件，保持原票内部 canonical ID 不变（号码/代码可凭依据更正并重查唯一性，方向不可变）；
 * 领域验证更正后最终全图（不接受把原蓝缩小到既有归属之下）；旧值历史由宿主 audit 负责，本域不复制 JSON 票面。 */
export function correctActualInvoice(
  facts: InvoiceFacts,
  input: {
    readonly id: string;
    readonly invoiceId: string;
    readonly evidence: string;
    readonly date?: string | null;
    readonly invoiceDate?: string;
    readonly invoiceNo?: string;
    readonly invoiceCode?: string | null;
    readonly originalInvoiceId?: string | null;
    readonly signConvention?: AmountSignConvention;
    readonly lines: readonly ActualInvoiceLineInput[];
  },
): InvoiceFacts {
  const previous = invoiceOf(facts, input.invoiceId);
  if (!previous) throw new DomainError("invoice_missing", `票据不存在：${input.invoiceId}`);
  if (facts.adjustments.some((existing) => existing.id === input.id))
    throw new DomainError("adjustment_id_duplicate", `处置事件 id 已存在：${input.id}`);
  if (input.lines.length === 0) throw new DomainError("invoice_lines_empty", "实际票据至少包含一行");
  const invoice: ActualInvoice = {
    ...previous,
    date: input.invoiceDate ?? previous.date,
    invoiceNo: input.invoiceNo ?? previous.invoiceNo,
    invoiceCode: input.invoiceCode !== undefined ? input.invoiceCode : previous.invoiceCode,
    originalInvoiceId:
      input.originalInvoiceId === undefined
        ? previous.originalInvoiceId
        : input.originalInvoiceId === null
          ? null
          : ids.actualInvoice(input.originalInvoiceId),
    signConvention: input.signConvention ?? previous.signConvention,
    lineIds: input.lines.map((line) => ids.line(line.id)),
  };
  validateActualInvoice(invoice);
  if (facts.invoices.some((candidate) => candidate.id !== invoice.id && sameInvoiceIdentity(candidate, invoice)))
    throw new DomainError("invoice_duplicate_identity", `更正后的票据号码+代码组合与其他票据冲突：${JSON.stringify([invoice.invoiceCode, invoice.invoiceNo])}`);
  if (invoice.direction === "red" && invoice.originalInvoiceId !== null) {
    const original = invoiceOf(facts, invoice.originalInvoiceId);
    if (!original || original.direction !== "blue")
      throw new DomainError("invoice_original_not_blue", `红票引用的原蓝必须是存在的蓝票：${invoice.originalInvoiceId}`);
  }
  if (invoice.direction === "red" && invoice.originalInvoiceId === null && facts.allocations.some((allocation) => allocation.invoiceId === invoice.id))
    throw new DomainError("correction_red_original_required", "已有内部归属的红票不能更正为缺原蓝（共桶预算失去锚点）");
  const lines: ActualInvoiceLine[] = input.lines.map((line): ActualInvoiceLine => ({ ...line, invoiceId: invoice.id }));
  {
    const seen = new Set<string>();
    for (const existing of facts.invoiceLines) if (existing.invoiceId !== invoice.id) seen.add(existing.id);
    for (const line of lines) {
      if (seen.has(line.id)) throw new DomainError("line_id_duplicate", `行 id 已存在：${line.id}`);
      seen.add(line.id);
    }
    assertContiguousOrders(lines);
  }
  for (const line of lines) validateActualInvoiceLine(line, invoice);
  // 既有归属保全：被归属/被来源引用的行不能消失，且更正后票面仍须覆盖既有归属。
  const keptLineIds = new Set<string>(lines.map((line) => line.id));
  const perLineUsed = new Map<string, { qty: bigint; net: bigint; tax: bigint; gross: bigint }>();
  for (const allocation of facts.allocations) {
    if (allocation.invoiceId !== invoice.id) continue;
    if (!keptLineIds.has(allocation.lineId))
      throw new DomainError("correction_line_in_use", `行 ${allocation.lineId} 已有内部归属，更正不能删除该行`);
    const used = perLineUsed.get(allocation.lineId) ?? { qty: 0n, net: 0n, tax: 0n, gross: 0n };
    perLineUsed.set(allocation.lineId, {
      qty: used.qty + qtyScaled(allocation.quantityEffect),
      net: used.net + BigInt(allocation.netAmount),
      tax: used.tax + BigInt(allocation.taxAmount),
      gross: used.gross + BigInt(allocation.grossAmount),
    });
  }
  for (const [lineId, used] of perLineUsed) {
    const line = lines.find((candidate) => candidate.id === lineId) as ActualInvoiceLine;
    const effect = actualLineEffects(invoice, line);
    const checks: ReadonlyArray<[bigint, bigint, string]> = [
      [qtyScaled(effect.quantityEffect), used.qty, "数量效果"],
      [BigInt(effect.netEffect), used.net, "净额"],
      [BigInt(effect.taxEffect), used.tax, "税额"],
      [BigInt(effect.grossEffect), used.gross, "总额"],
    ];
    for (const [total, usedValue, label] of checks) {
      const fits = total === 0n ? usedValue === 0n : absBig(usedValue) <= absBig(total) && (usedValue === 0n || (usedValue < 0n) === (total < 0n));
      if (!fits)
        throw new DomainError("correction_breaks_allocations", `更正会把票据行 ${lineId} 缩小到既有归属之下（${label}）；拒绝更正、全图不变`);
    }
  }
  for (const source of facts.requestSources) {
    if (source.source !== null && source.source.kind === "invoice" && source.source.documentId === invoice.id && !keptLineIds.has(source.source.lineId))
      throw new DomainError("correction_breaks_sources", `申请来源引用的票据行 ${source.source.lineId} 不能被更正删除`);
  }
  const next: InvoiceFacts = {
    ...facts,
    invoices: facts.invoices.map((candidate) => (candidate.id === invoice.id ? invoice : candidate)),
    invoiceLines: [...facts.invoiceLines.filter((candidate) => candidate.invoiceId !== invoice.id), ...lines],
    adjustments: [...facts.adjustments, { id: input.id, type: "correctInvoice", invoiceId: invoice.id, evidence: input.evidence, date: input.date ?? null }],
  };
  validateInvoiceFacts(next); // 领域验证更正后最终全图（含红冲共桶与全部结构守卫）
  return next;
}

// ============================== 效果与剩余报告（即时推导，不落可写余额） ==============================

/** 显式更正同一票面行的既有归属；所有中间图仅在内存，依据和最终图一起提交。 */
export function correctInvoiceAllocation(
  facts: InvoiceFacts,
  input: {
    readonly id: string;
    readonly allocationId: string;
    readonly replacement: Omit<InvoiceAllocationShare, "id"> | null;
    readonly evidence: string;
    readonly date?: string | null;
  },
): InvoiceFacts {
  const allocation = facts.allocations.find(row => row.id === input.allocationId);
  if (!allocation) throw new DomainError("allocation_missing", "待更正归属不存在");
  let next: InvoiceFacts = { ...facts, allocations: facts.allocations.filter(row => row.id !== allocation.id) };
  if (input.replacement !== null) {
    next = buildInvoiceLineAttribution(next, {
      invoiceId: allocation.invoiceId,
      lineId: allocation.lineId,
      shares: [{ ...input.replacement, id: allocation.id }],
    }, allocation).facts;
  }
  return correctActualInvoice(next, {
    id: input.id,
    invoiceId: allocation.invoiceId,
    evidence: input.evidence,
    date: input.date,
    lines: facts.invoiceLines.filter(line => line.invoiceId === allocation.invoiceId),
  });
}

type InvoiceAllocationScope = Pick<InvoiceAllocation, "projectId" | "packageId" | "obligationId">;

/** 原蓝的精确归属引用补足红方缺失的有效维度，原始快照仍由调用者保留。 */
export function invoiceAllocationScope(
  facts: InvoiceFacts,
  allocation: InvoiceAllocation,
): InvoiceAllocationScope {
  const blue = allocation.originalBlueAllocationId === null ? undefined : blueAllocationOf(facts, allocation.originalBlueAllocationId)?.allocation;
  return {
    projectId: allocation.projectId ?? blue?.projectId ?? null,
    packageId: allocation.packageId ?? blue?.packageId ?? null,
    obligationId: allocation.obligationId ?? blue?.obligationId ?? null,
  };
}

export interface InvoiceLineEffectEntry {
  readonly invoiceId: string;
  readonly lineId: string;
  readonly direction: InvoiceDirection;
  readonly redKind: RedKind | null;
  readonly quantityEffect: string;
  readonly netEffect: string;
  readonly taxEffect: string;
  readonly grossEffect: string;
  readonly attributedQuantityEffect: string;
  readonly attributedNetAmount: string;
  readonly attributedTaxAmount: string;
  readonly attributedGrossAmount: string;
  readonly remainingQuantityEffect: string;
  readonly remainingNetAmount: string;
  readonly remainingTaxAmount: string;
  readonly remainingGrossAmount: string;
  readonly unassignedProjectGrossAmount: string;
  readonly hasProjectAllocation: boolean;
  readonly hasUnassignedProjectAllocation: boolean;
}

export interface InvoiceEffectInvoiceEntry {
  readonly invoiceId: string;
  readonly direction: InvoiceDirection;
  /** 票头只合计同币种金额；不聚合跨单位数量（2件+3千克无业务意义，数量维度见行级条目）。 */
  readonly netEffect: string;
  readonly taxEffect: string;
  readonly grossEffect: string;
  readonly attributedNetAmount: string;
  readonly attributedTaxAmount: string;
  readonly attributedGrossAmount: string;
}

export interface InvoiceEffectReport {
  readonly lines: readonly InvoiceLineEffectEntry[];
  readonly invoices: readonly InvoiceEffectInvoiceEntry[];
}

/** 实际票据效果视图：逐行 signed 效果（唯一规范转换）、已归属与剩余。 */
export function invoiceEffects(facts: InvoiceFacts): InvoiceEffectReport {
  const lines: InvoiceLineEffectEntry[] = [];
  const invoices: InvoiceEffectInvoiceEntry[] = [];
  for (const invoice of facts.invoices) {
    let totalQty = 0n;
    let totalNet = 0n;
    let totalTax = 0n;
    let totalGross = 0n;
    let attributedQty = 0n;
    let attributedNet = 0n;
    let attributedTax = 0n;
    let attributedGross = 0n;
    for (const line of facts.invoiceLines) {
      if (line.invoiceId !== invoice.id) continue;
      const effect = actualLineEffects(invoice, line);
      const qty = qtyScaled(effect.quantityEffect);
      const net = BigInt(effect.netEffect);
      const tax = BigInt(effect.taxEffect);
      const gross = BigInt(effect.grossEffect);
      let usedQty = 0n;
      let usedNet = 0n;
      let usedTax = 0n;
      let usedGross = 0n;
      let projectGross = 0n;
      let hasProjectAllocation = false;
      let hasUnassignedProjectAllocation = false;
      for (const allocation of facts.allocations) {
        if (allocation.invoiceId !== invoice.id || allocation.lineId !== line.id) continue;
        usedQty += qtyScaled(allocation.quantityEffect);
        usedNet += BigInt(allocation.netAmount);
        usedTax += BigInt(allocation.taxAmount);
        const allocatedGross = BigInt(allocation.grossAmount);
        usedGross += allocatedGross;
        if (invoiceAllocationScope(facts, allocation).projectId === null) {
          hasUnassignedProjectAllocation = true;
        } else {
          hasProjectAllocation = true;
          projectGross += allocatedGross;
        }
      }
      lines.push({
        invoiceId: invoice.id,
        lineId: line.id,
        direction: invoice.direction,
        redKind: line.redKind,
        quantityEffect: effect.quantityEffect,
        netEffect: effect.netEffect,
        taxEffect: effect.taxEffect,
        grossEffect: effect.grossEffect,
        attributedQuantityEffect: qtyText(usedQty),
        attributedNetAmount: usedNet.toString(),
        attributedTaxAmount: usedTax.toString(),
        attributedGrossAmount: usedGross.toString(),
        remainingQuantityEffect: qtyText(qty - usedQty),
        remainingNetAmount: (net - usedNet).toString(),
        remainingTaxAmount: (tax - usedTax).toString(),
        remainingGrossAmount: (gross - usedGross).toString(),
        unassignedProjectGrossAmount: (gross - projectGross).toString(),
        hasProjectAllocation,
        hasUnassignedProjectAllocation,
      });
      totalQty += qty;
      totalNet += net;
      totalTax += tax;
      totalGross += gross;
      attributedQty += usedQty;
      attributedNet += usedNet;
      attributedTax += usedTax;
      attributedGross += usedGross;
    }
    invoices.push({
      invoiceId: invoice.id,
      direction: invoice.direction,
      netEffect: totalNet.toString(),
      taxEffect: totalTax.toString(),
      grossEffect: totalGross.toString(),
      attributedNetAmount: attributedNet.toString(),
      attributedTaxAmount: attributedTax.toString(),
      attributedGrossAmount: attributedGross.toString(),
    });
  }
  return { lines, invoices };
}

interface InvoiceRequestSourceAmounts {
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
}

export interface InvoiceRequestSourceRemainder {
  /** 金额型来源的明确兑现、捕获关闭和剩余范围。数量型和金额未知时不提供。 */
  readonly amountBalance: {
    readonly fulfilled: InvoiceRequestSourceAmounts;
    readonly closed: InvoiceRequestSourceAmounts;
    readonly remaining: InvoiceRequestSourceAmounts;
  } | null;
  /** 关闭剩余后保留当时捕获的范围，后续更正不重新开放办理。 */
  readonly closedRemaining: boolean;
  readonly sourceId: string;
  readonly quantity: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
  readonly executedQuantity: string;
  readonly closedQuantity: string;
  readonly remainingQuantity: string;
}

export interface InvoiceRequestRemainderLine {
  readonly lineId: string;
  readonly basis: RequestLineBasis;
  /** true = 数量已知金额未知（三金额字段全 null，null ≠ 0）。 */
  readonly draft: boolean;
  readonly requestedQuantity: string;
  readonly executedQuantity: string;
  readonly closedQuantity: string;
  readonly remainingQuantity: string;
  readonly remainingNetAmount: string | null;
  readonly remainingTaxAmount: string | null;
  readonly remainingGrossAmount: string | null;
  /** 行级公式消耗额（数量型=round(N×(E+C)/Q)；金额型=按来源 fulfillAmount 兑现额 + closeRemaining 关闭额的合计，不等于已兑现，分项见 fulfilled 与 closed 两组字段；draft 为 null）。 */
  readonly consumedNetAmount: string | null;
  readonly consumedTaxAmount: string | null;
  readonly consumedGrossAmount: string | null;
  /** 金额型分项：按来源 fulfillAmount 的明确兑现额；数量型/draft 为 null（不造 0）。 */
  readonly fulfilledNetAmount: string | null;
  readonly fulfilledTaxAmount: string | null;
  readonly fulfilledGrossAmount: string | null;
  /** 金额型分项：按来源 closeRemaining 捕获的关闭金额；数量型/draft 为 null。 */
  readonly closedNetAmount: string | null;
  readonly closedTaxAmount: string | null;
  readonly closedGrossAmount: string | null;
  /** 同源实际归属金额（带符号；仅供差额单列，不回写余额）。 */
  readonly executedNetAmount: string | null;
  readonly executedTaxAmount: string | null;
  readonly executedGrossAmount: string | null;
  /** 差额单列：consumed − executed（如 10/100 申请按 10/99.99 全开 → +0.01，不构成欠量/未来预测）。 */
  readonly amountDifferenceNet: string | null;
  readonly amountDifferenceTax: string | null;
  readonly amountDifferenceGross: string | null;
  readonly closedRemaining: boolean;
  readonly sources: readonly InvoiceRequestSourceRemainder[];
}

export interface InvoiceRequestRemainderReport {
  readonly requestId: string;
  readonly direction: InvoiceDirection;
  readonly status: RequestStatus;
  readonly lines: readonly InvoiceRequestRemainderLine[];
}

/** 申请剩余（权威公式，即时推导）：
 * 数量型 Q>0：E=同源实际匹配量、C=按来源明确关闭量；剩余 N=N−roundHalfAway(N×(E+C)/Q)，T 同式，G=剩余N+T；
 * 金额型：兑现/关闭只用按来源的明确金额范围事件；draft 行只报告数量剩余（金额未知为 null）。 */
export function invoiceRequestRemainder(facts: InvoiceFacts, requestId: string): InvoiceRequestRemainderReport {
  const request = requestOf(facts, requestId);
  if (!request) throw new DomainError("request_missing", `申请不存在：${requestId}`);
  const lines: InvoiceRequestRemainderLine[] = [];
  for (const line of facts.requestLines) {
    if (line.requestId !== request.id) continue;
    const sources = sourcesOfLine(facts, line.id);
    const amountsKnown = requestLineAmountsKnown(line);
    const closureBySource = new Map(sources.map(source => [source.id, closuresOfSource(facts, source.id)]));
    const closedRemaining = [...closureBySource.values()].some(closures => closures.closeRemainingCount > 0);
    const sourceRows: InvoiceRequestSourceRemainder[] = sources.map((source) => {
      const executed = executedQuantityOfSource(facts, source);
      const closures = closureBySource.get(source.id)!;
      const closed = closures.closedQuantity;
      let amountBalance: InvoiceRequestSourceRemainder["amountBalance"] = null;
      if (line.basis === "amount" && amountsKnown) {
        const fulfilled = fulfillmentsOfSource(facts, source.id);
        const remainingNet = BigInt(source.netAmount) - fulfilled.net - closures.closedNet;
        const remainingTax = BigInt(source.taxAmount) - fulfilled.tax - closures.closedTax;
        amountBalance = {
          fulfilled: { netAmount: fulfilled.net.toString(), taxAmount: fulfilled.tax.toString(), grossAmount: fulfilled.gross.toString() },
          closed: { netAmount: closures.closedNet.toString(), taxAmount: closures.closedTax.toString(), grossAmount: closures.closedGross.toString() },
          remaining: { netAmount: remainingNet.toString(), taxAmount: remainingTax.toString(), grossAmount: (remainingNet + remainingTax).toString() },
        };
      }
      return {
        sourceId: source.id,
        closedRemaining: closures.closeRemainingCount > 0,
        quantity: source.quantity,
        netAmount: source.netAmount,
        taxAmount: source.taxAmount,
        grossAmount: source.grossAmount,
        executedQuantity: qtyText(executed),
        closedQuantity: qtyText(closed),
        remainingQuantity: qtyText(qtyScaled(source.quantity) - executed - closed),
        amountBalance,
      };
    });
    if (line.basis === "quantity" && line.quantity !== null && amountsKnown) {
      const total = qtyScaled(line.quantity);
      const executed = executedQuantityOfLine(facts, line);
      const closed = sources.reduce((acc, source) => acc + effectiveClosedOfSource(facts, source), 0n);
      if (executed + closed > total)
        throw new DomainError("request_over_execution", `申请行 ${line.id} 执行 E + 关闭 C 超过申请数量 Q（事实不一致）`);
      const consumedQty = executed + closed;
      const consumedNet = divideRoundHalfAway(BigInt(line.expectedNetAmount as string) * consumedQty, total);
      const consumedTax = divideRoundHalfAway(BigInt(line.expectedTaxAmount as string) * consumedQty, total);
      const remainingNet = BigInt(line.expectedNetAmount as string) - consumedNet;
      const remainingTax = BigInt(line.expectedTaxAmount as string) - consumedTax;
      const executedAmounts = executedAmountsOfLine(facts, line);
      lines.push({
        lineId: line.id,
        basis: line.basis,
        draft: false,
        requestedQuantity: qtyText(total),
        executedQuantity: qtyText(executed),
        closedQuantity: qtyText(closed),
        remainingQuantity: qtyText(total - consumedQty),
        remainingNetAmount: remainingNet.toString(),
        remainingTaxAmount: remainingTax.toString(),
        remainingGrossAmount: (remainingNet + remainingTax).toString(),
        consumedNetAmount: consumedNet.toString(),
        consumedTaxAmount: consumedTax.toString(),
        consumedGrossAmount: (consumedNet + consumedTax).toString(),
        fulfilledNetAmount: null,
        fulfilledTaxAmount: null,
        fulfilledGrossAmount: null,
        closedNetAmount: null,
        closedTaxAmount: null,
        closedGrossAmount: null,
        executedNetAmount: executedAmounts.net.toString(),
        executedTaxAmount: executedAmounts.tax.toString(),
        executedGrossAmount: executedAmounts.gross.toString(),
        amountDifferenceNet: (consumedNet - executedAmounts.net).toString(),
        amountDifferenceTax: (consumedTax - executedAmounts.tax).toString(),
        amountDifferenceGross: (consumedNet + consumedTax - executedAmounts.net - executedAmounts.tax).toString(),
        closedRemaining,
        sources: sourceRows,
      });
    } else if (line.basis === "amount" && amountsKnown) {
      let consumedNet = 0n;
      let consumedTax = 0n;
      let fulfilledNet = 0n;
      let fulfilledTax = 0n;
      let closedNet = 0n;
      let closedTax = 0n;
      for (const source of sourceRows) {
        const { fulfilled, closed } = source.amountBalance!;
        fulfilledNet += BigInt(fulfilled.netAmount);
        fulfilledTax += BigInt(fulfilled.taxAmount);
        closedNet += BigInt(closed.netAmount);
        closedTax += BigInt(closed.taxAmount);
      }
      consumedNet = fulfilledNet + closedNet;
      consumedTax = fulfilledTax + closedTax;
      const remainingNet = BigInt(line.expectedNetAmount as string) - consumedNet;
      const remainingTax = BigInt(line.expectedTaxAmount as string) - consumedTax;
      const executedAmounts = executedAmountsOfLine(facts, line);
      lines.push({
        lineId: line.id,
        basis: line.basis,
        draft: false,
        requestedQuantity: "0",
        executedQuantity: "0",
        closedQuantity: "0",
        remainingQuantity: "0",
        remainingNetAmount: remainingNet.toString(),
        remainingTaxAmount: remainingTax.toString(),
        remainingGrossAmount: (remainingNet + remainingTax).toString(),
        consumedNetAmount: consumedNet.toString(),
        consumedTaxAmount: consumedTax.toString(),
        consumedGrossAmount: (consumedNet + consumedTax).toString(),
        fulfilledNetAmount: fulfilledNet.toString(),
        fulfilledTaxAmount: fulfilledTax.toString(),
        fulfilledGrossAmount: (fulfilledNet + fulfilledTax).toString(),
        closedNetAmount: closedNet.toString(),
        closedTaxAmount: closedTax.toString(),
        closedGrossAmount: (closedNet + closedTax).toString(),
        executedNetAmount: executedAmounts.net.toString(),
        executedTaxAmount: executedAmounts.tax.toString(),
        executedGrossAmount: executedAmounts.gross.toString(),
        amountDifferenceNet: (consumedNet - executedAmounts.net).toString(),
        amountDifferenceTax: (consumedTax - executedAmounts.tax).toString(),
        amountDifferenceGross: (consumedNet + consumedTax - executedAmounts.net - executedAmounts.tax).toString(),
        closedRemaining,
        sources: sourceRows,
      });
    } else {
      // draft 行（或未 sourcing 状态）：数量已知金额未知；金额字段 null（不造 0、不预测）。
      const total = qtyScaled(line.quantity ?? "0");
      const executed = executedQuantityOfLine(facts, line);
      const closed = sources.reduce((acc, source) => acc + effectiveClosedOfSource(facts, source), 0n);
      lines.push({
        lineId: line.id,
        basis: line.basis,
        draft: true,
        requestedQuantity: qtyText(total),
        executedQuantity: qtyText(executed),
        closedQuantity: qtyText(closed),
        remainingQuantity: qtyText(total - executed - closed),
        remainingNetAmount: null,
        remainingTaxAmount: null,
        remainingGrossAmount: null,
        consumedNetAmount: null,
        consumedTaxAmount: null,
        consumedGrossAmount: null,
        fulfilledNetAmount: null,
        fulfilledTaxAmount: null,
        fulfilledGrossAmount: null,
        closedNetAmount: null,
        closedTaxAmount: null,
        closedGrossAmount: null,
        executedNetAmount: null,
        executedTaxAmount: null,
        executedGrossAmount: null,
        amountDifferenceNet: null,
        amountDifferenceTax: null,
        amountDifferenceGross: null,
        closedRemaining,
        sources: sourceRows,
      });
    }
  }
  return { requestId: request.id, direction: request.direction, status: request.status, lines };
}

function assertRequestCoverage(line: InvoiceRequestLine, sources: readonly InvoiceRequestSource[]): void {
  if (!requestLineAmountsKnown(line))
    throw new DomainError("request_amount_missing", `申请行 ${line.id} 金额未知却已有来源分配`);
  const qty = sources.reduce((acc, source) => acc + qtyScaled(source.quantity), 0n);
  const net = sources.reduce((acc, source) => acc + BigInt(source.netAmount), 0n);
  const tax = sources.reduce((acc, source) => acc + BigInt(source.taxAmount), 0n);
  const gross = sources.reduce((acc, source) => acc + BigInt(source.grossAmount), 0n);
  if (
    qty !== qtyScaled(line.quantity ?? "0") ||
    net !== BigInt(line.expectedNetAmount as string) ||
    tax !== BigInt(line.expectedTaxAmount as string) ||
    gross !== BigInt(line.expectedGrossAmount as string)
  )
    throw new DomainError("request_source_conservation", `申请行 ${line.id} 来源数量/金额不守恒（必须全额覆盖）`);
}

function assertLineAllocations(invoice: ActualInvoice, line: ActualInvoiceLine, allocations: readonly InvoiceAllocation[]): void {
  let usedQty = 0n;
  let usedNet = 0n;
  let usedTax = 0n;
  let usedGross = 0n;
  for (const allocation of allocations) {
    usedQty += qtyScaled(allocation.quantityEffect);
    usedNet += BigInt(allocation.netAmount);
    usedTax += BigInt(allocation.taxAmount);
    usedGross += BigInt(allocation.grossAmount);
  }
  const effect = actualLineEffects(invoice, line);
  const checks: ReadonlyArray<[bigint, bigint, string]> = [
    [qtyScaled(effect.quantityEffect), usedQty, "数量效果"],
    [BigInt(effect.netEffect), usedNet, "净额"],
    [BigInt(effect.taxEffect), usedTax, "税额"],
    [BigInt(effect.grossEffect), usedGross, "总额"],
  ];
  for (const [total, used, label] of checks) {
    const fits = total === 0n ? used === 0n : absBig(used) <= absBig(total) && (used === 0n || (used < 0n) === (total < 0n));
    if (!fits)
      throw new DomainError("allocation_conservation", `票据行 ${line.id} 归属${label}不守恒/反向`);
  }
  if (invoice.direction === "red") {
    if (line.redKind !== "priceDiscount" && line.redKind !== "physicalReturn")
      throw new DomainError("red_kind_required", "已被归属的红票行 redKind 未分类（null/未知）必须拒绝，不能当 skip");
    if (line.redKind === "priceDiscount" && usedQty !== 0n)
      throw new DomainError("allocation_qty_effect", "priceDiscount 票面行的归属数量效果必须恒为 0");
    const net = BigInt(effect.netEffect);
    const tax = BigInt(effect.taxEffect);
    const gross = BigInt(effect.grossEffect);
    if (net > 0n || tax > 0n || gross > 0n || (line.redKind === "physicalReturn" && qtyScaled(effect.quantityEffect) > 0n))
      throw new DomainError("red_effect_inconsistent", "已被归属的红票行 signed 效果必须方向一致（金额非正、退回数量非正）");
  }
}

function assertSourceCapacity(facts: InvoiceFacts, line: InvoiceRequestLine, source: InvoiceRequestSource): void {
  if (line.basis === "quantity") {
    const total = qtyScaled(source.quantity);
    const executed = executedQuantityOfSource(facts, source);
    const closed = effectiveClosedOfSource(facts, source);
    if (executed + closed > total)
      throw new DomainError("allocation_exceeds_source", `申请来源 ${source.id} 执行 E + 关闭 C 超过份额`);
  } else {
    const fulfilled = fulfillmentsOfSource(facts, source.id);
    const closed = closuresOfSource(facts, source.id);
    if (
      closed.closedQuantity !== 0n ||
      fulfilled.net + closed.closedNet > BigInt(source.netAmount) ||
      fulfilled.tax + closed.closedTax > BigInt(source.taxAmount) ||
      fulfilled.gross + closed.closedGross > BigInt(source.grossAmount)
    )
      throw new DomainError("fulfill_exceeds_expected", `申请来源 ${source.id} 累计兑现与关闭超过其范围`);
  }
}

/** 数量核对只报告关联错误，不返回可用于写入的事实。以整个来源、票面或原蓝分配为核验范围，不能按显示顺序截去超额。 */
export function invoiceAllocationIssues(facts: InvoiceFacts): Map<string, string[]> {
  const issues = new Map<string, string[]>();
  function flag(shares: readonly InvoiceAllocation[], reason: string) {
    for (const share of shares) {
      const messages = issues.get(share.id) ?? [];
      messages.push(reason);
      issues.set(share.id, messages);
    }
  }
  function check(shares: readonly InvoiceAllocation[], reason: string, verify: () => void) {
    try { verify(); }
    catch (error) {
      if (!(error instanceof DomainError || error instanceof SyntaxError || error instanceof RangeError)) throw error;
      flag(shares, reason);
    }
  }

  const requests = byId(facts.requests), lines = byId(facts.requestLines), sources = byId(facts.requestSources);
  const invoices = byId(facts.invoices), faces = byId(facts.invoiceLines);
  const bySource = groupBy(facts.allocations, share => share.owner.kind === "requestSource" ? share.owner.requestSourceId : null);
  const byLine = groupBy(facts.requestSources, source => source.requestLineId);
  const events = groupBy(facts.adjustments, event => "requestSourceId" in event ? event.requestSourceId : null);
  for (const [lineId, portions] of byLine) {
    const shares = portions.flatMap(source => bySource.get(source.id) ?? []);
    if (!shares.length) continue;
    const line = lines.get(lineId), request = line && requests.get(line.requestId);
    if (!line || !request) { flag(shares, "申请行、状态或确认日期无法核实"); continue; }
    if (request.status === "draft") flag(shares, "截至日申请仍为草稿，未确认");
    check(shares, "申请行金额缺失或来源数量、金额合计与申请行不符", () => assertRequestCoverage(line, portions));
    for (const source of portions) {
      const assigned = bySource.get(source.id);
      if (!assigned) continue;
      const recorded = events.get(source.id) ?? [];
      const adjustments = recorded.filter(event => event.date !== null);
      if (adjustments.length !== recorded.length) flag(assigned, "申请来源处置缺少日期");
      const scope = { ...facts, requests: [request], requestLines: [line], allocations: assigned, adjustments,
        invoices: assigned.flatMap(share => invoices.get(share.invoiceId) ?? []) };
      check(assigned, "累计执行与关闭超过申请来源份额或无法核实", () => assertSourceCapacity(scope, line, source));
    }
  }
  for (const [sourceId, shares] of bySource) if (!sources.has(sourceId)) flag(shares, "申请来源缺失或无法核实");

  for (const [lineId, shares] of groupBy(facts.allocations, share => share.lineId)) {
    const face = faces.get(lineId), invoice = face && invoices.get(face.invoiceId);
    if (!face || !invoice) { flag(shares, "实票原单或票面行无法核实"); continue; }
    check(shares, "票面行分配的数量或金额不守恒", () => assertLineAllocations(invoice, face, shares));
    const portions = shares.flatMap(share => share.owner.kind === "requestSource" ? sources.get(share.owner.requestSourceId) ?? [] : []);
    const requestLines = portions.flatMap(source => lines.get(source.requestLineId) ?? []);
    if (requestLines.some(line => line.basis === "quantity")) {
      const scope = { ...facts, allocations: shares, requestSources: portions, requestLines };
      check(shares, "同一票面行的数量归属物料或单位冲突", () => assertQuantityMatch(scope, face.materialId, face.faceUnit, [face]));
    }
  }

  // 同一票头的所有分配（含其申请及原蓝）须指向兼容的合同，不能按票面行分别通过。
  const originals = byId(facts.allocations);
  for (const [invoiceId, shares] of groupBy(facts.allocations, share => share.invoiceId)) {
    const invoice = invoices.get(invoiceId);
    if (!invoice) continue;
    const anchors = shares.flatMap(share => share.originalBlueAllocationId ? originals.get(share.originalBlueAllocationId) ?? [] : []);
    const allocations = shares.concat(anchors);
    const requestSources = allocations.flatMap(share => share.owner.kind === "requestSource" ? sources.get(share.owner.requestSourceId) ?? [] : []);
    const requestLines = requestSources.flatMap(source => lines.get(source.requestLineId) ?? []);
    const scope = { ...facts, allocations, requestSources, requestLines,
      requests: requestLines.flatMap(line => requests.get(line.requestId) ?? []),
      invoices: anchors.flatMap(anchor => invoices.get(anchor.invoiceId) ?? []),
      invoiceLines: anchors.flatMap(anchor => faces.get(anchor.lineId) ?? []) };
    check(shares, "同一实票的合同归属冲突", () => assertInvoiceContracts(scope, invoice, []));
  }

  // 仅同一原蓝分配参与共桶，其他原蓝的错误或预留不得影响此处。
  const reservations = groupBy(facts.requestSources, source => source.originalBlueAllocationId);
  for (const [anchor, shares] of groupBy(facts.allocations, share => share.originalBlueAllocationId)) {
    const original = originals.get(anchor);
    if (!original) { flag(shares, "原蓝归属缺失"); continue; }
    const requestSources = reservations.get(anchor) ?? [];
    const requestLines = [...new Set(requestSources.flatMap(source => lines.get(source.requestLineId) ?? []))];
    const adjustments = requestSources.flatMap(source => events.get(source.id) ?? []);
    if (adjustments.some(event => !event.date) || requestLines.some(line => !requests.has(line.requestId))) {
      flag(shares, "原蓝归属的申请预留状态或处置日期无法核实"); continue;
    }
    const allocations = [original, ...shares];
    const relevant = { ...facts, requestSources, requestLines, adjustments, allocations,
      requests: [...new Set(requestLines.flatMap(line => requests.get(line.requestId) ?? []))],
      invoices: allocations.flatMap(share => invoices.get(share.invoiceId) ?? []),
      invoiceLines: allocations.flatMap(share => faces.get(share.lineId) ?? []) };
    check(shares, "原蓝归属的累计红冲与预留超限或无法核实", () => assertRedBudgetBucket(relevant, anchor));
  }
  return issues;
}

// ============================== 全图验证（最终事实集；异常 raw 票不阻断） ==============================

export function validateInvoiceFacts(facts: InvoiceFacts): void {
  // —— 申请与申请行：结构、唯一性、状态/金额耦合 ——
  const requests = new Map<string, InvoiceRequest>();
  for (const request of facts.requests) {
    if (requests.has(request.id)) throw new DomainError("request_id_duplicate", `申请 id 重复：${request.id}`);
    requests.set(request.id, request);
    validateInvoiceRequest(request);
  }
  const lineIdSeen = new Set<string>();
  for (const line of facts.requestLines) {
    if (lineIdSeen.has(line.id)) throw new DomainError("line_id_duplicate", `申请行 id 重复：${line.id}`);
    lineIdSeen.add(line.id);
    const request = requests.get(line.requestId);
    if (!request) throw new DomainError("reference_broken", `申请行 ${line.id} 引用的申请不存在`);
    if (line.currency !== request.currency)
      throw new DomainError("currency_mixed", `申请行 ${line.id} 币种与申请头不一致`);
    validateInvoiceRequestLine(line);
    const known = requestLineAmountsKnown(line);
    if (request.status === "draft" && known)
      throw new DomainError("request_status_amounts", "draft 申请行金额必须全 null（数量已知、金额未知）");
    if (request.status === "confirmed" && !known)
      throw new DomainError("request_status_amounts", "confirmed 申请行金额三项必须齐全");
  }
  const invoices = new Map<string, ActualInvoice>();
  for (const invoice of facts.invoices) {
    if (invoices.has(invoice.id)) throw new DomainError("invoice_id_duplicate", `票据 id 重复：${invoice.id}`);
    invoices.set(invoice.id, invoice);
  }
  for (const line of facts.invoiceLines) {
    if (lineIdSeen.has(line.id)) throw new DomainError("line_id_duplicate", `票据行 id 重复：${line.id}`);
    lineIdSeen.add(line.id);
    const invoice = invoices.get(line.invoiceId);
    if (!invoice) throw new DomainError("reference_broken", `票据行 ${line.id} 引用的票头不存在`);
    validateActualInvoiceLine(line, invoice);
  }
  const linesByRequest = groupBy(facts.requestLines, line => line.requestId);
  for (const request of facts.requests) {
    const lines = linesByRequest.get(request.id) ?? [];
    const ids = new Set(lines.map((line) => line.id));
    if (lines.length !== request.lineIds.length || request.lineIds.some((id) => !ids.has(id)))
      throw new DomainError("request_line_ids", `申请 ${request.id} 的行集合与 lineIds 不一致`);
    assertContiguousOrders(lines);
  }
  // —— 票据与票面行：结构、唯一身份、谱系 ——
  const linesByInvoice = groupBy(facts.invoiceLines, line => line.invoiceId);
  const identities = new Set<string>();
  for (const invoice of facts.invoices) {
    validateActualInvoice(invoice);
    const identity = invoiceIdentityKey(invoice.invoiceCode, invoice.invoiceNo);
    if (identities.has(identity))
      throw new DomainError("invoice_duplicate_identity", `票据号码+代码组合重复：${identity}`);
    identities.add(identity);
    if (invoice.direction === "red" && invoice.originalInvoiceId !== null) {
      const original = invoices.get(invoice.originalInvoiceId);
      if (!original) throw new DomainError("invoice_original_missing", `红票引用的原蓝不存在：${invoice.originalInvoiceId}`);
      if (original.direction !== "blue")
        throw new DomainError("invoice_original_not_blue", `红票引用的原蓝必须是蓝票：${invoice.originalInvoiceId}`);
    }
    const lines = linesByInvoice.get(invoice.id) ?? [];
    const ids = new Set(lines.map((line) => line.id));
    if (lines.length !== invoice.lineIds.length || invoice.lineIds.some((id) => !ids.has(id)))
      throw new DomainError("invoice_line_ids", `票据 ${invoice.id} 的行集合与 lineIds 不一致`);
    assertContiguousOrders(lines);
  }
  // —— 申请来源：持久 DTO 边界 / typed FK / 归属闭合 / 红申请原蓝锚点 / 全额守恒 ——
  const requestLines = byId(facts.requestLines);
  const sourcesByLine = groupBy(facts.requestSources, source => source.requestLineId);
  const sourceIdSeen = new Set<string>();
  for (const source of facts.requestSources) {
    if (sourceIdSeen.has(source.id)) throw new DomainError("request_source_id_duplicate", `申请来源 id 重复：${source.id}`);
    sourceIdSeen.add(source.id);
    const line = requestLines.get(source.requestLineId);
    if (!line) throw new DomainError("reference_broken", `申请来源 ${source.id} 引用的申请行不存在`);
    const request = requests.get(line.requestId);
    if (!request) throw new DomainError("reference_broken", `申请行 ${line.id} 引用的申请不存在`);
    validateInvoiceRequestSource(source, line.basis, request.agreementId);
    if (request.direction === "red") {
      if (source.source !== null || source.originalBlueAllocationId === null)
        throw new DomainError("red_request_source", "红申请来源必须显式引用原蓝内部归属（blue allocation）");
      const anchor = assertBlueAnchor(facts, source.originalBlueAllocationId);
      if (anchor.invoice.currency !== request.currency)
        throw new DomainError("currency_mixed", "红申请与原蓝币种不一致");
      if (request.agreementId !== null && anchor.invoice.agreementId !== null && request.agreementId !== anchor.invoice.agreementId)
        throw new DomainError("red_contract_mismatch", "红申请来源与申请不同合同（同合同约束）");
      assertInvoiceContracts(facts, anchor.invoice, [request.agreementId, source.agreementId]);
      if (line.basis === "quantity") assertQuantityMatch(facts, line.materialId, line.materialUnit, [anchor.line]);
    } else {
      if (source.originalBlueAllocationId !== null || source.source === null)
        throw new DomainError("request_source_ref", "蓝申请来源必须是 typed SourceRef");
      if (["delivery", "application", "invoice", "instructionLine"].includes(source.source.kind))
        validateSourceLineOwnership(source.source, effectiveDocuments(facts));
    }
  }
  for (const line of facts.requestLines) {
    const sources = sourcesByLine.get(line.id) ?? [];
    if (sources.length === 0) continue; // 未 sourcing 是显式可解释状态，不阻断
    assertRequestCoverage(line, sources);
  }
  // —— 内部归属：行归属闭合、owner 关系、锚点、守恒与方向 ——
  const invoiceLines = byId(facts.invoiceLines);
  const allocationIdSeen = new Set<string>();
  for (const allocation of facts.allocations) {
    if (allocationIdSeen.has(allocation.id)) throw new DomainError("allocation_id_duplicate", `归属 id 重复：${allocation.id}`);
    allocationIdSeen.add(allocation.id);
    validateInvoiceAllocation(allocation);
    const invoice = invoices.get(allocation.invoiceId);
    if (!invoice) throw new DomainError("reference_broken", `归属 ${allocation.id} 引用的票据不存在`);
    const line = invoiceLines.get(allocation.lineId);
    if (!line || line.invoiceId !== invoice.id)
      throw new DomainError("allocation_line_not_in_invoice", `归属 ${allocation.id} 引用的行不存在或不属于该票据`);
    assertInvoiceContracts(facts, invoice, []);
    let originalScope: InvoiceAllocation | undefined;
    if (invoice.direction === "blue" && allocation.originalBlueAllocationId !== null)
      throw new DomainError("blue_allocation_anchor", "蓝票归属不携带原蓝锚点");
    if (invoice.direction === "red") {
      if (allocation.originalBlueAllocationId === null)
        throw new DomainError("red_anchor_required", "红票归属必须显式引用原蓝内部归属（共桶上限锚点）");
      const anchor = assertBlueAnchor(facts, allocation.originalBlueAllocationId);
      if (invoice.originalInvoiceId === null || anchor.invoice.id !== invoice.originalInvoiceId)
        throw new DomainError("red_original_mismatch", "红票归属的原蓝锚点必须属于该红票关联的原蓝票据");
      if (anchor.invoice.currency !== invoice.currency)
        throw new DomainError("currency_mixed", "红票与原蓝币种不一致");
      if (invoice.agreementId !== null && anchor.invoice.agreementId !== null && invoice.agreementId !== anchor.invoice.agreementId)
        throw new DomainError("red_contract_mismatch", "红票归属与原蓝不同合同（同合同约束）");
      originalScope = anchor.allocation;
      if (line.redKind === "physicalReturn" && qtyScaled(allocation.quantityEffect) !== 0n)
        assertQuantityMatch(facts, line.materialId, line.faceUnit, [line, anchor.line]);
    }
    if (allocation.owner.kind === "requestSource") {
      const binding = requestSourceOwnerBinding(facts, invoice, allocation.owner, line);
      if (invoice.direction === "red" && binding.source.originalBlueAllocationId !== allocation.originalBlueAllocationId)
        throw new DomainError("red_anchor_mismatch", "红票归属锚点与其执行的申请来源锚点不一致");
      if (allocation.obligationId !== null && binding.source.obligationId !== null && allocation.obligationId !== binding.source.obligationId)
        throw new DomainError("allocation_source_mismatch", "归属的义务关系必须与申请来源一致");
      if (binding.line.basis === "amount" && qtyScaled(allocation.quantityEffect) !== 0n)
        throw new DomainError("share_quantity_zero_required", "金额型申请来源不承接数量效果");
    }
    if (originalScope) assertRedAnchorDimensions(allocation, originalScope);
    const effect = actualLineEffects(invoice, line);
    const checks: ReadonlyArray<[bigint, bigint]> = [
      [qtyScaled(effect.quantityEffect), qtyScaled(allocation.quantityEffect)],
      [BigInt(effect.netEffect), BigInt(allocation.netAmount)],
      [BigInt(effect.taxEffect), BigInt(allocation.taxAmount)],
      [BigInt(effect.grossEffect), BigInt(allocation.grossAmount)],
    ];
    for (const [total, part] of checks) {
      if (total === 0n ? part !== 0n : absBig(part) > absBig(total) || (part !== 0n && (part < 0n) !== (total < 0n)))
        throw new DomainError("allocation_conservation", `归属 ${allocation.id} 的各维份额必须与父行同向且不超范围`);
    }
  }
  const allocationsByLine = groupBy(facts.allocations, allocation => allocation.lineId);
  for (const line of facts.invoiceLines) {
    const allocations = allocationsByLine.get(line.id);
    if (!allocations) continue; // 仅登记（含异常 raw 票/未归属）不做守卫阻断
    const invoice = invoices.get(line.invoiceId);
    if (!invoice) continue;
    assertLineAllocations(invoice, line, allocations);
  }
  // —— 申请执行约束（按来源；E+C≤份额与 E+C≤Q；兑现不超范围） ——
  for (const source of facts.requestSources) {
    const line = requestLines.get(source.requestLineId);
    if (!line) continue;
    assertSourceCapacity(facts, line, source);
    if (line.basis === "quantity" && line.quantity !== null) {
      const lineTotal = qtyScaled(line.quantity);
      const lineExecuted = executedQuantityOfLine(facts, line);
      const lineClosed = (sourcesByLine.get(line.id) ?? []).reduce((acc, candidate) => acc + effectiveClosedOfSource(facts, candidate), 0n);
      if (lineExecuted + lineClosed > lineTotal)
        throw new DomainError("request_over_execution", `申请行 ${line.id} 执行 E + 关闭 C 超过申请数量 Q（E+C≤Q）`);
    }
  }
  // —— 处置事件：唯一 id、结构、目标存在、类型匹配、不重复 ——
  const adjustmentIdSeen = new Set<string>();
  const closeRemainingSeen = new Set<string>();
  for (const adjustment of facts.adjustments) {
    if (adjustmentIdSeen.has(adjustment.id)) throw new DomainError("adjustment_id_duplicate", `处置事件 id 重复：${adjustment.id}`);
    adjustmentIdSeen.add(adjustment.id);
    validateInvoiceAdjustment(adjustment);
    if (adjustment.type === "closeQuantity" || adjustment.type === "closeRemaining" || adjustment.type === "fulfillAmount") {
      const source = facts.requestSources.find((candidate) => candidate.id === adjustment.requestSourceId);
      if (!source)
        throw new DomainError("adjustment_target_missing", `处置事件目标申请来源不存在：${adjustment.requestSourceId}`);
      const line = requestLines.get(source.requestLineId);
      if (line && adjustment.type === "closeQuantity" && line.basis !== "quantity")
        throw new DomainError("request_basis_mismatch", `处置事件类型与申请行 ${line.id} 类型不匹配`);
      if (line && adjustment.type === "fulfillAmount" && line.basis !== "amount")
        throw new DomainError("request_basis_mismatch", `处置事件类型与申请行 ${line.id} 类型不匹配`);
      if (adjustment.type === "closeRemaining") {
        if (closeRemainingSeen.has(adjustment.requestSourceId))
          throw new DomainError("closure_duplicate", "closeRemaining 事件重复");
        closeRemainingSeen.add(adjustment.requestSourceId);
        if (line?.basis === "quantity") {
          const closing = qtyScaled(adjustment.quantity);
          const expected = quantityRemainingRange(source, closing);
          if (closing === 0n || BigInt(adjustment.netAmount) !== expected.net || BigInt(adjustment.taxAmount) !== expected.tax || BigInt(adjustment.grossAmount) !== expected.gross)
            throw new DomainError("closure_amount_range", "数量关闭的固定金额范围必须与来源及明确关闭量一致");
        }
      }
      if (adjustment.type === "fulfillAmount") {
        // 兑现必须关联真实 actual 归属：同申请来源、同方向、（红）同原蓝容量，且不超归属金额。
        const allocation = facts.allocations.find((candidate) => candidate.id === adjustment.allocationId);
        if (!allocation)
          throw new DomainError("fulfill_allocation_missing", `兑现事件关联的归属不存在：${adjustment.allocationId}`);
        if (allocation.owner.kind !== "requestSource" || allocation.owner.requestSourceId !== source.id)
          throw new DomainError("fulfill_allocation_mismatch", "兑现事件关联的归属必须绑定同一申请来源");
        const request = requests.get(line?.requestId ?? "");
        const allocationInvoice = invoices.get(allocation.invoiceId);
        if (!request || !allocationInvoice || allocationInvoice.direction !== request.direction)
          throw new DomainError("fulfill_allocation_mismatch", "兑现事件关联的归属方向必须与申请一致");
        if (request.direction === "red" && (allocation.originalBlueAllocationId === null || source.originalBlueAllocationId === null || allocation.originalBlueAllocationId !== source.originalBlueAllocationId))
          throw new DomainError("fulfill_allocation_mismatch", "红申请兑现事件必须与归属同原蓝容量锚点");
        const eventsOfAllocation = facts.adjustments.filter((candidate): candidate is Extract<InvoiceAdjustment, { type: "fulfillAmount" }> => candidate.type === "fulfillAmount" && candidate.allocationId === allocation.id);
        const fulfilledNet = eventsOfAllocation.reduce((acc, candidate) => acc + BigInt(candidate.netAmount), 0n);
        const fulfilledTax = eventsOfAllocation.reduce((acc, candidate) => acc + BigInt(candidate.taxAmount), 0n);
        const fulfilledGross = eventsOfAllocation.reduce((acc, candidate) => acc + BigInt(candidate.grossAmount), 0n);
        if (fulfilledNet > absBig(BigInt(allocation.netAmount)) || fulfilledTax > absBig(BigInt(allocation.taxAmount)) || fulfilledGross > absBig(BigInt(allocation.grossAmount)))
          throw new DomainError("fulfill_exceeds_expected", `归属 ${allocation.id} 累计兑现超过其归属金额（真实归属才能兑现）`);
      }
    } else if (adjustment.type === "confirmRequest" || adjustment.type === "closeRequest" || adjustment.type === "cancelRequest") {
      if (!requests.get(adjustment.requestId))
        throw new DomainError("adjustment_target_missing", `处置事件目标申请不存在：${adjustment.requestId}`);
    } else if (adjustment.type === "correctInvoice") {
      // 架构点 6 是“先按 kind 过滤再要求 request_source”，不是允许更正事件悬空 invoice：
      // correctInvoice 必须指向存在的真实票据（应用式更正始终有活跃目标）。
      if (!invoices.get(adjustment.invoiceId))
        throw new DomainError("adjustment_target_missing", `处置事件目标票据不存在：${adjustment.invoiceId}`);
    }
  }
  // —— 红冲共桶：对全部红申请预留锚点与实际红归属锚点断言（无实际时预留也受限；
  // 仅登记无锚点的异常 raw 原票/红票不受本预算拒绝）。 ——
  const anchorsToAssert = new Set<string>();
  for (const request of facts.requests) {
    if (request.direction !== "red" || request.status !== "confirmed") continue;
    for (const line of facts.requestLines) {
      if (line.requestId !== request.id) continue;
      for (const source of sourcesOfLine(facts, line.id))
        if (source.originalBlueAllocationId !== null) anchorsToAssert.add(source.originalBlueAllocationId);
    }
  }
  for (const allocation of facts.allocations) {
    if (allocation.originalBlueAllocationId !== null) anchorsToAssert.add(allocation.originalBlueAllocationId);
  }
  for (const anchorId of anchorsToAssert) assertRedBudgetBucket(facts, anchorId);
}
