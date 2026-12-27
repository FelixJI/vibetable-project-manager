import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { checkRegistrationDraftExit, awaitPreparedRequestId, logicalRows, physicalFields } from "./delivery-flow.mjs";
import { modelObserver } from "./model-scenarios.mjs";
import { checkDashboardView, dashboardViewport, openDashboardLookup } from "./dashboard-view.mjs";
import { assertCompleteBindings } from "./qualification.mjs";

// 固定四十个来源，独立于被测包返回的版本列表。
export const sources = [
  "actual_invoice_lines", "actual_invoices", "agreements", "batch_quota_uses", "budget_estimates", "budget_profiles",
  "column_batches", "delivery_documents", "delivery_lines", "delivery_plan_items", "delivery_plan_logical_items",
  "delivery_plan_versions", "delivery_series", "delivery_sources", "followup_cases", "invoice_adjustments",
  "invoice_allocations", "invoice_plan_items", "invoice_plan_logical_items", "invoice_plan_versions",
  "invoice_request_lines", "invoice_request_sources", "invoice_requests", "invoice_series", "materials",
  "obligation_exceptions", "obligations", "package_agreement_bindings", "package_materials", "packages", "parties",
  "price_versions", "projects", "quota_items", "quota_schemes", "special_stages", "special_terms", "standard_stages",
  "standard_terms", "terms_drafts",
];
export const PREWARM_MEASURE = "pmvt.project-manager/overview-prewarm";
export const PREWARM_INCOMPLETE_MEASURE = PREWARM_MEASURE + "-incomplete";

// 帧内：冷启标准测量 + 旁听覆盖范围（只读 performance 与旁听对象，不改任何东西）。
export function readPreparationEvidence({ measure, incomplete }) {
  const entry = performance.getEntriesByName(measure, "measure")[0] ?? null;
  const wire = window.__pmvtOverviewWire;
  return {
    timeOrigin: performance.timeOrigin,
    prepare: entry ? { startTime: entry.startTime, duration: entry.duration } : null,
    incompleteMeasures: performance.getEntriesByName(incomplete, "measure").length,
    wire: wire ? { hooked: Boolean(wire.hooked), attachedAt: wire.attachedAt ?? null, timeOrigin: wire.timeOrigin ?? null, entries: wire.entries } : null,
  };
}

const deadline = 180000;
export const json = async file => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));

function ruleExpectation(manifest, bindings) {
  const declaration = structuredClone(manifest.permissions.transactions);
  for (const rule of declaration.rules) {
    if (rule.kind === "atMostOne") rule.fieldIds = Object.fromEntries(rule.fields.map(key => [key, bindings[rule.entity].fields[key]]));
    const paths = rule.kind === "sameTarget" ? rule : rule.currentWhen;
    if (!paths) continue;
    for (const hops of [paths.left, paths.right]) {
      let entity = rule.entity;
      for (const hop of hops) {
        Object.assign(hop, { tableId: bindings[entity].tableId, fieldId: bindings[entity].fields[hop.field], targetTableId: bindings[hop.target].tableId });
        entity = hop.target;
      }
    }
  }
  return { kind: "rules", declaration };
}

export function parseOverviewRead(text) {
  const match = /^读取 (read-[1-9]\d*)（([^）]+)）；/.exec(text);
  assert.ok(match && Number.isFinite(Date.parse(match[2])), "总览必须显示新读取版本与真实完成时间");
  return { version: match[1], readAt: match[2] };
}

export function overviewCounters(text, version, variant) {
  if (variant === "baseline") {
    assert.equal(text, null, "基线不应包含候选的读取统计控件");
    return null;
  }
  const match = /^(read-[1-9]\d*)：完整读取 (\d+) 个来源，版本复用 (\d+) 个，批量核验 (\d+) 次，逐表核验 (\d+) 次。$/.exec(text);
  assert.equal(match?.[1], version, "读取统计必须与当前版本一致");
  const [fullReads, reused, batches, fallbackQueries] = match.slice(2).map(Number);
  assert.equal(fullReads + reused, sources.length);
  assert.ok(batches > 0, "固定宿主上必须实际批量核验");
  assert.equal(fallbackQueries, 0, "固定宿主上不得退化为逐表核验");
  return { fullReads, reused, batches, fallbackQueries };
}

// 读取窗口内真实 SDK 回执按能力计数（旁听宿主回执，不改消息）：data.versions = 版本探针，query = 完整读行页，dataset = 旧宿主批次。
export function sdkReadMix(entries, from, to) {
  const mix = { versions: 0, queries: 0, datasets: 0 };
  for (const { at, reply } of entries) {
    if (!(at >= from && at <= to)) continue;
    const contract = reply?.result?.contract ?? "";
    if (contract.startsWith("vibetable.plugin-data-versions")) mix.versions += 1;
    else if (contract.startsWith("vibetable.plugin-query")) mix.queries += 1;
    else if (contract.startsWith("vibetable.plugin-dataset")) mix.datasets += 1;
  }
  return mix;
}

// 总览读取窗口内的真实 SDK 线路旁听（按 requestId 关联请求与回执；只记录方法 / 参数 / 结果，不记 surfaceToken，不改消息）。
// 返回窗口内按方法计数及快照细节；旁听未挂钩时直接报错，绝不把“没有记录”当成 0 次。
export function overviewWireMix(wire, from, to) {
  assert.equal(wire?.hooked, true, "总览 SDK 线路旁听未挂钩：没有回执记录不能当作 0 次");
  const mix = { versions: 0, queries: 0, datasets: 0, opens: 0, readBatches: 0, releases: 0, unsupportedOpens: 0, errors: [],
    snapshotId: null, snapshotSources: null, snapshotRows: null, batchRows: 0, released: false, sameSnapshot: true };
  for (const entry of wire.entries) {
    if (!(entry.at >= from && entry.at <= to)) continue;
    if (entry.method === "data.versions") mix.versions += 1;
    else if (entry.method === "data.query") mix.queries += 1;
    else if (entry.method === "dataset.open") mix.datasets += 1;
    else if (entry.method === "snapshot.open") {
      mix.opens += 1;
      if (entry.error?.code === "plugin_api_unsupported") mix.unsupportedOpens += 1;
      else if (entry.result?.contract === "vibetable.plugin-snapshot.v1") {
        mix.snapshotId = entry.result.snapshotId;
        mix.snapshotSources = entry.result.sources.map(source => source.collection);
        mix.snapshotRows = entry.result.sources.reduce((sum, source) => sum + source.filteredRows, 0);
      }
    } else if (entry.method === "snapshot.readBatch") {
      mix.readBatches += 1;
      mix.sameSnapshot &&= entry.params?.snapshotId === mix.snapshotId && entry.result?.snapshotId === mix.snapshotId;
      mix.batchRows += (entry.result?.chunks ?? []).reduce((sum, chunk) => sum + chunk.items.length, 0);
    } else if (entry.method === "snapshot.release") {
      mix.releases += 1;
      mix.sameSnapshot &&= entry.params?.snapshotId === mix.snapshotId;
      mix.released ||= entry.result?.released === true;
    }
    if (entry.error) mix.errors.push([entry.method, entry.error.code]);
  }
  return mix;
}

