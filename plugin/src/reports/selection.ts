import type { AuthorityRow } from "../authority.ts";
import { byId } from "../domain/indexes.ts";
import type { PlanKind } from "../domain/plan.ts";
import type { TemplateCode } from "./dataset.ts";

/** ID 均为当前绑定工作区的 canonical record ID。空筛选表示该维度全部。 */
export interface ReportSelection {
  readonly from: string;
  readonly to: string;
  readonly asOf: string;
  readonly projectId?: string;
  readonly agreementId?: string;
  readonly packageId?: string;
  readonly requestId?: string;
  readonly deliveryDocumentIds?: readonly string[];
  readonly deliveryKind?: "instruction" | "actual";
  readonly planVersionId?: string;
  /** 当前包件本次清单显式选择的收货地址；不改变交付事实。 */
  readonly shippingAddressId?: string;
  /** 包件明确选择的普通/特殊条款记录，用于名义质保金。 */
  readonly warrantyTerms?: Readonly<Record<string, { readonly kind: "standard" | "special"; readonly id: string }>>;
  readonly dataVersion: string;
}

export type ReportScope = Pick<ReportSelection, "projectId" | "agreementId" | "packageId">;
export type PlanScope = ReportScope & Pick<ReportSelection, "asOf">;
type Rows = Readonly<Record<string, readonly AuthorityRow[]>>;

/** 合同范围按事实截至日截取，绑定当天可用。未记录日期的存量绑定沿用原口径。 */
export function bindingInEffect(boundDate: unknown, asOf: string): boolean {
  return typeof boundDate !== "string" || boundDate <= asOf;
}

export function packagesInScope(rows: Rows, scope: ReportScope, asOf?: string): readonly AuthorityRow[] {
  const { projectId, agreementId, packageId } = scope;
  const bound = agreementId ? new Set((rows.package_agreement_bindings ?? [])
    .filter(row => row.values.agreement === agreementId && row.values.state === "bound"
      && (!asOf || bindingInEffect(row.values.bound_date, asOf))).map(row => row.values.package)) : null;
  return (rows.packages ?? []).filter(row => (!packageId || row.id === packageId) &&
    (!projectId || row.values.project === projectId) && (!bound || bound.has(row.id)));
}

/** 手工预计与辅助成本计数均不接受指定计划版本。 */
export function planDirection(template: TemplateCode, basis: string | null): PlanKind | null {
  if (template === "T03" || template === "T04") return "delivery";
  if (template !== "T06") return null;
  if (basis === "deliveryForecast") return "delivery";
  if (basis === "invoiceForecast") return "invoice";
  return null;
}

/** 下拉列表与预览前核验使用同一套方向、包件、系列及确认条件。 */
export function plansInScope(rows: Rows, scope: PlanScope, direction: PlanKind) {
  const packages = new Set(packagesInScope(rows, scope, scope.asOf).map(pkg => pkg.id));
  const owners = byId((rows[direction + "_series"] ?? []).filter(row =>
    typeof row.values.package === "string" && packages.has(row.values.package)));
  const plans: { version: AuthorityRow; series: AuthorityRow }[] = [];
  for (const version of rows[direction + "_plan_versions"] ?? []) {
    if (version.values.confirmed !== "1" || typeof version.values.series !== "string") continue;
    const series = owners.get(version.values.series);
    if (series) plans.push({ version, series });
  }
  return plans;
}

export function verifyPlanSelection(catalog: Rows, snapshot: Rows, scope: PlanScope, direction: PlanKind, id: string): void {
  const find = (rows: Rows) => plansInScope(rows, scope, direction).find(plan => plan.version.id === id);
  const before = find(catalog), current = find(snapshot);
  if (!before || !current || before.version.digest !== current.version.digest ||
      before.series.id !== current.series.id || before.series.values.package !== current.series.values.package)
    throw new Error("所选计划版本已变更或不在当前范围。请刷新选择项，核对计划版本后再预览。");
}
