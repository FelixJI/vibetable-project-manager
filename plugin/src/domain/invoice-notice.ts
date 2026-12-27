/**
 * 开票通知单（T01）纯快照数据集。
 * 不变量：
 * - 纯函数：不修改输入、不查数据库；已确认金额只原样保留并用既有 computeLineAmounts 复核，绝不重算覆盖。
 * - 规格型号 = 已确认客户物料编码；缺码/缺价/缺税率/缺金额是草稿缺项（draft + 逐行 issue），不是错误。
 * - 整单口径：任一 exclusive 单价含非零小数（unifiedTaxBasis）或任一行/混合口径含 inclusive → 统一 inclusive；
 *   否则 exclusive；空单 null。
 * - 含税展示单价只认两种依据：显式已确认含税价，或 4 位单价精度内可精确换算且重算金额与快照一致；
 *   否则不展示、不推造。
 * - 整单合计只逐行相加；任一行金额未知则合计为 null。UI/持久化是 Task6 后续；XLSX 与大写金额是 Task7。
 * - actual 票据行与损坏输入（非法数值/币种、重复 id/order、部分金额缺失、净+税≠总、混币种）抛 DomainError。
 */
import { compareDecimal, formatScaled, parseDecimal, toScaled, type ScaledDecimal } from "./decimal.ts";
import { computeLineAmounts, parseAmountMinor } from "./money.ts";
import { unifiedTaxBasis } from "./model.ts";
import { ids } from "./ids.ts";
import type { LineId } from "./ids.ts";
import type { LineCalculation, TaxBasis } from "./line.ts";
import {
  DECIMAL_MAX_DIGITS,
  DomainError,
  LINE_ORDER_MAX,
  PRICE_MAX_SCALE,
  QUANTITY_MAX_SCALE,
  TAX_RATE_MAX_SCALE,
  currencyMinorScale,
} from "./rules.ts";

/** 已选通知/申请真实行的显式快照；行字段语义沿用 BusinessLine，但不受其 calculation 分类约束。 */
export interface InvoiceNoticeLineSource {
  readonly id: LineId;
  readonly order: number;
  /** 可选来源标记：仅用于拒绝 "actual" 票据行；缺省按申请侧快照处理。 */
  readonly calculation?: LineCalculation | null;
  /** 物料显示名（T01 物料列）。 */
  readonly materialName: string;
  /** 已确认客户物料编码（T01 规格型号列）；未确认为 null。 */
  readonly customerMaterialCode: string | null;
  readonly unit: string;
  readonly currency: string;
  readonly quantity: string;
  /** 未确认为 null；明确免费为 "0"。 */
  readonly unitPrice: string | null;
  readonly taxBasis: TaxBasis;
  /** 未确认为 null；免税为 "0"。 */
  readonly taxRate: string | null;
  /** 已确认净/税/总（币种最小单位整数字符串）；三者须同 known 或同 null。 */
  readonly netAmount: string | null;
  readonly taxAmount: string | null;
  readonly grossAmount: string | null;
  /** 可选：已确认含税单价（≤4 位小数）；与原行/金额不一致时保留双方并标 draft 差异。 */
  readonly inclusiveUnitPrice?: string | null;
}

export type InvoiceNoticeIssueCode =
  | "customer_code_missing"
  | "unit_price_missing"
  | "tax_rate_missing"
  | "amounts_unknown"
  | "amounts_mismatch"
  | "inclusive_price_unproven"
  | "inclusive_price_conflict";

/** 逐行缺项/差异（草稿原因）；detail 面向用户，须简洁可行动。 */
export interface InvoiceNoticeIssue {
  readonly code: InvoiceNoticeIssueCode;
  readonly detail: string;
}

/** 展示单价依据：原行口径价 / 显式已确认含税价 / 精确换算价；null = 无依据可展示。 */
export type InvoiceNoticePriceSource = "original" | "confirmedInclusive" | "exactConverted";

