import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readWorkspace, readLinkedWorkspace, setWorkspacePaging, failedWorkspaceCollections } from "../plugin/src/workspace.ts";
import { snapshotOpenUnsupported } from "../plugin/src/snapshot-stage.ts";
import { withPlatformSdk } from "./helpers/platform-sdk.mjs";
import test from "node:test";

// 真实 SDK（createSurfaceClient + #590 createSurfaceSnapshot + #589 createSurfaceVersions）+ 真实 Authority / readWorkspace：
const [{ Authority }, { createSurfaceClient }, { createOfflineSurfaceHost }] = await withPlatformSdk(() => Promise.all([
  import("../plugin/src/authority.ts"),
  import("@vibetable/plugin-sdk"),
  import("@vibetable/plugin-sdk/testing"),
]));

const manifest = JSON.parse(readFileSync(new URL("../plugin/manifest.json", import.meta.url), "utf8"));
const declared = entity => manifest.permissions.model.entities.find(item => item.key === entity);
const code = name => Object.assign(new Error(name), { code: name });

/** 合成底座：授权表 t_<实体>，字段 ID f_<实体>_<字段>（id 为宿主记录身份）；日期与价格走真实解码。 */
const ENTITIES = ["projects", "parties", "packages", "price_versions"];
const bindings = Object.fromEntries(ENTITIES.map(entity => [entity, {
  tableId: "t_" + entity,
  fields: Object.fromEntries(declared(entity).fields.map(field => [field.key, `f_${entity}_${field.key}`])),
}]));
const model = { status: "completed", modelId: manifest.permissions.model.modelId, version: manifest.permissions.model.version, bindings };
const collectionOf = (entity, source = bindings) => source[entity].tableId;
const digest = id => "guard-" + id;

function description(collection, fields) {
  return {
    contract: "vibetable.plugin-data.v2", collection, displayName: collection, schemaRevision: "schema-" + collection,
    fields: ["id", ...fields].map(fieldId => ({
      fieldId, displayName: fieldId, logicalType: "text", resultType: "string", readonly: false, nullable: true,
      display: null, options: [], constraints: null, filterOperators: ["eq"], sortable: true,
    })),
  };
}

/** 包件 450 行：快照按 200 行 / 批分 3 批（200 / 200 / 50）；日期覆盖 UTC 午夜载体、纯日历日、null。 */
function packageRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: "pkg_" + String(index + 1).padStart(3, "0"),
    f_packages_code: "P" + index, f_packages_name: "包件" + index, f_packages_project: index % 2 ? "proj1" : "proj2",
    f_packages_acceptance_date: index % 3 === 0 ? "2026-03-01 00:00:00.000Z" : index % 3 === 1 ? "2026-03-02" : null,
    f_packages_delivery_date: null, f_packages_audit_date: null, f_packages_explicit_start_date: null, f_packages_acceptance_evidence: null,
    f_packages_audit_evidence: null, f_packages_explicit_start_evidence: null,
  }));
}
function world() {
  return {
    records: new Map([
      ["t_projects", [
        { id: "proj1", f_projects_code: "A", f_projects_name: "合成项目", f_projects_customer: "pty1", f_projects_category: "标准", f_projects_owner: "合成经办甲", f_projects_packages: ["pkg_001"], f_projects_delivery_lines: [], f_projects_budget_estimates: [] },
        { id: "proj2", f_projects_code: "B", f_projects_name: "另一项目", f_projects_customer: "pty2", f_projects_category: null, f_projects_owner: null, f_projects_packages: [], f_projects_delivery_lines: [], f_projects_budget_estimates: [] },
      ]],
      ["t_parties", []],
      ["t_packages", packageRows(450)],
      ["t_price_versions", [
        { id: "pv1", f_price_versions_code: "V1", f_price_versions_version: 1, f_price_versions_minimum: "0.01", f_price_versions_version_minimum: "0.01", f_price_versions_price_coefficient: "12345", f_price_versions_price_scale: "3", f_price_versions_currency: "CNY", f_price_versions_effective_date: "2026-01-15 00:00:00.000Z", f_price_versions_guard_target: null, f_price_versions_guarded_by: null, f_price_versions_agreement: "agr1", f_price_versions_package_materials: [], f_price_versions_obligations: [], f_price_versions_delivery_lines: [] },
        { id: "pv2", f_price_versions_code: "V2", f_price_versions_version: 2, f_price_versions_minimum: null, f_price_versions_version_minimum: null, f_price_versions_price_coefficient: "0", f_price_versions_price_scale: "0", f_price_versions_currency: "CNY", f_price_versions_effective_date: null, f_price_versions_guard_target: null, f_price_versions_guarded_by: null, f_price_versions_agreement: null, f_price_versions_package_materials: [], f_price_versions_obligations: [], f_price_versions_delivery_lines: [] },
      ]],
    ]),
    revisions: new Map(ENTITIES.map(entity => [collectionOf(entity), { dataRevision: 1 }])),
    computed: new Map(),
  };
}
function vector(state, collection) {
  return { schemaRevision: "schema-" + collection, dataRevision: state.revisions.get(collection).dataRevision, clockPeriod: "2026-06", computed: state.computed.get(collection) ?? {} };
}
function touch(state, collection, change = row => row) {
  state.records.set(collection, state.records.get(collection).map(change));
  state.revisions.set(collection, { dataRevision: state.revisions.get(collection).dataRevision + 1 });
}

