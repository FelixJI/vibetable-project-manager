import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MODEL_DECLARATION, FIELD_PROTECTION_DECLARATION, validateDeclarations } from "../plugin/src/domain/binding.ts";
import { withPlatformSdk } from "./helpers/platform-sdk.mjs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";

const root = join(fileURLToPath(new URL("..", import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, "plugin", "manifest.json"), "utf8"));
const { validateFieldProtectionDeclaration, FIELD_PROTECTION_CONTRACT } = await withPlatformSdk(() => import("@vibetable/plugin-sdk"));

/**
 * 插件字段保护声明与设置页。
 * - 声明：manifest.permissions.fieldProtection 是随包静态清单（403 个 TransactionPlan 写入字段 + report_editions.archive_file），
 *   通过真实 SDK 的宿主准入镜像（validateFieldProtectionDeclaration），并对照 下方的逐实体计数验证；
 *   清单不随模型新增字段自动扩张（模型多出字段时本测试失败，要求人工审视清单）。
 * - 设置页：真实 plugin/src/app.ts + 真实 @vibetable/plugin-sdk 在 jsdom iframe 中执行，只 mock 宿主消息 transport
 *   （chrome.webview 数据面按宿主合同在后台拒绝非准入方法；可信父页面处理 navigation.openFieldProtection）。SDK 的请求 / 回复校验全部真实。
 *   只在用户进入设置页时读取 fieldProtection.status；后台预热与总览打开路径从不读取；离开 / 关闭后迟到的回复不复活；失败清除旧状态；
 *   打开宿主设置不显示“已启用”；旧宿主缺能力明确提示且业务不受影响。
 * 本文件不声称覆盖 WPF/WebView2 真实安装与集成（由维护者在真实宿主完成组合验证）。
 */

/** 审计矩阵 §4 的逐实体写入字段数（TransactionPlan 写入；report_editions 另含 archive_file 文件写入 → 9）。 */
const AUDIT_WRITE_COUNTS = { parties: 3, addresses: 6, materials: 4, customer_material_codes: 4, customer_global_codes: 3, projects: 5, agreements: 6, packages: 10, package_agreement_bindings: 4, package_materials: 6, price_versions: 10, terms_drafts: 40, standard_terms: 13, standard_stages: 10, special_terms: 10, special_stages: 14, quota_schemes: 5, quota_items: 4, column_batches: 4, batch_quota_uses: 4, obligations: 10, obligation_exceptions: 7, delivery_series: 3, invoice_series: 3, delivery_plan_versions: 4, invoice_plan_versions: 4, delivery_plan_logical_items: 7, invoice_plan_logical_items: 7, delivery_plan_items: 7, invoice_plan_items: 7, delivery_documents: 9, delivery_lines: 18, delivery_sources: 11, invoice_requests: 9, invoice_request_lines: 16, invoice_request_sources: 17, actual_invoices: 10, actual_invoice_lines: 13, invoice_allocations: 16, invoice_adjustments: 12, budget_profiles: 10, budget_estimates: 11, report_editions: 9, report_parts: 3, followup_cases: 16 };
/** 审计 §3：从不由插件发射的单值字段（114 个 relation:many 按 cardinality 排除；7 个宿主维护的单值反向引用；2 个预留 note）。 */
const EXCLUDED_SINGLE_FIELDS = ["price_versions.guarded_by", "standard_terms.guarded_by", "standard_stages.guarded_by", "special_stages.guarded_by", "packages.agreement_binding", "delivery_plan_versions.current_of", "invoice_plan_versions.current_of", "delivery_plan_logical_items.note", "invoice_plan_logical_items.note"];

const identity = (item) => `${item.entity}.${item.field}`;
const modelField = (entity, field) => MODEL_DECLARATION.entities.find((item) => item.key === entity)?.fields.find((item) => item.key === field);

test("字段保护声明是静态清单：404 项 = 403 个 TransactionPlan 写入字段 + archive_file，通过真实 SDK 宿主准入镜像与本地自检", () => {
  const declaration = manifest.permissions.fieldProtection;
  assert.deepEqual(declaration, JSON.parse(JSON.stringify(FIELD_PROTECTION_DECLARATION)), "运行时只读 manifest 的静态文本，不派生");
  assert.equal(declaration.contract, FIELD_PROTECTION_CONTRACT);
  assert.equal(declaration.fields.length, 404);
  assert.deepEqual(Object.keys(declaration).sort(), ["contract", "fields"]);
  assert.doesNotThrow(() => validateFieldProtectionDeclaration(declaration, MODEL_DECLARATION), "SDK 镜像宿主 Go/Pydantic 准入（与宿主安装 / CLI 打包同一 validator）");
  assert.deepEqual(validateDeclarations(), [], "模型 / 事务声明自检照常通过（运行时只做这一项，不扫描保护清单）");
  for (const entry of declaration.fields) {
    assert.deepEqual(Object.keys(entry).sort(), ["entity", "field"], identity(entry));
    const field = modelField(entry.entity, entry.field);
    assert.ok(field, `不是模型字段：${identity(entry)}`);
    assert.notEqual(field.relation?.cardinality, "many", `relation:many 由宿主维护，不得声明：${identity(entry)}`);
    assert.ok(MODEL_DECLARATION.entities.find((item) => item.key === entry.entity).operations.some((operation) => ["create", "update", "delete"].includes(operation)), identity(entry));
  }
  assert.equal(new Set(declaration.fields.map(identity)).size, 404, "无重复");
  for (const excluded of EXCLUDED_SINGLE_FIELDS) assert.ok(!declaration.fields.some((entry) => identity(entry) === excluded), `不得声明：${excluded}`);
  assert.ok(declaration.fields.some((entry) => identity(entry) === "package_materials.obligations"), "通用表单会写 package_materials.obligations");
  assert.ok(declaration.fields.some((entry) => identity(entry) === "report_editions.archive_file"), "归档经文件 mutation 写入 archive_file");
  const allFields = MODEL_DECLARATION.entities.flatMap((entity) => entity.fields);
  assert.equal(allFields.length, 527);
  assert.equal(allFields.filter((field) => field.relation?.cardinality === "many").length, 114);
  assert.equal(MODEL_DECLARATION.entities.length, 45);
});

