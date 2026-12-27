/**
 * Task6 开票循环纯领域 typed DTO：自然七实体（invoice_requests / invoice_request_lines /
 * invoice_request_sources / actual_invoices / actual_invoice_lines / invoice_allocations /
 * invoice_adjustments）。
 * - 只有源事实：剩余量/已执行/红冲预算全部由 domain/invoice.ts 行为函数即时推导，不保存可写累计余额；
 * - 通知行与实际行分开，不强制 materialId；实际票面名称/规格/单位原样保留，内部物料映射可 null；
 * - 通知 draft：数量已知、三金额全 null（缺价/税/客户码原样持久，null ≠ 0）；部分金额缺失拒绝；
 *   客户物料编码/物料名称/单位/价格快照属于每个通知行（同一通知各行可不同编码），归属项目/包件/合同
 *   历史快照保留在申请头；
 * - 实际票面保留 raw carrier（量价金额按登记时的符号载体原样）与 signed/magnitude 显式声明，
 *   效果只经 invoice.ts 的 actualLineEffects 规范一次（signed 原值保留；magnitude 红票取负一次；
 *   已经负的红额不再取负；priceDiscount 数量效果恒 0）；归属保存规范后的 signed 效果，
 *   不另存可写 normalized 副本；
 * - 红冲共桶上限锚点是原蓝内部归属（blue allocation）：红申请来源与红实际归属都必须显式引用
 *   originalBlueAllocationId，不只靠 actual.originalInvoiceId 或模糊 SourceRef；
 * - 处置事件范围按申请来源（source）支持，不在行级把跨源剩余混掉；关闭/兑现是不可变范围事件；
 * - 票据唯一性 = 明确票据号码 + 存在的票据代码规范字段组合（无 hash、无自造业务键）；
 * - 更正是显式依据事件：保持原票据身份，旧值权威历史由宿主 audit 负责，本域不复制 JSON 票面。
 * 共享字段级 wiring（decimals 65 等）由 root / 上游 564 Owner 最终交付，本模块不伪造未发布 SDK 规则。
 */
import { calendarDate } from "./dates.ts";
import { parseDecimal } from "./decimal.ts";
import { parseAmountMinor } from "./money.ts";
import { ids } from "./ids.ts";
import type { ActualInvoiceId, AgreementId, LineId, MaterialId, ObligationId, PackageId, PlanItemId, PlanVersionId, ProjectId } from "./ids.ts";
import { AMOUNT_MAX_ABS, currencyMinorScale, DomainError, ID_MAX_LENGTH, LINE_ORDER_MAX, PRICE_MAX_SCALE, QUANTITY_MAX_SCALE, TAX_RATE_MAX_SCALE } from "./rules.ts";
import { validateSourceRef, type DocumentLineIndex, type SourceRef } from "./allocation.ts";
import type { RedKind } from "./invoice.ts";

export type InvoiceDirection = "blue" | "red";
/** draft=数量已知金额未知的草稿；confirmed=金额齐全可执行；closed/cancelled 只经显式事件进入。 */
export type RequestStatus = "draft" | "confirmed" | "closed" | "cancelled";
export type RequestLineBasis = "quantity" | "amount";
export type AmountSignConvention = "signed" | "magnitude";

/** 通知价格快照：无税/含税单价均可 null（缺价持久为 draft，未知 ≠ 0），实际金额绝不按通知重算。 */
export interface RequestPriceSnapshot {
  readonly taxBasis: "exclusive" | "inclusive";
  readonly unitPrice: string | null;
  readonly inclusiveUnitPrice: string | null;
  readonly taxRate: string | null;
}

/** invoice_requests：开票申请（通知）头。归属项目/包件/合同历史快照保留（可空=当时未知）。 */
export interface InvoiceRequest {
  readonly id: string;
  readonly kind: "invoiceRequest";
  readonly direction: InvoiceDirection;
  readonly requestNo: string;
  readonly date: string;
  readonly currency: string;
  readonly projectId: ProjectId | null;
  readonly packageId: PackageId | null;
  readonly agreementId: AgreementId | null;
  /** 通知级客户码快照（可空）；行级客户物料编码见 InvoiceRequestLine.customerMaterialCode。 */
  readonly customerCode: string | null;
  readonly status: RequestStatus;
  readonly lineIds: readonly LineId[];
}

