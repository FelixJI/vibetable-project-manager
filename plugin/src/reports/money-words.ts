const digits = "零壹贰叁肆伍陆柒捌玖";
const powers = ["", "拾", "佰", "仟"];
const groups = ["", "万", "亿", "万亿", "亿亿"];

/** 输入人民币分，按原有行金额合计转写，不再计算税价。 */
export function cnyAmountInWords(minor: string | null): string {
  if (minor === null) return "待补";
  if (!/^-?\d+$/.test(minor)) throw new Error("人民币大写需要以分表示的整数");
  const signed = BigInt(minor);
  const absolute = signed < 0n ? -signed : signed;
  const yuan = (absolute / 100n).toString();
  const blocks = yuan.match(/\d{1,4}(?=(?:\d{4})*$)/g)!;
  if (blocks.length > groups.length) throw new Error("金额超过人民币大写支持范围");
  let text = "", gap = false;
  for (const [index, block] of blocks.entries()) {
    const value = Number(block);
    if (value === 0) { gap = true; continue; }
    if (text && (gap || value < 1000)) text += "零";
    let within = "", zero = false;
    for (const [position, char] of [...block].entries()) {
      const digit = Number(char);
      if (!digit) { zero = within.length > 0; continue; }
      if (zero) within += "零";
      within += digits[digit] + powers[block.length - position - 1];
      zero = false;
    }
    text += within + groups[blocks.length - index - 1];
    gap = false;
  }
  text = (text || "零") + "元";
  const jiao = Number(absolute / 10n % 10n), fen = Number(absolute % 10n);
  if (!jiao && !fen) text += "整";
  if (jiao) text += digits[jiao] + "角";
  if (fen) text += (jiao || yuan === "0" ? "" : "零") + digits[fen] + "分";
  return (signed < 0n ? "负" : "") + text;
}