test("声明逐实体计数与审计矩阵一致，且恰等于“非 many 字段 − 审计排除项”（模型新增字段时本测试失败，清单不自动扩张）", () => {
  const declaration = manifest.permissions.fieldProtection;
  const counts = {};
  for (const entry of declaration.fields) counts[entry.entity] = (counts[entry.entity] ?? 0) + 1;
  assert.deepEqual(counts, AUDIT_WRITE_COUNTS);
  const expected = MODEL_DECLARATION.entities.flatMap((entity) => entity.fields
    .filter((field) => field.relation?.cardinality !== "many" && !EXCLUDED_SINGLE_FIELDS.includes(`${entity.key}.${field.key}`))
    .map((field) => ({ entity: entity.key, field: field.key })));
  assert.deepEqual(declaration.fields, expected, "清单按模型实体 / 字段顺序逐项一致");
  // 清单是 manifest 静态文本：模型对象在内存中多出字段时，清单不变
  const entity = MODEL_DECLARATION.entities.find((item) => item.key === "projects");
  entity.fields.push({ key: "future_field", label: "未来字段", type: "text" });
  try {
    assert.equal(FIELD_PROTECTION_DECLARATION.fields.length, 404);
    assert.ok(!FIELD_PROTECTION_DECLARATION.fields.some((entry) => entry.field === "future_field"));
  } finally { entity.fields.pop(); }
  assert.deepEqual(validateDeclarations(), []);
});

test("宿主准入镜像拒绝非法声明；清单被改坏时测试期校验指出路径（运行时不扫描这 404 项）", () => {
  const model = JSON.parse(JSON.stringify(MODEL_DECLARATION));
  const base = { contract: FIELD_PROTECTION_CONTRACT };
  const one = (fields) => ({ ...base, fields });
  assert.throws(() => validateFieldProtectionDeclaration(one([]), model), /between 1 and/);
  assert.throws(() => validateFieldProtectionDeclaration(one([{ entity: "packages", field: "agreement_bindings" }]), model), /not part of the model/);
  assert.throws(() => validateFieldProtectionDeclaration(one([{ entity: "projects", field: "code" }, { entity: "projects", field: "code" }]), model), /declared twice/);
  assert.throws(() => validateFieldProtectionDeclaration({ ...base, fields: [{ entity: "projects", field: "code" }], extra: 1 }, model), /only contain contract and fields/);
  assert.throws(() => validateFieldProtectionDeclaration(one([{ entity: "nope", field: "code" }]), model), /not part of the model/);
  assert.throws(() => validateFieldProtectionDeclaration(one([{ entity: "projects", field: "code", extra: 1 }]), model), /entity and field only/);
  const readOnly = JSON.parse(JSON.stringify(model)); readOnly.entities.find((entity) => entity.key === "projects").operations = ["read", "query"];
  assert.throws(() => validateFieldProtectionDeclaration(one([{ entity: "projects", field: "code" }]), readOnly), /entity the plugin writes/);
  // 清单被改坏（重复项）：同一 SDK validator 在测试期拒绝并指出路径；运行时没有启动扫描，所以这里就是阻止带病清单进入打包的地方
  FIELD_PROTECTION_DECLARATION.fields.push({ entity: "projects", field: "code" });
  try {
    assert.throws(() => validateFieldProtectionDeclaration(FIELD_PROTECTION_DECLARATION, MODEL_DECLARATION), (error) => error.path === "fieldProtection.fields.404" && /declared twice/.test(error.message));
  } finally { FIELD_PROTECTION_DECLARATION.fields.pop(); }
  assert.doesNotThrow(() => validateFieldProtectionDeclaration(FIELD_PROTECTION_DECLARATION, MODEL_DECLARATION));
});

// ───────── 设置页：真实壳 + 真实 SDK ─────────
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
const PROJECTS = MODEL_DECLARATION.entities.find((entity) => entity.key === "projects");
const ADDRESSES = MODEL_DECLARATION.entities.find((entity) => entity.key === "addresses");
/** 授权目录：宿主在连接诊断里给出的物理表显示名（只列两张，其余表只显示物理标识）。 */
const CATALOG = [{ collection: "tbl_projects", displayName: "项目主表", schemaRevision: "s1" }, { collection: "tbl_addresses", displayName: "地址表", schemaRevision: "s1" }];

async function flush(times = 3) { for (let index = 0; index < times; index++) await new Promise((resolve) => setTimeout(resolve, 0)); }
async function waitFor(predicate, limit = 3000) {
  const deadline = Date.now() + limit;
  do { if (predicate()) return true; await flush(); } while (Date.now() < deadline);
  return predicate();
}

/** 与宿主 surfaceFieldProtectionStatus 同形状：按声明顺序给出每个字段的当前映射与状态；overrides 按 "实体.字段" 覆写。 */
function statusFixture(overrides = {}, extra = {}) {
  const fields = FIELD_PROTECTION_DECLARATION.fields.map(({ entity, field }) => ({ entity, field, tableId: `tbl_${entity}`, fieldId: `fld_${entity}_${field}`, state: "unprotected", ownerStale: false, diagnostic: "" }));
  for (const [key, patch] of Object.entries(overrides)) { const item = fields.find((entry) => identity(entry) === key); assert.ok(item, key); Object.assign(item, patch); }
  return { contract: FIELD_PROTECTION_CONTRACT, declared: true, activeProtectionCount: 0, currentProtectedCount: 0, fields, ...extra };
}
const PROTECTED = { state: "protected", ownerStale: false, diagnostic: "" };

