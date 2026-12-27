/**
 * 来源分配：把"已算好的整行"数量与净/税/总额按数量权重守恒分摊到有界来源。
 * 规则：
 * - 只分摊整行金额，绝不按每条分配重新计价；
 * - 净额与税额各自按权重守恒分摊（各自独立的确定性余数规则），每份总额 = 该份净额 + 该份税额派生，
 *   不对总额独立取余（避免净/税独立最大余数后相减出现反号税额）；部分覆盖的目标额同样先算净/税再派生总额，
 *   保证全量与残余都满足各字段总额守恒且每份 net_i + tax_i = gross_i；
 * - 每个金额字段的符号来自该字段自身（折让可为数量 0、金额为负），不取数量符号；
 * - 余数按确定性规则（最大小数部分优先，平手按稳定顺序）分配；部分分配返回明确未分配残余；
 * - 零数量纯金额行（如价格折让）必须用显式权重归属，不造数量、不除零，也不静默丢弃非零 share.quantity；
 * - 无来源时也先校验行自身合法性（数量可解析、金额为合法整数且净+税=总）。
 */
import { divideRoundHalfAway, parseDecimal, type ScaledDecimal } from "./decimal.ts";
import { ids } from "./ids.ts";
import { AMOUNT_MAX_ABS, DomainError, QUANTITY_MAX_SCALE } from "./rules.ts";

/**
 * 来源联合：真实行统一 LineId(ln_)，行角色由 kind + documentId 标识，不按单据再造行实体；
 * planItem/columnBatch/obligation 是独立实体引用（非行）。
 */
export type SourceRef =
  | { readonly kind: "delivery"; readonly documentId: string; readonly lineId: string }
  | { readonly kind: "application"; readonly documentId: string; readonly lineId: string }
  | { readonly kind: "invoice"; readonly documentId: string; readonly lineId: string }
  | { readonly kind: "instructionLine"; readonly documentId: string; readonly lineId: string }
  | { readonly kind: "planItem"; readonly planVersionId: string; readonly planItemId: string }
  | { readonly kind: "columnBatch"; readonly columnBatchId: string }
  | { readonly kind: "obligation"; readonly obligationId: string };

/** typed 来源 FK 校验：按 kind 校验对应前缀（行统一 ln_），不只查非空字符串。 */
export function validateSourceRef(ref: SourceRef): void {
  const kind = (ref as { kind?: unknown }).kind;
  const check = (kind: string, validators: Array<[string, (v: string) => string]>): void => {
    for (const [key, validate] of validators) {
      const value = (ref as Record<string, unknown>)[key];
      if (typeof value !== "string") throw new DomainError("source_ref", `来源 ${kind} 缺少合法 ${key}`);
      try { validate(value); } catch { throw new DomainError("source_ref", `来源 ${kind} 的 ${key} 不是合法类型化 ID：${value}`); }
    }
  };
  switch (kind) {
    case "delivery":
      check(kind, [["documentId", ids.delivery], ["lineId", ids.line]]);
      return;
    case "application":
      check(kind, [["documentId", ids.application], ["lineId", ids.line]]);
      return;
    case "invoice":
      check(kind, [["documentId", ids.actualInvoice], ["lineId", ids.line]]);
      return;
    case "instructionLine":
      check(kind, [["documentId", ids.instruction], ["lineId", ids.line]]);
      return;
    case "planItem":
      check(kind, [["planVersionId", ids.planVersion], ["planItemId", ids.planItem]]);
      return;
    case "columnBatch":
      check(kind, [["columnBatchId", ids.columnBatch]]);
      return;
    case "obligation":
      check(kind, [["obligationId", ids.obligation]]);
      return;
    default:
      throw new DomainError("source_kind", `来源 kind 非法（有界联合之外）：${JSON.stringify(kind)}`);
  }
}

/** 可承载真实行的单据（行归属在单据内闭合：lineIds 只引用属于该单据的行）。 */
export interface DocumentLineIndex {
  readonly kind: "delivery" | "application" | "invoice" | "instruction";
  readonly documentId: string;
  readonly lineIds: readonly string[];
}

/**
 * 验证来源引用的行确实属于指定单据：单据必须存在且 lineId ∈ 该单据 lineIds。
 * 只查前缀合法不等于关系闭合——存在但属于另一单据的行同样拒绝。
 */
export function validateSourceLineOwnership(ref: SourceRef, documents: readonly DocumentLineIndex[]): void {
  validateSourceRef(ref);
  const kindOf = { delivery: "delivery", application: "application", invoice: "invoice", instructionLine: "instruction" } as const;
  if (!(typeof ref.kind === "string" && ref.kind in kindOf)) return;
  const expected = kindOf[ref.kind as keyof typeof kindOf];
  const documentId = (ref as { documentId: string }).documentId;
  const lineId = (ref as { lineId: string }).lineId;
  const document = documents.find((entry) => entry.kind === expected && entry.documentId === documentId);
  if (!document) throw new DomainError("source_document_missing", `来源引用的 ${expected} 单据不存在：${documentId}`);
  if (!document.lineIds.includes(lineId))
    throw new DomainError("source_line_not_in_document", `行 ${lineId} 不属于 ${expected} 单据 ${documentId}（行可能存在但属于另一单据）`);
}