export interface InvoiceNoticeRow {
  readonly id: LineId;
  readonly order: number;
  readonly materialName: string;
  /** 规格型号输出口径 = 已确认客户物料编码；未确认为 null。 */
  readonly spec: string | null;
  readonly unit: string;
  readonly currency: string;
  readonly quantity: string;
  /** 原行口径单价，原样保留。 */
  readonly unitPrice: string | null;
  readonly taxBasis: TaxBasis;
  readonly taxRate: string | null;
  /** 整单口径一致的展示单价；无依据时不展示。 */
  readonly displayUnitPrice: string | null;
  readonly displayUnitPriceSource: InvoiceNoticePriceSource | null;
  readonly netAmount: string | null;
  readonly taxAmount: string | null;
  readonly grossAmount: string | null;
  readonly issues: readonly InvoiceNoticeIssue[];
}

/** 整单合计：只逐行相加；任一行金额未知 → 全部 null。 */
export interface InvoiceNoticeTotals {
  readonly netAmount: string | null;
  readonly taxAmount: string | null;
  readonly grossAmount: string | null;
}

export interface InvoiceNoticeDataset {
  /** 整单统一价税口径（对应 InvoiceApplication.unifiedTaxBasisDisplay）；空单为 null。 */
  readonly taxBasis: TaxBasis | null;
  /** 口径对应的标题：调用方据此同步表头与附注；空单为 null。 */
  readonly priceTitle: string | null;
  readonly amountTitle: string | null;
  readonly currency: string | null;
  readonly rows: readonly InvoiceNoticeRow[];
  readonly totals: InvoiceNoticeTotals;
  /** true = 存在缺项/差异或空单：草稿，不得作为正式开票依据。 */
  readonly draft: boolean;
}

const NOTICE_PRICE_TITLES: Readonly<Record<TaxBasis, string>> = { exclusive: "单价（无税）", inclusive: "单价（含税）" };
const NOTICE_AMOUNT_TITLES: Readonly<Record<TaxBasis, string>> = { exclusive: "金额（无税）", inclusive: "金额（价税合计）" };

function parseQuantityValue(value: string): ScaledDecimal {
  return parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
}

function parsePriceValue(value: string): ScaledDecimal {
  return parseDecimal(value, { maxScale: PRICE_MAX_SCALE, allowNegative: false });
}

/** 税率范围 0 ≤ rate < 1（与 line.ts 同合同）；0（免税）合法。 */
function parseTaxRateValue(value: string): ScaledDecimal {
  const parsed = parseDecimal(value, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false });
  const scale = Math.max(parsed.scale, 1);
  const magnitude = BigInt(parsed.digits) * 10n ** BigInt(scale - parsed.scale);
  if (magnitude >= 10n ** BigInt(scale)) throw new DomainError("tax_rate_range", `税率必须满足 0 ≤ rate < 1：${value}`);
  return parsed;
}