/** 合成宿主数据面（与 tests/surface-prewarm-shell.test.mjs 同约定 tbl_<实体> / fld_<实体>_<字段>）：已配置模型、无业务行；字段保护 / 目录 / 打开宿主设置由 hooks 决定。 */
function protectionHost() {
  const bindings = Object.fromEntries(MODEL_DECLARATION.entities.map((entity) => [entity.key, { tableId: `tbl_${entity.key}`,
    fields: Object.fromEntries(entity.fields.map((field) => [field.key, `fld_${entity.key}_${field.key}`])) }]));
  const model = { contract: "vibetable.plugin-model.v1", status: "completed", bindings, completed: 250, total: 250 };
  const revisions = new Map(), calls = [], violations = [], handlePhase = new Map();
  const hooks = { contextRead: null, status: null, describe: null, openFieldProtection: null };
  let snapshots = 0;
  let openInfo = { sources: [] };
  const vector = (collection) => ({ schemaRevision: "s1", dataRevision: revisions.get(collection) ?? 1, clockPeriod: "c1", computed: {} });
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
      case "model.read": case "model.status": return { result: structuredClone(model) };
      case "storage.get": return { result: null };
      case "data.describe": return hooks.describe ? hooks.describe() : { result: { contract: "vibetable.plugin-data.v2", tables: CATALOG } };
      case "fieldProtection.status": return hooks.status ? hooks.status() : { result: statusFixture() };
      case "data.versions": {
        const versions = Object.fromEntries(message.params.sources.map(({ collection }) => [collection, vector(collection)]));
        return { result: { contract: "vibetable.plugin-data-versions.v1", versions, ...(message.params.versions === undefined ? {} : { stale: [] }) } };
      }
      case "snapshot.open": {
        const sources = message.params.sources.map(({ query }) => ({ collection: query.collection, fields: query.fields }));
        const info = { contract: "vibetable.plugin-snapshot.v1", snapshotId: "snap-" + (++snapshots), expiresAt: new Date(Date.now() + 300_000).toISOString(),
          versions: Object.fromEntries(sources.map((source) => [source.collection, vector(source.collection)])),
          sources: sources.map((source) => ({ collection: source.collection, fields: source.fields, computedFields: [], filteredRows: 0, totalRows: 0, complete: true })) };
        openInfo = { sources }; handlePhase.set(info.snapshotId, phase); return { result: info };
      }
      case "snapshot.readBatch": return { result: { snapshotId: "snap-" + snapshots, next: null,
        chunks: openInfo.sources.map((source) => ({ collection: source.collection, items: [], rowGuards: {}, nextOffset: null, complete: true })),
        versions: Object.fromEntries(openInfo.sources.map((source) => [source.collection, vector(source.collection)])) } };
      case "snapshot.release": return { result: { released: true } };
      case "data.query": return { result: { contract: "vibetable.plugin-query-page.v2", items: [], nextCursor: null, filteredRows: 0, totalRows: 0, schemaRevision: "s1", dataRevision: 1, complete: true, rowGuards: {} } };
      default: return { result: {} };
    }
  };
  return { respond, calls, violations, hooks, bindings };
}
const count = (host, method, phase) => host.calls.filter((call) => call.method === method && (!phase || call.phase === phase)).length;

/** 挂载真实壳：外层 jsdom 扮可信父页面，iframe 承载插件页面。phase 语义同 tests/surface-prewarm-shell.test.mjs（null = 不预热、不通告阶段的宿主）。 */
function mountShell(host, { phase = "background" } = {}) {
  const virtualConsole = new VirtualConsole();
  const pageErrors = [];
  virtualConsole.on("jsdomError", (error) => pageErrors.push(String(error?.message ?? error)));
  const outer = new JSDOM(`<!doctype html><html><body><div id="host-root"></div></body></html>`, { url: `${PARENT_ORIGIN}/plugins`, runScripts: "dangerously", virtualConsole });
  const outerWin = outer.window;
  const hostActions = [], webviewPosted = [], lifecycleEvents = [];
  let current = phase ?? "foreground";
  const announces = phase !== null;
  const iframe = outerWin.document.createElement("iframe");
  outerWin.document.getElementById("host-root").appendChild(iframe);
  const inner = iframe.contentWindow;
  inner.structuredClone = structuredClone;
  // jsdom 未实现 performance.measure / getEntriesByName：按标准语义补内存记录器。
  const entries = [];
  inner.performance.measure = (name, options) => { entries.push({ name, entryType: "measure", startTime: options.start, duration: options.end - options.start }); };
  inner.performance.getEntriesByName = (name) => entries.filter((entry) => entry.name === name);
  const sendToPlugin = (payload) => inner.dispatchEvent(new outerWin.MessageEvent("message", { data: { contract: SURFACE_CONTRACT, surfaceToken: SURFACE_TOKEN, ...payload }, origin: PARENT_ORIGIN, source: outerWin }));
  const announce = () => { sendToPlugin({ event: "themeChanged", payload: THEME }); if (announces) { lifecycleEvents.push(current); sendToPlugin({ event: "lifecycleChanged", payload: { phase: current } }); } };
  // 可信父页面（宿主 WPF 端 PluginSurfaceHost）处理 UI 通道：主题、返回、字段保护设置入口
  outerWin.postMessage = (message) => {
    if (!message || message.contract !== SURFACE_CONTRACT || message.surfaceToken !== SURFACE_TOKEN) return;
    if (message.event === "ready") { setTimeout(announce, 0); return; }
    if (message.event !== "action") return;
    const { method, requestId } = message.payload ?? {};
    hostActions.push({ method, params: message.payload.params });
    const reply = method === "context.current" ? { result: THEME }
      : method === "navigation.back" ? { result: { navigated: true } }
      : method === "navigation.openFieldProtection" ? (host.hooks.openFieldProtection ? host.hooks.openFieldProtection() : { result: { navigated: true } })
      : { result: {} };
    const deliver = (settled) => sendToPlugin({ event: "uiResponse", payload: { requestId, ...settled } });
    if (typeof reply?.then === "function") void reply.then(deliver); else setTimeout(() => deliver(reply), 0);
  };
  const webviewListeners = new Set(), pendingReplies = new Map();
  inner.chrome = { webview: {
    postMessage(message) {
      webviewPosted.push(message);
      if (!message || message.contract !== API_CONTRACT) return;
      if (message.method === "request.cancel") {
        host.calls.push({ method: "request.cancel", params: message.params, phase: current });
        pendingReplies.get(message.params.requestId)?.({ error: { code: "plugin_cancel_requested", message: "合成：请求已取消" } });
        return;
      }
      // 与真实 postMessage 一致：回复结构化克隆到插件 realm（SDK 对回复做原型所属 realm 的严格校验）
      const deliver = (reply) => {
        if (!pendingReplies.delete(message.requestId)) return;
        const envelope = JSON.parse(JSON.stringify({ contract: API_CONTRACT, surfaceToken: SURFACE_TOKEN, requestId: message.requestId, ...("error" in reply ? { error: reply.error } : { result: reply.result }) }));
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
    doc, $: (id) => doc.getElementById(id), panel: (name) => doc.querySelector(`#workspace > section[data-panel="${name}"]`),
    navButton: (name) => doc.querySelector(`#nav [data-section="${name}"]`), click: (element) => element.click(),
    hostActions, webviewPosted, pageErrors, lifecycleEvents,
    summary: () => doc.getElementById("protection-summary"),
    note: () => doc.getElementById("protection-note").textContent,
    entity: (key) => doc.querySelector(`#protection-entities details[data-entity="${key}"]`),
    entities: () => [...doc.querySelectorAll("#protection-entities details")],
    /** 用户打开插件：宿主把表面提升为前台（一次性、不可逆）。 */
    promote() { assert.notEqual(current, "foreground", "宿主不会重复通告前台"); current = "foreground"; lifecycleEvents.push("foreground"); sendToPlugin({ event: "lifecycleChanged", payload: { phase: "foreground" } }); },
    pagehide() { inner.dispatchEvent(new inner.Event("pagehide")); },
    close: () => outerWin.close(),
  };
}
const navReady = (shell) => waitFor(() => shell.navButton("settings").disabled === false);
async function enterSettings(shell) {
  assert.equal(await navReady(shell), true, "管理器就绪后侧栏可用");
  shell.click(shell.navButton("settings"));
  assert.equal(shell.panel("settings").hidden, false);
}
async function leaveSettings(shell) {
  shell.click(shell.navButton("dashboard")); await flush();
  assert.equal(await navReady(shell), true, "离开设置页后侧栏恢复可用");
  assert.ok(shell.panel("settings").hidden);
}

test("后台预热与总览打开路径从不读取保护状态；进入设置页才读取，离开再进入与刷新都重读，后台无违规", async (t) => {
  const host = protectionHost(); const shell = mountShell(host); t.after(() => shell.close());
  assert.equal(await waitFor(() => count(host, "snapshot.release") === 1), true, "后台预备读完并释放");
  assert.equal(count(host, "fieldProtection.status"), 0, "后台不读取保护状态");
  assert.equal(shell.summary().dataset.state, "idle", "初始 HTML 不预置任何保护结论");
  assert.ok(shell.panel("settings").hidden);
  shell.promote();
  await navReady(shell);
  assert.equal(count(host, "fieldProtection.status"), 0, "总览落地与打开不读取保护状态");
  assert.equal(count(host, "data.describe"), 0);
  await enterSettings(shell);
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true, shell.summary().textContent);
  assert.equal(count(host, "fieldProtection.status"), 1);
  assert.equal(host.calls.find((call) => call.method === "fieldProtection.status").phase, "foreground");
  assert.equal(count(host, "data.describe"), 1, "连接诊断仍是首次进设置页读一次");
  assert.equal(shell.summary().textContent, "宿主已声明 404 个可保护字段；当前安装已保护 0 项。本插件没有保护记录：本插件的字段保护未启用。");
  assert.match(shell.$("protection-scope").textContent, /模型内由宿主维护的关联多值字段（反向引用）以及少量宿主维护 \/ 预留字段在本插件的保护声明之外，不会被本插件保护；用户扩展字段与投影字段不属于模型，同样不在保护范围/, "114 个反向 many 在模型内但排除于本插件声明：文案不得说它们不在模型内");
  assert.doesNotMatch(shell.$("protection-scope").textContent, /不在模型内，不会被保护/);
  await leaveSettings(shell);
  assert.equal(count(host, "fieldProtection.status"), 1, "离开设置页不读取");
  shell.click(shell.navButton("settings"));
  assert.equal(await waitFor(() => count(host, "fieldProtection.status") === 2), true, "重新进入重读");
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => count(host, "fieldProtection.status") === 3), true, "刷新重读");
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  assert.equal(count(host, "data.describe"), 1, "重复进入设置页不重读数据目录");
  assert.deepEqual(host.violations, [], "没有任何后台非准入调用");
  assert.deepEqual(shell.pageErrors, []);
});

