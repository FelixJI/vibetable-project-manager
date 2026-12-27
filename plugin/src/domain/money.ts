/**
 * 金额：以币种最小单位的有符号整数字符串持久化（如 CNY 分 "-10222"），
 * 计算用 BigInt；禁止浮点、禁止裸 BigInt 出现在持久化 JSON。
 */
import { divideRoundHalfAway, type ScaledValue } from "./decimal.ts";
import { AMOUNT_MAX_ABS, DomainError, currencyMinorScale } from "./rules.ts";

export function parseAmountMinor(value: string, currency: string): bigint {
  if (typeof value !== "string" || !/^-?(?:0|[1-9][0-9]*)$/.test(value))
    throw new DomainError("amount_format", `金额必须是最小单位的整数字符串：${JSON.stringify(value)}`);
  const amount = BigInt(value);
  const abs = amount < 0n ? -amount : amount;
  if (abs > AMOUNT_MAX_ABS) throw new DomainError("amount_range", `金额超出精确范围（>|10^15|）：${value}`);
  currencyMinorScale(currency); // 同时校验币种已知
  return amount;
}

export function formatAmountMinor(amount: bigint, currency: string): string {
  if (typeof amount !== "bigint") throw new DomainError("amount_format", "金额必须是 BigInt");
  const scale = currencyMinorScale(currency);
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const text = scale === 0 ? whole : `${whole}.${digits.slice(digits.length - scale)}`;
  return negative && amount !== 0n ? `-${text}` : text;
}

/** 行金额计算输入（通知/申请侧行：由数量×单价按规则计算）。 */
export interface AmountInput {
  readonly quantity: string;
  readonly unitPrice: string;
  /** 价税口径：exclusive=无税单价，inclusive=含税单价。 */
  readonly taxBasis: "exclusive" | "inclusive";
  /** 十进制税率（如 "0.13"）；计算净/税/总时未知税率是错误而非 0。 */
  readonly taxRate: string | null;
  readonly currency: string;
}

export interface AmountTriple {
  readonly net: bigint;
  readonly tax: bigint;
  readonly gross: bigint;
}

/**
 * 按整行计算净/税/总（half-away-from-zero，逐行独立舍入）。
 * exclusive：net=round(q×p)，tax=round(net×rate)，gross=net+tax。
 * inclusive：gross=round(q×p)，net=round(gross/(1+rate))，tax=gross-net。
 */
export function computeLineAmounts(input: AmountInput, scaled: { quantity: ScaledValue; unitPrice: ScaledValue; taxRate: ScaledValue }): AmountTriple {
  const minor = currencyMinorScale(input.currency);
  const product: ScaledValue = { value: scaled.quantity.value * scaled.unitPrice.value, scale: scaled.quantity.scale + scaled.unitPrice.scale };
  const roundToMinor = (v: ScaledValue): bigint => (v.scale === minor ? v.value : divideRoundHalfAway(v.value * 10n ** BigInt(minor), 10n ** BigInt(v.scale)));
  if (input.taxBasis === "exclusive") {
    if (input.taxRate === null) throw new DomainError("tax_rate_unknown", "无税口径计算税额需要已知税率；未知税率不能当作 0");
    const net = roundToMinor(product);
    const rateFactor = 10n ** BigInt(scaled.taxRate.scale);
    const tax = divideRoundHalfAway(net * scaled.taxRate.value, rateFactor);
    return { net, tax, gross: net + tax };
  }
  if (input.taxRate === null) throw new DomainError("tax_rate_unknown", "含税口径拆分净税需要已知税率；未知税率不能当作 0");
  const gross = roundToMinor(product);
  const rateFactor = 10n ** BigInt(scaled.taxRate.scale);
  const net = divideRoundHalfAway(gross * rateFactor, rateFactor + scaled.taxRate.value);
  return { net, tax: gross - net, gross };
}