/** invoice_request_lines：申请行（待执行范围，数量/金额统一非负幅值；蓝/红语义由申请 direction 区分，
 * 持久化不存负数再翻号）。数量型 Q>0；金额型（priceDiscount）正式行 quantity 显式 "0"（basis 已区分类型，
 * 兑现/关闭只用金额事件，不猜实际票面数量），仅 draft 未录数量才可 null。
 * 金额三项：全 null 合法（draft）；部分缺失拒绝；齐全时净+税=总。
 * 客户物料编码/名称/单位是行级当时快照，同通知各行可不同。 */
export interface InvoiceRequestLine {
  readonly id: LineId;
  readonly requestId: string;
  readonly order: number;
  readonly basis: RequestLineBasis;
  readonly quantity: string | null;
  /** 申请预期金额（最小单位，非负幅值；全 null = draft 金额未知，不当 0）。 */
  readonly expectedNetAmount: string | null;
  readonly expectedTaxAmount: string | null;
  readonly expectedGrossAmount: string | null;
  readonly currency: string;
  /** 内部物料映射可 null（通知行不强制 materialId）。 */
  readonly materialId: MaterialId | null;
  /** 行级客户物料编码快照；缺映射为 null（不猜测）。 */
  readonly customerMaterialCode: string | null;
  /** 当时物料名称快照。 */
  readonly materialName: string;
  /** 当时单位快照。 */
  readonly materialUnit: string;
  readonly priceSnapshot: RequestPriceSnapshot;
}

/** invoice_request_sources：申请行的来源分配（待执行范围，守恒全额覆盖；数量/金额均非负幅值，不带方向符号）。
 * 蓝申请来源 = 真实申请/交付/指令/票据行、计划项、列批、商业义务（typed SourceRef）；
 * 红申请来源 = 被冲原蓝的内部归属（blue allocation）引用，是红冲共桶上限的锚点。二者恰居其一。
 * 保存真实 obligation/plan_item 关系与逐来源项目/包件/合同归属快照（宿主侧 FK 权威；
 * 纯域校验 typed 形态与 SourceRef 一致性，外部 master/plan 事实由宿主校验）。 */
export interface InvoiceRequestSource {
  readonly id: string;
  readonly requestLineId: LineId;
  readonly source: SourceRef | null;
  /** 红申请来源：原蓝内部归属引用；蓝申请为 null。 */
  readonly originalBlueAllocationId: string | null;
  /** 非负幅值（待执行范围，不带方向符号）。 */
  readonly quantity: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
  /** 逐来源归属快照（当时事实，可空=未知）。 */
  readonly projectId: ProjectId | null;
  readonly packageId: PackageId | null;
  readonly agreementId: AgreementId | null;
  /** 真实商业义务/计划项关系（kind=obligation/planItem 时必填且与 SourceRef 一致）。 */
  readonly obligationId: ObligationId | null;
  readonly planVersionId: PlanVersionId | null;
  readonly planItemId: PlanItemId | null;
}

/** invoice_actual 头（actual_invoices）：票面 raw carrier 事实；无申请/无原蓝/未映射仍可唯一登记。 */
export interface ActualInvoice {
  readonly id: ActualInvoiceId;
  readonly kind: "actualInvoice";
  readonly direction: InvoiceDirection;
  /** 明确票据号码（原样保留）。 */
  readonly invoiceNo: string;
  /** 票据代码规范字段（存在时与号码共同构成唯一身份；null=未提供）。 */
  readonly invoiceCode: string | null;
  readonly date: string;
  readonly currency: string;
  /** 票面符号载体声明：signed=原值保留（红为负；异常红票可登记待核对）；magnitude=幅值（效果转换按方向取负一次）。 */
  readonly signConvention: AmountSignConvention;
  /** 红票关联的原蓝票头（票面身份/谱系事实）；可 null（缺原蓝的异常红票仅登记待核对）。蓝票必须为 null。 */
  readonly originalInvoiceId: ActualInvoiceId | null;
  readonly agreementId: AgreementId | null;
  readonly packageId: PackageId | null;
  readonly lineIds: readonly LineId[];
}