test("状态口径与宿主一致：当前已保护 / 旧安装 / 其他插件 / 绑定不可用 / 声明外旧映射记录；物理表显示名来自连接诊断目录；缺实体、空列表与模型外实体不抛", async (t) => {
  const host = protectionHost();
  host.hooks.status = () => ({ result: statusFixture({
    "projects.code": PROTECTED, "projects.name": { ...PROTECTED, ownerStale: true }, "projects.category": { state: "protected_by_other", ownerStale: false, diagnostic: "" },
    "projects.owner": { state: "unprotected", ownerStale: false, diagnostic: "plugin_model_field_missing" },
    "projects.customer": { ...PROTECTED, diagnostic: "plugin_model_table_missing" },
    "addresses.party": { state: "unprotected", ownerStale: false, diagnostic: "plugin_model_not_bound", tableId: "", fieldId: "" },
  }, { activeProtectionCount: 4, currentProtectedCount: 1 }) });
  const shell = mountShell(host, { phase: "foreground" }); t.after(() => shell.close());
  await enterSettings(shell);
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  await waitFor(() => host.calls.some((call) => call.method === "data.describe"));
  await flush(6);
  const summary = shell.summary();
  assert.equal(summary.textContent, "宿主已声明 404 个可保护字段；当前安装已保护 1 项 · 本插件旧安装启用 1 项 · 被其他插件保护 1 项（其他插件的记录不计入本插件） · 绑定不可用 3 项 · 另有 1 项本插件保护记录在当前声明之外（旧映射，仍生效）。");
  assert.deepEqual([summary.dataset.protected, summary.dataset.stale, summary.dataset.other, summary.dataset.problem, summary.dataset.outside], ["1", "1", "1", "3", "1"]);
  assert.equal(shell.entities().length, 45, "每个实体一张折叠表（纯文本，无控件）");
  assert.equal(shell.doc.querySelectorAll("#protection-entities li").length, 404);
  assert.equal(shell.doc.querySelectorAll("#protection-entities button, #protection-entities input, #protection-entities select").length, 0, "不创建数百个控件");
  const projects = shell.entity("projects");
  assert.equal(projects.querySelector("summary").textContent, `${PROJECTS.label} · projects → 项目主表（tbl_projects） · 已保护 1/5 · 旧安装 1 · 其他插件 1 · 绑定不可用 2`);
  assert.equal(projects.querySelector('li[data-field="code"]').textContent, `${PROJECTS.fields.find((field) => field.key === "code").label} · projects.code → tbl_projects/fld_projects_code · 已保护（当前安装）`);
  assert.equal(projects.querySelector('li[data-field="code"]').dataset.state, "protected");
  assert.equal(projects.querySelector('li[data-field="name"]').dataset.state, "stale");
  assert.match(projects.querySelector('li[data-field="name"]').textContent, / · 已保护，但由本插件旧安装启用：当前安装的写入会被宿主拒绝，请在宿主设置重新启用或解除$/);
  assert.equal(projects.querySelector('li[data-field="category"]').dataset.state, "other");
  assert.match(projects.querySelector('li[data-field="category"]').textContent, / · 已被其他插件保护：本插件的写入会被宿主拒绝$/);
  assert.equal(projects.querySelector('li[data-field="owner"]').dataset.state, "problem");
  assert.match(projects.querySelector('li[data-field="owner"]').textContent, / · 绑定不可用，无法保护（plugin_model_field_missing：原字段不存在或物理标识已变化）$/);
  // 旧授权 + 绑定诊断并存（已保护但当前映射不可用）：照常显示为绑定不可用，且计入 activeProtectionCount 而不是“声明外记录”
  assert.equal(projects.querySelector('li[data-field="customer"]').dataset.state, "problem");
  assert.match(projects.querySelector('li[data-field="customer"]').textContent, / · 绑定不可用，无法保护（plugin_model_table_missing：原表不存在或物理标识已变化）$/);
  const addresses = shell.entity("addresses");
  assert.equal(addresses.querySelector("summary").textContent, `${ADDRESSES.label} · addresses → 地址表（tbl_addresses） · 已保护 0/6 · 绑定不可用 1`);
  assert.match(addresses.querySelector('li[data-field="party"]').textContent, / · addresses\.party → 未绑定 · 绑定不可用，无法保护（plugin_model_not_bound：模型未绑定）$/);
  assert.match(shell.entity("materials").querySelector("summary").textContent, / · materials → tbl_materials · 已保护 0\/4$/, "目录未给出的表只显示物理标识");
  assert.ok(shell.entities().every((details) => details.open === false), "默认折叠");
  // activeProtectionCount 只是本插件的记录数：本插件 0 记录 + 其他插件保护 → 不能说“字段保护未启用”
  host.hooks.status = () => ({ result: statusFixture({ "projects.category": { state: "protected_by_other", ownerStale: false, diagnostic: "" } }) });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded" && shell.summary().dataset.other === "1"), true);
  assert.equal(shell.summary().textContent, "宿主已声明 404 个可保护字段；当前安装已保护 0 项 · 被其他插件保护 1 项（其他插件的记录不计入本插件）。本插件没有保护记录；其他插件的保护仍在生效，本插件对这些字段的写入会被宿主拒绝。");
  assert.doesNotMatch(shell.summary().textContent, /未启用/);
  // 返回列表缺少实体、带模型外实体：只列出返回的实体，不抛；模型外实体以键名为标签
  host.hooks.status = () => ({ result: statusFixture({ "projects.code": { ...PROTECTED, ownerStale: true } }, { activeProtectionCount: 1, currentProtectedCount: 0 }) });
  const partial = await host.hooks.status();
  partial.result.fields = [...partial.result.fields.filter((item) => item.entity === "projects"), { entity: "legacy_entity", field: "old_field", tableId: "tbl_legacy", fieldId: "fld_old", state: "protected", ownerStale: true, diagnostic: "" }];
  host.hooks.status = () => partial;
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => shell.entities().length === 2), true, shell.summary().textContent);
  assert.equal(shell.entity("legacy_entity").querySelector("summary").textContent, "legacy_entity · legacy_entity → tbl_legacy · 已保护 0/1 · 旧安装 1");
  assert.equal(shell.summary().dataset.state, "loaded");
  assert.equal(shell.summary().dataset.protected, "0");
  assert.deepEqual(shell.pageErrors, []);
});

