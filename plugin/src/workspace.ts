import type { DataVersion, DataVersions, DataVersionsRequest, DataVersionSource } from "@vibetable/plugin-sdk";
import type { Authority, AuthorityRow, SnapshotRead } from "./authority.ts";
import type { EntityProjection } from "./domain/projection.ts";
import { snapshotOpenUnsupported, verifyBinding, WorkspaceBindingError } from "./snapshot-stage.ts";

// 每个前台 Authority 对应一个窗口。切换后仅复用本次选择下成功读完的行集。
// 总览刷新会重组上次结果，但保留 rows 引用。弱集合既能识别它，也不会延长行的生命周期。
const selections = new WeakMap<Authority, { paged: boolean; snapshots: WeakSet<object> }>();
export function setWorkspacePaging(authority: Authority, paged: boolean): void {
  if (paged !== workspacePaging(authority)) selections.set(authority, { paged, snapshots: new WeakSet() });
}
export function workspacePaging(authority: Authority): boolean {
  return selections.get(authority)?.paged ?? false;
}

/** 保持 SDK 原错误（含 code 和类型）。归因只能来自实际失败的那次读取，批量拒绝不能猜是哪一张表。 */
const deniedCollections = new WeakMap<object, readonly string[]>();
export function failedWorkspaceCollections(error: unknown): readonly string[] | undefined {
  return error && typeof error === "object" ? deniedCollections.get(error) : undefined;
}
async function fromCollections<T>(collections: readonly string[], read: Promise<T>): Promise<T> {
  try { return await read; }
  catch (error) {
    if (error && typeof error === "object") deniedCollections.set(error, collections);
    throw error;
  }
}

export interface SourceRevision {
  readonly collection: string;
  readonly schemaRevision: string;
  readonly dataRevision: number;
}

/**
 * 可分阶段读取的报表工作区：先读决定口径的来源（如已保存预算版本），再按其真实内容补读其余来源，
 * 未用到的来源不读、不核对。所有阶段共享同一组版本证据：任一来源自首次读取起版本变化即拒绝，
 * verify() 通过即以重叠读取区间建立全部已读来源的一致视图，可用于冻结。
 */
export interface ReportWorkspace {
  /** 已读取的来源行；只含实际读取过的实体。 */
  readonly rows: Record<string, readonly AuthorityRow[]>;
  /** 已读取来源的版本证据；verify() 通过后才可作为一致快照。 */
  readonly revisions: Record<string, SourceRevision>;
  /** 读取尚未读取的实体；已读取的直接复用，不重复请求。 */
  read(entities: readonly string[]): Promise<void>;
  /** 核对全部已读取来源（含此前各阶段）的版本未变；任一变化即拒绝。 */
  verify(): Promise<void>;
}

export function openReportWorkspace(authority: Authority): ReportWorkspace {
  return openWorkspace(authority, "报表");
}

function openWorkspace(authority: Authority, scope: string, verifySource?: (key: string) => void): ReportWorkspace {
  const model = authority.model;
  if (model?.status !== "completed") throw new Error(`请先完成${scope}工作区绑定`);
  const bindings = model.bindings;
  const rows: Record<string, readonly AuthorityRow[]> = {};
  const revisions: Record<string, SourceRevision> = {};
  return {
    rows, revisions,
    async read(entities) {
      for (const entity of new Set(entities)) {
        if (rows[entity]) continue;
        verifySource?.(entity);
        const binding = bindings[entity];
        if (!binding) throw new Error(`${scope}缺少来源绑定：${entity}`);
        rows[entity] = await fromCollections([binding.tableId], authority.rows(entity, (schemaRevision, dataRevision) => {
          verifySource?.(entity);
          if (!schemaRevision || !Number.isSafeInteger(dataRevision)) throw new Error("宿主未返回来源版本：" + entity);
          const previous = revisions[entity];
          if (previous && (previous.schemaRevision !== schemaRevision || previous.dataRevision !== dataRevision))
            throw new Error("读取期间来源已变化，请重新读取");
          revisions[entity] = { collection: binding.tableId, schemaRevision, dataRevision };
        }));
        if (!revisions[entity]) throw new Error("未取得来源完整性证据：" + entity);
      }
    },
    async verify() {
      verifyBinding(authority.model, model);
      for (const [entity, version] of Object.entries(revisions)) {
        const page = await authority.api.data.query({ contract: "vibetable.plugin-query.v2", collection: version.collection, fields: ["id"], ids: [], pageSize: 1 });
        if (page.nextCursor) await authority.api.data.releaseCursor(page.nextCursor);
        if (page.complete !== true || page.schemaRevision !== version.schemaRevision || page.dataRevision !== version.dataRevision)
          throw new Error("读取期间来源已变化，请重新读取");
        // ids: [] 不取业务行，但固定宿主仍返回当前表的总数，可与完整读取独立核对。
        if (page.totalRows !== rows[entity].length)
          throw new Error(`查询结果不完整（${entity}）。复核时记录总数不一致，请重新读取。`);
      }
      verifyBinding(authority.model, model);
    },
  };
}

