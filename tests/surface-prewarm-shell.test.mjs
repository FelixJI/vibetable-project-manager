import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";
import { base as overviewFacts } from "./helpers/overview-fixture.mjs";
import { JSDOM, VirtualConsole } from "jsdom";

/**
 * #596 宿主表面生命周期：真实 plugin/src/app.ts + 真实 @vibetable/plugin-sdk（含 api.lifecycle）+ 真实 Authority / 总览读取，
 * 在 jsdom iframe 中走「后台预热 → 用户打开」整链。测试境界只 mock 宿主消息 transport：
 * - 可信父页面 postMessage（presentation / lifecycle 面）：ready 后异步推送 themeChanged 与 lifecycleChanged（与真实宿主一致经消息队列）；
 * - chrome.webview 数据面：按宿主合同在后台拒绝非准入方法（plugin_surface_background），context.read 返回权威 surfacePhase；
 * - 固定旧宿主 ff6300bf 的真实形状（PluginSurfaceApi.cs 已支持 context.read 但没有 surfacePhase，旧壳从不发 lifecycleChanged）：
 *   SDK 把缺失相位归一化为 foreground——公开 SDK 无法与“不预热的新宿主 / 预热未完成时被宿主替换的新可见帧”区分，也不按相位猜：
 *   凡是 SDK 确认前台的打开（同帧提升、新帧直接通告 foreground、context.read 归一化前台）一律以项目总览落地——有预备就核对复用，0 预备就真实冷读；
 *   只有宿主明确缺能力（plugin_api_unsupported）才手动启动（仪表盘、初始化读完列表，用户点总览才读取）。
 * - performance.measure：jsdom 没有实现，按标准语义补一个只在内存的记录器（名称 / 开始 / 耗时）。
 * 本文件不声称覆盖 WPF/WebView2 真实安装与集成（由维护者在真实宿主完成组合验证与 e2e 预热资格）。
 */