/** invoice_actual 行（actual_invoice_lines）：票面名称/规格/单位原样；量价金额是 raw carrier。 */
export interface ActualInvoiceLine {
  readonly id: LineId;
  readonly invoiceId: ActualInvoiceId;
  readonly order: number;
  readonly faceName: string;
  readonly faceSpec: string | null;
  readonly faceUnit: string | null;
  /** 内部物料映射可 null（未映射原票仍可登记，不造物料）。 */
  readonly materialId: MaterialId | null;
  /** 红行必填（priceDiscount/physicalReturn）；蓝行为 null。 */
  readonly redKind: RedKind | null;
  /** 票面数量（raw carrier；priceDiscount 的数量效果恒 0 但票面数量保留）。 */
  readonly quantity: string;
  readonly unitPrice: string | null;
  readonly taxRate: string | null;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
}

/** 内部归属目标：owner 单值关系。默认不归项目——归属是显式动作。 */
export type AllocationOwner =
  | { readonly kind: "requestSource"; readonly requestId: string; readonly requestSourceId: string }
  | { readonly kind: "planItem"; readonly planVersionId: string; readonly planItemId: string }
  | { readonly kind: "columnBatch"; readonly columnBatchId: string }
  | { readonly kind: "obligation"; readonly obligationId: string }
  | { readonly kind: "project"; readonly projectId: string };

/** invoice_allocations：实际行的内部归属，保存一次规范后的 signed 效果（红负；priceDiscount qtyEffect=0）。
 * 红票归属必须携带 originalBlueAllocationId（红冲共桶上限锚点，指向原蓝票上的归属，被引用锚点四量必须非负）；
 * 蓝票归属为 null。保存逐归属项目/包件/合同快照与真实 obligation 关系；owner=requestSource 时可经
 * applicationSourceId 继承申请来源事实（须为同一来源）。 */
export interface InvoiceAllocation {
  readonly id: string;
  readonly invoiceId: ActualInvoiceId;
  readonly lineId: LineId;
  readonly owner: AllocationOwner;
  readonly originalBlueAllocationId: string | null;
  readonly quantityEffect: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
  /** 逐归属快照（当时事实，可空=未知）。 */
  readonly projectId: ProjectId | null;
  readonly packageId: PackageId | null;
  readonly agreementId: AgreementId | null;
  /** 真实商业义务关系（直接计划归属也须可携带，宿主侧核同义务）。 */
  readonly obligationId: ObligationId | null;
  /** 申请来源（application_source）由 requestSource owner 派生；其它 owner 必须为 null。 */
  readonly applicationSourceId: string | null;
}

/**
 * invoice_adjustments：不可变处置事件（独立事实，不是缓存余额）；范围按申请来源（source）支持，
 * 不在行级把跨源剩余混掉；关闭数量与兑现金额均为非负幅值（待执行范围，方向由申请 direction 决定）。
 * closeRemaining 捕获关闭当时的明确四范围（不可变当时范围，不用浮动派生）；关闭可以无 actual 关联。
 * fulfillAmount 必须关联真实 actual 归属并校验同申请来源/同原蓝容量，不凭孤立金额事件伪称已兑现。
 * 更正事件只存依据/目标，不复制 JSON 票面；旧值权威历史由宿主 audit 负责。
 */
export type InvoiceAdjustment =
  | { readonly id: string; readonly type: "closeQuantity"; readonly requestSourceId: string; readonly quantity: string; readonly evidence: string; readonly date: string | null }
  | { readonly id: string; readonly type: "closeRemaining"; readonly requestSourceId: string; readonly quantity: string; readonly netAmount: string; readonly taxAmount: string; readonly grossAmount: string; readonly evidence: string; readonly date: string | null }
  | { readonly id: string; readonly type: "fulfillAmount"; readonly requestSourceId: string; readonly allocationId: string; readonly netAmount: string; readonly taxAmount: string; readonly grossAmount: string; readonly evidence: string; readonly date: string | null }
  | { readonly id: string; readonly type: "confirmRequest"; readonly requestId: string; readonly evidence: string; readonly date: string | null }
  | { readonly id: string; readonly type: "closeRequest"; readonly requestId: string; readonly evidence: string; readonly date: string | null }
  | { readonly id: string; readonly type: "cancelRequest"; readonly requestId: string; readonly evidence: string; readonly date: string | null }
  | { readonly id: string; readonly type: "correctInvoice"; readonly invoiceId: ActualInvoiceId; readonly evidence: string; readonly date: string | null };