/** 所有首次读取完成后再核对来源版本，以重叠读取区间建立一致视图。 */
export async function readReportWorkspace(authority: Authority, entities: readonly string[]) {
  const workspace = openReportWorkspace(authority);
  await workspace.read(entities);
  await workspace.verify();
  return { rows: workspace.rows, revisions: workspace.revisions };
}

type WorkspaceSnapshot = Pick<ReportWorkspace, "rows" | "revisions">;
export interface OverviewReadStats {
  readonly fullReads: number;
  readonly reused: number;
  readonly batches: number;
  readonly fallbackQueries: number;
}

/** data.versions 返回的完整版本向量：schema / data 版本、时钟周期、投影内每个计算字段的定义、水位、就绪与状态。
 *  只以类型方式引用 SDK（插件运行时由宿主注入 SDK，旧 SDK 没有这些导出，不能在模块加载期依赖新符号）。 */
export type SourceVector = DataVersion;
export interface OverviewWorkspaceSnapshot extends WorkspaceSnapshot {
  /** 每个实体读取时实际请求的投影（授权表 + 字段 ID，与 Authority.rows 同源）；绑定或映射变化即不复用。 */
  readonly projections: Readonly<Record<string, EntityProjection>>;
  /** 最近一次同事务核对得到的完整版本向量（按实体）。旧宿主只有 id 探针，不产生向量，也不复用。 */
  readonly vectors: Readonly<Record<string, SourceVector>>;
}
interface ProbedVersion { readonly revision: SourceRevision; readonly vector: SourceVector | undefined }
type ProbedVersions = Map<string, ProbedVersion>;

// SDK DATA_VERSIONS_LIMITS.sources：单次 data.versions 至多 64 个来源；总览 40 个来源一批完成。
const DATA_VERSIONS_CONTRACT: DataVersionsRequest["contract"] = "vibetable.plugin-data-versions.v1";
const DATA_VERSIONS_SOURCES = 64;

