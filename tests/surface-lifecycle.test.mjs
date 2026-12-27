import assert from "node:assert/strict";
import { overviewSnapshotFromRead } from "../plugin/src/workspace.ts";
import { overviewEntities, overviewMissing } from "../plugin/src/overview-panel.ts";
import { withPlatformSdk } from "./helpers/platform-sdk.mjs";
import test from "node:test";
import { base, store, mount, row } from "./helpers/overview-fixture.mjs";

/**
 * #596 宿主表面生命周期消费端：
 * - lifecyclePort（鸭子类型探测）、prepareOverview（后台只读准备：model.read → 一次 snapshot.open / readBatch / release，只用后台准入的方法）、
 *   overviewSnapshotFromRead（完整向量才成为可复用证据）——真实 Authority + 真实 readWorkspace，宿主数据面用 tests/helpers 的仿真；
 * - 前台正式打开（真实 startOverview）复用 / 重读 / 撤权 / 半途打开 / 瞬态失败 / 卸载的行为。
 * 真实 app.ts + 真实 SDK 的后台 → 前台整链在 tests/surface-prewarm-shell.test.mjs；真实 WPF 预热资格由维护者执行 e2e。
 */
const [{ Authority }, { prepareOverview, lifecyclePort, lacksLifecycleSupport, readyToActivate, startOverviewPreparation, PREWARM_MEASURE, PREWARM_INCOMPLETE_MEASURE }] = await withPlatformSdk(() => Promise.all([
  import("../plugin/src/authority.ts"),
  import("../plugin/src/surface-lifecycle.ts"),
]));

/** 逐成员记录 api 上被访问的函数（含 typeof 探测），用于断言后台只碰了准入成员。 */
function traced(target, path, touched) {
  if (!target || typeof target !== "object") return target;
  return new Proxy(target, { get(object, key) {
    if (typeof key === "symbol") return object[key];
    const value = object[key];
    if (typeof value === "object" && value !== null) return traced(value, `${path}.${key}`, touched);
    if (typeof value === "function") {
      touched.add(`${path}.${key}`);
      return (...args) => value.apply(object, args);
    }
    return value;
  } });
}

/** 快照宿主 + 完成模型：api 只含 prepareOverview 会用到的成员（storage / transaction / dataset 等一概不存在，碰到即失败）。 */
function snapshotHost(initial = base()) {
  const host = store(initial);
  host.options.snapshot = true;
  const model = { status: "completed", bindings: host.bindings };
  const touched = new Set();
  const api = traced({
    model: { async read() { return model; } },
    data: host.authority.api.data,
    get storage() { throw new Error("后台预备不得访问 storage"); },
    get transaction() { throw new Error("后台预备不得访问 transaction"); },
    dataset: new Proxy({}, { get() { throw new Error("后台预备不得访问 dataset"); } }),
  }, "api", touched);
  return { host, model, touched, api };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const sourcesOf = snapshot => Object.keys(snapshot.revisions).length;
const measures = name => performance.getEntriesByName(name);
/** 真实 startOverviewPreparation + 缩短的交接上限（正式读取调 settle() 用默认 PREWARM_HANDOFF_MS）。 */
/** 已落定的预备（快照或 null）。 */
const settled = snapshot => ({ promise: Promise.resolve(snapshot), settle: async () => snapshot, cancel() {} });
const bounded = (real, ms) => ({ promise: real.promise, settle: () => real.settle(ms), cancel: real.cancel });
/** 让第 call 次 snapshot.open 在宿主侧迟迟不应答。 */
function stalled(call = 1) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  return { hook: n => (n === call ? gate : undefined), release: () => release() };
}

test("lifecyclePort：旧 SDK 没有生命周期成员（或成员不完整）时为 null；三个成员齐全才返回端口对象", () => {
  const full = { current: () => "foreground", onChanged: () => () => {}, whenForeground: async () => "foreground" };
  assert.equal(lifecyclePort({}), null);
  assert.equal(lifecyclePort({ lifecycle: { current: full.current, onChanged: full.onChanged } }), null, "缺 whenForeground 不能当端口");
  assert.equal(lifecyclePort({ lifecycle: { ...full, onChanged: "x" } }), null);
  assert.equal(lifecyclePort({ lifecycle: full }), full);
});

