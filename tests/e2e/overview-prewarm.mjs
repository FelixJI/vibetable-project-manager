import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { PREWARM_MEASURE, PREWARM_INCOMPLETE_MEASURE, readPreparationEvidence, frameTitleSelector, hostViewport, installOverviewPerfObserver, json, overviewPerfObserver, overviewWireMix, readOverviewUi, selectWorkspaceTable, sources, viewportTitle } from "./overview-perf.mjs";

// 宿主视口定位（viewportTitle / frameTitleSelector / hostViewport）定义在 overview-perf.mjs：perf 驱动也要在点“运行”前给连接前已存在的预热帧装旁听，共用同一稳定定位且避免循环 import；这里保留导出。
export { PREWARM_MEASURE, PREWARM_INCOMPLETE_MEASURE, readPreparationEvidence, frameTitleSelector, hostViewport, viewportTitle } from "./overview-perf.mjs";

// #596 预热候选包在预热宿主上的公开 WPF 验收入口（overview-perf.ps1 -Driver prewarm → run.mjs → 本模块）。
// Q 自动恢复合成工作区：Playwright 连接时主窗口与后台帧可能早已存在，addInitScript 不会附着现有文档。因此证据不以旁听为前提：
// - 后台预备是否成功、整段耗时：以帧内冷启标准 performance.measure（plugin/src/surface-lifecycle.ts PREWARM_MEASURE）为准，不依赖旁听是否挂上；
// - 旁听只记录它挂上之后的回执，并如实标注覆盖范围（挂上之前不可知，不得假定为 0 次）；
// - 打开插件前先证明平台表页可实际交互（真实命中测试、不写入）、后台帧保持隐藏且不抢焦点；
// - 以已有正常入口（插件中心“运行”）的精确点击时刻计时到总览可用：40 向量 / 0 重读 / 30 指标。
// 只读：不改应用、宿主消息、工作区数据或启动参数。

const DEADLINE = 180000;

// 帧内：总览首次可交互的时刻（读取版本已发布、刷新可用且有布局、工作区不忙、来源版本表已渲染）。挂上时已满足则立即记录，否则由 MutationObserver 捕获。
export function watchOverviewInteractive() {
  if (window.__pmvtOverviewInteractive || window === window.top) return;
  const capture = window.__pmvtOverviewInteractive = { attachedAt: Date.now(), interactiveAt: null };
  const sample = () => {
    if (capture.interactiveAt !== null) return;
    const state = document.querySelector("#ov-metrics-state");
    const refresh = document.querySelector("#ov-refresh");
    if (/读取 read-\d+（/.test(state?.textContent ?? "") && refresh && !refresh.disabled && refresh.getClientRects().length &&
        document.querySelector('#workspace[aria-busy="false"]') && document.querySelector("#ov-revision-rows")) {
      capture.interactiveAt = Date.now();
      observer.disconnect();
    }
  };
  const observer = new MutationObserver(sample);
  observer.observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
  sample();
}