/** 合成宿主：Go 授权 + WPF Host 切片语义（显式字段授权、通配拒绝、跨来源 ≤ 200 行、首块首行无条件、显式续读位置、版本向量原样转发、句柄释放）。 */
function harness(options = {}) {
  const source = options.bindings ?? bindings;
  const state = options.state ?? world();
  const log = { open: [], batches: [], releases: [], versions: [], queries: [], dataset: [] };
  const handles = new Map();
  let serial = 0;
  const collections = [...new Set(Object.keys(source).map(entity => collectionOf(entity, source)))];
  // 显式模型授权（ModelGrants）：同一授权表的多个实体字段合并；可按表覆盖以模拟通配 / 撤权。
  const grants = Object.fromEntries(collections.map(collection => [collection, ["id", ...Object.keys(source)
    .filter(entity => collectionOf(entity, source) === collection).flatMap(entity => Object.values(source[entity].fields))]]));
  Object.assign(grants, options.grants ?? {});
  const noGuards = options.noGuards ?? new Set();
  const descriptions = Object.fromEntries(collections.map(collection => [collection, description(collection, grants[collection].filter(field => field !== "id" && field !== "*"))]));
  const snapshotAdapter = async (method, params) => {
    if (options.snapshot) await options.snapshot(method, params, log);
    if (method === "snapshot.open") {
      if (params.contract !== "vibetable.plugin-snapshot.v1" || Object.keys(params).sort().join() !== "contract,sources") throw code("plugin_capability_invalid");
      log.open.push(structuredClone(params));
      if (options.snapshotUnsupported) throw code("plugin_api_unsupported");
      if (handles.size >= 2) throw code("plugin_snapshot_limit");
      const sources = [], versions = {}, corpus = new Map();
      let rows = 0;
      for (const { query } of params.sources) {
        if (Object.keys(query).sort().join() !== "collection,contract,fields" || query.contract !== "vibetable.plugin-query.v2") throw code("plugin_capability_invalid");
        const grant = grants[query.collection];
        if (!grant || query.collection.startsWith("$")) throw code("plugin_read_denied");
        // Go pluginSnapshotWildcard：合并后的授权含通配（如 $active 的 fields:["*"]）→ 整个 snapshot.open 被拒。
        if (grant.includes("*") || query.fields.some(field => !grant.includes(field))) throw code("plugin_read_denied");
        const items = state.records.get(query.collection);
        if (!items) throw code("plugin_query_failed");
        rows += items.length;
        if (rows > (options.rowLimit ?? 4096)) throw code("plugin_snapshot_limit");
        versions[query.collection] = vector(state, query.collection);
        // 快照在读取点物化：之后宿主数据变化不影响已打开的句柄。
        corpus.set(query.collection, items.map(item => Object.fromEntries(query.fields.map(field => [field, item[field] ?? null]))));
        sources.push({ collection: query.collection, fields: [...query.fields], computedFields: [], filteredRows: items.length, totalRows: items.length, complete: true });
      }
      const snapshotId = "snap-" + ++serial;
      handles.set(snapshotId, { sources, corpus, versions });
      return { contract: "vibetable.plugin-snapshot.v1", snapshotId, versions, sources, expiresAt: new Date(Date.now() + 300_000).toISOString() };
    }
    if (method === "snapshot.readBatch") {
      if (Object.keys(params).sort().join() !== "next,snapshotId") throw code("plugin_capability_invalid");
      const handle = handles.get(params.snapshotId);
      if (!handle) throw code("plugin_snapshot_stale");
      log.batches.push(structuredClone(params));
      let index = 0, from = 0;
      if (params.next !== null) {
        index = handle.sources.findIndex(item => item.collection === params.next.collection);
        if (index < 0) throw code("plugin_read_denied");
        from = params.next.offset;
      }
      const chunks = [];
      let rows = 0, pending = null;
      for (let at = index; at < handle.sources.length; at++) {
        const item = handle.sources[at], items = handle.corpus.get(item.collection);
        const start = at === index ? from : 0;
        let end = start;
        while (end < items.length && (rows === 0 || rows < 200)) { rows++; end++; }
        const served = items.slice(start, end);
        chunks.push({ collection: item.collection, items: served, complete: true,
          rowGuards: noGuards.has(item.collection) ? {} : Object.fromEntries(served.map(row => [row.id, digest(row.id)])),
          nextOffset: end === items.length ? null : end });
        if (end < items.length) { pending = { collection: item.collection, offset: end }; break; }
      }
      const following = handle.sources[index + chunks.length];
      return { snapshotId: params.snapshotId, chunks, next: pending ?? (following ? { collection: following.collection, offset: 0 } : null), versions: handle.versions };
    }
    if (method === "snapshot.release") {
      if (Object.keys(params).sort().join() !== "snapshotId") throw code("plugin_capability_invalid");
      log.releases.push(params.snapshotId);
      if (!handles.has(params.snapshotId)) throw code("plugin_snapshot_stale");
      if (options.releaseFailures > 0) { options.releaseFailures--; throw code(options.releaseFailure ?? "plugin_transport_failed"); }
      handles.delete(params.snapshotId);
      return { released: true };
    }
    throw code("plugin_api_unsupported");
  };
  const versionsAdapter = async params => {
    log.versions.push(structuredClone(params));
    if (options.versions) await options.versions(log.versions.length, state);
    const versions = {};
    for (const { collection } of params.sources) {
      if (!state.records.has(collection)) throw code("plugin_read_denied");
      versions[collection] = vector(state, collection);
    }
    return { contract: "vibetable.plugin-data-versions.v1", versions };
  };
  const queryAdapter = async query => {
    log.queries.push(structuredClone(query));
    const items = state.records.get(query.collection) ?? [];
    const start = query.cursor ? Number(query.cursor) : 0, end = Math.min(start + query.pageSize, items.length);
    const slice = items.slice(start, end).map(item => Object.fromEntries(query.fields.map(field => [field, item[field] ?? null])));
    const page = { contract: "vibetable.plugin-query-page.v2", items: slice, nextCursor: end < items.length ? String(end) : null, filteredRows: items.length, totalRows: items.length,
      schemaRevision: "schema-" + query.collection, dataRevision: state.revisions.get(query.collection).dataRevision, complete: true };
    options.page?.(page, query);
    return page;
  };
  const datasetAdapter = async method => { log.dataset.push(method); throw code("plugin_api_unsupported"); };
  const host = createOfflineSurfaceHost({
    surfaceToken: "surface", pluginApi: "3.x", descriptions, queryAdapter, datasetAdapter, versionsAdapter, snapshotAdapter,
    permissions: { data: Object.entries(grants).map(([collection, fields]) => ({ collection, operations: ["read", "query"], fields })) },
    rowGuards: Object.fromEntries(collections.map(collection => [collection, Object.fromEntries((state.records.get(collection) ?? []).map(item => [item.id, digest(item.id)]))])),
  });
  const authority = new Authority(createSurfaceClient("surface", host.transport));
  authority.model = { ...model, bindings: source };
  return { state, log, authority, handles, collections };
}
/** 按版本核对的读法（data.query 分页）得到的行：作为快照路径逐项映射的对照。 */
const queryRows = (h, entity) => h.authority.rows(entity);