export interface AllocationShare {
  readonly source: SourceRef;
  readonly quantity: string;
  /** 零数量纯金额行（价格折让等）的显式归属权重；正整数。 */
  readonly weight?: number;
}

export interface SourceAllocation {
  readonly source: SourceRef;
  readonly quantity: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
}

export interface AllocationResult {
  readonly allocations: readonly SourceAllocation[];
  /** 未分配残余（数量与金额一致：residualNet + residualTax = residualGross）。 */
  readonly unallocated: { readonly quantity: string; readonly netAmount: string; readonly taxAmount: string; readonly grossAmount: string };
  readonly conservation: { readonly ok: true };
  /** quantity=按数量权重；explicitWeight=零数量金额行的显式权重归属。 */
  readonly mode: "quantity" | "explicitWeight";
}

export interface AllocatableLine {
  readonly quantity: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
}

function parseAmountField(value: string, field: string): bigint {
  if (typeof value !== "string" || !/^-?(?:0|[1-9][0-9]*)$/.test(value))
    throw new DomainError("amount_format", `分摊行 ${field} 必须是整数最小单位字符串：${JSON.stringify(value)}`);
  const amount = BigInt(value);
  const abs = amount < 0n ? -amount : amount;
  if (abs > AMOUNT_MAX_ABS) throw new DomainError("amount_range", `分摊行 ${field} 超出精确范围：${value}`);
  return amount;
}

/** 行自身合法性（无来源时也必须通过）：数量可解析、金额合法且净+税=总。 */
export function validateAllocatableLine(line: AllocatableLine): void {
  parseDecimal(line.quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
  const net = parseAmountField(line.netAmount, "netAmount");
  const tax = parseAmountField(line.taxAmount, "taxAmount");
  const gross = parseAmountField(line.grossAmount, "grossAmount");
  if (net + tax !== gross) throw new DomainError("amount_inconsistent", "分摊行净额+税额必须等于总额");
}

/** 将整数总额按权重守恒分摊：exact_i = total×w_i/W；先取整，余数按最大小数部分（平手按稳定顺序）逐单位分配。 */
export function distributeInteger(total: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.length === 0) return [];
  if (weights.some((w) => w < 0n)) throw new DomainError("allocation_weight", "权重必须非负");
  const weightSum = weights.reduce((a, b) => a + b, 0n);
  if (weightSum === 0n) throw new DomainError("allocation_weight_zero", "权重总和不能为 0");
  const sign = total < 0n ? -1n : 1n;
  const magnitude = sign * total;
  const exact = weights.map((w) => (magnitude * w) / weightSum);
  const fractions = weights.map((w, i) => ({ i, frac: (magnitude * w) % weightSum }));
  const floors = exact.slice();
  let remainder = magnitude - floors.reduce((a, b) => a + b, 0n);
  const order = fractions.slice().sort((a, b) => (b.frac !== a.frac ? (b.frac > a.frac ? 1 : -1) : a.i - b.i));
  for (const { i } of order) {
    if (remainder <= 0n) break;
    floors[i] += 1n;
    remainder -= 1n;
  }
  if (remainder !== 0n) throw new DomainError("allocation_remainder", "余数分配未闭合（内部错误）");
  return floors.map((v) => sign * v);
}