test("连接诊断目录晚于保护状态到达：只更新已渲染分组标题里的物理表名，展开 / 行节点 / 焦点保持且不重读状态；刷新仍读新状态", async (t) => {
  const host = protectionHost(); const shell = mountShell(host, { phase: "foreground" }); t.after(() => shell.close());
  const describe = [];
  host.hooks.describe = () => new Promise((resolve) => describe.push(resolve));
  host.hooks.status = () => ({ result: statusFixture({ "projects.code": PROTECTED }, { activeProtectionCount: 1, currentProtectedCount: 1 }) });
  await enterSettings(shell);
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true, shell.summary().textContent);
  assert.equal(count(host, "data.describe"), 1, "首次进设置页的连接诊断已发出，但目录尚未回执");
  const projects = shell.entity("projects"); const heading = projects.querySelector("summary");
  assert.equal(heading.textContent, `${PROJECTS.label} · projects → tbl_projects · 已保护 1/5`, "目录未到时只显示物理标识");
  // 用户展开分组并聚焦标题（真实 WPF：404 项先到、用户已展开，目录随后才到）
  projects.open = true; heading.focus();
  assert.equal(shell.doc.activeElement, heading, "jsdom 下 summary 可聚焦，断言不空转");
  const entities = shell.entities(); const rows = [...shell.doc.querySelectorAll("#protection-entities li")];
  assert.equal(rows.length, 404);
  describe[0]({ result: { contract: "vibetable.plugin-data.v2", tables: CATALOG } });
  assert.equal(await waitFor(() => shell.entity("projects").querySelector("summary").textContent.includes("项目主表（tbl_projects）")), true, "目录到达后标题带出物理表名");
  const after = shell.entity("projects");
  assert.ok(after === projects, "details 节点身份不变");
  assert.ok(after.querySelector("summary") === heading, "summary 节点身份不变");
  assert.equal(after.open, true, "展开状态保持");
  assert.equal(shell.doc.activeElement, heading, "焦点保持");
  assert.ok([...shell.doc.querySelectorAll("#protection-entities li")].every((li, index) => li === rows[index]), "404 个行节点全部复用");
  assert.ok(shell.entities().every((details, index) => details === entities[index]), "45 个分组节点全部复用");
  assert.equal(heading.textContent, `${PROJECTS.label} · projects → 项目主表（tbl_projects） · 已保护 1/5`);
  assert.equal(shell.entity("addresses").querySelector("summary").textContent, `${ADDRESSES.label} · addresses → 地址表（tbl_addresses） · 已保护 0/6`);
  assert.match(shell.entity("materials").querySelector("summary").textContent, / · materials → tbl_materials · 已保护 0\/4$/, "目录未给出的表仍只显示物理标识");
  assert.equal(shell.summary().dataset.state, "loaded"); assert.equal(shell.summary().dataset.protected, "1");
  assert.equal(count(host, "fieldProtection.status"), 1, "目录到达不重读保护状态");
  assert.equal(count(host, "data.describe"), 1);
  // 真实刷新仍读取新状态并重建清单（此时直接带显示名）
  host.hooks.status = () => ({ result: statusFixture() });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => count(host, "fieldProtection.status") === 2 && shell.summary().dataset.state === "loaded"), true);
  assert.equal(shell.summary().dataset.protected, "0");
  assert.ok(shell.entity("projects") !== projects, "新状态重建清单");
  assert.equal(shell.entity("projects").querySelector("summary").textContent, `${PROJECTS.label} · projects → 项目主表（tbl_projects） · 已保护 0/5`);
  assert.deepEqual(shell.pageErrors, []);
});

