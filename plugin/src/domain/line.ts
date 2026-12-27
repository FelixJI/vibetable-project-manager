/**
 * 真实业务行：每行有稳定 ID 与单据内顺序、独立材质/单位/币种/用途/价格依据版本。
 * calculation 判别三种行的可计算性：
 * - "computed"：可计价草稿/申请行，金额由数量×单价按规则整行计算（逐行独立舍入）；
 * - "pendingPrice"：价格未知的非票据物料行——保留未知金额（null），不被迫 0 也不一概拒绝；
 * - "actual"：实际票据行——票面金额是外部事实，只登记校验，任何入口不得重算覆盖。
 * 行结构（一行还是多行）决定舍入边界：10.2215×10 一行 102.22 分 vs 2+8 两行 102.21 分。
 */
import { compareDecimal, parseDecimal, toScaled, type ScaledDecimal } from "./decimal.ts";
import { computeLineAmounts, parseAmountMinor } from "./money.ts";
import { currencyMinorScale, LINE_ORDER_MAX, PRICE_MAX_SCALE, QUANTITY_MAX_SCALE, TAX_RATE_MAX_SCALE, DomainError } from "./rules.ts";
import type { LineId, MaterialRef, PriceVersionRef } from "./ids.ts";

export type TaxBasis = "exclusive" | "inclusive";
export const LINE_PURPOSES = ["normal", "gift", "afterSales", "repairRecycle", "salesReturn"] as const;
export type LinePurpose = (typeof LINE_PURPOSES)[number];

export function readLinePurpose(value: unknown): LinePurpose {
  const purpose = LINE_PURPOSES.find(item => item === value);
  if (!purpose) throw new DomainError("line_purpose", "非法用途，请选择有效的物料行用途");
  return purpose;
}

export function readTaxBasis(value: unknown): TaxBasis {
  if (value !== "exclusive" && value !== "inclusive")
    throw new DomainError("line_tax_basis", "非法价税口径，请选择含税或无税单价");
  return value;
}
export type LineCalculation = "computed" | "pendingPrice" | "actual";

/** 价格依据：版本与出处快照；版本不同/单价不同的行不允许静默合并。versionId 引用 PriceVersion 实体。 */
export interface PriceBasis {
  readonly versionId: PriceVersionRef | null;
  readonly sourceNote: string | null;
}

export interface BusinessLine {
  readonly id: LineId;
  /** 单据内稳定顺序，从 1 开始；合拆行是显式动作，不改变其他行顺序语义。 */
  readonly order: number;
  readonly calculation: LineCalculation;
  readonly materialId: MaterialRef;
  readonly unit: string;
  readonly currency: string;
  readonly purpose: LinePurpose;
  readonly priceBasis: PriceBasis;
  readonly quantity: string;
  /** null = 价格未知（不能当免费 0）；"0" = 明确免费。 */
  readonly unitPrice: string | null;
  readonly taxBasis: TaxBasis;
  readonly taxRate: string | null;
  /** pendingPrice 行为 null（未知金额）；computed/actual 为最小单位整数字符串。 */
  readonly netAmount: string | null;
  readonly taxAmount: string | null;
  readonly grossAmount: string | null;
}

function parseQuantity(value: string, allowNegative: boolean): ScaledDecimal {
  return parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative });
}

function parsePrice(value: string): ScaledDecimal {
  return parseDecimal(value, { maxScale: PRICE_MAX_SCALE, allowNegative: false });
}

/** 税率范围 0 ≤ rate < 1（rules 合同上界）：1 及以上拒绝；0（免税）与合法小数通过；null=未知，绝不转 0。 */
function parseTaxRateValue(value: string): ScaledDecimal {
  const parsed = parseDecimal(value, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false });
  const scale = Math.max(parsed.scale, 1);
  const magnitude = BigInt(parsed.digits) * 10n ** BigInt(scale - parsed.scale);
  if (magnitude >= 10n ** BigInt(scale)) throw new DomainError("tax_rate_range", `税率必须满足 0 ≤ rate < 1：${value}`);
  return parsed;
}

