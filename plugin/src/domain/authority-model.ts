import type { AuthorityRow } from "../authority.ts";
import { ids, type PackageId, type ProjectId, type AgreementId } from "./ids.ts";
import type { Package, Project } from "./model.ts";
import { DomainError } from "./rules.ts";

/** 前缀仅用于内存品牌类型，去掉固定前缀即恢复宿主canonical ID；不另造身份。 */
export const authorityIds = {
  package: (canonical: string): PackageId => ids.package(`pkg_${canonical}`),
  project: (canonical: string): ProjectId => ids.project(`prj_${canonical}`),
  agreement: (canonical: string): AgreementId => ids.agreement(`agr_${canonical}`),
};
export function canonicalPackageId(id: PackageId): string { return ids.package(id).slice(4); }
function requiredText(row: AuthorityRow, field: string): string {
  const value = row.values[field];
  if (typeof value !== "string" || value === "") throw new DomainError("authority_field", `宿主记录 ${row.id}.${field} 缺少明确值`);
  return value;
}
function optionalText(row: AuthorityRow, field: string): string | null {
  const value = row.values[field];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new DomainError("authority_field", `宿主记录 ${row.id}.${field} 类型不符`);
  return value;
}
export function projectFromAuthority(row: AuthorityRow): Project {
  const customer = optionalText(row,"customer");
  return {id:authorityIds.project(row.id),code:requiredText(row,"code"),name:requiredText(row,"name"),customerId:customer === null ? null : ids.party(`pty_${customer}`),category:optionalText(row,"category"),owner:optionalText(row,"owner")};
}
export function packageFromAuthority(row: AuthorityRow, bindingFacts: readonly AuthorityRow[]): Package {
  const bindings = bindingFacts.filter(binding => binding.values.package === row.id);
  if (bindings.length > 1) throw new DomainError("package_multiple_agreements", "包件存在多个合同绑定，禁止猜测归属");
  const agreement = bindings[0] ? requiredText(bindings[0],"agreement") : null;
  return {id:authorityIds.package(row.id),code:requiredText(row,"code"),projectId:authorityIds.project(requiredText(row,"project")),agreementId:agreement === null ? null : authorityIds.agreement(agreement)};
}