/** 损坏输入校验（抛 DomainError）；普通缺项不在此处理。 */
function validateSourceLine(line: InvoiceNoticeLineSource, seenIds: Set<string>, seenOrders: Set<number>): void {
  ids.line(line.id); // ln_ 前缀与格式
  if (seenIds.has(line.id)) throw new DomainError("line_id_duplicate", `通知单内行 ID 重复：${line.id}`);
  seenIds.add(line.id);
  if (!Number.isInteger(line.order) || line.order < 1 || line.order > LINE_ORDER_MAX)
    throw new DomainError("line_order", `行序号必须是 1..${LINE_ORDER_MAX} 的整数`);
  if (seenOrders.has(line.order)) throw new DomainError("line_order", `通知单内行 order 重复：${line.order}`);
  seenOrders.add(line.order);
  const calculation = line.calculation ?? null;
  if (calculation === "actual")
    throw new DomainError("actual_forbidden", "开票通知不得使用 actual 票据行生成/重算申请；票面金额是外部事实");
  if (calculation !== null && calculation !== "computed" && calculation !== "pendingPrice")
    throw new DomainError("line_calculation", `非法行计算类别：${String(calculation)}`);
  if (typeof line.materialName !== "string" || line.materialName.trim().length === 0 || line.materialName.length > 128)
    throw new DomainError("notice_material_name", "物料显示名必须是非空 ≤128 字符");
  if (line.customerMaterialCode !== null && (typeof line.customerMaterialCode !== "string" || line.customerMaterialCode.trim().length === 0 || line.customerMaterialCode.length > 64))
    throw new DomainError("notice_customer_code", "客户物料编码必须是非空 ≤64 字符或 null（未确认用 null 表示）");
  if (typeof line.unit !== "string" || line.unit.trim().length === 0 || line.unit.length > 32)
    throw new DomainError("notice_unit", "单位必须是非空 ≤32 字符");
  if (line.taxBasis !== "exclusive" && line.taxBasis !== "inclusive")
    throw new DomainError("line_tax_basis", `非法价税口径：${String(line.taxBasis)}`);
  currencyMinorScale(line.currency); // 未知币种拒绝
  parseQuantityValue(line.quantity);
  if (line.unitPrice !== null) parsePriceValue(line.unitPrice);
  const confirmedInclusive = line.inclusiveUnitPrice ?? null;
  if (confirmedInclusive !== null) parsePriceValue(confirmedInclusive);
  if (line.taxRate !== null) parseTaxRateValue(line.taxRate);
  const net = line.netAmount ?? null;
  const tax = line.taxAmount ?? null;
  const gross = line.grossAmount ?? null;
  const known = net !== null && tax !== null && gross !== null;
  const blank = net === null && tax === null && gross === null;
  if (!known && !blank) throw new DomainError("amount_missing", "行金额净/税/总必须同时已知或同时为 null（部分缺失是损坏输入）");
  if (calculation === "pendingPrice") {
    if (line.unitPrice !== null) throw new DomainError("pending_price", "未知价格行的单价必须为 null");
    if (!blank) throw new DomainError("pending_price", "未知价格行保留未知金额（null），不得伪造金额");
  }
  if (known) {
    const netMinor = parseAmountMinor(net, line.currency);
    const taxMinor = parseAmountMinor(tax, line.currency);
    const grossMinor = parseAmountMinor(gross, line.currency);
    if (netMinor + taxMinor !== grossMinor) throw new DomainError("amount_inconsistent", "净额+税额必须等于总额（整行一致）");
  }
}

/** 整单口径：unifiedTaxBasis 触发或任一/混合 inclusive → 统一 inclusive；空单 null。 */
function determineDocumentBasis(lines: readonly InvoiceNoticeLineSource[]): TaxBasis | null {
  if (lines.length === 0) return null;
  if (unifiedTaxBasis(lines) === "inclusive") return "inclusive";
  if (lines.some((line) => line.taxBasis === "inclusive")) return "inclusive";
  return "exclusive";
}

/** exclusive ×(1+rate) 的 BigInt 精确积；仅在 4 位单价精度与有效数字合同内精确可表示时返回，否则 null。 */
function exactInclusivePrice(price: ScaledDecimal, rate: ScaledDecimal): string | null {
  const rateFactor = 10n ** BigInt(rate.scale);
  const numerator = BigInt(price.digits) * (rateFactor + BigInt(rate.digits));
  const denominator = 10n ** BigInt(price.scale + rate.scale);
  const scaled = numerator * 10n ** BigInt(PRICE_MAX_SCALE);
  if (scaled % denominator !== 0n) return null;
  let value = scaled / denominator;
  let scale = PRICE_MAX_SCALE;
  while (scale > 0 && value % 10n === 0n) {
    value /= 10n;
    scale -= 1;
  }
  if (value.toString().length > DECIMAL_MAX_DIGITS) return null;
  return formatScaled({ value, scale });
}

