import type { FieldProtectionDeclaration, TransactionDeclaration, TransactionDecimal, TransactionRule } from "@vibetable/plugin-sdk";
import manifest from "../../manifest.json" with { type: "json" };

// 安装、原生规则登记和设置页使用同一份随包声明。
export interface ModelRelationDecl { readonly entity: string; readonly field: string; readonly cardinality: "one" | "many" }
export interface ModelFieldDecl {
  readonly key: string;
  readonly label: string;
  readonly type: "text" | "number" | "bool" | "date" | "dateTime" | "email" | "url" | "relation" | "file";
  readonly file?: { readonly maxFiles: number; readonly maxBytesPerFile: number; readonly allowedMimeTypes: readonly string[] };
  readonly precision?: "integer" | "float64";
  readonly relation?: ModelRelationDecl;
}
export interface ModelEntityDecl {
  readonly key: string;
  readonly label: string;
  readonly operations: readonly ("read" | "query" | "create" | "update" | "delete")[];
  readonly fields: readonly ModelFieldDecl[];
}
export interface PluginModelDeclaration {
  readonly contract: "vibetable.plugin-model.v1";
  readonly modelId: string;
  readonly version: number;
  readonly entities: readonly ModelEntityDecl[];
}
export type TransactionDecimalDecl = TransactionDecimal;
export type TransactionRuleDecl = TransactionRule;
export type TransactionDeclarationJson = TransactionDeclaration & { readonly decimals: readonly TransactionDecimal[] };
interface RelationHop { readonly field: string; readonly target: string }

export const MODEL_DECLARATION = manifest.permissions.model as PluginModelDeclaration;
/** 插件字段保护声明：随包静态清单（403 个 TransactionPlan 写入字段 + report_editions.archive_file 文件写入），只列出真实写入的模型字段，
 *  不随模型新增字段自动扩张；排除 relation:many、宿主维护的单值反向引用与预留 note（清单由 tests/field-protection.test.mjs 对照审计逐实体钉死）。
 *  本模块被 Node 测试直接加载，只从 SDK 做类型导入；清单的宿主准入镜像校验只在测试期（tests/field-protection.test.mjs 调用同一 SDK validator），
 *  运行时（后台预热 / 前台 / 事务初始化）不扫描这 404 项：宿主安装 / CLI 打包已校验，缺能力或状态读失败只影响设置页。 */
export const FIELD_PROTECTION_DECLARATION = manifest.permissions.fieldProtection as FieldProtectionDeclaration;
export const TRANSACTIONS_DECLARATION = manifest.permissions.transactions as TransactionDeclarationJson;
export const MODEL_ID = MODEL_DECLARATION.modelId;
export const MODEL_VERSION = MODEL_DECLARATION.version;

/** 五阶段固定顺序与闭集值（普通/特殊阶段共用）。 */
export const STAGE_NAMES = ["prepayment", "onDelivery", "acceptance", "audit", "warranty"] as const;
export type StageName = (typeof STAGE_NAMES)[number];
export const STAGE_BASE_KINDS = ["package_net", "package_gross", "explicit_basis"] as const;
export const SPECIAL_BASIS_KINDS = ["staged_non_full", "per_stage_basis"] as const;

const KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** 本地结构性自检（与平台 Go/Pydantic 校验同一闭集），启动诊断与测试共用。 */
export function validateDeclarations(): string[] {
  const problems: string[] = [];
  const model = MODEL_DECLARATION;
  if (model.entities.length > 45) problems.push("实体超过 45 个");
  const entities = new Map(model.entities.map((entity) => [entity.key, entity]));
  const entityLabels = new Set<string>();
  for (const entity of model.entities) {
    if (!KEY_PATTERN.test(entity.key)) problems.push(`实体 key 非法：${entity.key}`);
    if (entityLabels.has(entity.label)) problems.push(`实体 label 重复：${entity.label}`);
    entityLabels.add(entity.label);
    if (entity.fields.length > 64) problems.push(`${entity.key} 字段超过 64`);
    if (!entity.operations.includes("read") || !entity.operations.includes("query")) problems.push(`${entity.key} 缺 read/query`);
    const keys = new Set<string>();
    const labels = new Set<string>();
    let scalar = false;
    for (const field of entity.fields) {
      if (field.key === "id" || !KEY_PATTERN.test(field.key)) problems.push(`${entity.key}.${field.key} key 非法`);
      if (keys.has(field.key)) problems.push(`${entity.key}.${field.key} 重复`);
      if (labels.has(field.label)) problems.push(`${entity.key}.${field.label} label 重复`);
      keys.add(field.key);
      labels.add(field.label);
      if (field.type === "number" && !field.precision) problems.push(`${entity.key}.${field.key} number 缺 precision`);
      if (field.type !== "number" && field.precision) problems.push(`${entity.key}.${field.key} 非 number 带 precision`);
      if (field.type === "relation") {
        scalar = scalar || false;
        if (!field.relation) problems.push(`${entity.key}.${field.key} relation 缺声明`);
        else {
          const target = entities.get(field.relation.entity);
          if (!target) problems.push(`${entity.key}.${field.key} 关系目标不存在：${field.relation.entity}`);
          else {
            const reverse = target.fields.find((candidate) => candidate.key === field.relation!.field);
            if (!reverse?.relation || reverse.relation.entity !== entity.key || reverse.relation.field !== field.key)
              problems.push(`${entity.key}.${field.key} 与 ${field.relation.entity}.${field.relation.field} 不是互逆两端`);
          }
        }
      } else if (field.relation) problems.push(`${entity.key}.${field.key} 非 relation 带 relation`);
      else scalar = true;
    }
    if (!scalar) problems.push(`${entity.key} 缺少标量字段`);
  }
  const declaration = TRANSACTIONS_DECLARATION;
  if (declaration.modelId !== model.modelId) problems.push("事务声明 modelId 与模型不一致");
  if (declaration.decimals.length > 67) problems.push("decimals 超过 67");
  if (declaration.rules.length > 205) problems.push("rules 超过 205");
  const fieldsOf = (entityKey: string): Map<string, ModelFieldDecl> | undefined => {
    const entity = entities.get(entityKey);
    return entity ? new Map(entity.fields.map((field) => [field.key, field])) : undefined;
  };
  const decimals = new Set<string>();
  for (const decimal of declaration.decimals) {
    const key = `${decimal.entity}\u0000${decimal.field}`;
    if (decimals.has(key)) problems.push(`decimal 重复：${key}`);
    decimals.add(key);
    const fields = fieldsOf(decimal.entity);
    const field = fields?.get(decimal.field);
    if (!field) problems.push(`decimal 字段不存在：${key}`);
    else if (decimal.storage === "decimalText" && field.type !== "text") problems.push(`decimalText 需 text 字段：${key}`);
    else if (decimal.storage === "integerUnits" && !(field.type === "number" && field.precision === "integer")) problems.push(`integerUnits 需整数 number 字段：${key}`);
    if (!(decimal.scale >= 0 && decimal.scale <= 18 && decimal.digits >= 1 && decimal.digits <= 38 && decimal.scale <= decimal.digits))
      problems.push(`decimal 精度非法：${key}`);
    if (decimal.sign !== undefined && !["positive", "nonnegative"].includes(decimal.sign)) problems.push(`decimal 符号约束非法：${key}`);
  }
  function pathTarget(source: string, path: readonly RelationHop[], allowSelf = false): string | null {
    if (path.length > 4 || (!allowSelf && !path.length)) return null;
    for (const hop of path) {
      const edge = fieldsOf(source)?.get(hop.field)?.relation;
      if (edge?.cardinality !== "one" || edge.entity !== hop.target) return null;
      source = hop.target;
    }
    return source;
  }
  const ids = new Set<string>();
  for (const rule of declaration.rules) {
    if (!rule.id || rule.id.length > 64 || ids.has(rule.id)) problems.push(`规则 id 非法/重复：${rule.id}`);
    ids.add(rule.id);
    const fields = fieldsOf(rule.entity);
    if (!fields) problems.push(`规则实体不存在：${rule.entity}`);
    const match = rule.kind === "sameTarget" ? rule : rule.kind === "balance" ? rule.currentWhen : undefined;
    if (match) {
      const left = pathTarget(rule.entity, match.left);
      if (!left || left !== pathTarget(rule.entity, match.right, rule.kind === "sameTarget"))
        problems.push(`${rule.id} 的两条单值关系路径必须到达同一实体`);
    }
    if (rule.kind === "sameTarget" && rule.whenPresent !== undefined && rule.whenPresent !== rule.left[0]?.field)
      problems.push(`${rule.id} 的可空条件必须是左侧路径的首个字段`);
    if (rule.kind === "unique") {
      if (rule.fields.length === 0 || rule.fields.length > 8) problems.push(`${rule.id} unique 字段数非法`);
      for (const name of rule.fields) if (!fields?.has(name)) problems.push(`${rule.id} unique 字段不存在：${name}`);
    } else if (rule.kind === "atMostOne") {
      if (rule.fields.length !== 2 || new Set(rule.fields).size !== 2 || rule.fields.some(name => fields?.get(name)?.relation?.cardinality !== "one"))
        problems.push(`${rule.id} 需要两个不同的单值关系字段`);
    } else if (rule.kind === "reference") {
      if (!fields?.has(rule.field)) problems.push(`${rule.id} reference 字段不存在`);
      if (!entities.has(rule.target)) problems.push(`${rule.id} reference 目标不存在`);
    } else if (rule.kind === "conservation" || rule.kind === "balance") {
      if (!decimals.has(`${rule.entity}\u0000${rule.amount}`)) problems.push(`${rule.id} amount 未注册 decimal`);
      if (!decimals.has(`${rule.target}\u0000${rule.limit}`)) problems.push(`${rule.id} limit 未注册 decimal`);
      const relation = fields?.get(rule.relation);
      if (!relation || relation.type !== "relation" || relation.relation?.entity !== rule.target || relation.relation.cardinality !== "one")
        problems.push(`${rule.id} relation 必须是 cardinality=one 且指向 target`);
      const amount = declaration.decimals.find((d) => d.entity === rule.entity && d.field === rule.amount);
      const limit = declaration.decimals.find((d) => d.entity === rule.target && d.field === rule.limit);
      if (amount && limit && amount.scale !== limit.scale) problems.push(`${rule.id} conservation/balance 标度不一致`);
    } else if (rule.kind === "parentFreeze") {
      const parent = pathTarget(rule.entity, rule.parentPath);
      if (!parent || !fieldsOf(parent)?.has(rule.parentStateField)) problems.push(`${rule.id} 冻结父路径无效`);
      for (const name of rule.fields ?? []) if (!fields?.has(name)) problems.push(`${rule.id} 冻结字段不存在：${name}`);
    } else if (rule.kind === "reversalBalance") {
      const spec = rule.reversal;
      const original = fields?.get(spec.original)?.relation;
      if (original?.entity !== rule.entity || original.cardinality !== "one") problems.push(`${rule.id} 原行必须是同实体单值关系`);
      const owner = pathTarget(rule.entity, spec.ownerPath);
      const ownerFields = owner ? fieldsOf(owner) : undefined;
      if (!ownerFields?.has(spec.ownerStateField)) problems.push(`${rule.id} 退回父状态路径无效`);
      if (!fields?.has(spec.purpose)) problems.push(`${rule.id} 退回用途字段不存在`);
      const quantity = declaration.decimals.find(d => d.entity === rule.entity && d.field === spec.quantity);
      if (!quantity || quantity.nullable || quantity.sign !== "positive") problems.push(`${rule.id} 退回数量必须为非空正数 decimal`);
      for (const name of spec.sameFields) if (!fields?.has(name)) problems.push(`${rule.id} 退回身份字段不存在：${name}`);
      for (const name of spec.sameOwnerFields) if (!ownerFields?.has(name)) problems.push(`${rule.id} 退回父身份字段不存在：${name}`);
      if (!spec.requiredStates.includes(spec.confirmedState)) problems.push(`${rule.id} 确认状态必须要求完整退回关联`);
    } else if (rule.kind === "reservationBalance") {
      const spec = rule.reservation;
      for (const selector of [spec.purpose, spec.phase]) {
        const target = pathTarget(rule.entity, selector.path);
        if (!target || !fieldsOf(target)?.has(selector.field)) problems.push(`${rule.id} 权威状态路径无效`);
      }
      for (const [entity, field] of [[rule.entity, spec.quantity], [spec.obligation.entity, spec.obligation.quantity], ...(spec.plans ? [[spec.plans.entity, spec.plans.quantity]] : [])]) {
        const decimal = declaration.decimals.find(d => d.entity === entity && d.field === field);
        if (!decimal || decimal.nullable || !["nonnegative", "positive"].includes(decimal.sign ?? "")) problems.push(`${rule.id} 数量必须声明非空非负 decimal：${entity}.${field}`);
      }
      if (spec.plans && (!pathTarget(spec.plans.entity, spec.plans.currentWhen.left) || pathTarget(spec.plans.entity, spec.plans.currentWhen.left) !== pathTarget(spec.plans.entity, spec.plans.currentWhen.right))) problems.push(`${rule.id} 当前计划路径无效`);
    } else if (rule.kind === "state") {
      if (Object.keys(rule.transitions).length === 0) problems.push(`${rule.id} state transitions 为空`);
      for (const name of rule.fields ?? []) if (!fields?.has(name)) problems.push(`${rule.id} state 冻结字段不存在：${name}`);
    }
  }
  return problems;
}

export function modelDeclarationJson(): PluginModelDeclaration {
  return structuredClone(MODEL_DECLARATION);
}
export function transactionsDeclarationJson(): TransactionDeclarationJson {
  return structuredClone(TRANSACTIONS_DECLARATION);
}
