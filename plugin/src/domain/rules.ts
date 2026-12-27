/**
 * pmvt 领域数值与校验规则（显式版本化）。
 * 规则版本一旦发布即不可变；变更必须新增版本并保留旧语义，避免历史行漂移。
 */
export const RULES_VERSION = "pmvt.rules.v1" as const;

/** 数量：十进制字符串，最多 3 位小数、12 位有效数字；负数仅用于红字/退回语义。 */
export const QUANTITY_MAX_SCALE = 3;
/** 单价：十进制字符串，最多 4 位小数（如 10.2215）、12 位有效数字。 */
export const PRICE_MAX_SCALE = 4;
/** 税率：0 ≤ rate < 1，最多 4 位小数（如 0.13）。 */
export const TAX_RATE_MAX_SCALE = 4;
/** 十进制输入总有效数字上限（整数部分 + 小数部分）。 */
export const DECIMAL_MAX_DIGITS = 12;
/** 金额（最小货币单位整数）绝对值上限，超出视为超出精确业务范围。 */
export const AMOUNT_MAX_ABS = 10n ** 15n;
/** 行内序号与 ID 约束。 */
export const LINE_ORDER_MAX = 100000;
export const ID_MAX_LENGTH = 64;

/** 币种 → 最小单位小数位。金额一律以该币种最小单位的整数（字符串/BigInt）表示。 */
export const CURRENCIES = Object.freeze({
  CNY: { minorScale: 2 },
  USD: { minorScale: 2 },
  EUR: { minorScale: 2 },
  JPY: { minorScale: 0 },
} as const);

/** 结构化领域错误；code 稳定，供 UI/测试精确断言。 */
export class DomainError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DomainError";
    this.code = code;
  }
}

export function isCurrency(code: unknown): code is keyof typeof CURRENCIES {
  return typeof code === "string" && Object.hasOwn(CURRENCIES, code);
}

export function readCurrency(code: unknown): keyof typeof CURRENCIES {
  if (!isCurrency(code)) throw new DomainError("currency_unknown", `未知币种 ${typeof code === "string" ? code : "（缺失或类型错误）"}；v1 仅支持 ${Object.keys(CURRENCIES).join("/")}`);
  return code;
}

export function currencyMinorScale(code: string): number {
  return CURRENCIES[readCurrency(code)].minorScale;
}