test("后台预备只用准入方法：1 次 model.read + 1 次 snapshot.open 续读到完并释放；不探版本、不逐表读、不建 dataset、不碰 storage / transaction", async () => {
  const { host, touched, api } = snapshotHost();
  const snapshot = await prepareOverview(api, new AbortController().signal);
  assert.ok(snapshot, "模型完成且快照完整时返回可复用快照");
  const sources = sourcesOf(snapshot), totalRows = Object.values(host.records).reduce((sum, items) => sum + items.length, 0);
  assert.ok(sources >= 35);
  assert.deepEqual(Object.keys(snapshot.rows).sort(), host.opens[0].sources.map(source => source.query.collection).sort(), "行与快照读取的来源逐一对应");
  assert.equal(Object.values(snapshot.rows).reduce((sum, items) => sum + items.length, 0), totalRows, "全部行都已解码");
  const decoded = snapshot.rows.projects[0];
  assert.deepEqual({ id: decoded.id, digest: decoded.digest, code: decoded.values.code, name: decoded.values.name, customer: decoded.values.customer, category: decoded.values.category },
    { id: "proj1", digest: "guard-proj1", code: "A", name: "合成项目", customer: "pty1", category: "标准" }, "按投影解码：id / 守卫 / 字段值与宿主行一致（未绑定的关系字段为 null）");
  for (const entity of Object.keys(snapshot.rows)) {
    assert.equal(snapshot.projections[entity].collection, host.bindings[entity].tableId);
    assert.deepEqual(snapshot.projections[entity].fieldIds, host.authority.projection(entity).fieldIds, "投影与前台读取同源");
    assert.deepEqual(snapshot.revisions[entity], { collection: host.bindings[entity].tableId, schemaRevision: "schema-" + host.bindings[entity].tableId, dataRevision: 1 });
    assert.deepEqual(snapshot.vectors[entity], { schemaRevision: "schema-" + host.bindings[entity].tableId, dataRevision: 1, clockPeriod: "", computed: {} }, "完整版本向量");
  }
  assert.equal(host.opens.length, 1, "只读一次快照"); assert.equal(host.snapshotBatches.length, Math.ceil(totalRows / 200), "按 200 行 / 批续读到完");
  assert.deepEqual(host.releases, [host.snapshotBatches[0].snapshotId], "读完释放句柄");
  assert.equal(host.versionsCalls.length, 0, "后台不探版本"); assert.equal(host.reads.length, 0, "不逐表 rows()");
  assert.equal(host.probed.length, 0, "不 data.query"); assert.equal(host.batches.length, 0, "不建 dataset"); assert.equal(host.described.length, 0);
  assert.deepEqual([...touched].sort(), ["api.data.openSnapshot", "api.data.versions", "api.model.read"], "只访问 model.read / snapshot.open（versions 仅 typeof 探测，不调用）");
});

