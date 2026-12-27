import type { TransactionOperation, TransactionPreview, TransactionValue } from "@vibetable/plugin-sdk";
import { CHOICES, EDITABLE_ENTITIES, editableFields, requiredFields } from "./catalog.ts";
import { MODEL_DECLARATION, MODEL_ID, STAGE_NAMES, TRANSACTIONS_DECLARATION } from "./domain/binding.ts";
import { decodePrice } from "./domain/price.ts";
import type { AuthorityRow } from "./authority.ts";
import type { OverviewWorkspaceSnapshot } from "./workspace.ts";

type Values = Readonly<Record<string, TransactionValue>>;
type Rows = OverviewWorkspaceSnapshot["rows"];
type Field = readonly [string, string];
export interface CatalogReview {
  readonly title: string;
  readonly target?: string;
  readonly fields: readonly Field[];
  readonly stages?: {readonly title: string; readonly lines: readonly string[]};
  readonly identity?: string;
}

const stageLabels = ["预付款", "到货款", "验收款", "审计款", "质保金"];
const triggers = {pending:"未约定", signing:"签订", delivery:"交付", acceptance:"验收", audit:"审计", warranty_end:"质保到期", explicit:"约定日期"};
const bases = {package_net:"本包件净额", package_gross:"本包件含税额", explicit_basis:"约定基数"};
const specialKinds = {staged_non_full:"非 100% 分阶段约定", per_stage_basis:"阶段独立基数"};

/** 与空值提示同名的原文单独标明。标记本身也要包一层，避免另一段原文冒充已经标出的值。 */
function literal(value: string): string {
  const visible = value.replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, "");
  return visible.startsWith("文本「") || ["清空","未提供","未写入","空字符串"].includes(visible)
    ? "文本「" + value + "」" : value;
}

function present(value: unknown, empty: string, options?: Record<string, string>, suffix = ""): string {
  if (value === undefined) return "未写入";
  if (value === null) return empty;
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value !== "string" && typeof value !== "number") throw new Error("计划包含无法核对的字段值。");
  if (options && Object.hasOwn(options, value)) return options[value];
  return value === "" ? "空字符串" : literal(String(value)) + suffix;
}

function rowLabel(row: AuthorityRow): string {
  const { code, source_key, name, label, version } = row.values;
  return [code ?? source_key, name ?? label, version == null ? null : "版本 " + version]
    .filter(value => typeof value === "string" && value.trim()).join(" · ");
}

/** 只按请求中的确切引用定位。重名显示编号，编号也有歧义时再列记录标识。 */
function reference(rows: Rows, entity: string, id: unknown): string {
  const row = rows[entity]?.find(item => item.id === id);
  const code = row?.values.code ?? row?.values.source_key;
  if (!row || typeof code !== "string" || !code.trim()) throw new Error("无法核实关联资料的业务编号。");
  const label = rowLabel(row);
  return rows[entity].some(item => item !== row && rowLabel(item) === label)
    ? label + "（记录标识 " + row.id + "）" : literal(label);
}

function recordReview(op: TransactionOperation, rows: Rows): CatalogReview {
  if (op.kind !== "create" && op.kind !== "update") throw new Error("无法核对建档操作。");
  const {entity, values} = op;
  const label = MODEL_DECLARATION.entities.find(item => item.key === entity)!.label;
  const original = op.kind === "update" ? rows[entity].find(row => row.id === op.recordId) : undefined;
  const empty = original ? "清空" : "未提供";
  const required = requiredFields(entity);
  const fields = editableFields(entity).map<Field>(field => {
    const value = field.key === "price" ? decodePrice(values.price_coefficient, values.price_scale) : values[field.key];
    if (required.includes(field.key) && (value == null || value === "")) throw new Error("原计划缺少" + field.label + "。");
    if (field.relation && value != null) return [field.label, reference(rows, field.relation.entity, value)];
    const choices = CHOICES[entity + "." + field.key];
    const choice = choices?.find(([key]) => key === value)?.[1];
    return [field.label, choice && field.key === "currency" ? value + " · " + choice : choice ?? present(value, empty)];
  });
  if (entity === "package_agreement_bindings") fields.push(["绑定状态", present(values.state, empty, {bound:"已绑定"})]);
  // 包件物料和地址可能没有单独编号。仅用原守卫对应的行和本次可读的关联补足对象说明。
  const originalLabel = original && (rowLabel(original) || editableFields(entity).flatMap(field => {
    if (!field.relation) return [];
    const related = rows[field.relation.entity]?.find(row => row.id === original.values[field.key]);
    return related ? [rowLabel(related)] : [];
  }).filter(Boolean).join(" · "));
  return {
    title: (original ? "更新" : "新建") + label,
    target: originalLabel ? "原" + label + " · " + literal(originalLabel) : undefined,
    fields, identity: original?.id,
  };
}