export function allocateSources(line: AllocatableLine, shares: readonly AllocationShare[]): AllocationResult {
  validateAllocatableLine(line);
  const unallocatedAll = (): AllocationResult => ({
    allocations: [],
    unallocated: { quantity: line.quantity, netAmount: line.netAmount, taxAmount: line.taxAmount, grossAmount: line.grossAmount },
    conservation: { ok: true },
    mode: parseDecimal(line.quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true }).digits === "0" ? "explicitWeight" : "quantity",
  });
  if (shares.length === 0) return unallocatedAll();

  const lineQuantity = parseDecimal(line.quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
  const scale = Math.max(QUANTITY_MAX_SCALE, lineQuantity.scale);
  const atScale = (d: ScaledDecimal): bigint => BigInt(d.sign) * BigInt(d.digits) * 10n ** BigInt(scale - d.scale);
  const lineQty = atScale(lineQuantity);
  const lineQtyAbs = lineQty < 0n ? -lineQty : lineQty;
  const quantityMode = lineQtyAbs !== 0n;

  for (const share of shares) {
    validateSourceRef(share.source);
    if (quantityMode) {
      const parsed = parseDecimal(share.quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
      if (parsed.digits === "0") throw new DomainError("share_quantity_zero", "零数量来源没有归属意义；纯金额归属请用显式权重模式");
      const v = atScale(parsed);
      if ((lineQty < 0n) !== (v < 0n)) throw new DomainError("share_sign", "来源数量符号必须与整行数量一致");
    } else {
      if (typeof share.weight !== "number" || !Number.isInteger(share.weight) || share.weight <= 0)
        throw new DomainError("share_weight_required", "零数量纯金额行必须提供显式正整数权重，不得造数量或除零");
      // 非零 share.quantity 不静默丢弃：零数量行携带非零数量是矛盾输入，必须明确拒绝。
      const quantity = parseDecimal(share.quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
      if (quantity.digits !== "0")
        throw new DomainError("share_quantity_with_weight", "零数量纯金额行不得携带非零 share.quantity；金额归属用显式权重，非零数量不会被静默丢弃");
    }
  }

  const net = parseAmountField(line.netAmount, "netAmount");
  const tax = parseAmountField(line.taxAmount, "taxAmount");
  const gross = parseAmountField(line.grossAmount, "grossAmount");

  let weights: bigint[];
  let coveredBase: bigint;
  let quantityAllocations: string[];
  if (quantityMode) {
    weights = shares.map((s) => {
      const v = atScale(parseDecimal(s.quantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true }));
      return v < 0n ? -v : v;
    });
    coveredBase = lineQtyAbs;
    quantityAllocations = weights.map((w) => formatScaledQuantity((lineQty < 0n ? -1n : 1n) * w, scale));
  } else {
    weights = shares.map((s) => BigInt(s.weight!));
    coveredBase = weights.reduce((a, b) => a + b, 0n);
    quantityAllocations = shares.map(() => "0"); // 不造数量
  }
  const covered = weights.reduce((a, b) => a + b, 0n);
  if (quantityMode && covered > coveredBase) throw new DomainError("share_exceeds_line", "来源数量之和超过整行数量；不能超量分配");

  // 各字段目标按该字段自身符号独立取半舍入（half-away-from-zero）；部分覆盖时
  // 目标总额 = 目标净额 + 目标税额派生（不独立取整），保证残余也满足净+税=总。
  const targetOf = (total: bigint): bigint => (quantityMode ? divideRoundHalfAway(total * covered, coveredBase) : total);
  const targetNet = targetOf(net);
  const targetTax = targetOf(tax);
  const targetGross = targetNet + targetTax;
  // 净额与税额各自按权重守恒分摊（各自独立的确定性余数），每份总额由净+税派生，
  // 避免对总额独立取余后税额 = 总-净 出现反号。
  const netParts = distributeInteger(targetNet, weights);
  const taxParts = distributeInteger(targetTax, weights);
  const grossParts = netParts.map((n, i) => n + taxParts[i]);

  for (const [name, parts, target, total] of [["netAmount", netParts, targetNet, net], ["taxAmount", taxParts, targetTax, tax], ["grossAmount", grossParts, targetGross, gross]] as const) {
    if (parts.reduce((a, b) => a + b, 0n) !== target) throw new DomainError("allocation_conservation", `${name} 分摊不守恒（内部错误）`);
    // 异常票面仍可保存；舍入会改变归属方向时保留未分配，不生成相反业务效果。
    if ([...parts, total - target].some((part) => part !== 0n && (total === 0n || (part < 0n) !== (total < 0n))))
      throw new DomainError("allocation_direction", `${name} 分配或残余会改变原金额方向；保留票面事实，来源归属待核对`);
  }
  const sum = (parts: readonly bigint[]): bigint => parts.reduce((a, b) => a + b, 0n);
  if (sum(netParts) + net - targetNet !== net || sum(taxParts) + tax - targetTax !== tax)
    throw new DomainError("allocation_conservation", "分摊+残余 ≠ 整行金额（内部错误）");

  return {
    allocations: shares.map((share, i) => ({
      source: share.source,
      quantity: quantityAllocations[i],
      netAmount: netParts[i].toString(),
      taxAmount: taxParts[i].toString(),
      grossAmount: grossParts[i].toString(),
    })),
    unallocated: {
      quantity: quantityMode ? formatScaledQuantity((lineQty < 0n ? -1n : 1n) * (lineQtyAbs - covered), scale) : "0",
      netAmount: (net - targetNet).toString(),
      taxAmount: (tax - targetTax).toString(),
      grossAmount: (gross - targetGross).toString(),
    },
    conservation: { ok: true },
    mode: quantityMode ? "quantity" : "explicitWeight",
  };
}

function formatScaledQuantity(value: bigint, scale: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  const whole = digits.slice(0, Math.max(0, digits.length - scale)) || "0";
  const fraction = scale === 0 ? "" : `.${digits.slice(Math.max(0, digits.length - scale)).padStart(scale, "0")}`;
  const text = (fraction === "" ? whole : `${whole}${fraction}`).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return negative && value !== 0n ? `-${text}` : text;
}