/** 开票循环事实集合（只有源事实 + 外部真实单据行索引，供来源归属闭合验证）。 */
export interface InvoiceFacts {
  readonly requests: readonly InvoiceRequest[];
  readonly requestLines: readonly InvoiceRequestLine[];
  readonly requestSources: readonly InvoiceRequestSource[];
  readonly invoices: readonly ActualInvoice[];
  readonly invoiceLines: readonly ActualInvoiceLine[];
  readonly allocations: readonly InvoiceAllocation[];
  readonly adjustments: readonly InvoiceAdjustment[];
  readonly documents: readonly DocumentLineIndex[];
}

export function emptyInvoiceFacts(): InvoiceFacts {
  return { requests: [], requestLines: [], requestSources: [], invoices: [], invoiceLines: [], allocations: [], adjustments: [], documents: [] };
}

// ============================== 结构校验（字段级；跨实体行为校验在 invoice.ts） ==============================

function requireIdString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > ID_MAX_LENGTH)
    throw new DomainError("fact_id_format", `${field} 必须是非空且 ≤${ID_MAX_LENGTH} 字符的字符串：${JSON.stringify(value)}`);
  return value;
}

function parseQuantityValue(value: string, field: string, allowNegative: boolean) {
  try {
    return parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative });
  } catch (error) {
    if (error instanceof DomainError) throw new DomainError(error.code, `${field}: ${error.message}`);
    throw error;
  }
}

function parsePriceValue(value: string, field: string, allowNegative: boolean) {
  try {
    return parseDecimal(value, { maxScale: PRICE_MAX_SCALE, allowNegative });
  } catch (error) {
    if (error instanceof DomainError) throw new DomainError(error.code, `${field}: ${error.message}`);
    throw error;
  }
}

function parseRateValue(value: string, field: string): void {
  const parsed = parseDecimal(value, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false });
  const scale = Math.max(parsed.scale, 1);
  const magnitude = BigInt(parsed.digits) * 10n ** BigInt(scale - parsed.scale);
  if (magnitude >= 10n ** BigInt(scale)) throw new DomainError("tax_rate_range", `${field} 必须满足 0 ≤ rate < 1：${value}`);
}

/** 无币种上下文的最小单位整数字符串校验（金额格式与精确范围）。 */
export function parseMinorUnits(value: string, field: string): bigint {
  if (typeof value !== "string" || !/^-?(?:0|[1-9][0-9]*)$/.test(value))
    throw new DomainError("amount_format", `${field} 必须是整数最小单位字符串：${JSON.stringify(value)}`);
  const amount = BigInt(value);
  const abs = amount < 0n ? -amount : amount;
  if (abs > AMOUNT_MAX_ABS) throw new DomainError("amount_range", `${field} 超出精确范围：${value}`);
  return amount;
}

function parseMoneyWithCurrency(value: string, field: string, currency: string): bigint {
  try {
    return parseAmountMinor(value, currency);
  } catch (error) {
    if (error instanceof DomainError) throw new DomainError(error.code, `${field}: ${error.message}`);
    throw error;
  }
}

export function validateInvoiceRequest(request: InvoiceRequest): void {
  requireIdString(request.id, "申请 id");
  if (request.kind !== "invoiceRequest") throw new DomainError("request_kind", `申请 kind 非法：${JSON.stringify(request.kind)}`);
  if (request.direction !== "blue" && request.direction !== "red")
    throw new DomainError("request_direction", `申请方向非法：${JSON.stringify(request.direction)}`);
  if (typeof request.requestNo !== "string" || request.requestNo.length === 0)
    throw new DomainError("request_no", "申请号必须是非空字符串");
  calendarDate(request.date);
  currencyMinorScale(request.currency);
  if (request.status !== "draft" && request.status !== "confirmed" && request.status !== "closed" && request.status !== "cancelled")
    throw new DomainError("request_status", `申请状态非法：${JSON.stringify(request.status)}`);
  if (request.customerCode !== null && (typeof request.customerCode !== "string" || request.customerCode.length === 0))
    throw new DomainError("request_customer_code", "客户码快照必须是非空字符串或 null");
  if (request.lineIds.length === 0) throw new DomainError("request_lines_empty", "开票申请至少包含一行");
  for (const lineId of request.lineIds) ids.line(lineId);
  if (new Set(request.lineIds).size !== request.lineIds.length)
    throw new DomainError("request_line_ids", "申请 lineIds 不得重复");
  if (request.projectId !== null) ids.project(request.projectId);
  if (request.packageId !== null) ids.package(request.packageId);
  if (request.agreementId !== null) ids.agreement(request.agreementId);
}