test("离开设置页后迟到的回复不复活；重新进入发起新读取只显示新回复；失败与契约不符都清除旧状态", async (t) => {
  const host = protectionHost(); const shell = mountShell(host, { phase: "foreground" }); t.after(() => shell.close());
  const pending = [];
  host.hooks.status = () => new Promise((resolve) => pending.push(resolve));
  await enterSettings(shell);
  assert.equal(await waitFor(() => pending.length === 1), true, "进入设置页发出一次读取");
  assert.equal(shell.summary().dataset.state, "loading");
  await leaveSettings(shell);
  pending[0]({ result: statusFixture({ "projects.code": PROTECTED }, { activeProtectionCount: 1, currentProtectedCount: 1 }) });
  await flush(8);
  assert.equal(shell.summary().dataset.state, "loading", "离开后迟到的回复被丢弃，不渲染陈旧结果");
  assert.equal(shell.entities().length, 0);
  shell.click(shell.navButton("settings"));
  assert.equal(await waitFor(() => pending.length === 2), true, "重新进入重新读取");
  assert.equal(shell.summary().dataset.state, "loading", "重新进入先显示读取中，不沿用上次内容");
  assert.equal(shell.entities().length, 0);
  pending[1]({ result: statusFixture() });
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  assert.equal(shell.summary().dataset.protected, "0", "显示的是新回复，而不是离开前那份（其中 code 已保护）");
  assert.equal(shell.entities().length, 45);
  host.hooks.status = () => ({ error: { code: "plugin_data_io_failed", message: "合成：读取失败" } });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => shell.summary().dataset.state === "error"), true, shell.summary().textContent);
  assert.equal(shell.summary().textContent, "保护状态未知：读取保护状态失败（plugin_data_io_failed）：合成：读取失败");
  assert.equal(shell.entities().length, 0, "失败清除上一次的保护状态");
  host.hooks.status = () => ({ result: { contract: "vibetable.plugin-field-protection.v0", declared: true, activeProtectionCount: 0, currentProtectedCount: 0, fields: [] } });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => /无法识别的字段保护状态/.test(shell.summary().textContent)), true);
  assert.equal(shell.summary().dataset.state, "error");
  assert.match(shell.summary().textContent, /contract=vibetable\.plugin-field-protection\.v0/, "契约不符按失败处理，不猜测");
  host.hooks.status = () => ({ result: { contract: FIELD_PROTECTION_CONTRACT, declared: false, activeProtectionCount: 0, currentProtectedCount: 0, fields: [] } });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true, shell.summary().textContent);
  assert.equal(shell.summary().textContent, "宿主记录的安装没有声明字段保护（本包声明 404 项）：请重新安装本插件后再读取。");
  assert.equal(shell.entities().length, 0, "declared=false 且空列表：不抛、不列实体");
  // declared=false 但宿主仍返回旧安装的授权记录：旧授权照常显示，不被“没有声明”掩盖
  host.hooks.status = () => ({ result: { contract: FIELD_PROTECTION_CONTRACT, declared: false, activeProtectionCount: 1, currentProtectedCount: 0,
    fields: [{ entity: "projects", field: "code", tableId: "tbl_projects", fieldId: "fld_projects_code", state: "protected", ownerStale: true, diagnostic: "" }] } });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => shell.entities().length === 1), true, shell.summary().textContent);
  assert.equal(shell.entity("projects").querySelector('li[data-field="code"]').dataset.state, "stale");
  assert.equal(shell.summary().dataset.state, "loaded");
  assert.equal(shell.$("error").textContent, "", "保护状态问题不冒充全局业务错误");
  assert.deepEqual(shell.pageErrors, []);
});

test("同时只有一个未完成的读取：读取中刷新按钮禁用，离开再进入先排队，旧回复被丢弃后再发新请求；表面关闭后迟到的回复不复活", async (t) => {
  const host = protectionHost(); const shell = mountShell(host, { phase: "foreground" }); t.after(() => shell.close());
  const pending = [];
  host.hooks.status = () => new Promise((resolve) => pending.push(resolve));
  await enterSettings(shell);
  assert.equal(await waitFor(() => pending.length === 1), true);
  assert.equal(shell.summary().dataset.state, "loading");
  assert.equal(shell.$("protection-refresh").disabled, true); assert.equal(shell.$("protection-open-host").disabled, true);
  shell.click(shell.$("protection-refresh")); await flush();
  assert.equal(count(host, "fieldProtection.status"), 1, "读取中刷新按钮禁用：不叠加请求");
  await leaveSettings(shell);
  shell.click(shell.navButton("settings"));
  assert.equal(await waitFor(() => /正在重新读取/.test(shell.summary().textContent)), true, "重入时旧读取未落定 → 排队一次重读");
  assert.equal(count(host, "fieldProtection.status"), 1, "排队不发第二个请求");
  pending[0]({ result: statusFixture({ "projects.code": PROTECTED }, { activeProtectionCount: 1, currentProtectedCount: 1 }) });
  assert.equal(await waitFor(() => pending.length === 2), true, "旧回复结算后立即发出排队的新读取");
  await flush(4);
  assert.equal(shell.summary().dataset.state, "loading", "旧回复（code 已保护）被丢弃");
  pending[1]({ result: statusFixture() });
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  assert.equal(shell.summary().dataset.protected, "0");
  assert.equal(count(host, "fieldProtection.status"), 2);
  assert.equal(shell.$("protection-refresh").disabled, false); assert.equal(shell.$("protection-open-host").disabled, false);
  // 表面关闭：进行中的读取失效，回复不复活
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => pending.length === 3), true);
  shell.pagehide(); await flush(2);
  pending[2]({ result: statusFixture({ "projects.code": PROTECTED }, { activeProtectionCount: 1, currentProtectedCount: 1 }) });
  await flush(6);
  assert.equal(shell.summary().dataset.state, "loading");
  assert.equal(shell.entities().length, 0);
  assert.deepEqual(shell.pageErrors, []);
});