function requiredText(values: Values, keys: string[], message: string) {
  if (keys.some(key => typeof values[key] !== "string" || !values[key].trim())) throw new Error(message);
}

function termsReview(ops: readonly TransactionOperation[], rows: Rows): CatalogReview {
  const head = ops[0];
  const draft = head.entity === "terms_drafts";
  const special = head.entity === "special_terms";
  if (!(head.kind === "create" || draft && head.kind === "update") ||
      (draft ? ops.length !== 1 : ops.length !== 7 || !special && head.entity !== "standard_terms"))
    throw new Error("条款计划不完整，无法核对草稿与版本。");
  const values = head.values, empty = head.kind === "update" ? "清空" : "未提供";
  if (!draft) {
    const basis = special ? ["basis_kind"] : ["base_kind", "base_amount"];
    requiredText(values, ["currency","total_ratio",...basis], "原计划缺少版本币种、约定总比例或基数口径。");
  }
  const old = ops.at(-1)!;
  if (!draft && (old.kind !== "delete" || old.entity !== "terms_drafts"))
    throw new Error("无法核实本次结束的草稿。");
  let target: string | undefined;
  if (old.kind === "update" || old.kind === "delete") {
    const original = rows.terms_drafts.find(row => row.id === old.recordId);
    if (!original) throw new Error("原草稿不可用。");
    const kind = present(original.values.kind, "", {standard:"普通", special:"特殊"});
    target = (draft ? "更新原" : "同时结束原") + kind + "草稿 · " +
      reference(rows, "packages", original.values.package) + " · 草稿 " + original.id.slice(-6);
  }
  const kind = draft ? values.kind : special ? "special" : "standard";
  if (!(kind === "standard" || kind === "special")) throw new Error("无法核实条款口径。");
  const title = draft ? (head.kind === "create" ? "新建" : "更新") + "条款草稿"
    : special ? "确认特殊条款新版本" : "确认普通条款新版本";
  const fields: Field[] = [
    ["包件", reference(rows, "packages", values.package)],
    ["依据合同", draft && values.basis_reference == null ? present(values.basis_reference, empty)
      : reference(rows, "agreements", values.basis_reference)],
    ["条款口径", kind === "standard" ? "普通 · 共同基数" : "特殊 · " + present(values.basis_kind, empty, specialKinds)],
  ];
  if (!draft) fields.push(["版本币种", present(values.currency, empty)]);
  if (!special) fields.push(["金额口径", present(values.base_kind, empty, bases)]);
  // 草稿只写入基数原文，所选依据合同的当前币种不能代替版本计划中的币种。
  const baseUnit = draft ? "" : values.currency === "CNY" ? " 元" : " " + values.currency;
  if (!draft && !special) fields.push(["本包件共同基数", present(values.base_amount, empty, undefined, baseUnit)]);
  const unit = present(values.warranty_duration_unit, empty, {day:"天", month:"月", year:"年"});
  fields.push(
    [draft ? "特殊约定总比例（小数原文）" : "约定总比例", present(values.total_ratio, empty, undefined, draft ? "" : "%")],
    ["质保时长", values.warranty_duration_unit && values.warranty_duration_value != null
      ? present(values.warranty_duration_value, empty) + " " + unit
      : present(values.warranty_duration_value, empty) + " · 单位 " + unit],
    ["质保起算", present(values.warranty_start_rule, empty, {acceptance:"验收", delivery:"交付", explicit:"约定日期"})],
    ["备注与变更依据", present(values.note, empty)],
  );
  // 普通版本的基数只在头上，特殊版本逐阶段读取；草稿的原文（包括非法小数）不换算。
  const stages = STAGE_NAMES.map((name, i) => {
    let source = values;
    if (!draft) {
      const entity = special ? "special_stages" : "standard_stages";
      const stage = ops.find(op => op.kind === "create" && op.entity === entity && op.values.name === name);
      if (stage?.kind !== "create" || head.kind !== "create" || !isTermsRef(stage.values.terms, head))
        throw new Error("无法核实五个阶段与条款版本的对应关系。");
      source = stage.values;
      requiredText(source, special ? ["ratio","trigger","base_amount","base_kind"] : ["ratio","trigger"],
        stageLabels[i] + "缺少比例、基数或触发条件。");
      if (typeof source.bank_guarantee !== "boolean") throw new Error(stageLabels[i] + "无法核实保函替代约定。");
    }
    const value = (draftKey: string, key: string) => source[draft ? draftKey + (i+1) : key];
    const base = !draft && !special ? values.base_amount : value("b", "base_amount");
    const baseKind = special ? "（" + present(source.base_kind, empty, bases) + "）" : "";
    const ratio = present(value("r", "ratio"), empty, undefined, draft ? "" : "%");
    const days = present(value("d", "due_days"), empty, undefined, " 天");
    const event = present(value("e", "trigger"), empty, triggers);
    const guarantee = present(value("g", "bank_guarantee"), empty);
    const note = present(value("t", "trigger_note"), empty);
    return stageLabels[i] + " · 基数 " + present(base, empty, undefined, baseUnit) + baseKind + " · 比例 " + ratio +
      " · 触发 " + event + " · 触发后天数 " + days + " · 保函替代 " + guarantee + " · 触发说明 " + note;
  });
  return {
    title, target, fields, identity: old.kind === "create" ? undefined : old.recordId,
    stages: {title: draft ? "五阶段 · 基数未记录币种 · 比例按草稿小数原文" : "五阶段 · 版本比例", lines: stages},
  };
}