export function validateLineCommon(line: BusinessLine, allowNegativeQuantity: boolean): void {
  if (!Number.isInteger(line.order) || line.order < 1 || line.order > LINE_ORDER_MAX)
    throw new DomainError("line_order", `行序号必须是 1..${LINE_ORDER_MAX} 的整数`);
  currencyMinorScale(line.currency);
  readLinePurpose(line.purpose);
  readTaxBasis(line.taxBasis);
  parseQuantity(line.quantity, allowNegativeQuantity);
  if (line.unitPrice !== null) parsePrice(line.unitPrice);
  if (line.taxRate !== null) parseTaxRateValue(line.taxRate);
  switch (line.calculation) {
    case "pendingPrice":
      if (line.unitPrice !== null) throw new DomainError("pending_price", "未知价格行的单价必须为 null");
      if (line.netAmount !== null || line.taxAmount !== null || line.grossAmount !== null)
        throw new DomainError("pending_price", "未知价格行保留未知金额（null），不得伪造金额");
      return;
    case "computed":
    case "actual": {
      if (line.netAmount === null || line.taxAmount === null || line.grossAmount === null)
        throw new DomainError("amount_missing", `${line.calculation} 行金额必须已知`);
      if (line.calculation === "computed" && line.unitPrice === null)
        throw new DomainError("unit_price_unknown", "computed 行需要已知单价；未知价格行用 pendingPrice 或 actual 入口");
      const net = parseAmountMinor(line.netAmount, line.currency);
      const tax = parseAmountMinor(line.taxAmount, line.currency);
      const gross = parseAmountMinor(line.grossAmount, line.currency);
      if (net + tax !== gross) throw new DomainError("amount_inconsistent", "净额+税额必须等于总额（整行一致）");
      return;
    }
    default:
      throw new DomainError("line_calculation", `非法行计算类别：${String(line.calculation)}`);
  }
}

/** 通知/申请/计划行：金额由数量×单价按规则整行计算（逐行独立舍入）。 */
export function buildComputedLine(
  input: Omit<BusinessLine, "calculation" | "netAmount" | "taxAmount" | "grossAmount">,
): BusinessLine {
  if (input.unitPrice === null) throw new DomainError("unit_price_unknown", "计算行需要已知单价；未知价格(null)不能当作 0 参与计价");
  const quantity = toScaled(parseQuantity(input.quantity, true));
  const unitPrice = toScaled(parsePrice(input.unitPrice));
  const taxRate = input.taxRate === null ? null : toScaled(parseTaxRateValue(input.taxRate));
  const amounts = computeLineAmounts(
    { quantity: input.quantity, unitPrice: input.unitPrice, taxBasis: input.taxBasis, taxRate: input.taxRate, currency: input.currency },
    { quantity, unitPrice, taxRate: taxRate ?? { value: 0n, scale: 0 } },
  );
  const line: BusinessLine = {
    ...input,
    calculation: "computed",
    netAmount: amounts.net.toString(),
    taxAmount: amounts.tax.toString(),
    grossAmount: amounts.gross.toString(),
  };
  validateLineCommon(line, true);
  return line;
}

/** 价格未知的非票据物料行：保留未知金额，不被迫 0、不一概拒绝；只作草稿事实，不参与计价。 */
export function registerPendingPriceLine(
  input: Omit<BusinessLine, "calculation" | "unitPrice" | "netAmount" | "taxAmount" | "grossAmount">,
): BusinessLine {
  const line: BusinessLine = { ...input, calculation: "pendingPrice", unitPrice: null, netAmount: null, taxAmount: null, grossAmount: null };
  validateLineCommon(line, true);
  return line;
}

/** 实际票据行：金额是外部事实（票面金额），登记时校验净+税=总，绝不按通知价重算覆盖。 */
export function registerActualInvoiceLine(
  input: Omit<BusinessLine, "calculation" | "netAmount" | "taxAmount" | "grossAmount"> & {
    readonly netAmount: string;
    readonly taxAmount: string;
    readonly grossAmount: string;
  },
): BusinessLine {
  const line: BusinessLine = { ...input, calculation: "actual" };
  validateLineCommon(line, true);
  return line;
}

/** 单据行集合校验：ID 唯一、顺序恰为 1..n、每行合法。 */
export function validateDocumentLines(lines: readonly BusinessLine[]): void {
  const ids = new Set(lines.map((line) => line.id));
  if (ids.size !== lines.length) throw new DomainError("line_id_duplicate", "单据内行 ID 必须唯一");
  const orders = new Set(lines.map((line) => line.order));
  if (orders.size !== lines.length || lines.some((line) => !orders.has(line.order)))
    throw new DomainError("line_order", "单据内行 order 必须唯一");
  for (let index = 1; index <= lines.length; index += 1)
    if (!orders.has(index)) throw new DomainError("line_order", `单据行 order 必须连续覆盖 1..${lines.length}`);
  for (const line of lines) validateLineCommon(line, true);
}