test("#590 快照首开：一次 openSnapshot（不先探版本、不查行）读完全部实体，按 200 行 / 批续读，读完释放句柄", async () => {
  const h = harness();
  const snapshot = await readWorkspace(h.authority, ENTITIES);
  assert.equal(h.log.versions.length, 0, "首开不多读一次版本");
  assert.equal(h.log.queries.length, 0, "首开不查行");
  assert.equal(h.log.open.length, 1);
  assert.deepEqual(h.log.open[0].sources.map(source => source.query.collection), ENTITIES.map(entity => collectionOf(entity)));
  for (const source of h.log.open[0].sources) {
    const entity = ENTITIES.find(item => collectionOf(item) === source.query.collection);
    assert.equal(source.query.contract, "vibetable.plugin-query.v2");
    assert.deepEqual(Object.keys(source.query).sort(), ["collection", "contract", "fields"]);
    assert.deepEqual(source.query.fields, ["id", ...Object.values(bindings[entity].fields)]);
  }
  // 450 包件 + 2 项目 + 0 当事人 + 2 价格版本 = 454 行：批 1 = 项目 2 + 当事人 0 + 包件 198；批 2 = 包件 200；批 3 = 包件 52 + 价格 2。
  assert.deepEqual(h.log.batches.map(batch => batch.next), [null, { collection: "t_packages", offset: 198 }, { collection: "t_packages", offset: 398 }]);
  assert.equal(h.log.batches.every(batch => batch.snapshotId === "snap-1"), true);
  assert.deepEqual(h.log.releases, ["snap-1"]);
  assert.equal(h.handles.size, 0, "读完即释放，不泄漏句柄");
  assert.deepEqual(snapshot.stats, { fullReads: 4, reused: 0, batches: 1, fallbackQueries: 0 });
  assert.deepEqual(Object.keys(snapshot.rows).sort(), [...ENTITIES].sort());
  assert.deepEqual(snapshot.rows.parties, [], "空来源为零行块");
  assert.equal(snapshot.rows.packages.length, 450);
});

test("快照行逐项与既有 data.query 读法一致：null、UTC 午夜日期、价格解码、关系数组、记录身份与并发守卫；版本证据齐全", async () => {
  const h = harness();
  const snapshot = await readWorkspace(h.authority, ENTITIES);
  for (const entity of ENTITIES) {
    assert.deepEqual(snapshot.rows[entity], await queryRows(h, entity), entity);
    assert.deepEqual(snapshot.revisions[entity], { collection: collectionOf(entity), schemaRevision: "schema-" + collectionOf(entity), dataRevision: 1 });
    assert.deepEqual(snapshot.vectors[entity], vector(h.state, collectionOf(entity)));
    assert.deepEqual(snapshot.projections[entity], { collection: collectionOf(entity), fields: { id: "id", ...bindings[entity].fields }, fieldIds: ["id", ...Object.values(bindings[entity].fields)] });
  }
  assert.equal(snapshot.rows.price_versions[0].values.price, "12.345");
  assert.equal(snapshot.rows.price_versions[1].values.price, "0");
  assert.equal(snapshot.rows.price_versions[1].values.effective_date, null);
  assert.equal(snapshot.rows.price_versions[0].values.effective_date, "2026-01-15");
  assert.equal(snapshot.rows.packages[0].values.acceptance_date, "2026-03-01");
  assert.equal(snapshot.rows.packages[1].values.acceptance_date, "2026-03-02");
  assert.equal(snapshot.rows.packages[2].values.acceptance_date, null);
  assert.deepEqual(snapshot.rows.projects[0].values.packages, ["pkg_001"]);
  assert.equal(snapshot.rows.projects[1].values.category, null);
  for (const row of snapshot.rows.packages) assert.equal(row.digest, digest(row.id));
});