test("后台预备的放弃条件：非快照宿主 / 模型未完成 / 缺必需绑定 → null 且不打开快照；已取消的信号不再读模型", async () => {
  const legacy = snapshotHost(); legacy.host.options.snapshot = false;
  assert.equal(await prepareOverview(legacy.api, new AbortController().signal), null, "没有 openSnapshot 的宿主不值得预备");
  assert.equal(legacy.host.opens.length, 0);
  const noVersions = snapshotHost(); noVersions.host.options.legacy = true;
  assert.equal(await prepareOverview(noVersions.api, new AbortController().signal), null, "没有 data.versions 就无法核对复用，不预备");
  assert.equal(noVersions.host.opens.length, 0);
  const partial = snapshotHost(); partial.model.status = "partial";
  assert.equal(await prepareOverview(partial.api, new AbortController().signal), null);
  const unbound = snapshotHost(); delete unbound.model.bindings.projects;
  assert.equal(await prepareOverview(unbound.api, new AbortController().signal), null, "缺必需绑定不能读总览");
  assert.deepEqual(overviewMissing(unbound.model), ["projects"]);
  assert.equal(unbound.host.opens.length, 0); assert.equal(partial.host.opens.length, 0);
  const aborted = new AbortController(); aborted.abort();
  const cancelled = snapshotHost();
  assert.equal(await prepareOverview(cancelled.api, aborted.signal), null);
  assert.equal(cancelled.touched.size, 0, "已取消时不发任何请求");
  // 可选来源只按绑定纳入：清单与前台正式读取完全一致
  const bound = snapshotHost();
  const unboundOptional = { status: "completed", bindings: { ...bound.model.bindings, budget_profiles: undefined } };
  assert.ok(overviewEntities(bound.model).includes("budget_profiles") && !overviewEntities(unboundOptional).includes("budget_profiles"), "未绑定的可选来源不读");
  assert.equal(new Set(overviewEntities(bound.model)).size, sourcesOf(await prepareOverview(bound.api, new AbortController().signal)), "预备清单 = 正式读取清单");
});

test("后台预备读取失败 / 取消 / 回复缺来源版本：静默返回 null，句柄仍释放；不降级到 versions / dataset / 逐表", async () => {
  const denied = snapshotHost(); denied.host.options.snapshotError = "plugin_read_denied";
  assert.equal(await prepareOverview(denied.api, new AbortController().signal), null);
  assert.equal(denied.host.opens.length, 1); assert.equal(denied.host.versionsCalls.length, 0); assert.equal(denied.host.reads.length, 0); assert.equal(denied.host.batches.length, 0);
  const batch = snapshotHost(); batch.host.options.batchError = "plugin_transport_failed";
  assert.equal(await prepareOverview(batch.api, new AbortController().signal), null);
  assert.equal(batch.host.releases.length, 1, "续读失败仍释放句柄");
  const incomplete = snapshotHost(); incomplete.host.options.omitSnapshotVersions.add("projects");
  assert.equal(await prepareOverview(incomplete.api, new AbortController().signal), null, "缺任一来源的完整向量就不算证据");
  assert.equal(incomplete.host.releases.length, 1);
  assert.equal(incomplete.host.versionsCalls.length, 0); assert.equal(incomplete.host.reads.length, 0);
  const controller = new AbortController();
  const midway = snapshotHost(); midway.host.options.beforeSnapshot = () => controller.abort();
  assert.equal(await prepareOverview(midway.api, controller.signal), null, "半途取消丢弃结果");
  assert.equal(midway.host.releases.length, 1, "取消后句柄仍释放"); assert.equal(midway.host.versionsCalls.length, 0);
});

test("startOverviewPreparation：promise 永不拒绝；cancel 后结果为 null", async () => {
  const { api } = snapshotHost();
  const fine = startOverviewPreparation(api);
  assert.equal(Object.keys((await fine.promise).rows).length, new Set(overviewEntities(snapshotHost().model)).size, "预备清单 = 正式读取清单");
  const controller = startOverviewPreparation(snapshotHost().api);
  controller.cancel();
  assert.equal(await controller.promise, null);
  const broken = startOverviewPreparation({ model: { async read() { throw new Error("合成传输失败"); } },
    data: { openSnapshot() { assert.fail("模型读取失败后不得再开快照"); }, versions() { assert.fail("后台不探版本"); } } });
  assert.equal(await broken.promise, null, "异常也落为 null");
});

