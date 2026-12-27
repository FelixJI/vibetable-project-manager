import { parseDecimal, formatScaled } from "./decimal.ts";
import { DomainError, PRICE_MAX_SCALE, DECIMAL_MAX_DIGITS } from "./rules.ts";

/** 唯一持久单价=非负系数×10^-标度；精确覆盖v1有效数字合同。 */
export function encodePrice(value: string): {readonly coefficient:string;readonly scale:string} {
  const parsed=parseDecimal(value,{maxScale:PRICE_MAX_SCALE,maxDigits:DECIMAL_MAX_DIGITS,allowNegative:false});
  return {coefficient:parsed.digits,scale:parsed.digits === "0" ? "0" : String(parsed.scale)};
}
export function decodePrice(coefficient: unknown, scale: unknown): string {
  if(typeof coefficient!=="string"||typeof scale!=="string"||!/^[0-4]$/.test(scale)) throw new DomainError("price_storage","单价系数或标度无效");
  const parsed=parseDecimal(coefficient,{maxScale:0,maxDigits:DECIMAL_MAX_DIGITS,allowNegative:false});
  if(parsed.digits!==coefficient) throw new DomainError("price_storage","单价系数必须是规范非负整数文本");
  return formatScaled({value:BigInt(parsed.digits),scale:Number(scale)});
}