/** 金额三项：全 null（draft）或全齐全；部分缺失拒绝。返回金额是否齐全。 */
export function requestLineAmountsKnown(line: InvoiceRequestLine): boolean {
  const amounts = [line.expectedNetAmount, line.expectedTaxAmount, line.expectedGrossAmount];
  const known = amounts.filter((value) => value !== null).length;
  if (known !== 0 && known !== 3)
    throw new DomainError("request_amount_partial", "申请行金额必须三项齐全或三项全 null（draft：数量已知、金额未知）；部分金额缺失拒绝");
  return known === 3;
}

export function validateInvoiceRequestLine(line: InvoiceRequestLine): void {
  ids.line(line.id);
  requireIdString(line.requestId, "申请行 requestId");
  if (!Number.isInteger(line.order) || line.order < 1 || line.order > LINE_ORDER_MAX)
    throw new DomainError("line_order", `申请行 order 必须是 1..${LINE_ORDER_MAX} 的整数`);
  if (line.basis !== "quantity" && line.basis !== "amount")
    throw new DomainError("request_basis", `申请行类型非法：${JSON.stringify(line.basis)}`);
  if (line.basis === "quantity") {
    if (line.quantity === null) throw new DomainError("request_quantity_required", "数量型申请行必须有 Q>0 数量");
    const quantity = parseQuantityValue(line.quantity, "申请行数量", false);
    if (quantity.digits === "0") throw new DomainError("request_quantity_positive", `数量型申请行数量必须 Q>0：${line.quantity}`);
  } else {
    // 金额型（priceDiscount）：正式行 quantity 显式 0（类型即区分，不猜实际票面数量）；仅 draft 未录数量才可 null。
    if (line.quantity !== null) {
      const parsed = parseQuantityValue(line.quantity, "金额型申请行数量", false);
      if (parsed.digits !== "0")
        throw new DomainError("amount_basis_quantity", `金额型申请行 quantity 只能为显式 0（正式）或 null（draft 未录）：${line.quantity}`);
    }
    if (requestLineAmountsKnown(line) && line.quantity === null)
      throw new DomainError("amount_basis_quantity", "正式（金额齐全）金额型申请行必须显式 quantity=\"0\"；兑现/关闭只用金额事件");
  }
  currencyMinorScale(line.currency);
  if (requestLineAmountsKnown(line)) {
    const net = parseMoneyWithCurrency(line.expectedNetAmount as string, "expectedNetAmount", line.currency);
    const tax = parseMoneyWithCurrency(line.expectedTaxAmount as string, "expectedTaxAmount", line.currency);
    const gross = parseMoneyWithCurrency(line.expectedGrossAmount as string, "expectedGrossAmount", line.currency);
    if (net + tax !== gross) throw new DomainError("amount_inconsistent", "申请行净额+税额必须等于总额");
    if (net < 0n || tax < 0n || gross < 0n)
      throw new DomainError("request_amount_sign", "申请行金额必须是非负幅值（蓝/红语义由申请 direction 区分，不存负数再翻号）");
  }
  if (line.materialId !== null) ids.material(line.materialId);
  if (line.customerMaterialCode !== null && (typeof line.customerMaterialCode !== "string" || line.customerMaterialCode.length === 0))
    throw new DomainError("request_customer_material_code", "行级客户物料编码必须是非空字符串或 null");
  if (typeof line.materialName !== "string" || line.materialName.length === 0)
    throw new DomainError("request_material_name", "申请行必须保留当时物料名称快照（非空）");
  if (typeof line.materialUnit !== "string" || line.materialUnit.length === 0)
    throw new DomainError("request_material_unit", "申请行必须保留当时单位快照（非空）");
  const snapshot = line.priceSnapshot;
  if (snapshot.taxBasis !== "exclusive" && snapshot.taxBasis !== "inclusive")
    throw new DomainError("line_tax_basis", `申请行价格快照价税口径非法：${JSON.stringify(snapshot.taxBasis)}`);
  if (snapshot.unitPrice !== null) parsePriceValue(snapshot.unitPrice, "价格快照 unitPrice", false);
  if (snapshot.inclusiveUnitPrice !== null) parsePriceValue(snapshot.inclusiveUnitPrice, "价格快照 inclusiveUnitPrice", false);
  if (snapshot.taxRate !== null) parseRateValue(snapshot.taxRate, "价格快照 taxRate");
}

