import type { TransactionPlan, TransactionPreview } from "@vibetable/plugin-sdk";
import type { Authority, AuthorityRow } from "./authority.ts";
import { EDITABLE_ENTITIES, editableFields } from "./catalog.ts";
import { readWorkspace, sameProjection, type OverviewWorkspaceSnapshot } from "./workspace.ts";

export const termsSources = ["terms_drafts", "packages", "agreements", "standard_terms", "special_terms"];
export function recordSources(entity: string): string[] {
  const entities = new Set([entity]);
  for (const field of editableFields(entity)) if (field.relation) entities.add(field.relation.entity);
  if (entity === "packages") {
    entities.add("package_agreement_bindings");
    entities.add("agreements");
  }
  return [...entities];
}

const isRecord = (key: string) => EDITABLE_ENTITIES.some(entity => entity === key);

const termsEntities = ["terms_drafts", "standard_terms", "special_terms", "standard_stages", "special_stages"];

/** 单行清单的临时标识属于清单入口。跟进里程碑只写日期和依据，包件建档必填所属项目。 */
export function isCatalogReview(plan: TransactionPlan): boolean {
  const [op] = plan.operations;
  if (plan.operations.some(item => termsEntities.includes(item.entity))) return true;
  if (plan.operations.length !== 1 || !isRecord(op.entity)) return false;
  if (op.kind === "create") return op.entity !== "materials" || op.tempId === "record";
  return op.kind === "update" && (op.entity !== "packages" || Object.hasOwn(op.values, "project"));
}

/** 只识别建档和条款计划，其他面板即使写到某个共用实体，也不能套用这里的恢复条件。 */
export function catalogRequestSources(plan: TransactionPlan): string[] {
  if (!plan.operations.length) return [];
  if (plan.operations.every(op => isRecord(op.entity))) {
    // 预览不依赖表单的候选列表或历史详情。旧关联的反向更新另由 effects 定位。
    const sources = new Set<string>();
    for (const op of plan.operations) {
      sources.add(op.entity);
      if ("values" in op) for (const field of editableFields(op.entity))
        if (field.relation && op.values[field.key] != null) sources.add(field.relation.entity);
    }
    return [...sources];
  }
  if (plan.operations.every(op => termsEntities.includes(op.entity))) {
    const sources = ["terms_drafts", "packages"];
    if (plan.operations.some(op => "values" in op && op.values.basis_reference)) sources.push("agreements");
    return sources;
  }
  return [];
}

/** 原预览还可能写回旧关联的另一端，清空或替换时它不会出现在新值里。只按宿主表绑定定位。 */
export function catalogPreviewSources(preview: TransactionPreview): string[] {
  const sources = new Set(catalogRequestSources(preview.plan));
  if (!sources.size) return [];
  const affected = new Set(preview.effects.filter(effect => effect.operation !== "insert").map(effect => effect.tableId));
  for (const [key, binding] of Object.entries(preview.model.bindings))
    if (affected.has(binding.tableId)) sources.add(key);
  return [...sources];
}

/** 排列顺序与同表的无关行变化不改变原有行的写入边界。 */
export function catalogGuards(preview: TransactionPreview) {
  return preview.effects.filter(effect => effect.operation !== "insert")
    .map(({tableId, recordId, operation, expectedDigest}) => ({tableId, recordId, operation, expectedDigest}))
    .sort((a,b) => a.tableId < b.tableId ? -1 : a.tableId > b.tableId ? 1 :
      a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0);
}

export class PendingCatalogError extends Error {}

/** 冷重开从宿主取得原计划和关联更新。写入 effects 并不包含全部引用表。
 * 不把重读的新守卫写回计划，也不假设能在本地证明宿主一定会接受原请求。 */
