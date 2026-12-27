import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { ACTIVE_TABLE_ENV, applicationTitle, frameTitleSelector, hookExistingHostFrame, hostViewport, overviewCounters, overviewWireMix,
  parseOverviewRead, resolveActiveTable, sdkReadMix, viewportTitle } from "./overview-perf.mjs";

test("只接收已完成的带时间版本，拒绝未读、过期与无效时间", () => {
  const readAt = "2026-11-26T04:00:01.123Z";
  assert.deepEqual(parseOverviewRead(`读取 read-2（${readAt}）；“查看来源”`), { version: "read-2", readAt });
  assert.throws(() => parseOverviewRead("尚未读取。"));
  assert.throws(() => parseOverviewRead("筛选无效，显示上一次计算结果；读取 read-2"));
  assert.throws(() => parseOverviewRead("读取 read-2（无效时间）；"));
});

test("候选仅接受与当前版本匹配、覆盖四十来源的真实批量统计", () => {
  const text = "read-2：完整读取 0 个来源，版本复用 40 个，批量核验 14 次，逐表核验 0 次。";
  assert.deepEqual(overviewCounters(text, "read-2", "candidate"), { fullReads: 0, reused: 40, batches: 14, fallbackQueries: 0 });
  assert.equal(overviewCounters(null, "read-2", "baseline"), null);
  assert.throws(() => overviewCounters(text, "read-2", "baseline"));
  assert.throws(() => overviewCounters(text, "read-3", "candidate"));
  assert.throws(() => overviewCounters(text.replace("40 个", "39 个"), "read-2", "candidate"));
  assert.throws(() => overviewCounters(text.replace("逐表核验 0", "逐表核验 1"), "read-2", "candidate"));
});

test("候选无变化刷新的读取统计恰为 1 次批量核验、0 次完整读取、0 次逐表核验", () => {
  const text = "read-2：完整读取 0 个来源，版本复用 40 个，批量核验 1 次，逐表核验 0 次。";
  assert.deepEqual(overviewCounters(text, "read-2", "candidate"), { fullReads: 0, reused: 40, batches: 1, fallbackQueries: 0 });
  assert.throws(() => overviewCounters(text.replace("批量核验 1", "批量核验 0"), "read-2", "candidate"));
});

test("SDK 回执旁听只统计读取窗口内的版本探针 / 读行页 / dataset 回执，其它契约与错误回执不计", () => {
  const entry = (at, contract) => ({ at, reply: { result: { contract } } });
  const entries = [
    entry(999, "vibetable.plugin-data-versions.v1"),
    entry(1000, "vibetable.plugin-model.v1"),
    entry(1001, "vibetable.plugin-data-versions.v1"),
    entry(1002, "vibetable.plugin-query-page.v2"),
    entry(1003, "vibetable.plugin-dataset.v1"),
    { at: 1004, reply: { error: { code: "plugin_read_denied" } } },
    entry(2000, "vibetable.plugin-data-versions.v1"),
  ];
  assert.deepEqual(sdkReadMix(entries, 1000, 1999), { versions: 1, queries: 1, datasets: 1 });
  assert.deepEqual(sdkReadMix(entries, 1002, 1002), { versions: 0, queries: 1, datasets: 0 });
  assert.deepEqual(sdkReadMix([], 1000, 2000), { versions: 0, queries: 0, datasets: 0 });
});

test("总览线路旁听：未挂钩（没有记录）不能当作 0 次，直接报错", () => {
  assert.throws(() => overviewWireMix(undefined, 0, 1), /未挂钩/);
  assert.throws(() => overviewWireMix({ hooked: false, entries: [] }, 0, 1), /未挂钩/);
  assert.throws(() => overviewWireMix({ entries: [] }, 0, 1), /未挂钩/);
});

