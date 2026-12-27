import type { AuthorityRow } from "../authority.ts";
import { transaction } from "../delivery-writes.ts";
import type { InvoiceRows } from "../invoice-writes.ts";
import { budgetEstimateScopeIssue } from "./budget-materials.ts";
import { budgetScopeKey, budgetScopeOf, validateBudgetConfiguration, validateBudgetEstimates, type BudgetConfiguration, type BudgetEstimate } from "./budget.ts";

const optional = (row: AuthorityRow, field: string) => {
  const value = row.values[field];
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new Error("预算字段类型不正确：" + field);
  return value;
};

export function readBudgetProfile(head: AuthorityRow, rows: readonly AuthorityRow[]) {
  const required = (row: AuthorityRow, field: string) => {
    const value = optional(row, field);
    if (!value?.trim()) throw new Error("已保存预算缺少字段：" + field);
    return value;
  };
  const config: BudgetConfiguration = {
    id: head.id, digest: head.digest, state: required(head, "state"), versionKey: required(head, "version_key"), label: required(head, "label"),
    basis: optional(head, "basis") as BudgetConfiguration["basis"], taxBasis: optional(head, "tax_basis") as BudgetConfiguration["taxBasis"],
    currency: optional(head, "currency"), displayUnit: optional(head, "display_unit") as BudgetConfiguration["displayUnit"],
    month: optional(head, "month"), cutoff: optional(head, "cutoff")
  };
  const inputs: BudgetEstimate[] = rows.filter(row => row.values.profile === head.id).map(row => ({
    id: row.id, digest: row.digest, profile: head.id, kind: required(row,"kind") as BudgetEstimate["kind"], scopeKey: required(row,"scope_key"), month: required(row,"month"),
    currency: required(row,"currency"), periodMinor: optional(row,"period_minor"), unitCost: optional(row,"unit_cost"), basis: optional(row,"basis"),
    project: optional(row,"project"), package: optional(row,"package"), material: optional(row,"material")
  }));
  validateBudgetConfiguration(config);
  validateBudgetEstimates(inputs);
  return { config, inputs };
}

/** 每次保存独立版本，确认后的输入及冻结输出均保留。 */
export function saveBudgetProfile(config: BudgetConfiguration, revision: number, inputs: readonly BudgetEstimate[], rows: InvoiceRows, sourceError = "") {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("口径修订序号必须是正整数");
  validateBudgetConfiguration(config);
  validateBudgetEstimates(inputs);
  if (rows.budget_profiles?.some(row => row.values.version_key === config.versionKey)) throw new Error("口径版本已存在，请使用新的修订序号");
  const keys = new Set<string>();
  for (const input of inputs) {
    const scope = budgetScopeOf(input);
    if (input.profile !== config.id || input.scopeKey !== budgetScopeKey(scope) || !input.basis?.trim())
      throw new Error("预计必须有明确所属版本、覆盖范围和依据");
    const scopeIssue = budgetEstimateScopeIssue(rows, input, sourceError);
    if (scopeIssue) throw new Error(scopeIssue);
    const key = JSON.stringify([input.kind,input.month,input.scopeKey]);
    if (keys.has(key)) throw new Error("同期间及覆盖范围的同类输入重复");
    keys.add(key);
  }
  return transaction([{ kind:"create", entity:"budget_profiles", tempId:"profile", values:{
    state:"frozen",version_key:config.versionKey,label:config.label,revision,basis:config.basis,tax_basis:config.taxBasis,
    currency:config.currency,display_unit:config.displayUnit,month:config.month,cutoff:config.cutoff
  }}, ...inputs.map((input,i) => ({ kind:"create" as const,entity:"budget_estimates",tempId:"estimate_"+i,values:{
    profile:{entity:"budget_profiles",tempId:"profile"},kind:input.kind,scope_key:input.scopeKey,month:input.month,currency:input.currency,
    period_minor:input.periodMinor,unit_cost:input.unitCost,basis:input.basis,project:input.project,package:input.package,material:input.material
  }}))]);
}