test("overviewSnapshotFromRead：每个实体都必须有完整向量，缺一个即 null（不从 revision 拼凑证据）", async () => {
  const { host } = snapshotHost();
  const authority = new Authority({ model: { async read() { return { status: "completed", bindings: host.bindings }; } }, data: host.authority.api.data });
  await authority.readModel();
  const entities = ["projects", "parties"];
  const projection = authority.projection("projects");
  const vector = { schemaRevision: "s", dataRevision: 1, clockPeriod: "", computed: {} };
  const read = { rows: { projects: [row("p1", { code: "A" })], parties: [] }, versions: { projects: vector, parties: vector } };
  const snapshot = overviewSnapshotFromRead(authority, entities, read);
  assert.deepEqual(snapshot.rows.projects, [{ id: "p1", digest: "guard-p1", values: { code: "A" } }]);
  assert.deepEqual(snapshot.vectors, { projects: vector, parties: vector });
  assert.equal(snapshot.projections.projects.collection, projection.collection);
  assert.equal(overviewSnapshotFromRead(authority, entities, { ...read, versions: { projects: vector } }), null);
  assert.equal(overviewSnapshotFromRead(authority, entities, { ...read, versions: { projects: vector, parties: { ...vector, clockPeriod: undefined } } }), null);
  assert.equal(projection.fieldIds[0], "id");
});

test("前台打开复用后台预备：一次 data.versions 核对后 40 个来源全部版本复用、0 次快照、读取编号 / 时间是本次的真实值；预备用完即弃", async () => {
  const { host, api } = snapshotHost();
  const preparation = await prepareOverview(api, new AbortController().signal);
  const sources = sourcesOf(preparation);
  const opens = host.opens.length, started = Date.now();
  const shell = await mount(host, { preparation: { promise: Promise.resolve(preparation), settle: async () => preparation, cancel() { assert.fail("读取成功后不应取消"); } } });
  try {
    assert.equal(host.opens.length, opens, "挂载不读取");
    assert.equal(await shell.open(), true);
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 0 个来源，版本复用 ${sources} 个，批量核验 1 次，逐表核验 0 次。`);
    assert.equal(shell.snapshot().dataVersion, "read-1", "读取编号是本次正式读取的");
    assert.ok(Date.parse(shell.snapshot().readAt) >= started, "读取时间是本次核对的时间，不是后台预备的时间");
    assert.equal(host.opens.length, opens, "不再打开新快照"); assert.equal(host.versionsCalls.length, 1, "恰好一次版本核对");
    assert.equal(host.reads.length, 0); assert.equal(host.probed.length, 0); assert.equal(host.batches.length, 0);
    assert.match(shell.state("ov-feedback"), new RegExp(`第 1 次读取：${sources} 个来源`));
    assert.doesNotMatch(shell.state("ov-metrics-state"), /^尚未读取/, "总览已发布");
    assert.deepEqual(shell.queryAll("#ov-revision-rows tr[data-entity='projects']").map(item => [item.dataset.schema, item.dataset.revision]), [["schema-projects", "1"]]);
    assert.deepEqual(host.releases, [host.snapshotBatches[0].snapshotId], "预备快照已释放，正式读取没有新句柄");
    // 预备只用于一次正式打开：之后的刷新按已发布快照走（1 次探针、0 次快照）
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-2"); assert.equal(host.versionsCalls.length, 2); assert.equal(host.opens.length, opens);
    assert.equal(shell.state("ov-read-details"), `read-2：完整读取 0 个来源，版本复用 ${sources} 个，批量核验 1 次，逐表核验 0 次。`);
  } finally { shell.dom.window.close(); }
});

test("预备后来源版本变化：只重读变化的来源（1 次快照只含该来源），其余版本复用；修订证据显示新版本", async () => {
  const { host, api } = snapshotHost();
  const preparation = await prepareOverview(api, new AbortController().signal);
  const sources = sourcesOf(preparation), opens = host.opens.length;
  host.options.revision.set("projects", 2);
  const shell = await mount(host, { preparation: settled(preparation) });
  try {
    assert.equal(await shell.open(), true);
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 1 个来源，版本复用 ${sources - 1} 个，批量核验 3 次，逐表核验 0 次。`);
    assert.equal(host.opens.length, opens + 1); assert.deepEqual(host.opens.at(-1).sources.map(source => source.query.collection), ["projects"], "只快照变化的来源");
    assert.equal(shell.snapshot().revisions.projects.dataRevision, 2);
    assert.deepEqual(shell.queryAll("#ov-revision-rows tr[data-entity='projects']").map(item => [item.dataset.schema, item.dataset.revision]), [["schema-projects", "2"]]);
    assert.equal(shell.snapshot().revisions.parties.dataRevision, 1);
    assert.equal(host.versionsCalls.length, 2, "决定探针 + 读后核对");
    assert.equal(host.releases.length, 2, "两个快照都已释放"); assert.equal(host.reads.length, 0); assert.equal(host.probed.length, 0);
  } finally { shell.dom.window.close(); }
});