test("总览线路旁听：按 requestId 关联后的快照首开（1 open + 续读 + 1 同句柄 release）、无变化刷新（1 data.versions）与旧宿主（open 明确不支持）分别计数，窗口外与错误回执单列", () => {
  const entry = (at, method, params, result, error) => ({ at, requestId: "r" + at, method, params, result, error });
  const chunk = (collection, count) => ({ collection, items: Array.from({ length: count }, () => ({ id: "x" })), rowGuards: {}, nextOffset: count, complete: true });
  const open = entry(1000, "snapshot.open", { contract: "vibetable.plugin-snapshot.v1", sources: [] },
    { contract: "vibetable.plugin-snapshot.v1", snapshotId: "s1", versions: {}, sources: [{ collection: "a", filteredRows: 2 }, { collection: "b", filteredRows: 250 }], expiresAt: "2026-11-27T00:00:00Z" });
  const wire = { hooked: true, entries: [
    entry(999, "data.versions", {}, { contract: "vibetable.plugin-data-versions.v1" }),
    open,
    entry(1001, "snapshot.readBatch", { snapshotId: "s1", next: null }, { snapshotId: "s1", chunks: [chunk("a", 2), chunk("b", 198)], next: { collection: "b", offset: 198 }, versions: {} }),
    entry(1002, "snapshot.readBatch", { snapshotId: "s1", next: { collection: "b", offset: 198 } }, { snapshotId: "s1", chunks: [chunk("b", 52)], next: null, versions: {} }),
    entry(1003, "snapshot.release", { snapshotId: "s1" }, { released: true }),
    entry(1500, "data.versions", { contract: "vibetable.plugin-data-versions.v1" }, { contract: "vibetable.plugin-data-versions.v1" }),
    entry(1501, "snapshot.open", {}, undefined, { code: "plugin_read_denied" }),
    entry(1600, "data.query", {}, { contract: "vibetable.plugin-query-page.v2" }),
    entry(2000, "snapshot.open", {}, undefined, { code: "plugin_api_unsupported" }),
  ] };
  const cold = overviewWireMix(wire, 1000, 1003);
  assert.deepEqual(cold, { versions: 0, queries: 0, datasets: 0, opens: 1, readBatches: 2, releases: 1, unsupportedOpens: 0, errors: [],
    snapshotId: "s1", snapshotSources: ["a", "b"], snapshotRows: 252, batchRows: 252, released: true, sameSnapshot: true });
  const refresh = overviewWireMix(wire, 1499, 1500);
  assert.deepEqual(refresh, { versions: 1, queries: 0, datasets: 0, opens: 0, readBatches: 0, releases: 0, unsupportedOpens: 0, errors: [],
    snapshotId: null, snapshotSources: null, snapshotRows: null, batchRows: 0, released: false, sameSnapshot: true });
  const denied = overviewWireMix(wire, 1500, 1600);
  assert.equal(denied.opens, 1); assert.equal(denied.snapshotId, null); assert.deepEqual(denied.errors, [["snapshot.open", "plugin_read_denied"]]);
  const legacy = overviewWireMix(wire, 2000, 2000);
  assert.equal(legacy.unsupportedOpens, 1, "明确不支持 = 旧宿主层级");
});

test("总览线路旁听：续读 / 释放回执指向别的快照句柄、或释放回执不是 released:true，都不能算作同一句柄已释放", () => {
  const entry = (at, method, params, result) => ({ at, requestId: "r" + at, method, params, result });
  const opened = entry(1, "snapshot.open", {}, { contract: "vibetable.plugin-snapshot.v1", snapshotId: "s1", sources: [{ collection: "a", filteredRows: 1 }] });
  const base = { hooked: true, entries: [opened, entry(2, "snapshot.readBatch", { snapshotId: "s1", next: null }, { snapshotId: "s1", chunks: [{ items: [{ id: "x" }] }], next: null }),
    entry(3, "snapshot.release", { snapshotId: "s1" }, { released: true })] };
  assert.equal(overviewWireMix(base, 0, 9).sameSnapshot, true);
  assert.equal(overviewWireMix(base, 0, 9).released, true);
  assert.equal(overviewWireMix({ hooked: true, entries: [...base.entries.slice(0, 2), entry(3, "snapshot.release", { snapshotId: "other" }, { released: true })] }, 0, 9).sameSnapshot, false);
  assert.equal(overviewWireMix({ hooked: true, entries: [opened, entry(2, "snapshot.readBatch", { snapshotId: "other", next: null }, { snapshotId: "other", chunks: [], next: null })] }, 0, 9).sameSnapshot, false);
  assert.equal(overviewWireMix({ hooked: true, entries: [...base.entries.slice(0, 2), entry(3, "snapshot.release", { snapshotId: "s1" }, {})] }, 0, 9).released, false);
});