const root = join(fileURLToPath(new URL("..", import.meta.url)));
// 产品源码是 TS（含参数属性等 strip-only 不支持的语法）：在内存里打包一次并从仓库外的临时目录加载。
const { MODEL_DECLARATION, PREWARM_MEASURE, PREWARM_INCOMPLETE_MEASURE } = await (async () => {
  const bundle = await build({ stdin: { contents: `
      export { MODEL_DECLARATION } from "./plugin/src/domain/binding.ts";
      export { PREWARM_MEASURE, PREWARM_INCOMPLETE_MEASURE } from "./plugin/src/surface-lifecycle.ts";
    `, resolveDir: root, loader: "ts" }, bundle: true, format: "esm", platform: "node", write: false, logLevel: "silent", absWorkingDir: root });
  const scratch = mkdtempSync(join(tmpdir(), "pmvt-surface-prewarm-shell-"));
  try {
    writeFileSync(join(scratch, "bundle.mjs"), bundle.outputFiles[0].text);
    return await import(pathToFileURL(join(scratch, "bundle.mjs")).href);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
})();
const pluginHtml = readFileSync(join(root, "plugin", "ui", "index.html"), "utf8");
const appCode = (await build({ entryPoints: [join(root, "plugin", "src", "app.ts")], bundle: true, format: "iife", platform: "browser",
  target: "es2022", write: false, logLevel: "silent", absWorkingDir: root })).outputFiles[0].text;

const SURFACE_TOKEN = "pmvt-test-surface-token";
const PARENT_ORIGIN = "https://app.vibetable.local";
const API_CONTRACT = "vibetable.plugin-api.v1";
const SURFACE_CONTRACT = "vibetable.plugin-surface.v1";
/** 宿主 PluginSurfaceHost：后台只准入的只读方法；其它方法回 plugin_surface_background。 */
const BACKGROUND_METHODS = new Set(["request.cancel", "context.read", "model.read", "snapshot.open", "snapshot.page", "snapshot.readBatch", "snapshot.release"]);
const THEME = { contract: "vibetable.plugin-theme.v1", mode: "light", locale: "zh-CN", density: "comfortable", variables: { "--vt-plugin-accent": "#336699" } };
/** “项目与合同”页首开必须读的列表来源：记录实体 + 其单值关系目标（标签用）+ 条款事实 / 草稿 / 版本。 */
const PROJECTS = MODEL_DECLARATION.entities.find(entity => entity.key === "projects");
const LIST_COLLECTIONS = [...new Set(["projects", ...PROJECTS.fields.filter(field => field.relation?.cardinality === "one").map(field => field.relation.entity), "terms_drafts", "packages", "agreements", "standard_terms", "special_terms"])]
  .map(entity => `tbl_${entity}`);

async function flush(times = 3) { for (let index = 0; index < times; index++) await new Promise(resolve => setTimeout(resolve, 0)); }
/** 按真实时钟等条件成立（默认 2 s；有界交接的用例给更长的上限）。 */
async function waitFor(predicate, limit = 2000) {
  const deadline = Date.now() + limit;
  do { if (predicate()) return true; await flush(); } while (Date.now() < deadline);
  return predicate();
}

/** 快照 + 版本宿主（合成数据面）：40 个总览来源各一张授权表（与 managerHost 同约定 tbl_<实体> / fld_<实体>_<字段>），两条合成项目行。 */
function prewarmHost() {
  const bindings = Object.fromEntries(MODEL_DECLARATION.entities.map(entity => [entity.key, { tableId: `tbl_${entity.key}`,
    fields: Object.fromEntries(entity.fields.map(field => [field.key, `fld_${entity.key}_${field.key}`])) }]));
  const model = { contract: "vibetable.plugin-model.v1", status: "completed", bindings, completed: 250, total: 250 };
  const rows = new Map([["projects", [
    { id: "proj-synthetic-1", values: { code: "PRE-1", name: "预热合成项目", customer: null, category: "标准" } },
    { id: "proj-synthetic-2", values: { code: "PRE-2", name: "第二个合成项目", customer: null, category: "标准" } },
  ]]]);
  const revisions = new Map(), calls = [], violations = [], handlePhase = new Map(), hooks = { beforeOpen: null, contextRead: null, model: null, storage: null };
  let snapshots = 0;
  const vector = collection => ({ schemaRevision: "s1", dataRevision: revisions.get(collection) ?? 1, clockPeriod: "c1", computed: {} });
  const itemsOf = (entity) => (rows.get(entity) ?? []).map(row => Object.fromEntries([["id", row.id],
    ...Object.entries(bindings[entity].fields).map(([key, fieldId]) => [fieldId, row.values[key] ?? null])]));
  const plan = (message) => {
    const sources = message.params.sources.map(({ query }) => ({ collection: query.collection, fields: query.fields }));
    const info = { contract: "vibetable.plugin-snapshot.v1", snapshotId: "snap-" + (++snapshots), expiresAt: new Date(Date.now() + 300_000).toISOString(),
      versions: Object.fromEntries(sources.map(source => [source.collection, vector(source.collection)])),
      sources: sources.map(source => ({ collection: source.collection, fields: source.fields, computedFields: [],
        filteredRows: itemsOf(source.collection.slice(4)).length, totalRows: itemsOf(source.collection.slice(4)).length, complete: true })) };
    return { info, sources };
  };
  // 一次读完整快照：按请求顺序每来源一个 chunk（空来源 items 为空），next 为 null
  const batch = (sources) => ({ result: { snapshotId: "snap-" + snapshots, next: null,
    chunks: sources.map(source => { const items = itemsOf(source.collection.slice(4)); return { collection: source.collection, items,
      rowGuards: Object.fromEntries(items.map(item => [item.id, `opaque-${item.id}-r1`])), nextOffset: null, complete: true }; }),
    versions: Object.fromEntries(sources.map(source => [source.collection, vector(source.collection)])) } });
  const respond = (message, phase) => {
    const method = message.method;
    // 宿主合同：后台已打开的快照句柄，其后续 readBatch / release 属于那次后台读取（即使表面已提升为前台）
    const lane = method === "snapshot.readBatch" || method === "snapshot.release" ? handlePhase.get(message.params.snapshotId) ?? phase : phase;
    calls.push({ method, params: message.params, phase: lane });
    if (lane === "background" && !BACKGROUND_METHODS.has(method)) {
      violations.push(method);
      return { error: { code: "plugin_surface_background", message: "后台表面只准入只读准备方法" } };
    }
    switch (method) {
      case "context.read": return hooks.contextRead ? hooks.contextRead() : { result: { surfacePhase: phase } };
      case "model.read": case "model.status": return { result: structuredClone(hooks.model ?? model) };
      case "storage.get": return hooks.storage ? hooks.storage() : { result: null };
      case "data.describe": return { result: { contract: "vibetable.plugin-data.v2", tables: [] } };
      case "data.versions": {
        const versions = Object.fromEntries(message.params.sources.map(({ collection }) => [collection, vector(collection)]));
        return { result: { contract: "vibetable.plugin-data-versions.v1", versions, ...(message.params.versions === undefined ? {} : { stale: [] }) } };
      }
      case "snapshot.open": { const { info, sources } = plan(message); openInfo = { sources }; handlePhase.set(info.snapshotId, phase); return hooks.beforeOpen ? hooks.beforeOpen(info, snapshots) : { result: info }; }
      case "snapshot.readBatch": return batch(openInfo.sources);
      case "snapshot.release": return { result: { released: true } };
      case "data.query": {
        const entity = message.params.collection.slice(4), items = itemsOf(entity);
        return { result: { contract: "vibetable.plugin-query-page.v2", items, nextCursor: null, filteredRows: items.length, totalRows: items.length,
          schemaRevision: "s1", dataRevision: revisions.get(entity) ?? 1, complete: true, rowGuards: Object.fromEntries(items.map(item => [item.id, `opaque-${item.id}-r1`])) } };
      }
      default: return { result: {} };
    }
  };
  let openInfo = { sources: [] };
  return { respond, calls, violations, hooks, rows, bindings, bump: entity => revisions.set(`tbl_${entity}`, (revisions.get(`tbl_${entity}`) ?? 1) + 1) };
}

/** 挂载真实壳：外层 jsdom 扮可信父页面，iframe 承载插件页面。phase：宿主权威阶段（"background" = 就绪即通告后台；"foreground" = 新开的可见帧，就绪即通告前台、
 *  从不通告后台；null = 不预热的宿主，从不通告阶段，SDK 经 context.read 归一化）。 */
function mountShell(host, { phase = "background", silent = false } = {}) {
  const virtualConsole = new VirtualConsole();
  const pageErrors = [];
  virtualConsole.on("jsdomError", error => pageErrors.push(String(error?.message ?? error)));
  const outer = new JSDOM(`<!doctype html><html><body><div id="host-root"></div></body></html>`, { url: `${PARENT_ORIGIN}/plugins`, runScripts: "dangerously", virtualConsole });
  const outerWin = outer.window;
  const hostActions = [], webviewPosted = [], lifecycleEvents = [], readyEvents = [], entries = [];
  // phase：宿主权威阶段；null = 不预热的宿主（表面一就绪就在前台，但从不通告 lifecycleChanged）；silent = 不通告但数据面在后台
  let current = phase ?? "foreground";
  const announces = phase !== null && !silent;
  const iframe = outerWin.document.createElement("iframe");
  outerWin.document.getElementById("host-root").appendChild(iframe);
  const inner = iframe.contentWindow;
  inner.structuredClone = structuredClone;
  // jsdom 未实现 performance.measure / getEntriesByName：按标准语义补内存记录器（只记名称 / 开始 / 耗时）。
  inner.performance.measure = (name, options) => { entries.push({ name, entryType: "measure", startTime: options.start, duration: options.end - options.start }); };
  inner.performance.getEntriesByName = name => entries.filter(entry => entry.name === name);
  const sendToPlugin = payload => inner.dispatchEvent(new outerWin.MessageEvent("message", { data: { contract: SURFACE_CONTRACT, surfaceToken: SURFACE_TOKEN, ...payload }, origin: PARENT_ORIGIN, source: outerWin }));
  const announce = () => { sendToPlugin({ event: "themeChanged", payload: THEME }); if (announces) { lifecycleEvents.push(current); sendToPlugin({ event: "lifecycleChanged", payload: { phase: current } }); } };
  outerWin.postMessage = message => {
    if (!message || message.contract !== SURFACE_CONTRACT || message.surfaceToken !== SURFACE_TOKEN) return;
    if (message.event === "ready") { setTimeout(announce, 0); return; }
    if (message.event === "readyToActivate") { readyEvents.push({ at: Date.now(), phase: current, calls: host.calls.length }); return; }
    if (message.event !== "action") return;
    const { method, requestId } = message.payload ?? {};
    hostActions.push(method);
    const result = method === "context.current" ? THEME : method === "navigation.back" ? { navigated: true } : {};
    setTimeout(() => sendToPlugin({ event: "uiResponse", payload: { requestId, result } }), 0);
  };
  const webviewListeners = new Set(), pendingReplies = new Map();
  inner.chrome = { webview: {
    postMessage(message) {
      webviewPosted.push(message);
      if (!message || message.contract !== API_CONTRACT) return;
      // 与真实宿主一致：request.cancel 使原请求以 plugin_cancel_requested 结束，迟到的真实应答被丢弃（句柄不会产生）
      if (message.method === "request.cancel") {
        host.calls.push({ method: "request.cancel", params: message.params, phase: current });
        const target = pendingReplies.get(message.params.requestId);
        target?.({ error: { code: "plugin_cancel_requested", message: "合成：请求已取消" } });
        return;
      }
      // 与真实 postMessage 一致：回复结构化克隆到插件 realm（SDK 对回复做原型所属 realm 的严格校验）
      const deliver = reply => {
        if (!pendingReplies.delete(message.requestId)) return;
        const envelope = JSON.parse(JSON.stringify({ contract: API_CONTRACT, surfaceToken: SURFACE_TOKEN, requestId: message.requestId,
          ...("error" in reply ? { error: reply.error } : { result: reply.result }) }));
        for (const listener of webviewListeners) listener({ data: inner.JSON.parse(JSON.stringify(envelope)) });
      };
      pendingReplies.set(message.requestId, deliver);
      const reply = host.respond(message, current);
      if (typeof reply?.then === "function") void reply.then(deliver); else deliver(reply);
    },
    addEventListener(type, listener) { if (type === "message") webviewListeners.add(listener); },
    removeEventListener(type, listener) { webviewListeners.delete(listener); },
  } };
  const html = pluginHtml.replace(/<link\s+rel="stylesheet"[^>]*>\s*/, "").replace(/<script\s+type="module"[^>]*src="[^"]*dist\/app\.js"[^>]*><\/script>\s*/, "");
  inner.document.open(); inner.document.write(html); inner.document.close();
  inner.name = SURFACE_TOKEN;
  const script = inner.document.createElement("script");
  script.textContent = appCode;
  inner.document.body.appendChild(script);
  const doc = inner.document;
  return {
    doc, $: id => doc.getElementById(id), panel: name => doc.querySelector(`#workspace > section[data-panel="${name}"]`),
    navButton: name => doc.querySelector(`#nav [data-section="${name}"]`), click: element => element.click(),
    hostActions, webviewPosted, pageErrors, lifecycleEvents, readyEvents,
    measures: name => entries.filter(entry => entry.name === name).map(({ name, entryType, startTime, duration }) => ({ name, entryType, startTime, duration })),
    /** 用户打开插件：宿主把表面提升为前台（一次性、不可逆）。 */
    promote() { assert.notEqual(current, "foreground", "宿主不会重复通告前台"); current = "foreground"; lifecycleEvents.push("foreground"); sendToPlugin({ event: "lifecycleChanged", payload: { phase: "foreground" } }); },
    pagehide() { inner.dispatchEvent(new inner.Event("pagehide")); },
    close: () => outerWin.close(),
  };
}
const methods = (host, phase) => host.calls.filter(call => call.phase === phase).map(call => call.method);
const count = (host, method, phase) => host.calls.filter(call => call.method === method && (!phase || call.phase === phase)).length;
const queries = (host, phase) => host.calls.filter(call => call.method === "data.query" && (!phase || call.phase === phase)).map(call => call.params.collection);
// 从实际导航动作开始计数，同时检查懒加载、每个来源的读取次数和请求范围。
function observeListReads(host) {
  const start = host.calls.length;
  return () => {
    const calls = host.calls.slice(start);
    assert.equal(calls.some(call => call.method === "data.query"), false, "有快照能力时列表不再发逐表请求");
    return calls.filter(call => call.method === "snapshot.open")
      .flatMap(call => Array.from(call.params.sources, source => source.query.collection));
  };
}
const overviewReady = shell => shell.$("ov-read-details") !== null && shell.$("ov-read-details").textContent !== "" && shell.$("ov-refresh").disabled === false && shell.$("workspace").getAttribute("aria-busy") === "false";

test("后台预热：只做一次只读准备（model.read → snapshot.open / readBatch / release），不探版本、不读恢复存储、不描述数据、不启动管理器；用户打开后实际选中“项目总览”并以正式读取一次版本核对复用 40 个来源", async t => {
  const host = prewarmHost();
  const shell = mountShell(host);
  t.after(() => shell.close());
  assert.equal(await waitFor(() => count(host, "snapshot.release") === 1), true, "后台预备读完并释放");
  // 后台：只有准入方法；没有任何 plugin_surface_background 违规
  assert.deepEqual([...new Set(methods(host, "background"))].sort(), ["context.read", "model.read", "snapshot.open", "snapshot.readBatch", "snapshot.release"], "后台只碰阶段确认、model.read 与一次快照读取");
  assert.equal(count(host, "context.read", "background"), 1, "SDK 向宿主确认一次当前阶段");
  assert.equal(count(host, "data.versions", "background"), 0, "后台不探版本"); assert.equal(count(host, "data.query", "background"), 0); assert.equal(count(host, "data.describe", "background"), 0);
  assert.equal(host.calls.filter(call => call.method.startsWith("storage.") || call.method.startsWith("transaction.")).length, 0, "不读恢复存储、不确认规则");
  assert.deepEqual(host.violations, [], "后台没有尝试任何非准入方法");
  assert.equal(host.calls.find(call => call.method === "snapshot.open").params.sources.length, 40, "预备一次读完 40 个总览来源");
  const batch = host.calls.find(call => call.method === "snapshot.readBatch");
  assert.equal(batch.params.snapshotId, "snap-1"); assert.equal(batch.params.next, null);
  // 浏览器标准测量：成功条目只有名称 + 开始 + 耗时（单调时钟），没有未完成条目
  const measured = shell.measures(PREWARM_MEASURE);
  assert.equal(measured.length, 1, "成功读完并释放完整快照恰留一个成功条目");
  assert.equal(measured[0].name, "pmvt.project-manager/overview-prewarm"); assert.equal(measured[0].entryType, "measure");
  assert.deepEqual(Object.keys(measured[0]).sort(), ["duration", "entryType", "name", "startTime"]);
  assert.ok(measured[0].startTime > 0 && measured[0].duration > 0 && measured[0].duration < 5000);
  assert.equal(shell.measures(PREWARM_INCOMPLETE_MEASURE).length, 0);
  assert.equal(await waitFor(() => shell.readyEvents.length === 1), true, "预备落定后、提升前恰通知一次 readyToActivate（宿主据此提升才不退回隐藏帧）");
  assert.equal(shell.readyEvents[0].phase, "background"); assert.equal(shell.readyEvents[0].at > 0, true);
  // 后台 DOM：管理器未启动，仪表盘仍是静态首屏，导航不响应
  assert.equal(shell.panel("dashboard").hidden, false); assert.equal(shell.$("panel-title").textContent, "仪表盘");
  shell.click(shell.navButton("settings")); await flush(4);
  assert.equal(shell.panel("settings").hidden, true, "后台不启动管理器，导航不响应");
  assert.equal(count(host, "data.describe"), 0); assert.equal(count(host, "storage.get"), 0);
  assert.equal(shell.$("ov-read-details"), null, "总览面板尚未渲染（管理器未启动）");
  assert.equal(shell.$("dashboard-overview").children.length, 0, "仪表盘总览挂载点仍为空");
  // 用户打开插件：前台启动——恢复标识与模型两个只读请求同时发出（任一应答前两者都已在途），两者都落定前控件不可操作；落定后实际选中“项目总览”标签，正式读取核对预备
  let releaseStorage;
  host.hooks.storage = () => new Promise(resolve => { releaseStorage = () => resolve({ result: null }); });
  shell.promote();
  assert.equal(await waitFor(() => count(host, "model.read", "foreground") === 1 && count(host, "storage.get", "foreground") === 1), true, "恢复标识与模型都已发出（存储仍未应答）");
  await flush(2);
  assert.equal(shell.$("ov-read-details").textContent, "", "初始化未落定：正式读取未开始");
  assert.equal(shell.$("ov-refresh").disabled, true, "初始化未落定：总览读取处于忙碌态");
  assert.equal(shell.navButton("settings").disabled, true, "初始化未落定：导航不可操作");
  assert.equal(count(host, "data.versions"), 0, "初始化未落定：不探版本");
  releaseStorage();
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true, "前台后项目总览自动给出正式读取");
  assert.equal(shell.$("ov-metrics-state").textContent !== "", true);
  assert.doesNotMatch(shell.$("ov-metrics-state").textContent, /^尚未读取/, "总览已发布");
  assert.equal(shell.$("panel-title").textContent, "项目总览", "选中“项目总览”标签");
  assert.equal(shell.panel("overview").hidden, false, "项目总览面板可见"); assert.equal(shell.panel("dashboard").hidden, true, "仪表盘不再是当前页");
  assert.equal(shell.navButton("overview").getAttribute("aria-pressed"), "true"); assert.equal(shell.navButton("dashboard").getAttribute("aria-pressed"), "false");
  assert.equal(shell.doc.activeElement, shell.navButton("overview"), "焦点落在“项目总览”标签（与用户点击导航一致）");
  assert.ok(shell.$("project-overview").contains(shell.$("ov-read-details")), "总览根节点挂在项目总览面板");
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 0 个来源，版本复用 40 个，批量核验 1 次，逐表核验 0 次。");
  assert.match(shell.$("ov-feedback").textContent, /第 1 次读取：40 个来源/);
  assert.doesNotMatch(shell.$("ov-metrics-state").textContent, /^尚未读取/, "总览已发布");
  const foreground = methods(host, "foreground");
  assert.ok(foreground.indexOf("storage.get") < foreground.indexOf("model.read") && foreground.indexOf("model.read") < foreground.indexOf("data.versions"), "前台同时发出恢复存储与模型读取（storage.get 先入队），两者落定后才开始正式读取");
  assert.equal(count(host, "storage.get", "foreground"), 1, "无待核验未知：不补读存储");
  assert.ok(!foreground.includes("data.describe"), "前台启动到总览就绪不读数据目录（连接诊断只在打开设置页时才读）");
  assert.equal(count(host, "data.versions", "foreground"), 1, "点击后恰好一次版本核对"); assert.equal(count(host, "snapshot.open", "foreground"), 0, "点击后不再打开快照");
  // 后台预备后的前台启动不读与总览无关的项目 / 条款列表；首次打开“项目与合同”页时才读
  assert.deepEqual(queries(host), [], "前台启动到总览就绪没有任何逐表 query");
  assert.equal(shell.$("record-list").children.length, 0, "项目与合同页尚未读取");
  assert.equal(shell.$("record-save").disabled, true); assert.equal(shell.$("terms-save").disabled, true, "列表未读取时保存保持禁用");
  const listReads = observeListReads(host);
  shell.click(shell.navButton("projects"));
  assert.equal(await waitFor(() => listReads().length >= LIST_COLLECTIONS.length && shell.$("workspace").getAttribute("aria-busy") === "false"), true, "首次打开项目与合同页补读列表");
  assert.deepEqual([...new Set(listReads())].sort(), LIST_COLLECTIONS.slice().sort(), "只读记录实体 + 关系目标 + 条款事实 / 草稿 / 版本");
  assert.equal(listReads().length, LIST_COLLECTIONS.length, "每个列表来源恰好读一次");
  assert.equal(shell.$("record-list").querySelectorAll("li").length, 2, "两条合成项目记录");
  assert.match(shell.$("record-list").textContent, /预热合成项目/, "记录列表来自刚读取的行");
  assert.deepEqual(Array.from(shell.$("terms-package").options).map(option => option.textContent), ["请选择"], "包件选项来自刚读取的条款事实（合成数据无包件）");
  shell.click(shell.navButton("overview")); await flush(4);
  assert.equal(shell.panel("overview").hidden, false, "切页功能保留");
  assert.equal(count(host, "snapshot.open"), 3, "回到已读取的总览：来源未变不开新快照"); assert.equal(count(host, "data.versions"), 2, "从其它页回到总览与旧宿主一致：一次版本探针"); assert.equal(count(host, "snapshot.release"), 3);
  assert.equal(shell.$("ov-read-details").textContent, "read-2：完整读取 0 个来源，版本复用 40 个，批量核验 1 次，逐表核验 0 次。");
  assert.equal(shell.doc.documentElement.dataset.theme, "light", "前台后应用主题");
  assert.equal(shell.navButton("settings").disabled, false);
  // 页面切换：首次打开设置页才读一次连接诊断（列表落定、不改写状态区），切回总览再进设置不重读
  const statusBeforeSettings = shell.$("status").textContent;
  shell.click(shell.navButton("settings"));
  assert.equal(await waitFor(() => count(host, "data.describe") === 1 && shell.$("diagnostics").textContent.includes("✓ 数据目录")), true, "打开设置页读取连接诊断");
  assert.match(shell.$("diagnostics").textContent, /授权 0 张表（仅含已授权目录）/);
  assert.equal(shell.$("status").textContent, statusBeforeSettings, "按需诊断不改写状态区");
  assert.equal(shell.$("workspace").getAttribute("aria-busy"), "false", "按需诊断不锁导航");
  shell.click(shell.navButton("overview")); await flush(4);
  shell.click(shell.navButton("settings")); await flush(4);
  assert.equal(count(host, "data.describe"), 1, "切页不重读数据目录");
  assert.equal(shell.$("diagnostics").textContent.includes("✓ 数据目录"), true, "诊断列表保留");
  assert.equal(shell.readyEvents.length, 1, "前台启动后不重复通知");
  assert.deepEqual(shell.pageErrors, []); assert.deepEqual(host.violations, []);
});