test("预备后字段重映射：投影变化（即使集合与版本号相同）的来源不复用旧行", async () => {
  const { host, api } = snapshotHost();
  const preparation = await prepareOverview(api, new AbortController().signal);
  const sources = sourcesOf(preparation), opens = host.opens.length;
  host.bindings.followup_cases.fields.title = "field-title-remapped";
  const shell = await mount(host, { preparation: settled(preparation) });
  try {
    assert.equal(await shell.open(), true);
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 1 个来源，版本复用 ${sources - 1} 个，批量核验 3 次，逐表核验 0 次。`);
    assert.deepEqual(host.opens.at(-1).sources.map(source => source.query.collection), ["followup_cases"], "重映射的来源重读");
    assert.equal(host.opens.length, opens + 1);
    assert.ok(host.opens.at(-1).sources[0].query.fields.includes("field-title-remapped"), "重读按当前投影（含重映射字段）");
    assert.equal(host.releases.length, 2);
  } finally { shell.dom.window.close(); }
});

test("预备后撤权：版本核对被拒 → 清空快照、丢弃预备并提示；授权恢复后再次打开按首开完整读取，不拿旧预备充数", async () => {
  const { host, api } = snapshotHost();
  const preparation = await prepareOverview(api, new AbortController().signal);
  const sources = sourcesOf(preparation), opens = host.opens.length;
  host.options.deny.add("projects");
  const shell = await mount(host, { preparation: settled(preparation) });
  try {
    assert.equal(await shell.open(), true);
    assert.equal(shell.snapshot(), null, "撤权后不发布快照");
    assert.match(shell.state("ov-feedback"), /合成撤权.*请在设置确认读取权限后重新读取/);
    assert.equal(host.opens.length, opens, "撤权时不再读快照");
    host.options.deny.clear();
    assert.equal(await shell.open(), true);
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 ${sources} 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。`, "预备已丢弃：按首开完整读取");
    assert.equal(host.opens.length, opens + 1); assert.equal(host.opens.at(-1).sources.length, sources, "首开完整读取全部来源");
    assert.equal(host.releases.length, 2);
  } finally { shell.dom.window.close(); }
});