/** 合并兼容性检查：材质/单位/币种/用途/价税口径/税率/价格版本/单价/计算类别一致才允许；返回原因，不改原行。 */
export interface MergeCheck {
  readonly ok: boolean;
  readonly reasons: ReadonlyArray<{ readonly code: string; readonly detail: string }>;
}

export function mergeCompatibility(lines: readonly BusinessLine[]): MergeCheck {
  if (lines.length < 2) return { ok: false, reasons: [{ code: "merge_needs_two_lines", detail: "合并至少需要两行" }] };
  const [first, ...rest] = lines;
  const reasons: Array<{ code: string; detail: string }> = [];
  for (const line of rest) {
    if (line.calculation !== first.calculation) reasons.push({ code: "calculation_differs", detail: `行类别不同：${first.calculation} vs ${line.calculation}` });
    if (line.materialId !== first.materialId) reasons.push({ code: "material_differs", detail: `材质不同：${first.materialId} vs ${line.materialId}` });
    if (line.unit !== first.unit) reasons.push({ code: "unit_differs", detail: `单位不同：${first.unit} vs ${line.unit}（不换算）` });
    if (line.currency !== first.currency) reasons.push({ code: "currency_differs", detail: `币种不同：${first.currency} vs ${line.currency}` });
    if (line.purpose !== first.purpose) reasons.push({ code: "purpose_differs", detail: `用途不同：${first.purpose} vs ${line.purpose}` });
    if (line.taxBasis !== first.taxBasis) reasons.push({ code: "tax_basis_differs", detail: `价税口径不同：${first.taxBasis} vs ${line.taxBasis}` });
    if (line.taxRate !== first.taxRate) reasons.push({ code: "tax_rate_differs", detail: `税率不同：${String(first.taxRate)} vs ${String(line.taxRate)}` });
    if (line.priceBasis.versionId !== first.priceBasis.versionId) reasons.push({ code: "price_version_differs", detail: `价格依据版本不同：${String(first.priceBasis.versionId)} vs ${String(line.priceBasis.versionId)}` });
    if (line.unitPrice !== first.unitPrice) reasons.push({ code: "unit_price_differs", detail: `单价不同：${String(first.unitPrice)} vs ${String(line.unitPrice)}（不换算、不覆盖）` });
  }
  return { ok: reasons.length === 0, reasons };
}

export interface MergeDraft {
  readonly line: BusinessLine;
  /** 合并是显式结构变更：重算后合计与原行合计之差（最小单位），必须向用户呈现。 */
  readonly recomputeDelta: { readonly net: bigint; readonly tax: bigint; readonly gross: bigint };
  readonly structuralChange: true;
}

/** 生成合并草稿行（数量求和、金额按规则重算）；只允许 computed 行；不修改也不替换原行。 */
export function mergeLinesDraft(lines: readonly BusinessLine[], newId: LineId): MergeDraft {
  const check = mergeCompatibility(lines);
  if (!check.ok) throw new DomainError("merge_incompatible", `行不可合并：${check.reasons.map((r) => r.code).join(", ")}`);
  if (lines.some((line) => line.calculation !== "computed"))
    throw new DomainError("actual_immutable", "实际票面行/未知价格行不可重算合并；实际票据金额是外部事实");
  const first = lines[0];
  const draft = buildComputedLine({ ...first, id: newId, quantity: sumDecimalStrings(lines.map((line) => line.quantity)) });
  const sumOf = (pick: (line: BusinessLine) => string | null): bigint => lines.reduce((acc, line) => acc + parseAmountMinor(pick(line) ?? "0", line.currency), 0n);
  return {
    line: draft,
    recomputeDelta: {
      net: parseAmountMinor(draft.netAmount ?? "0", draft.currency) - sumOf((line) => line.netAmount),
      tax: parseAmountMinor(draft.taxAmount ?? "0", draft.currency) - sumOf((line) => line.taxAmount),
      gross: parseAmountMinor(draft.grossAmount ?? "0", draft.currency) - sumOf((line) => line.grossAmount),
    },
    structuralChange: true,
  };
}

