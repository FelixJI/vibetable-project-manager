import type { TransactionPlan } from "@vibetable/plugin-sdk";
import type { Authority, AuthorityRow } from "../authority.ts";
import { openReportWorkspace, type ReportWorkspace } from "../workspace.ts";
import type { BudgetEstimate } from "./budget.ts";
import { indexPackageMaterials } from "../package-materials.ts";

type Rows = Readonly<Record<string, readonly AuthorityRow[]>>;
type Scope = Pick<BudgetEstimate, "project" | "package" | "material">;
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();

export interface BudgetMaterialChoice {
  readonly row: AuthorityRow;
  readonly draft: boolean;
  readonly confirmed: boolean;
}

export function budgetMaterialChoices(rows: Rows, project: string, pkg: string): BudgetMaterialChoice[] {
  if (!project || !pkg) return [];
  const selectedPackage = rows.packages?.find(row => row.id === pkg && row.values.project === project);
  if (!selectedPackage) return [];
  const basis = indexPackageMaterials(rows, selectedPackage.id).get(pkg);
  if (!basis) return [];
  return (rows.materials ?? []).flatMap(row => {
    const relationship = basis.get(row.id);
    return relationship ? [{ row, ...relationship }] : [];
  });
}

export function budgetEstimateScopeIssue(rows: Rows, input: Scope, sourceError = ""): string {
  if (!rows.projects?.some(row => row.id === input.project)) return "所选项目已失效，请刷新后重选项目。";
  if (input.package && !rows.packages?.some(row => row.id === input.package && row.values.project === input.project))
    return "所选包件不属于该项目，请刷新后重选包件。";
  if (input.material && !rows.materials?.some(row => row.id === input.material))
    return "所选物料已失效，请刷新后重选物料。";
  if (input.material && !budgetMaterialChoices(rows, input.project ?? "", input.package ?? "").some(choice => choice.row.id === input.material))
    return sourceError || "所选物料或包件物料依据已失效，请刷新后重选物料，或在计划中核对确认来源。";
  return "";
}

const MATERIAL_ENTITIES = ["materials", "package_materials"] as const;

/** 可选的义务来源单独核验，基础范围在其后核验。义务失败时只返回本次已核验的草稿范围。 */
export async function readBudgetEstimateScope(authority: Authority, workspace: ReportWorkspace = openReportWorkspace(authority),
  needsMaterial: (rows: Rows) => boolean = () => true, needsConfirmed: (rows: Rows) => boolean = () => true) {
  await workspace.read(["projects", "packages"]);
  let confirmed: ReportWorkspace | null = null;
  let sourceError = "";
  if (needsMaterial(workspace.rows)) {
    await workspace.read(MATERIAL_ENTITIES);
    if (needsConfirmed(workspace.rows)) {
      try {
        const obligations = openReportWorkspace(authority);
        await obligations.read(["obligations"]);
        await obligations.verify();
        confirmed = obligations;
      }
      catch (error) {
        sourceError = "确认义务暂不可用。请刷新选择项，或在设置核对义务来源绑定。"
          + (error instanceof Error ? error.message : String(error));
      }
    }
  }
  await workspace.verify();
  const obligations = confirmed;
  return { rows: { ...workspace.rows, ...obligations?.rows }, sourceError,
    verify: obligations && (async () => { await obligations.verify(); await workspace.verify(); }) };
}

export function hasBudgetPackageScope(plan: TransactionPlan): boolean {
  return plan.operations.some(operation => operation.entity === "budget_estimates" && operation.kind === "create"
    && (operation.values.package != null || operation.values.material != null));
}

/** 恢复按宿主保留的原预计读取范围。项目级预计由宿主核对引用，包件范围还须核对项目归属。 */
export async function readBudgetPlanScope(authority: Authority, plan: TransactionPlan): Promise<() => Promise<void>> {
  const scopeId = (value: unknown): string | null => {
    if (value == null || value === "") return null;
    if (!text(value)) throw new Error("原预计的范围标识无效，请重新选择范围。");
    return value;
  };
  const scopes: Scope[] = [];
  for (const operation of plan.operations) {
    if (operation.entity !== "budget_estimates" || operation.kind !== "create") continue;
    const pkg = scopeId(operation.values.package), material = scopeId(operation.values.material);
    if (!pkg && !material) continue;
    if (!pkg) throw new Error("原预计缺少物料所属包件，请重新选择范围。");
    scopes.push({ project: scopeId(operation.values.project), package: pkg, material });
  }
  const materialScopes = scopes.filter(scope => scope.material);
  const workspace = openReportWorkspace(authority);
  const current = await readBudgetEstimateScope(authority, workspace,
    rows => materialScopes.some(scope => !budgetEstimateScopeIssue(rows, { ...scope, material: null })),
    rows => materialScopes.some(scope => rows.materials?.some(row => row.id === scope.material)
      && !!budgetEstimateScopeIssue(rows, scope)));
  for (const scope of scopes) {
    const issue = budgetEstimateScopeIssue(current.rows, scope, current.sourceError);
    if (issue) throw new Error(issue);
  }
  return current.verify ?? (() => workspace.verify());
}