export function validateActualInvoice(invoice: ActualInvoice): void {
  ids.actualInvoice(invoice.id);
  if (invoice.kind !== "actualInvoice") throw new DomainError("invoice_kind", `票据 kind 非法：${JSON.stringify(invoice.kind)}`);
  if (invoice.direction !== "blue" && invoice.direction !== "red")
    throw new DomainError("invoice_direction", `票据方向非法：${JSON.stringify(invoice.direction)}`);
  if (typeof invoice.invoiceNo !== "string" || invoice.invoiceNo.length === 0)
    throw new DomainError("invoice_no", "票据号码必须是非空字符串");
  if (invoice.invoiceCode !== null && (typeof invoice.invoiceCode !== "string" || invoice.invoiceCode.length === 0))
    throw new DomainError("invoice_code", "票据代码必须是非空字符串或 null");
  calendarDate(invoice.date);
  currencyMinorScale(invoice.currency);
  if (invoice.signConvention !== "signed" && invoice.signConvention !== "magnitude")
    throw new DomainError("sign_convention", `票面符号载体声明非法：${JSON.stringify(invoice.signConvention)}`);
  if (invoice.direction === "blue" && invoice.originalInvoiceId !== null)
    throw new DomainError("invoice_original_blue", "蓝票不能携带原蓝关联");
  if (invoice.originalInvoiceId !== null) ids.actualInvoice(invoice.originalInvoiceId);
  if (invoice.lineIds.length === 0) throw new DomainError("invoice_lines_empty", "实际票据至少包含一行");
  for (const lineId of invoice.lineIds) ids.line(lineId);
  if (new Set(invoice.lineIds).size !== invoice.lineIds.length)
    throw new DomainError("invoice_line_ids", "票据 lineIds 不得重复");
  if (invoice.agreementId !== null) ids.agreement(invoice.agreementId);
  if (invoice.packageId !== null) ids.package(invoice.packageId);
}

/** raw carrier 符号约束：magnitude 载体全部非负（已负红额拒绝，不再二次取负）；
 * signed 载体原值保留——异常 signed 红票可登记待核对，内部归属由行为层效果一致性守卫拒绝。 */
export function validateActualInvoiceLine(line: ActualInvoiceLine, invoice: ActualInvoice): void {
  ids.line(line.id);
  ids.actualInvoice(line.invoiceId);
  if (line.invoiceId !== invoice.id) throw new DomainError("line_invoice_mismatch", `行 ${line.id} 不属于票据 ${invoice.id}`);
  if (!Number.isInteger(line.order) || line.order < 1 || line.order > LINE_ORDER_MAX)
    throw new DomainError("line_order", `票面行 order 必须是 1..${LINE_ORDER_MAX} 的整数`);
  if (typeof line.faceName !== "string" || line.faceName.length === 0)
    throw new DomainError("face_name", "票面名称必须是非空字符串（原样保留）");
  if (line.materialId !== null) ids.material(line.materialId);
  if (invoice.direction === "red") {
    if (line.redKind !== null && line.redKind !== "priceDiscount" && line.redKind !== "physicalReturn")
      throw new DomainError("red_kind_required", `红票行 redKind 非法（priceDiscount/physicalReturn/null=未分类）：${JSON.stringify(line.redKind)}`);
  } else if (line.redKind !== null) {
    throw new DomainError("red_kind_blue_null", "蓝票行 redKind 必须为 null");
  }
  const quantity = parseQuantityValue(line.quantity, "票面数量", true);
  const unitPrice = line.unitPrice === null ? null : parsePriceValue(line.unitPrice, "票面单价", true);
  if (line.taxRate !== null) parseRateValue(line.taxRate, "票面税率");
  const net = parseMoneyWithCurrency(line.netAmount, "票面净额", invoice.currency);
  const tax = parseMoneyWithCurrency(line.taxAmount, "票面税额", invoice.currency);
  const gross = parseMoneyWithCurrency(line.grossAmount, "票面总额", invoice.currency);
  if (net + tax !== gross) throw new DomainError("amount_inconsistent", "票面行净额+税额必须等于总额");
  if (invoice.signConvention === "magnitude") {
    if (quantity.sign < 0 && quantity.digits !== "0")
      throw new DomainError("magnitude_negative", `票面数量声明为幅值载体却携带负数：${line.quantity}`);
    if (unitPrice !== null && unitPrice.sign < 0 && unitPrice.digits !== "0")
      throw new DomainError("magnitude_negative", `票面单价声明为幅值载体却携带负数：${line.unitPrice}`);
    if (net < 0n || tax < 0n || gross < 0n)
      throw new DomainError("magnitude_negative", "票面金额声明为幅值载体却携带负数（已经负的红额不能再取负）");
  }
}