function versionMatches(expected: SourceRevision, actual: SourceRevision | undefined): boolean {
  return actual?.collection === expected.collection && actual.schemaRevision === expected.schemaRevision && actual.dataRevision === expected.dataRevision;
}
/** 同一授权表，且每个逻辑字段仍映射到同一宿主字段 ID；只比较字段集合不够（两列互换映射时集合相同，行含义已变）。 */
export function sameProjection(left: EntityProjection | undefined, right: EntityProjection): boolean {
  if (!left || left.collection !== right.collection) return false;
  const keys = Object.keys(right.fields);
  return Object.keys(left.fields).length === keys.length && keys.every(key => left.fields[key] === right.fields[key]);
}
/** 完整向量：每个键都必须是宿主原样给出的已知值；缺失、null 或不完整一律视为没有版本证据。 */
function completeVector(vector: SourceVector | undefined): vector is SourceVector {
  return !!vector && typeof vector.schemaRevision === "string" && vector.schemaRevision.length > 0
    && typeof vector.dataRevision === "number" && Number.isSafeInteger(vector.dataRevision) && vector.dataRevision >= 0
    && typeof vector.clockPeriod === "string" && !!vector.computed && typeof vector.computed === "object"
    && !Array.isArray(vector.computed) && Object.values(vector.computed).every(entry => !!entry && entry.ready === true && typeof entry.watermark === "string" && entry.watermark.length > 0
      && Number.isSafeInteger(entry.definition) && entry.definition > 0 && typeof entry.status === "string");
}
/** 两个完整向量逐字段严格相等（与 SDK sameDataVersion 同义）；任一侧缺失或不完整均不相等，不做哈希。 */
function sameVector(left: SourceVector | undefined, right: SourceVector | undefined): boolean {
  if (!completeVector(left) || !completeVector(right)) return false;
  if (left.schemaRevision !== right.schemaRevision || left.dataRevision !== right.dataRevision || left.clockPeriod !== right.clockPeriod) return false;
  const keys = Object.keys(left.computed);
  return keys.length === Object.keys(right.computed).length && keys.every(key => {
    const a = left.computed[key], b = right.computed[key];
    return !!a && !!b && a.definition === b.definition && a.watermark === b.watermark && a.ready === b.ready && a.status === b.status;
  });
}
/** 读行前后完整向量是否一致。旧宿主两侧都没有向量，只能退回 schema / data 版本比较；一侧有一侧无视为变化。 */
function vectorUnchanged(before: SourceVector | undefined, after: SourceVector | undefined): boolean {
  if (before === undefined && after === undefined) return true;
  return sameVector(before, after);
}

/** 旧宿主既有读法：dataset.open 每批三个来源（空 ID 集合只取版本，不读业务行）；dataset 不接受 $active 通配授权时逐表 query 核验。
 *  两条都只证明 id 列，不能证明整份投影仍被授权，因此不产生完整向量：调用方对这些来源只做完整合法读取，绝不复用缓存行。 */