test("活动表专项模式：未显式指定（参数与环境都未设置、空串）时不启用，基线流程不受影响；auto / 1 / true 取默认总览来源表 projects", () => {
  assert.equal(ACTIVE_TABLE_ENV, "PMVT_OVERVIEW_ACTIVE_TABLE");
  const bindings = { projects: { tableId: "t_projects" }, milestones: { tableId: "t_milestones" }, packages: { tableId: "t_packages" } };
  for (const value of [undefined, null, "", "  "]) assert.equal(resolveActiveTable(value, bindings), null);
  for (const value of ["auto", "AUTO", "1", "true", " projects "]) assert.deepEqual(resolveActiveTable(value, bindings), { entity: "projects", tableId: "t_projects" });
  assert.deepEqual(resolveActiveTable("packages", bindings), { entity: "packages", tableId: "t_packages" });
});

test("活动表专项模式：不在 seed.bindings 中、或不是总览读取来源的实体直接报错，不静默跳过，也不退回别的表", () => {
  const bindings = { projects: { tableId: "t_projects" }, milestones: { tableId: "t_milestones" } };
  assert.throws(() => resolveActiveTable("unknown", bindings), /活动表必须是 seed\.bindings 中的实体：unknown/);
  assert.throws(() => resolveActiveTable("milestones", bindings), /活动表必须是总览读取的来源之一：milestones/);
  assert.throws(() => resolveActiveTable("auto", {}), /seed\.bindings/);
  assert.throws(() => resolveActiveTable("auto", undefined), /seed\.bindings/);
});

// 宿主预热层（WorkspaceView.vue .plugin-app-prewarm）：每个声明 surfaceLifecycle 的应用一个 PluginAppViewport，根 section.plugin-app-viewport，
// 预热层把 data-testid 覆盖为 plugin-app-prewarm-slot；视口 aria-label / 标题栏 / iframe title 都是应用实际标题（与真实宿主结构一致，合成宿主不冒充 WPF 集成）。
const hostHtml = (...titles) => `<!doctype html><html lang="zh-CN"><body><div class="plugin-app-prewarm" aria-label="插件应用">${titles.map(title => `
  <section class="plugin-app-viewport" data-testid="plugin-app-prewarm-slot" data-surface-phase="background" aria-hidden="true" aria-label="${title}">
    <header class="plugin-app-title"><strong>${title}</strong></header><iframe title="${title}"></iframe>
  </section>`).join("")}</div></body></html>`;

// 最小 Playwright page 替身：locator 链（locator / filter({has}) / first / count / elementHandle().contentFrame() / evaluate）按 CSS 在 jsdom 文档上解析；
// page / 帧 evaluate 与真实调用形态一致（脚本函数在该 window 内执行）。detached = 模拟有帧但 Playwright 取不到 contentFrame（帧已分离 / 正在导航）。
function fakePage(html, { detached = false } = {}) {
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { document } = dom.window;
  const match = (root, selector) => [...root.querySelectorAll(selector)];
  const locator = (resolve, selector) => ({
    selector, resolve,
    locator: next => locator(async () => (await resolve()).flatMap(root => match(root, next)), next),
    filter: ({ has }) => locator(async () => (await resolve()).filter(root => match(root, has.selector).length > 0), selector),
    first: () => locator(async () => (await resolve()).slice(0, 1), selector),
    count: async () => (await resolve()).length,
    elementHandle: async () => { const [element] = await resolve(); return element ? { contentFrame: async () => detached ? null
      : element.contentWindow && { window: element.contentWindow, evaluate: (fn, arg) => element.contentWindow.eval(`(${fn})(${JSON.stringify(arg ?? null)})`) } } : null; },
  });
  return { dom, document, locator: selector => locator(async () => match(document, selector), selector),
    evaluate: (fn, arg) => dom.window.eval(`(${fn})(${JSON.stringify(arg ?? null)})`) };
}

const MANIFEST = { displayName: { "zh-CN": "回退标题" }, actions: [{ presentation: "application", displayName: { "zh-CN": "项目总览", "en-US": "Overview" } }] };
// 真实 WebView2 帧有 chrome.webview：旁听器才能挂钩（没有时 modelObserver 直接不装、overviewPerfObserver 只记 hooked=false）。
const armWebView = window => { window.chrome = { webview: { postMessage() {}, addEventListener() {} } }; };