// 读取页面与 SDK 旁听证据，不更改应用、宿主消息或返回值。
// 自包含脚本：既作为 init script 覆盖之后新建的文档，也可由调用方 evaluate 注入 Playwright 连接时已经存在的文档
// （-Driver prewarm：Q 自动恢复合成工作区，主窗口与后台帧在连接前就可能已存在，addInitScript 不会附着现有文档）。
export function overviewPerfObserver() {
  if (window === window.top) {
    if (window.__pmvtRunClickObserved) return;
    window.__pmvtRunClickObserved = true;
    // 主页面：记录用户点“运行”的时刻（#596 预热后，应用被提升即自行进入总览，没有导航点击可做起点）。
    document.addEventListener("click", event => {
      const button = event.target.closest?.("button");
      if (button && button.textContent.trim() === "运行") window.__pmvtRunClickedAt = Date.now();
    }, true);
    return;
  }
  const measurement = window.__pmvtPerfEvidence = { clickedAt: {}, visibleAppliedAt: null, readyAt: null };
  const webview = window.chrome?.webview;
  // 挂上时刻与帧 timeOrigin：调用方据此如实标注覆盖范围（挂上之前的回执不可知，不得假定为 0）。
  const wire = window.__pmvtOverviewWire = { hooked: false, attachedAt: Date.now(), timeOrigin: performance.timeOrigin, entries: [], status: [] };
  if (webview && typeof webview.postMessage === "function" && typeof webview.addEventListener === "function") {
    const post = webview.postMessage, requests = new Map();
    webview.postMessage = function (message) {
      if (typeof message === "object" && message && typeof message.requestId === "string" && typeof message.method === "string")
        requests.set(message.requestId, { method: message.method, params: message.params });
      return post.call(this, message);
    };
    wire.hooked = webview.postMessage !== post;
    webview.addEventListener("message", event => {
      let reply = event.data;
      if (typeof reply === "string") { try { reply = JSON.parse(reply); } catch { return; } }
      if (typeof reply?.requestId !== "string" || !requests.has(reply.requestId)) return;
      const { method, params } = requests.get(reply.requestId);
      requests.delete(reply.requestId);
      wire.entries.push({ at: Date.now(), requestId: reply.requestId, method, params, result: reply.result, error: reply.error });
    });
  }
  document.addEventListener("click", event => {
    const button = event.target.closest?.("button");
    const key = button?.dataset.section === "overview" ? "open" : button?.id === "ov-refresh" ? "refresh" : null;
    if (key) measurement.clickedAt[key] = Date.now();
  }, true);
  new MutationObserver(records => {
    // 状态区文案变更日志（实际产品状态：管理器初始化落定的提示、总览 / 事务提示都经状态区），落地判定据此等待；同文案的属性变更不重复记录。
    for (const record of records) {
      const target = record.type === "characterData" ? record.target.parentNode : record.target;
      if (target?.id !== "status") continue;
      const text = target.textContent;
      if (wire.status.at(-1)?.text !== text) wire.status.push({ at: Date.now(), text });
    }
    const status = document.getElementById("status");
    if (!status?.textContent.startsWith("保存已应用。") || !status.getClientRects().length) return;
    measurement.visibleAppliedAt ??= Date.now();
    if (document.querySelector('#workspace[aria-busy="false"]') &&
        document.querySelector('[data-section="overview"]:enabled') && document.querySelector("#ov-refresh:enabled")) {
      measurement.readyAt ??= Date.now();
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
}

// 之后新建的文档由 init script 覆盖；返回脚本以便调用方注入 Playwright 连接时已存在的文档。
export async function installOverviewPerfObserver(context) {
  await context.addInitScript(overviewPerfObserver);
  return overviewPerfObserver;
}

// 宿主视口标题（PluginAppViewport 的 aria-label / 标题栏 / iframe title）= 插件应用条目的 label：action.displayName[宿主语言] → zh-CN → en-US → manifest.displayName.zh-CN
// （宿主 pluginAppNavigation.ts derivePluginAppEntries）；宿主语言以主页面 <html lang> 为准（宿主 i18n 同步写入），不臆断 zh-CN。
// 两个预热驱动（perf / prewarm）共用的宿主定位，放在这里避免 overview-perf ↔ overview-prewarm 循环 import。
export function viewportTitle(action, manifest, locale) {
  return action.displayName[locale] ?? action.displayName["zh-CN"] ?? action.displayName["en-US"] ?? manifest.displayName["zh-CN"];
}
// 宿主视口根是 section.plugin-app-viewport：预热层里调用方把 data-testid 覆盖为 "plugin-app-prewarm-slot"（同一根、同一 class），
// 所以与私有 WPF 一致：按 .plugin-app-viewport 以 iframe 的实际标题限定视口，不依赖 test id；visible = 只要当前可见的视口（提升后）。
export const frameTitleSelector = title => `iframe[title=${JSON.stringify(title)}]`;
export const hostViewport = (page, title, visible = false) =>
  page.locator(visible ? "section.plugin-app-viewport:visible" : "section.plugin-app-viewport").filter({ has: page.locator(frameTitleSelector(title)) });

// 应用实际标题：以宿主语言取 action.displayName（回退链与宿主一致），视口的 aria-label / 标题栏 / iframe title 都必须是它。
export async function applicationTitle(page, manifest) {
  const action = manifest.actions.find(item => item.presentation === "application");
  assert.ok(action, "预热包必须有应用入口（presentation = application）");
  const locale = await page.evaluate(() => document.documentElement.lang);
  const title = viewportTitle(action, manifest, locale);
  assert.ok(typeof title === "string" && title.trim(), "应用入口必须有实际标题（action.displayName）；宿主语言：" + locale);
  return title;
}

// 连接前就已存在的本包预热帧（宿主 #596，Q 自动恢复的合成工作区里，后台预热帧在 Playwright 连接前建好，addInitScript 不附着现有文档）。
// 以 hostViewport 的稳定定位（section.plugin-app-viewport + iframe title = 应用实际标题）找到它并进入文档：旧 [data-testid=plugin-app-viewport]
// 在预热层找不到任何节点（预热层把 test id 覆盖为 plugin-app-prewarm-slot）。没有帧返回 null（无预热 / 预热未就绪：点“运行”后宿主新建可见帧，由 init script 覆盖）；
// 有帧却进不去其文档直接报错：后续 observed() / 落地判定都靠帧内旁听，静默跳过只会在后面以“没有收到回执”假失败，或更糟：把没有记录当成证据。
export async function existingHostFrame(page, title) {
  const frames = hostViewport(page, title).locator("iframe");
  if (!await frames.count()) return null;
  const frame = await (await frames.first().elementHandle()).contentFrame();
  assert.ok(frame, "预热帧已存在但无法进入其文档：不能在没有旁听的情况下继续");
  return frame;
}

// 把两个旁听器装进连接前已存在的帧：modelObserver（observed() 读 __pmvtModelEvidence）与 overviewPerfObserver（落地判定 / 线路回执读 __pmvtOverviewWire）。
// 必须在用户点“运行”之前完成：点击即提升预热帧，之后的模型回执与总览读取都发生在这一帧里。
// 已由 init script 覆盖的帧（Playwright 连接后才建）不重复装 overviewPerfObserver：重复安装会重建状态区日志，落地判定依赖它。
// 返回帧内旁听的真实挂钩状态（如实记录，不以“已注入”冒充“已挂钩”）；没有帧返回 null。
export async function hookExistingHostFrame(page, title) {
  const frame = await existingHostFrame(page, title);
  if (!frame) return null;
  await frame.evaluate(modelObserver);
  if (!await frame.evaluate(() => Boolean(window.__pmvtOverviewWire))) await frame.evaluate(overviewPerfObserver);
  return frame.evaluate(() => ({ model: Boolean(window.__pmvtModelEvidence), wire: Boolean(window.__pmvtOverviewWire?.hooked) }));
}

// 可选专项模式：先从正常工作区表选择入口把 seed.bindings 里的一个总览来源表选为当前表，证明切换成功后再进入插件。
// 用于宿主补正后的专项真实 WPF 验收（活动表是模型绑定表时，snapshot.open 不得再被 $active 通配授权拒绝）。
// 只走侧栏 / 紧凑切换器的正式入口，不修改工作区数据，也不改启动参数。显式参数 activeTable 或进程环境
// PMVT_OVERVIEW_ACTIVE_TABLE 二选一：实体键，或 auto / 1 / true 取默认表；未设置时流程与基线完全一致。
export const ACTIVE_TABLE_ENV = "PMVT_OVERVIEW_ACTIVE_TABLE";
const DEFAULT_ACTIVE_TABLE = "projects";
export function resolveActiveTable(value, bindings) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const requested = String(value).trim();
  const entity = /^(auto|1|true)$/i.test(requested) ? DEFAULT_ACTIVE_TABLE : requested;
  assert.ok(bindings?.[entity], "活动表必须是 seed.bindings 中的实体：" + entity);
  assert.ok(sources.includes(entity), "活动表必须是总览读取的来源之一：" + entity);
  return { entity, tableId: bindings[entity].tableId };
}

// 宿主在 899px CSS 断点以下隐藏侧栏并改用工具栏紧凑表切换器：只走当前可见的正式入口，并返回切换成功的页面证据。
// 总览页的正式证据（帧内 DOM）：40 个来源各自的实体 / 表 / 版本与读取计数，供所有读取入口共用；只读，不改应用。
export async function readOverviewUi(frame, seed, variant, deadline) {
  await frame.locator('#workspace[aria-busy="false"]').waitFor({ state: "attached", timeout: deadline });
  const at = id => frame.locator("#" + id);
  const read = parseOverviewRead(await at("ov-metrics-state").textContent());
  const rows = await at("ov-revision-rows").locator("tr").evaluateAll(nodes => nodes.map(row => ({
    entity: row.dataset.entity, tableId: row.cells[1].textContent,
    schemaRevision: row.dataset.schema, dataRevision: row.dataset.revision,
  })));
  assert.deepEqual(rows.map(row => row.entity).sort(), [...sources].sort());
  for (const row of rows) {
    assert.equal(row.tableId, seed.bindings[row.entity].tableId);
    assert.ok(row.schemaRevision);
    assert.match(row.dataRevision, /^\d+$/);
  }
  assert.equal(new Set(rows.map(row => row.tableId)).size, sources.length);
  const count = at("ov-read-details");
  const counters = overviewCounters(await count.count() ? await count.textContent() : null, read.version, variant);
  return { ...read, counters, sources: rows };
}

// 预热包实际落地的页面：SDK 确认前台的打开（预热帧被提升；预热未完成时被宿主替换的新可见帧；固定旧宿主 ff6300bf context.read 归一化为前台）→ 应用自行进入“项目总览”，
// 有预备就核对复用、0 预备就真实冷读；只有真正手动启动（宿主缺能力）才是仪表盘，用户点“项目总览”才读取。以实际产品状态为据：管理器初始化（恢复标识 → 模型）落定时状态区的提示（manager.ts initialized 的 report），
// 之后再看标题——不用固定等待，也不靠等 read-1 超时来区分（旧驱动不得因此卡死）。连接诊断（data.describe）按需在打开设置页时才读，不再充当初始化信号。
export const INIT_REPORT = /^(检测到待核验事务|检测到失效绑定|已读取工作区模型|模型(?:未配置|配置中|部分完成|配置失败)，)/;
export async function landedOnOverview(frame, deadline, settleTimeoutMs = 30000) {
  await frame.locator('#workspace[aria-busy="false"]').waitFor({ state: "attached", timeout: deadline });
  await frame.locator("#model-state").filter({ hasText: /\bcompleted\b/ }).waitFor({ state: "attached", timeout: deadline });
  const initReport = await frame.locator("#workspace").evaluate(async (_, test) => {
    const wire = window.__pmvtOverviewWire;
    if (!wire?.hooked) throw new Error("帧内没有 SDK 旁听，无法判定落地页面");
    const settled = new RegExp(test.pattern, "u");
    const until = Date.now() + test.timeoutMs;
    let report;
    while (!(report = wire.status.find(item => settled.test(item.text)))) {
      if (Date.now() > until) throw new Error("没有观察到初始化落定的状态区提示；最近的状态区：" + JSON.stringify(wire.status.slice(-3)));
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return report.text;
  }, { pattern: INIT_REPORT.source, timeoutMs: settleTimeoutMs });
  return { onOverview: (await frame.locator("#panel-title").textContent()) === "项目总览", initReport };
}

export async function selectWorkspaceTable(page, tableId) {
  const row = page.locator('[data-table-id="' + tableId + '"]');
  const select = row.locator(".table-select");
  const switcher = page.getByTestId("compact-table-switcher");
  await select.or(switcher).filter({ visible: true }).waitFor();
  if (await select.isVisible()) {
    await select.click();
    const current = page.locator('[data-table-id="' + tableId + '"].table-item--active .table-select[aria-current="page"]');
    await current.waitFor({ state: "visible" });
    assert.equal(await page.locator('.table-item--active[data-table-id]').count(), 1, "恰好一个当前表");
    return { proof: "sidebar", label: (await row.locator('[data-testid="sidebar-table-name"]').textContent()).trim() };
  }
  const label = (await row.locator('[data-testid="sidebar-table-name"]').textContent()).trim();
  assert.ok(label, "窄布局仍必须发布表的规范显示名");
  const exact = new RegExp("^\\s*(?:" + label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")\\s*$");
  await switcher.hover();
  await page.locator(".n-dropdown-option-body__label").filter({ hasText: exact }).click();
  await switcher.locator(".compact-table-label").filter({ hasText: exact }).waitFor();
  assert.equal(await row.locator(".table-select").getAttribute("aria-current"), "page", "侧栏（即使隐藏）也必须标记当前表");
  return { proof: "compact-switcher", label };
}

export async function runOverviewPerf({ page, owner, manifest, native, expectation, hostRead, observeTable, setFrame, evidence, activeTable }) {
  const detachedSave = owner.driver === "detached-save";
  const seed = await json(path.join(owner.runRoot, "reports-seed.json"));
  const registry = await json(path.join(owner.dataRoot, "shell/workspace-registry-v2.json"));
  assert.equal(registry.workspaces.length, 1);
  const workspace = registry.workspaces[0];
  assert.equal(workspace.workspaceId, seed.workspaceId);
  const openWorkspace = page.getByRole("button", { name: "打开工作区 " + workspace.displayName, exact: true });
  const activeWorkspace = page.getByTestId("workspace-switcher").filter({ hasText: workspace.displayName });
  await activeWorkspace.or(openWorkspace).first().waitFor();
  if (!await activeWorkspace.isVisible()) await openWorkspace.click();
  await activeWorkspace.waitFor();
  const active = resolveActiveTable(activeTable ?? process.env[ACTIVE_TABLE_ENV], seed.bindings);
  if (active) {
    await page.getByTestId("nav-tables").click();
    evidence.activeTable = { ...active, ...(await selectWorkspaceTable(page, active.tableId)) };
  }
  const prewarm = Boolean(manifest.compatibility?.surfaceLifecycle);
  const displayName = prewarm ? await applicationTitle(page, manifest) : null;
  if (prewarm && !detachedSave) {
    // 预热包在 Q 自动恢复的工作区上，后台预热帧可能在 Playwright 连接前就已存在（addInitScript 不附着现有文档）：点“运行”前把旁听装进这一帧，
    // 之后 observed() / 落地判定才有回执可读。按应用实际标题限定到本包的视口（见 hookExistingHostFrame）。
    await page.evaluate(overviewPerfObserver);
    evidence.backgroundFrameHooked = await hookExistingHostFrame(page, displayName);
  }
  await page.getByTestId("nav-plugins").click({ timeout: 90000 });
  const plugin = page.locator(".plugin-row").filter({ hasText: manifest.pluginId });
  evidence.package = await plugin.locator("code").innerText();
  await plugin.click();
  assert.match(await page.locator(".status-strip").innerText(), /离线包/);
  await page.getByRole("button", { name: "运行", exact: true }).click();
  const runClickedAt = await page.evaluate(() => window.__pmvtRunClickedAt);
  const frame = displayName ? hostViewport(page, displayName, true).frameLocator(frameTitleSelector(displayName)) : page.frameLocator("iframe");
  setFrame(frame);
  const at = id => frame.locator("#" + id);
  const nav = section => frame.locator(`[data-section="${section}"]`);
  const idle = () => frame.locator('#workspace[aria-busy="false"]').waitFor({ state: "attached", timeout: deadline });
  const observed = predicate => at("workspace").evaluate(async (_, test) => {
    const until = Date.now() + test.timeout;
    do {
      const item = window.__pmvtModelEvidence.find(({ reply }) => test.type === "model"
        ? reply.result?.contract === "vibetable.plugin-model.v1" && reply.result.status === "completed"
        : test.type === "rules"
          ? reply.result?.contract === "vibetable.plugin-transactions.v1" && reply.result.status === "configured"
          : reply.result?.requestId === test.requestId && reply.result.status === "applied");
      if (item) return item;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < until);
    throw new Error("没有收到真实 SDK " + test.type + " 回执");
  }, predicate);
  await idle();
  if (owner.driver === "readback") {
    assert.equal(owner.variant, "candidate");
    assert.ok(prewarm, "当前正式包应从运行入口打开项目总览");
    await at("ov-metrics-state").filter({ hasText: "读取 read-1（" }).waitFor({ timeout: deadline });
    assert.equal(await nav("overview").getAttribute("aria-pressed"), "true");
    assert.equal(await at("transaction-identity").textContent(), "", "待核验事务必须由原资格运行先恢复");
    evidence.workspaceId = seed.workspaceId;
    const initial = await readOverviewUi(frame, seed, owner.variant, deadline);
    await nav("dashboard").click();
    await idle();
    const firstDashboard = await dashboardViewport(page, frame, owner, "dashboard-first");
    checkDashboardView(firstDashboard);
    evidence.dashboardViewport = {
      width:firstDashboard.width, height:firstDashboard.height,
      visible:firstDashboard.metrics.filter(m => m.label.visible && m.number.visible && m.unit.visible).map(m => m.key),
    };
    await nav("overview").click();
    await idle();
    const afterDashboard = await readOverviewUi(frame, seed, owner.variant, deadline);
    assert.deepEqual(afterDashboard.sources, initial.sources);
    assert.equal(afterDashboard.version, initial.version);
    assert.equal(await at("transaction-identity").textContent(), "");
    const query = " qa7-request ";
    const search = at("ov-document-search");
    assert.ok(seed.ids.request);
    assert.equal(await search.inputValue(), "");
    await search.fill(query);
    const match = at("ov-document-results").locator("button[data-document-entity][data-document-id]");
    assert.equal(await match.count(), 1);
    assert.equal(await match.getAttribute("data-document-entity"), "invoice_requests");
    assert.equal(await match.getAttribute("data-document-id"), seed.ids.request);
    await match.press("Enter");
    const heading = frame.locator("#invoice-detail .invoice-document-heading");
    await heading.filter({ hasText: "QA7-REQUEST" }).waitFor({ timeout: deadline });
    assert.equal((await heading.innerText()).split(" · ")[0], "QA7-REQUEST");
    assert.equal(await at("invoice-view").inputValue(), "requests");
    assert.equal(await at("transaction-identity").textContent(), "");
    await at("document-lookup-return").press("Enter");
    await search.waitFor({ timeout: deadline });
    const returned = await readOverviewUi(frame, seed, owner.variant, deadline);
    assert.notEqual(returned.version, initial.version, "返回必须成功重读，不能只显示上次数据");
    assert.deepEqual(returned.sources, initial.sources, "查单往返后全部来源版本应保持不变");
    assert.equal(await search.inputValue(), query);
    assert.equal(await match.evaluate(button => button === document.activeElement), true);
    assert.equal(await at("transaction-identity").textContent(), "");
    evidence.documentLookup = { number: "QA7-REQUEST", id: seed.ids.request, unchangedSources: returned.sources.length };

    // 同一授权下从普通导航重新进入，核对各页能使用新读取的来源和选择。
    const openSection = async section => {
      await nav(section).click();
      await idle();
      assert.equal(await nav(section).getAttribute("aria-pressed"), "true");
    };
    const viewDocument = (list, number) => at(list).getByRole("row")
      .filter({ has: frame.getByRole("cell", { name: number, exact: true }) })
      .getByRole("button", { name: "查看", exact: true }).click();
    if (await at("ov-filters").isHidden()) await at("ov-toggle").click();
    await at("ov-budget").selectOption(seed.ids.firstProfile);
    const budget = at("ov-budget-detail");
    assert.match(await budget.innerText(), /QA7预算甲/);
    await openSection("invoicing");
    await at("invoice-view").selectOption("actual");
    await viewDocument("invoice-list", "QA7-INVOICE");
    assert.match(await heading.innerText(), /^QA7-INVOICE · /);
    assert.match(await at("invoice-detail").innerText(), /合成票面/);
    await openSection("delivery");
    await at("delivery-view").selectOption("documents");
    await viewDocument("document-list", "QA7-ACTUAL");
    assert.match(await at("document-detail").locator("h3").innerText(), /^QA7-ACTUAL · 已确认交付/);
    await openSection("planning");
    await at("planning-view").selectOption("source");
    await at("planning-package").selectOption(seed.ids.pkg);
    const source = at("source-list").getByRole("row").filter({ hasText: "QA7-OBL" });
    assert.match(await source.innerText(), /QA7-A/);
    await openSection("dashboard");
    const finalRead = await readOverviewUi(frame, seed, owner.variant, deadline);
    assert.notEqual(finalRead.version, returned.version);
    assert.deepEqual(finalRead.sources, initial.sources);
    assert.equal(await at("ov-budget").inputValue(), seed.ids.firstProfile);
    assert.match(await at("ov-effective-scope").innerText(), /QA7预算甲/);
    if (await at("ov-filters").isHidden()) await at("ov-toggle").click();
    assert.match(await budget.innerText(), /修订号\s*1/);
    await at("ov-budget").selectOption("");
    assert.equal(await budget.isHidden(), true);
    assert.equal(await at("transaction-identity").textContent(), "");
    evidence.authorizedNavigation = { budget: seed.ids.firstProfile, pkg: seed.ids.pkg, unchangedSources: finalRead.sources.length };

    // 同一项目有两个包件，QA7-A 在两个包件直接确认，QA8-B 只在第二个包件。
    await at("ov-project").selectOption(seed.ids.project);
    await at("ov-period-start").fill("2026-12-25");
    await at("ov-period-end").fill("2027-01-03");
    await at("ov-as-of").fill("2026-12-31");
    const actual = at("ov-metrics").locator('[data-metric="delivery.actual"][data-unit="件"] .ov-metric-number');
    const materials = at("ov-material");
    const choices = id => at(id).locator("option").evaluateAll(items => items.filter(item => item.value).map(item => item.value));
    assert.equal(await actual.innerText(), "5");
    const filter = at("ov-search");
    await filter.fill("合成图号乙");
    const matches = await choices("ov-material");
    assert.equal(matches.length, 1);
    assert.notEqual(matches[0], seed.ids.material);
    const packages = await choices("ov-package");
    assert.equal(packages.length, 1);
    assert.notEqual(packages[0], seed.ids.pkg);
    assert.deepEqual(await choices("ov-agreement"), [seed.ids.agreement]);
    assert.equal(await actual.innerText(), "5", "只搜索不改变统计");
    await materials.selectOption(matches[0]);
    assert.equal(await actual.innerText(), "1");
    await filter.fill("");
    await materials.selectOption(seed.ids.material);
    assert.equal(await actual.innerText(), "4");
    await at("ov-package").selectOption(seed.ids.pkg);
    assert.equal(await materials.inputValue(), seed.ids.material);
    assert.equal(await actual.innerText(), "3");
    assert.deepEqual(await choices("ov-material"), [seed.ids.material]);
    await filter.fill("qa7-a");
    await at("ov-scope-state").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, "material-readback.png") });
    await filter.fill("");
    await materials.selectOption("");
    await at("ov-package").selectOption("");
    assert.equal(await actual.innerText(), "5");
    const afterScope = await readOverviewUi(frame, seed, owner.variant, deadline);
    assert.equal(afterScope.version, finalRead.version);
    assert.deepEqual(afterScope.sources, initial.sources);
    assert.equal(await at("transaction-identity").textContent(), "");
    evidence.materialScope = { project: seed.ids.project, material: seed.ids.material, other: matches[0], unchangedSources: afterScope.sources.length };

    // 独立宿主冷开后按单号核对已保存的登记草稿，手填的日期只留在本次编辑。
    assert.ok(seed.ids.deliveryDraft);
    const draftNo = "QA90-DRAFT";
    await openDashboardLookup(frame);
    await search.fill(draftNo);
    assert.equal(await match.count(), 1);
    assert.equal(await match.getAttribute("data-document-id"), seed.ids.deliveryDraft);
    assert.equal(await match.getAttribute("data-document-entity"), "delivery_documents");
    await match.press("Enter");
    const draft = at("document-detail");
    await draft.locator("h3").filter({ hasText: draftNo }).waitFor({ timeout: deadline });
    assert.match(await draft.locator("h3").innerText(), /^QA90-DRAFT · 交付草稿 · 2027-01-03/);
    await idle();
    await checkRegistrationDraftExit({ at, page, owner }, "draft-mode-readback.png");
    await openSection("dashboard");
    const afterDraft = await readOverviewUi(frame, seed, owner.variant, deadline);
    assert.notEqual(afterDraft.version, afterScope.version);
    assert.deepEqual(afterDraft.sources, initial.sources);
    assert.equal(await actual.innerText(), "5");
    evidence.draftMode = { id: seed.ids.deliveryDraft, number: draftNo, unchangedSources: afterDraft.sources.length };

    // 用正式保存后重开的资料，核对两份独立输入及历史回看。全程不确认保存。
    await openSection("projects");
    await at("entity-select").selectOption("materials");
    await idle();
    const catalogRecord = at("record-list").locator('button[data-record="' + seed.ids.material + '"]');
    await at("record-search").fill("QA7-A");
    await catalogRecord.press("Enter");
    await idle();
    assert.equal(await at("field-code").inputValue(), "QA7-A");
    assert.equal(await at("field-name").inputValue(), "合成配件");
    assert.equal(await at("field-spec").inputValue(), "合成图号");
    assert.equal(await at("field-unit").inputValue(), "件");
    const materialNote = "合成配件待核对";
    const termsNote = "待核对五阶段";
    await at("field-name").fill(materialNote);
    await at("terms-package").selectOption(seed.ids.pkg);
    await at("terms-basis").selectOption(seed.ids.agreement);
    await at("terms-note").fill(termsNote);
    await at("terms-common-base").fill("700");
    const ratios = ["0.1", "0.4", "0.3", "0.15", "0.05"];
    for (const [index, ratio] of ratios.entries()) await at("terms-r" + (index + 1)).fill(ratio);
    await at("terms-kind").selectOption("per_stage_basis");
    await at("terms-total").fill("1");
    await at("terms-b4").fill("900");
    const checkDrafts = async () => {
      assert.equal(await at("field-name").inputValue(), materialNote);
      assert.equal(await at("terms-package").inputValue(), seed.ids.pkg);
      assert.equal(await at("terms-basis").inputValue(), seed.ids.agreement);
      assert.equal(await at("terms-note").inputValue(), termsNote);
      assert.equal(await at("terms-kind").inputValue(), "per_stage_basis");
      for (let i = 1; i <= 5; i++) assert.equal(await at("terms-b" + i).inputValue(), i === 4 ? "900" : "700");
      assert.match(await at("terms-a3").textContent(), /^210\.00\b/);
      assert.match(await at("terms-a4").textContent(), /^135\.00\b/);
      assert.equal(await at("transaction-identity").textContent(), "");
    };
    await checkDrafts();
    await at("terms-refresh-options").click();
    await idle();
    await checkDrafts();
    await at("terms-a4").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, "catalog-stages.png") });
    assert.ok(seed.ids.terms);
    await at("terms-version").selectOption("standard_terms:" + seed.ids.terms);
    const termsHistory = at("terms-history");
    await termsHistory.filter({ hasText: "QA7-AGR" }).waitFor({ timeout: deadline });
    assert.equal(await termsHistory.locator("p").count(), 6);
    assert.match(await termsHistory.innerText(), /30\.00 CNY/);
    assert.equal(await termsHistory.locator(".error-panel").count(), 0);
    await checkDrafts();
    await termsHistory.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, "catalog-history.png") });
    await at("records-refresh").click();
    await at("leave-cancel").click();
    await checkDrafts();
    await at("records-refresh").click();
    await at("leave-confirm").click();
    await idle();
    assert.equal(await at("terms-note").inputValue(), "");
    assert.equal(await at("terms-kind").inputValue(), "standard");
    assert.equal(await at("terms-common-base").inputValue(), "");
    assert.equal(await at("terms-b4").inputValue(), "");
    assert.equal(await termsHistory.textContent(), "");
    await at("record-search").fill("QA7-A");
    await catalogRecord.click();
    await idle();
    assert.equal(await at("field-name").inputValue(), "合成配件");
    await at("entity-select").selectOption("projects");
    await idle();
    assert.equal(await at("entity-select").inputValue(), "projects");
    await openSection("dashboard");
    const afterCatalog = await readOverviewUi(frame, seed, owner.variant, deadline);
    assert.notEqual(afterCatalog.version, afterDraft.version);
    assert.deepEqual(afterCatalog.sources, initial.sources);
    assert.equal(await at("transaction-identity").textContent(), "");
    evidence.catalogRead = { material: seed.ids.material, terms: seed.ids.terms, unchangedSources: afterCatalog.sources.length };
    return;
  }
  if (detachedSave) {
    await at("model-state").filter({ hasText: /\bcompleted\b/ }).waitFor({ state: "attached" });
  } else {
    const { reply: { result: model } } = await observed({ type: "model", timeout: 30000 });
    assertCompleteBindings(manifest.permissions.model, model);
    assert.deepEqual(model.bindings, seed.bindings);
    evidence.bindings = model.bindings;
  }
  assert.equal(await at("transaction-identity").textContent(), "", "待核验事务必须由原资格运行先恢复");
  evidence.workspaceId = seed.workspaceId;

  const readUi = () => readOverviewUi(frame, seed, owner.variant, deadline);
  const browserTiming = () => at("workspace").evaluate(() => window.__pmvtPerfEvidence);
  const waitVersion = version => at("ov-metrics-state").filter({ hasText: "读取 " + version + "（" }).waitFor({ timeout: deadline });
  async function readAfter(action, trigger, version) {
    await trigger.click();
    await waitVersion(version);
    const ui = await readUi();
    const started = (await browserTiming()).clickedAt[action];
    assert.ok(Number.isFinite(started) && Date.parse(ui.readAt) >= started);
    assert.ok(await at("ov-refresh").isEnabled());
    evidence[action] = { ...ui, readMs: Date.parse(ui.readAt) - started, observedUsableMs: Date.now() - started };
  }
  if (!detachedSave) {
    // #596 预热包（manifest.compatibility.surfaceLifecycle）：宿主在后台预热表面，用户点“运行”时提升这一帧，应用自行选中“项目总览”，
    // 以正式读取（当前绑定 + 完整版本核对）复用后台预备；没有导航点击可做起点，改以主页面“运行”点击计时（prewarm 在点击前判定，用于注入已有后台帧的旁听脚本）。
    // 预热包也可能跑在固定旧宿主 ff6300bf 上：按实际落地分流（状态区初始化提示 → 标题 → 读取计数与回执），避免等待 read-1 直到超时。
    // 预热未完成时用户点击，宿主淘汰未就绪的隐藏帧、新开可见帧并直接通告前台——应用同样以总览落地并真实冷读（0 预备）；固定旧宿主 ff6300bf
    // （context.read 没有 surfacePhase，SDK 归一化为前台）也直接进总览。自动落地都没有导航点击可做起点，统一以“运行”点击计时；
    // 只有真正手动启动（宿主缺能力 → 仪表盘）才等用户点“项目总览”。
    const landing = prewarm ? await landedOnOverview(frame, deadline) : null;
    const autoLanded = landing?.onOverview === true;
    if (autoLanded) {
      await waitVersion("read-1");
      assert.ok(Number.isFinite(runClickedAt), "必须记录主页面“运行”点击时刻");
      assert.equal(await at("panel-title").textContent(), "项目总览", "前台启动实际选中“项目总览”（复用预备或 0 预备冷读）");
      assert.equal(await nav("overview").getAttribute("aria-pressed"), "true");
      const ui = await readUi();
      assert.ok(Date.parse(ui.readAt) >= runClickedAt, "正式读取必须在用户点击之后完成");
      assert.ok(await at("ov-refresh").isEnabled());
      evidence.open = { ...ui, readMs: Date.parse(ui.readAt) - runClickedAt, observedUsableMs: Date.now() - runClickedAt, autoLanded: true, initReport: landing.initReport };
    } else {
      await readAfter("open", nav("overview"), "read-1");
      evidence.open = { autoLanded: false, initReport: landing?.initReport, ...evidence.open };
    }
    await readAfter("refresh", at("ov-refresh"), "read-2");
    assert.deepEqual(evidence.refresh.sources, evidence.open.sources, "无写入时完整来源版本不应变化");
    if (owner.variant === "candidate") {
      // 真实 SDK 线路回执（与读取统计互相印证）。宿主层级由真实回执决定：snapshot.open 明确 plugin_api_unsupported = 旧宿主按版本核对的读法；
      // 否则必须是 #590 快照读法（宿主对快照的撤权 / 超限不会降级，读取直接失败，不会走到这里）。
      const wire = await at("workspace").evaluate(() => window.__pmvtOverviewWire);
      const clicked = (await browserTiming()).clickedAt;
      const openMix = overviewWireMix(wire, autoLanded ? runClickedAt : clicked.open, Date.parse(evidence.open.readAt));
      const refreshMix = overviewWireMix(wire, clicked.refresh, Date.parse(evidence.refresh.readAt));
      const tier = openMix.unsupportedOpens ? "versions" : "snapshot";
      // 落地方式以页面计数为据（不猜相位、不按时间推断）：自动落地且完整读取 0 = 复用了后台预备；否则（自动落地但 40 来源完整读取，或用户手动点开）= 0 预备的真实冷读。
      const reusedPreparation = autoLanded && evidence.open.counters.fullReads === 0;
      evidence.open.sdk = { tier, reusedPreparation, ...openMix }; evidence.refresh.sdk = refreshMix;
      assert.deepEqual(refreshMix.errors, [], "无变化刷新窗口内没有错误回执");
      if (reusedPreparation) {
        // 预热后首开 = 一次 data.versions 批量核对 + 复用全部 40 来源，不再开快照；项目 / 条款列表留到首次打开“项目与合同”页。
        assert.equal(evidence.open.counters.fullReads, 0, "预热后首开不完整读取任何来源");
        assert.equal(evidence.open.counters.reused, sources.length, "全部来源版本复用后台预备");
        assert.equal(evidence.open.counters.batches, 1, "首开 = 一次批量核验");
        assert.deepEqual(openMix.errors, [], "首开窗口内没有错误回执");
        assert.deepEqual([openMix.versions, openMix.opens, openMix.readBatches, openMix.releases, openMix.queries, openMix.datasets], [1, 0, 0, 0, 0, 0]);
        const preparedFrame = await (await at("workspace").elementHandle()).ownerFrame();
        const { prepare, timeOrigin, incompleteMeasures } = await preparedFrame.evaluate(readPreparationEvidence,
          { measure: PREWARM_MEASURE, incomplete: PREWARM_INCOMPLETE_MEASURE });
        assert.ok(prepare && incompleteMeasures === 0, "复用必须有成功的后台准备测量");
        const preparation = { startedAt: timeOrigin + prepare.startTime, duration: prepare.duration };
        assert.ok(Math.floor(preparation.startedAt + preparation.duration) <= runClickedAt, "后台准备早于点击完成");
        assert.ok(Number.isFinite(wire.attachedAt) && wire.attachedAt <= runClickedAt, "前台点击全程必须有旁听");
        const complete = wire.attachedAt <= preparation.startedAt;
        const mix = overviewWireMix(wire, 0, runClickedAt - 1);
        evidence.background = { ...preparation, attachedAt: wire.attachedAt, coverage: complete ? "complete" : "partial", observed: mix };
        assert.deepEqual(mix.errors, [], "观测范围内后台没有错误回执");
        if (complete) {
          assert.deepEqual([mix.opens, mix.releases, mix.versions, mix.queries, mix.datasets], [1, 1, 0, 0, 0]);
          assert.ok(mix.readBatches >= Math.ceil(mix.snapshotRows / 200) && mix.batchRows === mix.snapshotRows);
          assert.ok(mix.released && mix.sameSnapshot);
          assert.deepEqual([...mix.snapshotSources].sort(), sources.map(entity => seed.bindings[entity].tableId).sort());
        }
        assert.deepEqual([evidence.refresh.counters.fullReads, evidence.refresh.counters.reused, evidence.refresh.counters.batches], [0, sources.length, 1]);
        assert.deepEqual([refreshMix.versions, refreshMix.opens, refreshMix.readBatches, refreshMix.releases, refreshMix.queries, refreshMix.datasets], [1, 0, 0, 0, 0, 0]);
      } else if (tier === "snapshot") {
        // 0 预备的冷读（预热未完成被替换的新前台帧 / 手动点开）：完整读取 40 来源，1 次快照，不先问版本。
        assert.equal(evidence.open.counters.fullReads, sources.length);
        assert.equal(evidence.open.counters.batches, 1, "首开 = 1 次快照，不先问版本");
        assert.deepEqual(openMix.errors, [], "首开窗口内没有错误回执");
        assert.deepEqual([openMix.versions, openMix.queries, openMix.datasets], [0, 0, 0], "首开不问 data.versions、不逐表 query、不建 dataset");
        assert.equal(openMix.opens, 1, "首开恰一次 snapshot.open");
        assert.deepEqual([...openMix.snapshotSources].sort(), sources.map(entity => seed.bindings[entity].tableId).sort(), "快照覆盖全部四十来源");
        assert.ok(openMix.readBatches >= Math.ceil(openMix.snapshotRows / 200), "按宿主 200 行 / 批续读到完");
        assert.equal(openMix.batchRows, openMix.snapshotRows, "续读行数 = 快照声明的过滤行数");
        assert.equal(openMix.releases, 1, "读完恰一次 snapshot.release");
        assert.ok(openMix.released && openMix.sameSnapshot, "续读与释放都是同一个快照句柄");
        assert.equal(evidence.refresh.counters.reused, sources.length);
        assert.equal(evidence.refresh.counters.batches, 1, "无变化刷新恰一次批量核验");
        assert.deepEqual([refreshMix.versions, refreshMix.queries, refreshMix.datasets, refreshMix.opens, refreshMix.readBatches, refreshMix.releases], [1, 0, 0, 0, 0, 0],
          "无变化刷新只能有 1 次 data.versions，不碰快照");
      } else {
        // 旧宿主（固定 SDK 包）：首次读取尝试 1 次 snapshot.open 被明确拒绝（记 1 批）后改为批量核对版本，同一会话之后不再尝试；
        // 冷读 = 不支持尝试 + 取版本 + 核对 = 3 批，真实回执 2 次 data.versions + 全部来源读行页 + 0 dataset。
        assert.equal(evidence.open.counters.fullReads, sources.length);
        assert.equal(evidence.open.counters.batches, 3, "冷读 = 快照不支持尝试 + 取版本 + 读行后核对");
        assert.equal(openMix.opens, 1, "只在首开尝试一次快照");
        assert.equal(openMix.unsupportedOpens, 1, "旧宿主对 snapshot.open 明确回 plugin_api_unsupported");
        assert.deepEqual([openMix.versions, openMix.datasets], [2, 0], "旧宿主只走 data.versions，不建 dataset");
        assert.ok(openMix.queries >= sources.length, "冷读必须读完全部来源");
        assert.equal(evidence.refresh.counters.reused, sources.length);
        assert.equal(evidence.refresh.counters.batches, 1, "无变化刷新恰一次批量核验");
        assert.deepEqual([refreshMix.versions, refreshMix.queries, refreshMix.datasets, refreshMix.opens], [1, 0, 0, 0], "无变化刷新只能有 1 次 data.versions，会话内不再尝试快照");
      }
    }
  }

  // 与资格流程相同，冷重开后重新以精确范围确认正式规则。
  await nav("settings").click();
  const expectedRules = ruleExpectation(manifest, seed.bindings);
  const rules = await expectation("overview-perf-rules", expectedRules);
  await at("rules-configure").click();
  native("rules-approve", rules);
  if (!detachedSave) {
    const rulesReply = await observed({ type: "rules", timeout: 30000 });
    assert.equal(rulesReply.reply.result.version, expectedRules.declaration.version);
  }
  await idle();
  const previousRead = detachedSave ? (await at("ov-metrics-state").allTextContents())[0] : null;
  await nav("overview").click();
  await idle();
  const beforeSave = await readUi();
  const binding = seed.bindings.packages;
  const packageId = seed.ids.pkg;
  observeTable(binding.tableId);
  const schema = await hostRead("schema.getTable", { tableId: binding.tableId });
  const physical = physicalFields(schema, binding, ["code", "acceptance_evidence", "acceptance_date"], "packages");
  async function packages() {
    const result = await hostRead("query.page", { tableId: binding.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } });
    assert.ok(result.rows.length < 100, "包件回读被截断");
    return logicalRows(result.rows, physical, "packages");
  }
  const priorPackages = await packages();
  const target = priorPackages.find(row => row.id === packageId);
  assert.equal(target?.code, "QA7-PKG");
  const note = "QA-OVERVIEW-PERF-" + owner.runId;
  const date = target.acceptance_date?.slice(0, 10) === "2026-12-30" ? "2027-01-02" : "2026-12-30";
  assert.notEqual(target.acceptance_evidence, note);
  await at("ov-ms-package").selectOption(packageId);
  await at("ov-ms-kind").selectOption("acceptance");
  if (detachedSave) {
    assert.ok(target.acceptance_date && target.acceptance_evidence, "冷快照需要原合成验收日期及依据");
    const previousNumber = previousRead?.startsWith("读取 ") ? Number(parseOverviewRead(previousRead).version.slice(5)) : 0;
    assert.equal(beforeSave.version, "read-" + (previousNumber + 1), "从设置返回后取得新的保存前读取");
    await at("ov-ms-action").selectOption("clear");
  } else {
    await at("ov-ms-date").fill(date);
    await at("ov-ms-evidence").fill(note);
  }
  await at("ov-ms-save").click();
  const requestId = await awaitPreparedRequestId(frame);
  await nav("settings").click();
  const expected = await expectation("overview-perf-transaction", {
    kind: "transaction", effects: [`${binding.tableId}:${packageId}:update`],
  });
  if (detachedSave) {
    await frame.getByText("事务详情", { exact: true }).click();
    assert.equal(await at("transaction-identity").innerText(), requestId);
    await expectation("overview-perf-detached-prepared", { runId: owner.runId, requestId, beforeSave });
    return;
  }
  await at("transaction-submit").click();
  const { invokedAt } = JSON.parse(native("transaction-approve", expected));
  assert.ok(Number.isFinite(Date.parse(invokedAt)));
  const received = await observed({ type: "receipt", requestId, timeout: 30000 });
  const { receipt } = received.reply.result;
  assert.equal(received.reply.result.workspaceId, seed.workspaceId);
  assert.equal(receipt.status, "applied");
  assert.ok(receipt.changeSetId);
  assert.deepEqual(receipt.rows.map(row => [row.tableId, row.recordId, row.operation]), [[binding.tableId, packageId, "update"]]);
  await idle();
  assert.match(await at("status").textContent(), /^保存已应用。/);
  assert.ok(!(await at("status").textContent()).includes("刷新失败"));
  const afterSave = await readUi();
  assert.equal(afterSave.version, "read-" + (Number(beforeSave.version.slice(5)) + 1));
  const beforeSource = beforeSave.sources.find(row => row.entity === "packages");
  const afterSource = afterSave.sources.find(row => row.entity === "packages");
  assert.ok(BigInt(afterSource.dataRevision) > BigInt(beforeSource.dataRevision));
  if (owner.variant === "candidate") assert.ok(afterSave.counters.reused > 0 && afterSave.counters.fullReads > 0);
  const { visibleAppliedAt, readyAt } = await browserTiming();
  const approvedAt = Date.parse(invokedAt);
  assert.ok(received.at >= approvedAt && visibleAppliedAt >= received.at && readyAt >= visibleAppliedAt);
  evidence.save = {
    requestId, changeSetId: receipt.changeSetId, approvedAt: invokedAt,
    receiptMs: received.at - approvedAt, visibleAppliedMs: visibleAppliedAt - approvedAt,
    usableMs: readyAt - approvedAt, ...afterSave,
  };
  if (owner.variant === "candidate") {
    // 保存后刷新（批准 → 新总览版本可见）：探针 → 只快照受影响来源 → 释放 → 核对；不逐表 query、不建 dataset。
    const wire = await at("workspace").evaluate(() => window.__pmvtOverviewWire);
    const mix = overviewWireMix(wire, approvedAt, Date.parse(afterSave.readAt));
    evidence.save.sdk = { tier: evidence.open.sdk.tier, ...mix };
    assert.deepEqual(mix.errors, [], "保存后刷新窗口内没有错误回执");
    assert.equal(afterSave.counters.fullReads, 1, "只完整重读包件来源");
    assert.equal(afterSave.counters.reused, sources.length - 1);
    if (evidence.open.sdk.tier === "snapshot") {
      assert.equal(afterSave.counters.batches, 3, "保存后刷新 = 探针 + 快照 + 核对");
      assert.deepEqual([mix.versions, mix.queries, mix.datasets, mix.opens, mix.releases], [2, 0, 0, 1, 1]);
      assert.deepEqual(mix.snapshotSources, [binding.tableId], "只快照受影响来源");
      assert.ok(mix.readBatches >= 1 && mix.batchRows === mix.snapshotRows, "续读到完");
      assert.ok(mix.released && mix.sameSnapshot, "读完后释放同一快照句柄");
    } else {
      // 旧宿主保存后刷新：复用决定探针，取版本 + 核对 = 2 批，不再尝试快照；只逐表重读包件来源。
      assert.equal(afterSave.counters.batches, 2, "保存后刷新 = 取版本 + 核对");
      assert.deepEqual([mix.versions, mix.datasets, mix.opens, mix.releases], [2, 0, 0, 0], "旧宿主只走 data.versions，会话内不再尝试快照");
      assert.ok(mix.queries >= 1, "旧宿主重读包件来源的行页");
    }
  }
  const savedPackages = await packages();
  assert.deepEqual(savedPackages.map(row => row.id), priorPackages.map(row => row.id));
  for (const row of savedPackages) {
    const prior = priorPackages.find(item => item.id === row.id);
    if (row.id === packageId) {
      assert.equal(row.acceptance_date.slice(0, 10), date);
      assert.deepEqual(row, { ...prior, acceptance_date: row.acceptance_date, acceptance_evidence: note });
    } else assert.deepEqual(row, prior);
  }
  assert.equal(await at("transaction-identity").textContent(), "");
  evidence.save.verifiedMs = Date.now() - approvedAt;
}
