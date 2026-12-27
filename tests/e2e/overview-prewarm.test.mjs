import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { landedOnOverview, overviewPerfObserver } from "./overview-perf.mjs";
import { readPreparationEvidence, watchOverviewInteractive, waitForPreparationMeasure, PREWARM_MEASURE, PREWARM_INCOMPLETE_MEASURE } from "./overview-prewarm.mjs";

// #596 预热门禁的纯逻辑部分：帧内观察脚本与落地判定在 jsdom iframe / 假定位器上验证；真实 WPF 数字由 overview-perf.ps1 -Driver prewarm 产出。

const OVERVIEW_HTML = `<div id="workspace" aria-busy="true">
  <h2 id="panel-title">项目总览</h2><button data-section="overview" aria-pressed="true">项目总览</button><button id="ov-refresh" disabled>刷新（读取新版本）</button>
  <p id="ov-metrics-state">尚未读取。</p><table id="ov-revision-rows"></table><p id="ov-feedback"></p></div>`;
const macrotask = () => new Promise(resolve => setTimeout(resolve, 5));
const install = (window, fn) => window.eval("(" + fn.toString() + ")()");

/** 可信父页面 + 插件 iframe（window.top !== window）。jsdom 没有布局：按 hidden / [hidden] 给出 client rect，让“有布局”可被观察脚本看到。 */
function shell(body = "") {
  const dom = new JSDOM(`<!doctype html><body>${body}<iframe id="f"></iframe></body>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const frame = dom.window.document.getElementById("f").contentWindow;
  frame.Element.prototype.getClientRects = function () { return this.hidden || this.closest("[hidden]") ? [] : [{ width: 10, height: 10 }]; };
  return { dom, top: dom.window, frame };
}

test("帧内可交互观察：读取版本未发布、刷新不可用、工作区忙或没有布局时都不算；条件齐备后记录一次并停止观察；重复安装无副作用；主页面忽略", async () => {
  const { dom, top, frame } = shell();
  frame.document.body.innerHTML = OVERVIEW_HTML;
  install(frame, watchOverviewInteractive);
  const capture = frame.__pmvtOverviewInteractive;
  assert.ok(capture && Number.isFinite(capture.attachedAt));
  assert.equal(capture.interactiveAt, null, "尚未读取：不算可交互");
  const { document } = frame;
  document.getElementById("ov-metrics-state").textContent = "读取 read-1（2026-11-26T04:00:01.123Z）；“查看来源”";
  document.getElementById("ov-refresh").disabled = false;
  await macrotask();
  assert.equal(capture.interactiveAt, null, "工作区仍忙：不算可交互");
  document.getElementById("workspace").setAttribute("aria-busy", "false");
  document.getElementById("workspace").hidden = true;
  await macrotask();
  assert.equal(capture.interactiveAt, null, "没有布局（隐藏）：不算可交互");
  document.getElementById("workspace").hidden = false;
  await macrotask();
  assert.ok(Number.isFinite(capture.interactiveAt), "条件齐备：记录可交互时刻");
  const recorded = capture.interactiveAt;
  document.getElementById("ov-metrics-state").textContent = "读取 read-2（2026-11-26T04:00:02.000Z）；“查看来源”";
  await macrotask();
  assert.equal(capture.interactiveAt, recorded, "只记录第一次，之后不再观察");
  install(frame, watchOverviewInteractive);
  assert.equal(frame.__pmvtOverviewInteractive, capture, "重复安装不新建观察器");
  install(top, watchOverviewInteractive);
  assert.equal(top.__pmvtOverviewInteractive, undefined, "主页面不装观察器");
  dom.window.close();
});

test("帧内可交互观察：挂上时条件已满足则立即记录，不必等下一次变更", () => {
  const { dom, frame } = shell();
  frame.document.body.innerHTML = OVERVIEW_HTML.replace('aria-busy="true"', 'aria-busy="false"').replace(" disabled>", ">")
    .replace("尚未读取。", "读取 read-1（2026-11-26T04:00:01.123Z）；“查看来源”");
  const before = Date.now();
  install(frame, watchOverviewInteractive);
  const capture = frame.__pmvtOverviewInteractive;
  assert.ok(Number.isFinite(capture.interactiveAt) && capture.interactiveAt >= before);
  dom.window.close();
});

test("冷启标准测量读取与有界等待：成功 / 未成功 / 缺失分别如实返回，不把缺失当作 0", async () => {
  const entries = new Map();
  performance.getEntriesByName = (name, type) => (entries.get(name) ?? []).filter(entry => entry.entryType === type);
  try {
    globalThis.window = { __pmvtOverviewWire: { hooked: true, attachedAt: 1000, timeOrigin: 500, entries: [{ at: 1001, method: "snapshot.open" }] } };
    const names = { measure: PREWARM_MEASURE, incomplete: PREWARM_INCOMPLETE_MEASURE };
    assert.equal(await waitForPreparationMeasure({ ...names, timeoutMs: 0 }), "absent", "没有任何测量：缺失");
    entries.set(PREWARM_INCOMPLETE_MEASURE, [{ entryType: "measure", startTime: 1, duration: 2 }]);
    assert.equal(await waitForPreparationMeasure({ ...names, timeoutMs: 0 }), "incomplete");
    entries.set(PREWARM_MEASURE, [{ entryType: "measure", startTime: 10, duration: 250 }]);
    assert.equal(await waitForPreparationMeasure({ ...names, timeoutMs: 0 }), "complete");
    const evidence = await readPreparationEvidence(names);
    assert.deepEqual(evidence.prepare, { startTime: 10, duration: 250 });
    assert.equal(evidence.incompleteMeasures, 1);
    assert.equal(evidence.timeOrigin, performance.timeOrigin);
    assert.deepEqual(evidence.wire, { hooked: true, attachedAt: 1000, timeOrigin: 500, entries: [{ at: 1001, method: "snapshot.open" }] });
    globalThis.window = {};
    assert.equal((await readPreparationEvidence(names)).wire, null, "没有旁听就是 null，不是空列表");
  } finally {
    delete performance.getEntriesByName;
    delete globalThis.window;
  }
});

test("落地判定：以总览落地的打开（预热帧提升 / 0 预备冷读 / 旧宿主归一化前台）与真正手动启动（宿主缺能力 → 仪表盘）均以初始化状态为据；延迟 data.describe 不阻塞落地；没有旁听直接报错", async () => {
  const original = { raf: globalThis.requestAnimationFrame, window: globalThis.window };
  globalThis.requestAnimationFrame = fn => setTimeout(fn, 0);
  try {
    const fake = ({ title, wire }) => {
      const waits = [];
      const state = { title, wire };
      return { state, waits, locator(selector) {
        const chain = {
          filter: () => chain,
          waitFor: async () => { waits.push(selector); },
          evaluate: async (fn, arg) => { globalThis.window = { __pmvtOverviewWire: state.wire }; return fn(null, arg); },
          textContent: async () => (selector === "#panel-title" ? state.title : ""),
        };
        return chain;
      } };
    };
    const hooked = () => ({ hooked: true, entries: [], status: [{ text: "已读取工作区模型" }] });
    const prewarmed = fake({ title: "项目总览", wire: hooked() });
    const prewarmedLanding = await landedOnOverview(prewarmed, 1000);
    assert.equal(prewarmedLanding.onOverview, true);
    assert.deepEqual(prewarmed.waits, ['#workspace[aria-busy="false"]', "#model-state"]);
    const manual = fake({ title: "仪表盘", wire: hooked() });
    const manualLanding = await landedOnOverview(manual, 1000);
    assert.equal(manualLanding.onOverview, false, "只有真正手动启动（宿主缺能力）才是仪表盘；固定旧宿主 ff6300bf 归一化前台已直接进总览，不再按标题猜相位");
    const late = fake({ title: "仪表盘", wire: hooked() });
    setTimeout(() => { late.state.wire.entries.push({ method: "data.describe", result: {} }); }, 30);
    assert.equal((await landedOnOverview(late, 1000)).onOverview, false, "延迟诊断回执不改变已经落地的手动启动页面");
    const blind = fake({ title: "项目总览", wire: { hooked: false, entries: [] } });
    await assert.rejects(landedOnOverview(blind, 1000), /没有 SDK 旁听/);
  } finally {
    if (original.raf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = original.raf;
    if (original.window === undefined) delete globalThis.window; else globalThis.window = original.window;
  }
});

test("旁听脚本：主页面只记录“运行”的捕获点击；帧内挂钩 chrome.webview 并记录挂上时刻与 timeOrigin，回执按 requestId 关联", () => {
  const { dom, top, frame } = shell(`<button>运行</button><button>停止</button><button><span>运行</span></button>`);
  install(top, overviewPerfObserver);
  const click = target => target.dispatchEvent(new top.MouseEvent("click", { bubbles: true, cancelable: true }));
  const buttons = [...top.document.querySelectorAll("button")];
  click(buttons[1]);
  assert.equal(top.__pmvtRunClickedAt, undefined, "其它按钮不计");
  const before = Date.now();
  click(buttons[2].firstElementChild);
  assert.ok(Number.isFinite(top.__pmvtRunClickedAt) && top.__pmvtRunClickedAt >= before, "嵌套文本的“运行”按捕获阶段记录");
  assert.equal(top.__pmvtOverviewWire, undefined, "主页面不挂线路旁听");

  const posted = [];
  let listener = null;
  frame.chrome = { webview: {
    postMessage(message) { posted.push(message); },
    addEventListener(type, handler) { if (type === "message") listener = handler; },
  } };
  install(frame, overviewPerfObserver);
  const wire = frame.__pmvtOverviewWire;
  assert.equal(wire.hooked, true);
  assert.ok(Number.isFinite(wire.attachedAt) && Number.isFinite(wire.timeOrigin));
  frame.chrome.webview.postMessage({ requestId: "r1", method: "snapshot.open", params: { sources: [] } });
  frame.chrome.webview.postMessage("not-a-request");
  assert.equal(posted.length, 2, "原 postMessage 照常转发，不改消息");
  listener({ data: JSON.stringify({ requestId: "r1", result: { contract: "vibetable.plugin-snapshot.v1" } }) });
  listener({ data: { requestId: "unknown", result: {} } });
  assert.equal(JSON.stringify(wire.entries.map(entry => [entry.requestId, entry.method, entry.result?.contract])), JSON.stringify([["r1", "snapshot.open", "vibetable.plugin-snapshot.v1"]]));
  assert.ok(wire.entries[0].at >= wire.attachedAt, "回执时刻不早于挂上时刻");
  frame.document.body.innerHTML = '<button data-section="overview">项目总览</button><button id="ov-refresh">刷新</button>';
  const [nav, refresh] = frame.document.querySelectorAll("button");
  nav.dispatchEvent(new frame.MouseEvent("click", { bubbles: true }));
  refresh.dispatchEvent(new frame.MouseEvent("click", { bubbles: true }));
  assert.ok(Number.isFinite(frame.__pmvtPerfEvidence.clickedAt.open) && Number.isFinite(frame.__pmvtPerfEvidence.clickedAt.refresh));
  dom.window.close();
});
