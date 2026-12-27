import type { AuthorityRow } from "../authority.ts";
import { isLeapYear } from "../domain/dates.ts";
import { budgetMonth, budgetScopeKey, budgetScopeOf, type BudgetEstimate } from "./budget.ts";
import { readBudgetProfile } from "./budget-storage.ts";

type Rows = Readonly<Record<string, readonly AuthorityRow[]>>;
type Source = ReturnType<typeof readBudgetProfile>;

export function nextBudgetMonth(value: string | null): string {
  const month = budgetMonth(value, "budget_month", "来源预算月份");
  const year = Number(month.slice(0, 4)), number = Number(month.slice(5));
  if (month === "9999-12" || year === 0) throw new Error("来源预算月份无法生成有效的下月");
  const nextYear = number === 12 ? year + 1 : year;
  const nextMonth = number === 12 ? 1 : number + 1;
  return String(nextYear).padStart(4, "0") + "-" + String(nextMonth).padStart(2, "0");
}

export function budgetMonthRange(month: string): { readonly from: string; readonly to: string } {
  budgetMonth(month);
  const year = Number(month.slice(0, 4)), number = Number(month.slice(5));
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return { from: month + "-01", to: month + "-" + days[number - 1] };
}

export function nextBudgetRevision(profiles: readonly AuthorityRow[], month: string): number {
  let latest = 0;
  for (const row of profiles) {
    if (row.values.month !== month) continue;
    const revision = row.values.revision;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
      throw new Error("目标月已有预算的修订序号无效，请核对预算目录");
    latest = Math.max(latest, revision);
  }
  if (latest === Number.MAX_SAFE_INTEGER) throw new Error("目标月预算的修订序号已达上限");
  return latest + 1;
}

export function readBudgetRolloverSource(rows: Rows, id: string): Source {
  const head = rows.budget_profiles?.find(row => row.id === id);
  if (!head || !rows.budget_estimates) throw new Error("来源预算已无法读取，请刷新后重选");
  const { config, inputs } = readBudgetProfile(head, rows.budget_estimates);
  if (config.state !== "frozen") throw new Error("请选用已保存的预算版本起草下月");
  if (!config.month || !config.cutoff || !config.basis || !config.taxBasis || !config.currency || !config.displayUnit)
    throw new Error("来源预算口径、有效月份或事实截至日不完整，请核对原版本");
  // 从预算头的反向关系和明细各自核对成员，任一侧缺失或出现额外行均不能部分搬运。
  const linked = head.values.estimates ?? [];
  const ids = new Set(inputs.map(item => item.id));
  if (!Array.isArray(linked) || linked.length !== ids.size || new Set(linked).size !== ids.size
    || linked.some(item => typeof item !== "string" || !ids.has(item)))
    throw new Error("来源预算的预计不完整，请刷新后核对原版本");
  const keys = new Set<string>();
  for (const item of inputs) {
    if (item.month !== config.month || item.currency !== config.currency || !item.basis?.trim()
      || item.scopeKey !== budgetScopeKey(budgetScopeOf(item)))
      throw new Error("来源预算的预计缺少依据，或与原版本月份、币种、范围不一致");
    const key = JSON.stringify([item.kind, item.scopeKey]);
    if (keys.has(key)) throw new Error("来源预算有重复范围的同类预计，请核对原版本");
    keys.add(key);
  }
  return { config, inputs };
}

export function verifyBudgetRolloverSource(rows: Rows, source: Source): void {
  const current = readBudgetRolloverSource(rows, source.config.id);
  const byId = new Map(current.inputs.map(item => [item.id, item]));
  if (JSON.stringify(current.config) !== JSON.stringify(source.config) || byId.size !== source.inputs.length
    || source.inputs.some(item => JSON.stringify(byId.get(item.id)) !== JSON.stringify(item)))
    throw new Error("来源预算已变更，请保留所需编辑或取消草稿，刷新后重新选择来源");
}

export function rolloverBudgetEstimates(source: Source, month: string, draftId: string): BudgetEstimate[] {
  return source.inputs.map(item => ({ ...item, profile: draftId, digest: null, month, basis: null }));
}