test("未打开项目页时放弃交付编辑不读取项目或条款，确认后可以正常切页", async t => {
  const host = prewarmHost();
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
  assert.equal(shell.$("field-code"), null);
  shell.click(shell.navButton("delivery"));
  assert.equal(await waitFor(() => !shell.panel("delivery").hidden && shell.$("workspace").getAttribute("aria-busy") === "false" && !shell.$("delivery-fields").disabled), true);
  const change = (id, value, type) => {
    const element = shell.$(id);
    element.value = value;
    element.dispatchEvent(new shell.doc.defaultView.Event(type, { bubbles: true }));
  };
  change("delivery-view", "editor", "change");
  change("document-no", "SYN-LAZY", "input");
  const before = host.calls.length;
  shell.click(shell.navButton("settings"));
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-confirm")); await flush(10);
  assert.equal(shell.$("error").textContent, "");
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.panel("settings").hidden, false);
  assert.equal(shell.$("document-no").value, "");
  assert.equal(shell.$("field-code"), null);
  assert.deepEqual(host.calls.slice(before).filter(call => ["data.query", "data.versions", "snapshot.open"].includes(call.method)), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("半途打开：预备快照还在打开时用户点击插件 → 前台照常启动，正式读取在交接上限内等预备落定后一次核对复用（不并行开第二个快照）", async t => {
  const host = prewarmHost();
  let release;
  host.hooks.beforeOpen = (info, index) => index === 1 ? new Promise(resolve => { release = () => resolve({ result: info }); }) : { result: info };
  const shell = mountShell(host);
  t.after(() => shell.close());
  assert.equal(await waitFor(() => count(host, "snapshot.open") === 1), true);
  shell.promote();
  assert.equal(await waitFor(() => count(host, "storage.get") === 1), true, "前台启动一次");
  await flush(6);
  assert.equal(count(host, "data.versions"), 0, "预备未落定前正式读取不探版本");
  assert.equal(shell.$("ov-read-details").textContent, "");
  assert.equal(shell.$("ov-refresh").disabled, true, "总览读取处于忙碌态");
  release();
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
  assert.equal(host.calls.find(call => call.method === "snapshot.readBatch").phase, "background", "进行中的后台读取继续读完");
  assert.equal(shell.$("panel-title").textContent, "项目总览");
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 0 个来源，版本复用 40 个，批量核验 1 次，逐表核验 0 次。");
  assert.equal(count(host, "snapshot.open"), 1); assert.equal(count(host, "data.versions"), 1); assert.equal(count(host, "snapshot.release"), 1);
  assert.equal(count(host, "request.cancel"), 0, "上限内落定不取消");
  assert.equal(await waitFor(() => shell.readyEvents.length === 1), true, "前台启动也在预备落定后声明一次 readyToActivate（SDK 只发一次）");
  assert.deepEqual(queries(host), [], "项目 / 条款列表不在首屏读取");
  assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
});

test("半途打开（预备迟迟不落定）：正式读取只等有界时长（PREWARM_HANDOFF_MS），超时取消预备（request.cancel + 释放句柄）并自己完整读取；迟到的预备不复用", async t => {
  const host = prewarmHost();
  let release;
  host.hooks.beforeOpen = (info, index) => index === 1 ? new Promise(resolve => { release = () => resolve({ result: info }); }) : { result: info };
  const shell = mountShell(host);
  t.after(() => shell.close());
  assert.equal(await waitFor(() => count(host, "snapshot.open") === 1), true);
  shell.promote();
  const clickedAt = Date.now();
  assert.equal(await waitFor(overviewReady.bind(null, shell), 15000), true, "超时后正式读取自己完成");
  const waited = Date.now() - clickedAt;
  assert.ok(waited >= 2900 && waited < 15000, `等待有界（实际 ${waited}ms）`);
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。", "不复用未落定的预备");
  assert.equal(count(host, "snapshot.open"), 2, "预备的一次 + 正式的一次"); assert.equal(count(host, "data.versions"), 0, "首开完整读取不先探版本");
  assert.ok(count(host, "request.cancel") >= 1, "超时即取消进行中的预备请求");
  assert.equal(new Set(host.calls.filter(call => call.method === "request.cancel").map(call => call.params.requestId)).size, 1, "只取消预备那一个请求");
  assert.equal(await waitFor(() => shell.measures(PREWARM_INCOMPLETE_MEASURE).length === 1), true, "取消的预备落为未完成（宿主以 plugin_cancel_requested 结束原请求）");
  release();
  await flush(6);
  assert.equal(count(host, "snapshot.release"), 1, "只有正式读取的句柄；取消的预备从未产生句柄，迟到的应答被丢弃");
  await flush(6);
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。", "迟到的预备不改变已发布总览");
  assert.equal(shell.measures(PREWARM_MEASURE).length, 0, "取消的预备不留成功条目"); assert.equal(shell.measures(PREWARM_INCOMPLETE_MEASURE).length, 1);
  assert.equal(await waitFor(() => shell.readyEvents.length === 1), true, "取消的预备落定后，前台启动声明一次 readyToActivate");
  assert.deepEqual(queries(host), []); assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
});

test("预备后来源变化：用户打开时只重读变化的来源（一次只含该来源的快照），其余 39 个版本复用", async t => {
  const host = prewarmHost();
  const shell = mountShell(host);
  t.after(() => shell.close());
  await waitFor(() => count(host, "snapshot.release") === 1);
  host.bump("projects");
  shell.promote();
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
  assert.equal(shell.$("panel-title").textContent, "项目总览");
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 1 个来源，版本复用 39 个，批量核验 3 次，逐表核验 0 次。");
  assert.deepEqual(host.calls.filter(call => call.phase === "foreground" && call.method === "snapshot.open").map(call => call.params.sources.map(source => source.query.collection)), [["tbl_projects"]], "只快照变化的来源");
  assert.equal(shell.$("ov-revision-rows").querySelector("tr[data-entity='projects']").dataset.revision, "2");
  assert.equal(count(host, "snapshot.release"), 2); assert.equal(count(host, "data.versions", "foreground"), 2);
  assert.deepEqual(queries(host), []); assert.deepEqual(shell.pageErrors, []);
});

test("页面在后台隐藏：取消进行中的预备（request.cancel + 释放句柄），不再读取，也不再前台启动；不留成功条目", async t => {
  const host = prewarmHost();
  let release;
  host.hooks.beforeOpen = info => new Promise(resolve => { release = () => resolve({ result: info }); });
  const shell = mountShell(host);
  t.after(() => shell.close());
  await waitFor(() => count(host, "snapshot.open") === 1);
  shell.pagehide();
  await flush(3);
  const cancels = host.calls.filter(call => call.method === "request.cancel");
  assert.ok(cancels.length >= 1, "取消进行中的快照打开");
  assert.equal(new Set(cancels.map(call => call.params.requestId)).size, 1, "只取消那一个进行中的请求（SDK 中止 + 销毁可重复发同一个取消）");
  assert.equal(shell.measures(PREWARM_INCOMPLETE_MEASURE).length, 1, "取消的预备只留未完成条目");
  release(); await flush(6);
  assert.equal(count(host, "snapshot.release"), 0, "宿主取消了那次打开：没有句柄产生，迟到的应答被丢弃");
  assert.equal(count(host, "snapshot.readBatch"), 0, "取消后不再续读"); assert.equal(count(host, "data.versions"), 0); assert.equal(count(host, "model.read"), 1);
  shell.promote(); await flush(6);
  assert.equal(count(host, "storage.get"), 0, "表面已销毁：不再前台启动"); assert.equal(count(host, "data.describe"), 0);
  assert.equal(shell.measures(PREWARM_MEASURE).length, 0); assert.equal(shell.measures(PREWARM_INCOMPLETE_MEASURE).length, 1, "取消的预备只留未完成条目");
  assert.equal(shell.readyEvents.length, 0, "表面已销毁：不通知就绪");
  assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
});


test("前台页面关闭后，待处理的扩展字段目录不能恢复已卸载的选择器", async t => {
  const host = prewarmHost();
  const pending = Promise.withResolvers();
  const respond = host.respond;
  let describing = false;
  host.respond = (message, phase) => {
    if (message.method !== "data.describe") return respond(message, phase);
    describing = true;
    return pending.promise;
  };
  const shell = mountShell(host, { phase: "foreground" });
  t.after(() => shell.close());
  assert.ok(await waitFor(() => overviewReady(shell)));
  const picker = shell.$("ov-ext-picker"), state = shell.$("ov-ext-state");
  shell.click(shell.$("ov-ext-describe"));
  assert.ok(await waitFor(() => describing));
  shell.pagehide();
  pending.resolve({ result: { contract: "vibetable.plugin-data.v2", tables: [{ displayName: "合成项目", collection: "tbl_projects" }] } });
  await flush();
  assert.equal(picker.isConnected, false);
  assert.equal(picker.hidden, true);
  assert.equal(state.textContent, "");
  assert.deepEqual(shell.pageErrors, []);
});

test("新页面直接前台（早点击）：预热未完成时用户点击 → 宿主淘汰未就绪的隐藏帧（取消其预备）、新开可见帧并直接通告 foreground（这一帧从未观测过 background）→ 直接以项目总览落地并真实冷读，不再要求用户点第二次", async t => {
  const host = prewarmHost();
  // 隐藏帧：后台预备卡在 snapshot.open（snap-1）未落定——宿主不会收到 readyToActivate，用户点击时按契约淘汰它；之后的 snapshot.open（新帧正式读取）照常应答。
  host.hooks.beforeOpen = (info, index) => index === 1 ? new Promise(() => {}) : { result: info };
  const hidden = mountShell(host);
  t.after(() => hidden.close());
  assert.equal(await waitFor(() => count(host, "snapshot.open", "background") === 1), true, "隐藏帧的预备已发出但未落定");
  await flush(4);
  assert.equal(hidden.readyEvents.length, 0, "预备未落定：隐藏帧不声明就绪"); assert.equal(count(host, "storage.get"), 0);
  // 用户点击：宿主销毁隐藏帧（页面 pagehide → SDK 取消进行中的预备），新开可见帧并直接通告前台
  hidden.pagehide();
  assert.equal(await waitFor(() => count(host, "request.cancel") >= 1), true, "被淘汰的帧取消进行中的预备");
  assert.equal(await waitFor(() => hidden.measures(PREWARM_INCOMPLETE_MEASURE).length === 1), true, "取消的预备落为未完成");
  const visible = mountShell(host, { phase: "foreground" });
  t.after(() => visible.close());
  assert.equal(await waitFor(overviewReady.bind(null, visible)), true, "新帧直接完成总览正式读取");
  assert.deepEqual(visible.lifecycleEvents, ["foreground"], "新帧只收到前台通告，从未观测过 background");
  assert.equal(visible.$("panel-title").textContent, "项目总览", "直接以项目总览落地"); assert.equal(visible.navButton("overview").getAttribute("aria-pressed"), "true");
  assert.equal(visible.$("ov-read-details").textContent, "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。", "0 预备：实际冷读");
  assert.match(visible.$("ov-feedback").textContent, /第 1 次读取：40 个来源/);
  assert.equal(count(host, "context.read"), 2, "每一帧启动时都向宿主确认一次阶段（通告可能晚于订阅）");
  assert.deepEqual(host.calls.filter(call => call.method === "snapshot.open").map(call => call.phase), ["background", "foreground"], "隐藏帧那次（从未产生句柄）+ 新帧正式读取的一次");
  assert.equal(count(host, "snapshot.readBatch"), 1, "只有新帧读完快照"); assert.equal(count(host, "snapshot.release"), 1, "只有新帧的句柄");
  assert.equal(count(host, "data.versions"), 0, "首开完整读取不先探版本"); assert.equal(count(host, "data.describe"), 0, "连接诊断按需");
  assert.equal(count(host, "storage.get"), 1, "新帧前台启动一次"); assert.equal(count(host, "model.read"), 2, "隐藏帧预备一次 + 新帧管理器一次");
  assert.equal(visible.measures(PREWARM_MEASURE).length, 0); assert.equal(visible.measures(PREWARM_INCOMPLETE_MEASURE).length, 0, "新帧没有预备");
  assert.equal(await waitFor(() => visible.readyEvents.length === 1), true, "初始化落定后声明一次就绪");
  assert.equal(visible.readyEvents.length, 1, "不重复通知"); assert.equal(visible.readyEvents[0].phase, "foreground");
  assert.deepEqual(queries(host), [], "列表不在首屏读取");
  const listReads = observeListReads(host);
  visible.click(visible.navButton("projects"));
  assert.equal(await waitFor(() => listReads().length >= LIST_COLLECTIONS.length && visible.$("workspace").getAttribute("aria-busy") === "false"), true, "首次打开项目与合同页补读列表");
  assert.equal(visible.$("record-list").querySelectorAll("li").length, 2, "两条合成项目记录");
  assert.equal(count(host, "snapshot.open"), 4, "记录及条款各补读一份快照"); assert.equal(count(host, "snapshot.release"), 3);
  assert.deepEqual(listReads().sort(), LIST_COLLECTIONS.slice().sort());
  assert.deepEqual(host.violations, []); assert.deepEqual(visible.pageErrors, []); assert.deepEqual(hidden.pageErrors, []);
});

test("未经预热的前台（宿主从不通告阶段；context.read 回 foreground 或固定旧宿主 ff6300bf 没有 surfacePhase）：SDK 归一化为前台 → 直接以项目总览落地并真实冷读（0 预备）；列表留到首次打开“项目与合同”页；不通知 readyToActivate", async t => {
  // 固定旧宿主 ff6300bf 的真实形状：PluginSurfaceApi.cs 已支持 context.read（后端上下文 + locale / theme / density / hostVersion）但没有 surfacePhase，
  // 旧壳也从不发 lifecycleChanged；不预热的新宿主（context.read 回复 foreground、同样不通告）走同一条路。公开 SDK 无法区分，也不需要区分：用户就在前台。
  for (const [label, reply] of [
    ["context.read 回复 foreground", () => ({ result: { surfacePhase: "foreground" } })],
    ["固定旧宿主 ff6300bf：context.read 没有 surfacePhase", () => ({ result: { locale: "zh-CN", theme: "light", density: "comfortable", hostVersion: "0.5.8" } })],
  ]) {
    const host = prewarmHost();
    host.hooks.contextRead = reply;
    const shell = mountShell(host, { phase: null });
    t.after(() => shell.close());
    assert.equal(await waitFor(overviewReady.bind(null, shell)), true, label + "：确认前台后自动完成总览正式读取");
    const order = host.calls.map(call => call.method);
    assert.ok(order.indexOf("context.read") >= 0 && order.indexOf("context.read") < order.indexOf("storage.get"), label + "：先向宿主确认阶段再启动");
    assert.equal(shell.$("panel-title").textContent, "项目总览", label + "：直接以项目总览落地，无需用户再点一次");
    assert.equal(shell.navButton("overview").getAttribute("aria-pressed"), "true");
    assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。", label + "：0 预备 → 实际冷读");
    assert.match(shell.$("ov-feedback").textContent, /第 1 次读取：40 个来源/);
    assert.equal(count(host, "snapshot.open"), 1, label + "：只有正式读取的一个快照"); assert.equal(count(host, "snapshot.open", "foreground"), 1);
    assert.equal(count(host, "snapshot.release"), 1); assert.equal(count(host, "data.versions"), 0, label + "：首开完整读取不先探版本");
    assert.equal(count(host, "data.describe"), 0, label + "：首屏不读数据目录（连接诊断按需）");
    assert.equal(count(host, "storage.get"), 1, label + "：只启动一次");
    assert.equal(shell.measures(PREWARM_MEASURE).length, 0); assert.equal(shell.measures(PREWARM_INCOMPLETE_MEASURE).length, 0);
    assert.equal(shell.readyEvents.length, 0, label + "：宿主从未通告生命周期契约，SDK 不发 readyToActivate（无契约宿主会拒绝未知事件）");
    // 列表不在首屏读取；首次打开“项目与合同”页补读
    assert.deepEqual(queries(host), [], label + "：总览就绪时没有任何逐表 query");
    assert.equal(shell.$("record-list").children.length, 0, label + "：项目与合同页尚未读取");
    const listReads = observeListReads(host);
    shell.click(shell.navButton("projects"));
    assert.equal(await waitFor(() => listReads().length >= LIST_COLLECTIONS.length && shell.$("workspace").getAttribute("aria-busy") === "false"), true, label + "：首次打开项目与合同页补读列表");
    assert.deepEqual([...new Set(listReads())].sort(), LIST_COLLECTIONS.slice().sort(), label + "：只读记录实体 + 关系目标 + 条款事实 / 草稿 / 版本");
    assert.equal(listReads().length, LIST_COLLECTIONS.length, label + "：每个列表来源恰好读一次");
    // 页面切换：首次打开设置页才读一次连接诊断，切走再回来不重读；状态区不被改写；回到总览一次版本探针、来源未变不开新快照
    const statusBeforeSettings = shell.$("status").textContent;
    shell.click(shell.navButton("settings"));
    assert.equal(await waitFor(() => count(host, "data.describe") === 1 && shell.$("diagnostics").textContent.includes("✓ 数据目录")), true, label + "：打开设置页读取连接诊断");
    assert.equal(shell.$("status").textContent, statusBeforeSettings, label + "：按需诊断不改写状态区");
    shell.click(shell.navButton("overview")); await flush(4);
    shell.click(shell.navButton("settings")); await flush(4);
    assert.equal(count(host, "data.describe"), 1, label + "：切页不重读");
    assert.equal(count(host, "snapshot.open"), 3, label + "：来源未变不开新快照"); assert.equal(count(host, "data.versions"), 1, label + "：回到总览一次版本探针");
    assert.equal(shell.readyEvents.length, 0, label + "：读取后也不通知");
    assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
  }
});

test("whenForeground 失败（非缺能力）但宿主已通告后台：后台照常只做准备、不启动；预备落定后声明一次 readyToActivate；提升后进入总览并复用预备", async t => {
  const host = prewarmHost();
  host.hooks.contextRead = () => ({ error: { code: "plugin_timeout", message: "合成确认超时" } });
  const shell = mountShell(host);
  t.after(() => shell.close());
  assert.equal(await waitFor(() => count(host, "context.read") === 1), true);
  assert.equal(await waitFor(() => count(host, "snapshot.release") === 1), true, "阶段确认失败不影响后台准备");
  await flush(6);
  assert.equal(count(host, "storage.get"), 0, "后台不启动管理器"); assert.equal(count(host, "data.describe"), 0);
  assert.equal(shell.panel("dashboard").hidden, false);
  assert.equal(await waitFor(() => shell.readyEvents.length === 1), true, "预备落定后声明一次");
  assert.deepEqual(host.violations, [], "后台没有任何非准入调用");
  shell.promote();
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true, "预热帧提升后进入总览");
  assert.equal(shell.$("panel-title").textContent, "项目总览");
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 0 个来源，版本复用 40 个，批量核验 1 次，逐表核验 0 次。", "复用后台预备");
  assert.equal(count(host, "storage.get"), 1, "只启动一次");
  assert.equal(shell.readyEvents.length, 1, "SDK 幂等，不重复通知");
  assert.deepEqual(queries(host), []); assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
});

test("宿主未通告后台、阶段确认也失败：后台绝不执行前台初始化、不通知；之后宿主直接通告前台（未见后台通告、也没有预备）→ 以项目总览落地并真实冷读，不等用户再点", async t => {
  const host = prewarmHost();
  host.hooks.contextRead = () => ({ error: { code: "plugin_timeout", message: "合成确认超时" } });
  const shell = mountShell(host, { phase: "background", silent: true });
  t.after(() => shell.close());
  assert.equal(await waitFor(() => count(host, "context.read") === 1), true);
  await flush(8);
  assert.equal(count(host, "storage.get"), 0, "失败不在后台启动管理器"); assert.equal(count(host, "data.describe"), 0);
  assert.equal(shell.panel("dashboard").hidden, false); assert.equal(shell.measures(PREWARM_MEASURE).length, 0);
  assert.deepEqual(host.violations, [], "后台没有任何非准入调用");
  await flush(4);
  assert.equal(shell.readyEvents.length, 0, "应用已声明就绪，但宿主尚未通告生命周期契约：SDK 暂不发（无契约宿主会拒绝未知事件）");
  // 之后宿主明确通告前台：失败时没有猜相位，但通告本身就是证据——用户就在前台，直接以总览落地；这一帧没有预备，正式读取冷读
  shell.promote();
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true, "通告前台后自动完成总览正式读取");
  assert.equal(shell.$("panel-title").textContent, "项目总览"); assert.equal(shell.navButton("overview").getAttribute("aria-pressed"), "true");
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。", "未经预热按首开完整读取");
  assert.equal(count(host, "storage.get"), 1, "只启动一次");
  assert.equal(count(host, "snapshot.open"), 1, "只有正式读取的一个快照，不预读"); assert.equal(count(host, "data.versions"), 0, "首开完整读取不先探版本");
  assert.equal(shell.measures(PREWARM_MEASURE).length, 0); assert.equal(shell.measures(PREWARM_INCOMPLETE_MEASURE).length, 0);
  assert.equal(await waitFor(() => shell.readyEvents.length === 1), true, "通告契约后 SDK 发出恰好一次");
  assert.equal(shell.readyEvents.length, 1, "不重复通知");
  assert.deepEqual(queries(host), [], "列表不在首屏读取");
  assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
});