test("打开宿主字段保护设置走真实 navigation.openFieldProtection；成功后清空状态只提示刷新、不显示已启用；未打开保留原状态；失败给出原因", async (t) => {
  const host = protectionHost();
  host.hooks.status = () => ({ result: statusFixture({ "projects.code": PROTECTED }, { activeProtectionCount: 1, currentProtectedCount: 1 }) });
  host.hooks.openFieldProtection = () => ({ result: { navigated: true } });
  const shell = mountShell(host, { phase: "foreground" }); t.after(() => shell.close());
  await enterSettings(shell);
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  assert.equal(shell.summary().dataset.protected, "1");
  assert.ok(shell.hostActions.every((action) => action.method !== "navigation.openFieldProtection"), "进入设置页不会自动打开宿主设置");
  shell.click(shell.$("protection-open-host"));
  assert.equal(await waitFor(() => shell.hostActions.some((action) => action.method === "navigation.openFieldProtection")), true, "走真实 SDK 的 UI 通道");
  assert.equal(await waitFor(() => shell.summary().dataset.state === "host-opened"), true);
  assert.equal(shell.summary().textContent, "已打开宿主的字段保护设置。返回本页后请点击「刷新保护状态」重新读取；本页不会自行推断保护已启用。");
  assert.equal(shell.entities().length, 0, "打开宿主设置后不保留“已保护”清单");
  assert.equal(shell.$("protection-refresh").disabled, false);
  assert.equal(count(host, "fieldProtection.status"), 1, "打开宿主设置不触发读取，也不伪造启用");
  assert.equal(shell.$("error").textContent, "");
  // 管理员在宿主里启用更多字段后回来刷新：只显示宿主的新回复
  host.hooks.status = () => ({ result: statusFixture({ "projects.code": PROTECTED, "projects.name": PROTECTED }, { activeProtectionCount: 2, currentProtectedCount: 2 }) });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  assert.equal(shell.summary().dataset.protected, "2");
  // 宿主没有打开：保留上次读取的状态
  host.hooks.openFieldProtection = () => ({ result: { navigated: false } });
  shell.click(shell.$("protection-open-host"));
  assert.equal(await waitFor(() => shell.note().includes("宿主没有打开")), true);
  assert.equal(shell.summary().dataset.protected, "2"); assert.equal(shell.entities().length, 45);
  assert.equal(shell.$("protection-open-host").disabled, false);
  // 打开失败：原因显示在提示里，状态不被改成“已启用”，也不清空
  host.hooks.openFieldProtection = () => ({ error: { code: "host_navigation_denied", message: "合成拒绝" } });
  shell.click(shell.$("protection-open-host"));
  assert.equal(await waitFor(() => shell.note().includes("打开宿主设置失败")), true, shell.note());
  assert.match(shell.note(), /打开宿主设置失败（host_navigation_denied）：Plugin UI request rejected\.$/);
  assert.equal(shell.summary().dataset.protected, "2");
  assert.deepEqual(shell.pageErrors, []);
});