export function validateAllocationOwner(owner: AllocationOwner): void {
  const kind = (owner as { kind?: unknown }).kind;
  const field = (key: string): string => (owner as Record<string, unknown>)[key] as string;
  switch (kind) {
    case "requestSource":
      requireIdString(field("requestId"), "归属 requestId");
      requireIdString(field("requestSourceId"), "归属 requestSourceId");
      return;
    case "planItem":
      ids.planVersion(field("planVersionId"));
      ids.planItem(field("planItemId"));
      return;
    case "columnBatch":
      ids.columnBatch(field("columnBatchId"));
      return;
    case "obligation":
      ids.obligation(field("obligationId"));
      return;
    case "project":
      ids.project(field("projectId"));
      return;
    default:
      throw new DomainError("owner_kind", `归属 owner kind 非法（有界联合之外）：${JSON.stringify(kind)}`);
  }
}

export function validateInvoiceRequestSource(source: InvoiceRequestSource, basis: RequestLineBasis, agreementId: AgreementId | null): void {
  requireIdString(source.id, "来源 id");
  ids.line(source.requestLineId);
  // 逐来源持久 DTO 边界：四字段非负幅值、净+税=总（相互抵消/负数不因合计守恒而放行）。
  const quantity = parseQuantityValue(source.quantity, "来源数量", false);
  if (basis === "quantity" ? quantity.digits === "0" : quantity.digits !== "0")
    throw new DomainError("source_quantity_basis", "数量型来源必须 Q>0，金额型来源必须显式 Q=0");
  const net = parseMinorUnits(source.netAmount, "来源净额");
  const tax = parseMinorUnits(source.taxAmount, "来源税额");
  const gross = parseMinorUnits(source.grossAmount, "来源总额");
  if (net < 0n || tax < 0n || gross < 0n)
    throw new DomainError("source_range", "申请来源金额必须为非负幅值（负数不因合计抵消而合法）");
  if (net + tax !== gross)
    throw new DomainError("amount_inconsistent", "申请来源净额+税额必须等于总额");
  if ((source.source === null) === (source.originalBlueAllocationId === null))
    throw new DomainError("request_source_ref", `来源 ${source.id} 必须恰居其一：typed SourceRef（蓝申请）或原蓝归属引用（红申请）`);
  if (source.source !== null) validateSourceRef(source.source);
  else requireIdString(source.originalBlueAllocationId as string, "来源原蓝归属引用");
  if (source.projectId !== null) ids.project(source.projectId);
  if (source.packageId !== null) ids.package(source.packageId);
  if (source.agreementId !== null) ids.agreement(source.agreementId);
  if (agreementId !== null && source.agreementId !== null && agreementId !== source.agreementId)
    throw new DomainError("request_source_contract_mismatch", "申请来源与申请头的已知合同必须一致");
  if (source.obligationId !== null) ids.obligation(source.obligationId);
  if (source.planVersionId !== null) ids.planVersion(source.planVersionId);
  if (source.planItemId !== null) ids.planItem(source.planItemId);
  // 真实关系一致性：kind=obligation/planItem 时关系字段必填且与 SourceRef 一致。
  if (source.source?.kind === "obligation" && source.obligationId !== source.source.obligationId)
    throw new DomainError("source_relation", "kind=obligation 的来源必须保存一致的真实商业义务关系");
  if (source.source?.kind === "planItem" && (source.planVersionId !== source.source.planVersionId || source.planItemId !== source.source.planItemId))
    throw new DomainError("source_relation", "kind=planItem 的来源必须保存一致的真实计划项关系");
}