test("宿主缺能力（context.read → plugin_api_unsupported 的旧宿主）：立即手动启动（首屏仪表盘、初始化读完列表），不通知 readyToActivate，不在后台等待", async t => {
  const host = prewarmHost();
  const listReads = observeListReads(host);
  host.hooks.contextRead = () => ({ error: { code: "plugin_api_unsupported", message: "合成旧宿主" } });
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.equal(await waitFor(() => count(host, "model.read") === 1 && listReads().length >= LIST_COLLECTIONS.length), true, "缺能力 = 不预热的旧宿主，手动启动");
  assert.deepEqual([...new Set(listReads())].sort(), LIST_COLLECTIONS.slice().sort(), "旧宿主手动启动仍在初始化读完列表");
  assert.equal(shell.$("panel-title").textContent, "仪表盘"); assert.match(shell.$("ov-metrics-state").textContent, /^尚未读取/);
  assert.equal(shell.measures(PREWARM_MEASURE).length, 0); assert.equal(shell.readyEvents.length, 0, "缺能力 / 旧宿主不通知");
  shell.click(shell.navButton("overview"));
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。");
  assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
});

test("readyToActivate 时机：预备进行中不通知；落定后恰通知一次（成功或未成功都算——前台有冷读恢复）；之后提升为前台进入总览（成功则复用、未成功则冷读恢复）且不再通知", async t => {
  for (const [label, openError, measure] of [["预备成功", null, PREWARM_MEASURE], ["预备未成功（打开被拒）", { code: "plugin_read_denied", message: "合成撤权" }, PREWARM_INCOMPLETE_MEASURE]]) {
    const host = prewarmHost();
    let release;
    host.hooks.beforeOpen = (info, index) => index === 1 ? new Promise(resolve => { release = () => resolve(openError ? { error: openError } : { result: info }); }) : { result: info };
    const shell = mountShell(host);
    t.after(() => shell.close());
    assert.equal(await waitFor(() => count(host, "snapshot.open") === 1), true);
    await flush(6);
    assert.equal(shell.readyEvents.length, 0, label + "：预备进行中不通知");
    assert.equal(count(host, "storage.get"), 0, label + "：后台不启动");
    release();
    assert.equal(await waitFor(() => shell.readyEvents.length === 1), true, label + "：落定后通知一次");
    assert.equal(shell.measures(measure).length, 1, label + "：对应测量条目先于通知");
    assert.ok(shell.readyEvents[0].calls >= host.calls.length - 1, label + "：通知发生在预备的释放 / 失败之后");
    assert.equal(shell.readyEvents[0].phase, "background"); assert.equal(shell.readyEvents[0].at > 0, true);
    assert.equal(shell.measures(measure === PREWARM_MEASURE ? PREWARM_INCOMPLETE_MEASURE : PREWARM_MEASURE).length, 0);
    shell.promote(); await flush(8);
    assert.equal(shell.readyEvents.length, 1, label + "：SDK 幂等，提升为前台后不重复发");
    assert.equal(count(host, "storage.get"), 1, label + "：前台启动一次");
    assert.equal(await waitFor(overviewReady.bind(null, shell)), true, label + "：提升后项目总览给出正式读取");
    assert.equal(shell.$("panel-title").textContent, "项目总览", label + "：预热帧提升后以总览落地");
    assert.equal(shell.$("ov-read-details").textContent, openError ? "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。" : "read-1：完整读取 0 个来源，版本复用 40 个，批量核验 1 次，逐表核验 0 次。", label + "：复用或冷读恢复");
    assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
  }
});