/** 用既有 computeLineAmounts 按给定口径/单价整行重算，与快照净/税/总精确比对（只读，不改金额引擎）。 */
function amountsMatch(
  quantity: string,
  currency: string,
  taxBasis: TaxBasis,
  taxRate: string,
  unitPrice: string,
  amounts: { readonly net: bigint; readonly tax: bigint; readonly gross: bigint },
): boolean {
  const recomputed = computeLineAmounts(
    { quantity, unitPrice, taxBasis, taxRate, currency },
    {
      quantity: toScaled(parseQuantityValue(quantity)),
      unitPrice: toScaled(parsePriceValue(unitPrice)),
      taxRate: toScaled(parseTaxRateValue(taxRate)),
    },
  );
  return recomputed.net === amounts.net && recomputed.tax === amounts.tax && recomputed.gross === amounts.gross;
}

function parseRowAmounts(line: InvoiceNoticeLineSource): { readonly net: bigint; readonly tax: bigint; readonly gross: bigint } | null {
  const net = line.netAmount ?? null;
  const tax = line.taxAmount ?? null;
  const gross = line.grossAmount ?? null;
  if (net === null || tax === null || gross === null) return null;
  return { net: BigInt(net), tax: BigInt(tax), gross: BigInt(gross) };
}

interface DisplayPrice {
  readonly price: string | null;
  readonly source: InvoiceNoticePriceSource | null;
}

/** 解析整单口径下的展示单价；缺依据写入 issues（不 throw）。 */
function resolveDisplayPrice(
  line: InvoiceNoticeLineSource,
  basis: TaxBasis | null,
  amounts: { readonly net: bigint; readonly tax: bigint; readonly gross: bigint } | null,
  issues: Array<InvoiceNoticeIssue>,
): DisplayPrice {
  const unitPrice = line.unitPrice ?? null;
  const confirmed = line.inclusiveUnitPrice ?? null;
  const taxRate = line.taxRate ?? null;
  if (unitPrice === null) return { price: null, source: null };
  if (basis === null || basis === "exclusive") return { price: unitPrice, source: "original" };
  if (line.taxBasis === "inclusive") {
    if (confirmed !== null && compareDecimal(parsePriceValue(confirmed), parsePriceValue(unitPrice)) !== 0)
      issues.push({ code: "inclusive_price_conflict", detail: "已确认含税单价与原行含税单价不一致，请核对" });
    return { price: unitPrice, source: "original" };
  }
  // exclusive 行在整单含税口径下：显式确认价优先
  if (confirmed !== null) {
    if (taxRate !== null && amounts !== null && !amountsMatch(line.quantity, line.currency, "inclusive", taxRate, confirmed, amounts))
      issues.push({ code: "inclusive_price_conflict", detail: "已确认含税单价与行金额不一致，请核对" });
    return { price: confirmed, source: "confirmedInclusive" };
  }
  if (taxRate === null || amounts === null) {
    issues.push({ code: "inclusive_price_unproven", detail: "含税单价缺少依据，请确认含税单价或核对无税单价与税率" });
    return { price: null, source: null };
  }
  const converted = exactInclusivePrice(parsePriceValue(unitPrice), parseTaxRateValue(taxRate));
  if (converted !== null && amountsMatch(line.quantity, line.currency, "inclusive", taxRate, converted, amounts))
    return { price: converted, source: "exactConverted" };
  issues.push({ code: "inclusive_price_unproven", detail: "含税单价缺少依据，请确认含税单价或核对无税单价与税率" });
  return { price: null, source: null };
}