test("无变化刷新：恰好 1 次 data.versions，0 次快照 / 查行，行对象原地复用", async () => {
  const h = harness();
  const first = await readWorkspace(h.authority, ENTITIES);
  const second = await readWorkspace(h.authority, ENTITIES, first);
  assert.equal(h.log.versions.length, 1);
  assert.deepEqual(h.log.versions[0].sources.map(source => source.collection), ENTITIES.map(entity => collectionOf(entity)));
  assert.equal(h.log.open.length, 1);
  assert.equal(h.log.queries.length, 0);
  assert.deepEqual(second.stats, { fullReads: 0, reused: 4, batches: 1, fallbackQueries: 0 });
  for (const entity of ENTITIES) assert.equal(second.rows[entity], first.rows[entity]);
  assert.deepEqual(second.revisions, first.revisions);
  assert.deepEqual(second.vectors, first.vectors);
});

test("保存后刷新：探针 → 快照只读受影响来源 → 释放 → 核对；未变来源原地复用，新读与复用共享同一读取点", async () => {
  const h = harness();
  const first = await readWorkspace(h.authority, ENTITIES);
  touch(h.state, "t_packages", row => row.id === "pkg_001" ? { ...row, f_packages_name: "改名" } : row);
  const second = await readWorkspace(h.authority, ENTITIES, first, new Set(["t_packages"]));
  assert.equal(h.log.versions.length, 2, "探针 + 核对");
  assert.equal(h.log.open.length, 2);
  assert.equal(h.log.open[1].sources.length, 1, "只读变化的来源");
  assert.equal(h.log.open[1].sources[0].query.collection, "t_packages");
  assert.equal(h.log.batches.length, 3 + 3, "首开 3 批 + 包件 450 行 3 批");
  assert.deepEqual(h.log.releases, ["snap-1", "snap-2"]);
  assert.equal(h.handles.size, 0);
  assert.deepEqual(second.stats, { fullReads: 1, reused: 3, batches: 3, fallbackQueries: 0 });
  assert.equal(second.rows.projects, first.rows.projects);
  assert.equal(second.rows.parties, first.rows.parties);
  assert.equal(second.rows.price_versions, first.rows.price_versions);
  assert.equal(second.rows.packages.find(row => row.id === "pkg_001").values.name, "改名");
  assert.equal(second.revisions.packages.dataRevision, 2);
  assert.equal(second.vectors.packages.dataRevision, 2);
});

test("复用来源在探针与核对之间变化：补读后再核对通过；新读或复用来源在读取期间再变化则拒绝，且句柄已释放", async () => {
  // 1) 复用来源 projects 在快照读取点之后、核对之前变化：补读 projects（第二次快照）再核对通过。
  const a = harness({ versions: async (count, state) => { if (count === 2) touch(state, "t_projects"); } });
  const first = await readWorkspace(a.authority, ENTITIES);
  touch(a.state, "t_packages");
  const second = await readWorkspace(a.authority, ENTITIES, first, new Set(["t_packages"]));
  assert.equal(a.log.open.length, 3, "第二次快照只读包件，第三次只补读 projects");
  assert.deepEqual(a.log.open[2].sources.map(source => source.query.collection), ["t_projects"]);
  assert.equal(a.log.versions.length, 3, "探针 + 核对 + 补读后核对");
  assert.deepEqual(second.stats, { fullReads: 2, reused: 2, batches: 5, fallbackQueries: 0 });
  assert.equal(second.revisions.projects.dataRevision, 2);
  assert.equal(a.handles.size, 0);
  // 2) 新读来源 packages 在快照读取点之后、核对之前又变化：拒绝。
  const c = harness({ versions: async (count, state) => { if (count === 2) touch(state, "t_packages"); } });
  const base = await readWorkspace(c.authority, ENTITIES);
  touch(c.state, "t_packages");
  await assert.rejects(readWorkspace(c.authority, ENTITIES, base, new Set(["t_packages"])), /读取期间来源已变化/);
  assert.equal(c.log.open.length, 2, "新读来源变化不补读，直接拒绝");
  assert.equal(c.handles.size, 0, "拒绝前句柄已释放");
  // 3) 复用来源 projects 在快照读取点之后变化、补读之后再次变化：拒绝。
  const d = harness({ versions: async (count, state) => { if (count >= 2) touch(state, "t_projects"); } });
  const baseD = await readWorkspace(d.authority, ENTITIES);
  touch(d.state, "t_packages");
  await assert.rejects(readWorkspace(d.authority, ENTITIES, baseD, new Set(["t_packages"])), /读取期间来源已变化/);
  assert.equal(d.log.open.length, 3, "补读用第二次快照");
  assert.equal(d.log.versions.length, 3, "探针 + 核对 + 补读后核对");
  assert.equal(d.handles.size, 0);
  // 4) 只有计算字段变化（schema / data 不变）同样视为变化：补读，不把旧行贴上新向量。
  const e = harness({ versions: async (count, state) => { if (count === 2) state.computed.set("t_projects", { f_projects_name: { definition: 1, watermark: "w2", ready: true, status: "ready" } }); } });
  const baseE = await readWorkspace(e.authority, ENTITIES);
  touch(e.state, "t_packages");
  const refreshed = await readWorkspace(e.authority, ENTITIES, baseE, new Set(["t_packages"]));
  assert.equal(e.log.open.length, 3, "projects 被补读");
  assert.equal(refreshed.vectors.projects.computed.f_projects_name.watermark, "w2");
});