test("无已绑定授权（模型未配置）的预热帧：后台不预备但落定后仍声明一次就绪；提升后留在仪表盘、状态区说明原因，不读数据目录；打开设置页才读连接诊断一次，切页不重读", async t => {
  const host = prewarmHost();
  host.hooks.model = { contract: "vibetable.plugin-model.v1", status: "unconfigured", bindings: {}, completed: 0, total: 250 };
  const shell = mountShell(host);
  t.after(() => shell.close());
  assert.equal(await waitFor(() => shell.measures(PREWARM_INCOMPLETE_MEASURE).length === 1 && shell.readyEvents.length === 1), true, "模型未配置：后台不开快照，只留未完成条目；落定后仍声明一次就绪（前台有手动启动路径）");
  assert.equal(shell.measures(PREWARM_MEASURE).length, 0); assert.equal(count(host, "snapshot.open"), 0);
  assert.equal(count(host, "storage.get"), 0, "后台不启动管理器"); assert.equal(count(host, "data.describe"), 0);
  assert.deepEqual(host.violations, []);
  shell.promote();
  assert.equal(await waitFor(() => count(host, "storage.get") === 1 && count(host, "model.read") === 2), true, "前台启动：恢复标识 → 模型各读一次");
  await flush(6);
  assert.equal(shell.$("panel-title").textContent, "仪表盘", "模型未配置不进总览");
  assert.match(shell.$("ov-metrics-state").textContent, /^尚未读取/, "没有正式读取");
  assert.equal(shell.$("status").textContent, "模型未配置，业务保存已禁用。请到设置完成模型配置。", "留在仪表盘时状态区说明原因");
  assert.equal(count(host, "data.describe"), 0, "就绪声明与首屏都不等数据目录");
  assert.equal(count(host, "snapshot.open"), 0); assert.equal(count(host, "data.versions"), 0);
  assert.equal(shell.readyEvents.length, 1, "SDK 幂等：前台启动后不重复通知");
  assert.match(shell.$("model-summary").textContent, /^未配置/, "设置页模型摘要是真实的未配置状态");
  // 用户打开设置页：连接诊断读一次、列表落定、状态区不被改写；切走再回来不重读
  shell.click(shell.navButton("settings"));
  assert.equal(await waitFor(() => count(host, "data.describe") === 1 && shell.$("diagnostics").textContent.includes("✓ 数据目录")), true, "打开设置页才读连接诊断");
  assert.match(shell.$("diagnostics").textContent, /授权 0 张表（仅含已授权目录）/);
  assert.equal(shell.$("status").textContent, "模型未配置，业务保存已禁用。请到设置完成模型配置。", "按需诊断不改写状态区的指引");
  shell.click(shell.navButton("dashboard")); await flush(4);
  shell.click(shell.navButton("settings")); await flush(4);
  assert.equal(count(host, "data.describe"), 1, "切页不重读数据目录");
  assert.equal(shell.$("diagnostics").textContent.includes("✓ 数据目录"), true, "诊断列表保留");
  assert.equal(shell.readyEvents.length, 1);
  assert.deepEqual(shell.pageErrors, []); assert.deepEqual(host.violations, []);
});

// ── 总览下钻（“去办理”）首次进入“项目与合同”：openOverviewEntry 不经 openProjects，但任一入口首次进入都必须补全缺失侧 ──
/** 下钻用合成来源：一个已记验收日期但缺依据的包件（→ 依据缺失提醒，来源实体 packages 可编辑 → 记录侧定位目标行），
 *  以及一条来源为普通条款阶段的跟进案件（standard_stages 不可编辑 → 只按案件包件选中条款侧）；条款版本 / 阶段行让来源归属可解析。 */
function drilldownHost() {
  const host = prewarmHost();
  host.rows.set("packages", [{ id: "pkg-synthetic-1", values: { code: "PK-1", name: "合成包件", project: "proj-synthetic-1", acceptance_date: "2026-01-15", acceptance_evidence: null,
    audit_date: null, audit_evidence: null, explicit_start_date: null, explicit_start_evidence: null, delivery_date: null } }]);
  host.rows.set("standard_terms", [{ id: "terms-synthetic-1", values: { package: "pkg-synthetic-1", currency: "CNY", base_amount: "100000", warranty_duration_value: "12", warranty_duration_unit: "month", warranty_start_rule: "acceptance" } }]);
  host.rows.set("standard_stages", [{ id: "stage-synthetic-1", values: { terms: "terms-synthetic-1", name: "prepayment", ratio: "0.1", trigger: "signing", due_days: "30", bank_guarantee: false, trigger_note: null } }]);
  host.rows.set("followup_cases", [{ id: "case-synthetic-1", values: { case_key: "stage_pending:standard_stages:stage-synthetic-1", category: "stage_pending", severity: "warning", status: "open",
    title: "阶段到期待确认", assignee: "合成经办丁", source_entity: "standard_stages", source_id: "stage-synthetic-1", outcome: null, result_entity: null, result_id: null,
    due_date: null, opened_date: "2026-01-20", closed_date: null, project: "proj-synthetic-1", package: "pkg-synthetic-1" } }]);
  return host;
}
const issueLocate = shell => shell.doc.querySelector("#ov-issue-list li[data-case-key='evidence_missing:packages:pkg-synthetic-1:acceptance'] button[data-ov-action='locate']");
const caseLocate = shell => shell.doc.querySelector("#ov-case-list tr[data-case='case-synthetic-1'] button[data-ov-action='locate']");

