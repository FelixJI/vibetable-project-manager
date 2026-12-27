import { PluginCapabilityError, type DataSnapshot, type DataSnapshotPosition, type DataSnapshotRequest, type DataVersion, type JsonObject, type JsonValue, type SurfaceCapabilities, type SurfaceModelStatus, type TransactionApplied, type TransactionPlan, type TransactionPreview, type TransactionStatus, type TransactionUnknown } from "@vibetable/plugin-sdk";
import { catalogGuards, catalogPreviewSources, catalogRequestSources, isCatalogReview, PendingCatalogError, verifyCatalogRequest } from "./catalog-read.ts";
import { buildCatalogReview, verifyCatalogBoundary, type CatalogReview } from "./catalog-review.ts";
import type { OverviewWorkspaceSnapshot } from "./workspace.ts";
import { decodePrice } from "./domain/price.ts";
import { calendarDate } from "./domain/dates.ts";
import { MODEL_DECLARATION, TRANSACTIONS_DECLARATION, validateDeclarations } from "./domain/binding.ts";
import { SNAPSHOT_OPEN_STAGE, readFailureMessage, snapshotAccessLost, verifyBinding } from "./snapshot-stage.ts";
import { SAVE_ACTIONS, appliedCleanupFailure, commitOutcome, describeCommitFailure, describeRefreshFailure, discardCleanupFailure, notCommittedRecordFailure, unknownRecordFailure, unsentRecordFailure, type CommitProof } from "./commit-outcome.ts";
import { entityProjection, type EntityProjection } from "./domain/projection.ts";
import { isMaterialListPlan, materialPlanRows } from "./material-list.ts";
import { readMaterialCapacity } from "./material-capacity.ts";
import { checkFreezeWorkspace, isFreezePlan } from "./reports/freeze-capacity.ts";
import { hasBudgetPackageScope, readBudgetPlanScope } from "./reports/budget-materials.ts";

export interface AuthorityRow { readonly id: string; readonly digest: string; readonly values: JsonObject }
export type { EntityProjection };
/** #590 快照读结果：按实体解码的行，以及快照读取点（一个宿主事务）内全部来源的完整版本向量（按授权表）。 */
export interface SnapshotRead {
  readonly rows: Readonly<Record<string, readonly AuthorityRow[]>>;
  readonly versions: Readonly<Record<string, DataVersion>>;
}
// SDK SURFACE_SNAPSHOT_CONTRACT / 数据查询契约：只以字符串字面量引用（插件运行时由宿主注入 SDK，旧 SDK 没有新导出，不能在模块加载期依赖新符号）。
const SNAPSHOT_CONTRACT: DataSnapshotRequest["contract"] = "vibetable.plugin-snapshot.v1";
const QUERY_CONTRACT = "vibetable.plugin-query.v2" as const;
export interface PendingTransaction { readonly requestId: string; readonly phase: "prepared" | "submitted" }
/** 宿主明确拒绝 commit（目录码 + not-committed 证明），或重新核验预览失败后的会话内可操作提示；结果未知不是拒绝，不记录。
 *  detail 是宿主原话（持久化失败时作为“已拒绝”的证据一并陈述）。 */
export interface CommitNotice { readonly stage: "submit" | "refresh"; readonly code: string; readonly detail: string; readonly message: string }
export class PendingFreezeError extends Error {}
export class PendingBudgetScopeError extends Error {}
const PENDING_KEY = "pmvt.pending_transaction.v1";

function isPreviewRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

// 两次宿主回包的 JSON 对象键顺序可以不同；计划操作顺序仍是宿主计划的一部分。
function samePlanValue(before: unknown, after: unknown): boolean {
  if (before === after) return true;
  if (before === null || after === null || typeof before !== "object" || typeof after !== "object"
    || Array.isArray(before) !== Array.isArray(after)) return false;
  const left = Object.entries(before), right = Object.keys(after);
  return left.length === right.length && left.every(([key, value]) =>
    Object.hasOwn(after, key) && samePlanValue(value, (after as Record<string, unknown>)[key]));
}

function sameRequest(original: TransactionPreview, next: TransactionPreview): boolean {
  return original.workspaceId === next.workspaceId && original.installationId === next.installationId
    && original.epoch === next.epoch && samePlanValue(original.plan, next.plan);
}

/** 业务数据仅经宿主查询/事务；私有存储只记录恢复身份。 */
export class Authority {
  model: SurfaceModelStatus | null = null;
  modelReadFailure: unknown = null;
  rulesReady = false;
  pending: PendingTransaction | null = null;
  /** 恢复存储不可读（如 stale 授权拒绝）时不得当作“无待核验”；写入保持禁用直至重读成功。 */
  pendingUnknown = false;
  preview: TransactionPreview | null = null;
  // 原请求是否仍有本会话已核对的建档依据。撤下预览不改变 prepared/submitted 或宿主回执。
  private catalogSources: readonly string[] = [];
  private catalogBlocked = false;
  // status 只返回最后一次预览。记住已核实的版本，避免丢回应或重开后把未经核对的刷新当成原版。
  private catalogRevision?: number;
  private storedCatalogRevision?: number;
  private savingCatalogRevision = false;
  get catalogPreviewBlocked(): boolean { return this.catalogBlocked && this.pending?.phase === "prepared"; }
  revokeCatalog(affected: (key: string) => boolean): void {
    if (!this.pending || !this.catalogSources.some(affected)) return;
    this.catalogBlocked = true;
    this.preview = null;
  }
  /** 最近一次宿主明确拒绝 commit（已证明未写入）或重新核验预览失败的可操作提示；仅内存，随放弃、应用、新预览或成功的重新核验清除。 */
  notice: CommitNotice | null = null;
  /** 宿主已确认 applied、但本地恢复标识尚未清除的回执：本会话只允许「核验保存结果」重试清理，不能发起新的保存。 */
  applied: TransactionApplied | null = null;
  /** 本会话内已收到宿主“该原请求仍为 prepared / 未提交”的证据（本会话预览、状态查询 prepared、目录拒绝）。冷重开仅有技术标识，核验前不允许放弃。 */
  private confirmed = false;
  /** 最近一次成功落盘的阶段：内存锁定为 submitted 但写盘失败时它仍是旧值，重开前每次核验都要补写。 */
  private persisted: PendingTransaction["phase"] | null = null;
  /** 会话内宿主取消凭据（transaction.submit 返回 null 或 plugin_cancel_requested）：写回 prepared 落盘失败时连同原预览一起保留，
   *  供「核验保存结果」在同一请求状态确认为 prepared 时重试写回并恢复同一预览；真实 unknown / 未回执没有这份凭据，不会写回。 */
  private cancelProof: { readonly requestId: string; readonly preview: TransactionPreview; readonly proof: CommitProof } | null = null;
  /** 宿主已取消（未写入）但写回 prepared 落盘失败：本会话仍锁定为只能查询原请求，等待重试写回。 */
  get cancelled(): boolean { return this.cancelProof !== null && this.pending?.phase === "submitted"; }
  /** 冷重开的 prepared 记录必须先经「核验保存结果」或「刷新预览」确认宿主状态，才允许放弃。 */
  get canDiscard(): boolean { return this.pending?.phase === "prepared" && this.confirmed; }
  readonly api: SurfaceCapabilities;
  constructor(api: SurfaceCapabilities) { this.api = api; }
  get ready(): boolean { return this.model?.status === "completed" && this.rulesReady && !this.pendingUnknown; }
  /** 宿主对 snapshot.open 明确回 plugin_api_unsupported（旧宿主 / 固定 SDK 包）后，同一 Authority 会话内记住：后续读取改为逐表读取并核对版本，
   *  不再每次都先试一次快照。撤权 / 超限 / 传输失败不会改变这项判断（它们本来就不降级）。 */
  private snapshotUnsupported = false;
  /** 本会话能否用 #590 快照读：SDK 有 openSnapshot 方法，且宿主尚未明确表示不支持。 */
  get snapshotSupported(): boolean { return !this.snapshotUnsupported && typeof this.api.data.openSnapshot === "function"; }