export async function verifyCatalogRequest(authority: Authority, original: TransactionPreview, sources: readonly string[],
  previous?: OverviewWorkspaceSnapshot): Promise<OverviewWorkspaceSnapshot> {
  const snapshot = await readWorkspace(authority, sources, previous);
  const { rows, projections } = snapshot;
  // 确认条款的新增表只核实绑定，不把旧版本与历史阶段读成新计划。
  for (const key of new Set([...sources, ...original.plan.operations.map(op => op.entity)])) {
    const projection = projections[key] ?? authority.projection(key), prior = original.model.bindings[key];
    if (prior?.tableId !== projection.collection ||
        Object.entries(projection.fields).some(([field, id]) => field !== "id" && prior.fields[field] !== id))
      throw new Error("原请求的工作区绑定已变化。");
  }
  for (const effect of catalogGuards(original)) {
    const keys = sources.filter(key => projections[key].collection === effect.tableId);
    if (keys.length !== 1 || !effect.expectedDigest)
      throw new Error("无法核实原请求受影响行的绑定或守卫。");
    const row = rows[keys[0]].find(item => item.id === effect.recordId);
    if (!row || row.digest !== effect.expectedDigest) throw new Error("原记录已变化或不存在，请核对关联资料。");
  }
  for (const op of original.plan.operations) {
    if (op.kind !== "create") {
      const row = rows[op.entity]?.find(item => item.id === op.recordId);
      if (!row || row.digest !== op.expectedDigest) throw new Error("原记录已变化或不存在。");
    }
    if (!("values" in op)) continue;
    const references = isRecord(op.entity)
      ? editableFields(op.entity).flatMap(field => field.relation ? [[field.key, field.relation.entity] as const] : [])
      : [["package", "packages"], ["basis_reference", "agreements"]] as const;
    for (const [field, key] of references) {
      const id = op.values[field];
      if (id == null) continue;
      const target = rows[key]?.find(row => row.id === id);
      if (!target) throw new Error("原请求的关联资料已不可用。");
      if (field === "basis_reference" && op.values.currency && target.values.currency !== op.values.currency)
        throw new Error("依据合同币种已变化。");
    }
  }
  return snapshot;
}

export interface CatalogProject {
  readonly row: AuthorityRow;
  readonly projection: OverviewWorkspaceSnapshot["projections"][string];
}

/** 同一授权映射中的同一项目，且用户确认过的编号、名称仍然有效。 */
export function currentCatalogProject(snapshot: OverviewWorkspaceSnapshot, project: CatalogProject): AuthorityRow | undefined {
  const projection = snapshot.projections.projects;
  if (!projection || !sameProjection(project.projection, projection)) return undefined;
  return snapshot.rows.projects.find(row => row.id === project.row.id &&
    row.values.code === project.row.values.code && row.values.name === project.row.values.name);
}

type FormControl = HTMLInputElement | HTMLSelectElement;
export function controlValue(input: FormControl) {
  return input instanceof HTMLInputElement && input.type === "checkbox" ? input.checked : input.value;
}

/** 只保留手填原文、原记录与所选关联的身份。恢复时必须重新读取行，不能把输入覆盖到新版或另一份映射。 */
export function retainCatalogInput(
  snapshot: OverviewWorkspaceSnapshot, entity: string, row: AuthorityRow | undefined,
  controls: Iterable<FormControl>, changed: ReadonlySet<string>, relations: ReadonlyMap<string, string>,
  requireReselection = false,
) {
  // 关联选择框的 null 表示没有选中候选，空串表示主动选择了「未知 / 未选择」。
  const values = new Map<string, string | boolean | null>();
  const guards = new Map<string, { id: string; digest: string | undefined }>();
  const projections = snapshot.projections;
  if (row) guards.set(entity, {id:row.id, digest:row.digest});
  for (const input of controls) {
    const source = relations.get(input.id);
    if (source && input.value) {
      const target = snapshot.rows[source].find(item => item.id === input.value);
      guards.set(source, {id:input.value, digest:target?.digest});
    }
    if (source && input instanceof HTMLSelectElement && input.selectedIndex < 0) values.set(input.id, null);
    else if (source || changed.has(input.id)) values.set(input.id, controlValue(input));
  }
  return {
    id: row?.id,
    matches(next: OverviewWorkspaceSnapshot) {
      if (requireReselection) return false;
      for (const key of new Set([entity, ...guards.keys()])) {
        if (!sameProjection(projections[key], next.projections[key])) return false;
        const guard = guards.get(key);
        if (guard && (!guard.digest || next.rows[key].find(item => item.id === guard.id)?.digest !== guard.digest)) return false;
      }
      return true;
    },
    restore(controls: Iterable<FormControl>, includeRelations: boolean) {
      for (const input of controls) {
        const value = values.get(input.id);
        if (value === undefined || (!includeRelations && relations.has(input.id))) continue;
        if (value === null) (input as HTMLSelectElement).selectedIndex = -1;
        else if (typeof value === "boolean") (input as HTMLInputElement).checked = value;
        else input.value = value;
      }
    },
  };
}