export function validateInvoiceAllocation(allocation: InvoiceAllocation): void {
  requireIdString(allocation.id, "归属 id");
  ids.actualInvoice(allocation.invoiceId);
  ids.line(allocation.lineId);
  validateAllocationOwner(allocation.owner);
  if (allocation.originalBlueAllocationId !== null) requireIdString(allocation.originalBlueAllocationId, "原蓝归属引用");
  parseQuantityValue(allocation.quantityEffect, "归属数量效果", true);
  const net = parseMinorUnits(allocation.netAmount, "归属净额");
  const tax = parseMinorUnits(allocation.taxAmount, "归属税额");
  const gross = parseMinorUnits(allocation.grossAmount, "归属总额");
  if (net + tax !== gross) throw new DomainError("amount_inconsistent", "归属净额+税额必须等于总额");
  if (allocation.projectId !== null) ids.project(allocation.projectId);
  if (allocation.packageId !== null) ids.package(allocation.packageId);
  if (allocation.agreementId !== null) ids.agreement(allocation.agreementId);
  if (allocation.obligationId !== null) ids.obligation(allocation.obligationId);
  if (allocation.applicationSourceId !== null) requireIdString(allocation.applicationSourceId, "归属继承申请来源引用");
  const sourceId = allocation.owner.kind === "requestSource" ? allocation.owner.requestSourceId : null;
  if (allocation.applicationSourceId !== sourceId)
    throw new DomainError("allocation_source_mismatch", "applicationSourceId 必须由 requestSource owner 唯一派生；其它 owner 为 null");
}

export function validateInvoiceAdjustment(adjustment: InvoiceAdjustment): void {
  requireIdString(adjustment.id, "事件 id");
  if (typeof adjustment.evidence !== "string" || adjustment.evidence.trim().length === 0)
    throw new DomainError("evidence_required", "处置事件必须携带非空依据");
  if (adjustment.date !== null) calendarDate(adjustment.date);
  switch (adjustment.type) {
    case "closeQuantity": {
      requireIdString(adjustment.requestSourceId, "事件 requestSourceId");
      const quantity = parseQuantityValue(adjustment.quantity, "关闭数量", false);
      if (quantity.digits === "0") throw new DomainError("closure_quantity", "关闭数量必须 Q>0");
      return;
    }
    case "closeRemaining": {
      requireIdString(adjustment.requestSourceId, "事件 requestSourceId");
      // 捕获的关闭四范围：非负幅值、净+税=总（数量型金额份额/金额型剩余金额，数量可为 0）。
      const quantity = parseQuantityValue(adjustment.quantity, "关闭剩余数量", false);
      const net = parseMinorUnits(adjustment.netAmount, "关闭剩余净额");
      const tax = parseMinorUnits(adjustment.taxAmount, "关闭剩余税额");
      const gross = parseMinorUnits(adjustment.grossAmount, "关闭剩余总额");
      if (net < 0n || tax < 0n || gross < 0n)
        throw new DomainError("source_range", "关闭剩余捕获范围必须为非负幅值");
      if (net + tax !== gross) throw new DomainError("amount_inconsistent", "关闭剩余净额+税额必须等于总额");
      if (quantity.digits === "0" && net === 0n && tax === 0n && gross === 0n)
        throw new DomainError("closure_exceeds_remaining", "关闭剩余必须包含非零明确范围");
      return;
    }
    case "fulfillAmount": {
      requireIdString(adjustment.requestSourceId, "事件 requestSourceId");
      requireIdString(adjustment.allocationId, "兑现关联归属 allocationId");
      const net = parseMinorUnits(adjustment.netAmount, "兑现净额");
      const tax = parseMinorUnits(adjustment.taxAmount, "兑现税额");
      const gross = parseMinorUnits(adjustment.grossAmount, "兑现总额");
      if (net + tax !== gross) throw new DomainError("amount_inconsistent", "兑现净额+税额必须等于总额");
      if (net < 0n || tax < 0n || gross < 0n)
        throw new DomainError("fulfill_direction", "兑现金额必须是非负幅值");
      return;
    }
    case "confirmRequest":
    case "closeRequest":
    case "cancelRequest":
      requireIdString(adjustment.requestId, "事件 requestId");
      return;
    case "correctInvoice":
      ids.actualInvoice(adjustment.invoiceId);
      return;
    default:
      throw new DomainError("adjustment_type", `处置事件类型非法：${JSON.stringify((adjustment as { type: unknown }).type)}`);
  }
}
