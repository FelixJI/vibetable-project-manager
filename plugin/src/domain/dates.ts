/** 合法日历日期（公历）：YYYY-MM-DD，校验月/日与闰年。持久化为字符串。 */
import { DomainError } from "./rules.ts";

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function calendarDate(value: string): string {
  const match = DATE_PATTERN.exec(value ?? "");
  if (!match) throw new DomainError("date_format", `日期须为 YYYY-MM-DD：${JSON.stringify(value)}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) throw new DomainError("date_month", `月份越界：${value}`);
  const maxDay = month === 2 && isLeapYear(year) ? 29 : MONTH_DAYS[month - 1];
  if (day < 1 || day > maxDay) throw new DomainError("date_day", `${year} 年 ${month} 月没有 ${day} 日`);
  return value;
}