  async initialize(): Promise<void> {
    const problems = validateDeclarations();
    if (problems.length) throw new Error(problems.join("；"));
    // 两项只读请求可并行。两者都落定后再处理失效绑定，期间保持写入门禁。
    this.rulesReady = false;
    const [storage, model] = await Promise.allSettled([
      this.loadPending(),
      this.queryModel(),
    ]);
    if (model.status === "rejected") throw model.reason;
    await this.settleModelRead();
    if (storage.status === "rejected") throw storage.reason;
  }
  /** 恢复标识读取：stale 授权拒读只归类为“待核验未知”；其它存储错误同样置未知并原样上抛，不吞。
   *  只有确认无标识或完整有效（非空 requestId + 闭集 phase）才解除未知；非法标识保留现场、保持禁写，绝不当无待核验。 */
  private async loadPending(): Promise<void> {
    let stored: import("@vibetable/plugin-sdk").JsonValue;
    try { stored = await this.api.storage.get(PENDING_KEY); }
    catch (error) {
      this.pendingUnknown = true;
      if (error instanceof PluginCapabilityError && error.code === "plugin_model_binding_stale") return;
      throw error;
    }
    if (stored === null) {
      this.catalogRevision = this.storedCatalogRevision = undefined;
      this.pendingUnknown = false; this.pending = null; this.preview = null; this.persisted = null; return;
    }
    // phase 只接受两个字符串字面量（严格等值，String() 会把 ["prepared"] 等非字符串误当合法）；
    // requestId 拒绝空与纯空白，但不 trim/重写原 ID。
    if (typeof stored !== "object" || Array.isArray(stored)
      || typeof stored.requestId !== "string" || stored.requestId.trim() === ""
      || typeof stored.phase !== "string" || (stored.phase !== "prepared" && stored.phase !== "submitted")
      || (stored.previewRevision !== undefined && (stored.phase !== "prepared" || !isPreviewRevision(stored.previewRevision)))) {
      this.pendingUnknown = true;
      throw new Error("事务恢复标识无效；请保留现场，不要重新提交");
    }
    this.pendingUnknown = false;
    this.pending = { requestId: stored.requestId, phase: stored.phase as PendingTransaction["phase"] };
    this.preview = null;
    this.persisted = this.pending.phase;
    this.catalogRevision = this.storedCatalogRevision = stored.previewRevision;
    // 冷重开仅有技术标识：没有原表单，也没有本会话的宿主状态证据；prepared 记录核验前不允许放弃。
    this.confirmed = false; this.notice = null; this.cancelProof = null;
  }
  /** 只处理权威模型读取。拒读时不再沿用旧绑定，也不推断宿主返回了 stale 状态。 */
  private async queryModel(requestId?: string): Promise<SurfaceModelStatus> {
    try {
      const previous = this.model;
      this.model = requestId ? await this.api.model.status({ requestId }) : await this.api.model.read();
      this.revokeCatalog(key => this.model?.status !== "completed" ||
        !samePlanValue(previous?.bindings[key], this.model.bindings[key]));
      this.modelReadFailure = null;
      return this.model;
    } catch (error) {
      if (snapshotAccessLost(error)) {
        this.revokeCatalog(() => true);
        this.model = null;
        this.modelReadFailure = error;
      }
      throw error;
    }
  }
  async readModel(): Promise<SurfaceModelStatus> {
    this.rulesReady = false;
    const model = await this.queryModel();
    await this.settleModelRead();
    return model;
  }
  /** 读模收尾（readModel 与 initialize 共用）：修复映射成功（或存储恢复）后先重读技术 pending，再允许任何写入。 */
  private async settleModelRead(): Promise<void> {
    if (this.pendingUnknown && this.model?.status === "completed") await this.loadPending();
  }
  /** configure 回执只作即时参考；最终权威状态以真实 model.read 重读为准（repair 亦同）。 */
  async configureModel(mode: "create" | "map" | "repair"): Promise<SurfaceModelStatus | null> {
    this.rulesReady = false;
    let receipt: SurfaceModelStatus | null = null;
    try { receipt = await this.api.model.configure({ mode }); this.model = receipt; }
    finally { await this.readModel(); }
    return receipt;
  }
  async modelStatus(): Promise<void> {
    this.rulesReady = false;
    await this.queryModel(this.model?.requestId);
  }
  async configureRules(): Promise<boolean> {
    this.rulesReady = false;
    if (this.model?.status !== "completed") throw new Error("模型未完整绑定，不能登记业务规则");
    const result = await this.api.transaction.configure({ declaration: TRANSACTIONS_DECLARATION });
    this.rulesReady = result?.status === "configured" && result.modelId === TRANSACTIONS_DECLARATION.modelId && result.version === TRANSACTIONS_DECLARATION.version;
    if (this.rulesReady && this.preview && isCatalogReview(this.preview.plan)) await this.checkCatalogPreview(this.preview);
    return this.rulesReady;
  }
  /** 实体的授权表与字段映射（唯一来源 entityProjection）：行读取与 data.versions 探针共用。 */
  projection(entity: string): EntityProjection {
    return entityProjection(this.model, entity);
  }
  /** 实体参与行解码的非文件字段声明（与 MODEL_DECLARATION 同源）。 */
  private rowFields(entity: string) {
    return MODEL_DECLARATION.entities.find(item => item.key === entity)!.fields.filter(field => field.type !== "file");
  }
  /** 单行解码：data.query 分页与 #590 快照分块共用的唯一实现（记录身份 / 并发守卫校验、日期规范化、价格解码），逐项与既有读法一致。 */
  private decodeRow(entity: string, fields: readonly { readonly key: string; readonly type: string }[], canonical: Readonly<Record<string, string>>, item: JsonObject, digest: unknown): AuthorityRow {
    if (typeof item.id !== "string" || !item.id.trim() || typeof digest !== "string" || !digest.trim()) throw new Error("查询缺少记录身份或并发守卫");
    const values: Record<string, JsonValue> = {};
    for (const field of fields) {
      let value = item[canonical[field.key]] ?? null;
      if (field.type === "date" && value !== null) {
        // PocketBase date reads use an exact UTC-midnight carrier; other timestamps are not calendar dates.
        const match = typeof value === "string" ? /^(\d{4}-\d{2}-\d{2})(?: 00:00:00\.000Z)?$/.exec(value) : null;
        if (!match) throw new Error(`宿主日期 ${entity}.${item.id}.${field.key} 不是日历日或 UTC 午夜日期：${JSON.stringify(value)}`);
        try { value = calendarDate(match[1]); } catch (error) { throw new Error(`宿主日期 ${entity}.${item.id}.${field.key} 无效：${String(value)}；${error instanceof Error ? error.message : String(error)}`); }
      }
      values[field.key] = value;
    }
    if (entity === "price_versions") values.price = decodePrice(values.price_coefficient, values.price_scale);
    return { id: item.id, digest, values };
  }
  async rows(entity: string, observePage?: (schemaRevision: string, dataRevision: number) => void): Promise<AuthorityRow[]> {
    const model = this.model;
    const { collection, fields: canonical, fieldIds } = this.projection(entity);
    const fields = this.rowFields(entity);
    const rows: AuthorityRow[] = [];
    const ids = new Set<string>();
    const pageSize = 200;
    let firstPage: { schemaRevision: string; dataRevision: number; totalRows: number } | undefined;
    const incomplete = (detail: string) => new Error(`查询结果不完整（${entity}）。${detail}，请重新读取。`);
    for await (const page of this.api.data.pages({contract:QUERY_CONTRACT, collection, fields:fieldIds, pageSize})) {
      verifyBinding(this.model, model);
      if (page.contract !== "vibetable.plugin-query-page.v2" || page.complete !== true || !Array.isArray(page.items))
        throw incomplete("未取得完整数据页");
      if (typeof page.schemaRevision !== "string" || !page.schemaRevision.trim() || !Number.isSafeInteger(page.dataRevision) || page.dataRevision < 0)
        throw incomplete("宿主未返回来源版本");
      if (firstPage && (page.schemaRevision !== firstPage.schemaRevision || page.dataRevision !== firstPage.dataRevision))
        throw new Error("读取期间来源已变化，请重新读取");

      // 此处只读未筛选的整张表。complete 表示计算值已就绪，SDK 按游标翻页，并不保证记录已收齐。
      const end = rows.length + page.items.length;
      if (!Number.isSafeInteger(page.totalRows) || page.totalRows < 0 || page.totalRows !== page.filteredRows ||
          (firstPage && firstPage.totalRows !== page.totalRows) || page.items.length > pageSize || end > page.totalRows)
        throw incomplete("记录总数不一致");
      if (page.nextCursor === null ? end !== page.totalRows
        : typeof page.nextCursor !== "string" || !page.nextCursor || !page.items.length || end === page.totalRows)
        throw incomplete("分页进度与总数不符");
      firstPage ??= { schemaRevision: page.schemaRevision, dataRevision: page.dataRevision, totalRows: page.totalRows };
      observePage?.(page.schemaRevision, page.dataRevision);
      for (const item of page.items) {
        if (typeof item?.id !== "string" || !item.id.trim() || ids.has(item.id)) throw incomplete("记录编号缺失或重复");
        ids.add(item.id);
        // 固定宿主会把未填值明确投影为 null。缺失的属性不能在 decodeRow 中被当作空值。
        if (fieldIds.some(id => !Object.hasOwn(item, id) || item[id] === undefined)) throw incomplete("缺少请求的字段");
        const digest = page.rowGuards && Object.hasOwn(page.rowGuards, item.id) ? page.rowGuards[item.id] : undefined;
        rows.push(this.decodeRow(entity, fields, canonical, item, digest));
      }
    }
    if (ids.size !== firstPage?.totalRows) throw incomplete("未收齐记录");
    return rows;
  }
  /** #590 快照读：给定实体在宿主同一个事务物化的快照里一次读完（openSnapshot → readBatch 直到读完 → 释放）。
   *  快照来源必须是不重复的授权表：同一授权表的多个实体合并为一个来源（字段取并集），分块后按各自投影分别解码。
   *  行解码与 rows() 同一实现（decodeRow）；读完或失败都释放句柄。宿主拒绝（撤权 / 通配授权）、超限（plugin_snapshot_limit）、
   * 传输失败等一律原样上抛，由调用方决定是否退回，这里绝不降级。 */
  async snapshotRows(entities: readonly string[], signal?: AbortSignal): Promise<SnapshotRead> {
    const unique = [...new Set(entities)];
    const bindings = new Map<string, { readonly entity: string; readonly projection: EntityProjection }[]>();
    const fieldIds = new Map<string, string[]>();
    for (const entity of unique) {
      const projection = this.projection(entity);
      const group = bindings.get(projection.collection) ?? [];
      group.push({ entity, projection });
      bindings.set(projection.collection, group);
      const merged = fieldIds.get(projection.collection) ?? [];
      for (const field of projection.fieldIds) if (!merged.includes(field)) merged.push(field);
      fieldIds.set(projection.collection, merged);
    }
    const request: DataSnapshotRequest = { contract: SNAPSHOT_CONTRACT,
      sources: [...fieldIds].map(([collection, fields]) => ({ query: { contract: QUERY_CONTRACT, collection, fields } })) };
    let snapshot: DataSnapshot;
    if (this.snapshotUnsupported) throw markSnapshotOpenStage(new PluginCapabilityError("plugin_api_unsupported", "宿主已明确不支持快照读取"));
    try { snapshot = await this.api.data.openSnapshot(request, signal); }
    catch (error) {
      if ((error as { code?: unknown } | null)?.code === "plugin_api_unsupported") this.snapshotUnsupported = true;
      throw markSnapshotOpenStage(error);
    }
    // 读取结果与释放结果分开记录：读取失败时释放错误不覆盖原因；读取成功但释放失败（非 stale）仍上抛，不静默泄漏句柄。
    let result: { readonly value: SnapshotRead } | { readonly error: unknown };
    try { result = { value: await readSnapshot(snapshot, bindings, entity => this.rowFields(entity), (entity, fields, canonical, item, digest) => this.decodeRow(entity, fields, canonical, item, digest), signal) }; }
    catch (error) { result = { error }; }
    try { await closeSnapshot(snapshot); }
    catch (error) { if ("value" in result) result = { error }; }
    if ("error" in result) throw result.error;
    return result.value;
  }
  // 核对结果只附着在本会话那一份宿主预览上。换请求、冷开或撤下预览都不复用其展示。
  private catalogChecks = new WeakMap<TransactionPreview, {snapshot: OverviewWorkspaceSnapshot; review: CatalogReview}>();
  get catalogReviewSnapshot(): OverviewWorkspaceSnapshot | undefined {
    return this.ready && this.preview ? this.catalogChecks.get(this.preview)?.snapshot : undefined;
  }
  get catalogReview(): CatalogReview | undefined {
    return this.ready && this.preview ? this.catalogChecks.get(this.preview)?.review : undefined;
  }
  private async checkCatalogPreview(candidate: TransactionPreview, previous?: OverviewWorkspaceSnapshot): Promise<void> {
    const {pending, preview, model, lookupSequence} = this;
    const current = () => this.pending === pending && this.preview === preview && this.lookupSequence === lookupSequence &&
      this.model === model && this.ready && !this.catalogPreviewBlocked;
    const changed = () => new PendingCatalogError("核对期间资料或原请求状态已变化，请核验保存结果。");
    try {
      const known = this.catalogChecks.get(candidate);
      const snapshot = await verifyCatalogRequest(this, candidate, catalogPreviewSources(candidate), previous ?? known?.snapshot);
      const review = buildCatalogReview(candidate, snapshot.rows);
      if (known && !samePlanValue(known.review, review)) throw new Error("关联资料已变化，请重新核对。");
      if (!current()) throw changed();
      this.catalogChecks.set(candidate, {snapshot, review});
    } catch (cause) {
      if (!current()) throw changed();
      this.preview = null;
      throw new PendingCatalogError("原请求的资料核对未通过。" + readFailureMessage(cause) +
        " 可核验保存结果，排除问题后刷新预览，或确认未提交后放弃预览。", {cause});
    }
  }
  async prepare(plan: TransactionPlan): Promise<TransactionStatus> {
    if (!this.ready) throw new Error("模型或规则未就绪，请在设置中完成原生确认");
    if (this.pending) throw new Error("存在待核验事务；先查询原请求，禁止重复提交");
    const verifyMaterials = isMaterialListPlan(plan)
      ? await this.checkMaterials(() => readMaterialCapacity(this, plan)) : null;
    const result = await this.api.transaction.preview({plan});
    if (result.status !== "prepared") throw new Error("宿主未生成可确认预览");
    const catalog = catalogPreviewSources(result);
    if (catalog.length && !isPreviewRevision(result.previewRevision))
      throw new PendingCatalogError("宿主未提供有效的预览版本，请核对资料。");
    // 直接操作的守卫保留在原计划中。计划外的反向更新只能由宿主原版预览证明。
    const reciprocal = catalog.length > 0 && catalogGuards(result).some(effect => !result.plan.operations.some(op =>
      op.kind !== "create" && op.recordId === effect.recordId && result.model.bindings[op.entity]?.tableId === effect.tableId));
    const revision = reciprocal || verifyMaterials ? result.previewRevision : undefined;
    await this.writePrepared(result.requestId, revision);
    this.catalogRevision = catalog.length ? result.previewRevision : undefined;
    this.storedCatalogRevision = revision;
    this.persisted = "prepared";
    this.pending = {requestId:result.requestId, phase:"prepared"};
    this.catalogSources = catalog;
    this.catalogBlocked = false;
    this.notice = null;
    this.cancelProof = null;
    this.confirmed = true;
    if (verifyMaterials) {
      // 宿主已签发原请求，后续复核失败也要保住原 ID。确认入口只在复核后打开。
      if (!samePlanValue(plan, result.plan)) this.blockCatalog("物料清单与宿主预览计划不一致。");
      this.verifyMaterialPreview(result);
      await this.checkMaterials(verifyMaterials);
    }
    if (isCatalogReview(plan) || isCatalogReview(result.plan)) {
      if (!samePlanValue(plan, result.plan)) this.blockCatalog("宿主返回的建档或条款计划与本次请求不一致。");
      await this.checkCatalogPreview(result);
    }
    this.preview = result;
    return result;
  }
  private verifyMaterialPreview(preview: TransactionPreview): void {
    const binding = this.model?.bindings.materials;
    if (!binding || !samePlanValue(binding, preview.model.bindings.materials) ||
        preview.declaration?.modelId !== TRANSACTIONS_DECLARATION.modelId ||
        preview.declaration.version !== TRANSACTIONS_DECLARATION.version)
      this.blockCatalog("物料清单绑定或保存规则已变化。");
    try { materialPlanRows(preview.plan); }
    catch (error) { this.blockCatalog(readFailureMessage(error)); }
    const ids = new Set(preview.plan.operations.map(op => op.kind === "create" && preview.newIds?.materials?.[op.tempId]));
    if (ids.size !== preview.plan.operations.length || preview.effects.length !== ids.size ||
        preview.effects.some(item => item.operation !== "insert" || item.tableId !== binding.tableId ||
          !item.recordId || !ids.delete(item.recordId)))
      this.blockCatalog("物料清单与宿主新增范围不一致。");
  }
  private async checkMaterials<T>(read: () => Promise<T>): Promise<T> {
    const {pending, preview, model, lookupSequence} = this;
    let result: T;
    try { result = await read(); }
    catch (cause) {
      if (this.pending === pending && this.preview === preview) this.preview = null;
      throw new PendingCatalogError(`物料清单核对未通过，本次未发送提交。${readFailureMessage(cause)}` +
        (pending ? " 可核验保存结果，排除问题后刷新预览，或确认未提交后放弃预览。" : " 请重新核对清单。"), {cause});
    }
    if (!this.ready || this.model !== model || this.pending !== pending || this.preview !== preview ||
        this.lookupSequence !== lookupSequence || this.catalogPreviewBlocked)
      throw new PendingCatalogError("核对期间资料或原请求状态已变化，本次未发送提交。请重新核对。");
    return result;
  }
  // 恢复的是宿主保存的原计划，可能来自旧版或在工作区增量写入前生成。
  // 容量不足只使本次预览失效，不作为“明确拒绝”凭证，也不改写原请求状态。
  private async recheckFreeze(plan: TransactionPlan, requestId: string): Promise<void> {
    const preview = this.preview, pending = this.pending;
    try {
      await checkFreezeWorkspace(this, plan);
    } catch (error) {
      if (this.preview === preview) this.preview = null;
      const detail = error instanceof Error ? error.message : String(error);
      throw new PendingFreezeError(`签发容量核对未通过，本次未发送提交，不能直接确认。${detail} 可「${SAVE_ACTIONS.recover}」查询原请求，排除问题后「${SAVE_ACTIONS.refresh}」。`);
    }
    if (!this.ready || !pending || pending.phase !== "prepared" || pending.requestId !== requestId
      || this.pending !== pending || this.preview !== preview)
      throw new PendingFreezeError(`签发核对期间请求状态已变化，本次未发送提交。请「${SAVE_ACTIONS.recover}」。`);
  }
  private async recheckBudgetScope<T>(requestId: string, check: () => Promise<T>): Promise<T> {
    const preview = this.preview, pending = this.pending;
    let result: T;
    try { result = await check(); }
    catch (error) {
      if (this.preview === preview) this.preview = null;
      const detail = error instanceof Error ? error.message : String(error);
      throw new PendingBudgetScopeError(`预算范围核对未通过，本次未发送提交，原预览无法直接确认。${detail} 可「${SAVE_ACTIONS.recover}」查询原请求，确认未提交后「${SAVE_ACTIONS.discard}」并重新选择范围，或在依据恢复后「${SAVE_ACTIONS.refresh}」。`);
    }
    if (!this.ready || !pending || pending.phase !== "prepared" || pending.requestId !== requestId
      || this.pending !== pending || this.preview !== preview)
      throw new PendingBudgetScopeError(`预算范围核对期间请求状态已变化，本次未发送提交。请「${SAVE_ACTIONS.recover}」。`);
    return result;
  }
  async submit(): Promise<TransactionApplied | null> {
    if (this.catalogPreviewBlocked || !this.ready || !this.pending || this.pending.phase !== "prepared" || !this.preview) throw new Error("没有本次可提交预览；恢复结果只允许查询");
    const requestId = this.pending.requestId;
    const preview = this.preview;
    if (isMaterialListPlan(preview.plan)) {
      this.verifyMaterialPreview(preview);
      await this.checkMaterials(() => readMaterialCapacity(this, preview.plan));
    }
    if (isFreezePlan(preview.plan)) await this.recheckFreeze(preview.plan, requestId);
    if (hasBudgetPackageScope(preview.plan))
      await this.recheckBudgetScope(requestId, () => readBudgetPlanScope(this, preview.plan));
    if (isCatalogReview(preview.plan)) await this.checkCatalogPreview(preview);
    // ① 持久化边界：submitted 标识落盘失败发生在发送之前——没有任何提交被发出；预览保留在内存，可再次确认。
    //    这是本地存储路径（独立阶段错误），无论错误码是否在宿主拒绝目录内都不能按宿主 commit 解释。
    try { await this.api.storage.set(PENDING_KEY, {requestId, phase:"submitted"}); }
    catch (cause) { throw unsentRecordFailure(cause); }
    this.persisted = "submitted";
    this.lockSubmitted(requestId);
    let result: TransactionApplied | TransactionUnknown | null;
    try { result = await this.api.transaction.submit({requestId}); }
    catch (error) {
      // ② 宿主证据边界：只有 transaction.commit 自己抛出的 PluginCapabilityError 才进入目录分类（commit-outcome.ts 逐码列明，不按前缀一概而论）；
      // 证据不足（plugin_commit_unknown / 传输失败 / 非 SDK 错误）保持 submitted 封闭：只能查询原请求，绝不当成拒绝放行。
      const outcome = error instanceof PluginCapabilityError ? commitOutcome(error) : "unknown";
      if (outcome === "unknown") throw error;
      const proof: CommitProof = { code: (error as PluginCapabilityError).code, message: (error as Error).message, kind: outcome === "cancelled" ? "cancelled" : "rejected" };
      // 取消凭据 / 明确拒绝的证据先记入内存（即使随后写回 prepared 落盘失败，本会话仍能在「核验保存结果」时据此恢复）；
      // 写入前取消不记录 notice（同一预览保留，不是“预览已失效”）。
      if (outcome === "cancelled") this.cancelProof = { requestId, preview, proof };
      this.notice = outcome === "cancelled" ? null : { stage: "submit", code: proof.code, detail: proof.message, message: describeCommitFailure(error, "submit", "submitted").message };
      // ③ 写回 prepared 必须先落盘：失败时内存保持锁定，单独报持久化失败（不是宿主拒绝）。
      await this.restorePrepared(requestId, outcome === "cancelled" ? preview : null, proof);
      if (outcome !== "cancelled") throw error;
      return null;
    }
    if (result?.status === "applied") { await this.settleApplied(result); return result; }
    // 固定Host的null（真实原生取消）证明未commit；unknown或丢回应不可降回prepared。
    if (result === null) {
      const proof: CommitProof = { code: "", message: "", kind: "cancelled" };
      this.cancelProof = { requestId, preview, proof };
      await this.restorePrepared(requestId, preview, proof);
    }
    return null;
  }
  private lookupSequence = 0;
  private checkLookup(sequence: number, pending: PendingTransaction, result: TransactionStatus): void {
    if (sequence === this.lookupSequence && this.pending === pending && result.requestId !== pending.requestId)
      this.preview = null;
    if (sequence !== this.lookupSequence || this.pending !== pending || result.requestId !== pending.requestId)
      throw new PendingFreezeError(`核验应答与当前原请求不符，不能确认该预览。请「${SAVE_ACTIONS.recover}」。`);
  }
  private writePrepared(requestId: string, previewRevision?: number) {
    return this.api.storage.set(PENDING_KEY, previewRevision === undefined
      ? {requestId, phase:"prepared"} : {requestId, phase:"prepared", previewRevision});
  }
  private guardRevisionWrite(): void {
    if (this.savingCatalogRevision) throw new PendingCatalogError("正在保存原请求的预览版本，请稍后核验。");
  }
  private blockCatalog(message: string): never {
    this.preview = null;
    this.catalogBlocked = true;
    throw new PendingCatalogError(message + "请核验保存结果，确认未提交后可放弃预览。");
  }
  private checkCatalogStatus(status: TransactionPreview): void {
    const catalog = catalogRequestSources(status.plan).length > 0;
    if (!catalog && this.catalogRevision === undefined) return;
    if (!catalog || !isPreviewRevision(status.previewRevision) ||
        (this.catalogRevision !== undefined && status.previewRevision !== this.catalogRevision))
      this.blockCatalog("原请求的预览版本未核实。");
    this.catalogRevision = status.previewRevision;
  }
  private async saveCatalogRevision(sequence: number, pending: PendingTransaction, preview: TransactionPreview): Promise<void> {
    this.savingCatalogRevision = true;
    try { await this.writePrepared(pending.requestId, preview.previewRevision); }
    catch { throw new PendingCatalogError("无法保存原请求的预览版本，不能确认。请核验保存结果，确认未提交后可放弃预览。"); }
    finally { this.savingCatalogRevision = false; }
    this.checkLookup(sequence, pending, preview);
    this.catalogRevision = this.storedCatalogRevision = preview.previewRevision;
    if (this.catalogPreviewBlocked || !this.ready) throw new PendingCatalogError("刷新期间资料已失效，请核验原请求。");
  }
  async refreshPrepared(): Promise<TransactionStatus> {
    this.guardRevisionWrite();
    if (!this.ready || this.pending?.phase !== "prepared") throw new Error("仅已证明未提交的原请求允许显式刷新");
    const pending = this.pending, { requestId } = pending;
    const sequence = ++this.lookupSequence;
    const prior = this.preview;
    this.preview = null;  // 旧预览先清除：重新核验期间与失败后都不能直接确认
    // ① 宿主证据边界：状态查询失败 → 原样上抛，内存不变（仍 prepared），不进入目录分类。
    const current = await this.api.transaction.status({requestId});
    this.checkLookup(sequence, pending, current);
    if (current.status === "applied") { await this.settleApplied(current); return current; }
    if (current.status !== "prepared") {
      // 正向证据（unknown）：先在内存锁定，再落盘；落盘失败也不放开（重开后从旧 prepared 恢复，仍先核验）。
      this.lockSubmitted(requestId); await this.persistSubmitted(requestId);
      throw new Error("原请求状态未知，只能继续查询，不能重提");
    }
    // 宿主确认原请求仍为 prepared（未提交）：这是原请求状态的唯一依据，也是冷重开记录在本会话的核验证据（到此才允许放弃）。
    this.confirmed = true; this.notice = null;
    this.checkOriginalRequest(prior, current);
    this.checkCatalogStatus(current);
    const catalog = catalogPreviewSources(current);
    if (this.catalogPreviewBlocked) throw new PendingCatalogError("原预览的资料已失效，请放弃预览，重读资料后重新办理。");
    const materialList = isMaterialListPlan(current.plan);
    let catalogSnapshot: OverviewWorkspaceSnapshot | undefined;
    if (catalog.length) {
      try {
        if (materialList) this.verifyMaterialPreview(current);
        else {
          catalogSnapshot = await verifyCatalogRequest(this, current, catalog);
          if (isCatalogReview(current.plan)) buildCatalogReview(current, catalogSnapshot.rows);
        }
      } catch (error) {
        this.checkLookup(sequence, pending, current);
        const detail = readFailureMessage(error);
        throw new PendingCatalogError(`原请求的资料核对未通过。${detail} 可核验保存结果，确认未提交后可放弃预览。`, { cause:error });
      }
      this.checkLookup(sequence, pending, current);
      if (this.catalogPreviewBlocked || !this.ready)
        throw new PendingCatalogError("核对期间资料已失效，请核验原请求。");
      // 首次刷新旧标识也必须先留住原版本。刷新即使丢失回应，也可能已改写同一请求的 status。
      if (this.storedCatalogRevision !== current.previewRevision) await this.saveCatalogRevision(sequence, pending, current);
    }
    const verifyMaterials = materialList
      ? await this.checkMaterials(() => readMaterialCapacity(this, current.plan)) : null;
    if (isFreezePlan(current.plan)) await this.recheckFreeze(current.plan, requestId);
    const verifyBudgetScope = hasBudgetPackageScope(current.plan)
      ? await this.recheckBudgetScope(requestId, () => readBudgetPlanScope(this, current.plan)) : null;
    this.checkLookup(sequence, pending, current);
    let refreshed: TransactionStatus;
    try { refreshed = await this.api.transaction.preview({plan:current.plan,requestId,refresh:true}); }
    catch (error) {
      // ② 重新核验只发 status / preview，没有发送提交；刷新阶段的目录码不带 commit 的 not-committed 保证（事务 stale 可能代表另一方已提交），
      //    只记录“预览未完成 + 宿主状态 prepared”的可操作提示。
      this.checkLookup(sequence, pending, current);
      if (error instanceof PluginCapabilityError) this.notice = { stage: "refresh", code: error.code, detail: error.message, message: describeRefreshFailure(error) };
      throw error;
    }
    this.checkLookup(sequence, pending, refreshed);
    if (refreshed.status === "applied") { await this.settleApplied(refreshed); return refreshed; }
    if (refreshed.status !== "prepared") { this.lockSubmitted(requestId); await this.persistSubmitted(requestId); return refreshed; }
    // 宿主重新生成预览期间，预算范围可能已经变更。仍按刚读的版本核对后才打开确认入口。
    if (verifyBudgetScope) {
      await this.recheckBudgetScope(requestId, verifyBudgetScope);
      this.checkLookup(sequence, pending, refreshed);
    }
    this.checkOriginalRequest(current, refreshed);
    if (this.catalogPreviewBlocked || (catalog.length && !this.ready))
      throw new PendingCatalogError("刷新期间资料已失效，请核验原请求。");
    if (catalog.length) {
      if (!isPreviewRevision(refreshed.previewRevision) || refreshed.previewRevision !== current.previewRevision + 1)
        this.blockCatalog("刷新后的预览版本与原请求不一致。");
      await this.saveCatalogRevision(sequence, pending, refreshed);
    }
    this.catalogSources = catalog;
    if (verifyMaterials) {
      this.verifyMaterialPreview(refreshed);
      await this.checkMaterials(verifyMaterials);
    }
    if (isCatalogReview(refreshed.plan)) await this.checkCatalogPreview(refreshed, catalogSnapshot);
    this.preview = refreshed;
    return refreshed;
  }
  private checkOriginalRequest(original: TransactionPreview | null, next: TransactionPreview): void {
    if (!original) return;
    const freeze = isFreezePlan(original.plan) || isFreezePlan(next.plan);
    const catalog = catalogPreviewSources(original);
    if (!freeze && !catalog.length && !catalogRequestSources(next.plan).length) return;
    if (sameRequest(original, next)) {
      if (isMaterialListPlan(original.plan) && !samePlanValue(original.newIds, next.newIds))
        this.blockCatalog("物料清单的新增记录标识已变化。");
      if (isCatalogReview(original.plan)) {
        if (!samePlanValue(original.newIds, next.newIds)) this.blockCatalog("原计划的新增记录标识已变化。");
        try { verifyCatalogBoundary(next); }
        catch (error) { this.blockCatalog(readFailureMessage(error)); }
      }
      if (catalog.length && (!samePlanValue(catalogGuards(original), catalogGuards(next)) ||
          [...catalog, ...original.plan.operations.map(op => op.entity)].some(key =>
            !samePlanValue(original.model.bindings[key], next.model.bindings[key]))))
        this.blockCatalog("原预览涉及的记录、版本或绑定已变化。");
      return;
    }
    this.preview = null;
    if (!freeze) this.blockCatalog("宿主返回的计划与原预览不一致。");
    throw new PendingFreezeError("签发预览与宿主原请求的计划不一致，不能确认。请核验保存结果，再刷新预览；确认未提交后也可放弃预览。");
  }
  async recover(): Promise<TransactionStatus | null> {
    this.guardRevisionWrite();
    if (!this.pending) return null;
    const pending = this.pending, { requestId } = pending;
    const sequence = ++this.lookupSequence;
    let result: TransactionStatus;
    try { result = await this.api.transaction.status({requestId}); }
    catch (error) {
      // 无法核实宿主原请求时，撤下旧业务内容，保留原请求供再次核验。
      if (sequence === this.lookupSequence && this.pending === pending && this.preview &&
          (isFreezePlan(this.preview.plan) || isCatalogReview(this.preview.plan) || isMaterialListPlan(this.preview.plan)))
        this.preview = null;
      throw error;
    }
    this.checkLookup(sequence, pending, result);
    if (result.status === "applied") { await this.settleApplied(result); return result; }
    if (result.status === "prepared") {
      if (pending.phase === "prepared") {
        this.confirmed = true;
        this.checkOriginalRequest(this.preview, result);
        this.checkCatalogStatus(result);
        if (this.preview && isMaterialListPlan(result.plan)) {
          this.verifyMaterialPreview(result);
          await this.checkMaterials(() => readMaterialCapacity(this, result.plan));
        }
        if (this.preview && this.ready && isCatalogReview(result.plan)) await this.checkCatalogPreview(this.preview);
      } else {
        // 内存仍锁定为 submitted、但宿主对同一请求再次确认 prepared：只有本会话持有未写入的正面证据（取消凭据 / 目录拒绝）才重试写回；
        // 真实 unknown / 未回执的记录没有这份证据，不因状态查询降回 prepared（只允许查询，不自行重提）。
        const cancel = this.cancelProof;
        const notice = this.notice;
        if (cancel?.requestId === requestId) {
          try {
            this.checkOriginalRequest(cancel.preview, result);
            this.checkCatalogStatus(result);
            if (isMaterialListPlan(result.plan)) {
              this.verifyMaterialPreview(result);
              await this.checkMaterials(() => readMaterialCapacity(this, result.plan));
            }
          } catch (error) {
            if (error instanceof PendingCatalogError) {
              // 清单容量核对期间可能已由更新的查询确认 applied，不可写回旧身份。
              this.checkLookup(sequence, pending, result);
              await this.restorePrepared(requestId, null, cancel.proof);
            }
            throw error;
          }
          await this.restorePrepared(requestId, cancel.preview, cancel.proof);
        } else if (notice?.stage === "submit") await this.restorePrepared(requestId, null, { code: notice.code, message: notice.detail, kind: "rejected" });
      }
      return result;
    }
    // 走到这里宿主状态为 unknown：内存尚未锁定、或 submitted 标识没有落盘成功（上次写失败）时先锁定再补写。
    if (this.pending.phase === "prepared" || this.persisted !== "submitted") { this.lockSubmitted(requestId); await this.persistSubmitted(requestId); }
    return result;
  }
  async discardUnsubmitted(): Promise<void> {
    this.guardRevisionWrite();
    if (this.pending?.phase !== "prepared") throw new Error("曾提交的事务必须保留原请求身份并查询结果");
    if (!this.confirmed) throw new Error(`重开的待核验事务尚未核验宿主状态：请先「${SAVE_ACTIONS.recover}」或「${SAVE_ACTIONS.refresh}」，确认未提交后再放弃`);
    try { await this.api.storage.delete(PENDING_KEY); }
    catch (cause) { throw discardCleanupFailure(cause); }
    this.pending = null; this.preview = null; this.notice = null; this.confirmed = false; this.persisted = null; this.cancelProof = null;
  }
  /** 宿主确认 applied：先在内存锁定（不能再放弃 / 提交），再清除恢复标识；清除失败则保留回执，只允许「核验保存结果」重试清理。 */
  private async settleApplied(result: TransactionApplied): Promise<void> {
    this.lockSubmitted(result.requestId);
    try { await this.api.storage.delete(PENDING_KEY); }
    catch (cause) { this.applied = result; throw appliedCleanupFailure(cause); }
    this.applied = null; this.pending = null; this.persisted = null;
  }
  /** 写回 prepared：先落盘再放宽内存；落盘失败时内存保持 submitted（只允许查询），单独报持久化失败，不把它当成宿主拒绝。 */
  private async restorePrepared(requestId: string, preview: TransactionPreview | null, proof: CommitProof = { code: "plugin_cancel_requested", message: "宿主在写入前取消", kind: "cancelled" }): Promise<void> {
    try { await this.writePrepared(requestId, this.storedCatalogRevision); }
    catch (cause) { throw notCommittedRecordFailure(cause, this.pending?.phase === "submitted", proof); }
    this.persisted = "prepared";
    this.pending = {requestId, phase:"prepared"};
    this.preview = this.catalogBlocked ? null : preview;
    this.confirmed = true;
    this.cancelProof = null;
    if (this.preview && isCatalogReview(this.preview.plan)) await this.checkCatalogPreview(this.preview);
  }
  /** 内存锁定为 submitted（宿主正向证据一到，本会话立即不能放弃 / 提交）；落盘由调用方随后完成。 */
  private lockSubmitted(requestId: string): void {
    this.pending = {requestId, phase:"submitted"};
    this.preview = null; this.notice = null; this.confirmed = false; this.applied = null; this.cancelProof = null;
  }
  /** 结果未知后的落盘：内存已先锁定，写盘失败只影响重开后的核验要求，不放开本会话。 */
  private async persistSubmitted(requestId: string): Promise<void> {
    try { await this.api.storage.set(PENDING_KEY, {requestId, phase:"submitted"}); }
    catch (cause) { throw unknownRecordFailure(cause); }
    this.persisted = "submitted";
  }
}