test("应用实际标题：按宿主语言取 action.displayName，回退 zh-CN → en-US → manifest.displayName；没有应用入口直接报错", async () => {
  assert.equal(viewportTitle(MANIFEST.actions[0], MANIFEST, "en-US"), "Overview");
  assert.equal(viewportTitle(MANIFEST.actions[0], MANIFEST, "fr-FR"), "项目总览");
  assert.equal(viewportTitle({ presentation: "application", displayName: {} }, MANIFEST, "en-US"), "回退标题");
  const page = fakePage('<!doctype html><html lang="en-US"><body></body></html>');
  assert.equal(await applicationTitle(page, MANIFEST), "Overview", "宿主语言 en-US → 英文标题");
  page.document.documentElement.lang = "de-DE";
  assert.equal(await applicationTitle(page, MANIFEST), "项目总览");
  await assert.rejects(applicationTitle(page, { ...MANIFEST, actions: [] }), /应用入口/);
  page.dom.window.close();
});

test("预热帧定位：旧 [data-testid=plugin-app-viewport] 找不到预热槽（根因），稳定定位 .plugin-app-viewport + iframe title 命中且限定到本包应用", async () => {
  const page = fakePage(hostHtml("项目总览", "别的应用"));
  assert.equal(page.document.querySelectorAll('[data-testid="plugin-app-viewport"] iframe').length, 0, "预热层把 test id 覆盖为 plugin-app-prewarm-slot：旧选择器什么都找不到");
  assert.equal(page.document.querySelectorAll('[data-testid="plugin-app-prewarm-slot"] iframe').length, 2, "宿主里有两个应用的预热帧，必须按标题限定");
  const frames = await hostViewport(page, "项目总览").locator(frameTitleSelector("项目总览")).resolve();
  assert.equal(frames.length, 1);
  assert.equal(frames[0].title, "项目总览");
  assert.equal(frames[0].closest("section").getAttribute("data-testid"), "plugin-app-prewarm-slot");
  page.dom.window.close();
});

test("连接前已存在的预热帧：点“运行”前把两个旁听器装进本包的帧（observed() 与落地判定可读），别的应用的帧不动；重复调用不重装 overviewPerfObserver", async () => {
  const page = fakePage(hostHtml("项目总览", "别的应用"));
  const [ours, theirs] = [...page.document.querySelectorAll("iframe")].map(iframe => iframe.contentWindow);
  armWebView(ours); armWebView(theirs);
  // 连接前已存在的帧里应用 DOM 已在（#status 已渲染）；之后的状态区变更必须被旁听记录（落地判定依赖）。
  ours.document.body.innerHTML = '<p id="status"></p>';
  const status = await hookExistingHostFrame(page, await applicationTitle(page, MANIFEST));
  assert.equal(status.model, true, "modelObserver 已在帧内挂钩");
  assert.equal(status.wire, true, "如实返回帧内真实挂钩状态");
  assert.ok(Array.isArray(ours.__pmvtModelEvidence), "modelObserver 已装进本包帧：observed() 有 __pmvtModelEvidence 可读");
  assert.equal(ours.__pmvtOverviewWire?.hooked, true, "overviewPerfObserver 已装进本包帧：落地判定 / 线路回执可读");
  assert.equal(ours.__pmvtPerfEvidence.clickedAt.open, undefined, "只装旁听，不伪造点击时刻");
  assert.equal(theirs.__pmvtModelEvidence, undefined, "别的应用的预热帧不装");
  assert.equal(theirs.__pmvtOverviewWire, undefined);
  const wire = ours.__pmvtOverviewWire;
  ours.document.getElementById("status").textContent = "已读取工作区模型";
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(JSON.stringify(wire.status.map(item => item.text)), JSON.stringify(["已读取工作区模型"]), "状态区日志在位（landedOnOverview 据此判定）");
  await hookExistingHostFrame(page, "项目总览");
  assert.equal(ours.__pmvtOverviewWire, wire, "重复调用不重装 overviewPerfObserver（重装会清空状态区日志）");
  assert.equal(ours.__pmvtModelEvidence.length, 0, "modelObserver 幂等");
  page.dom.window.close();
});

test("无预热帧返回 null（无预热旧场景：点“运行”后宿主新建可见帧，由 init script 覆盖）；有帧却进不去文档直接报错，不静默跳过", async () => {
  const none = fakePage('<!doctype html><body><div class="view-stack"></div></body>');
  assert.equal(await hookExistingHostFrame(none, "项目总览"), null);
  assert.equal(await none.locator('[data-testid="plugin-app-viewport"] iframe').count(), 0, "旧场景同样没有帧：路径与基线一致");
  none.dom.window.close();
  const detached = fakePage(hostHtml("项目总览"), { detached: true });
  await assert.rejects(hookExistingHostFrame(detached, "项目总览"), /预热帧已存在但无法进入其文档/);
  detached.dom.window.close();
});