// 同一条纠偏记录可能在总览读取与目标页面重新读取之间发生变更。
// 即使单头未动，也要依据目标页实际读到的包件、交付行重新核对归属。
for (const [entity, id, panel, field, shown] of [
  ["packages", "pkg1", "projects", "field-name", "包件一"],
  ["delivery_documents", "dlv1", "delivery", "document-detail", "DLV-1"],
  ["invoice_requests", "r1", "invoicing", "invoice-detail", "R1"],
]) {
  const scenarios = ["原记录", "同号已变更"];
  if (entity !== "packages") scenarios.push("案件包件已改挂", "另一包件变更");
  if (entity === "delivery_documents") scenarios.push("草稿单头未改但交付行已换项目");
  for (const scenario of scenarios) test("案件纠偏定位 " + entity + " " + scenario, async t => {
    const changed = scenario !== "原记录" && scenario !== "另一包件变更";
    const host = prewarmHost(), data = overviewFacts();
    if (entity === "delivery_documents") data.delivery_documents.find(row => row.id === id).values.phase = "delivery_draft";
    data.followup_cases = [{ id: "done", values: {
      case_key: "manual:done", category: "manual", severity: "warning", status: "closed",
      project: "proj1", package: "pkg1", source_entity: "packages", source_id: "pkg1",
      title: "复核交接", assignee: "合成交接岗", opened_date: "2026-02-01", due_date: "2026-02-17",
      closed_date: "2026-02-14", outcome: "已复核", result_entity: entity, result_id: id,
    } }];
    for (const [key, rows] of Object.entries(data)) host.rows.set(key, rows);
    const shell = mountShell(host, { phase: null });
    t.after(() => shell.close());
    assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
    const control = shell.doc.querySelector("#ov-case-list [data-case='done'] [data-ov-action='result']");
    assert.ok(control && !control.hidden && !control.disabled);
    const respond = host.respond;
    let seen = false;
    let touched;
    if (scenario === "案件包件已改挂" || scenario === "另一包件变更") {
      const pkg = host.rows.get("packages").find(item => item.id === (changed ? "pkg1" : "pkg2"));
      if (changed) pkg.values.project = "proj2";
      else pkg.values.name = "无关包件新名称";
      touched = ["packages", pkg.id];
    } else if (scenario === "草稿单头未改但交付行已换项目") {
      const line = host.rows.get("delivery_lines").find(row => row.values.document === id);
      Object.assign(line.values, { project: "proj2", package: "pkg2", material: "mat2" });
      touched = ["delivery_lines", line.id];
    } else if (changed) {
      const row = host.rows.get(entity).find(item => item.id === id);
      if (entity === "packages") row.values.name = "改挂后的新内容";
      else if (entity === "invoice_requests") row.values.customer_code = "更正后客户";
      else row.values.note = "更正后备注";
      touched = [entity, id];
    }
    if (touched) host.bump(touched[0]);
    host.respond = (message, phase) => {
      const reply = respond(message, phase);
      for (const part of reply.result?.chunks ?? []) {
        if (part.collection === "tbl_" + entity && part.rowGuards[id]) seen = true;
        if (touched && part.collection === "tbl_" + touched[0]) part.rowGuards[touched[1]] = "opaque-changed";
      }
      return reply;
    };
    shell.click(control);
    assert.equal(await waitFor(() => !shell.panel(panel).hidden && shell.$("workspace").getAttribute("aria-busy") === "false"), true);
    assert.ok(seen, "目标页必须重新读取原表");
    const text = shell.$(field)?.value ?? shell.$(field)?.textContent ?? "";
    const error = shell.$("error").textContent;
    if (changed) {
      assert.match(error, /纠偏.*变化.*重新读取总览/);
      assert.ok(!text.includes(shown) && !text.includes("改挂后的新内容"), "不能替用户选中新版记录");
    } else {
      assert.equal(error, "");
      assert.ok(text.includes(shown), text);
    }
    assert.equal(host.calls.some(call => call.method.startsWith("transaction.")), false);
  });
}

for (const [panel, entity, id, field, shown] of [
  ["invoicing", "invoice_requests", "r1", "invoice-detail", "R1"],
  ["delivery", "delivery_documents", "dlv1", "delivery-package", "pkg1"],
  ["planning", "obligations", "obl1", "planning-package", "pkg1"],
]) {
  for (const change of panel === "invoicing" ? ["改挂", "同号更正"] : ["改挂"]) {
    test("案件热页再次定位 " + panel + " " + change, async t => {
      const host = prewarmHost(), data = overviewFacts();
      const source = panel === "planning";
      data.followup_cases = [{ id: "again", values: {
        case_key: "manual:again", category: "manual", severity: "warning", status: "closed",
        project: "proj1", package: "pkg1", source_entity: source ? entity : "packages", source_id: source ? id : "pkg1",
        title: "复核交接", assignee: "合成交接岗", opened_date: "2026-02-01", due_date: "2026-02-17",
        closed_date: "2026-02-14", outcome: "已复核", result_entity: source ? null : entity, result_id: source ? null : id,
      } }];
      for (const [key, rows] of Object.entries(data)) host.rows.set(key, rows);
      const shell = mountShell(host, { phase: null });
      t.after(() => shell.close());
      const open = async () => {
        assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
        const control = shell.doc.querySelector("#ov-case-list [data-case='again'] [data-ov-action='" + (source ? "locate" : "result") + "']");
        assert.ok(control && !control.hidden && !control.disabled);
        shell.click(control);
        assert.equal(await waitFor(() => !shell.panel(panel).hidden && shell.$("workspace").getAttribute("aria-busy") === "false"), true);
      };
      const selected = () => shell.$(field).value ?? shell.$(field).textContent;
      await open();
      assert.equal(shell.$("error").textContent, "");
      assert.ok(selected().includes(shown));
      shell.click(shell.navButton("overview"));
      assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
      const moved = change === "改挂";
      const table = moved ? "packages" : entity, key = moved ? "pkg1" : id;
      Object.assign(host.rows.get(table).find(row => row.id === key).values, moved ? { project: "proj2" } : { customer_code: "更正客户" });
      host.bump(table);
      const respond = host.respond;
      host.respond = (message, phase) => {
        const reply = respond(message, phase);
        for (const part of reply.result?.chunks ?? [])
          if (part.collection === "tbl_" + table && part.rowGuards[key]) part.rowGuards[key] = "opaque-changed";
        return reply;
      };
      await open();
      assert.match(shell.$("error").textContent, /归属.*重新读取总览/);
      assert.equal(selected(), "", "不得恢复上次已选的申请或包件");
      assert.equal(host.calls.some(call => call.method.startsWith("transaction.")), false);
    });
  }
}

for (const scenario of ["原本未分配", "转到另一个项目", "原归属丢失", "未分配纠偏"]) {
  test("案件未分配申请 " + scenario, async t => {
    const host = prewarmHost(), data = overviewFacts();
    const request = data.invoice_requests.find(row => row.id === "r1");
    const unassigned = { project: null, package: null, agreement: null };
    if (scenario !== "原归属丢失") Object.assign(request.values, unassigned);
    data.followup_cases = [{ id: "assignment", values: {
      case_key: "manual:assignment", category: "manual", severity: "warning", status: "closed",
      project: "proj1", package: "pkg1", source_entity: "invoice_requests", source_id: request.id,
      title: "核对申请", assignee: "合成交接岗", opened_date: "2026-02-01", due_date: "2026-02-17",
      closed_date: "2026-02-14", outcome: "已复核", result_entity: "invoice_requests", result_id: request.id,
    } }];
    for (const [key, rows] of Object.entries(data)) host.rows.set(key, rows);
    const shell = mountShell(host, { phase: null });
    t.after(() => shell.close());
    assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
    const row = shell.doc.querySelector("#ov-case-list [data-case='assignment']");
    if (scenario === "未分配纠偏") {
      assert.equal(row.querySelector("[data-ov-action='result']").hidden, true);
      return;
    }
    const control = row.querySelector("[data-ov-action='locate']");
    assert.ok(control && !control.hidden && !control.disabled);
    if (scenario !== "原本未分配") {
      Object.assign(request.values, scenario === "原归属丢失" ? unassigned : { project: "proj2", package: "pkg2" });
      host.bump("invoice_requests");
    }
    shell.click(control);
    assert.equal(await waitFor(() => !shell.panel("invoicing").hidden && shell.$("workspace").getAttribute("aria-busy") === "false"), true);
    if (scenario === "原本未分配") {
      assert.equal(shell.$("error").textContent, "");
      assert.match(shell.$("invoice-detail").textContent, /R1/);
    } else {
      assert.match(shell.$("error").textContent, /案件来源.*归属.*重新读取总览/);
      assert.equal(shell.$("invoice-detail").textContent, "");
    }
    assert.equal(host.calls.some(call => call.method.startsWith("transaction.")), false);
  });
}

for (const origin of ["案件详情", "已跟进提醒", "条款阶段"]) {
  for (const moved of [false, true]) test("案件来源办理 " + origin + (moved ? " 跨页改挂" : " 同项目改名"), async t => {
    const stage = origin === "条款阶段";
    const host = drilldownHost();
    const pkg = host.rows.get("packages")[0];
    if (!stage) Object.assign(host.rows.get("followup_cases")[0].values, {
      case_key: "evidence_missing:packages:pkg-synthetic-1:acceptance", category: "evidence_missing",
      source_entity: "packages", source_id: pkg.id,
    });
    const shell = mountShell(host, { phase: null });
    t.after(() => shell.close());
    assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
    if (origin === "案件详情") shell.click(shell.doc.querySelector("#ov-case-list [data-ov-action='case']"));
    const control = stage ? caseLocate(shell) : origin === "案件详情"
      ? shell.doc.querySelector("#ov-case-detail [data-ov-action='locate']") : issueLocate(shell);
    assert.ok(control && !control.hidden && !control.disabled);
    pkg.values.name = "跨页改名";
    if (moved) pkg.values.project = "proj-synthetic-2";
    host.bump("packages");
    const respond = host.respond;
    host.respond = (message, phase) => {
      const reply = respond(message, phase);
      for (const part of reply.result?.chunks ?? [])
        if (part.collection === "tbl_packages" && part.rowGuards[pkg.id]) part.rowGuards[pkg.id] = "opaque-changed";
      return reply;
    };
    shell.click(control);
    assert.equal(await waitFor(() => settled(shell)), true);
    const error = shell.$("error").textContent;
    const selected = stage ? shell.$("terms-package").value === pkg.id : shell.$("field-name")?.value === pkg.values.name;
    if (moved) assert.match(error, /来源.*归属.*重新读取总览/);
    else assert.equal(error, "");
    assert.equal(selected, !moved);
    assert.equal(host.calls.some(call => call.method.startsWith("transaction.")), false);
  });
}

const settled = shell => shell.$("panel-title").textContent === "项目与合同" && shell.$("workspace").getAttribute("aria-busy") === "false";
const optionValues = select => [...select.options].map(option => option.value);

test("首次下钻补读条款前包件被改名，记录、编辑框和条款显示同一新版本", async t => {
  const host = drilldownHost();
  const respond = host.respond;
  let renamed = false;
  host.respond = (message, phase) => {
    if (!renamed && message.method === "data.versions" && message.params.sources.some(source => source.collection === "tbl_terms_drafts")) {
      host.rows.get("packages")[0].values.name = "改名后的包件";
      host.bump("packages");
      renamed = true;
    }
    return respond(message, phase);
  };
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
  shell.click(issueLocate(shell));
  assert.equal(await waitFor(() => settled(shell) && shell.$("terms-package").options.length > 1), true);
  assert.equal(renamed, true);
  assert.equal(shell.$("field-name").value, "改名后的包件");
  assert.equal(shell.$("record-list").querySelector("button").textContent, "PK-1 · 改名后的包件");
  assert.match(shell.$("terms-package").textContent, /PK-1 · 改名后的包件/);
  assert.match(shell.$("terms-version").textContent, /PK-1 · 改名后的包件/);
  assert.equal(shell.$("error").textContent, "");
  assert.deepEqual(shell.pageErrors, []);
});