test("延迟的宿主导航跨越离开重入：旧导航回执（成功 / 拒绝）不覆盖重入后读到的新权威状态、不动新读取期间的按钮；失效 / 导航成功 / 读取失败都清掉陈旧计数属性", async (t) => {
  const host = protectionHost(); const shell = mountShell(host, { phase: "foreground" }); t.after(() => shell.close());
  const navigation = [];
  host.hooks.openFieldProtection = () => new Promise((resolve) => navigation.push(resolve));
  const stale = statusFixture({ "projects.code": { ...PROTECTED, ownerStale: true }, "projects.category": { state: "protected_by_other", ownerStale: false, diagnostic: "" } }, { activeProtectionCount: 1, currentProtectedCount: 0 });
  const fresh = statusFixture({ "projects.code": PROTECTED }, { activeProtectionCount: 1, currentProtectedCount: 1 });
  const counts = () => { const { protected: current, stale: old, other, problem, outside } = shell.summary().dataset; return [current, old, other, problem, outside]; };
  const cleared = [undefined, undefined, undefined, undefined, undefined];
  host.hooks.status = () => ({ result: stale });
  await enterSettings(shell);
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  assert.deepEqual(counts(), ["0", "1", "1", "0", "0"]);
  // 管理员点「打开宿主设置」，宿主导航迟迟不回执；用户离开设置又重入，面板已读到新的权威状态（code 改由当前安装保护，category 不再被其他插件保护）
  shell.click(shell.$("protection-open-host"));
  assert.equal(await waitFor(() => navigation.length === 1), true);
  assert.equal(shell.$("protection-refresh").disabled, true);
  await leaveSettings(shell);
  assert.deepEqual(counts(), cleared, "离开设置页即作废：陈旧计数属性清掉");
  host.hooks.status = () => ({ result: fresh });
  shell.click(shell.navButton("settings"));
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true, shell.summary().textContent);
  const loadedText = shell.summary().textContent;
  assert.deepEqual(counts(), ["1", "0", "0", "0", "0"]);
  // 旧导航此刻才回执 navigated:true：不得清空清单、不得覆盖成 host-opened
  navigation[0]({ result: { navigated: true } }); await flush(6);
  assert.equal(shell.summary().dataset.state, "loaded"); assert.equal(shell.summary().textContent, loadedText);
  assert.deepEqual(counts(), ["1", "0", "0", "0", "0"]);
  assert.equal(shell.note(), "");
  assert.equal(shell.entities().length, 45, "新状态清单不被旧回执清空");
  assert.equal(shell.$("protection-refresh").disabled, false); assert.equal(shell.$("protection-open-host").disabled, false);
  // 第二次：旧导航回执为拒绝 → 旧错误不得写进重入后的提示
  shell.click(shell.$("protection-open-host"));
  assert.equal(await waitFor(() => navigation.length === 2), true);
  await leaveSettings(shell);
  host.hooks.status = () => ({ result: fresh });
  shell.click(shell.navButton("settings"));
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  navigation[1]({ error: { code: "host_navigation_denied", message: "合成拒绝" } }); await flush(6);
  assert.equal(shell.note(), "", "旧导航的错误不显示");
  assert.equal(shell.summary().dataset.state, "loaded"); assert.deepEqual(counts(), ["1", "0", "0", "0", "0"]);
  // 第三次：旧导航在重入后的新读取尚未落定时回执 → 不改读取中的状态，也不提前恢复按钮；新读取落定后照常
  shell.click(shell.$("protection-open-host"));
  assert.equal(await waitFor(() => navigation.length === 3), true);
  await leaveSettings(shell);
  const reads = [];
  host.hooks.status = () => new Promise((resolve) => reads.push(resolve));
  shell.click(shell.navButton("settings"));
  assert.equal(await waitFor(() => reads.length === 1), true);
  assert.equal(shell.summary().dataset.state, "loading");
  assert.equal(shell.$("protection-refresh").disabled, true); assert.equal(shell.$("protection-open-host").disabled, true);
  navigation[2]({ result: { navigated: true } }); await flush(6);
  assert.equal(shell.summary().dataset.state, "loading", "旧回执不把读取中改成 host-opened");
  assert.match(shell.summary().textContent, /^正在读取/);
  assert.equal(shell.$("protection-refresh").disabled, true, "旧回执的 finally 不恢复按钮");
  reads[0]({ result: fresh });
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded"), true);
  assert.deepEqual(counts(), ["1", "0", "0", "0", "0"]);
  assert.equal(shell.$("protection-refresh").disabled, false); assert.equal(shell.$("protection-open-host").disabled, false);
  // 读取失效（读取中）与读取失败都清掉计数；同代次的导航成功同样清掉且恢复按钮
  host.hooks.status = () => ({ result: stale });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded" && shell.summary().dataset.stale === "1"), true);
  host.hooks.status = () => new Promise((resolve) => reads.push(resolve));
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => reads.length === 2), true);
  assert.equal(shell.summary().dataset.state, "loading");
  assert.deepEqual(counts(), cleared, "读取失效即清掉上一次计数");
  reads[1]({ error: { code: "plugin_data_io_failed", message: "合成：读取失败" } });
  assert.equal(await waitFor(() => shell.summary().dataset.state === "error"), true);
  assert.deepEqual(counts(), cleared, "读取失败不保留陈旧计数");
  host.hooks.status = () => ({ result: stale });
  shell.click(shell.$("protection-refresh"));
  assert.equal(await waitFor(() => shell.summary().dataset.state === "loaded" && shell.summary().dataset.stale === "1"), true);
  shell.click(shell.$("protection-open-host"));
  assert.equal(await waitFor(() => navigation.length === 4), true);
  navigation[3]({ result: { navigated: true } });
  assert.equal(await waitFor(() => shell.summary().dataset.state === "host-opened"), true);
  assert.deepEqual(counts(), cleared, "导航成功清掉计数，不显示任何已保护结论");
  assert.equal(shell.$("protection-refresh").disabled, false, "同代次导航的 finally 恢复按钮");
  assert.equal(shell.$("error").textContent, "");
  assert.deepEqual(shell.pageErrors, []);
});

test("旧宿主缺能力：plugin_api_unsupported 明确说“真实保护状态未知”（降级前可能已有保护账本）、不说未启用；打开入口也缺能力；业务流程与连接诊断照常", async (t) => {
  const host = protectionHost();
  host.hooks.contextRead = () => ({ error: { code: "plugin_api_unsupported", message: "合成旧宿主没有 CommandContext" } });
  host.hooks.status = () => ({ error: { code: "plugin_api_unsupported", message: "合成旧宿主没有字段保护" } });
  host.hooks.openFieldProtection = () => ({ error: { code: "plugin_api_unsupported", message: "合成旧宿主没有设置入口" } });
  const shell = mountShell(host, { phase: null }); t.after(() => shell.close());
  await navReady(shell);
  assert.equal(shell.$("panel-title").textContent, "仪表盘", "旧宿主照常手动启动");
  assert.equal(count(host, "fieldProtection.status"), 0, "首屏不读取");
  await enterSettings(shell);
  assert.equal(await waitFor(() => shell.summary().dataset.state === "unsupported"), true, shell.summary().textContent);
  assert.equal(shell.summary().textContent, "保护状态未知：当前宿主不支持读取插件字段保护状态（宿主版本较旧或没有该能力）。真实保护状态未知：宿主可能仍保留本插件的保护记录（例如降级前启用的），本页无法确认；本插件的业务功能不受影响。");
  assert.doesNotMatch(shell.summary().textContent, /未启用|没有任何保护记录/, "缺能力时不能断言保护未启用");
  assert.equal(shell.summary().dataset.protected, undefined, "不给任何数字结论");
  assert.equal(shell.entities().length, 0);
  assert.equal(shell.$("error").textContent, "", "不冒充业务错误");
  assert.equal(shell.navButton("settings").disabled, false); assert.equal(shell.navButton("projects").disabled, false);
  assert.equal(await waitFor(() => [...shell.doc.querySelectorAll("#diagnostics li")].some((li) => /数据目录/.test(li.textContent))), true, "连接诊断照常完成");
  shell.click(shell.$("protection-open-host"));
  assert.equal(await waitFor(() => shell.note().includes("当前宿主不支持打开字段保护设置")), true, shell.note());
  assert.equal(shell.note(), "当前宿主不支持打开字段保护设置（宿主版本较旧或没有该能力）。");
  assert.equal(shell.summary().dataset.state, "unsupported");
  assert.equal(count(host, "fieldProtection.status"), 1);
  // 回到业务页照常可操作（导航与页面切换不受保护面板影响）
  shell.click(shell.navButton("projects")); await flush(6);
  assert.equal(shell.panel("projects").hidden, false);
  assert.equal(shell.$("error").textContent, "");
  assert.deepEqual(shell.pageErrors, []);
});