// 帧内：有界等待标准测量出现（后台预备可能仍在进行；Q 场景通常早已完成）。
export async function waitForPreparationMeasure({ measure, incomplete, timeoutMs }) {
  const until = performance.now() + timeoutMs;
  for (;;) {
    if (performance.getEntriesByName(measure, "measure").length) return "complete";
    if (performance.getEntriesByName(incomplete, "measure").length) return "incomplete";
    if (performance.now() > until) return "absent";
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

// 宿主视口定位（见文件头的 re-export：viewportTitle / frameTitleSelector / hostViewport）。

const metricCards = frame => frame.locator("#ov-metrics li[data-metric]").evaluateAll(nodes => nodes.map(card => ({
  key: card.dataset.metric, unit: card.dataset.unit, state: card.dataset.state,
  value: card.querySelector(".ov-metric-number")?.textContent ?? null, label: card.querySelector(".ov-metric-label")?.textContent ?? null,
})));

// 宿主跟踪日志里的工作区激活完成时刻（可选证据：日志缺失时如实记 null，不假定）。
async function hostWorkspaceActiveAt(owner, workspaceId) {
  const trace = await fs.readFile(path.join(owner.runRoot, "vibetable-trace.log"), "utf8").catch(() => null);
  if (trace === null) return { observed: false, at: null };
  const line = trace.split(/\r?\n/).find(item => item.includes("workspace.activation.activation.completed") && item.includes(workspaceId));
  const timestamp = line?.match(/^\[([^\]]+)\]/)?.[1] ?? null;
  return { observed: timestamp !== null, at: timestamp ? new Date(timestamp).toISOString() : null };
}

export async function runOverviewPrewarm({ page, context, owner, manifest, setFrame, evidence }) {
  assert.equal(owner.variant, "candidate", "预热门禁只针对预热候选包");
  assert.equal(manifest.compatibility?.surfaceLifecycle, "vibetable.plugin-surface-lifecycle.v1", "候选包必须声明 compatibility.surfaceLifecycle");
  const seed = await json(path.join(owner.runRoot, "reports-seed.json"));
  const registry = await json(path.join(owner.dataRoot, "shell/workspace-registry-v2.json"));
  assert.equal(registry.workspaces.length, 1);
  const workspace = registry.workspaces[0];
  assert.equal(workspace.workspaceId, seed.workspaceId);
  const action = manifest.actions.find(item => item.presentation === "application");
  assert.ok(action, "候选包必须有应用入口");
  const launch = Date.parse(owner.startedAtUtc);
  assert.ok(Number.isFinite(launch), "宿主启动时刻必须可知");

  // 证据对象由调用方先登记：失败时已记录的时间线与边界仍随结果文件保留。
  Object.assign(evidence, { mode: "playwright-cdp-prewarm", variant: owner.variant, pin: owner.pin, workspaceId: seed.workspaceId,
    timeline: evidence.timeline ?? { launchAt: owner.startedAtUtc }, boundaries: evidence.boundaries ?? { notObserved: [] } });
  const mark = (name, at) => { evidence.timeline[name] = at === null ? null : new Date(at).toISOString(); };
  const missing = name => { evidence.boundaries.notObserved.push(name); };

  // 之后新建的文档（例如宿主另开前台表面）由 init script 覆盖；连接时已存在的主页面按需注入同一脚本（记录“运行”的精确点击时刻）。
  const observer = await installOverviewPerfObserver(context);

  const openWorkspace = page.getByRole("button", { name: "打开工作区 " + workspace.displayName, exact: true });
  const activeWorkspace = page.getByTestId("workspace-switcher").filter({ hasText: workspace.displayName });
  await activeWorkspace.or(openWorkspace).first().waitFor({ timeout: 90000 });
  const workspaceAlreadyActive = await activeWorkspace.isVisible();
  const workspaceStarted = Date.now();
  if (!workspaceAlreadyActive) await openWorkspace.click();
  await activeWorkspace.waitFor();
  await page.evaluate(observer);
  evidence.host = { workspaceAlreadyActive };
  // 应用实际标题：以宿主语言取 action.displayName（回退链与宿主一致），视口的 aria-label / 标题栏 / iframe title 都必须是它。
  const locale = await page.evaluate(() => document.documentElement.lang);
  const displayName = viewportTitle(action, manifest, locale);
  assert.ok(typeof displayName === "string" && displayName.trim(), "应用入口必须有实际标题（action.displayName）；宿主语言：" + locale);
  mark("workspaceOpenObservedAt", workspaceAlreadyActive ? null : Date.now());
  if (workspaceAlreadyActive) missing("workspaceOpenObservedAt（连接时工作区已被 Q 自动恢复打开）");

  // 平台表页在打开插件前必须可实际交互：从正常入口选中 projects 表，网格表头真实命中测试（trial，不写入）。
  await page.getByTestId("nav-tables").click({ timeout: 90000 });
  evidence.host.tableSelection = await selectWorkspaceTable(page, seed.bindings.projects.tableId);
  const grid = page.locator(".tabulator:visible").first();
  await grid.waitFor({ timeout: 90000 });
  await grid.locator(".tabulator-col:visible").first().click({ trial: true, timeout: 30000 });
  mark("gridActionableAt", Date.now());

  // 后台帧：可能早已存在（Q）。等它出现（有界），核对隐藏 / 相位 / 焦点，再读帧内标准测量。
  const viewports = hostViewport(page, displayName);
  const allViewports = page.locator("section.plugin-app-viewport");
  await viewports.locator("iframe").first().waitFor({ state: "attached", timeout: 90000 });
  assert.equal(await allViewports.count(), 1, "恰一个宿主视口：预热层一个后台帧，没有另开前台表面");
  assert.equal(await viewports.first().getAttribute("aria-label"), displayName, "视口可访问名称 = 应用实际标题");
  assert.equal(await viewports.first().locator(".plugin-app-title strong").textContent(), displayName, "视口标题栏 = 应用实际标题");
  assert.equal(await viewports.first().locator(frameTitleSelector(displayName)).count(), 1, "视口内恰一个 iframe，title = 应用实际标题");
  assert.equal(await viewports.first().isVisible(), false, "后台帧必须保持隐藏");
  assert.equal(await viewports.first().getAttribute("data-surface-phase"), "background", "后台帧相位");
  assert.equal(await viewports.first().getAttribute("aria-hidden"), "true", "后台帧对可访问性树隐藏");
  assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "IFRAME", "后台帧不得抢焦点");
  const handle = await viewports.locator("iframe").first().elementHandle();
  const background = await handle.contentFrame();
  assert.ok(background, "后台帧必须可访问");
  const hookedBefore = await background.evaluate(() => Boolean(window.__pmvtOverviewWire?.hooked));
  evidence.background = { framePreExistedAtConnect: !hookedBefore };
  if (!hookedBefore) await background.evaluate(observer);
  await background.evaluate(watchOverviewInteractive);
  const marker = owner.runId + ":prewarm";
  await background.evaluate(value => { window.__pmvtPrewarmMarker = value; }, marker);
  const outcome = await background.evaluate(waitForPreparationMeasure, { measure: PREWARM_MEASURE, incomplete: PREWARM_INCOMPLETE_MEASURE, timeoutMs: 60000 });
  const preparation = await background.evaluate(readPreparationEvidence, { measure: PREWARM_MEASURE, incomplete: PREWARM_INCOMPLETE_MEASURE });
  assert.ok(outcome === "complete" && preparation.prepare, "后台预备必须成功落定（冷启标准测量 " + PREWARM_MEASURE + "）；观察结果：" + outcome +
    "，未成功测量条数 " + preparation.incompleteMeasures + "（前台只会冷读，不是预热验收）");
  assert.equal(preparation.incompleteMeasures, 0, "后台不应留下未成功测量");
  const prepStartedAt = preparation.timeOrigin + preparation.prepare.startTime;
  const prepCompletedAt = prepStartedAt + preparation.prepare.duration;
  mark("preparationStartedAt", prepStartedAt);
  mark("preparationCompletedAt", prepCompletedAt);
  Object.assign(evidence.background, {
    measure: PREWARM_MEASURE, prepareMs: preparation.prepare.duration,
    launchToPreparationStartMs: prepStartedAt - launch, launchToPreparationCompleteMs: prepCompletedAt - launch,
    frameTimeOrigin: new Date(preparation.timeOrigin).toISOString(),
    wire: { hooked: Boolean(preparation.wire?.hooked), attachedAt: preparation.wire?.attachedAt != null ? new Date(preparation.wire.attachedAt).toISOString() : null, coverage: null, entriesBeforeClick: null },
  });

  // 打开前再核一次：网格仍可实际交互、后台帧仍隐藏、焦点不在 iframe。
  await grid.locator(".tabulator-col:visible").first().click({ trial: true, timeout: 30000 });
  assert.equal(await viewports.first().isVisible(), false, "后台帧在打开前仍必须隐藏");
  assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "IFRAME", "打开前焦点不得在后台帧");
  const activation = await hostWorkspaceActiveAt(owner, seed.workspaceId);
  mark("hostWorkspaceActiveAt", activation.at ? Date.parse(activation.at) : null);
  if (!activation.observed) missing("hostWorkspaceActiveAt（宿主跟踪日志缺失或没有该工作区的 activation.completed）");
  evidence.host.launchToHostWorkspaceActiveMs = activation.at ? Date.parse(activation.at) - launch : null;
  evidence.host.launchToGridActionableMs = Date.parse(evidence.timeline.gridActionableAt) - launch;
  evidence.host.gridActionableBeforeOpen = true; evidence.host.backgroundFrameHidden = true; evidence.host.focusNotStolen = true;

  // 已有正常入口：插件中心 → 候选包 → 运行（主页面捕获阶段记录精确点击时刻）。
  await page.getByTestId("nav-plugins").click({ timeout: 90000 });
  const plugin = page.locator(".plugin-row").filter({ hasText: manifest.pluginId });
  evidence.package = await plugin.locator("code").innerText();
  await plugin.click();
  assert.match(await page.locator(".status-strip").innerText(), /离线包/);
  await page.evaluate(observer);
  await page.getByRole("button", { name: "运行", exact: true }).click();
  const runClickedAt = await page.evaluate(() => window.__pmvtRunClickedAt);
  assert.ok(Number.isFinite(runClickedAt), "必须记录主页面“运行”的精确点击时刻");
  mark("runClickedAt", runClickedAt);

  const visibleViewports = page.locator("section.plugin-app-viewport:visible");
  // 宿主运行入口会异步经过 data.describe 与表面激活；不能把同步的 count 当作完成信号。
  await hostViewport(page, displayName, true).waitFor({ state: "visible", timeout: 90000 });
  assert.equal(await allViewports.count(), 1, "提升不另开视口：宿主仍只有一个插件应用视口");
  assert.equal(await visibleViewports.count(), 1, "提升后恰一个可见宿主视口");
  evidence.open = { visibleViewportTestId: await visibleViewports.first().getAttribute("data-testid") };
  const frame = hostViewport(page, displayName, true).frameLocator("iframe");
  setFrame(frame);
  await frame.locator("#ov-metrics-state").filter({ hasText: "读取 read-1（" }).waitFor({ timeout: DEADLINE });
  await frame.locator("body").evaluate(watchOverviewInteractive);
  if (!await frame.locator("body").evaluate(() => Boolean(window.__pmvtOverviewWire?.hooked))) await frame.locator("body").evaluate(observer);
  const promoted = await frame.locator("body").evaluate((_, value) => ({ marker: window.__pmvtPrewarmMarker === value }), marker);
  Object.assign(evidence.open, { autoLanded: true, promotedInPlace: promoted.marker });
  assert.equal(await frame.locator("#panel-title").textContent(), "项目总览", "预热帧提升后应用实际选中“项目总览”");
  assert.equal(await frame.locator('[data-section="overview"]').getAttribute("aria-pressed"), "true");
  assert.ok(promoted.marker, "宿主必须原地提升预热帧（另开前台表面只会冷读，不是预热验收）");

  // 40 向量 / 0 重读 / 30 指标：总览页正式证据。
  const ui = await readOverviewUi(frame, seed, owner.variant, DEADLINE);
  assert.equal(ui.counters.fullReads, 0, "预热后首开不完整读取任何来源");
  assert.equal(ui.counters.reused, sources.length, "全部来源版本复用后台预备");
  assert.equal(ui.counters.batches, 1, "首开 = 一次批量核验");
  assert.equal(ui.counters.fallbackQueries, 0, "不逐表核验");
  assert.ok(Date.parse(ui.readAt) >= runClickedAt, "正式读取必须在用户点击之后完成");
  assert.ok(await frame.locator("#ov-refresh").isEnabled());
  mark("readAt", Date.parse(ui.readAt));
  const interactive = await frame.locator("body").evaluate(() => window.__pmvtOverviewInteractive);
  assert.ok(Number.isFinite(interactive?.interactiveAt), "帧内观察器必须记录总览可交互时刻");
  mark("interactiveAt", interactive.interactiveAt);
  mark("observedUsableAt", Date.now());
  const metrics = await metricCards(frame);
  assert.equal(await frame.locator("#ov-metrics").getAttribute("data-state"), "ready", "指标带就绪");
  assert.equal(metrics.length, 30, "完整 30 个指标卡");
  for (const card of metrics) {
    assert.ok(card.key && card.label, "指标卡必须有键与标签：" + JSON.stringify(card));
    assert.ok(["value", "zero", "unknown"].includes(card.state), "指标状态必须是已计算的 value / zero / unknown：" + JSON.stringify(card));
  }
  const expectedMetrics = process.env.PMVT_QA_OVERVIEW_METRICS ? await json(process.env.PMVT_QA_OVERVIEW_METRICS) : null;
  if (expectedMetrics) assert.deepEqual(metrics, expectedMetrics, "指标卡必须与固定 QA 预期一致");
  Object.assign(evidence.open, ui, {
    readMs: Date.parse(ui.readAt) - runClickedAt, interactiveMs: interactive.interactiveAt - runClickedAt,
    observedUsableMs: Date.parse(evidence.timeline.observedUsableAt) - runClickedAt,
    metrics: { count: metrics.length, states: metrics.reduce((acc, card) => ({ ...acc, [card.state]: (acc[card.state] ?? 0) + 1 }), {}),
      comparedWith: expectedMetrics ? process.env.PMVT_QA_OVERVIEW_METRICS : null, cards: metrics },
  });

  // 真实 SDK 线路回执：点击之后的窗口以旁听为据（旁听在点击前已挂上，覆盖完整）。
  const wire = await frame.locator("body").evaluate(() => window.__pmvtOverviewWire);
  const openMix = overviewWireMix(wire, runClickedAt, Date.parse(ui.readAt));
  evidence.open.sdk = { coverage: "from-before-click", ...openMix };
  assert.deepEqual(openMix.errors, [], "首开窗口内没有错误回执");
  assert.deepEqual([openMix.versions, openMix.opens, openMix.readBatches, openMix.releases, openMix.queries, openMix.datasets], [1, 0, 0, 0, 0, 0],
    "首开 = 恰一次版本核对，不开快照、不续读、不逐表 query、不建 dataset");
  // 后台窗口：旁听覆盖完整（文档开始或预备开始前挂上）才断言次数；否则只记录挂上后看到的回执，次数如实记 null。
  const attachedSinceOrigin = wire.attachedAt != null && wire.timeOrigin != null ? wire.attachedAt - wire.timeOrigin : null;
  const coverage = hookedBefore ? "from-document-start"
    : attachedSinceOrigin != null && attachedSinceOrigin <= preparation.prepare.startTime ? "from-attach-before-prepare" : "from-attach-after-prepare-start";
  evidence.background.wire.coverage = coverage;
  evidence.background.wire.entriesBeforeClick = wire.entries.filter(entry => entry.at < runClickedAt).map(entry => entry.method);
  if (coverage === "from-document-start" || coverage === "from-attach-before-prepare") {
    const mix = overviewWireMix(wire, 0, runClickedAt - 1);
    evidence.background.wire.mix = mix;
    assert.deepEqual(mix.errors, [], "后台窗口内没有错误回执");
    assert.deepEqual([mix.opens, mix.releases, mix.versions, mix.queries, mix.datasets], [1, 1, 0, 0, 0], "后台恰开一次快照、读完释放一次，不探版本、不逐表读、不建 dataset");
    assert.ok(mix.readBatches >= Math.ceil(mix.snapshotRows / 200), "后台按宿主 200 行 / 批续读到完");
    assert.equal(mix.batchRows, mix.snapshotRows, "续读行数 = 快照声明的过滤行数");
    assert.ok(mix.released && mix.sameSnapshot, "续读与释放都是同一个快照句柄");
    assert.deepEqual([...mix.snapshotSources].sort(), sources.map(entity => seed.bindings[entity].tableId).sort(), "后台快照覆盖全部四十来源");
    evidence.background.releaseObserved = true;
  } else {
    evidence.background.wire.mix = null;
    evidence.background.releaseObserved = null;
    missing("backgroundWireCounts（旁听在预备开始后才挂上：挂上前的 snapshot.open / readBatch / release 回执不可知，仅以标准测量为准）");
  }

  // 刷新：无变化时同样一次版本核对复用全部来源，不碰快照（以帧内捕获阶段的点击时刻为起点）。
  await frame.locator("#ov-refresh").click();
  await frame.locator("#ov-metrics-state").filter({ hasText: "读取 read-2（" }).waitFor({ timeout: DEADLINE });
  const refreshClickedAt = await frame.locator("body").evaluate(() => window.__pmvtPerfEvidence?.clickedAt?.refresh);
  assert.ok(Number.isFinite(refreshClickedAt) && refreshClickedAt >= runClickedAt, "必须记录“刷新”的精确点击时刻");
  const refreshed = await readOverviewUi(frame, seed, owner.variant, DEADLINE);
  assert.ok(Date.parse(refreshed.readAt) >= refreshClickedAt);
  assert.deepEqual(refreshed.sources, ui.sources, "无写入时完整来源版本不应变化");
  assert.deepEqual([refreshed.counters.fullReads, refreshed.counters.reused, refreshed.counters.batches], [0, sources.length, 1]);
  const refreshMix = overviewWireMix(await frame.locator("body").evaluate(() => window.__pmvtOverviewWire), refreshClickedAt, Date.parse(refreshed.readAt));
  evidence.refresh = { ...refreshed, readMs: Date.parse(refreshed.readAt) - refreshClickedAt, sdk: refreshMix };
  assert.deepEqual(refreshMix.errors, [], "刷新窗口内没有错误回执");
  assert.deepEqual([refreshMix.versions, refreshMix.queries, refreshMix.datasets, refreshMix.opens, refreshMix.readBatches, refreshMix.releases], [1, 0, 0, 0, 0, 0],
    "无变化刷新只能有 1 次 data.versions，不碰快照");

  evidence.boundaries.clock = "全部时刻为各文档 Date.now() 墙钟（帧内标准测量按 timeOrigin 换算），跨文档比较精度受墙钟与调度影响";
  return evidence;
}
