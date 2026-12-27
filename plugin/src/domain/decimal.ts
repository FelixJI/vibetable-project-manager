/**
 * 精确十进制：解析为带标度 BigInt，不做任何浮点运算。
 * 持久化载体是十进制字符串（JSON 可 roundtrip），BigInt 仅存在于计算内部。
 */
import { DECIMAL_MAX_DIGITS, DomainError } from "./rules.ts";

export interface ScaledDecimal {
  /** 值 = sign × digits / 10^scale；digits 无前导零（"0" 除外）。 */
  readonly sign: 1 | -1;
  readonly digits: string;
  readonly scale: number;
}

const DECIMAL_PATTERN = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;

export interface DecimalLimits {
  readonly maxScale: number;
  readonly allowNegative?: boolean;
  readonly maxDigits?: number;
}

export function parseDecimal(value: string, limits: DecimalLimits): ScaledDecimal {
  const maxDigits = limits.maxDigits ?? DECIMAL_MAX_DIGITS;
  if (typeof value !== "string" || !DECIMAL_PATTERN.test(value))
    throw new DomainError("decimal_format", `十进制字符串格式非法：${JSON.stringify(value)}（不允许指数、前导零或空值）`);
  const negative = value.startsWith("-");
  if (negative && !limits.allowNegative)
    throw new DomainError("decimal_negative", `该字段不允许负数：${value}`);
  const unsigned = negative ? value.slice(1) : value;
  const [whole, fraction = ""] = unsigned.split(".");
  let digits = (whole + fraction).replace(/^0+(?=\d)/, "");
  let scale = fraction.length;
  if (digits === "0") scale = 0;
  // 规范化：去除小数末尾的 0 并等比缩小标度。
  while (scale > 0 && digits.endsWith("0")) { digits = digits.slice(0, -1); scale -= 1; }
  digits = digits.replace(/^0+(?=\d)/, "");
  if (digits.replace(/^0+/, "").length > maxDigits)
    throw new DomainError("decimal_precision", `有效数字超过 ${maxDigits} 位：${value}`);
  if (scale > limits.maxScale)
    throw new DomainError("decimal_scale", `小数位超过 ${limits.maxScale} 位：${value}`);
  const isZero = /^0*$/.test(digits);
  return { sign: isZero ? 1 : negative ? -1 : 1, digits: isZero ? "0" : digits, scale };
}

/** 去除数值意义上的零（"-0" 归一为正零）。 */
export function isZeroDecimal(d: ScaledDecimal): boolean {
  return d.digits === "0";
}

/** 统一标度后比较：-1 / 0 / 1。 */
export function compareDecimal(a: ScaledDecimal, b: ScaledDecimal): -1 | 0 | 1 {
  if (isZeroDecimal(a) && isZeroDecimal(b)) return 0;
  if (a.sign !== b.sign) return a.sign === 1 ? 1 : -1;
  const scale = Math.max(a.scale, b.scale);
  const va = BigInt(a.digits) * 10n ** BigInt(scale - a.scale);
  const vb = BigInt(b.digits) * 10n ** BigInt(scale - b.scale);
  const cmp = va === vb ? 0 : va > vb ? 1 : -1;
  return (a.sign === 1 ? cmp : -cmp) as -1 | 0 | 1;
}

/** 有符号标度值：value = numerator / 10^scale。 */
export interface ScaledValue {
  readonly value: bigint;
  readonly scale: number;
}

export function toScaled(d: ScaledDecimal): ScaledValue {
  return { value: BigInt(d.sign) * BigInt(d.digits), scale: d.scale };
}

/** 将标度值换算到目标标度并按 half-away-from-zero 取整。 */
export function rescaleRoundHalfAway(v: ScaledValue, targetScale: number): bigint {
  if (v.scale === targetScale) return v.value;
  if (v.scale < targetScale) return v.value * 10n ** BigInt(targetScale - v.scale);
  const factor = 10n ** BigInt(v.scale - targetScale);
  return divideRoundHalfAway(v.value, factor);
}

/** BigInt 精确除法，half-away-from-zero（-2044.5 → -2045，2044.5 → 2045）。 */
export function divideRoundHalfAway(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new DomainError("division_by_zero", "除数为零");
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const remainderAbs = remainder < 0n ? -remainder : remainder;
  const denominatorAbs = denominator < 0n ? -denominator : denominator;
  if (2n * remainderAbs >= denominatorAbs) return quotient + (numerator < 0n ? -1n : 1n);
  return quotient;
}

/** 十进制格式化（带符号字符串；负零归一为 "0"）。 */
export function formatScaled(v: ScaledValue): string {
  const negative = v.value < 0n;
  const digits = (negative ? -v.value : v.value).toString().padStart(v.scale + 1, "0");
  const whole = digits.slice(0, digits.length - v.scale) || "0";
  const fraction = v.scale === 0 ? "" : `.${digits.slice(digits.length - v.scale)}`;
  const text = fraction === "" ? whole : `${whole}${fraction}`;
  return negative && v.value !== 0n ? `-${text}` : text;
}