async function probeDatasetVersions(authority: Authority, sources: readonly DataVersionSource[],
  stats: { batches: number; fallbackQueries: number }): Promise<Map<string, ProbedVersion>> {
  const collections = [...new Set(sources.map(source => source.collection))];
  const versions = new Map<string, ProbedVersion>();
  for (let offset = 0; offset < collections.length; offset += 3) {
    // 宿主 dataset.open 一次至多支持三个来源。空 ID 集合只取版本，不读业务行。
    const group = collections.slice(offset, offset + 3);
    let dataset: Awaited<ReturnType<Authority["api"]["dataset"]["open"]>>;
    try {
      stats.batches += 1;
      dataset = await authority.api.dataset.open({
        contract: "vibetable.plugin-dataset.v1",
        sources: group.map(collection => ({
          query: { contract: "vibetable.plugin-query.v2", collection, fields: ["id"], ids: [] },
          groupBy: [], sums: [],
        })),
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      // dataset 不接受 $active 通配授权；普通 query 仍须由宿主逐表重新授权。
      if (code !== "plugin_read_denied" && code !== "plugin_dataset_limit" && code !== "plugin_api_unsupported") throw error;
      for (const collection of group) {
        stats.fallbackQueries += 1;
        const page = await fromCollections([collection], authority.api.data.query({ contract: "vibetable.plugin-query.v2", collection, fields: ["id"], ids: [], pageSize: 1 }));
        if (page.nextCursor) await authority.api.data.releaseCursor(page.nextCursor);
        if (!page.complete) throw new Error("读取期间来源已变化，请重新读取");
        versions.set(collection, { revision: { collection, schemaRevision: page.schemaRevision, dataRevision: page.dataRevision }, vector: undefined });
      }
      continue;
    }
    try {
      if (dataset.sources.length !== group.length) throw new Error("宿主返回的来源版本范围不一致");
      for (const collection of group) {
        const version = dataset.versions[collection];
        if (!dataset.sources.some(source => source.collection === collection && source.complete && source.filteredRows === 0) || !version)
          throw new Error("宿主未返回完整的来源版本：" + collection);
        versions.set(collection, { revision: { collection, schemaRevision: version.schemaRevision, dataRevision: version.dataRevision }, vector: undefined });
      }
    } finally {
      await dataset.release();
    }
  }
  return versions;
}

/** 新宿主探针：data.versions 在同一权威事务内返回全部来源的完整向量（与 rows() 同一投影，不读行、不建 dataset）。
 *  只按请求的 canonical 授权表取版本：回复缺任何一个来源、或向量不完整，都不算取得证据，原样报错。 */
async function probeDataVersions(authority: Authority, sources: readonly DataVersionSource[], stats: { batches: number }): Promise<Map<string, ProbedVersion>> {
  const versions = new Map<string, ProbedVersion>();
  for (let offset = 0; offset < sources.length; offset += DATA_VERSIONS_SOURCES) {
    const group = sources.slice(offset, offset + DATA_VERSIONS_SOURCES);
    const reply: DataVersions = await fromCollections(group.map(source => source.collection),
      authority.api.data.versions({ contract: DATA_VERSIONS_CONTRACT, sources: group }));
    stats.batches += 1;
    // 只按请求的 canonical 授权表取版本：回复缺任何一个来源、或向量不完整，都不算取得证据。
    for (const source of group) {
      const vector = reply.versions[source.collection];
      if (!completeVector(vector)) throw new Error("宿主未返回完整的来源版本：" + source.collection);
      versions.set(source.collection, { revision: { collection: source.collection, schemaRevision: vector.schemaRevision, dataRevision: vector.dataRevision }, vector });
    }
  }
  return versions;
}

/** 后台预备读取（#596 surface-lifecycle）→ 可作为「上轮快照」交给 readWorkspace 核对复用的形状：投影取 Authority.projection（与 rows() 同源），
 *  每个实体在快照读取点的版本向量必须完整——缺任何一个来源就不算证据，返回 null（前台按首开完整读取，不复用）。 */
export function overviewSnapshotFromRead(authority: Authority, entities: readonly string[], read: SnapshotRead): OverviewWorkspaceSnapshot | null {
  const rows: Record<string, readonly AuthorityRow[]> = {};
  const revisions: Record<string, SourceRevision> = {};
  const projections: Record<string, EntityProjection> = {};
  const vectors: Record<string, SourceVector> = {};
  for (const entity of entities) {
    const projection = authority.projection(entity);
    const vector = read.versions[projection.collection];
    if (!completeVector(vector)) return null;
    rows[entity] = read.rows[entity] ?? [];
    revisions[entity] = { collection: projection.collection, schemaRevision: vector.schemaRevision, dataRevision: vector.dataRevision };
    projections[entity] = projection;
    vectors[entity] = vector;
  }
  return { rows, revisions, projections, vectors };
}

/** 总览读取（三条宿主路径，只按明确的能力信号选择；撤权、损坏、超限、传输失败一律原样上抛，绝不因它们降级）：
 *  - #590 快照宿主（SDK 有 data.openSnapshot 且 data.versions 可用）：首开 / 全量重读 = 一次 openSnapshot 在宿主同一事务物化全部来源 + readBatch 读完 + 释放，
 *    快照自带读取点的完整版本向量，不多读版本、不查行。有上轮快照时先一次 data.versions 决定复用：无变化刷新只有这一次（0 次读行、原地复用）；
 *  有变化则快照只读需要重读的来源，再用一次 data.versions 核对——复用行须自探针起未变（探针向量 = 核对向量 = 上轮向量），新读行的快照向量须等于核对向量，
 *    两次探针夹着快照读取点，复用行与新读行因此共享同一个权威共同读取点；期间再变化则补读后再核对，仍变化即拒绝。
 *  - 用户选择完整分页：沿用既有的版本核对与按表读行，必须取得完整向量，不尝试快照或旧宿主探针。
 *  - #589 版本宿主（无 openSnapshot 或宿主对 snapshot.open 明确回 plugin_api_unsupported）：改为逐表读取并核对版本——按需读行 + 同事务批核对。
 *  - 旧宿主（无 data.versions 或明确回 plugin_api_unsupported）：dataset 逐批核对 / 逐表 query，一律完整合法读取（不复用）。
 *  复用缓存行的前提（三条路径共同）：同一授权表与同一逻辑字段 → 字段 ID 映射、未受本次保存影响、本轮完整向量与上轮向量逐字段一致。 */
export async function readWorkspace(authority: Authority, entities: readonly string[], previous?: OverviewWorkspaceSnapshot,
  affectedCollections?: ReadonlySet<string>): Promise<OverviewWorkspaceSnapshot & { stats: OverviewReadStats }> {
  const model = authority.model;
  const selection = selections.get(authority);
  const paged = selection?.paged === true;
  if (selection && previous && !selection.snapshots.has(previous.rows)) previous = undefined;
  const workspace = openWorkspace(authority, "", paged ? verifySource : undefined);
  function verifySelection() {
    if (selection !== selections.get(authority)) throw new Error("读取方式已变化，请重新读取。");
    verifyBinding(authority.model, model);
  }
  function verifySource(entity: string) {
    verifySelection();
    if (!sameProjection(projections[entity], projectionFor(entity)))
      throw new WorkspaceBindingError("读取期间工作区字段绑定已变化，请重新读取。");
  }

  // 投影与行读取同源（Authority.projection）：缺实体绑定、缺字段映射在这里就报同一错误，尚未读任何行。
  const projections: Record<string, EntityProjection> = {};
  const fieldIds = new Map<string, string[]>();
  function projectionFor(entity: string): EntityProjection {
    try {
      const projection = authority.projection(entity);
      if (paged && (!projection.collection.trim() || projection.fieldIds.some(id => !id.trim())
          || new Set(projection.fieldIds).size !== projection.fieldIds.length))
        throw new Error("授权表或字段绑定无效：" + entity);
      return projection;
    } catch (error) {
      // 此处只解析模型里的实体与字段绑定，尚未开始读取业务行。
      const failure = new WorkspaceBindingError(error instanceof Error ? error.message : String(error), { cause: error });
      const collection = model?.bindings[entity]?.tableId;
      if (collection) deniedCollections.set(failure, [collection]);
      throw failure;
    }
  }
  for (const entity of entities) {
    const projection = projectionFor(entity);
    projections[entity] = projection;
    const merged = fieldIds.get(projection.collection) ?? [];
    for (const field of projection.fieldIds) if (!merged.includes(field)) merged.push(field);
    fieldIds.set(projection.collection, merged);
  }
  const stats = { batches: 0, fallbackQueries: 0 };
  // 宿主支持哪种读法：SDK 没有 openSnapshot 方法、或宿主曾对 snapshot.open 明确返回 plugin_api_unsupported（Authority 会话内记住）、
  // 或宿主对 data.versions 明确返回 plugin_api_unsupported，才退回上一级读法；撤权、不完整、超限、传输失败等一律原样上抛，绝不降级。一次读取内只会逐级退回，不会来回切换。
  if (paged && typeof authority.api.data.versions !== "function")
    throw new Error("完整分页需要宿主提供来源版本核对能力（data.versions），本次未读取。");
  let support: "snapshot" | "versions" | "dataset" = paged ? "versions" : typeof authority.api.data.versions !== "function" ? "dataset"
    : typeof authority.api.data.openSnapshot !== "function" || authority.snapshotSupported === false ? "versions" : "snapshot";
  const request: DataVersionSource[] = [...fieldIds].map(([collection, fields]) => ({ collection, fields }));
  const unsupported = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "plugin_api_unsupported";
  let probed = false;
  const probe = async (decide: boolean): Promise<ProbedVersions> => {
    probed = true;
    if (support === "dataset") return decide ? new Map() : probeDatasetVersions(authority, request, stats);
    try {
      return await probeDataVersions(authority, request, stats);
    } catch (error) {
      if (paged || !unsupported(error)) throw error;
      support = "dataset";
      // 旧宿主没有完整向量，缓存行一律不复用：取版本这一步无需再建 dataset，只在读行后核对。
      return decide ? new Map() : probeDatasetVersions(authority, request, stats);
    }
  };
  const vectors: Record<string, SourceVector> = {};
  const reused = new Set<string>();
  // 快照路径：新读 / 补读来源在快照读取点的完整向量（按实体），读后核对必须与它逐字段一致。
  const snapshotVector = new Map<string, SourceVector>();
  // 批量核对版本时：新读 / 补读来源读行前最后一次探针的完整向量，读行后的核对必须与它逐字段一致。
  const readBefore = new Map<string, SourceVector | undefined>();
  const changedSinceRead = (entity: string, versions: ReadonlyMap<string, ProbedVersion>): boolean => {
    const probed = versions.get(projections[entity].collection);
    if (!probed || !versionMatches(workspace.revisions[entity], probed.revision)) return true;
    if (reused.has(entity)) return !sameVector(vectors[entity], probed.vector);
    // 快照路径：新读 / 补读行要求快照读取点向量 = 核对向量；批量核对版本时：读行前后完整向量一致（旧宿主两侧都无向量，只比 schema / data）。
    return support === "snapshot" ? !sameVector(snapshotVector.get(entity), probed.vector) : !vectorUnchanged(readBefore.get(entity), probed.vector);
  };
  const revisionsFrom = (entity: string, vector: SourceVector): SourceRevision =>
    ({ collection: projections[entity].collection, schemaRevision: vector.schemaRevision, dataRevision: vector.dataRevision });
  // 快照路径：只读给定实体（同表多绑定在 Authority.snapshotRows 内合并为一个来源），返回其读取点的完整向量；缺任何一向量都不算证据。
  const readThroughSnapshot = async (pending: readonly string[]): Promise<Map<string, SourceVector>> => {
    stats.batches += 1;
    let read: SnapshotRead;
    try { read = await fromCollections(pending.map(key => projections[key].collection), authority.snapshotRows(pending)); }
    catch (error) {
      // 旧宿主对 snapshot.open 明确不支持（带 open 阶段标记）：改为逐表读取并核对版本（先取版本 → 读行 → 批核对），该次读取内不再尝试快照。
      // 续读 / 释放阶段的任何失败——包括同样回 plugin_api_unsupported——都不带标记，原样上抛，绝不降级。
      if (!snapshotOpenUnsupported(error)) throw error;
      support = "versions";
      // 复用本次读取已取得的决定探针（保存后刷新已有）；只有首开（快照路径不探针）才在这里取一次版本。
      if (!probed) versions = await probe(true);
      for (const entity of pending) readBefore.set(entity, versions.get(projections[entity].collection)?.vector);
      await workspace.read(pending);
      return new Map();
    }
    const readAt = new Map<string, SourceVector>();
    for (const entity of pending) {
      const vector = read.versions[projections[entity].collection];
      if (!completeVector(vector)) throw new Error("宿主未返回完整的来源版本：" + projections[entity].collection);
      workspace.rows[entity] = read.rows[entity] ?? [];
      workspace.revisions[entity] = revisionsFrom(entity, vector);
      snapshotVector.set(entity, vector);
      readAt.set(entity, vector);
    }
    return readAt;
  };
  function finish() {
    verifySelection();
    if (paged) for (const entity of entities) verifySource(entity);
    selection?.snapshots.add(workspace.rows);
    return { rows: workspace.rows, revisions: workspace.revisions, projections, vectors,
      stats: { ...stats, fullReads: Object.keys(workspace.rows).length - reused.size, reused: reused.size } };
  }

  // 1. 有上轮快照才先取版本决定复用（快照路径首开无需任何探针：快照自带读取点向量）；全部来源在同一权威事务内。
  let versions: ProbedVersions;
  if (support === "snapshot" && !previous) versions = new Map();
  else versions = await probe(true);
  // 2. 按需读：只有绑定表、字段映射、受影响范围与完整向量都未变的缓存行才复用，其余来源读行。
  const pending: string[] = [];
  for (const entity of entities) {
    const projection = projections[entity];
    const version = previous?.revisions[entity], rows = previous?.rows[entity], probed = versions.get(projection.collection);
    if (previous && rows && version && probed && version.collection === projection.collection && sameProjection(previous.projections[entity], projection)
      && !affectedCollections?.has(version.collection) && versionMatches(version, probed.revision) && sameVector(previous.vectors[entity], probed.vector)) {
      workspace.rows[entity] = rows; workspace.revisions[entity] = version; vectors[entity] = previous.vectors[entity]; reused.add(entity);
    } else {
      pending.push(entity);
      readBefore.set(entity, probed?.vector);
    }
  }
  if (support === "snapshot") {
    if (pending.length) {
      const readAt = await readThroughSnapshot(pending);
      if (readAt.size) {
        if (reused.size) {
          // 3. 部分重读：快照读取点之后同事务核对全部来源，复用行与新读行共享同一个权威共同读取点。
          versions = await probe(false);
          let changed = entities.filter(entity => changedSinceRead(entity, versions));
          if (changed.some(entity => !reused.has(entity))) throw new Error("读取期间来源已变化，请重新读取");
          if (changed.length) {
            for (const entity of changed) { reused.delete(entity); delete workspace.rows[entity]; delete workspace.revisions[entity]; }
            await readThroughSnapshot(changed);
            versions = await probe(false);
            if (entities.some(entity => changedSinceRead(entity, versions))) throw new Error("读取期间来源已变化，请重新读取");
          }
        }
        // 只有全部核对通过才记录本轮向量：它们证明的是这些行读取区间内未曾变化的版本。
        for (const entity of entities) {
          const vector = reused.has(entity) ? versions.get(projections[entity].collection)?.vector : snapshotVector.get(entity);
          if (vector) vectors[entity] = vector;
        }
      }
    } else if (previous) {
      for (const entity of entities) {
        const vector = versions.get(projections[entity].collection)?.vector;
        if (vector) vectors[entity] = vector;
      }
    }
    if (support === "snapshot") return finish();
    // 快照被明确拒绝为不支持：已逐表读完 pending，继续批量核对版本。
  }
  if (pending.length) {
    await workspace.read(pending);
    // 3. 同事务批核对：复用行和补读行必须拥有同一个读取重叠点。
    versions = await probe(false);
    let changed = entities.filter(entity => changedSinceRead(entity, versions));
    if (changed.some(entity => !reused.has(entity))) throw new Error("读取期间来源已变化，请重新读取");
    if (changed.length) {
      for (const entity of changed) {
        reused.delete(entity);
        delete workspace.rows[entity];
        delete workspace.revisions[entity];
        readBefore.set(entity, versions.get(projections[entity].collection)?.vector);
      }
      await workspace.read(changed);
      versions = await probe(false);
      if (entities.some(entity => changedSinceRead(entity, versions))) throw new Error("读取期间来源已变化，请重新读取");
    }
  }
  // 只有全部核对通过才记录本轮向量：它们证明的是这些行读取区间内未曾变化的版本。
  for (const entity of entities) {
    const vector = versions.get(projections[entity].collection)?.vector;
    if (vector) vectors[entity] = vector;
  }
  return finish();
}

/** 只有投影、行版本和计算字段水位都一致，才允许在两份视图间沿用相同来源。 */
export function workspaceSourcesChanged(previous: OverviewWorkspaceSnapshot, snapshot: OverviewWorkspaceSnapshot, sources: readonly string[]): boolean {
  return sources.some(key => {
    const prior = previous.revisions[key];
    return !prior || !versionMatches(prior, snapshot.revisions[key])
      || !sameProjection(previous.projections[key], snapshot.projections[key])
      || !vectorUnchanged(previous.vectors[key], snapshot.vectors[key]);
  });
}

/** 两份同时展示的列表有公共来源时，核对另一侧的完整版本，避免一侧显示旧包件或旧合同。
 * 主动刷新仍取回目标侧的所有行。首次补齐缺失列表时，同一读取点已核验的行也可复用。
 */
export async function readLinkedWorkspace(
  authority: Authority, requested: readonly string[], linked: readonly string[],
  previous: OverviewWorkspaceSnapshot | undefined, mode: "fill" | "refresh",
) {
  if (!previous || !linked.some(key => requested.includes(key))) {
    return { snapshot: await readWorkspace(authority, requested), linkedChanged: false };
  }
  const force = new Set<string>();
  if (mode === "refresh") {
    for (const key of requested) {
      const prior = previous.revisions[key];
      if (prior) force.add(prior.collection);
    }
  }
  const sources = [...new Set([...requested, ...linked])];
  const snapshot = await readWorkspace(authority, sources, previous, force);
  const linkedChanged = workspaceSourcesChanged(previous, snapshot, linked);
  return { snapshot, linkedChanged };
}