test("撤权 / 通配授权 / 超限 / 传输失败：原样上抛，不退回 data.versions、data.query 或 dataset；失败也释放句柄", async () => {
  const denied = harness({ grants: { t_packages: ["*"] } });
  await assert.rejects(readWorkspace(denied.authority, ENTITIES), error => error.code === "plugin_read_denied");
  assert.equal(denied.log.open.length, 1);
  assert.equal(denied.log.versions.length + denied.log.queries.length + denied.log.dataset.length, 0);
  assert.equal(denied.log.releases.length, 0, "open 被拒时宿主没有创建句柄");
  const limited = harness({ rowLimit: 400 });
  await assert.rejects(readWorkspace(limited.authority, ENTITIES), error => error.code === "plugin_snapshot_limit");
  assert.equal(limited.log.versions.length + limited.log.queries.length + limited.log.dataset.length, 0);
  // readBatch 传输失败：读取失败后仍释放句柄；不退回其它读法。
  const transport = harness({ snapshot: async (method, params, log) => { if (method === "snapshot.readBatch" && log.batches.length === 1) throw code("plugin_transport_failed"); } });
  await assert.rejects(readWorkspace(transport.authority, ENTITIES), error => error.code === "plugin_transport_failed");
  assert.deepEqual(transport.log.releases, ["snap-1"]);
  assert.equal(transport.handles.size, 0);
  assert.equal(transport.log.versions.length + transport.log.queries.length, 0);
  // 宿主已收回句柄（plugin_snapshot_stale）：SDK 放弃本地所有权，不再发送释放。
  const stale = harness({ snapshot: async (method, params, log) => { if (method === "snapshot.readBatch" && log.batches.length === 1) throw code("plugin_snapshot_stale"); } });
  await assert.rejects(readWorkspace(stale.authority, ENTITIES), error => error.code === "plugin_snapshot_stale");
  assert.deepEqual(stale.log.releases, []);
});

test("记录身份 / 守卫缺失、日期或价格损坏：与 data.query 读法报同一错误，不发布快照，句柄已释放", async () => {
  const noGuards = harness({ noGuards: new Set(["t_packages"]) });
  await assert.rejects(readWorkspace(noGuards.authority, ENTITIES), /查询缺少记录身份或并发守卫/);
  assert.deepEqual(noGuards.log.releases, ["snap-1"]);
  assert.equal(noGuards.handles.size, 0);
  const broken = harness();
  broken.state.records.get("t_packages")[0].f_packages_acceptance_date = "2026-03-01T12:00:00Z";
  await assert.rejects(readWorkspace(broken.authority, ENTITIES), /宿主日期 packages\.pkg_001\.acceptance_date 不是日历日或 UTC 午夜日期/);
  await assert.rejects(queryRows(broken, "packages"), /宿主日期 packages\.pkg_001\.acceptance_date 不是日历日或 UTC 午夜日期/);
  assert.deepEqual(broken.log.releases, ["snap-1"]);
  const price = harness();
  price.state.records.get("t_price_versions")[1].f_price_versions_price_scale = "9";
  await assert.rejects(readWorkspace(price.authority, ["price_versions"]), /单价系数或标度无效/);
  await assert.rejects(queryRows(price, "price_versions"), /单价系数或标度无效/);
  assert.deepEqual(price.log.releases, ["snap-1"]);
});

test("释放失败：非 stale 的释放错误重试一次（释放幂等），仍失败则上抛不静默泄漏句柄；stale 视为已释放", async () => {
  const retry = harness({ releaseFailures: 1 });
  const snapshot = await readWorkspace(retry.authority, ["projects"]);
  assert.equal(snapshot.rows.projects.length, 2);
  assert.equal(retry.log.releases.length, 2, "第一次释放失败后重试一次");
  assert.equal(retry.handles.size, 0);
  const leak = harness({ releaseFailures: 2 });
  await assert.rejects(readWorkspace(leak.authority, ["projects"]), error => error.code === "plugin_transport_failed");
  assert.equal(leak.log.releases.length, 2);
  const stale = harness({ releaseFailures: 1, releaseFailure: "plugin_snapshot_stale" });
  const released = await readWorkspace(stale.authority, ["projects"]);
  assert.equal(released.rows.projects.length, 2);
  assert.equal(stale.log.releases.length, 1, "stale 不重试");
});