function buildRow(line: InvoiceNoticeLineSource, basis: TaxBasis | null): InvoiceNoticeRow {
  const issues: Array<InvoiceNoticeIssue> = [];
  if (line.customerMaterialCode === null) issues.push({ code: "customer_code_missing", detail: "请补充客户物料编码" });
  const unitPrice = line.unitPrice ?? null;
  const taxRate = line.taxRate ?? null;
  if (unitPrice === null) issues.push({ code: "unit_price_missing", detail: "请补充单价；免费请填 0" });
  if (taxRate === null) issues.push({ code: "tax_rate_missing", detail: "请确认税率；免税请填 0" });
  const amounts = parseRowAmounts(line);
  if (amounts === null) issues.push({ code: "amounts_unknown", detail: "请确认本行金额" });
  // 可计算的原快照一律复核：单价/数量按原口径重算须与已确认净/税/总一致；只标差异，不改原值。
  if (unitPrice !== null && taxRate !== null && amounts !== null && !amountsMatch(line.quantity, line.currency, line.taxBasis, taxRate, unitPrice, amounts))
    issues.push({ code: "amounts_mismatch", detail: "单价/数量与行金额不一致，请核对" });
  const display = resolveDisplayPrice(line, basis, amounts, issues);
  return {
    id: line.id,
    order: line.order,
    materialName: line.materialName,
    spec: line.customerMaterialCode,
    unit: line.unit,
    currency: line.currency,
    quantity: line.quantity,
    unitPrice,
    taxBasis: line.taxBasis,
    taxRate,
    displayUnitPrice: display.price,
    displayUnitPriceSource: display.source,
    netAmount: line.netAmount ?? null,
    taxAmount: line.taxAmount ?? null,
    grossAmount: line.grossAmount ?? null,
    issues,
  };
}

function computeTotals(rows: readonly InvoiceNoticeRow[], currency: string | null): InvoiceNoticeTotals {
  if (rows.length === 0 || currency === null) return { netAmount: null, taxAmount: null, grossAmount: null };
  if (rows.some((row) => row.netAmount === null || row.taxAmount === null || row.grossAmount === null))
    return { netAmount: null, taxAmount: null, grossAmount: null };
  const sumOf = (pick: (row: InvoiceNoticeRow) => string | null): string =>
    rows.reduce((acc, row) => acc + parseAmountMinor(pick(row) ?? "0", currency), 0n).toString();
  return { netAmount: sumOf((row) => row.netAmount), taxAmount: sumOf((row) => row.taxAmount), grossAmount: sumOf((row) => row.grossAmount) };
}

/**
 * 由已选通知/申请真实行快照构建 T01 通知单数据集（纯函数）：
 * 不修改输入、不查数据库、不重算/覆盖已确认金额；合计只逐行相加。
 * 普通缺项以逐行 issue + draft 返回；actual 票据行与损坏输入抛 DomainError。
 */
export function buildInvoiceNoticeDataset(lines: readonly InvoiceNoticeLineSource[], amountOnlyHasInclusiveBasis = false): InvoiceNoticeDataset {
  const seenIds = new Set<string>();
  const seenOrders = new Set<number>();
  const currencies = new Set<string>();
  for (const line of lines) {
    validateSourceLine(line, seenIds, seenOrders);
    currencies.add(line.currency);
  }
  if (currencies.size > 1)
    throw new DomainError("notice_currency_mixed", `同一通知单不允许混币种：${[...currencies].join("/")}`);
  const basis = amountOnlyHasInclusiveBasis ? "inclusive" : determineDocumentBasis(lines);
  const rows = [...lines].sort((a, b) => a.order - b.order).map((line) => buildRow(line, basis));
  const currency = rows.length > 0 ? rows[0].currency : null;
  return {
    taxBasis: basis,
    priceTitle: basis === null ? null : NOTICE_PRICE_TITLES[basis],
    amountTitle: basis === null ? null : NOTICE_AMOUNT_TITLES[basis],
    currency,
    rows,
    totals: computeTotals(rows, currency),
    draft: rows.length === 0 || rows.some((row) => row.issues.length > 0),
  };
}
