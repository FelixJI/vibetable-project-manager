import type { JsonObject, TransactionPlan, TransactionValue } from "@vibetable/plugin-sdk";
import { MODEL_DECLARATION, MODEL_ID } from "./domain/binding.ts";
import { calendarDate } from "./domain/dates.ts";
import { parseDecimal } from "./domain/decimal.ts";
import { encodePrice } from "./domain/price.ts";
import type { AuthorityRow } from "./authority.ts";

export const EDITABLE_ENTITIES = ["parties", "addresses", "materials", "customer_global_codes", "customer_material_codes", "projects", "agreements", "packages", "package_materials", "price_versions", "package_agreement_bindings"] as const;
export const IMMUTABLE_ENTITIES = ["price_versions", "package_agreement_bindings"];
const CURRENCY_OPTIONS: readonly [string, string][] = [["CNY", "人民币"], ["USD", "美元"], ["EUR", "欧元"]];
export const CHOICES: Readonly<Record<string, readonly [string, string][]>> = {
  "parties.kind": [["customer", "客户"], ["supplier", "供应商"]],
  "agreements.kind": [["contract", "合同"], ["order", "订单"]],
  "agreements.currency": CURRENCY_OPTIONS,
  "price_versions.currency": CURRENCY_OPTIONS,
  "packages.warranty_duration_unit": [["day", "天"], ["month", "月"], ["year", "年"]],
  "packages.warranty_start_rule": [["acceptance", "验收"], ["delivery", "交付"], ["explicit", "约定日期"]],
};
export function editableFields(entity: string) {
  const definition = MODEL_DECLARATION.entities.find(item => item.key === entity);
  if (!definition) throw new Error("未知实体");
  const fields=definition.fields.filter(field => !["state","minimum","version_minimum","guard_target","guarded_by","price_coefficient","price_scale"].includes(field.key) && field.relation?.cardinality !== "many" && !(entity === "packages" && field.key === "agreement_binding"));
  return entity === "price_versions" ? [...fields,{key:"price",label:"单价",type:"text" as const}] : fields;
}
export function requiredFields(entity: string): readonly string[] {
  const required = ["parties", "materials", "projects", "agreements", "packages", "price_versions"].includes(entity) ? ["code"] : [];
  if (entity === "packages") required.push("project");
  if (entity === "agreements") required.push("customer", "currency", "kind");
  if (entity === "materials") required.push("name", "unit");
  if (["parties","projects"].includes(entity)) required.push("name");
  if (["customer_material_codes","customer_global_codes"].includes(entity)) required.push("party", "material", "code");
  if (entity === "customer_material_codes") required.push("agreement");
  if (entity === "package_agreement_bindings") required.push("package", "agreement");
  if (entity === "package_materials") required.push("package", "material");
  if (entity === "addresses") required.push("party");
  if (entity === "price_versions") required.push("agreement", "version", "price", "currency");
  return required;
}
export interface FieldIssue { readonly field: string; readonly message: string }
export function catalogIssues(entity: string, values: JsonObject): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const add = (field: string, message: string) => issues.push({field,message});
  for (const field of requiredFields(entity)) {
    const value = values[field];
    if (value === null || value === undefined || (typeof value === "string" && !value.trim())) add(field, "此字段必须明确填写或选择");
  }
  for (const field of editableFields(entity)) {
    const value = values[field.key];
    if (value === null || value === undefined || value === "") continue;
    try {
      if (field.type === "date") calendarDate(String(value));
      if (field.type === "number" && (!Number.isSafeInteger(value) || Number(value) < 1)) throw new Error("必须是正的安全整数");
      const options = CHOICES[`${entity}.${field.key}`];
      if (options && !options.some(([id]) => id === value)) throw new Error("请选择支持的值");
      if (field.key === "price") parseDecimal(String(value), {maxScale:4, allowNegative:false, maxDigits:12});
      if (field.key === "quantity") parseDecimal(String(value), {maxScale:3, allowNegative:false});
      if (field.key === "warranty_duration_value") { const duration = parseDecimal(String(value), {maxScale:0, allowNegative:false, maxDigits:5}); if (BigInt(duration.digits)>36500n) throw new Error("质保时长不能超过36500个所选单位"); }
    } catch (error) { add(field.key, error instanceof Error ? error.message : String(error)); }
  }
  return issues;
}
export function catalogPlan(entity: string, values: JsonObject, existing?: AuthorityRow): TransactionPlan {
  if (!EDITABLE_ENTITIES.some(key => key === entity)) throw new Error("此实体不可用通用建档入口写入");
  if (existing && IMMUTABLE_ENTITIES.includes(entity)) throw new Error("历史绑定与价格版本不可修改；请新建版本");
  const issues = catalogIssues(entity, values);
  // 包件物料独立草稿允许数量暂缺，但非法数量仍须修复。
  if (issues.length) throw new Error(issues.map(issue => `${issue.field}：${issue.message}`).join("；"));
  const allowed = new Set(editableFields(entity).map(field => field.key));
  const clean: Record<string, TransactionValue> = {};
  for (const [key, value] of Object.entries(values)) {
    if (!allowed.has(key)) throw new Error(`拒绝未声明的写入字段：${key}`);
    clean[key] = value;
  }
  if (entity === "price_versions") {
    clean.minimum = "0"; clean.version_minimum = "1"; clean.guard_target = {entity:"price_versions",tempId:"record"};
    const price=encodePrice(String(values.price));delete clean.price;clean.price_coefficient=price.coefficient;clean.price_scale=price.scale;
  }
  if (entity === "package_agreement_bindings") clean.state = "bound";
  return {contract:"vibetable.transaction-plan.v1", modelId:MODEL_ID, operations:[existing ? {entity,kind:"update",recordId:existing.id,expectedDigest:existing.digest,values:clean} : {entity,kind:"create",tempId:"record",values:clean}]};
}