test("总览下钻首次进入“项目与合同”（未预热前台，列表懒加载）：来源为可编辑实体（包件依据缺失）→ 记录侧读取并定位目标包件，同时补读尚未加载的条款侧；目标行选中是本次 act 的最终状态；之后从导航进入不重读", async t => {
  const host = drilldownHost();
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true, "总览正式读取完成");
  assert.deepEqual(queries(host), [], "下钻前没有任何逐表 query");
  assert.equal(shell.$("record-list").children.length, 0); assert.equal(shell.$("terms-package").options.length, 0);
  const locate = issueLocate(shell);
  assert.ok(locate, "缺少包件依据缺失提醒的去办理按钮");
  assert.equal(locate.dataset.ovSection, "projects"); assert.equal(locate.textContent, "去办理：项目与合同"); assert.equal(locate.disabled, false);
  const listReads = observeListReads(host);
  shell.click(locate);
  assert.equal(await waitFor(() => settled(shell) && shell.$("record-list").querySelectorAll("button").length === 1 && shell.$("terms-package").options.length >= 2), true, "下钻后记录侧与条款侧都已读取");
  // 目标行：记录侧定位到来源包件（不是新建表单），字段来自该行
  assert.equal(shell.$("entity-select").value, "packages");
  assert.equal(shell.$("record-heading").textContent, "查看 / 编辑包件");
  assert.equal(shell.$("record-list").querySelector("button").textContent, "PK-1 · 合成包件");
  assert.equal(shell.$("field-code").value, "PK-1"); assert.equal(shell.$("field-name").value, "合成包件"); assert.equal(shell.$("field-acceptance_date").value, "2026-01-15");
  assert.equal(shell.$("status").textContent, "验收日期已记录（2026-01-15）但缺少依据", "下钻原因进入状态区");
  assert.equal(shell.$("error").textContent, "");
  // 缺失侧：条款控件齐备（包件 / 依据合同 / 草稿 / 具体版本候选都已读取），不再是空控件
  assert.ok(optionValues(shell.$("terms-package")).includes("pkg-synthetic-1"), "条款包件候选含来源包件");
  assert.ok(optionValues(shell.$("terms-version")).includes("standard_terms:terms-synthetic-1"), "条款版本候选已读");
  assert.equal(shell.$("terms-draft").options[0].textContent, "新草稿");
  // 包件和合同关系同读，条款侧先核对版本，再只补读其余来源。
  const order = listReads();
  assert.deepEqual(order.slice(0, 4), ["tbl_packages", "tbl_projects", "tbl_package_agreement_bindings", "tbl_agreements"], "先读取完整的包件详情");
  assert.deepEqual(order.slice(4), ["tbl_terms_drafts", "tbl_standard_terms", "tbl_special_terms"], "复用已核验的包件和合同，未加载的条款侧只补读差集");
  assert.equal(count(host, "data.versions"), 2, "条款部分复用时完整核验前后版本");
  for (const collection of ["tbl_packages", "tbl_terms_drafts", "tbl_agreements", "tbl_standard_terms", "tbl_special_terms"]) assert.equal(order.filter(item => item === collection).length, 1, collection + " 恰好读一次");
  // 之后从导航进入：两侧已加载不重读；回到总览一次版本探针、来源未变不开新快照
  shell.click(shell.navButton("overview")); await flush(4);
  assert.equal(count(host, "data.versions"), 3); assert.equal(count(host, "snapshot.open"), 3); assert.equal(count(host, "snapshot.release"), 3);
  shell.click(shell.navButton("projects"));
  assert.equal(await waitFor(() => settled(shell)), true);
  assert.deepEqual(listReads(), order, "已加载的列表不再重读");
  assert.equal(shell.$("field-code").value, "PK-1", "已打开的目标包件保留");
  assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
});

test("总览下钻首次进入“项目与合同”：来源为不可编辑实体（条款阶段案件，带包件）→ 条款侧读取并选中目标包件，同时补读尚未加载的记录侧；包件选择不被记录侧读取冲掉；之后从导航进入不重读", async t => {
  const host = drilldownHost();
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true, "总览正式读取完成");
  assert.deepEqual(queries(host), [], "下钻前没有任何逐表 query");
  const locate = caseLocate(shell);
  assert.ok(locate, "缺少案件的去办理按钮"); assert.equal(locate.hidden, false);
  assert.equal(locate.dataset.ovSection, "projects"); assert.equal(locate.textContent, "去办理：项目与合同"); assert.equal(locate.disabled, false);
  const listReads = observeListReads(host);
  shell.click(locate);
  assert.equal(await waitFor(() => settled(shell) && shell.$("terms-package").options.length >= 2 && shell.$("record-list").querySelectorAll("button").length === 2), true, "下钻后条款侧与记录侧都已读取");
  // 目标：条款侧选中案件包件（不是“请选择”）
  assert.equal(shell.$("terms-package").value, "pkg-synthetic-1");
  assert.ok(optionValues(shell.$("terms-version")).includes("standard_terms:terms-synthetic-1"), "条款版本候选已读");
  assert.equal(shell.$("status").textContent, "阶段到期待确认", "下钻原因进入状态区");
  assert.equal(shell.$("error").textContent, "");
  // 缺失侧：记录列表与新建表单齐备，不再是空列表 / 无字段
  assert.equal(shell.$("entity-select").value, "projects");
  assert.deepEqual([...shell.$("record-list").querySelectorAll("button")].map(button => button.textContent), ["PRE-1 · 预热合成项目", "PRE-2 · 第二个合成项目"]);
  assert.equal(shell.$("record-heading").textContent, "新建项目"); assert.ok(shell.$("field-code"), "记录表单字段已渲染");
  // 读取顺序与数量与首次从导航打开“项目与合同”页完全一致（记录实体 + 关系目标 → 条款草稿 / 事实 / 版本），每个来源恰好一次；包件选择在条款候选重建之后设置
  assert.deepEqual([...new Set(listReads())].sort(), LIST_COLLECTIONS.slice().sort());
  assert.equal(listReads().length, LIST_COLLECTIONS.length, "每个列表来源恰好读一次");
  assert.equal(listReads().at(-1), "tbl_special_terms", "条款侧读完才设置包件选择，记录侧读取在其之前");
  // 之后从导航进入：两侧已加载不重读，包件选择保留
  shell.click(shell.navButton("overview")); await flush(4);
  shell.click(shell.navButton("projects"));
  assert.equal(await waitFor(() => settled(shell)), true);
  assert.equal(listReads().length, LIST_COLLECTIONS.length, "已加载的列表不再重读");
  assert.equal(shell.$("terms-package").value, "pkg-synthetic-1", "包件选择保留");
  assert.deepEqual(host.violations, []); assert.deepEqual(shell.pageErrors, []);
});

test("办理条款案件仅允许保留同包件的已存草稿，跨包件时清除身份和数值", async t => {
  for (const same of [true, false]) {
    const host = drilldownHost();
    host.rows.get("packages").push({ id: "pkg-old", values: { code: "OLD", name: "另一包件", project: "proj-synthetic-1" } });
    host.rows.set("terms_drafts", [{ id: "draft-saved", values: {
      package: same ? "pkg-synthetic-1" : "pkg-old", kind: "standard", note: "原草稿", b1: "234", r1: "0.2",
    } }]);
    const shell = mountShell(host, { phase: null });
    t.after(() => shell.close());
    assert.equal(await waitFor(() => overviewReady(shell)), true);
    shell.click(shell.navButton("projects"));
    assert.equal(await waitFor(() => settled(shell) && shell.$("terms-draft").options.length === 2), true);
    shell.$("terms-draft").value = "draft-saved";
    shell.$("terms-draft").dispatchEvent(new shell.doc.defaultView.Event("change", { bubbles: true }));
    assert.equal(await waitFor(() => settled(shell) && shell.$("terms-note").value === "原草稿"), true);
    shell.click(shell.navButton("overview"));
    assert.equal(await waitFor(() => overviewReady(shell)), true);
    shell.click(caseLocate(shell));
    assert.equal(await waitFor(() => settled(shell) && shell.$("terms-package").value === "pkg-synthetic-1"), true);
    assert.equal(shell.$("terms-draft").value, same ? "draft-saved" : "");
    assert.equal(shell.$("terms-note").value, same ? "原草稿" : "");
    assert.equal(shell.$("terms-common-base").value, same ? "234" : "");
    assert.equal(shell.$("terms-r1").value, same ? "0.2" : "");
    assert.equal(shell.$("terms-confirm").disabled, true);
  }
});

test("去办理定位跨页包件，再次定位时清除遮挡目标的旧搜索词", async t => {
  const host = drilldownHost();
  const packages = host.rows.get("packages");
  packages.unshift(...Array.from({ length: 53 }, (_, index) => ({
    id: "other-" + index, values: { ...packages[0].values, code: "OTHER-" + index, acceptance_date: null },
  })));
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.ok(await waitFor(() => overviewReady(shell)));
  const locate = async () => {
    shell.click(issueLocate(shell));
    assert.ok(await waitFor(() => settled(shell) && shell.$("field-code")?.value === "PK-1"));
    assert.equal(shell.$("record-search").value, "");
    assert.match(shell.$("record-pages").textContent, /51–54 \/ 54/);
    assert.equal(shell.$("record-list").querySelector('[aria-current="true"]')?.dataset.record, "pkg-synthetic-1");
  };
  await locate();
  const search = shell.$("record-search");
  search.value = "OTHER-";
  search.dispatchEvent(new shell.doc.defaultView.Event("input", { bubbles: true }));
  assert.equal(shell.$("record-list").querySelector('[aria-current="true"]'), null);
  shell.click(shell.navButton("overview")); await flush(4);
  await locate();
  assert.deepEqual(host.violations, []);
  assert.deepEqual(shell.pageErrors, []);
});

test("补读条款时已选包件缺失编号，保留整份原列表、详情与条款", async t => {
  const host = drilldownHost();
  host.rows.set("terms_drafts", [{ id: "stored", values: { package: "pkg-synthetic-1", kind: "standard", note: "新备注" } }]);
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.ok(await waitFor(() => overviewReady(shell)));
  shell.click(issueLocate(shell));
  assert.ok(await waitFor(() => settled(shell) && shell.$("field-code")?.value === "PK-1"));
  host.rows.get("packages")[0].values.code = null;
  host.bump("packages");
  const drafts = shell.$("terms-draft");
  drafts.value = "stored";
  drafts.dispatchEvent(new shell.doc.defaultView.Event("change", { bubbles: true }));
  assert.ok(await waitFor(() => settled(shell) && shell.$("error").textContent !== ""));
  assert.match(shell.$("error").textContent, /code|编号/);
  assert.equal(shell.$("record-list").querySelector("button").textContent, "PK-1 · 合成包件");
  assert.equal(shell.$("field-code").value, "PK-1");
  assert.match(shell.$("terms-package").textContent, /PK-1 · 合成包件/);
  assert.equal(drafts.value, "");
  assert.equal(shell.$("terms-note").value, "");
  assert.deepEqual(shell.pageErrors, []);
});