test("只有 snapshot.open 阶段的 plugin_api_unsupported 才改为批量核对版本：续读 / 释放阶段回同一错误码也原样上抛、不重读（0 次 data.versions / data.query / dataset）", async () => {
  // 续读阶段明确不支持：句柄已打开，失败后仍释放；不退回任何读法。
  const batch = harness({ snapshot: async (method, params, log) => { if (method === "snapshot.readBatch") throw code("plugin_api_unsupported"); } });
  await assert.rejects(readWorkspace(batch.authority, ENTITIES), error => error.code === "plugin_api_unsupported" && error.snapshotStage === undefined);
  assert.equal(batch.log.open.length, 1);
  assert.deepEqual(batch.log.releases, ["snap-1"]); assert.equal(batch.handles.size, 0);
  assert.equal(batch.log.versions.length + batch.log.queries.length + batch.log.dataset.length, 0, "续读阶段的不支持不退回任何读法");
  // 释放阶段明确不支持（非 stale）：读取已成功，释放重试一次后上抛；不退回、不重读。
  const release = harness({ releaseFailures: 2, releaseFailure: "plugin_api_unsupported" });
  await assert.rejects(readWorkspace(release.authority, ENTITIES), error => error.code === "plugin_api_unsupported" && error.snapshotStage === undefined);
  assert.equal(release.log.open.length, 1); assert.equal(release.log.batches.length, 3, "全部行已读完");
  assert.equal(release.log.releases.length, 2, "释放重试一次后上抛");
  assert.equal(release.log.versions.length + release.log.queries.length, 0, "释放阶段的不支持不退回任何读法");
  // 对照：open 阶段的 plugin_api_unsupported 原错误对象上带 snapshotStage:"open"（code / message 不变），只有它改为批量核对版本。
  const old = harness({ snapshotUnsupported: true });
  await assert.rejects(old.authority.snapshotRows(ENTITIES), error => error.code === "plugin_api_unsupported" && error.snapshotStage === "open");
  assert.equal(old.log.releases.length, 0, "open 被拒时宿主没有创建句柄");
});

test("读取失败后释放也失败：抛出的仍是读取错误（释放错误不覆盖原因），释放重试一次；其它阶段的 open 失败也保留原错误对象", async () => {
  const both = harness({ releaseFailures: 2, releaseFailure: "plugin_read_denied",
    snapshot: async (method, params, log) => { if (method === "snapshot.readBatch" && log.batches.length === 2) throw code("plugin_transport_failed"); } });
  await assert.rejects(readWorkspace(both.authority, ENTITIES), error => error.code === "plugin_transport_failed");
  assert.equal(both.log.batches.length, 2); assert.equal(both.log.releases.length, 2, "读取失败后仍尝试释放并重试一次");
  // open 阶段的其它失败码同样带阶段标记，但只有 plugin_api_unsupported 退回：plugin_read_denied 原样上抛。
  const denied = harness({ grants: { t_packages: ["*"] } });
  await assert.rejects(denied.authority.snapshotRows(ENTITIES), error => error.code === "plugin_read_denied" && error.snapshotStage === "open" && error instanceof Error);
  assert.equal(denied.log.versions.length + denied.log.queries.length, 0);
});

test("旧宿主对 snapshot.open 明确回 plugin_api_unsupported：该次读取改为逐表读取并核对版本（data.versions 探针 → data.query 分页 → 批核对），结果与快照路径逐项一致", async () => {
  const old = harness({ snapshotUnsupported: true });
  const snapshot = await readWorkspace(old.authority, ENTITIES);
  assert.equal(old.log.open.length, 1, "只尝试一次快照");
  assert.equal(old.log.versions.length, 2, "探针 + 核对");
  assert.equal(old.log.queries.length, ENTITIES.length + 2, "每个实体 1 页，包件 450 行 3 页");
  assert.deepEqual(snapshot.stats, { fullReads: 4, reused: 0, batches: 3, fallbackQueries: 0 });
  const fresh = harness();
  const viaSnapshot = await readWorkspace(fresh.authority, ENTITIES);
  assert.deepEqual(snapshot.rows, viaSnapshot.rows);
  assert.deepEqual(snapshot.revisions, viaSnapshot.revisions);
  assert.deepEqual(snapshot.vectors, viaSnapshot.vectors);
  // 旧宿主上的无变化刷新：恰好 1 次 data.versions，不再尝试快照，0 次查行。
  const second = await readWorkspace(old.authority, ENTITIES, snapshot);
  assert.equal(old.log.open.length, 1);
  assert.equal(old.log.versions.length, 3);
  assert.equal(old.log.queries.length, ENTITIES.length + 2);
  assert.deepEqual(second.stats, { fullReads: 0, reused: 4, batches: 1, fallbackQueries: 0 });
  // 旧宿主上的保存后刷新：复用已取得的决定探针（不多问一次），取版本 + 核对共 2 次 data.versions，只逐表重读受影响来源，仍不尝试快照。
  touch(old.state, "t_projects", row => row.id === "proj1" ? { ...row, f_projects_name: "改名" } : row);
  const third = await readWorkspace(old.authority, ENTITIES, second, new Set(["t_projects"]));
  assert.equal(old.log.open.length, 1, "同一 Authority 会话不再尝试快照");
  assert.equal(old.log.versions.length, 5, "探针 + 核对");
  assert.equal(old.log.queries.length, ENTITIES.length + 3, "只逐表重读项目");
  assert.deepEqual(third.stats, { fullReads: 1, reused: 3, batches: 2, fallbackQueries: 0 });
  assert.equal(third.rows.projects.find(row => row.id === "proj1").values.name, "改名");
  assert.equal(third.rows.packages, second.rows.packages, "未变来源原地复用");
});