function isTermsRef(value: TransactionValue, head: {entity:string; tempId:string}): boolean {
  return !!value && typeof value === "object" && "entity" in value && value.entity === head.entity &&
    "tempId" in value && value.tempId === head.tempId;
}

/** 核对宿主的直接操作及反向更新边界。更新及删除的行版本已由 verifyCatalogRequest 核实。 */
export function verifyCatalogBoundary(preview: TransactionPreview): void {
  const {plan, effects, model, declaration} = preview;
  if (plan.modelId !== MODEL_ID || plan.contract !== "vibetable.transaction-plan.v1" ||
      declaration?.modelId !== MODEL_ID || declaration.version !== TRANSACTIONS_DECLARATION.version)
    throw new Error("原计划的模型或保存规则已变化。");
  const remaining = [...effects];
  for (const op of plan.operations) {
    const id = op.kind === "create" ? preview.newIds?.[op.entity]?.[op.tempId] : op.recordId;
    const table = model.bindings[op.entity]?.tableId;
    const index = remaining.findIndex(effect => effect.tableId === table && effect.recordId === id &&
      (op.kind === "create" ? effect.operation === "insert" : effect.operation === op.kind && effect.expectedDigest === op.expectedDigest));
    if (!table || !id || index < 0) throw new Error("原计划与宿主写入范围不符。");
    remaining.splice(index, 1);
  }
  if (remaining.some(effect => effect.operation !== "update")) throw new Error("无法核实原计划的额外操作。");
}

export function buildCatalogReview(preview: TransactionPreview, rows: Rows): CatalogReview {
  verifyCatalogBoundary(preview);
  const {operations} = preview.plan;
  return operations.length === 1 && EDITABLE_ENTITIES.some(key => key === operations[0].entity)
    ? recordReview(operations[0], rows) : termsReview(operations, rows);
}

export function pendingCatalogReview(before: HTMLElement) {
  const panel = document.createElement("section");
  panel.id = "pending-catalog";
  panel.setAttribute("aria-label", "待保存的建档与条款");
  panel.hidden = true;
  before.before(panel);
  let shown: CatalogReview | undefined;
  return (review: CatalogReview | undefined) => {
    if (shown === review) return;
    shown = review;
    panel.replaceChildren();
    panel.hidden = !review;
    if (!review) return;
    const add = (parent: HTMLElement, tag: string, text: string) => {
      const element = document.createElement(tag);
      element.textContent = text;
      parent.append(element);
      return element;
    };
    add(panel, "h4", review.title);
    if (review.target) add(panel, "p", review.target);
    const fields = add(panel, "dl", "");
    for (const [label, value] of review.fields) {
      const field = add(fields, "div", "");
      add(field, "dt", label);
      add(field, "dd", value);
    }
    if (review.stages) {
      add(panel, "h5", review.stages.title);
      const list = add(panel, "ol", "");
      for (const stage of review.stages.lines) add(list, "li", stage);
    }
    if (review.identity) {
      const details = add(panel, "details", "");
      add(details, "summary", "核对原记录标识");
      add(details, "p", review.identity);
    }
  };
}