type DecodeRow = (entity: string, fields: readonly { readonly key: string; readonly type: string }[], canonical: Readonly<Record<string, string>>, item: JsonObject, digest: unknown) => AuthorityRow;

/** snapshot.open 阶段的失败在原错误对象上附加 snapshotStage:"open"（见 snapshot-stage.ts）：code / message / 类型都不变；
 *  对象不可扩展时保留原错误、不带标记（调用方按不降级处理）。续读 / 释放阶段的失败不带标记。 */
function markSnapshotOpenStage(error: unknown): unknown {
  if (error && typeof error === "object") {
    try { Object.defineProperty(error, "snapshotStage", { value: SNAPSHOT_OPEN_STAGE, enumerable: false, configurable: true }); }
    catch { /* 不可扩展的错误对象：保留原错误 */ }
  }
  return error;
}

/** 逐批读完快照：按宿主给的 next 续读直到 null；每个分块按该授权表的每个实体投影分别解码（同表多绑定各自得到自己的行）。
 *  signal（可选）只在后台预备读取时传入：取消由宿主回 plugin_cancel_requested，调用方据此丢弃结果；前台正式读取从不取消。 */
async function readSnapshot(snapshot: DataSnapshot, bindings: ReadonlyMap<string, readonly { readonly entity: string; readonly projection: EntityProjection }[]>,
  fields: (entity: string) => readonly { readonly key: string; readonly type: string }[], decodeRow: DecodeRow, signal?: AbortSignal): Promise<SnapshotRead> {
  const rows: Record<string, AuthorityRow[]> = {};
  for (const group of bindings.values()) for (const { entity } of group) rows[entity] = [];
  let next: DataSnapshotPosition | null = null;
  for (;;) {
    const batch = await snapshot.readBatch(next, signal);
    for (const chunk of batch.chunks) {
      if (!chunk.complete) throw new Error("查询结果不完整，不能用于编辑");
      for (const item of chunk.items) {
        for (const { entity, projection } of bindings.get(chunk.collection) ?? []) rows[entity].push(decodeRow(entity, fields(entity), projection.fields, item, typeof item.id === "string" ? chunk.rowGuards[item.id] : undefined));
      }
    }
    if (batch.next === null) break;
    next = batch.next;
  }
  // Authority.snapshotRows 只请求无筛选整表。SDK 保证分块到达 filteredRows，
  // 这里还要确认实际收齐 totalRows 个不同的记录，防止容量或重号核对漏掉旧行。
  for (const source of snapshot.sources) {
    const entity = bindings.get(source.collection)?.[0].entity;
    if (!entity || !source.complete || source.totalRows !== source.filteredRows ||
        new Set(rows[entity].map(row => row.id)).size !== source.totalRows)
      throw new Error("查询结果不完整，整表快照缺行或存在重复记录，请重新读取。");
  }
  return { rows, versions: snapshot.versions };
}

/** 读完或失败后释放快照句柄。宿主已不再认识该句柄（plugin_snapshot_stale：已释放 / 过期 / 收回）时句柄已不存在，视为已释放；
 *  其它释放失败重试一次（释放幂等），仍失败则上抛，由调用方决定如何处理，不静默丢弃句柄。 */
async function closeSnapshot(snapshot: DataSnapshot): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try { await snapshot.close(); return; }
    catch (error) {
      if ((error as { code?: unknown } | null)?.code === "plugin_snapshot_stale") return;
      if (attempt >= 1) throw error;
    }
  }
}