test("Authority 会话记住宿主对 snapshot.open 的明确不支持：之后 snapshotRows 不再发请求、直接回带 open 阶段标记的 plugin_api_unsupported；撤权 / 超限 / 传输失败不改变该判断", async () => {
  const old = harness({ snapshotUnsupported: true });
  assert.equal(old.authority.snapshotSupported, true, "尚未询问宿主");
  await assert.rejects(old.authority.snapshotRows(ENTITIES), snapshotOpenUnsupported);
  assert.equal(old.authority.snapshotSupported, false);
  await assert.rejects(old.authority.snapshotRows(ENTITIES), snapshotOpenUnsupported);
  assert.equal(old.log.open.length, 1, "第二次不再发 snapshot.open");
  const asked = [];
  for (const [title, options, expected, opens] of [
    ["撤权", { grants: { t_packages: ["*"] } }, "plugin_read_denied", h => h.log.open.length],
    ["超限", { rowLimit: 10 }, "plugin_snapshot_limit", h => h.log.open.length],
    ["传输失败", { snapshot: async method => { if (method === "snapshot.open") { asked.push(method); throw code("plugin_transport_failed"); } } }, "plugin_transport_failed", () => asked.length],
  ]) {
    const h = harness(options);
    await assert.rejects(h.authority.snapshotRows(ENTITIES), error => error.code === expected && error.snapshotStage === "open");
    assert.equal(h.authority.snapshotSupported, true, title + "：不是明确不支持，下次仍先试快照");
    await assert.rejects(h.authority.snapshotRows(ENTITIES), error => error.code === expected);
    assert.equal(opens(h), 2, title + "：每次都真实询问宿主");
  }
});

test("同表多绑定：同一授权表的多个实体合并为一个快照来源（字段取并集），分块后各自按投影解码", async () => {
  // 当事人与项目共用授权表 t_projects：字段并集都来自这张表。
  const shared = { ...bindings, parties: { tableId: "t_projects", fields: bindings.parties.fields } };
  const h = harness({ bindings: shared });
  for (const row of h.state.records.get("t_projects")) {
    row.f_parties_code = "C" + row.id; row.f_parties_name = "当事人" + row.id; row.f_parties_kind = "customer";
    for (const field of Object.values(bindings.parties.fields)) if (!(field in row)) row[field] = null;
  }
  h.state.records.set("t_parties", []);
  const snapshot = await readWorkspace(h.authority, ["projects", "parties", "packages"]);
  assert.equal(h.log.open[0].sources.length, 2, "项目 / 当事人合并为一个来源");
  assert.equal(h.log.open[0].sources[0].query.collection, "t_projects");
  assert.deepEqual(h.log.open[0].sources[0].query.fields, ["id", ...Object.values(bindings.projects.fields), ...Object.values(bindings.parties.fields)]);
  for (const entity of ["projects", "parties"]) {
    assert.deepEqual(snapshot.rows[entity].map(row => row.id), ["proj1", "proj2"]);
    assert.deepEqual(snapshot.rows[entity], await queryRows(h, entity));
  }
  assert.equal(snapshot.rows.parties[0].values.kind, "customer");
  assert.deepEqual(snapshot.revisions.parties, snapshot.revisions.projects, "同表两实体持有同一读取点证据");
  assert.equal(h.handles.size, 0);
});

test("明确切换读法隔离预热与缓存，完整分页复用同一授权投影、原值和行守卫", async () => {
  const h = harness();
  const first = await readWorkspace(h.authority, ENTITIES);
  setWorkspacePaging(h.authority, true);
  const paged = await readWorkspace(h.authority, ENTITIES, first);
  assert.deepEqual(paged.rows, first.rows);
  assert.notEqual(paged.rows.packages, first.rows.packages);
  assert.equal(paged.rows.packages.length, 450);
  assert.equal(paged.rows.packages[449].digest, digest("pkg_450"));
  assert.equal(paged.rows.packages[449].values.acceptance_date, null);
  assert.deepEqual(h.log.queries.map(q => [q.collection, q.pageSize, q.cursor]), [
    ["t_projects", 200, undefined], ["t_parties", 200, undefined], ["t_packages", 200, undefined],
    ["t_packages", 200, "200"], ["t_packages", 200, "400"], ["t_price_versions", 200, undefined],
  ]);
  const sources = h.log.open[0].sources.map(({ query: { collection, fields } }) => ({ collection, fields }));
  assert.deepEqual(h.log.versions.map(p => p.sources), [sources, sources]);
  for (const query of h.log.queries) assert.deepEqual(query.fields, sources.find(s => s.collection === query.collection).fields);
  const reused = await readWorkspace(h.authority, ENTITIES, paged);
  assert.equal(reused.rows.packages, paged.rows.packages);
  assert.equal(h.log.versions.length, 3);
  assert.equal(h.log.queries.length, 6);
  assert.equal(h.log.open.length, 1);
  assert.deepEqual(h.log.dataset, []);
  setWorkspacePaging(h.authority, false);
  const normal = await readWorkspace(h.authority, ENTITIES, reused);
  assert.equal(h.log.open.length, 2);
  assert.notEqual(normal.rows.packages, paged.rows.packages);
  assert.equal(h.log.versions.length, 3);
});