for (const dirty of ["record", "terms", "both"]) test("关联资料变更时保护编辑，明确丢弃才能替换 " + dirty, async t => {
  const host = drilldownHost();
  host.rows.set("terms_drafts", [{ id: "next-draft", values: { package: "pkg-synthetic-1", kind: "standard", note: "另一个草稿" } }]);
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.ok(await waitFor(() => overviewReady(shell)));
  shell.click(issueLocate(shell));
  assert.ok(await waitFor(() => settled(shell) && shell.$("field-name")?.value === "合成包件"));
  const enter = (id, value, type = "input") => {
    const field = shell.$(id);
    assert.equal(field.disabled, false);
    field.value = value;
    field.dispatchEvent(new shell.doc.defaultView.Event(type, { bubbles: true }));
  };
  if (dirty !== "terms") enter("field-name", "在编包件");
  if (dirty !== "record") enter("terms-note", "编辑中的条款");
  host.rows.get("packages")[0].values.name = "另一窗口的包件";
  host.bump("packages");
  if (dirty !== "both") {
    if (dirty === "record") enter("terms-draft", "next-draft", "change");
    else enter("entity-select", "agreements", "change");
    assert.ok(await waitFor(() => settled(shell) && shell.$("error").textContent.includes("输入已保留")));
    assert.equal(shell.$("entity-select").value, "packages");
    assert.equal(shell.$("terms-draft").value, "");
    assert.doesNotMatch(shell.$("record-list").textContent + shell.$("terms-package").textContent, /另一窗口的包件/);
  }
  shell.click(shell.navButton("settings"));
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.panel("settings").hidden, false);
  shell.click(shell.navButton("projects")); await flush(4);
  assert.equal(shell.panel("projects").hidden, false);
  if (dirty !== "terms") assert.equal(shell.$("field-name").value, "在编包件");
  if (dirty !== "record") assert.equal(shell.$("terms-note").value, "编辑中的条款");
  shell.click(shell.navButton("reports"));
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-confirm"));
  assert.ok(await waitFor(() => !shell.panel("reports").hidden && shell.$("leave").hidden), "明确丢弃后不被旧编辑锁住导航");
  assert.deepEqual(shell.pageErrors, []);
  assert.equal(host.calls.some(call => call.method === "transaction.preview" || call.method === "transaction.submit"), false);
});

for (const target of ["record", "terms"]) test("已加载两侧后" + (target === "record" ? "下钻包件时更新条款候选" : "下钻条款案件时同步已打开的包件"), async t => {
  const host = drilldownHost();
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.ok(await waitFor(() => overviewReady(shell)));
  shell.click(issueLocate(shell));
  assert.ok(await waitFor(() => settled(shell) && shell.$("field-name")?.value === "合成包件"));
  assert.equal(shell.$("terms-package").options[1].textContent, "PK-1 · 合成包件");
  host.rows.get("packages")[0].values.name = "并发改名";
  host.bump("packages");
  shell.click(shell.navButton("overview"));
  assert.ok(await waitFor(() => overviewReady(shell)));
  const reads = observeListReads(host);
  shell.click(target === "record" ? issueLocate(shell) : caseLocate(shell));
  assert.ok(await waitFor(() => settled(shell)));
  assert.equal(shell.$("error").textContent, "");
  assert.equal(shell.$("field-name").value, "并发改名");
  assert.equal(shell.$("record-list").querySelector("button").textContent, "PK-1 · 并发改名");
  assert.equal(shell.$("terms-package").options[1].textContent, "PK-1 · 并发改名");
  assert.match(shell.$("terms-version").textContent, /PK-1 · 并发改名/);
  if (target === "terms") assert.equal(shell.$("terms-package").value, "pkg-synthetic-1");
  const requested = target === "record"
    ? ["tbl_packages", "tbl_projects", "tbl_package_agreement_bindings", "tbl_agreements"]
    : ["tbl_terms_drafts", "tbl_packages", "tbl_agreements", "tbl_standard_terms", "tbl_special_terms"];
  assert.deepEqual(reads(), requested, "再次定位只取目标侧，不重复读另一侧未变的资料");
  assert.deepEqual(shell.pageErrors, []);
});

test("两侧已由导航加载后下钻不全量重读：来源为可编辑实体 → 只重读记录实体及其依赖，条款侧一个来源都不重读；来源为条款阶段案件 → 只重读条款侧，已打开的记录表单与类别不动", async t => {
  const host = drilldownHost();
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true, "总览正式读取完成");
  const listReads = observeListReads(host);
  shell.click(shell.navButton("projects"));
  assert.equal(await waitFor(() => listReads().length >= LIST_COLLECTIONS.length && settled(shell)), true, "导航首次进入读两侧");
  assert.equal(listReads().length, LIST_COLLECTIONS.length);
  shell.click(shell.navButton("overview")); await flush(4);
  const first = listReads().length;
  shell.click(issueLocate(shell));
  assert.equal(await waitFor(() => settled(shell) && shell.$("entity-select").value === "packages"), true, "定位到来源包件");
  assert.deepEqual(listReads().slice(first), ["tbl_packages", "tbl_projects", "tbl_package_agreement_bindings", "tbl_agreements"], "只重读记录实体、关系目标与目标包件的依赖");
  assert.equal(shell.$("field-code").value, "PK-1", "目标包件已打开");
  assert.ok(optionValues(shell.$("terms-version")).includes("standard_terms:terms-synthetic-1"), "条款候选保留（条款侧未重读）");
  shell.click(shell.navButton("overview")); await flush(4);
  const beforeTerms = listReads().length;
  shell.click(caseLocate(shell));
  assert.equal(await waitFor(() => settled(shell) && shell.$("terms-package").value === "pkg-synthetic-1"), true, "条款侧选中案件包件");
  assert.deepEqual(listReads().slice(beforeTerms), ["tbl_terms_drafts", "tbl_packages", "tbl_agreements", "tbl_standard_terms", "tbl_special_terms"], "只重读条款侧");
  assert.equal(shell.$("entity-select").value, "packages", "记录侧类别不动");
  assert.equal(shell.$("record-list").querySelectorAll("button").length, 1); assert.equal(shell.$("field-code").value, "PK-1", "已打开的记录表单不被条款侧读取冲掉");
  assert.equal(shell.$("error").textContent, "");
});

test("首份资料读取失败时禁用新建，恢复后再生成完整表单", async t => {
  const host = drilldownHost();
  let deny = false;
  const respond = host.respond;
  host.respond = (message, phase) => deny && message.method === "snapshot.open" && message.params.sources.some(source => source.query.collection === "tbl_parties")
    ? { error: { code: "plugin_read_denied", message: "合成客户资料读取被拒绝" } } : respond(message, phase);
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true);
  deny = true;
  shell.click(shell.navButton("projects"));
  assert.equal(await waitFor(() => settled(shell) && shell.$("error").textContent.includes("客户资料读取被拒绝")), true);
  assert.equal(shell.$("record-new").disabled, true);
  shell.click(shell.$("record-new")); await flush(3);
  assert.equal(shell.$("record-fields").children.length, 0);
  assert.match(shell.$("error").textContent, /客户资料读取被拒绝/);
  deny = false;
  shell.click(shell.$("records-refresh"));
  assert.equal(await waitFor(() => settled(shell) && !!shell.$("field-customer")), true);
  assert.equal(shell.$("record-new").disabled, false);
  assert.equal(shell.$("error").textContent, "");
  assert.deepEqual(shell.pageErrors, []);
});

for (const renamed of [false, true]) test("下钻补读缺失侧失败后重新进入，" + (renamed ? "变更的包件与条款同步更新" : "未变的资料不重读"), async t => {
  const host = drilldownHost();
  let denyDrafts = false;
  const respond = host.respond;
  host.respond = (message, phase) => denyDrafts && message.method === "snapshot.open" && message.params.sources.some(source => source.query.collection === "tbl_terms_drafts")
    ? { error: { code: "plugin_read_denied", message: "合成：条款草稿读取被拒绝" } } : respond(message, phase);
  const shell = mountShell(host, { phase: null });
  t.after(() => shell.close());
  assert.equal(await waitFor(overviewReady.bind(null, shell)), true, "总览正式读取完成");
  denyDrafts = true;
  shell.click(issueLocate(shell));
  assert.equal(await waitFor(() => settled(shell) && shell.$("error").textContent !== ""), true, "错误明确显示（不吞错）");
  assert.match(shell.$("error").textContent, /条款草稿读取被拒绝/);
  assert.equal(shell.$("record-list").querySelectorAll("button").length, 1, "记录侧已读");
  assert.equal(shell.$("terms-package").options.length, 0, "条款侧未加载");
  assert.equal(shell.$("record-heading").textContent, "新建包件", "缺失侧先于目标读取：失败时目标行不被半截定位");
  for (const id of ["terms-note", "terms-package", "terms-draft", "terms-common-base", "terms-warranty-duration", "terms-r1"]) {
    assert.equal(shell.$(id).disabled, true, id + " 在候选未读取时不可输入");
  }
  assert.equal(shell.$("record-new").disabled, false, "资料已读取，仍可新建");
  if (renamed) {
    host.rows.get("packages")[0].values.name = "补读前已变更";
    host.bump("packages");
  }
  // 恢复时先核验资料版本，仅补读条款差集和实际变化的来源。
  denyDrafts = false;
  const overviewReads = observeListReads(host);
  shell.click(shell.navButton("overview"));
  assert.equal(await waitFor(() => overviewReady(shell)), true);
  assert.deepEqual(overviewReads(), renamed ? ["tbl_packages"] : [], "返回总览时只重读发生变化的包件");
  const listReads = observeListReads(host);
  shell.click(shell.navButton("projects"));
  assert.equal(await waitFor(() => settled(shell) && shell.$("terms-package").options.length >= 2), true, "下次进入补读条款侧");
  const recovered = listReads();
  const required = ["tbl_special_terms", "tbl_standard_terms", "tbl_terms_drafts"];
  if (renamed) required.push("tbl_packages");
  assert.deepEqual(recovered.sort(), required.sort(), "未变化的包件和合同也不重读");
  const label = "PK-1 · " + (renamed ? "补读前已变更" : "合成包件");
  assert.equal(shell.$("record-list").querySelector("button").textContent, label);
  assert.equal(shell.$("terms-package").options[1].textContent, label);
  assert.equal(shell.$("terms-note").disabled, false);
  assert.equal(shell.$("terms-common-base").disabled, false);
  assert.equal(recovered.includes("tbl_projects") || recovered.includes("tbl_package_agreement_bindings"), false, "记录实体与其依赖不重读");
  assert.ok(optionValues(shell.$("terms-version")).includes("standard_terms:terms-synthetic-1"));
});

test("已预热总览切到完整分页后首次刷新重读每个来源，无变化再刷新只核对一次，恢复普通模式重新打开快照", async t => {
  const host = prewarmHost();
  const shell = mountShell(host);
  t.after(() => shell.close());
  assert.equal(await waitFor(() => shell.readyEvents.length === 1), true);
  shell.promote();
  assert.equal(await waitFor(() => overviewReady(shell)), true);
  assert.equal(count(host, "data.versions"), 1);
  assert.equal(count(host, "snapshot.open"), 1);
  shell.click(shell.$("workspace-read-state"));
  shell.click(shell.$("workspace-read-toggle"));
  shell.click(shell.$("ov-refresh"));
  assert.equal(await waitFor(() => overviewReady(shell)), true);
  assert.match(shell.$("ov-read-details").textContent, /read-2：完整读取 40 个来源/);
  assert.equal(queries(host, "foreground").length, 40);
  assert.equal(count(host, "data.versions"), 3);
  shell.click(shell.$("ov-refresh"));
  assert.equal(await waitFor(() => overviewReady(shell)), true);
  assert.match(shell.$("ov-read-details").textContent, /read-3：完整读取 0 个来源/);
  assert.equal(queries(host).length, 40);
  assert.equal(count(host, "data.versions"), 4);
  shell.click(shell.$("workspace-read-toggle"));
  shell.click(shell.$("ov-refresh"));
  assert.equal(await waitFor(() => overviewReady(shell)), true);
  assert.match(shell.$("ov-read-details").textContent, /read-4：完整读取 40 个来源/);
  assert.equal(count(host, "snapshot.open", "foreground"), 1);
  assert.equal(count(host, "data.versions"), 4);
  assert.deepEqual(shell.pageErrors, []);
});