export interface SplitDraft {
  readonly lines: readonly BusinessLine[];
  /** 拆分是显式结构变更：分项重算合计与原行之差（如 10222 分拆 2+8 后合计 10221，差 -1 分）。 */
  readonly totalDelta: { readonly net: bigint; readonly tax: bigint; readonly gross: bigint };
  readonly structuralChange: true;
}

function requireExactParts(line: BusinessLine, parts: readonly string[], newIds: readonly LineId[]): void {
  if (parts.length !== newIds.length || parts.length < 1) throw new DomainError("split_parts", "拆分数量与 ID 数量必须一致且至少 1 份");
  const idSet = new Set(newIds);
  if (idSet.size !== newIds.length) throw new DomainError("split_ids_duplicate", "拆分行 ID 必须唯一（重复 ID 会造出同一行的两份伪事实）");
  const total = parseQuantity(line.quantity, true);
  if (total.digits === "0") throw new DomainError("split_zero_line", "零数量行不能拆分；纯金额归属用来源分配，不造数量行");
  const maxScale = QUANTITY_MAX_SCALE;
  let running = 0n;
  for (const part of parts) {
    const parsed = parseQuantity(part, true);
    if (parsed.digits === "0") throw new DomainError("split_part_zero", "零份额没有行的意义（数量 0 金额非 0 是伪事实）；请用来源分配归属金额");
    if (parsed.sign !== total.sign) throw new DomainError("split_part_sign", "拆分份额符号必须与原行一致（混号会造出负量正钱等伪事实）");
    running += BigInt(parsed.sign) * BigInt(parsed.digits) * 10n ** BigInt(maxScale - parsed.scale);
  }
  const totalAtMax = BigInt(total.sign) * BigInt(total.digits) * 10n ** BigInt(maxScale - total.scale);
  if (running !== totalAtMax) throw new DomainError("split_quantity_mismatch", "拆分数量之和必须等于原行数量（精确相等）");
}

/** 通知/申请行拆分草稿：按用户显式给定的数量拆为多行并逐行重算；只允许 computed 行；原行不变。
 * 实际票面行没有拆分 API：票面金额是外部事实，不得凭算法拆成新事实；归属用来源分配且不改票面行。 */
export function splitLineDraft(line: BusinessLine, parts: readonly string[], newIds: readonly LineId[]): SplitDraft {
  if (line.calculation !== "computed") throw new DomainError("actual_immutable", "实际票面行/未知价格行不可重算拆分；实际票据保持票面结构，归属使用来源分配");
  requireExactParts(line, parts, newIds);
  const lines = parts.map((part, index) => buildComputedLine({ ...line, id: newIds[index], order: line.order + index, quantity: part }));
  const sumOf = (pick: (l: BusinessLine) => string | null): bigint => lines.reduce((acc, l) => acc + parseAmountMinor(pick(l) ?? "0", l.currency), 0n);
  return {
    lines,
    totalDelta: {
      net: sumOf((l) => l.netAmount) - parseAmountMinor(line.netAmount ?? "0", line.currency),
      tax: sumOf((l) => l.taxAmount) - parseAmountMinor(line.taxAmount ?? "0", line.currency),
      gross: sumOf((l) => l.grossAmount) - parseAmountMinor(line.grossAmount ?? "0", line.currency),
    },
    structuralChange: true,
  };
}

/** 十进制求和（用于合并数量）：对齐到最大标度后 BigInt 相加。 */
export function sumDecimalStrings(values: readonly string[]): string {
  const parsed = values.map((value) => parseQuantity(value, true));
  const maxScale = Math.max(...parsed.map((d) => d.scale));
  const sum = parsed.reduce((acc, d) => acc + BigInt(d.sign) * BigInt(d.digits) * 10n ** BigInt(maxScale - d.scale), 0n);
  const negative = sum < 0n;
  const digits = (negative ? -sum : sum).toString();
  const whole = digits.slice(0, Math.max(0, digits.length - maxScale)) || "0";
  const fraction = maxScale === 0 ? "" : `.${digits.slice(Math.max(0, digits.length - maxScale)).padStart(maxScale, "0")}`;
  const text = fraction === "" ? whole : `${whole}${fraction}`;
  const trimmed = fraction === "" ? text : text.replace(/0+$/, "").replace(/\.$/, "");
  return negative && sum !== 0n ? `-${trimmed}` : trimmed;
}

/** 精确比较两行数量（跨标度）。 */
export function quantitiesEqual(a: string, b: string): boolean {
  return compareDecimal(parseQuantity(a, true), parseQuantity(b, true)) === 0;
}