test("分页按受影响表强制重读，复用侧水位变化补读一次并核对全部来源", async () => {
  for (const continuous of [false, true]) {
    const h = harness({ versions(call, state) {
      if (call === 4 || (continuous && call === 5)) {
        state.computed.set("t_projects", { f_projects_name: { definition: 1, ready: true, status: "ready", watermark: "w" + call } });
      }
    } });
    setWorkspacePaging(h.authority, true);
    const first = await readWorkspace(h.authority, ENTITIES);
    h.log.queries.length = 0;
    const next = readWorkspace(h.authority, ENTITIES, first, new Set(["t_parties"]));
    if (continuous) await assert.rejects(next, /读取期间来源已变化/);
    else {
      const snapshot = await next;
      assert.equal(snapshot.rows.packages, first.rows.packages);
      assert.equal(snapshot.vectors.projects.computed.f_projects_name.watermark, "w4");
      assert.equal(snapshot.stats.reused, 2);
    }
    assert.deepEqual(h.log.queries.map(q => q.collection), ["t_parties", "t_projects"]);
    assert.equal(h.log.versions.length, 5);
    for (const probe of h.log.versions) assert.equal(probe.sources.length, 4);
    assert.deepEqual([h.log.open, h.log.dataset], [[], []]);
  }
});

test("联合读取跨模式重读、识别同表换列，不沿用旧字段映射", async () => {
  const source = structuredClone(bindings);
  const h = harness({ bindings: source });
  const normal = await readWorkspace(h.authority, ["projects", "packages"]);
  setWorkspacePaging(h.authority, true);
  const linked = ["projects", "packages"];
  const result = await readLinkedWorkspace(h.authority, ["packages", "parties"], linked, normal, "fill");
  assert.equal(result.snapshot.stats.reused, 0);
  assert.equal(result.linkedChanged, false);
  const fields = source.projects.fields;
  [fields.code, fields.name] = [fields.name, fields.code];
  h.log.queries.length = 0;
  const changed = await readLinkedWorkspace(h.authority, ["packages", "parties"], linked, result.snapshot, "fill");
  assert.equal(changed.linkedChanged, true);
  assert.deepEqual(h.log.queries.map(q => q.collection), ["t_projects"]);
  assert.equal(changed.snapshot.rows.projects[0].values.code, "合成项目");
  assert.equal(h.log.open.length, 1);
});

test("分页缺少版本方法、前后探针不支持、计算字段证据损坏或拒读均不退回", async () => {
  for (const fail of ["missing", "before", "after", "computed", "denied"]) {
    const h = harness({ versions(count, state) {
      if (fail === "denied") throw code("plugin_read_denied");
      if ((fail === "before" && count === 1) || (fail === "after" && count === 2)) throw code("plugin_api_unsupported");
      if (fail === "computed") state.computed.set("t_projects", { f_projects_name: { ready: false } });
    } });
    if (fail === "missing") h.authority.api.data.versions = undefined;
    setWorkspacePaging(h.authority, true);
    await assert.rejects(readWorkspace(h.authority, ["projects", "parties"]), error => {
      if (fail === "denied") assert.deepEqual(failedWorkspaceCollections(error), ["t_projects", "t_parties"]);
      return fail === "missing" ? /版本/.test(error.message)
        : error.code === ({ denied: "plugin_read_denied", computed: "plugin_transport_failed" }[fail] ?? "plugin_api_unsupported");
    });
    assert.deepEqual([h.log.open, h.log.dataset], [[], []]);
    assert.equal(h.log.queries.length, fail === "after" ? 2 : 0);
  }
});

test("分页任何一页失败均拒绝整份结果，拒读只归因实际失败的单表", async () => {
  for (const [reason, corrupt, expected] of [
    ["漏行", page => page.items.pop(), /分页进度/],
    ["重复", page => { page.items[0].id = "pkg_001"; }, /缺失或重复/],
    ["字段缺失", page => { delete page.items[0].f_packages_delivery_date; }, /缺少请求的字段/],
    ["版本跳变", page => page.dataRevision++, /读取期间来源已变化/],
    ["截断", page => { page.complete = false; }, /未取得完整数据页/],
    ["拒读", () => { throw code("plugin_read_denied"); }, {code:"plugin_read_denied"}],
    ["中断", () => { throw code("plugin_timeout"); }, {code:"plugin_timeout"}],
  ]) {
    const h = harness({ page(page, query) { if (query.cursor === "400") corrupt(page); } });
    setWorkspacePaging(h.authority, true);
    const read = readWorkspace(h.authority, ["projects", "packages", "parties"]);
    await assert.rejects(read, expected, reason);
    await assert.rejects(read, error => {
      assert.deepEqual(failedWorkspaceCollections(error), ["t_packages"]);
      return true;
    });
    assert.equal(h.log.versions.length, 1);
    assert.equal(h.log.queries.length, 4);
    assert.deepEqual([h.log.open, h.log.dataset], [[], []]);
  }
});

test("版本核对时换绑不得继续读行或发布，换读法也不能接受在途结果", async () => {
  for (const change of ["model", "mapping", "mode"]) {
    const source = structuredClone(bindings);
    const h = harness({ bindings: source, versions(count) {
      if (change === "model" && count === 1) h.authority.model = structuredClone(h.authority.model);
      if (change === "mapping" && count === 2) source.projects.fields.code = "f_projects_other";
      if (change === "mode" && count === 2) setWorkspacePaging(h.authority, false);
    } });
    setWorkspacePaging(h.authority, true);
    await assert.rejects(readWorkspace(h.authority, ["projects"]), /绑定|读取方式/);
    assert.equal(h.log.queries.length, change === "model" ? 0 : 1);
    assert.deepEqual([h.log.open, h.log.dataset], [[], []]);
  }
});