test("半途打开（交接上限内）：预备还在读时正式读取等它落定再核对复用，不并行开第二个快照", async () => {
  const { host, api } = snapshotHost();
  const stall = stalled();
  host.options.beforeSnapshot = stall.hook;
  const real = startOverviewPreparation(api);
  await settle();
  assert.equal(host.opens.length, 1, "预备已向宿主打开快照（尚未应答）");
  const sources = new Set(overviewEntities(snapshotHost().model)).size;
  const shell = await mount(host, { preparation: bounded(real, 500) });
  try {
    let finished = false;
    const opening = shell.open().then(value => { finished = true; return value; });
    await settle(); await settle();
    assert.equal(finished, false, "预备未落定前正式读取不结束");
    assert.equal(shell.snapshot(), null);
    assert.equal(host.versionsCalls.length, 0, "等待期间不探版本"); assert.equal(host.opens.length, 1, "等待期间不开第二个快照");
    assert.equal(shell.$("ov-refresh").disabled, true, "等待期间处于忙碌态");
    stall.release();
    assert.equal(await opening, true);
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 0 个来源，版本复用 ${sources} 个，批量核验 1 次，逐表核验 0 次。`);
    assert.equal(host.versionsCalls.length, 1); assert.equal(host.opens.length, 1); assert.equal(host.releases.length, 1);
    assert.ok(await real.promise, "预备落定为可复用快照");
  } finally { shell.dom.window.close(); }
});

test("半途打开（超过交接上限）：正式读取不无期限等待——取消预备并自己完整读取；迟到的预备结果不复用", async () => {
  const { host, api } = snapshotHost();
  const stall = stalled();
  host.options.beforeSnapshot = stall.hook;
  const real = startOverviewPreparation(api);
  const shell = await mount(host, { preparation: bounded(real, 30) });
  await settle();
  const successBefore = measures(PREWARM_MEASURE).length, incompleteBefore = measures(PREWARM_INCOMPLETE_MEASURE).length;
  assert.equal(await shell.open(), true);
  assert.equal(shell.state("ov-read-details"), "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。", "正式读取自己完整读取");
  assert.equal(host.opens.length, 2, "预备的一次 + 正式的一次"); assert.equal(host.versionsCalls.length, 0, "首开完整读取不先探版本");
  assert.equal(host.releases.length, 1, "正式读取读完即释放");
  assert.equal(measures(PREWARM_MEASURE).length, successBefore, "取消的预备不产生成功标记");
  stall.release();
  assert.equal(await real.promise, null, "迟到的预备不会产出快照");
  await settle();
  assert.equal(host.releases.length, 2, "预备的句柄随后释放");
  assert.equal(measures(PREWARM_MEASURE).length, successBefore); assert.equal(measures(PREWARM_INCOMPLETE_MEASURE).length, incompleteBefore + 1);
});

test("卸载后：等待交接的正式读取不再继续（不探版本、不开快照）", async () => {
  const late = snapshotHost();
  let resolveLate;
  const never = new Promise(done => { resolveLate = done; });
  const gone = await mount(late.host, { preparation: { promise: never, settle: () => never, cancel() {} } });
  const opening = gone.open();
  await settle(); await settle();
  gone.unmount();
  resolveLate(await prepareOverview(late.api, new AbortController().signal));
  await opening; await settle();
  assert.equal(late.host.versionsCalls.length, 0, "卸载后不再探版本"); assert.equal(late.host.opens.length, 1, "卸载后不再读快照（只剩预备那一次）");
  assert.equal(late.host.releases.length, 1);
});

test("performance.measure：成功读完并释放完整快照才留成功条目（名称 + 单调时钟耗时，无其它标识）；失败只留未完成条目", async () => {
  const ok = snapshotHost();
  const startedAt = performance.now();
  const real = startOverviewPreparation(ok.api);
  assert.ok(await real.promise, "预备成功");
  const entry = measures(PREWARM_MEASURE).at(-1);
  assert.ok(entry, "留有成功条目");
  assert.equal(entry.entryType, "measure"); assert.equal(entry.name, "pmvt.project-manager/overview-prewarm");
  assert.ok(entry.startTime >= startedAt - 1 && entry.startTime <= performance.now(), "开始 = 启动预备的单调时钟");
  assert.ok(entry.duration > 0 && entry.duration <= performance.now() - startedAt + 1, "结束 = 释放完整快照后的单调时钟");
  const incomplete = measures(PREWARM_INCOMPLETE_MEASURE).length;
  for (const [label, arrange] of [["打开失败", host => { host.options.snapshotError = "plugin_read_denied"; }], ["模型未完成", (host, model) => { model.status = "partial"; }],
    ["向量不完整", host => { host.options.omitSnapshotVersions.add("projects"); }]]) {
    const { host, api, model } = snapshotHost(); arrange(host, model);
    const successBefore = measures(PREWARM_MEASURE).length, incompleteBefore = measures(PREWARM_INCOMPLETE_MEASURE).length;
    assert.equal(await startOverviewPreparation(api).promise, null, label);
    assert.equal(measures(PREWARM_MEASURE).length, successBefore, label + "不留成功条目");
    assert.equal(measures(PREWARM_INCOMPLETE_MEASURE).length, incompleteBefore + 1, label + "只留未完成条目");
    assert.equal(host.releases.length, label === "向量不完整" ? 1 : 0, label + "：打开过的句柄仍释放，未打开的不开");
  }
  assert.equal(measures(PREWARM_INCOMPLETE_MEASURE).length, incomplete + 3, "成功那次没有新增未完成条目");
});

test("lacksLifecycleSupport：只有 plugin_api_unsupported（宿主缺能力）才允许手动启动；其它失败不猜相位", () => {
  assert.equal(lacksLifecycleSupport(Object.assign(new Error("unsupported"), { code: "plugin_api_unsupported" })), true);
  for (const code of ["plugin_timeout", "plugin_transport_failed", "plugin_read_denied", "plugin_surface_background", "plugin_surface_closed", "plugin_cancel_requested", "plugin_ui_invalid"])
    assert.equal(lacksLifecycleSupport({ code }), false, code);
  assert.equal(lacksLifecycleSupport(new Error("no code")), false); assert.equal(lacksLifecycleSupport(null), false); assert.equal(lacksLifecycleSupport(undefined), false);
});

test("readyToActivate：正式成员 lifecycle.readyToActivate()（以端口自身为 this 调用）；旧 SDK 没有该成员就不声明（返回 false，不报错）；成员抛错也不外泄", () => {
  const calls = [];
  const port = { current() {}, onChanged() { return () => {}; }, whenForeground() { return Promise.resolve("foreground"); },
    readyToActivate() { calls.push(this); } };
  assert.deepEqual(lifecyclePort({ lifecycle: port }), port);
  assert.equal(readyToActivate(port), true); assert.equal(calls.length, 1); assert.equal(calls[0], port, "以端口自身为 this 调用");
  const old = { current() {}, onChanged() { return () => {}; }, whenForeground() { return Promise.resolve("foreground"); } };
  assert.ok(lifecyclePort({ lifecycle: old }), "旧 SDK 仍是合法生命周期端口"); assert.equal(readyToActivate(old), false, "旧 SDK：不声明");
  assert.equal(readyToActivate({ ...old, readyToActivate: "not-a-function" }), false);
  assert.equal(readyToActivate({ ...old, readyToActivate() { throw new Error("synthetic"); } }), false, "声明失败不外泄");
});

test("预备后首次正式读取瞬态失败：保留预备供重试，重试成功仍按版本复用", async () => {
  const { host, api } = snapshotHost();
  const preparation = await prepareOverview(api, new AbortController().signal);
  const sources = sourcesOf(preparation), opens = host.opens.length;
  host.options.versionError = "plugin_transport_failed";
  const shell = await mount(host, { preparation: settled(preparation) });
  try {
    assert.equal(await shell.open(), true);
    assert.equal(shell.snapshot(), null);
    assert.match(shell.state("ov-feedback"), /plugin_transport_failed/);
    assert.equal(host.opens.length, opens, "探针失败不读快照");
    host.options.versionError = null;
    assert.equal(await shell.open(), true);
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 0 个来源，版本复用 ${sources} 个，批量核验 1 次，逐表核验 0 次。`);
    assert.equal(host.opens.length, opens); assert.equal(host.versionsCalls.length, 2);
  } finally { shell.dom.window.close(); }
});

test("模型绑定缺失时打开：清空并丢弃预备（不会用预备行抵补缺失绑定）；补齐绑定后按首开完整读取", async () => {
  const { host, api } = snapshotHost();
  const preparation = await prepareOverview(api, new AbortController().signal);
  const sources = sourcesOf(preparation), opens = host.opens.length;
  host.authority.model = { status: "completed", bindings: { ...host.bindings, projects: undefined } };
  const shell = await mount(host, { preparation: settled(preparation) });
  try {
    assert.equal(await shell.open(), true);
    assert.equal(shell.snapshot(), null);
    assert.match(shell.state("ov-feedback"), /总览来源尚未完整绑定/);
    assert.equal(host.versionsCalls.length, 0); assert.equal(host.opens.length, opens);
    host.authority.model = { status: "completed", bindings: host.bindings };
    assert.equal(await shell.open(), true);
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 ${sources} 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。`, "预备已丢弃");
    assert.equal(host.opens.length, opens + 1); assert.equal(host.releases.length, 2);
  } finally { shell.dom.window.close(); }
});
