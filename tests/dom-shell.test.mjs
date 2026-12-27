import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";
import { managerHost, managerTransport } from "./helpers/manager-host.mjs";
import { base as lookupBase, quantityFixture, document as lookupDocument, line as lookupLine, row as lookupRow } from "./helpers/overview-fixture.mjs";
import { transaction } from "../plugin/src/delivery-writes.ts";
import { catalogPlan } from "../plugin/src/catalog.ts";
import { freezeEdition } from "../plugin/src/reports/editions.ts";
import { buildBudgetReport } from "../plugin/src/reports/budget.ts";
import { confirmStandardTermsPlan } from "../plugin/src/domain/terms.ts";
import { MODEL_DECLARATION, TRANSACTIONS_DECLARATION } from "../plugin/src/domain/binding.ts";

/**
 * application 壳行为测试（无 skip）：
 * - 用仓库锁定的 esbuild 打包真实 plugin/src/app.ts（连带真实 @vibetable/plugin-sdk
 *   客户端实现，来自 .platform 固定源码包），在已安装 jsdom 的 iframe 中执行；
 * - 测试境界只 mock 宿主消息 transport：WebView2 的 chrome.webview 通道（数据面）
 *   与可信父页面 postMessage（presentation/UI 面）。SDK 的请求/回复/校验/订阅全部真实。
 * - 本文件的合成宿主没有真实的 CommandContext（无法提供 context.read 的权威内容）：对 SDK 的阶段确认（context.read）明确回
 *   plugin_api_unsupported，即真正缺能力的旧宿主 → 应用按手动启动（首屏仪表盘、初始化读完列表）走业务流程。
 *   宿主已确认前台的打开（预热帧提升 / 预热未完成被替换的新可见帧 / 固定旧宿主 ff6300bf 归一化前台 → 直接以项目总览落地并冷读）
 *   由 tests/surface-prewarm-shell.test.mjs 用同一真实 SDK 覆盖，这里不以 {} 假冒上下文（会被 SDK 归一化成前台）。
 * - 本文件不声称覆盖 WPF/WebView2 真实安装与集成（由维护者在真实宿主完成组合验证）。
 */

const root = join(fileURLToPath(new URL("..", import.meta.url)));
const pluginHtml = readFileSync(join(root, "plugin", "ui", "index.html"), "utf8");
const pluginCss = readFileSync(join(root, "plugin", "ui", "style.css"), "utf8");

// 真实源码打包：平台 CLI 同样用 esbuild 打包该入口；测试用 iife 以便作为经典脚本注入 jsdom。
const bundle = await build({
  entryPoints: [join(root, "plugin", "src", "app.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  write: false,
  logLevel: "silent",
  absWorkingDir: root,
});
const appCode = bundle.outputFiles[0].text;

const SURFACE_TOKEN = "pmvt-test-surface-token";
const PARENT_ORIGIN = "https://app.vibetable.local";
const SURFACE_CONTRACT = "vibetable.plugin-surface.v1";

function presentation(overrides = {}) {
  return {
    contract: "vibetable.plugin-theme.v1",
    mode: "light",
    locale: "zh-CN",
    density: "comfortable",
    variables: { "--vt-plugin-accent": "#336699" },
    ...overrides,
  };
}

async function flush(times = 3) {
  for (let index = 0; index < times; index++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 挂载真实壳：外层 jsdom 窗口扮演可信父页面，iframe 承载插件页面（parent !== self 与真实宿主一致）。 */
function mountShell({ theme = presentation(), describe, respond, navigate, frameSetup } = {}) {
  const virtualConsole = new VirtualConsole();
  const pageErrors = [];
  virtualConsole.on("jsdomError", (error) => pageErrors.push(String(error?.message ?? error)));
  const outer = new JSDOM(`<!doctype html><html><body><div id="host-root"></div></body></html>`, {
    url: `${PARENT_ORIGIN}/plugins`,
    runScripts: "dangerously",
    virtualConsole,
  });
  const outerWin = outer.window;
  const hostActions = [];
  const webviewPosted = [];
  let currentTheme = theme;

  const iframe = outerWin.document.createElement("iframe");
  outerWin.document.getElementById("host-root").appendChild(iframe);
  const inner = iframe.contentWindow;
  inner.structuredClone = structuredClone; // jsdom未提供此现代浏览器内建；真实WebView2使用原生实现。
  frameSetup?.(inner);

  const sendToPlugin = (payload) => inner.dispatchEvent(new outerWin.MessageEvent("message", {
    data: { contract: SURFACE_CONTRACT, surfaceToken: SURFACE_TOKEN, ...payload },
    origin: PARENT_ORIGIN,
    source: outerWin,
  }));

  // 可信父页面（presentation/UI 面）：ready 即推送主题快照；context.current / navigation.back 走 uiResponse。
  outerWin.postMessage = (message) => {
    if (!message || message.contract !== SURFACE_CONTRACT || message.surfaceToken !== SURFACE_TOKEN) return;
    if (message.event === "ready") sendToPlugin({ event: "themeChanged", payload: currentTheme });
    else if (message.event === "action") {
      const { method, requestId } = message.payload ?? {};
      hostActions.push(method);
      if (method === "context.current") sendToPlugin({ event: "uiResponse", payload: { requestId, result: currentTheme } });
      else if (method === "navigation.back") {
        const reply=navigate?.() ?? {result:{navigated:true}};
        const deliver=reply=>sendToPlugin({event:"uiResponse",payload:{requestId,...reply}});
        if(typeof reply.then === "function") void reply.then(deliver);else deliver(reply);
      }
      else sendToPlugin({ event: "uiResponse", payload: { requestId, result: {} } });
    }
  };

  // WebView2 数据面。旧宿主不提供 CommandContext，按手动启动流程验证。
  const replyTo = message => {
    const response = respond?.(message);
    if (response != null) return response;
    switch (message.method) {
      case "context.read": return { error: { code: "plugin_api_unsupported", message: "合成旧宿主没有 CommandContext" } };
      case "data.describe": return describe ? describe() : { result: { contract: "vibetable.plugin-data.v2", tables: [] } };
      case "storage.get": return { result: null };
      case "model.read": return { result: { contract: "vibetable.plugin-model.v1", status: "unconfigured", bindings: {} } };
      default: return { result: {} };
    }
  };
  inner.chrome = { webview: managerTransport(SURFACE_TOKEN, replyTo, { posted: webviewPosted, receiver: inner.JSON }) };

  // 真实页面结构 + 真实样式表（jsdom 不取外链子资源，改为内联注入同名规则；行为由注入的真实打包代码执行）。
  const html = pluginHtml
    .replace(/<link\s+rel="stylesheet"[^>]*>\s*/, "")
    .replace(/<script\s+type="module"[^>]*src="[^"]*dist\/app\.js"[^>]*><\/script>\s*/, "");
  inner.document.open();
  inner.document.write(html);
  inner.document.close();
  inner.name = SURFACE_TOKEN;

  const style = inner.document.createElement("style");
  style.textContent = pluginCss;
  inner.document.head.appendChild(style);

  const script = inner.document.createElement("script");
  script.textContent = appCode;
  inner.document.body.appendChild(script);

  const doc = inner.document;
  const shell = {
    doc,
    $: (id) => doc.getElementById(id),
    panel: (name) => doc.querySelector(`#workspace > section[data-panel="${name}"]`),
    navButton: (name) => doc.querySelector(`#nav [data-section="${name}"]`),
    diagnosticsText: () => [...doc.querySelectorAll("#diagnostics li")].map((li) => li.textContent),
    click: (element) => element.click(),
    type: (element, value) => { element.value = value; element.dispatchEvent(new inner.Event("input", { bubbles: true })); },
    key: (key) => doc.dispatchEvent(new inner.KeyboardEvent("keydown", { key, bubbles: true })),
    setTheme: (next) => { currentTheme = next; sendToPlugin({ event: "themeChanged", payload: next }); },
    hostActions,
    webviewPosted,
    pageErrors,
    displayOf: (element) => inner.getComputedStyle(element).display,
    close: () => outerWin.close(),
  };
  return shell;
}

function withShell(t, options = {}) {
  // node:test 会保留已执行的清理回调。关闭窗口后也要释放回调里的页面引用。
  let shell = mountShell(options);
  t.after(() => {
    try { shell.close(); }
    finally { shell = undefined; }
  });
  return shell;
}

const SECTIONS = ["dashboard", "overview", "projects", "planning", "delivery", "invoicing", "reports", "settings"];

test("壳结构：仪表盘与总览独立导航、未配置时禁写，未升级开票模型时保存禁用", async (t) => {
  const shell = withShell(t);
  await flush();
  assert.deepEqual(shell.pageErrors, []);
  const panels = [...shell.doc.querySelectorAll("#workspace > section[data-panel]")].map((panel) => panel.dataset.panel);
  assert.deepEqual(panels, SECTIONS);
  assert.deepEqual([...shell.doc.querySelectorAll("#nav [data-section]")].map((button) => button.dataset.section), SECTIONS);
  assert.ok(!shell.panel("dashboard").hidden);
  for (const name of SECTIONS.slice(1)) assert.ok(shell.panel(name).hidden, `${name} 初始应隐藏`);
  assert.equal(shell.$("panel-title").textContent, "仪表盘");
  assert.ok(shell.$("blocked-write").textContent.includes("业务保存已禁用"));
  assert.equal(shell.$("invoice-new").disabled, true, "核心业务写入阻断必须在 DOM 上可见");
});

test("启动期间禁用侧栏直到管理器初始化完成，但返回平台保持可用", async t => {
  let releaseModelRead;
  const modelRead = new Promise(resolve => { releaseModelRead = () => resolve({ result: { contract: "vibetable.plugin-model.v1", status: "unconfigured", bindings: {}, completed: 0, total: 250 } }); });
  const shell = withShell(t, { respond: message => message.method === "model.read" ? modelRead : undefined });
  // 初始 HTML 已明确禁用应用导航；平台返回动作不属于应用导航门禁。
  for (const name of SECTIONS) assert.equal(shell.navButton(name).disabled, true, `${name} 初始化前不可操作`);
  assert.equal(shell.$("back").disabled, false, "初始化前仍可返回平台");
  shell.click(shell.navButton("overview"));
  assert.ok(shell.panel("dashboard").hidden === false, "初始化前点击总览不应被静默接收或切换页面");
  await flush(10);
  assert.ok(shell.webviewPosted.some(message => message.method === "model.read"), "启动已进入真实模型初始化请求");
  for (const name of SECTIONS) assert.equal(shell.navButton(name).disabled, true, `${name} 初始化期间仍不可操作`);
  assert.equal(shell.$("back").disabled, false, "初始化期间仍可返回平台");
  shell.click(shell.$("back"));
  await flush(4);
  assert.ok(shell.hostActions.includes("navigation.back"), "初始化期间返回按钮仍实际调用宿主导航");
  assert.equal(shell.webviewPosted.filter(message => message.method === "data.describe").length, 0, "初始化和首屏不提前读取诊断目录");
  releaseModelRead();
  await flush(12);
  for (const name of SECTIONS) assert.equal(shell.navButton(name).disabled, false, `${name} 初始化完成后恢复可用`);
  assert.equal(shell.$("back").disabled, false, "初始化完成后返回仍可用");
  assert.equal(shell.$("panel-title").textContent, "仪表盘", "宿主缺能力（context.read → plugin_api_unsupported）的手动启动仍落在仪表盘");
  shell.click(shell.navButton("overview"));
  assert.equal(shell.panel("overview").hidden, false, "初始化完成后侧栏导航正常工作");
  assert.deepEqual(shell.pageErrors, []);
});

test("初始化并发（真实 SDK）：恢复存储未应答时模型读取已发出；两者落定前导航与写入不可操作；无待核验未知不补读", async (t) => {
  const host = managerHost();
  const gate = Promise.withResolvers();
  let hold = true;
  const issued = [];
  // 只扣住第一次 storage.get；之后（若有补读）照常同步应答
  const shell = withShell(t, { respond: message => { issued.push(message.method); return hold && message.method === "storage.get" ? gate.promise : host.respond(message); } });
  t.after(() => gate.resolve({ result: null }));
  await flush();
  assert.ok(issued.includes("storage.get") && issued.includes("model.read"), "存储仍在途时模型读取已发出：并发，不等存储应答");
  assert.ok(issued.indexOf("storage.get") < issued.indexOf("model.read"), "storage.get 先入队");
  assert.equal(issued.filter(method => method === "storage.get").length, 1);
  for (const name of SECTIONS) assert.equal(shell.navButton(name).disabled, true, `${name} 两者落定前不可操作`);
  assert.equal(shell.$("workspace").getAttribute("aria-busy"), "true", "初始化进行中");
  assert.deepEqual(shell.pageErrors, []);
  hold = false;
  gate.resolve({ result: null });
  await flush(12);
  for (const name of SECTIONS) assert.equal(shell.navButton(name).disabled, false, `${name} 初始化完成后恢复可用`);
  assert.equal(shell.$("workspace").getAttribute("aria-busy"), "false");
  assert.equal(shell.$("panel-title").textContent, "仪表盘");
  assert.equal(shell.$("record-save").disabled, true, "规则未确认：写入仍禁用（与旧路径一致）");
  assert.equal(issued.filter(method => method === "storage.get").length, 1, "确认无标识：不补读");
  assert.deepEqual(shell.pageErrors, []);
});

test("初始主题快照：mode/density/CSS 变量落到根元素", async (t) => {
  const shell = withShell(t, { theme: presentation({ mode: "dark", density: "compact", variables: { "--vt-plugin-accent": "#123456" } }) });
  await flush();
  assert.deepEqual(shell.pageErrors, []);
  assert.equal(shell.doc.documentElement.dataset.theme, "dark");
  assert.equal(shell.doc.documentElement.dataset.density, "compact");
  assert.equal(shell.doc.documentElement.style.getPropertyValue("--vt-plugin-accent"), "#123456");
});

test("主题变更：themeChanged 实时应用", async (t) => {
  const shell = withShell(t);
  await flush();
  assert.equal(shell.doc.documentElement.dataset.theme, "light");
  shell.setTheme(presentation({ mode: "dark", density: "compact", variables: { "--vt-plugin-accent": "#654321" } }));
  await flush();
  assert.deepEqual(shell.pageErrors, []);
  assert.equal(shell.doc.documentElement.dataset.theme, "dark");
  assert.equal(shell.doc.documentElement.dataset.density, "compact");
  assert.equal(shell.doc.documentElement.style.getPropertyValue("--vt-plugin-accent"), "#654321");
});

test("诊断成功：首屏不读数据目录（按需）；打开设置页时真实 SDK 经 chrome.webview 请求 data.describe 一次，列表落定、不锁导航、不改写状态区；切走再回来不重读", async (t) => {
  const shell = withShell(t, {
    describe: () => ({
      result: { contract: "vibetable.plugin-data.v2", tables: [{ collection: "tbl_demo", displayName: "合成示例表", schemaRevision: "r1" }] },
    }),
  });
  await flush();
  assert.deepEqual(shell.pageErrors, []);
  // 连接诊断只供设置页“连接诊断”列表消费：首屏不等待全目录（总览落地与就绪声明都不需要它），列表保留未检测占位。
  assert.equal(shell.webviewPosted.filter(message => message.method === "data.describe").length, 0, "首屏不读数据目录");
  assert.deepEqual(shell.diagnosticsText(), ["打开设置页时检测宿主能力。"]);
  const statusBefore = shell.$("status").textContent;
  shell.click(shell.navButton("settings"));
  await flush();
  const describes = shell.webviewPosted.filter(message => message.method === "data.describe");
  assert.equal(describes.length, 1);
  // jsdom iframe 跨 realm 对象原型不同，用 JSON 结构化比对避免误报。
  assert.deepEqual(JSON.parse(JSON.stringify(describes[0].params)), { accepts: ["vibetable.plugin-data.v2"] });
  const items = shell.diagnosticsText();
  assert.ok(items.some((text) => text.includes("✓ 数据目录") && text.includes("授权 1 张表")));
  assert.ok(items.some((text) => text.includes("✓ 业务写入门禁") && text.includes("权威规则确认")));
  assert.ok(items.some((text) => text.includes("✓ 领域规则版本") && text.includes("pmvt.rules.v1")));
  // 按需诊断不改写状态区（用户打开设置页时状态区可能是待核验事务等操作提示），也不锁导航 / 返回。
  assert.equal(shell.$("status").textContent, statusBefore, "按需诊断不改写状态区");
  assert.equal(shell.$("status").dataset.state, "info");
  assert.equal(shell.$("workspace").getAttribute("aria-busy"), "false");
  for (const name of SECTIONS) assert.equal(shell.navButton(name).disabled, false, `${name} 导航不应被禁用`);
  assert.equal(shell.$("back").disabled, false);
  assert.equal(shell.$("error").textContent, "");
  shell.click(shell.navButton("delivery"));
  await flush();
  shell.click(shell.navButton("settings"));
  await flush();
  assert.equal(shell.webviewPosted.filter(message => message.method === "data.describe").length, 1, "重复打开设置页不重读数据目录");
  assert.deepEqual(shell.diagnosticsText(), items, "诊断列表保留");
  assert.deepEqual(shell.pageErrors, []);
});

test("诊断失败：首屏不读；打开设置页后宿主拒绝进入诊断明细，✗ 明细留在列表，导航 / 返回可用、状态区不被改写", async (t) => {
  const shell = withShell(t, { describe: () => ({ error: { code: "plugin_source_denied", message: "宿主拒绝授权" } }) });
  await flush();
  assert.deepEqual(shell.pageErrors, []);
  assert.equal(shell.webviewPosted.filter(message => message.method === "data.describe").length, 0, "首屏不读数据目录");
  const statusBefore = shell.$("status").textContent;
  shell.click(shell.navButton("settings"));
  await flush();
  const items = shell.diagnosticsText();
  assert.ok(items.some((text) => text.includes("✗ 数据目录") && text.includes("不可用（plugin_source_denied：宿主拒绝授权）")));
  assert.equal(shell.$("status").textContent, statusBefore, "诊断失败也不改写状态区");
  assert.equal(shell.$("workspace").getAttribute("aria-busy"), "false");
  for (const name of SECTIONS) assert.equal(shell.navButton(name).disabled, false, `诊断失败后 ${name} 导航必须恢复`);
  assert.equal(shell.$("back").disabled, false, "诊断失败后返回平台必须可用");
  assert.ok(shell.$("leave").hidden);
  assert.deepEqual(shell.pageErrors, []);
});

test("导航切换：面板、标题、aria-pressed 与焦点同步", async (t) => {
  const shell = withShell(t);
  await flush();
  shell.click(shell.navButton("delivery"));
  await flush();
  assert.deepEqual(shell.pageErrors, []);
  assert.ok(!shell.panel("delivery").hidden);
  assert.ok(shell.panel("dashboard").hidden);
  assert.equal(shell.$("panel-title").textContent, "交付");
  assert.equal(shell.navButton("delivery").getAttribute("aria-pressed"), "true");
  assert.equal(shell.navButton("dashboard").getAttribute("aria-pressed"), "false");
  assert.equal(shell.doc.activeElement, shell.navButton("delivery"));
  shell.click(shell.navButton("reports"));
  await flush();
  assert.ok(!shell.panel("reports").hidden);
  assert.ok(shell.panel("delivery").hidden);
  assert.equal(shell.$("panel-title").textContent, "报表与模板");
});

test("脏草稿离开：取消保留草稿，焦点回到来源导航；hidden 态 computed display 为 none", async (t) => {
  const shell = withShell(t, { respond: managerHost().respond });
  await flush(8);
  // 真实 CSS 下 #leave { display:flex } 不得覆盖 [hidden]：隐藏态 computed display 必须是 none
  assert.equal(shell.displayOf(shell.$("leave")), "none");
  assert.equal(shell.displayOf(shell.panel("projects")), "none");
  shell.click(shell.navButton("projects"));
  await flush(8);
  assert.equal(shell.displayOf(shell.$("record-fields")), "grid");
  shell.type(shell.$("field-code"), "10.2215");
  assert.equal(shell.$("record-save").disabled, true);
  shell.click(shell.navButton("delivery"));
  await flush(8);
  assert.deepEqual(shell.pageErrors, []);
  assert.equal(shell.displayOf(shell.$("leave")), "flex", "打开的确认区应真实可见（flex）");
  assert.ok(shell.$("leave").hidden === false);
  assert.ok(shell.panel("delivery").hidden, "确认前不得切换面板");
  assert.equal(shell.doc.activeElement, shell.$("leave-cancel"));
  shell.click(shell.$("leave-cancel"));
  await flush(8);
  assert.equal(shell.displayOf(shell.$("leave")), "none");
  assert.ok(shell.$("leave").hidden);
  assert.ok(!shell.panel("projects").hidden, "取消后仍停留在开票面板");
  assert.equal(shell.$("field-code").value, "10.2215", "取消必须保留草稿");
  assert.equal(shell.doc.activeElement, shell.navButton("delivery"), "焦点应恢复到触发导航的按钮");
});

test("脏草稿离开：Escape 取消、恢复焦点且不丢草稿", async (t) => {
  const shell = withShell(t, { respond: managerHost().respond });
  await flush(8);
  shell.click(shell.navButton("projects"));
  await flush(8);
  shell.type(shell.$("field-code"), "2+8");
  shell.click(shell.navButton("dashboard"));
  await flush(8);
  assert.ok(!shell.$("leave").hidden);
  shell.key("Escape");
  await flush(8);
  assert.deepEqual(shell.pageErrors, []);
  assert.ok(shell.$("leave").hidden);
  assert.equal(shell.displayOf(shell.$("leave")), "none", "Escape 后 computed display 恢复 none");
  assert.ok(!shell.panel("projects").hidden);
  assert.equal(shell.$("field-code").value, "2+8");
  assert.equal(shell.doc.activeElement, shell.navButton("dashboard"), "Escape 后焦点恢复到来源按钮");
});

test("脏草稿离开：放弃清空草稿并完成切换，切回不再确认", async (t) => {
  const shell = withShell(t, { respond: managerHost().respond });
  await flush(8);
  shell.click(shell.navButton("projects"));
  await flush(8);
  shell.type(shell.$("field-code"), "10.2215");
  shell.click(shell.navButton("delivery"));
  await flush(8);
  shell.click(shell.$("leave-confirm"));
  await flush(8);
  assert.deepEqual(shell.pageErrors, []);
  assert.ok(shell.$("leave").hidden);
  assert.ok(!shell.panel("delivery").hidden, "确认后完成切换");
  assert.equal(shell.$("field-code").value, "", "放弃必须清空草稿");
  shell.click(shell.navButton("projects"));
  await flush(8);
  assert.ok(shell.$("leave").hidden, "草稿已丢弃，切回不得再次确认");
  assert.ok(!shell.panel("projects").hidden);
  assert.ok(!shell.$("record-fields").hidden);
  assert.equal(shell.$("field-code").value, "");
});

test("返回平台：经真实 SDK navigation.back；脏草稿需确认，实际关闭前不提前清空", async (t) => {
  const shell = withShell(t, { respond: managerHost().respond });
  await flush(8);
  shell.click(shell.$("back"));
  await flush(8);
  assert.deepEqual(shell.pageErrors, []);
  assert.equal(shell.hostActions.filter((method) => method === "navigation.back").length, 1);
  assert.ok(shell.$("leave").hidden, "无草稿时返回不得弹确认");
  shell.click(shell.navButton("projects"));
  await flush(8);
  shell.type(shell.$("field-code"), "3");
  shell.click(shell.$("back"));
  await flush(8);
  assert.ok(!shell.$("leave").hidden);
  assert.equal(shell.hostActions.filter((method) => method === "navigation.back").length, 1, "确认前不得返回平台");
  shell.click(shell.$("leave-cancel"));
  await flush(8);
  shell.click(shell.$("back"));
  await flush(8);
  assert.ok(!shell.$("leave").hidden);
  shell.click(shell.$("leave-confirm"));
  await flush(8);
  assert.equal(shell.hostActions.filter((method) => method === "navigation.back").length, 2, "丢弃草稿后才发起返回平台");
  assert.equal(shell.$("field-code").value, "3", "Host真正关闭页面前保留原内容，返回失败时仍可恢复");
});

test("建档查找只过滤本地资料，翻页和查找不替换正编辑的记录，保存核对显示实际影响", async t => {
  const host = managerHost();
  host.rows.set("projects", Array.from({ length: 56 }, (_, index) => ({
    id: "project-" + index, values: { code: "SYN-" + index, name: "演示项目 " + index },
  })));
  const shell = withShell(t, { respond: host.respond });
  const list = () => [...shell.doc.querySelectorAll("#record-list button")];
  await flush(8);
  assert.equal(shell.$("settings-shortcut").hidden, false);
  shell.click(shell.$("settings-shortcut"));
  await flush(8);
  assert.equal(shell.panel("settings").hidden, false);
  assert.equal(shell.doc.activeElement, shell.$("model-summary"));
  shell.click(shell.$("rules-configure"));
  await flush(8);
  shell.click(shell.navButton("projects"));
  assert.equal(shell.$("settings-shortcut").hidden, true);
  assert.equal(shell.$("field-code").required, true);
  assert.equal(shell.$("field-name").required, true);
  assert.equal(list().length, 50);
  assert.match(shell.$("record-pages").textContent, /1–50 \/ 56/);
  const reads = () => host.calls.filter(call => call.method === "data.query").length;
  const initial = reads();
  shell.click(shell.$("record-pages").querySelector("button:last-child"));
  assert.equal(list().length, 6);
  shell.click(list()[5]);
  await flush(8);
  assert.equal(list()[5].getAttribute("aria-current"), "true");
  assert.equal(shell.$("record-heading").textContent, "查看 / 编辑项目");
  assert.match(shell.$("record-selection").textContent, /SYN-55/);
  shell.type(shell.$("field-name"), "演示修改");
  shell.type(shell.$("record-search"), "未匹配");
  assert.equal(list().length, 0);
  assert.match(shell.$("record-count").textContent, /没有匹配/);
  shell.type(shell.$("record-search"), "syn-55");
  assert.equal(list().length, 1);
  assert.equal(list()[0].getAttribute("aria-current"), "true");
  assert.equal(shell.$("record-pages").hidden, true);
  assert.equal(shell.$("field-name").value, "演示修改");
  assert.equal(reads(), initial);
  shell.click(shell.$("record-save"));
  await flush(8);
  assert.equal(shell.$("record-search").disabled, true);
  assert.equal(shell.$("settings-shortcut").textContent, "核对保存预览");
  shell.click(shell.$("settings-shortcut"));
  await flush(8);
  assert.equal(shell.doc.activeElement, shell.$("transaction-state"));
  assert.match(shell.$("transaction-summary").textContent, /更新项目 1 条/);
  assert.match(shell.$("transaction-effects").textContent, /tbl_projects \/ project-55/);
  assert.equal(host.calls.some(call => call.method === "transaction.submit"), false);
  shell.click(shell.$("transaction-discard"));
  await flush(8);
  assert.equal(shell.$("transaction-summary").textContent, "");
  shell.click(shell.navButton("projects"));
  assert.equal(shell.$("field-name").value, "演示修改");
  assert.equal(shell.$("leave").hidden, true);
  assert.deepEqual(shell.pageErrors, []);
});

test("建档必填项只有空格时阻止预览并保留错误说明和用户输入", async t => {
  const host = managerHost(), shell = withShell(t, { respond: host.respond });
  await flush(8);
  shell.click(shell.$("rules-configure"));
  await flush(8);
  shell.click(shell.navButton("projects"));
  shell.type(shell.$("field-code"), "   ");
  shell.type(shell.$("field-name"), "合成项目");
  shell.click(shell.$("record-save"));
  await flush(8);
  assert.equal(shell.$("field-code").getAttribute("aria-invalid"), "true");
  assert.match(shell.$("feedback-code").textContent, /必须明确/);
  assert.equal(shell.$("field-name").value, "合成项目");
  assert.equal(host.calls.some(call => call.method === "transaction.preview"), false);
  assert.equal(host.getPending(), null);
  assert.deepEqual(shell.pageErrors, []);
});

test("设置：模型未完成不能登记规则；原生取消/partial精确显示并仅允许显式恢复", async t=>{
  const host=managerHost({configured:false,configureCancelled:true});const shell=withShell(t,{respond:host.respond});await flush(8);
  assert.equal(shell.$("rules-configure").disabled,true);assert.equal(shell.$("record-save").disabled,true);
  assert.equal(shell.$("model-repair").disabled,true,"未配置时不得提供修复");
  shell.click(shell.navButton("settings"));shell.click(shell.$("model-map"));await flush(8);
  assert.deepEqual(JSON.parse(JSON.stringify(host.calls.find(call=>call.method==="model.configure").params)),{mode:"map"});
  assert.match(shell.$("model-state").textContent,/partial.*2\/250/);assert.equal(shell.$("record-save").disabled,true);
  assert.equal(shell.$("model-repair").disabled,true,"处理中状态不得提供修复");
  assert.equal(host.calls.filter(call=>call.method==="model.configure").length,1);
  shell.click(shell.$("model-status"));await flush();assert.equal(host.calls.at(-1).method,"model.status");
  assert.equal(host.calls.filter(call=>call.method==="transaction.configure").length,0);
});

test("设置：登记manifest同一规则、canonical映射可查看；权限拒绝保持禁写", async t=>{
  const host=managerHost({rulesDenied:true});const shell=withShell(t,{respond:host.respond});await flush(8);
  assert.match(shell.$("model-bindings").textContent,/projects → tbl_projects/);assert.match(shell.$("model-bindings").textContent,/code → fld_projects_code/);
  assert.equal(shell.$("model-repair").disabled,false,"健康已绑定状态提供显式安全换绑");
  assert.equal(shell.$("model-diagnostics").hidden,true,"健康状态不显示诊断列表");
  shell.click(shell.$("rules-configure"));await flush(8);
  assert.deepEqual(JSON.parse(JSON.stringify(host.calls.find(call=>call.method==="transaction.configure").params.declaration)),TRANSACTIONS_DECLARATION);
  assert.match(shell.$("error").textContent,/合成权限拒绝/);assert.equal(shell.$("record-save").disabled,true);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);
});

test("stale 绑定：诊断定位逻辑键/旧canonical/中文原因，禁写禁规则，修复入口可用",async t=>{
  const host=managerHost({stale:true});const shell=withShell(t,{respond:host.respond});await flush(8);
  shell.click(shell.$("model-read"));await flush(8);
  assert.equal(shell.$("status").textContent,"","重读后仅显示当前绑定状态及下一步");
  assert.equal(host.model().status,"stale");
  assert.match(shell.$("model-summary").textContent,/绑定已失效/);
  assert.match(shell.$("model-summary").textContent,/请修复映射/);
  assert.equal(shell.$("model-diagnostics").hidden,false);
  const items=[...shell.doc.querySelectorAll("#model-diagnostics li")].map(li=>li.textContent);
  assert.equal(items.length,2);
  assert.match(items[0],/项目 · 项目编号（projects\.code）/);
  assert.match(items[0],/tbl_projects\/fld_projects_code/);
  assert.match(items[0],/原字段不存在或物理标识已变化/);
  assert.match(items[1],/条款草稿（terms_drafts）/);
  assert.match(items[1],/tbl_terms_drafts/);
  assert.match(items[1],/原表不存在或物理标识已变化/);
  assert.match(shell.$("blocked-write").textContent,/绑定已失效/);
  assert.equal(shell.$("rules-configure").disabled,true);
  assert.equal(shell.$("record-save").disabled,true);
  assert.equal(shell.$("model-repair").disabled,false);
  assert.equal(shell.$("terms-note").disabled,false,"stale 不阻断表单输入，未保存内容不丢");
  assert.equal(host.calls.filter(call=>call.method==="transaction.configure").length,0);
  assert.deepEqual(shell.pageErrors,[]);
});

test("修复映射：真实SDK mode=repair，成功后重读权威、需重新确认规则，未保存输入保留",async t=>{
  const host=managerHost({stale:true});const shell=withShell(t,{respond:host.respond});await flush(8);
  shell.click(shell.navButton("projects")); await flush(8);
  assert.equal(shell.panel("projects").hidden, false);
  shell.type(shell.$("terms-note"),"修复期间保留的条款说明");
  shell.click(shell.navButton("settings")); await flush(8);
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.panel("settings").hidden, false);
  shell.click(shell.$("model-repair"));await flush(8);
  const configure=host.calls.filter(call=>call.method==="model.configure");
  assert.equal(configure.length,1);
  assert.deepEqual(JSON.parse(JSON.stringify(configure[0].params)),{mode:"repair"});
  const methods=host.calls.map(call=>call.method);
  assert.ok(methods.indexOf("model.configure")<methods.lastIndexOf("model.read"),"修复后必须真实重读权威");
  assert.match(shell.$("model-summary").textContent,/表组已配置/);
  assert.equal(shell.$("model-diagnostics").hidden,true);
  assert.ok(shell.$("model-bindings").textContent.includes("fld_projects_code_repaired"),"重读后展示新 canonical");
  assert.equal(shell.$("rules-configure").disabled,false);
  assert.equal(shell.$("record-save").disabled,true,"修复成功不恢复写权限，需重新确认规则");
  assert.equal(shell.$("terms-note").value,"修复期间保留的条款说明");
  shell.click(shell.$("rules-configure"));await flush(8);
  assert.equal(shell.$("record-save").disabled,false,"按既有规则确认流程恢复保存");
  assert.deepEqual(shell.pageErrors,[]);
});

test("修复映射取消/失败/旧宿主能力缺失：不恢复写权限、不丢输入，stale 诊断保留",async t=>{
  for(const outcome of ["cancel","error","unsupported"]) {
    const host=managerHost({stale:true,repairResult:outcome});
    const shell=withShell(t,{respond:host.respond});await flush(8);
    shell.click(shell.navButton("settings"));
    shell.type(shell.$("terms-note"),`保留-${outcome}`);
    shell.click(shell.$("model-repair"));await flush(8);
    assert.equal(host.calls.filter(call=>call.method==="model.configure").length,1);
    assert.equal(host.model().status,"stale");
    assert.match(shell.$("model-summary").textContent,/绑定已失效/);
    assert.equal(shell.$("model-diagnostics").hidden,false);
    assert.equal(shell.$("rules-configure").disabled,true);
    assert.equal(shell.$("record-save").disabled,true);
    assert.equal(shell.$("terms-note").value,`保留-${outcome}`);
    if(outcome==="error") assert.match(shell.$("error").textContent,/合成宿主拒绝修复/);
    if(outcome==="unsupported") {assert.match(shell.$("error").textContent,/plugin_capability_invalid|修复能力/);assert.match(shell.$("error").textContent,/#554/);}
    assert.equal(host.calls.filter(call=>call.method==="transaction.configure").length,0);
    assert.deepEqual(shell.pageErrors,[]);
  }
});

test("stale 首屏：恢复存储被拒不丢诊断，未知待核验不当无待核验，修复后先重读再开放",async t=>{
  const host=managerHost({stale:true});
  const shell=withShell(t,{respond:host.respond});await flush(8);
  assert.ok(host.calls.some(call=>call.method==="storage.get"&&call.params.key==="pmvt.pending_transaction.v1"));
  assert.match(shell.$("model-summary").textContent,/绑定已失效/);
  assert.equal(shell.$("model-diagnostics").hidden,false);
  assert.match(shell.$("transaction-state").textContent,/恢复标识暂不可读/);
  assert.match(shell.$("transaction-state").textContent,/不会当作无待核验/);
  assert.match(shell.$("blocked-write").textContent,/绑定已失效/);
  assert.equal(shell.$("record-save").disabled,true);
  assert.equal(shell.$("rules-configure").disabled,true);
  assert.equal(shell.$("model-repair").disabled,false,"未知待核验不得阻断修复出口");
  assert.equal(shell.$("transaction-recover").disabled,true,"未知请求ID不可核验");
  assert.deepEqual(shell.pageErrors,[]);
  shell.click(shell.$("model-repair"));await flush(8);
  assert.equal(host.model().status,"completed");
  assert.equal(shell.$("transaction-state").textContent,"没有待处理事务","修复后先重读技术 pending");
  shell.click(shell.$("rules-configure"));await flush(8);
  assert.equal(shell.$("record-save").disabled,false,"重读成功且规则确认后才开放写入");
  assert.deepEqual(shell.pageErrors,[]);
});

test("修复后恢复存储仍失败：错误不吞、写入保持禁用，直到重读成功",async t=>{
  const host=managerHost({stale:true,repairStorage:"failed"});
  const shell=withShell(t,{respond:host.respond});await flush(8);
  assert.match(shell.$("transaction-state").textContent,/恢复标识暂不可读/);
  shell.click(shell.$("model-repair"));await flush(8);
  assert.equal(host.model().status,"completed");
  assert.match(shell.$("model-summary").textContent,/表组已配置/);
  assert.match(shell.$("error").textContent,/合成修复后存储仍失败/,"真实存储错误必须上抛");
  assert.match(shell.$("transaction-state").textContent,/恢复标识暂不可读/);
  shell.click(shell.$("rules-configure"));await flush(8);
  assert.equal(shell.$("record-save").disabled,true,"待核验未知时规则确认不得开放写入");
  assert.equal(shell.$("terms-save").disabled,true);
  assert.deepEqual(shell.pageErrors,[]);
});

test("非法恢复标识：报错保留现场，确认规则后仍无预览/写入，原值不被覆盖，重新读取与修复均安全",async t=>{
  for(const marker of [{requestId:"existing-request",phase:"invalid"},{requestId:"",phase:"prepared"},{requestId:"existing-request"},{requestId:"existing-request",phase:null},{requestId:"existing-request",phase:["prepared"]},{requestId:"   ",phase:"prepared"}]) {
    const host=managerHost({saved:marker});
    const shell=withShell(t,{respond:host.respond});await flush(8);
    assert.match(shell.$("error").textContent,/事务恢复标识无效/,`启动即报错：${JSON.stringify(marker)}`);
    assert.equal(host.model().status,"completed","模型仍可读，诊断不丢");
    assert.match(shell.$("transaction-state").textContent,/恢复标识暂不可读或无效/);
    assert.equal(shell.$("record-save").disabled,true);
    assert.equal(shell.$("terms-save").disabled,true);
    assert.equal(shell.$("transaction-discard").disabled,true,"未知请求不得提供放弃入口");
    shell.click(shell.$("rules-configure"));await flush(8);
    assert.equal(host.calls.filter(call=>call.method==="transaction.configure").length,1,"规则确认本身不受影响");
    assert.equal(shell.$("record-save").disabled,true,"确认规则后仍不得开放写入");
    assert.match(shell.$("model-summary").textContent,/保存校验已确认/);
    assert.doesNotMatch(shell.$("model-summary").textContent,/可保存/);
    shell.click(shell.$("record-save"));await flush(8);
    assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,0,"不得生成新预览");
    assert.equal(host.calls.filter(call=>call.method==="storage.set"||call.method==="storage.delete").length,0,"不得覆盖或删除原恢复标识");
    assert.deepEqual(host.getPending(),marker,"原值逐字保留");
    shell.click(shell.$("model-read"));await flush(8);
    assert.match(shell.$("error").textContent,/事务恢复标识无效/,"重新读取仍安全且继续阻断");
    shell.click(shell.$("model-repair"));await flush(8);
    assert.equal(host.calls.filter(call=>call.method==="model.configure").length,1);
    assert.match(shell.$("error").textContent,/事务恢复标识无效/,"修复后重读恢复标识仍非法时同样阻断");
    assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,0);
    assert.equal(host.calls.filter(call=>call.method==="storage.set"||call.method==="storage.delete").length,0);
    assert.deepEqual(host.getPending(),marker);
    assert.deepEqual(shell.pageErrors,[]);
  }
});

test("待处理事务期间修复映射与建表同受保护，放弃未提交预览后才可用",async t=>{
  const host=managerHost({saved:{requestId:"original-request",phase:"prepared"}});const shell=withShell(t,{respond:host.respond});await flush(8);
  assert.equal(shell.$("model-repair").disabled,true,"待处理事务期间禁止换绑");
  assert.equal(shell.$("model-create").disabled,true);
  assert.equal(shell.$("transaction-identity").textContent,"original-request");
  // 冷重开的 prepared 记录只有请求身份：先「核验保存结果」确认宿主状态，才允许放弃。
  assert.equal(shell.$("transaction-discard").disabled,true,"核验前不能放弃");
  shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(shell.$("transaction-discard").disabled,false);
  shell.click(shell.$("transaction-discard"));await flush(8);
  assert.equal(shell.$("model-repair").disabled,false,"放弃未提交预览后可修复");
  assert.deepEqual(shell.pageErrors,[]);
});

test("真实SDK transport：建档preview/submit顺序，unknown保留字段与原ID，recover applied才显示保存", async t=>{
  const host=managerHost();const shell=withShell(t,{respond:host.respond});await flush(8);
  shell.click(shell.$("rules-configure"));await flush(8);
  assert.equal(shell.$("record-save").disabled,false);
  shell.type(shell.$("field-code"),"SYN-P-01");shell.type(shell.$("field-name"),"合成项目");shell.click(shell.$("record-save"));await flush(8);
  assert.equal(host.getPending().phase,"prepared");assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);
  const preview=host.calls.find(call=>call.method==="transaction.preview");assert.equal(preview.params.plan.operations[0].entity,"projects");
  assert.equal(shell.$("transaction-submit").disabled,false);shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.getPending().phase,"submitted");assert.equal(shell.$("field-code").value,"SYN-P-01");assert.equal(shell.$("record-save").disabled,true);assert.equal(shell.$("record-new").disabled,true);
  assert.match(shell.$("status").textContent,/未获得 applied/);shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,1);assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.equal(host.calls.find(call=>call.method==="transaction.status").params.requestId,"original-request");
  host.markApplied();shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.getPending(),null);assert.match(shell.$("status").textContent,/已应用/);assert.equal(shell.$("record-save").disabled,false);assert.deepEqual(shell.pageErrors,[]);
});

test("关闭重开：仅恢复技术requestId，不自动预览或重提；原生明确拒绝可退出但不当成功", async t=>{
  const host=managerHost({saved:{requestId:"original-request",phase:"submitted"}});const shell=withShell(t,{respond:host.respond});await flush(8);
  assert.match(shell.$("transaction-identity").textContent,/original-request/);assert.equal(shell.$("record-save").disabled,true);assert.equal(shell.$("transaction-discard").disabled,true);
  shell.click(shell.$("transaction-recover"));await flush();assert.equal(host.calls.filter(call=>call.method==="transaction.preview"||call.method==="transaction.submit").length,0);
  shell.click(shell.navButton("settings"));host.markApplied();shell.click(shell.$("transaction-recover"));await flush(8);
  assert.match(shell.$("status").textContent,/原请求已应用/);assert.equal(shell.navButton("settings").getAttribute("aria-pressed"),"true");assert.equal(host.getPending(),null);
  const cancelHost=managerHost({submit:"cancelled"});const cancelled=withShell(t,{respond:cancelHost.respond});await flush(8);cancelled.click(cancelled.$("rules-configure"));await flush(8);cancelled.type(cancelled.$("field-code"),"SYN-CANCEL");cancelled.type(cancelled.$("field-name"),"合成取消项目");cancelled.click(cancelled.$("record-save"));await flush(8);cancelled.click(cancelled.$("transaction-submit"));await flush(8);
  assert.equal(cancelHost.getPending().phase,"prepared");assert.match(cancelled.$("status").textContent,/宿主明确拒绝/);assert.equal(cancelled.$("record-save").disabled,true);assert.equal(cancelled.$("transaction-discard").disabled,false);assert.equal(cancelHost.calls.filter(call=>call.method==="transaction.submit").length,1);cancelled.click(cancelled.$("transaction-discard"));await flush(8);assert.equal(cancelHost.getPending(),null);assert.equal(cancelled.$("record-save").disabled,false);
});

async function prepareActualInvoice(t, {submit = "applied", respond} = {}) {
  const newIds = {};
  const host = managerHost({submit, newIds});
  const shell = withShell(t, {respond: message => respond?.(message) ?? host.respond(message)});
  await flush(8);
  shell.click(shell.$("rules-configure"));
  await flush(8);
  shell.click(shell.navButton("invoicing"));
  await flush(8);
  const readCollections = () => host.calls.filter(call => call.method === "data.query").map(call => call.params.collection);
  assert.equal(shell.$("invoice-new").disabled, false, shell.$("error").textContent || shell.$("invoice-feedback").textContent);
  selectValue(shell, "invoice-view", "actual");
  shell.click(shell.$("invoice-new"));
  shell.type(shell.$("invoice-number"), "SYN-RAW");
  shell.type(shell.$("invoice-date"), "2026-01-02");
  shell.type(shell.$("invoice-line-name"), "合成票面");
  shell.type(shell.$("invoice-line-unit"), "件");
  shell.type(shell.$("invoice-line-quantity"), "10");
  shell.type(shell.$("invoice-line-net"), "99.99");
  shell.type(shell.$("invoice-line-tax-amount"), "0");
  shell.type(shell.$("invoice-line-gross"), "99.99");
  shell.click(shell.$("invoice-line-add"));
  shell.click(shell.$("invoice-save"));
  await flush(8);
  assert.equal(host.getPending()?.phase, "prepared", shell.$("error").textContent);
  assert.equal(host.getPending().requestId, "original-request");
  const operations = host.calls.findLast(call => call.method === "transaction.preview").params.plan.operations;
  function publishInvoice() {
    const head = operations.find(op => op.entity === "actual_invoices");
    const line = operations.find(op => op.entity === "actual_invoice_lines");
    newIds.actual_invoices = {[head.tempId]: "invoice-synthetic"};
    host.rows.set(head.entity, [{id: "invoice-synthetic", values: head.values}]);
    host.rows.set(line.entity, [{id: "line-synthetic", values: {...line.values, invoice: "invoice-synthetic"}}]);
  }
  shell.click(shell.navButton("settings"));
  return {host, shell, readCollections, publishInvoice};
}

test("开票应用且权威刷新成功后返回已加载视图，手动重入仍查询宿主", async t => {
  let hold = false;
  let releaseRead;
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const {host, shell, readCollections, publishInvoice} = await prepareActualInvoice(t, {
    respond(message) {
      if (hold && message.method === "data.query" && message.params.collection === "tbl_actual_invoices")
        return readGate.then(() => host.respond(message));
    }
  });
  const previousReads = readCollections().length;
  publishInvoice();
  hold = true;
  shell.click(shell.$("transaction-submit"));
  await flush(8);
  assert.equal(shell.navButton("settings").getAttribute("aria-pressed"), "true");
  assert.equal(shell.$("workspace").getAttribute("aria-busy"), "true");
  assert.equal(shell.$("invoice-refresh").disabled, true);
  assert.match(shell.$("status").textContent, /保存已应用/, "权威读取未返回时已经收到保存回执");
  assert.match(shell.$("transaction-state").textContent, /没有待处理事务/);
  assert.equal(shell.$("transaction-submit").disabled, true);

  hold = false;
  releaseRead();
  await flush(8);
  assert.match(shell.$("status").textContent, /保存已应用/);
  assert.equal(host.getPending(), null);
  assert.equal(shell.$("workspace").getAttribute("aria-busy"), "false");
  assert.equal(shell.$("invoice-refresh").disabled, false);
  assert.equal(shell.navButton("invoicing").getAttribute("aria-pressed"), "true");
  assert.equal(shell.doc.activeElement, shell.navButton("invoicing"));
  assert.match(shell.$("invoice-list").textContent, /SYN-RAW/);
  const postSaveReads = readCollections().slice(previousReads);
  assert.equal(postSaveReads.length, 28);
  assert.equal(new Set(postSaveReads).size, 28);
  shell.click(shell.navButton("projects"));
  shell.click(shell.navButton("invoicing"));
  await flush(8);
  assert.deepEqual(readCollections().slice(previousReads + 28), postSaveReads);
  assert.deepEqual(shell.pageErrors, []);
});

function invoiceCorrectionHost() {
  const host = managerHost();
  host.rows.set("actual_invoices", [{id: "invoice-synthetic", values: {
    invoice_no: "SYN-CORRECTION", direction: "blue", date: "2026-01-02", currency: "CNY", sign_convention: "signed",
  }}]);
  host.rows.set("actual_invoice_lines", [{id: "line-synthetic", values: {
    invoice: "invoice-synthetic", order: 1, face_name: "合成票面", quantity: "1",
    net_amount: "1000", tax_amount: "0", gross_amount: "1000",
  }}]);
  return host;
}

test("开票更正缺必填项时解锁表单并聚焦本次首错，补齐后才向宿主预览", async t => {
  const host = invoiceCorrectionHost();
  const shell = withShell(t, {respond: host.respond});
  await flush(8);
  shell.click(shell.$("rules-configure"));
  await flush(8);
  shell.click(shell.navButton("invoicing"));
  await flush(8);
  selectValue(shell, "invoice-view", "actual");
  shell.click(shell.doc.querySelector("#invoice-list button"));
  shell.click([...shell.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "有依据更正"));

  const preview = shell.$("invoice-save"), date = shell.$("invoice-date"), evidence = shell.$("invoice-evidence");
  shell.type(date, "");
  date.dispatchEvent(new shell.doc.defaultView.KeyboardEvent("keydown", {key: "Enter", ctrlKey: true, bubbles: true, cancelable: true}));
  await flush();
  assert.equal(date.getAttribute("aria-invalid"), "true");
  assert.equal(shell.doc.activeElement === date, true, "先聚焦未填写的票据日期");
  assert.equal(evidence.getAttribute("aria-invalid"), null);

  shell.type(date, "2026-03-02");
  preview.focus();
  shell.click(preview);
  await flush();
  assert.equal(date.value, "2026-03-02");
  assert.equal(date.getAttribute("aria-invalid"), null);
  assert.equal(evidence.getAttribute("aria-invalid"), "true");
  assert.equal(shell.$("invoice-editor").disabled, false);
  assert.equal(shell.doc.activeElement === evidence, true, "解锁后聚焦本次未填写的更正依据");
  assert.equal(host.calls.some(call => call.method === "transaction.preview"), false);
  assert.equal(host.getPending(), null);

  shell.type(evidence, "复核原票日期");
  shell.click(preview);
  await flush(8);
  assert.equal(evidence.getAttribute("aria-invalid"), null);
  assert.equal(host.getPending()?.phase, "prepared");
  assert.deepEqual(shell.pageErrors, []);
});

test("开票应用后读取失败停留设置并报告已应用，清除旧表单和待处理事务", async t => {
  let failRead = false;
  const {host, shell, publishInvoice} = await prepareActualInvoice(t, {
    respond(message) {
      if (failRead && message.method === "data.query" && message.params.collection === "tbl_actual_invoices")
        return {error:{code:"plugin_read_denied", message:"合成的保存后读权限错误"}};
    }
  });
  publishInvoice();
  failRead = true;
  shell.click(shell.$("transaction-submit"));
  await flush(8);
  assert.equal(shell.navButton("settings").getAttribute("aria-pressed"), "true");
  assert.match(shell.$("error").textContent, /保存已应用.*刷新失败/);
  assert.equal(host.getPending(), null);
  assert.equal(shell.$("invoice-number").value, "");
  assert.equal(shell.$("invoice-save").disabled, true);
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 1);
});

test("开票原生取消或未知时保留设置、表单和请求，只有本会话查到应用才返回", async t => {
  for (const [submit, phase] of [["cancelled", "prepared"], ["unknown", "submitted"]]) {
    const {host, shell, readCollections, publishInvoice} = await prepareActualInvoice(t, {submit});
    const previousReads = readCollections().length;
    shell.click(shell.$("transaction-submit"));
    await flush(8);
    assert.equal(shell.navButton("settings").getAttribute("aria-pressed"), "true");
    assert.equal(shell.$("invoice-number").value, "SYN-RAW");
    assert.deepEqual(JSON.parse(JSON.stringify(host.getPending())), {phase, requestId:"original-request"});
    assert.equal(readCollections().length, previousReads);
    if (submit === "unknown") {
      publishInvoice();
      host.markApplied();
      shell.click(shell.$("transaction-recover"));
      await flush(8);
      assert.match(shell.$("status").textContent, /原请求已应用/);
      assert.equal(host.getPending(), null);
      assert.equal(shell.navButton("invoicing").getAttribute("aria-pressed"), "true");
      assert.match(shell.$("invoice-list").textContent, /SYN-RAW/);
      assert.equal(readCollections().length - previousReads, 28);
    }
    assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 1);
  }
});

test("并发冲突拒绝不覆盖草稿，编辑expectedDigest只取当前查询rowGuards", async t=>{
  const host=managerHost({previewError:"合成并发版本冲突"});host.rows.set("projects",[{id:"project-existing",values:{code:"SYN-OLD",name:"原名称",customer:null,category:null,owner:null}}]);
  const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.doc.querySelector("#record-list button"));await flush(8);shell.type(shell.$("field-name"),"待保存修改");shell.click(shell.$("record-save"));await flush(8);
  const operation=host.calls.find(call=>call.method==="transaction.preview").params.plan.operations[0];assert.equal(operation.kind,"update");assert.equal(operation.expectedDigest,"opaque-project-existing-r1");
  assert.match(shell.$("error").textContent,/并发版本冲突/);assert.equal(shell.$("field-name").value,"待保存修改");assert.equal(host.getPending(),null);assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);
});

test("不完整查询不得提供可编辑行；核心查询只显式请求绑定字段",async t=>{
  const host=managerHost({queryIncomplete:true});const shell=withShell(t,{respond:host.respond});await flush(8);
  assert.match(shell.$("error").textContent,/查询结果不完整/);assert.equal(shell.doc.querySelectorAll("#record-list button").length,0);
  const request=host.calls.find(call=>call.method==="data.query").params;assert.equal(request.collection,"tbl_projects");assert.ok(request.fields.every(field=>field==="id"||field.startsWith("fld_projects_")));assert.ok(!request.fields.includes("*"));
});

test("恢复ID存储失败则不提交；submit丢回应异常也保留原ID与表单",async t=>{
  const denied=managerHost({storageSetDenied:true});const shell=withShell(t,{respond:denied.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.type(shell.$("field-code"),"SYN-STORE");shell.type(shell.$("field-name"),"合成存储失败项目");shell.click(shell.$("record-save"));await flush(8);
  assert.match(shell.$("error").textContent,/恢复存储失败/);assert.equal(denied.calls.filter(call=>call.method==="transaction.submit").length,0);assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("field-code").value,"SYN-STORE");
  const lost=managerHost({submitError:"合成提交回应丢失"});const second=withShell(t,{respond:lost.respond});await flush(8);second.click(second.$("rules-configure"));await flush(8);second.type(second.$("field-code"),"SYN-LOST");second.type(second.$("field-name"),"合成未知结果项目");second.click(second.$("record-save"));await flush(8);second.click(second.$("transaction-submit"));await flush(8);
  assert.match(second.$("error").textContent,/回应丢失/);assert.equal(lost.getPending().requestId,"original-request");assert.equal(lost.getPending().phase,"submitted");assert.equal(second.$("field-code").value,"SYN-LOST");assert.equal(second.$("record-save").disabled,true);assert.equal(second.$("transaction-discard").disabled,true);assert.equal(lost.calls.filter(call=>call.method==="transaction.submit").length,1);
});

test("重开 prepared 预览不自动重提：先核验宿主状态才允许放弃，冷重开不说表单保留",async t=>{
  const host=managerHost({saved:{requestId:"original-request",phase:"prepared"}});const shell=withShell(t,{respond:host.respond});await flush(8);
  assert.equal(shell.$("transaction-submit").disabled,true);
  assert.match(shell.$("blocked-write").textContent, /「核验保存结果」.*先.*「确认保存校验」.*「刷新预览」/, "冷启动时说明恢复动作的前置条件");
  for (const action of ["transaction-recover", "transaction-refresh"]) {
    const label = shell.$(action).textContent;
    assert.ok(label.length > 0 && shell.$("blocked-write").textContent.includes("「" + label + "」"), "恢复提示必须与实际按钮名称一致");
  }
  // 冷重开只有 requestId / phase：没有原表单，也没有本会话的宿主状态证据；放弃必须先经「核验保存结果」或「刷新预览」。
  assert.equal(shell.$("transaction-discard").disabled,true,"核验前不能放弃");assert.equal(shell.$("transaction-recover").disabled,false);
  // 重新核验需要先确认规则（冷开后规则尚未在本会话确认，pre-existing 约束）；查询原请求不需要
  assert.equal(shell.$("transaction-refresh").disabled,true);shell.click(shell.$("rules-configure"));await flush(8);assert.equal(shell.$("transaction-refresh").disabled,false);
  assert.match(shell.$("transaction-state").textContent,/尚未核验宿主状态/);assert.match(shell.$("blocked-write").textContent,/重开后只有请求身份，没有原表单/);assert.doesNotMatch(shell.$("blocked-write").textContent,/输入已保留|表单保留/);
  shell.click(shell.$("transaction-recover"));await flush(8);
  const status=host.calls.filter(call=>call.method==="transaction.status");assert.equal(status.length,1);assert.equal(status[0].params.requestId,"original-request");
  assert.match(shell.$("transaction-state").textContent, /尚无可提交的预览.*「刷新预览」/);
  assert.equal(shell.$("transaction-discard").disabled,false,"宿主确认为 prepared 后可放弃");assert.equal(shell.$("transaction-submit").disabled,true,"仍没有可提交的预览");
  shell.click(shell.$("transaction-discard"));await flush(8);assert.equal(host.getPending(),null);assert.equal(host.calls.filter(call=>call.method==="transaction.submit"||call.method==="transaction.preview").length,0);assert.match(shell.$("status").textContent,/放弃尚未提交/);assert.doesNotMatch(shell.$("status").textContent,/表单保留/,"冷重开没有原表单");
});

test("设置恢复冻结预览，确认或刷新时读取不完整都保留原请求，恢复后才能显式再确认", async t => {
  const saved = { requestId: "original-request", phase: "prepared" };
  const host = managerHost({ saved, submit: "applied" });
  const plan = await freezeEdition(syntheticEdition({ title: "合成月报" }), "qa-file");
  host.respond({ method: "transaction.preview", params: { plan } });
  let incomplete = false;
  const shell = withShell(t, { respond(message) {
    const response = host.respond(message);
    if (incomplete && message.method === "data.query" && message.params.collection === "tbl_report_parts")
      response.result.complete = false;
    return response;
  } });
  const click = async id => {
    assert.equal(shell.$(id).disabled, false, id);
    shell.click(shell.$(id));
    await flush(8);
  };
  await flush(8);
  await click("rules-configure");
  await click("transaction-refresh");
  incomplete = true;
  for (const action of ["transaction-submit", "transaction-refresh"]) {
    await click(action);
    assert.match(shell.$("error").textContent, /签发容量核对未通过.*本次未发送提交.*核验保存结果.*刷新预览/);
    assert.doesNotMatch(shell.$("error").textContent, /宿主明确拒绝|可稍后再次确认保存/);
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.deepEqual(host.getPending(), saved);
    assert.ok(!host.calls.some(c => c.method === "transaction.submit"));
    await click("transaction-recover");
    assert.equal(shell.$("transaction-submit").disabled, true);
  }
  incomplete = false;
  await click("transaction-refresh");
  await click("transaction-submit");
  assert.deepEqual(host.calls.filter(c => c.method === "transaction.submit").map(c => c.params.requestId), [saved.requestId]);
  assert.equal(host.getPending(), null);
  assert.deepEqual(shell.pageErrors, []);
});

test("宿主明确cancel_requested在commit前取消，恢复同一预览供用户显式退出",async t=>{
  const host=managerHost({submitError:"合成明确取消",submitErrorCode:"plugin_cancel_requested"});const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.type(shell.$("field-code"),"SYN-CANCEL-ACK");shell.type(shell.$("field-name"),"合成取消确认项目");shell.click(shell.$("record-save"));await flush(8);shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.getPending().requestId,"original-request");assert.equal(host.getPending().phase,"prepared");assert.match(shell.$("status").textContent,/尚未执行提交/);assert.equal(shell.$("field-code").value,"SYN-CANCEL-ACK");assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);
  // 取消保留可再次确认的同一预览：不得同时显示“预览已失效”，也不记录拒绝提示
  assert.equal(shell.$("transaction-submit").disabled,false);assert.equal(shell.$("blocked-write").hidden,true);assert.doesNotMatch(shell.$("transaction-state").textContent,/预览已失效|拒绝/);
  shell.click(shell.$("transaction-discard"));await flush(8);assert.equal(host.getPending(),null);assert.equal(shell.$("record-save").disabled,false);
});

for (const code of ["transaction.unique_violation", "mutation.relation.reciprocal_cardinality"]) test(`权威拒绝 ${code} 后可显式刷新同一请求`, async t => {
  const host=managerHost({submitError:"合成唯一约束拒绝",submitErrorCode:code});const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.type(shell.$("field-code"),"SYN-REJECT");shell.type(shell.$("field-name"),"合成拒绝项目");shell.click(shell.$("record-save"));await flush(8);shell.click(shell.$("transaction-submit"));await flush(8);
  assert.match(shell.$("error").textContent,/唯一约束拒绝/);assert.equal(host.getPending().phase,"prepared");assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-refresh").disabled,false);assert.equal(shell.$("field-code").value,"SYN-REJECT");
  shell.click(shell.$("transaction-refresh"));await flush(8);const previews=host.calls.filter(call=>call.method==="transaction.preview");assert.equal(previews.length,2);assert.equal(previews[1].params.requestId,"original-request");assert.equal(previews[1].params.refresh,true);assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.equal(shell.$("transaction-submit").disabled,false);assert.match(shell.$("status").textContent,/显式刷新同一请求/);assert.deepEqual(shell.pageErrors,[]);
});

// ── 固定宿主拒绝目录（desktop PluginSurfaceApi.cs:576 / sidecar surface_commit_rejections.json scope 1）──
// 真实普通网格并发：同一行在预览后被手改，宿主回 mutation.digest_conflict（HTTP 409 + not-committed），SDK 抛 PluginCapabilityError(code, "插件请求未完成。")。
// 只按目录内的码逐码证实；目录外的码（含其它 mutation.*）一律保持 submitted 封闭。
const HOST_REJECTION_MESSAGE = "插件请求未完成。";
const catalogRejection = "mutation.digest_conflict：" + HOST_REJECTION_MESSAGE;

async function previewRecord(shell, code, name) {
  shell.click(shell.$("rules-configure"));await flush(8);
  shell.type(shell.$("field-code"),code);shell.type(shell.$("field-name"),name);shell.click(shell.$("record-save"));await flush(8);
}

test("提交被宿主以 mutation.digest_conflict 明确拒绝：恢复 prepared、旧预览失效、输入保留、设置与总览两处给出可操作提示、0 次写入", async t => {
  const host=managerHost({submitError:HOST_REJECTION_MESSAGE,submitErrorCode:"mutation.digest_conflict"});const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-CONFLICT","合成并发修改项目");
  shell.click(shell.$("transaction-submit"));await flush(8);
  // 固定 Host 原样透传目录内的拒绝码 + 通用说明；插件不得把它当成结果未知，也不得再提交。
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);
  assert.equal(host.getPending().requestId,"original-request");assert.equal(host.getPending().phase,"prepared");
  assert.equal(shell.$("transaction-submit").disabled,true,"旧预览失效，不能直接再次确认");
  assert.equal(shell.$("transaction-refresh").disabled,false);assert.equal(shell.$("transaction-discard").disabled,false);
  assert.equal(shell.$("field-code").value,"SYN-CONFLICT","输入保留");
  const error=shell.$("error").textContent;
  assert.ok(error.includes(catalogRejection),"提示必须带拒绝码："+error);assert.match(error,/明确拒绝提交，未写入业务数据/);assert.match(error,/已被修改，旧预览已失效/);
  assert.match(error,/「放弃预览」/);assert.match(error,/返回业务页刷新数据/);assert.doesNotMatch(error,/结果未知|自动重提/,"明确拒绝不得显示为结果未知");
  // 设置区持久提示（blocked-write / transaction-state）与总览入口同步
  assert.equal(shell.$("blocked-write").hidden,false);assert.ok(shell.$("blocked-write").textContent.includes(catalogRejection));assert.match(shell.$("transaction-state").textContent,/宿主明确拒绝，尚未写入/);
  shell.click(shell.navButton("overview"));await flush(8);
  assert.equal(shell.$("ov-feedback").getAttribute("role"),"alert");assert.ok(shell.$("ov-feedback").textContent.includes(catalogRejection),"总览状态区必须给出同一冲突提示");assert.match(shell.$("ov-feedback").textContent,/「放弃预览」/);
  // 显式放弃 → 预览解除，提示清除；之后只读刷新可用；宿主业务数据没有任何写入，也没有第二次提交
  shell.click(shell.navButton("settings"));shell.click(shell.$("transaction-discard"));await flush(8);
  assert.equal(host.getPending(),null);assert.equal(shell.$("blocked-write").hidden,true);assert.equal(shell.$("transaction-state").textContent,"没有待处理事务");assert.match(shell.$("status").textContent,/放弃尚未提交/);
  const reads=host.calls.filter(call=>call.method==="data.query").length;
  shell.click(shell.$("records-refresh"));await flush(4);shell.click(shell.$("leave-confirm"));await flush(8);
  assert.ok(host.calls.filter(call=>call.method==="data.query").length>reads,"放弃后只读刷新可用");
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.equal(host.rows.size,0,"真实业务写入次数为 0");
  assert.deepEqual(shell.pageErrors,[]);
});

for (const code of ["mutation.revision_conflict","mutation.schema_revision_conflict","mutation.idempotency_conflict","mutation.record.not_found","mutation.relation.restricted","mutation.relation.target_not_found","mutation.relation.cardinality","plugin_guard_required","plugin_cursor_stale","plugin_audit_invalid"]) test(`提交被宿主以目录内拒绝码 ${code} 明确拒绝：恢复 prepared、可放弃 / 重新核验、不再提交`, async t => {
  const host=managerHost({submitError:HOST_REJECTION_MESSAGE,submitErrorCode:code});const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-REJECT","合成目录拒绝项目");shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.getPending().phase,"prepared");assert.equal(host.getPending().requestId,"original-request");
  assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-discard").disabled,false);assert.equal(shell.$("transaction-refresh").disabled,false);
  assert.equal(shell.$("field-code").value,"SYN-REJECT");
  assert.ok(shell.$("error").textContent.includes(`${code}：${HOST_REJECTION_MESSAGE}`),shell.$("error").textContent);assert.match(shell.$("error").textContent,/未写入业务数据/);assert.doesNotMatch(shell.$("error").textContent,/结果未知/);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.equal(host.rows.size,0);
  shell.click(shell.$("transaction-discard"));await flush(8);assert.equal(host.getPending(),null);assert.equal(shell.$("record-save").disabled,false);
  assert.deepEqual(shell.pageErrors,[]);
});

for (const code of ["plugin_commit_unknown","mutation.storage.failed","transaction.unknown","transaction.authority_unavailable","mutation.unknown_code","plugin_request_failed"]) test(`提交回应 ${code} 不在宿主拒绝目录：保持 submitted 封闭，不当拒绝、不重提`, async t => {
  const host=managerHost({submitError:"合成"+code,submitErrorCode:code});const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-UNKNOWN","合成未知结果项目");shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.getPending().phase,"submitted");assert.equal(host.getPending().requestId,"original-request");
  assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-discard").disabled,true);assert.equal(shell.$("transaction-refresh").disabled,true);assert.equal(shell.$("transaction-recover").disabled,false);
  const error=shell.$("error").textContent;
  assert.match(error,/提交结果未知，尚不能确认是否已写入/);assert.ok(error.includes(code),error);assert.match(error,/不会自动重提，请勿重复提交/);assert.doesNotMatch(error,/未写入业务数据|「放弃预览」/,"未知不得显示为已拒绝");
  assert.equal(shell.$("blocked-write").hidden,false);assert.match(shell.$("blocked-write").textContent,/保存结果待核验/);assert.match(shell.$("transaction-state").textContent,/不会自动重提/);
  assert.equal(shell.$("field-code").value,"SYN-UNKNOWN");
  shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.equal(host.getPending().phase,"submitted");assert.equal(host.rows.size,0);
  assert.deepEqual(shell.pageErrors,[]);
});

test("真实网格并发：重新核验旧预览被 mutation.digest_conflict 拒绝（不发送提交）→ 放弃后只读刷新，0 次提交", async t => {
  const host=managerHost({refreshError:HOST_REJECTION_MESSAGE,refreshErrorCode:"mutation.digest_conflict"});const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-GRID","合成网格并发项目");
  shell.click(shell.$("transaction-refresh"));await flush(8);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0,"重新核验只发 status / preview，不发送提交");
  assert.equal(host.getPending().phase,"prepared");assert.equal(host.getPending().requestId,"original-request");
  assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-discard").disabled,false);
  const error=shell.$("error").textContent;
  assert.ok(error.includes(catalogRejection),error);assert.match(error,/重新核验预览未完成/);assert.match(error,/宿主查询原请求状态为 prepared（尚未提交）/);assert.match(error,/预览所依据的来源记录或表结构已被修改/);assert.match(error,/「放弃预览」/);assert.match(error,/返回业务页刷新数据/);
  // 刷新阶段的目录码不带 commit 的 not-committed 保证：只陈述“本步没有发送提交 + 宿主状态 prepared”，不套用 commit 的“未写入 / 拒绝提交”翻译。
  assert.doesNotMatch(error,/未写入业务数据|明确拒绝提交|结果未知/);
  assert.match(shell.$("transaction-state").textContent,/重新核验预览未完成（宿主状态 prepared，原请求尚未提交）/);
  assert.equal(shell.$("field-code").value,"SYN-GRID");assert.equal(shell.$("blocked-write").hidden,false);assert.ok(shell.$("blocked-write").textContent.includes(catalogRejection));
  shell.click(shell.$("transaction-discard"));await flush(8);assert.equal(host.getPending(),null);assert.equal(shell.$("blocked-write").hidden,true);
  const reads=host.calls.filter(call=>call.method==="data.query").length;
  shell.click(shell.$("records-refresh"));await flush(4);shell.click(shell.$("leave-confirm"));await flush(8);
  assert.ok(host.calls.filter(call=>call.method==="data.query").length>reads,"放弃后只读刷新可用");
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);assert.equal(host.rows.size,0);
  assert.deepEqual(shell.pageErrors,[]);
});

// ── 失败边界：宿主证据 / 持久恢复 / 展示 分开（恢复标识 storage.get/set/delete 的失败绝不套进 commit 拒绝分类）──
// plugin_read_denied / plugin_cursor_stale 在宿主拒绝目录内，但从 storage.delete 抛出时它们不是 commit 的“未写入”证据。
for (const [cleanupCode, cleanupMessage] of [["plugin_read_denied","合成清理恢复标识被拒"],["plugin_cursor_stale","合成清理恢复标识游标失效"]]) test(`宿主已确认 applied 但恢复标识清除失败（${cleanupCode}）：按已应用处理并单独提示只能核验，不误报为拒绝 / 未写入`, async t => {
  const host=managerHost({submit:"applied"});const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-APPLIED-CLEANUP","合成已应用待清理项目");
  const reads=host.calls.filter(call=>call.method==="data.query").length;
  host.hooks.deleteDenied={code:cleanupCode,message:cleanupMessage};
  shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);
  // 展示边界：applied 回执与清理失败分开陈述；不翻译成“拒绝提交 / 未写入 / 结果未知 / 预览已失效”
  const status=shell.$("status").textContent;
  assert.match(status,/宿主已确认保存应用（回执已保留），但本地恢复标识清除失败/);assert.ok(status.includes(`${cleanupCode}：${cleanupMessage}`),status);assert.match(status,/只能到设置「核验保存结果」重试清理/);
  assert.doesNotMatch(status,/未写入业务数据|拒绝提交|结果未知|预览已失效/);assert.equal(shell.$("error").textContent,"");
  // 已应用流程照常（列表刷新）；但本会话锁定：不能放弃 / 提交 / 重新核验，只能查询原请求；回执保留在 Authority
  assert.ok(host.calls.filter(call=>call.method==="data.query").length>reads,"已应用后列表刷新照常");
  assert.equal(host.getPending().requestId,"original-request");assert.equal(host.getPending().phase,"submitted");
  assert.equal(shell.$("transaction-discard").disabled,true);assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-refresh").disabled,true);assert.equal(shell.$("transaction-recover").disabled,false);
  assert.equal(shell.$("record-save").disabled,true);assert.equal(shell.$("rules-configure").disabled,true);
  assert.equal(shell.$("blocked-write").hidden,false);assert.match(shell.$("blocked-write").textContent,/已保存（宿主回执已确认），但本地恢复标识尚未清除/);assert.doesNotMatch(shell.$("blocked-write").textContent,/未写入|拒绝|待核验/);
  assert.match(shell.$("transaction-state").textContent,/原请求已应用，恢复标识待清理/);
  // 查询原请求 → 重试清理成功 → 恢复干净；全程只有 1 次提交
  host.hooks.deleteDenied=null;shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.getPending(),null);assert.equal(host.calls.filter(call=>call.method==="storage.delete").length,2);assert.equal(shell.$("transaction-state").textContent,"没有待处理事务");assert.equal(shell.$("blocked-write").hidden,true);assert.equal(shell.$("record-save").disabled,false);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.deepEqual(shell.pageErrors,[]);
});

test("冷重开 submitted 记录，查询原请求为 applied 但恢复标识清除失败：按已应用 + 只能核验处理，不说输入已保留", async t => {
  const host=managerHost({saved:{requestId:"original-request",phase:"submitted"}});const shell=withShell(t,{respond:host.respond});await flush(8);
  host.markApplied();host.hooks.deleteDenied={code:"plugin_read_denied",message:"合成清理恢复标识被拒"};
  shell.click(shell.$("transaction-recover"));await flush(8);
  assert.match(shell.$("status").textContent,/宿主已确认保存应用（回执已保留），但本地恢复标识清除失败（plugin_read_denied：合成清理恢复标识被拒）/);assert.doesNotMatch(shell.$("status").textContent,/未写入|拒绝|结果未知/);
  assert.equal(host.getPending().phase,"submitted");assert.equal(shell.$("transaction-discard").disabled,true);assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-recover").disabled,false);
  assert.match(shell.$("blocked-write").textContent,/已保存（宿主回执已确认）/);assert.doesNotMatch(shell.$("blocked-write").textContent,/输入已保留/);
  host.hooks.deleteDenied=null;shell.click(shell.$("transaction-recover"));await flush(8);
  assert.match(shell.$("status").textContent,/原请求已应用/);assert.equal(host.getPending(),null);assert.equal(shell.$("transaction-state").textContent,"没有待处理事务");assert.equal(shell.$("blocked-write").hidden,true);
});

// ── 发送前边界：首次 storage.set(submitted) 失败 → 独立阶段错误（没有发送、预览保留、可再次确认）；目录内的 plugin_read_denied / plugin_cursor_stale 从本地存储路径来，也不按宿主 commit 解释 ──
for (const [code, message] of [["plugin_read_denied","合成首次标识写入被拒"],["plugin_cursor_stale","合成首次标识游标失效"],["plugin_storage_failed","合成首次标识写入失败"]]) test(`首次 submitted 标识写入失败（${code}）：提示“没有发送、预览保留、可再次确认”，0 次提交，不按宿主拒绝解释`, async t => {
  const host=managerHost({submit:"applied"});const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-UNSENT","合成未发送项目");
  host.hooks.setDenied=value=>value.phase==="submitted"?{code,message}:null;
  shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0,"发送前失败：没有任何提交被发出");
  assert.equal(host.getPending().phase,"prepared");assert.equal(host.getPending().requestId,"original-request");
  const error=shell.$("error").textContent;
  assert.match(error,/本次提交没有发送，业务数据未写入：本地恢复标识写入失败/);assert.ok(error.includes(`${code}：${message}`),error);assert.match(error,/同一预览已保留，可稍后再次确认保存/);
  assert.doesNotMatch(error,/拒绝|权限|并发守卫|预览已失效|结果未知|已失效/);
  // 预览保留在内存：同一预览可再次确认 / 放弃 / 重新核验；表单与预览效果仍在
  assert.equal(shell.$("transaction-submit").disabled,false);assert.equal(shell.$("transaction-discard").disabled,false);assert.equal(shell.$("transaction-refresh").disabled,false);
  assert.equal(shell.$("blocked-write").hidden,true);assert.match(shell.$("transaction-state").textContent,/预览待确认，尚未保存/);
  assert.equal(shell.$("field-code").value,"SYN-UNSENT");assert.ok(shell.$("transaction-effects").textContent.length>0);
  // 持久化恢复后再次确认：只发 1 次提交、不重新预览，正常应用
  host.hooks.setDenied=null;shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.equal(host.getPending(),null);assert.match(shell.$("status").textContent,/保存已应用/);assert.equal(shell.$("error").textContent,"");
  assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,1,"没有重新预览");assert.deepEqual(shell.pageErrors,[]);
});

// ── 取消凭据边界：写入前取消（null 回执 / plugin_cancel_requested）后写回 prepared 落盘失败 → 凭据与原预览保留，只能查询；同一请求状态确认为 prepared 后重试写回并恢复同一预览，不自行重提 ──
for (const [label, options, evidence] of [
  ["plugin_cancel_requested", {submitError:"合成明确取消",submitErrorCode:"plugin_cancel_requested"}, "（plugin_cancel_requested：合成明确取消）"],
  ["null 回执", {submit:"cancelled"}, ""],
]) test(`写入前取消（${label}）后写回 prepared 落盘失败：取消凭据与原预览保留，本会话只能查询；确认 prepared 后重试写回并恢复同一预览，不自行重提`, async t => {
  const host=managerHost(options);const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-CANCEL-PERSIST","合成取消后写回失败项目");
  const previews=host.calls.filter(call=>call.method==="transaction.preview").length;
  host.hooks.setDenied=value=>value.phase==="prepared"?{code:"plugin_storage_failed",message:"合成写回 prepared 失败"}:null;
  shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);
  assert.equal(host.getPending().phase,"submitted","落盘仍是 submitted（写回失败）");
  const error=shell.$("error").textContent;
  assert.match(error,/宿主在写入前取消了本次确认，未写入业务数据/);assert.ok(error.includes(evidence),error);assert.match(error,/但本地恢复标识写回失败（plugin_storage_failed：合成写回 prepared 失败）/);assert.match(error,/本会话仍只能「核验保存结果」，不能放弃或再次提交/);
  assert.doesNotMatch(error,/明确拒绝|结果未知|预览已失效/);
  // 取消有未写入证据：不说“可能已写入 / 待核验”，也不说“拒绝”
  assert.match(shell.$("blocked-write").textContent,/宿主在写入前取消了本次确认，未写入业务数据，但本地恢复标识写回失败/);assert.doesNotMatch(shell.$("blocked-write").textContent,/可能已写入|待核验|拒绝/);
  assert.match(shell.$("transaction-state").textContent,/宿主已取消，尚未写入业务数据；恢复标识写回失败，本会话只能查询原请求/);
  assert.equal(shell.$("transaction-discard").disabled,true);assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-refresh").disabled,true);assert.equal(shell.$("transaction-recover").disabled,false);
  assert.equal(shell.$("field-code").value,"SYN-CANCEL-PERSIST");
  // 写回再次失败：仍锁定、不重提
  shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.getPending().phase,"submitted");assert.match(shell.$("error").textContent,/宿主在写入前取消了本次确认/);assert.equal(shell.$("transaction-discard").disabled,true);
  // 持久化恢复 → 查询原请求：同一请求状态 prepared + 会话内取消凭据 → 重试写回并恢复同一预览（requestId 不变、不重新预览、不提交）
  host.hooks.setDenied=null;shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.getPending().phase,"prepared");assert.equal(host.getPending().requestId,"original-request");
  assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,previews,"恢复的是同一预览，不重新预览");
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1,"不自行重提");assert.equal(host.rows.size,0);
  assert.match(shell.$("status").textContent,/宿主确认原请求未提交；已恢复同一预览，可显式放弃或再次确认。没有自动提交/);
  assert.equal(shell.$("transaction-submit").disabled,false,"同一预览可再次显式确认");assert.equal(shell.$("transaction-discard").disabled,false);assert.equal(shell.$("transaction-refresh").disabled,false);
  assert.equal(shell.$("blocked-write").hidden,true);assert.match(shell.$("transaction-state").textContent,/预览待确认，尚未保存/);assert.equal(shell.$("error").textContent,"");
  // 显式放弃 → 干净（显式再次确认才会产生第 2 次提交）
  shell.click(shell.$("transaction-discard"));await flush(8);assert.equal(host.getPending(),null);assert.equal(shell.$("transaction-state").textContent,"没有待处理事务");assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);
  assert.deepEqual(shell.pageErrors,[]);
});

test("未回执（传输失败）后查询原请求即使宿主报 prepared 也不写回：没有会话内未写入证据的 submitted 记录只允许查询，不自行重提", async t => {
  const host=managerHost({submitError:"合成传输中断",submitErrorCode:"plugin_transport_failed"});const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-NORECEIPT","合成未回执项目");
  // 写回若被尝试会被拒绝；但这里根本不应尝试（没有取消凭据 / 拒绝证据）
  let writebackAttempts=0;host.hooks.setDenied=value=>{if(value.phase==="prepared"){writebackAttempts++;return {code:"plugin_storage_failed",message:"合成写回 prepared 失败"};}return null;};
  shell.click(shell.$("transaction-submit"));await flush(8);
  assert.match(shell.$("error").textContent,/提交结果未知，尚不能确认是否已写入（plugin_transport_failed：合成传输中断）/);
  // 宿主 mock 对该请求仍报 prepared（status 未变）：没有取消凭据 / 拒绝证据 → 不写回、不恢复预览，只允许查询
  shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.getPending().phase,"submitted");assert.equal(writebackAttempts,0);
  assert.equal(shell.$("transaction-discard").disabled,true);assert.equal(shell.$("transaction-submit").disabled,true);
  assert.match(shell.$("status").textContent,/^原请求状态：prepared。没有自动提交。$/);assert.match(shell.$("blocked-write").textContent,/保存结果待核验/);
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.equal(host.rows.size,0);assert.deepEqual(shell.pageErrors,[]);
});

test("刷新预览发现原请求转为未知，成功锁定后只引导核验", async t => {
  const host = managerHost({ saved: { requestId: "original-request", phase: "prepared" } });
  const shell = withShell(t, { respond: host.respond });
  await flush(8);
  shell.click(shell.$("rules-configure")); await flush(8);
  host.markUnknown();
  shell.click(shell.$("transaction-refresh")); await flush(8);
  assert.equal(host.getPending().phase, "submitted");
  for (const id of ["transaction-submit", "transaction-discard", "transaction-refresh"]) assert.equal(shell.$(id).disabled, true);
  assert.equal(shell.$("transaction-recover").disabled, false);
  for (const id of ["error", "transaction-state", "blocked-write"]) {
    assert.match(shell.$(id).textContent, /「核验保存结果」/);
    assert.doesNotMatch(shell.$(id).textContent, /「刷新预览」|「放弃预览」|「确认保存」|未写入业务数据/);
  }
  assert.equal(host.calls.filter(call => ["transaction.preview", "transaction.submit"].includes(call.method)).length, 0);
});

test("重读模型后指引先确认校验，再确认保存或刷新已失效的预览", async t => {
  const host = managerHost({ submitError: HOST_REJECTION_MESSAGE, submitErrorCode: "mutation.relation.restricted" });
  const shell = withShell(t, { respond: host.respond });
  await flush(8);
  await previewRecord(shell, "SYN-RECHECK", "重读后保留");
  shell.click(shell.$("model-read")); await flush(8);
  assert.equal(shell.$("transaction-submit").disabled, true);
  assert.equal(shell.$("transaction-discard").disabled, false);
  assert.match(shell.$("transaction-state").textContent, /先.*「确认保存校验」.*「确认保存」/);
  shell.click(shell.$("rules-configure")); await flush(8);
  assert.equal(shell.$("transaction-submit").disabled, false);
  shell.click(shell.$("transaction-submit")); await flush(8);
  assert.equal(host.getPending().phase, "prepared");
  shell.click(shell.$("model-status")); await flush(8);
  assert.equal(shell.$("transaction-refresh").disabled, true);
  assert.equal(shell.$("transaction-discard").disabled, false);
  assert.match(shell.$("blocked-write").textContent, /mutation\.relation\.restricted/);
  for (const id of ["transaction-state", "blocked-write"]) {
    assert.match(shell.$(id).textContent, /先.*「确认保存校验」.*「刷新预览」/);
    assert.match(shell.$(id).textContent, /「放弃预览」/);
  }
  assert.equal(shell.$("field-name").value, "重读后保留");
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 1);
});

for (const [section, field, value, save] of [
  ["planning", "batch-range", "01-03", "batch-create"],
  ["delivery", "document-no", "DL-003", "delivery-save-draft"],
  ["invoicing", "invoice-evidence", "合成更正依据", "invoice-save"],
  ["reports", "report-budget-label", "第三版预算", "report-budget-save"],
  ["overview", "ov-ms-evidence", "合成里程碑凭据"],
]) test(`前往确认保存校验保留 ${section} 的未存输入，仅在切换编辑区时询问丢弃`, async t => {
  const host = section === "invoicing" ? invoiceCorrectionHost() : managerHost();
  if (section === "planning") host.rows.set("packages", [{ id: "package-synthetic", values: { code: "PKG-001" } }]);
  const shell = withShell(t, { respond: host.respond });
  await flush(8);
  shell.click(shell.navButton(section)); await flush(14);
  if (section === "planning") selectValue(shell, "planning-package", "package-synthetic");
  if (section === "delivery") selectValue(shell, "delivery-view", "editor");
  if (section === "reports") selectValue(shell, "report-template", "T06");
  if (section === "invoicing") {
    selectValue(shell, "invoice-view", "actual");
    assert.equal(shell.$("invoice-new").disabled, true);
    shell.click(shell.doc.querySelector("#invoice-list button"));
    shell.click([...shell.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "有依据更正"));
  }
  await flush(6);
  const input = shell.$(field);
  assert.equal(input.closest("[hidden],fieldset[disabled]") === null, true, shell.$("error").textContent);
  assert.equal(input.disabled, false);
  if (save) assert.equal(shell.$(save).disabled, true);
  shell.type(input, value);
  const shortcut = shell.$("settings-shortcut");
  assert.equal(shortcut.hidden, false);
  assert.equal(shortcut.textContent, "前往确认保存校验");
  shell.click(shortcut); await flush(8);
  assert.equal(shell.$("leave").hidden, true, "不必放弃当前编辑就能确认保存条件");
  assert.equal(shell.panel("settings").hidden, false);
  shell.click(shell.$("rules-configure")); await flush(15);
  assert.equal(host.calls.filter(call => call.method === "transaction.configure").length, 1);
  shell.click(shell.navButton(section)); await flush(10);
  assert.equal(shell.panel(section).hidden, false);
  assert.equal(shell.$(field).value, value);
  if (save) assert.equal(shell.$(save).disabled, false);
  if (section === "planning") assert.equal(shell.$("planning-package").value, "package-synthetic");
  shell.click(shell.navButton("projects")); await flush(4);
  assert.equal(shell.$("leave").hidden, false, "已确认保存条件也没有保存当前草稿");
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$(field).value, value);
  assert.equal(host.calls.some(call => ["transaction.preview", "transaction.submit"].includes(call.method)), false);
  assert.deepEqual(shell.pageErrors, []);
});

test("失效映射下录入的条款备注在修复后首次补读候选时保留", async t => {
  const host = managerHost({ stale: true });
  const shell = withShell(t, { respond: host.respond });
  await flush(8);
  shell.click(shell.navButton("projects")); await flush(8);
  assert.equal(shell.$("terms-note").disabled, false);
  assert.equal(shell.panel("projects").hidden, false);
  shell.type(shell.$("terms-note"), "待恢复的条款");
  const shortcut = shell.$("settings-shortcut");
  assert.equal(shortcut.hidden, false);
  assert.equal(shortcut.textContent, "配置工作区");
  shell.click(shortcut); await flush(8);
  assert.equal(shell.$("leave").hidden, true, "修复前不强制放弃备注");
  assert.equal(shell.panel("settings").hidden, false);
  assert.equal(shell.$("model-repair").disabled, false);
  shell.click(shell.$("model-repair")); await flush(8);
  assert.equal(host.model().status, "completed");
  shell.click(shell.$("rules-configure")); await flush(8);
  shell.click(shell.navButton("projects")); await flush(10);
  assert.equal(shell.panel("projects").hidden, false);
  assert.equal(shell.$("terms-note").value, "待恢复的条款");
  assert.equal(shell.$("terms-note").disabled, false);
  assert.equal(shell.$("terms-save").disabled, false);
  assert.equal(shell.$("terms-draft").value, "");
  shell.click(shell.navButton("reports"));
  assert.equal(shell.$("leave").hidden, false, "回到表单后继续保护未保存输入");
  shell.click(shell.$("leave-cancel"));
  assert.deepEqual(shell.pageErrors, []);
});

test("重新核验发现原请求状态未知，但 submitted 标识写入失败：本会话仍锁定（不能放弃 / 提交），提示按“结果未知”而非“未写入”", async t => {
  const host=managerHost({saved:{requestId:"original-request",phase:"prepared"}});const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);
  // 宿主已丢失该原请求（如宿主重启）：状态查询返回 unknown
  host.markUnknown();host.hooks.setDenied=value=>value.phase==="submitted"?{code:"plugin_storage_failed",message:"合成未知标识写入失败"}:null;
  shell.click(shell.$("transaction-refresh"));await flush(8);
  assert.equal(host.getPending().phase,"prepared","落盘仍是旧 prepared（写入失败）");
  const error=shell.$("error").textContent;
  assert.match(error,/原请求结果未知，本会话已锁定/);assert.match(error,/plugin_storage_failed：合成未知标识写入失败/);assert.match(error,/重开后会从旧记录恢复：请先到设置「核验保存结果」查询原请求/);
  assert.doesNotMatch(error,/未写入业务数据|没有发送提交/);
  // 内存已先行锁定：放弃 / 提交 / 重新核验全部禁用，只能查询原请求；不因写盘失败放开；状态未知时不再发预览
  assert.equal(shell.$("transaction-discard").disabled,true);assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-refresh").disabled,true);assert.equal(shell.$("transaction-recover").disabled,false);
  assert.match(shell.$("blocked-write").textContent,/保存结果待核验（可能已写入）/);assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,0);
  // 查询原请求：仍未知 → 补写 submitted 成功；全程 0 次提交
  host.hooks.setDenied=null;shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.getPending().phase,"submitted");assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);assert.equal(shell.$("transaction-discard").disabled,true);
  assert.deepEqual(shell.pageErrors,[]);
});

test("重新核验时宿主状态查询失败：没有宿主证据，不分类、状态不变，冷重开记录仍未核验不能放弃", async t => {
  const host=managerHost({saved:{requestId:"original-request",phase:"prepared"}});const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);
  host.hooks.statusDenied={code:"plugin_read_denied",message:"合成状态查询被拒"};
  shell.click(shell.$("transaction-refresh"));await flush(8);
  const error=shell.$("error").textContent;
  assert.match(error,/本次重新核验没有发送提交，原预览已清除，不能直接确认（plugin_read_denied：合成状态查询被拒）/);assert.doesNotMatch(error,/未写入业务数据|拒绝提交|结果未知|「放弃预览」/);
  assert.equal(host.getPending().phase,"prepared");assert.equal(shell.$("transaction-discard").disabled,true);assert.equal(shell.$("transaction-recover").disabled,false);assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,0);
  host.hooks.statusDenied=null;shell.click(shell.$("transaction-recover"));await flush(8);assert.equal(shell.$("transaction-discard").disabled,false);
});

test("放弃时恢复标识清除失败：明确说“放弃未完成、原请求仍未提交”，可重试；不误报为拒绝", async t => {
  const host=managerHost({saved:{requestId:"original-request",phase:"prepared"}});const shell=withShell(t,{respond:host.respond});await flush(8);
  shell.click(shell.$("transaction-recover"));await flush(8);
  host.hooks.deleteDenied={code:"plugin_cursor_stale",message:"合成放弃清理游标失效"};
  shell.click(shell.$("transaction-discard"));await flush(8);
  assert.equal(host.getPending()?.phase,"prepared","恢复标识仍在");
  const error=shell.$("error").textContent;assert.match(error,/放弃未完成：本地恢复标识清除失败（plugin_cursor_stale：合成放弃清理游标失效）/);assert.match(error,/原请求仍未提交，可稍后再次「放弃预览」/);assert.doesNotMatch(error,/未写入业务数据|拒绝提交|结果未知/);
  assert.equal(shell.$("transaction-discard").disabled,false,"仍可重试放弃");assert.equal(shell.$("record-save").disabled,true);
  host.hooks.deleteDenied=null;shell.click(shell.$("transaction-discard"));await flush(8);
  assert.equal(host.getPending(),null);assert.equal(shell.$("transaction-state").textContent,"没有待处理事务");assert.equal(shell.$("transaction-discard").disabled,true);assert.match(shell.$("status").textContent,/放弃尚未提交/);
});

test("提交被目录码拒绝，但写回 prepared 落盘失败：证据（未写入）与持久化失败分开陈述，本会话仍只能查询；查询原请求确认 prepared 后重试写回", async t => {
  const host=managerHost({submitError:HOST_REJECTION_MESSAGE,submitErrorCode:"mutation.digest_conflict"});const shell=withShell(t,{respond:host.respond});await flush(8);
  await previewRecord(shell,"SYN-REJECT-PERSIST","合成拒绝后落盘失败项目");
  host.hooks.setDenied=value=>value.phase==="prepared"?{code:"plugin_storage_failed",message:"合成写回 prepared 失败"}:null;
  shell.click(shell.$("transaction-submit"));await flush(8);
  assert.equal(host.getPending().phase,"submitted","落盘仍是 submitted（写回失败）");
  const error=shell.$("error").textContent;
  assert.ok(error.includes(catalogRejection),error);assert.match(error,/宿主已明确拒绝本次提交，未写入业务数据/);assert.match(error,/本地恢复标识写回失败（plugin_storage_failed：合成写回 prepared 失败）/);assert.match(error,/本会话仍只能「核验保存结果」，不能放弃或再次提交/);assert.doesNotMatch(error,/结果未知/);
  assert.equal(shell.$("transaction-discard").disabled,true);assert.equal(shell.$("transaction-submit").disabled,true);assert.equal(shell.$("transaction-refresh").disabled,true);assert.equal(shell.$("transaction-recover").disabled,false);
  assert.match(shell.$("blocked-write").textContent,/宿主已明确拒绝本次提交，未写入业务数据，但本地恢复标识更新失败/);assert.doesNotMatch(shell.$("blocked-write").textContent,/可能已写入|结果未知/);assert.match(shell.$("transaction-state").textContent,/宿主已明确拒绝，尚未写入业务数据；恢复标识更新失败/);
  assert.ok(shell.$("blocked-write").textContent.includes(catalogRejection));
  assert.match(shell.$("blocked-write").textContent, /「核验保存结果」/);
  assert.doesNotMatch(shell.$("blocked-write").textContent, /「放弃预览」|「刷新预览」|「确认保存」/);
  // 查询原请求：落盘仍失败 → 保持锁定，证据与失败仍分开陈述
  shell.click(shell.$("transaction-recover"));await flush(8);
  assert.match(shell.$("error").textContent,/宿主已明确拒绝本次提交，未写入业务数据（mutation\.digest_conflict：插件请求未完成。），但本地恢复标识写回失败/);assert.equal(shell.$("transaction-discard").disabled,true);
  // 宿主再次确认 prepared（与目录拒绝证据一致）→ 重试写回成功 → 恢复为可放弃 / 重新核验的 prepared，旧预览仍不能直接确认
  host.hooks.setDenied=null;shell.click(shell.$("transaction-recover"));await flush(8);
  assert.equal(host.getPending().phase,"prepared");assert.equal(shell.$("transaction-discard").disabled,false);assert.equal(shell.$("transaction-refresh").disabled,false);assert.equal(shell.$("transaction-submit").disabled,true,"旧预览已失效，不能直接再次确认");
  assert.ok(shell.$("blocked-write").textContent.includes(catalogRejection));assert.equal(shell.$("field-code").value,"SYN-REJECT-PERSIST");
  assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,1);assert.equal(host.rows.size,0);assert.deepEqual(shell.pageErrors,[]);
});

function selectValue(shell,id,value) { const select=shell.$(id);select.value=value;select.dispatchEvent(new select.ownerDocument.defaultView.Event("change",{bubbles:true})); }
test("已配置工作区首次进入仪表盘可直接打开设置，申请读取总览前不扫描业务事实", async t => {
  const host = managerHost();
  const shell = withShell(t, { respond: host.respond });
  await flush(12);
  assert.equal(shell.navButton("settings").disabled, false);
  assert.equal(host.calls.some(call => call.method === "data.query" && call.params.collection === "tbl_delivery_sources"), false);
  shell.click(shell.navButton("settings"));
  assert.equal(shell.panel("settings").hidden, false);
  assert.deepEqual(shell.pageErrors, []);
});

// 在共用合成宿主上记录核验批次，并按需模拟跨帧更换模型对象。
function versionsHost() {
  const host = managerHost(); let cloneModel = false; const probes = [];
  const respond = message => {
    if (message.method === "data.versions") probes.push(message.params);
    const reply = host.respond(message);
    // 真实宿主每次 model.read / model.status 都经 postMessage 克隆为新对象；jsdom 假宿主默认复用同一对象，按需克隆
    return cloneModel && (message.method === "model.read" || message.method === "model.status") ? { result: structuredClone(reply.result) } : reply;
  };
  return { host, respond, probes, cloneModel: () => { cloneModel = true; } };
}

test("总览无变化刷新经 act 收尾：隐藏设置页的模型绑定 / 诊断 DOM 不重建（同一模型对象），权限状态与按钮恢复；模型对象更新后仍重建", async t => {
  const versions = versionsHost();
  const shell = withShell(t, { respond: versions.respond }); await flush(12);
  assert.equal(versions.probes.length, 4, "旧宿主两组列表分别核对读取前后版本");
  assert.equal(versions.host.calls.filter(call => call.method === "snapshot.open").length, 1, "首次列表读取就识别不支持快照的宿主");
  const overviewStart = versions.probes.length;
  shell.click(shell.navButton("overview")); await flush(60);
  assert.equal(shell.$("ov-read-details").textContent, "read-1：完整读取 40 个来源，版本复用 0 个，批量核验 2 次，逐表核验 0 次。");
  assert.equal(versions.host.calls.filter(call => call.method === "snapshot.open").length, 1, "总览沿用同会话能力结论，不重复试探");
  assert.equal(shell.panel("settings").hidden, true, "设置页不可见");
  const bindings = [...shell.$("model-bindings").children];
  const diagnostics = [...shell.$("model-diagnostics").children];
  assert.equal(bindings.length, MODEL_DECLARATION.entities.length);
  const summary = shell.$("model-summary").textContent; const state = shell.$("model-state").textContent;
  const queries = versions.host.calls.filter(call => call.method === "data.query").length;
  assert.ok(queries > 0);
  const rebuilt = [];
  const observer = new shell.doc.defaultView.MutationObserver(records => { for (const record of records) if (record.target.closest?.("#model-bindings, #model-diagnostics")) rebuilt.push(record); });
  observer.observe(shell.panel("settings"), { subtree: true, childList: true, attributes: true, characterData: true });
  shell.click(shell.$("ov-refresh")); await flush(10);
  observer.disconnect();
  // act 收尾的 renderModel：模型对象未变 → 绑定 / 诊断列表保留原节点（0 条变更记录），只刷新摘要 / 状态文本与权限状态
  assert.deepEqual(rebuilt, [], "隐藏设置页的绑定 / 诊断 DOM 不重建");
  assert.ok(bindings.every((node, index) => shell.$("model-bindings").children[index] === node), "绑定 details 原地复用");
  assert.ok(diagnostics.every((node, index) => shell.$("model-diagnostics").children[index] === node), "诊断列表原地复用");
  assert.equal(shell.$("ov-read-details").textContent, "read-2：完整读取 0 个来源，版本复用 40 个，批量核验 1 次，逐表核验 0 次。");
  assert.equal(versions.host.calls.filter(call => call.method === "data.query").length, queries, "无变化刷新不读行");
  assert.equal(versions.probes.length - overviewStart, 3, "首开 2 次探针 + 刷新 1 次");
  assert.equal(versions.probes[overviewStart + 2].versions === undefined, true, "无变化刷新只有一次决定探针，不需核对");
  // 权限状态与按钮恢复：忙碌态结束、导航与刷新可用、反馈为状态而非警告
  assert.equal(shell.$("workspace").getAttribute("aria-busy"), "false");
  assert.equal(shell.$("ov-refresh").disabled, false); assert.equal(shell.navButton("settings").disabled, false); assert.equal(shell.navButton("overview").disabled, false);
  assert.equal(shell.$("ov-feedback").getAttribute("role"), "status"); assert.match(shell.$("ov-feedback").textContent, /第 2 次读取/);
  assert.equal(shell.$("model-summary").textContent, summary, "摘要仍由当前模型刷新（模型未变 → 文本不变）");
  assert.equal(shell.$("model-state").textContent, state);
  // 模型对象更新（查询配置进度返回新对象）→ 绑定列表按新模型重建
  versions.cloneModel();
  shell.click(shell.navButton("settings")); await flush(8); shell.click(shell.$("model-status")); await flush(8);
  assert.ok(["model.status", "model.read"].includes(versions.host.calls.at(-1).method), "查询配置进度已发出");
  const fresh = [...shell.$("model-bindings").children];
  assert.equal(fresh.length, bindings.length); assert.ok(fresh.some((node, index) => node !== bindings[index]), "模型对象变化后绑定列表重建");
  assert.deepEqual(shell.pageErrors, []);
});

function termsHost(options={}) {
  const host=managerHost(options);
  host.rows.set("agreements",[{id:"agreement-synthetic",values:{code:"SYN-AGR",customer:"party-synthetic",kind:"contract",currency:"CNY",sign_date:null}}]);
  host.rows.set("packages",[{id:"package-synthetic",values:{code:"SYN-PKG",project:"project-synthetic",warranty_duration_value:"12",warranty_duration_unit:"month",warranty_start_rule:"acceptance",acceptance_date:null,audit_date:null}}]);
  host.rows.set("terms_drafts",[{id:"draft-synthetic",values:{package:"package-synthetic",kind:"standard",warranty_duration_value:"12",warranty_duration_unit:"month",warranty_start_rule:"acceptance",basis_reference:"agreement-synthetic",base_kind:"package_net",r1:"0.1",r2:"0.4",r3:"0.3",r4:"0.15",r5:"0.05",...Object.fromEntries([1,2,3,4,5].flatMap(i=>[[`b${i}`,"600"],[`e${i}`,i===3?"acceptance":"pending"],[`d${i}`,"30"],[`g${i}`,i===5]]))}}]);
  return host;
}


function catalogReadHost(options) {
  const host = termsHost(options);
  host.rows.set("materials", lookupFixture().materials);
  host.rows.get("packages")[0].values.acceptance_date = "2026-01-01";
  host.rows.set("standard_terms", [{id:"history", values:{package:"package-synthetic",
    basis_reference:"agreement-synthetic", currency:"CNY", base_amount:"600"}}]);
  const fault = {};
  function respond(message) {
    if (message.method === fault.method && (!fault.table || message.params.collection === fault.table
        || message.params.sources?.some(source => source.collection === fault.table)))
      return {error:{code:fault.code ?? "plugin_read_denied", message:"合成来源暂不可用"}};
    return host.respond(message);
  }
  const writes = () => host.calls.filter(call => ["transaction.preview", "transaction.submit"].includes(call.method));
  return {...host, respond, fault, writes};
}

async function openCatalog(t, host, configure = true) {
  const shell = withShell(t, {respond:host.respond});
  await flush(10);
  if (configure) {
    shell.click(shell.navButton("settings")); await flush(6);
    shell.click(shell.$("rules-configure")); await flush(12);
  }
  shell.click(shell.navButton("projects")); await flush(10);
  assert.equal(shell.panel("projects").hidden, false);
  return shell;
}

for (const [label, mode, amount, deny, discard] of [
  ["普通口径首次补读成功", "standard", "700", 0],
  ["普通口径和共同基数", "standard", "700", 1],
  ["仅填写备注", "standard", "", 1],
  ["连续拒读后保留阶段覆盖和清空", "per_stage_basis", "700", 2],
  ["非满额口径与触发选择", "staged_non_full", "700", 1],
  ["修复前放弃旧输入再建新草稿", "standard", "", 0, true],
]) test("F7 映射修复前的新条款首次补读：" + label, async t => {
  const host = catalogReadHost({stale:true});
  const shell = await openCatalog(t, host, false);
  if (discard) {
    shell.type(shell.$("terms-common-base"), "810");
    selectValue(shell, "terms-kind", "per_stage_basis");
    selectValue(shell, "terms-e3", "audit");
    shell.click(shell.navButton("planning")); await flush(4);
    assert.equal(shell.$("leave").hidden, false);
    shell.click(shell.$("leave-confirm")); await flush(8);
    shell.click(shell.navButton("projects")); await flush(8);
    assert.equal(shell.$("terms-common-base").value, "");
  }
  if (amount) shell.type(shell.$("terms-common-base"), amount);
  const special = mode !== "standard";
  if (special) {
    selectValue(shell, "terms-kind", mode);
    selectValue(shell, "terms-base-kind", "explicit_basis");
    selectValue(shell, "terms-e3", "acceptance");
    shell.type(shell.$("terms-b2"), "");
    shell.type(shell.$("terms-b4"), "930");
  }
  shell.type(shell.$("terms-note"), "修复前的原文");
  shell.click(shell.$("settings-shortcut")); await flush(8);
  shell.click(shell.$("model-repair")); await flush(8);
  assert.equal(host.model().status, "completed");
  if (deny) Object.assign(host.fault, {method:"data.query", table:"tbl_packages"});
  for (let attempt=0; attempt<Math.max(1, deny); attempt++) {
    shell.click(shell.$("rules-configure")); await flush(10);
    if (!deny) continue;
    assert.match(shell.$("record-read-warning").textContent, /不可用/);
    assert.equal(shell.$("terms-save").disabled, true);
    assert.equal(shell.$("terms-confirm").disabled, true);
    assert.equal(shell.$("terms-package").value, "");
    assert.equal(shell.$("terms-basis").value, "");
    assert.equal(shell.$("terms-note").value, "修复前的原文");
    assert.match(shell.$("terms-a3").textContent, /待重新读取/);
    assert.deepEqual(host.writes(), []);
  }
  host.fault.method = "";
  shell.click(shell.navButton("projects")); await flush(10);
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.equal(shell.$("terms-draft").value, "");
  assert.equal(shell.$("terms-package").value, "");
  assert.equal(shell.$("terms-basis").value, "");
  assert.deepEqual(host.writes(), []);
  selectValue(shell, "terms-package", "package-synthetic");
  shell.click(shell.$("terms-save")); await flush(10);
  assert.deepEqual(host.writes().map(m => m.method), ["transaction.preview"]);
  const {operations} = host.writes()[0].params.plan;
  assert.equal(operations.length, 1);
  const [{entity,kind,values}] = operations;
  assert.deepEqual([entity,kind,values.package,values.basis_reference,values.note],
    ["terms_drafts","create","package-synthetic",null,"修复前的原文"]);
  const stages = [1,2,3,4,5];
  assert.deepEqual({
    kind:values.kind, base:values.base_kind, basis:values.basis_kind,
    amounts:stages.map(i => values["b"+i]), events:stages.map(i => values["e"+i]),
  }, {
    kind:special ? "special" : "standard", base:special ? "explicit_basis" : "package_net", basis:special ? mode : null,
    amounts:special ? ["700",null,"700","930","700"] : stages.map(() => amount || null),
    events:stages.map(i => special && i === 3 ? "acceptance" : "pending"),
  });
  assert.deepEqual(shell.pageErrors, []);
});

async function loadTermsHistory(shell) {
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  selectValue(shell, "terms-version", "standard_terms:history"); await flush(10);
  assert.match(shell.$("terms-history").textContent, /SYN-AGR/);
  assert.match(shell.$("terms-a3").textContent, /180\.00.*2026-01-31/);
}

for (const editing of [false, true]) test("资料刷新被拒后" + (editing ? "取消替换也不能预览，保留两侧手填原文" : "旧列表与分页不能重新选择 B"), async t => {
  const host = catalogReadHost({previewError:"合成预览边界"});
  host.rows.get("materials").push(...Array.from({length: 52}, (_, i) => lookupRow("more" + i, {code:"合成" + i})));
  const shell = await openCatalog(t, host);
  selectValue(shell, "entity-select", "materials"); await flush(10);
  const [a,b] = shell.doc.querySelectorAll("#record-list button");
  const page = shell.$("record-pages").querySelector("button:last-child");
  shell.click(a); await flush(6);
  assert.equal(shell.$("field-unit").value, "件");
  if (editing) {
    shell.type(shell.$("field-name"), "  手填名称  ");
    shell.type(shell.$("terms-note"), "  手填备注  ");
  }
  Object.assign(host.fault, {method:"data.versions", table:"tbl_materials"});
  shell.click(shell.$("records-refresh"));
  if (editing) shell.click(shell.$("leave-confirm"));
  await flush(12);
  assert.match(shell.$("error").textContent, /合成来源/);
  if (editing) {
    assert.equal(shell.$("leave").hidden, false);
    shell.click(shell.$("leave-cancel"));
  } else {
    shell.click(b); await flush(6);
    if (!shell.$("field-name").disabled) shell.type(shell.$("field-name"), "不应提交");
  }
  shell.click(shell.$("record-save")); await flush(10);
  assert.deepEqual(host.writes().map(m => [m.method, m.params.plan?.operations[0].recordId]), []);
  shell.click(page); shell.type(shell.$("record-search"), "配件"); await flush(4);
  assert.equal(shell.$("record-list").textContent, "");
  assert.equal(shell.$("record-pages").hidden, true);
  assert.match(shell.$("record-count").textContent, /重新读取|刷新/);
  assert.equal(shell.$("record-selection").textContent, "");
  assert.equal(shell.$("field-code").value, "");
  assert.equal(shell.$("field-unit").value, "");
  assert.equal(shell.$("field-name").value, editing ? "  手填名称  " : "");
  assert.equal(shell.$("terms-note").value, editing ? "  手填备注  " : "");
  assert.equal(shell.$("record-save").disabled, true);
  assert.deepEqual(shell.pageErrors, []);
});

test("设置重读模型被拒后普通导航撤下两侧旧资料、只读候选和推导，保留输入", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host, false);
  selectValue(shell, "entity-select", "materials"); await flush(10);
  shell.click(shell.doc.querySelector("#record-list button")); await flush(8);
  await loadTermsHistory(shell);
  shell.type(shell.$("field-name"), "手改名称");
  shell.type(shell.$("terms-note"), "  手填备注  ");
  shell.click(shell.$("settings-shortcut")); await flush(6);
  host.fault.method = "model.read";
  shell.click(shell.$("model-read")); await flush(8);
  shell.click(shell.navButton("projects")); await flush(8);
  assert.equal(shell.panel("projects").hidden, false);
  assert.equal(shell.$("record-list").textContent, "");
  assert.equal(shell.$("field-unit").value, "");
  assert.equal(shell.$("field-name").value, "手改名称");
  assert.equal(shell.$("terms-note").value, "  手填备注  ");
  assert.equal(shell.$("terms-common-base").value, "");
  assert.doesNotMatch(shell.$("project-manager").textContent, /SYN-PKG|SYN-AGR|180\.00|2026-01-31/);
  assert.equal(shell.$("terms-history").textContent, "");
  assert.equal(shell.$("record-read-warning").hidden, false);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

for (const table of ["packages", "standard_stages"]) test("已有草稿预览后重查历史拒读 " + table, async t => {
  const host = catalogReadHost({submitError:"合成提交边界"});
  const shell = await openCatalog(t, host);
  await loadTermsHistory(shell);
  shell.type(shell.$("terms-note"), "本次备注");
  shell.click(shell.$("terms-save")); await flush(10);
  assert.equal(host.getPending().phase, "prepared");
  assert.equal(shell.$("terms-version").disabled, false);
  Object.assign(host.fault, {method:"data.query", table:"tbl_" + table});
  selectValue(shell, "terms-version", "standard_terms:history"); await flush(10);
  assert.equal(shell.$("terms-history").textContent, "");
  assert.equal(shell.$("terms-note").value, "本次备注");
  shell.click(shell.$("settings-shortcut")); await flush(8);
  assert.equal(shell.panel("settings").hidden, false);
  if (table === "packages") {
    shell.click(shell.$("transaction-submit")); await flush(8);
    assert.deepEqual(host.writes().map(m => m.method), ["transaction.preview"]);
    assert.equal(shell.$("transaction-identity").textContent, "original-request");
    assert.equal(shell.$("transaction-summary").textContent, "");
    assert.equal(shell.$("transaction-submit").disabled, true);
    shell.click(shell.$("transaction-recover")); await flush(8);
    shell.click(shell.$("transaction-refresh")); await flush(8);
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.deepEqual(host.writes().map(m => m.method), ["transaction.preview"]);
    assert.equal(shell.$("transaction-discard").disabled, false);
    assert.doesNotMatch(shell.$("project-manager").textContent, /SYN-PKG|180\.00|2026-01-31/);
  } else {
    assert.equal(shell.$("transaction-submit").disabled, false);
    assert.match(shell.$("terms-a3").textContent, /180\.00.*2026-01-31/);
  }
  assert.deepEqual(shell.pageErrors, []);
});


for (const changed of [false, true]) test("资料拒读后更新可选资料" + (changed ? "不把旧输入套用到改名行或新行" : "核实原身份后恢复手填字段"), async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "entity-select", "materials"); await flush(8);
  const [a, oldB] = shell.doc.querySelectorAll("#record-list button");
  shell.click(a); await flush(6);
  shell.type(shell.$("field-name"), "  修改配件  ");
  shell.type(shell.$("terms-note"), "条款也有修改");
  Object.assign(host.fault, {method:"data.query", table:"tbl_materials"});
  shell.click(shell.$("records-refresh")); shell.click(shell.$("leave-confirm")); await flush(10);
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("terms-save").disabled, false, "准确归因到物料，条款仍独立可用");
  host.fault.method = "";
  if (changed) {
    host.rows.get("materials")[0].values.code = "新号";
    host.rows.get("materials")[0].values.name = "新名称";
    host.rows.get("materials").splice(1, 1);
    host.bump("materials");
  }
  shell.click(shell.$("terms-refresh-options")); await flush(12);
  shell.click(oldB); await flush(6);
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.$("field-name").value, "  修改配件  ");
  assert.equal(shell.$("terms-note").value, "条款也有修改");
  if (changed) {
    assert.equal(shell.$("record-save").disabled, true);
    assert.doesNotMatch(shell.$("record-list").textContent, /配件|电缆/);
    assert.match(shell.$("record-list").textContent, /新号.*新名称/);
    assert.equal(shell.$("record-selection").textContent, "");
    shell.click(shell.doc.querySelector("#record-list button")); await flush(4);
    assert.equal(shell.$("leave").hidden, false);
    shell.click(shell.$("leave-confirm")); await flush(8);
    assert.equal(shell.$("field-name").value, "新名称");
    assert.equal(shell.$("terms-note").value, "条款也有修改");
  }
  shell.click(shell.$("record-save")); await flush(8);
  const ops = host.writes().map(message => message.params.plan.operations[0]);
  assert.equal(ops.length, 1, shell.$("error").textContent);
  assert.equal(ops[0].recordId, "mat1");
  assert.equal(ops[0].expectedDigest, "opaque-mat1-r" + (changed ? "2" : "1"));
  assert.equal(ops[0].values.name, changed ? "新名称" : "  修改配件  ");
  assert.equal(ops[0].values.unit, "件");
  assert.deepEqual(shell.pageErrors, []);
});

const stageBaseValues = shell => [1,2,3,4,5].map(i => shell.$("terms-b" + i).value);

async function denyPackageForDraft(shell, host) {
  Object.assign(host.fault, {method:"data.query", table:"tbl_packages"});
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.equal(shell.$("terms-package").value, "");
  assert.equal(shell.$("terms-r3").value, "");
  assert.equal(shell.$("terms-warranty-duration").value, "");
  assert.doesNotMatch(shell.$("terms-a3").textContent, /180\.00|189\.00|210\.00|2026-01-31/);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-confirm").disabled, true);
  assert.deepEqual(host.writes(), []);
}

async function previewRecoveredDraft(shell, host, mode, bases, kind = "update") {
  shell.click(shell.$("terms-save")); await flush(10);
  assert.deepEqual(host.writes().map(m => m.method), ["transaction.preview"]);
  const {operations} = host.writes()[0].params.plan;
  assert.equal(operations.length, 1);
  const [op] = operations;
  assert.equal(op.entity, "terms_drafts");
  assert.equal(op.kind, kind);
  if (kind === "update") {
    assert.equal(op.recordId, "draft-synthetic");
    assert.equal(op.expectedDigest, "opaque-draft-synthetic-r1");
  }
  assert.equal(op.values.kind, "special");
  assert.equal(op.values.basis_kind, mode);
  assert.equal(op.values.package, "package-synthetic");
  assert.equal(op.values.basis_reference, "agreement-synthetic");
  assert.deepEqual([1,2,3,4,5].map(i => op.values["b" + i]), bases.map(value => value || null));
  assert.deepEqual(shell.pageErrors, []);
}

for (const [label, mode, override, repeat, basisDenied] of [
  ["阶段独立", "per_stage_basis"],
  ["非满额", "staged_non_full"],
  ["覆盖单段", "per_stage_basis", "900"],
  ["单段改回原值", "per_stage_basis", "600"],
  ["单段清空", "per_stage_basis", ""],
  ["反复切换并连续恢复", "per_stage_basis", "600", true],
  ["确认时仅合同拒读后继续编辑", "per_stage_basis", "900", false, true],
]) test("F1 共同基数改为 700 后切换口径，恢复原草稿的有效基数与预览：" + label, async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  if (basisDenied) {
    Object.assign(host.fault, {method:"data.query", table:"tbl_agreements"});
    shell.click(shell.$("terms-confirm")); await flush(10);
    assert.equal(shell.$("terms-confirm").disabled, true);
    assert.equal(shell.$("terms-save").disabled, false);
    assert.deepEqual(host.writes(), []);
  }
  shell.type(shell.$("terms-common-base"), "700");
  selectValue(shell, "terms-kind", mode);
  shell.type(shell.$("terms-total"), "1");
  if (repeat) {
    shell.type(shell.$("terms-b2"), "820");
    selectValue(shell, "terms-kind", "standard");
    selectValue(shell, "terms-kind", "staged_non_full");
  }
  if (override !== undefined) shell.type(shell.$("terms-b4"), override);
  if (repeat) selectValue(shell, "terms-kind", mode);
  const bases = ["700", "700", "700", override ?? "700", "700"];
  assert.deepEqual(stageBaseValues(shell), bases);
  const amount = shell.$("terms-a3").textContent;
  if (basisDenied) assert.doesNotMatch(amount, /210\.00|180\.00|2026-01-31/);
  else assert.match(amount, /210\.00.*2026-01-31/);
  const recovered = [];
  for (let i=0; i<(repeat ? 2 : 1); i++) {
    await denyPackageForDraft(shell, host);
    assert.equal(shell.$("terms-common-base").value, "700");
    if (repeat) await denyPackageForDraft(shell, host);
    assert.deepEqual(stageBaseValues(shell), bases);
    host.fault.method = "";
    shell.click(shell.$("terms-refresh-options")); await flush(10);
    recovered.push([stageBaseValues(shell), shell.$("terms-a3").textContent]);
  }
  await previewRecoveredDraft(shell, host, mode, bases);
  for (const [values, text] of recovered) {
    assert.deepEqual(values, bases);
    assert.match(text, /210\.00.*2026-01-31/);
    if (!basisDenied) assert.equal(text, amount);
  }
});

for (const [label, viaCommon, override] of [
  ["未切换的各段原值", false],
  ["经普通口径重新继承的值", true],
  ["经普通口径继承后单段手填的原值", true, "640"],
]) test("F1 原特殊草稿拒读时撤下未改基数，恢复" + label, async t => {
  const host = catalogReadHost();
  const mode = "per_stage_basis";
  Object.assign(host.rows.get("terms_drafts")[0].values, {
    kind:"special", basis_kind:mode, total_ratio:"1", b2:"620", b3:"630", b4:"640", b5:"650",
  });
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  if (viaCommon) {
    selectValue(shell, "terms-kind", "standard");
    selectValue(shell, "terms-kind", mode);
  }
  shell.type(shell.$("terms-note"), "手填备注");
  if (override) shell.type(shell.$("terms-b4"), override);
  const bases = viaCommon ? ["600","600","600",override ?? "600","600"] : ["600","620","630","640","650"];
  assert.deepEqual(stageBaseValues(shell), bases);
  const amount = shell.$("terms-a3").textContent;
  for (let i=0; i<2; i++) {
    await denyPackageForDraft(shell, host);
    assert.deepEqual(stageBaseValues(shell), ["","","",override ?? "",""]);
    assert.equal(shell.$("terms-note").value, "手填备注");
    assert.equal(shell.$("terms-common-base").value, "");
    host.fault.method = "";
    shell.click(shell.$("terms-refresh-options")); await flush(10);
    assert.deepEqual(stageBaseValues(shell), bases);
    assert.equal(shell.$("terms-a3").textContent, amount);
  }
  await previewRecoveredDraft(shell, host, mode, bases);
});

test("F1 原草稿变化时不能将特殊口径的阶段输入套到新版", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  shell.type(shell.$("terms-common-base"), "700");
  selectValue(shell, "terms-kind", "per_stage_basis");
  shell.type(shell.$("terms-b4"), "900");
  await denyPackageForDraft(shell, host);
  host.fault.method = "";
  host.rows.get("terms_drafts")[0].values.b1 = "800";
  host.bump("terms_drafts");
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.match(shell.$("terms-conflict").textContent, /变化/);
  assert.equal(shell.$("terms-common-base").value, "700");
  assert.equal(shell.$("terms-b4").value, "900");
  assert.equal(shell.$("terms-r3").value, "");
  assert.equal(shell.$("terms-save").disabled, true);
  shell.click(shell.$("terms-save")); await flush(8);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("F1 新草稿继承的共同基数与单段覆盖在包件恢复后用于新建预览", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-package", "package-synthetic");
  selectValue(shell, "terms-basis", "agreement-synthetic");
  shell.type(shell.$("terms-common-base"), "700");
  selectValue(shell, "terms-kind", "per_stage_basis");
  shell.type(shell.$("terms-b4"), "900");
  const bases = ["700","700","700","900","700"];
  assert.deepEqual(stageBaseValues(shell), bases);
  await denyPackageForDraft(shell, host);
  host.fault.method = "";
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.deepEqual(stageBaseValues(shell), bases);
  await previewRecoveredDraft(shell, host, "per_stage_basis", bases, "create");
});

async function deniedDraftEditor(t, host, denied, special = false) {
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  shell.type(shell.$("terms-common-base"), "700");
  shell.type(shell.$("terms-note"), "原草稿备注");
  if (special) {
    selectValue(shell, "terms-kind", "per_stage_basis");
    shell.type(shell.$("terms-total"), "1");
    shell.type(shell.$("terms-b4"), "900");
  }
  assert.match(shell.$("terms-a3").textContent, /210\.00/);
  for (const table of denied) {
    Object.assign(host.fault, {method:"data.query", table:"tbl_" + table});
    if (table === "agreements") {
      shell.click(shell.$("terms-confirm")); await flush(10);
      assert.equal(shell.$("terms-confirm").disabled, true);
      assert.doesNotMatch(shell.$("terms-basis").textContent, /SYN-AGR/);
    } else {
      selectValue(shell, "terms-draft", "");
      shell.click(shell.$("leave-confirm")); await flush(10);
      shell.click(shell.$("leave-cancel"));
      assert.equal(shell.$("terms-draft").disabled, true);
    }
    assert.equal(shell.$("terms-save").disabled, false);
    assert.equal(shell.$("terms-draft").value, "draft-synthetic");
    assert.match(shell.$("record-read-warning").textContent, /合成来源/);
    assert.deepEqual(host.writes(), []);
  }
  return shell;
}

for (const [label, denied, source, changes, path] of [
  ["合同币种", ["agreements"], "agreements", {currency:"USD"}],
  ["特殊条款包件改项目", ["agreements"], "packages", {project:"other-project"}, "special"],
  ["合同改号", ["agreements"], "agreements", {code:"SYN-NEW"}],
  ["换草稿失败后合同币种", ["terms_drafts"], "agreements", {currency:"USD"}],
  ["换草稿失败后直接确认包件已改项目", ["terms_drafts"], "packages", {project:"other-project"}, "direct"],
  ["再拒读草稿后草稿原守卫", ["agreements","terms_drafts"], "terms_drafts", {note:"已修改"}],
  ["再拒读包件后合同币种", ["agreements"], "agreements", {currency:"USD"}, "full"],
  ["资料侧联合恢复时包件改项目", ["agreements"], "packages", {project:"other-project"}, "joint"],
]) test("F2 局部拒读后保留输入，不按新依据确认：" + label, async t => {
  const host = catalogReadHost();
  const shell = await deniedDraftEditor(t, host, denied, path === "special");
  if (path === "joint") {
    shell.type(shell.$("field-name"), "手填项目名");
    host.fault.table = "tbl_projects";
    shell.click(shell.$("records-refresh")); shell.click(shell.$("leave-confirm")); await flush(10);
    shell.click(shell.$("leave-cancel"));
    assert.equal(shell.$("record-save").disabled, true);
  }
  if (path === "full") await denyPackageForDraft(shell, host);
  Object.assign(host.rows.get(source)[0].values, changes);
  host.bump(source);
  host.fault.method = "";
  if (path !== "direct") {
    shell.click(shell.$("terms-refresh-options")); await flush(10);
  }
  shell.click(shell.$("terms-confirm")); await flush(10);
  assert.deepEqual(host.writes().map(call => call.method), []);
  assert.match(shell.$("terms-conflict").textContent, /变化/);
  assert.equal(shell.$("terms-common-base").value, "700");
  assert.equal(shell.$("terms-note").value, "原草稿备注");
  if (path === "special") assert.deepEqual(stageBaseValues(shell), ["700","700","700","900","700"]);
  if (path === "joint") assert.equal(shell.$("field-name").value, "手填项目名");
  assert.doesNotMatch(shell.$("terms-a3").textContent, /210\.00|2026-01-31/);
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-confirm").disabled, true);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

for (const action of ["原样保存", "恢复后确认特殊条款", "换草稿失败后直接确认"]) test("F2 局部拒读后原依据未变：" + action, async t => {
  const host = catalogReadHost();
  const direct = action === "换草稿失败后直接确认", save = action === "原样保存";
  const shell = await deniedDraftEditor(t, host, [direct ? "terms_drafts" : "agreements"], !direct);
  if (save) return previewRecoveredDraft(shell, host, "per_stage_basis", ["700","700","700","900","700"]);
  host.fault.method = "";
  if (!direct) {
    shell.click(shell.$("terms-refresh-options")); await flush(10);
    assert.match(shell.$("terms-a3").textContent, /210\.00/);
  }
  shell.click(shell.$("terms-confirm")); await flush(10);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview"]);
  const {operations} = host.writes()[0].params.plan;
  assert.equal(operations[0].entity, direct ? "standard_terms" : "special_terms");
  assert.equal(operations[0].values.currency, "CNY");
  if (direct) assert.equal(operations[0].values.base_amount, "700.00");
  else assert.deepEqual([...operations].slice(1,6).map(op => op.values.base_amount), ["700.00","700.00","700.00","900.00","700.00"]);
  assert.equal(operations.at(-1).kind, "delete");
  assert.equal(operations.at(-1).recordId, "draft-synthetic");
  assert.equal(operations.at(-1).expectedDigest, "opaque-draft-synthetic-r1");
  assert.deepEqual(shell.pageErrors, []);
});

for (const refresh of ["terms-refresh-options","records-refresh"]) test("F2 未改输入也不能在局部拒读后连续刷新套用已改号合同 " + refresh, async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  Object.assign(host.fault, {method:"data.query", table:"tbl_agreements"});
  shell.click(shell.$("terms-confirm")); await flush(10);
  assert.equal(shell.$("terms-confirm").disabled, true);
  host.rows.get("agreements")[0].values.code = "改号合同";
  host.bump("agreements");
  host.fault.method = "";
  for (let i=0; i<2; i++) {
    shell.click(shell.$(refresh)); await flush(10);
    shell.click(shell.$("terms-confirm")); await flush(10);
    assert.deepEqual(host.writes().map(call => call.method), []);
    assert.match(shell.$("terms-conflict").textContent, /变化/);
  }
  assert.deepEqual(shell.pageErrors, []);
});

async function openMissingRelation(t, host, entity, field, alternate = false) {
  const values = entity === "projects" ? {code:"SYN-PROJECT", name:"合成项目"} : {package:"package-synthetic", material:"mat1"};
  host.rows.set(entity, [{id:"original", values:{...values, [field]:"missing-relation"}}]);
  if (alternate) host.rows.set("price_versions", [{id:"other-price",values:{
    code:"SYN-PRICE", agreement:"agreement-synthetic", version:1, currency:"CNY",
    price_coefficient:"12345", price_scale:"4", minimum:"0", version_minimum:"1", guard_target:"other-price",
  }}]);
  const shell = await openCatalog(t, host);
  if (entity !== "projects") { selectValue(shell, "entity-select", entity); await flush(10); }
  shell.click(shell.doc.querySelector("#record-list button")); await flush(8);
  assert.doesNotMatch(shell.$("field-" + field).textContent, /missing-relation/);
  return shell;
}

for (const [field, path] of [
  ["price_version", "没有有效候选"],
  ["price_version", "先选其他价格再清空"],
  ["price_version", "明确清空后拒读再恢复"],
  ["price_version", "未选择时拒读再恢复"],
  ["price_version", "明确清空后原记录变化"],
  ["customer", "项目的可选客户"],
]) test("F3 已失效的可选关联须明确选择未知才能清除：" + path, async t => {
  const entity = field === "customer" ? "projects" : "package_materials";
  const host = catalogReadHost();
  const alternate = path === "先选其他价格再清空";
  const shell = await openMissingRelation(t, host, entity, field, alternate);
  const select = () => shell.$("field-" + field);
  const clear = () => selectValue(shell, "field-" + field, "");
  const unresolved = select().selectedIndex;
  const feedback = shell.$("feedback-" + field).textContent;
  assert.doesNotMatch(shell.$("record-feedback").textContent, /必填|可先保存/);
  const unknown = [...select().options].find(opt => opt.value === "" && !opt.disabled);
  assert.match(unknown.textContent, /未知/);
  if (!alternate) assert.equal(select().options.length, 1);
  shell.click(shell.$("record-save")); await flush(8);
  assert.deepEqual(host.writes(), []);
  if (alternate) selectValue(shell, "field-" + field, "other-price");
  if (path !== "未选择时拒读再恢复") clear();
  const changed = path === "明确清空后原记录变化";
  if (path.includes("拒读") || changed) {
    shell.type(shell.$("field-note"), "保留备注");
    Object.assign(host.fault, {method:"data.query", table:"tbl_price_versions"});
    shell.click(shell.$("records-refresh")); shell.click(shell.$("leave-confirm")); await flush(12);
    shell.click(shell.$("leave-cancel"));
    assert.equal(shell.$("record-save").disabled, true);
    assert.deepEqual(host.writes(), []);
    host.fault.method = "";
    if (changed) host.bump(entity);
    shell.click(shell.$("terms-refresh-options")); await flush(10);
    assert.equal(shell.$("field-note").value, "保留备注");
    if (changed) {
      assert.equal(shell.$("record-save").disabled, true);
      assert.deepEqual(host.writes(), []);
      return;
    }
    if (path === "未选择时拒读再恢复") {
      shell.click(shell.$("record-save")); await flush(8);
      assert.deepEqual(host.writes(), []);
      assert.equal(select().selectedIndex, -1);
      clear();
    }
  }
  assert.equal(select().value, "");
  assert.equal(select().selectedIndex, 0);
  shell.click(shell.$("record-save")); await flush(10);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview"]);
  const [op] = host.writes()[0].params.plan.operations;
  assert.equal(op.entity, entity);
  assert.equal(op.kind, "update");
  assert.equal(op.recordId, "original");
  assert.equal(op.expectedDigest, "opaque-original-r1");
  assert.equal(op.values[field], null);
  assert.equal(unresolved, -1);
  assert.match(feedback, /不可用.*未知/);
  assert.deepEqual(shell.pageErrors, []);
});

for (const field of ["material","obligations"]) test("F3 不能主动清除失效的必填物料或已确认义务：" + field, async t => {
  const host = catalogReadHost();
  const shell = await openMissingRelation(t, host, "package_materials", field);
  selectValue(shell, "field-" + field, "");
  shell.click(shell.$("record-save")); await flush(10);
  assert.deepEqual(host.writes(), []);
  assert.match(shell.$("error").textContent, /不可用|必须/);
  assert.deepEqual(shell.pageErrors, []);
});

for (const method of ["data.query", "data.versions"]) test("" + method + " 包件读取拒绝，撤下推导并保留两份输入，变更后不自动套用", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  await loadTermsHistory(shell);
  shell.type(shell.$("field-code"), "  保留项目  ");
  shell.type(shell.$("terms-note"), "  保留备注  ");
  shell.type(shell.$("terms-r4"), "  暂未明确  ");
  shell.click(shell.$("terms-g5"));
  Object.assign(host.fault, {method, table:"tbl_packages"});
  shell.click(shell.$("terms-refresh-options")); await flush(12);
  assert.equal(shell.$("field-code").value, "  保留项目  ");
  assert.equal(shell.$("record-save").disabled, false, "项目没有依赖该批次");
  assert.equal(shell.$("terms-package").value, "");
  assert.equal(shell.$("terms-common-base").value, "");
  assert.equal(shell.$("terms-r3").value, "");
  assert.equal(shell.$("terms-r4").value, "  暂未明确  ");
  assert.equal(shell.$("terms-note").value, "  保留备注  ");
  assert.doesNotMatch(shell.$("project-manager").textContent, /SYN-PKG|SYN-AGR|180\.00|2026-01-31/);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-confirm").disabled, true);
  assert.equal(shell.$("terms-history").textContent, "");
  assert.match(shell.$("record-read-warning").textContent, /合成来源.*更新可选资料/);
  host.fault.method = "";
  if (method === "data.versions") {
    host.rows.get("packages")[0].values.project = "another";
    host.rows.get("packages")[0].values.code = "另一包件";
    host.bump("packages");
  }
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.equal(shell.$("terms-r4").value, "  暂未明确  ");
  assert.equal(shell.$("terms-note").value, "  保留备注  ");
  shell.click(shell.$("terms-save")); await flush(10);
  if (method === "data.versions") {
    assert.equal(shell.$("terms-save").disabled, true);
    assert.deepEqual(host.writes(), []);
    assert.match(shell.$("terms-conflict").textContent, /变化/);
    shell.click(shell.$("terms-reload")); shell.click(shell.$("leave-confirm")); await flush(10);
    assert.equal(shell.$("terms-draft").value, "");
    assert.equal(shell.$("terms-note").value, "");
    assert.equal(shell.$("field-code").value, "  保留项目  ");
  } else {
    assert.equal(host.writes().length, 1, shell.$("error").textContent);
    const op = host.writes()[0].params.plan.operations[0];
    assert.equal(op.expectedDigest, "opaque-draft-synthetic-r1");
    assert.equal(op.recordId, "draft-synthetic");
    assert.equal(op.values.b1, "600");
    assert.equal(op.values.r4, "  暂未明确  ");
    assert.equal(op.values.g5, false);
  }
  assert.deepEqual(shell.pageErrors, []);
});

for (const timing of ["原包件未变", "刷新前改属", "刷新中改属", "刷新中改属且回应丢失"]) {
  test("F6 反向更新包件的条款预览，冷重开核对同一请求：" + timing, async t => {
    const host = catalogReadHost({relatedUpdates:[["packages","package-synthetic"]]});
    const first = await openCatalog(t, host);
    selectValue(first, "terms-package", "package-synthetic");
    first.type(first.$("terms-common-base"), "700");
    first.type(first.$("terms-note"), "核对原包件");
    first.click(first.$("terms-save")); await flush(10);
    assert.equal(host.writes()[0].params.plan.operations[0].kind, "create");
    Object.assign(host.fault, {method:"data.query", table:"tbl_packages"});
    selectValue(first, "terms-version", "standard_terms:history"); await flush(10);
    assert.equal(first.$("transaction-submit").disabled, true);
    assert.deepEqual(first.pageErrors, []);
    first.close();
    host.fault.method = "";
    function movePackage() {
      host.rows.get("packages")[0].values.project = "other-project";
      host.bump("packages");
    }
    if (timing === "刷新前改属") movePackage();
    let moved = false;
    function respond(message) {
      if (!moved && timing.startsWith("刷新中") && message.method === "transaction.preview" && message.params.refresh) {
        movePackage(); moved = true;
        const reply = host.respond(message);
        if (timing.endsWith("丢失")) return {error:{code:"plugin_timeout",message:"合成刷新回应丢失"}};
        return reply;
      }
      return host.respond(message);
    }
    const unchanged = timing === "原包件未变";
    for (let attempt=0; attempt<2; attempt++) {
      const shell = withShell(t, {respond}); await flush(10);
      shell.click(shell.navButton("settings")); await flush(6);
      for (const action of ["rules-configure", "transaction-recover", "transaction-refresh"]) {
        shell.click(shell.$(action)); await flush(10);
      }
      if (!unchanged) {
        shell.click(shell.$("transaction-recover")); await flush(8);
        shell.click(shell.$("transaction-refresh")); await flush(8);
        shell.click(shell.$("transaction-submit")); await flush(8);
      }
      assert.equal(shell.$("transaction-submit").disabled, !unchanged, shell.$("error").textContent);
      assert.equal(shell.$("transaction-discard").disabled, false);
      assert.equal(shell.$("transaction-identity").textContent, "original-request");
      assert.equal(host.writes().length, unchanged ? attempt+2 : timing === "刷新前改属" ? 1 : 2);
      for (const call of host.writes().slice(1)) {
        assert.equal(call.method, "transaction.preview");
        assert.equal(call.params.requestId, "original-request");
        assert.deepEqual(call.params.plan, host.writes()[0].params.plan);
      }
      if (attempt) {
        shell.click(shell.$("transaction-discard")); await flush(8);
        assert.equal(host.getPending(), null);
      }
      assert.deepEqual(shell.pageErrors, []);
      shell.close();
    }
  });
}

test("包件拒读后冷重开仍按原请求核对，恢复读取前不可刷新或提交", async t => {
  const host = catalogReadHost();
  const first = await openCatalog(t, host);
  await loadTermsHistory(first);
  first.type(first.$("terms-note"), "原草稿备注");
  first.click(first.$("terms-save")); await flush(8);
  assert.match(catalogReview(first).textContent, /SYN-PKG.*原草稿备注/);
  Object.assign(host.fault, {method:"data.query", table:"tbl_packages"});
  selectValue(first, "terms-version", "standard_terms:history"); await flush(10);
  assert.equal(first.$("transaction-submit").disabled, true);
  assert.equal(first.$("pending-catalog").textContent, "");
  first.close();
  const cold = withShell(t, {respond:host.respond}); await flush(10);
  cold.click(cold.navButton("settings")); await flush(6);
  for (const action of ["rules-configure", "transaction-recover", "transaction-refresh", "transaction-submit"]) {
    cold.click(cold.$(action)); await flush(8);
  }
  assert.deepEqual(host.writes().map(m => m.method), ["transaction.preview"]);
  assert.equal(cold.$("transaction-submit").disabled, true);
  assert.equal(cold.$("transaction-discard").disabled, false);
  assert.equal(cold.$("transaction-identity").textContent, "original-request");
  host.fault.method = "";
  cold.click(cold.$("transaction-refresh")); await flush(10);
  assert.equal(cold.$("transaction-submit").disabled, false, cold.$("error").textContent);
  assert.match(catalogReview(cold).textContent, /SYN-PKG.*原草稿备注/);
  const [,again] = host.writes();
  assert.equal(again.params.requestId, "original-request");
  assert.deepEqual(again.params.plan, host.writes()[0].params.plan);
  assert.deepEqual(cold.pageErrors, []);
});


test("两侧联合读取后草稿单表被拒，不复用另一侧快照恢复被拒的草稿", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "entity-select", "packages"); await flush(10);
  shell.click(shell.$("records-refresh")); await flush(10);
  await loadTermsHistory(shell);
  shell.type(shell.$("terms-note"), "尚未保存");
  Object.assign(host.fault, {method:"data.query", table:"tbl_terms_drafts"});
  for (let attempt = 0; attempt < 2; attempt++) {
    shell.click(shell.$("terms-refresh-options")); await flush(10);
    assert.match(shell.$("error").textContent, /合成来源/);
    assert.equal(shell.$("terms-save").disabled, true);
    assert.equal(shell.$("terms-note").value, "尚未保存");
    assert.equal(shell.$("terms-common-base").value, "");
    assert.equal(shell.$("record-save").disabled, false);
  }
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});


// 使用真实应用壳和 SDK，宿主仅提供合成消息。冷开只有同一个宿主保有请求。
async function reopenReview(t, host) {
  const shell = withShell(t, {respond:host.respond});
  await flush(10);
  shell.click(shell.navButton("settings")); await flush(6);
  for (const id of ["rules-configure", "transaction-recover"]) {
    shell.click(shell.$(id)); await flush(8);
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.equal(shell.$("pending-catalog").textContent, "");
  }
  shell.click(shell.$("transaction-refresh")); await flush(10);
  return shell;
}

function catalogReview(shell) {
  const panel = shell.$("pending-catalog");
  assert.ok(panel && !panel.hidden, shell.$("error").textContent || "应在确认前显示实际计划");
  assert.equal(shell.$("transaction-submit").disabled, false, shell.$("error").textContent);
  assert.equal(panel.closest("#model-settings"), shell.$("model-settings"));
  assert.deepEqual(shell.pageErrors, []);
  return panel;
}

test("F1 更新物料的清空操作与同名字面值在原位可辨，冷开仍保留原文", async t => {
  const host = catalogReadHost();
  const first = await openCatalog(t,host);
  selectValue(first, "entity-select", "materials"); await flush(8);
  first.click(first.$("record-list").querySelector("button")); await flush(6);
  const spec = shell => [...catalogReview(shell).querySelectorAll("dl > div")]
    .find(field => field.querySelector("dt").textContent === "规格图号").querySelector("dd").textContent;
  const save = async value => {
    first.type(first.$("field-spec"), value);
    first.click(first.$("record-save")); await flush(8);
    assert.equal(host.writes().at(-1).params.plan.operations[0].values.spec, value || null);
    return spec(first);
  };
  assert.equal(await save(""), "清空");
  first.click(first.$("transaction-discard")); await flush(6);
  const text = await save("清空");
  assert.notEqual(text, "清空");
  assert.ok(text.includes("清空"));
  first.close();
  const cold = await reopenReview(t, host);
  assert.equal(spec(cold), text);
  assert.equal(host.writes().at(-1).params.plan.operations[0].values.spec, "清空");
  assert.ok(host.writes().every(call => call.method === "transaction.preview"));
});

for (const [currency, special] of [["EUR",false],["USD",true]]) test("F2 " + currency + " 确认版本基数只标计划币种，冷开保持一致", async t => {
  const host = catalogReadHost();
  host.rows.get("agreements")[0].values.currency = currency;
  const first = await openCatalog(t, host);
  selectValue(first, "terms-draft", "draft-synthetic"); await flush(8);
  if (special) {
    selectValue(first, "terms-kind", "per_stage_basis");
    first.type(first.$("terms-b4"), "900.50");
    first.type(first.$("terms-total"), "1");
  }
  first.click(first.$("terms-confirm")); await flush(10);
  const ops = host.writes()[0].params.plan.operations;
  assert.equal(ops[0].values.currency,currency);
  const check = shell => {
    const panel = catalogReview(shell);
    if (!special) assert.ok(panel.textContent.includes("本包件共同基数600.00 EUR"));
    const stages = panel.querySelectorAll("li");
    assert.equal(stages.length, 5);
    for (const [i, stage] of stages.entries()) {
      const base = special ? ops[i+1].values.base_amount : ops[0].values.base_amount;
      assert.ok(stage.textContent.includes("基数 " + base + " " + currency), stage.textContent);
      if (special) assert.match(stage.textContent, /（本包件净额）/);
    }
    assert.doesNotMatch(panel.textContent, / 元/);
  };
  check(first);
  first.close();
  check(await reopenReview(t,host));
});

test("F2 草稿保留原样基数和触发说明，不借依据合同猜币种", async t => {
  const host = catalogReadHost();
  host.rows.get("agreements")[0].values.currency = "EUR";
  const shell = await openCatalog(t,host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(8);
  shell.type(shell.$("terms-common-base"), "0600.00");
  shell.type(shell.$("terms-note"), "未写入");
  shell.type(shell.$("terms-t1"), "清空");
  shell.click(shell.$("terms-save")); await flush(8);
  const op = host.writes()[0].params.plan.operations[0];
  assert.equal(op.values.b1, "0600.00");
  assert.equal(op.values.currency, undefined);
  const panel = catalogReview(shell);
  assert.match(panel.textContent, /SYN-AGR/);
  assert.match(panel.querySelector("h5").textContent, /未记录币种/);
  assert.doesNotMatch(panel.textContent, / 元|EUR/);
  assert.match(panel.textContent, /备注与变更依据文本「未写入」/);
  assert.match(panel.querySelector("li").textContent, /基数 0600\.00 · 比例 .*触发说明 文本「清空」/);
});

test("物料更新可核对原对象和待保存字段，冷开复核同一计划，放弃不改原行", async t => {
  const host = catalogReadHost();
  const row = {id:"syn-mat-97", values:{code:"QA-QUAL-MATERIAL", name:"原物料", spec:"原规格", unit:"件"}};
  host.rows.set("materials", [row]);
  const first = await openCatalog(t, host);
  selectValue(first, "entity-select", "materials"); await flush(8);
  first.click(first.$("record-list").querySelector("button")); await flush(6);
  first.type(first.$("field-name"), "冷重开仅核对，不改名");
  first.type(first.$("field-spec"), "");
  first.click(first.$("record-save")); await flush(8);
  first.$("field-name").value = "预览后的表单不作依据";
  first.click(first.$("settings-shortcut")); await flush(6);
  const check = shell => {
    const panel = catalogReview(shell);
    assert.match(panel.textContent, /更新物料/);
    for (const text of ["QA-QUAL-MATERIAL", "冷重开仅核对，不改名", "件"]) assert.ok(panel.textContent.includes(text));
    assert.match(panel.textContent, /规格图号清空/);
    assert.doesNotMatch(panel.textContent, /预览后的表单|opaque-|expectedDigest/);
    assert.match(shell.$("transaction-summary").textContent, /更新物料 1 条/);
    assert.match(shell.$("transaction-effects").textContent, /tbl_materials.*syn-mat-97/);
    const summary = panel.querySelector("details > summary");
    summary.focus();
    assert.equal(shell.doc.activeElement, summary);
    shell.click(summary);
    assert.equal(summary.parentElement.open, true);
    assert.match(summary.parentElement.textContent, /syn-mat-97/);
  };
  check(first);
  first.close();
  const cold = await reopenReview(t, host);
  check(cold);
  const [hot, again] = host.writes();
  assert.deepEqual(again.params.plan, hot.params.plan);
  assert.equal(again.params.requestId, "original-request");
  assert.equal(host.getPending().previewRevision, 2);
  cold.click(cold.$("transaction-discard")); await flush(8);
  assert.equal(cold.$("pending-catalog").textContent, "");
  assert.equal(cold.$("transaction-submit").disabled, true);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview", "transaction.preview"]);
  assert.deepEqual(row.values, {code:"QA-QUAL-MATERIAL", name:"原物料", spec:"原规格", unit:"件"});
});

for (const confirm of [false,true]) test("特殊条款" + (confirm ? "确认并结束普通草稿" : "更新草稿") + "按原计划核对五段，冷开不补算金额", async t => {
  const host = catalogReadHost();
  Object.assign(host.rows.get("terms_drafts")[0].values, {r4:"0.1", r5:"0.1", e5:"warranty_end", d5:"0", d2:null, note:"原普通草稿"});
  const first = await openCatalog(t, host);
  selectValue(first, "terms-draft", "draft-synthetic"); await flush(8);
  first.type(first.$("terms-common-base"), "700");
  selectValue(first, "terms-kind", "per_stage_basis");
  first.type(first.$("terms-b4"), "900");
  first.type(first.$("terms-total"), "1");
  first.type(first.$("terms-t3"), "合成验收依据");
  first.type(first.$("terms-note"), "SYN-NOTE-97");
  first.click(first.$(confirm ? "terms-confirm" : "terms-save")); await flush(10);
  first.click(first.$("settings-shortcut")); await flush(8);
  const operations = host.writes()[0].params.plan.operations;
  const planBases = confirm ? Array.from(operations.slice(1,6), op => op.values.base_amount)
    : [1,2,3,4,5].map(n => operations[0].values["b"+n]);
  assert.deepEqual(planBases, ["700","700","700","900","700"].map(base => confirm ? base+".00" : base));
  const check = shell => {
    const panel = catalogReview(shell);
    for (const value of ["SYN-PKG","SYN-AGR","阶段独立基数","本包件净额","12 月","验收","SYN-NOTE-97","合成验收依据"])
      assert.ok(panel.textContent.includes(value), value);
    assert.match(panel.textContent, confirm ? /确认特殊条款/ : /更新条款草稿/);
    if (confirm) {
      assert.match(panel.textContent, /结束.*普通.*草稿/);
      assert.match(panel.textContent, /CNY/);
      assert.match(panel.textContent, /100\.00%/);
    } else assert.match(panel.textContent, /总比例.*1/);
    assert.match(panel.textContent, /draft-synthetic/);
    assert.doesNotMatch(panel.textContent, /70\.00|90\.00|guard_target|阶段计数|上界|下界|opaque-|package-synthetic|agreement-synthetic/);
    const stages = [...panel.querySelectorAll("ol > li")].map(li => li.textContent);
    assert.equal(stages.length, 5);
    for (const [i,name] of ["预付款","到货款","验收款","审计款","质保金"].entries()) {
      const ratio = confirm ? operations[i+1].values.ratio+"%" : operations[0].values["r"+(i+1)];
      assert.ok(stages[i].includes(name) && stages[i].includes(planBases[i]) && stages[i].includes(ratio), stages[i]);
      assert.ok(stages[i].includes("基数 " + planBases[i] + (confirm ? " 元（本包件净额）" : " · 比例 ")), stages[i]);
    }
    assert.match(stages[1], /天数.*未提供|天数.*清空/);
    assert.match(stages[4], /质保到期.*0 天.*保函替代.*是/);
  };
  check(first);
  first.close();
  const cold = await reopenReview(t, host);
  check(cold);
  assert.deepEqual(host.writes()[1].params.plan, host.writes()[0].params.plan);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview","transaction.preview"]);
  cold.click(cold.$("transaction-discard")); await flush(6);
  assert.equal(cold.$("pending-catalog").textContent, "");
});

test("普通版本使用计划头共同基数，草稿可显式清空依据，原样保留零与待修正比例", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(8);
  shell.click(shell.$("terms-confirm")); await flush(10);
  const standard = catalogReview(shell);
  assert.match(standard.textContent, /确认普通条款/);
  assert.match(standard.textContent, /本包件共同基数600\.00 元/);
  assert.match(standard.textContent, /SYN-AGR/);
  assert.match(standard.textContent, /100\.00%/);
  assert.match(standard.querySelector("ol li").textContent, /10\.00%/);
  shell.click(shell.$("transaction-discard")); await flush(8);
  selectValue(shell, "terms-basis", "");
  shell.type(shell.$("terms-r1"), "待核实");
  shell.type(shell.$("terms-r2"), "0");
  shell.click(shell.$("terms-save")); await flush(8);
  const draft = catalogReview(shell);
  assert.match(draft.textContent, /依据合同清空/);
  assert.doesNotMatch(draft.textContent, /SYN-AGR|100\.00%| 元|CNY/);
  assert.match(draft.querySelector("ol li").textContent, /待核实/);
  assert.match(draft.querySelector("ol li:nth-child(2)").textContent, /比例.*0/);
});

test("新建项目、建包件和零数量按实际关联显示，未使用的合同拒读不阻塞", async t => {
  const host = catalogReadHost({submit:"cancelled"});
  const name = "中文" + "长名称".repeat(24) + "<b>仅作文本</b>";
  host.rows.set("projects", ["SYN-P-001","SYN-P-01"].map((code,i) => ({id:"ref-"+i, values:{code,name}})));
  const shell = await openCatalog(t, host);
  shell.type(shell.$("field-code"), "SYN-NEW");
  shell.type(shell.$("field-name"), name);
  shell.click(shell.$("record-save")); await flush(8);
  const project = catalogReview(shell);
  assert.match(project.textContent, /新建项目.*SYN-NEW/);
  assert.match(project.textContent, /客户主体未提供/);
  assert.ok(project.textContent.includes(name));
  assert.equal(project.querySelector("b"), null);
  shell.click(shell.$("transaction-discard")); await flush(8);
  selectValue(shell, "entity-select", "packages"); shell.click(shell.$("leave-confirm")); await flush(10);
  shell.type(shell.$("field-code"), "SYN-NEW-PKG");
  shell.type(shell.$("field-acceptance_date"), "2026-12-02");
  selectValue(shell, "field-project", "ref-1");
  Object.assign(host.fault, {method:"data.query", table:"tbl_agreements"});
  shell.click(shell.$("record-save")); await flush(8);
  const pkg = catalogReview(shell);
  assert.match(pkg.textContent, /所属项目SYN-P-01/);
  assert.ok(pkg.textContent.includes(name));
  assert.doesNotMatch(pkg.textContent, /SYN-P-001|ref-1/);
  assert.match(pkg.textContent, /验收日期2026-12-02/);
  shell.click(shell.$("transaction-refresh")); await flush(8);
  assert.match(catalogReview(shell).textContent, /所属项目SYN-P-01/);
  shell.click(shell.$("transaction-submit")); await flush(8);
  assert.match(catalogReview(shell).textContent, /SYN-NEW-PKG/);
  shell.click(shell.$("transaction-discard")); await flush(8);
  host.fault.method = "";
  selectValue(shell, "entity-select", "package_materials"); shell.click(shell.$("leave-confirm")); await flush(10);
  selectValue(shell, "field-package", "package-synthetic");
  selectValue(shell, "field-material", "mat1");
  shell.type(shell.$("field-quantity"), "0");
  shell.click(shell.$("record-save")); await flush(8);
  assert.match(catalogReview(shell).textContent, /数量（草稿）0/);
});

test("价格版本核对单价和合同，隐藏系数、标度和守卫，模型拒读后不沿用旧内容", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "entity-select", "price_versions"); await flush(8);
  shell.type(shell.$("field-code"), "SYN-PRICE");
  shell.type(shell.$("field-version"), "3");
  shell.type(shell.$("field-price"), "100.0123");
  selectValue(shell, "field-currency", "CNY");
  selectValue(shell, "field-agreement", "agreement-synthetic");
  shell.click(shell.$("record-save")); await flush(8);
  const panel = catalogReview(shell);
  assert.match(panel.textContent, /SYN-PRICE.*版本号3.*CNY.*SYN-AGR.*单价100\.0123/);
  assert.doesNotMatch(panel.textContent, /1000123|系数|标度|守卫|下界|guard_target/);
  Object.assign(host.fault,{method:"model.read"});
  shell.click(shell.$("model-read")); await flush(8);
  assert.equal(panel.textContent, "");
  assert.equal(shell.$("transaction-submit").disabled, true);
  assert.equal(shell.$("transaction-recover").disabled, false);
  assert.equal(shell.$("field-price").value, "100.0123");
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview"]);
});

test("原状态过期或查询掉线撤下旧内容，明确刷新时隐藏，未知只查询，已应用即清除", async t => {
  const host = catalogReadHost();
  let release;
  const shell = await openCatalog(t, {...host, respond(message) {
    const reply = host.respond(message);
    if (release && message.method === "transaction.preview") return release.promise.then(() => reply);
    return reply;
  }});
  shell.type(shell.$("field-code"), "SYN-STALE");
  shell.type(shell.$("field-name"), "原请求");
  shell.click(shell.$("record-save")); await flush(8);
  const panel = catalogReview(shell);
  const removed = () => {
    assert.equal(panel.textContent, "");
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.equal(shell.$("transaction-summary").textContent, "");
  };
  for (const code of ["transaction.plan_stale", "plugin_timeout"]) {
    host.hooks.statusDenied = {code, message:"原请求暂时不可核对"};
    shell.click(shell.$("transaction-recover")); await flush(8);
    removed();
    assert.equal(shell.$("transaction-recover").disabled, false);
    host.hooks.statusDenied = null;
    shell.click(shell.$("transaction-recover")); await flush(8);
    removed();
    release = Promise.withResolvers();
    t.after(release.resolve);
    shell.click(shell.$("transaction-refresh")); await flush(4);
    removed();
    release.resolve(); await flush(8);
    release = undefined;
    assert.match(catalogReview(shell).textContent, /SYN-STALE/);
  }
  shell.click(shell.$("transaction-submit")); await flush(8);
  removed();
  assert.equal(host.getPending().phase, "submitted");
  host.markApplied();
  shell.click(shell.$("transaction-recover")); await flush(8);
  removed();
  assert.equal(host.getPending(), null);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview","transaction.preview","transaction.preview","transaction.submit"]);
});

function missingBasisHost(withCandidate = true) {
  const host = catalogReadHost();
  const candidate = {id:"replacement", values:{...host.rows.get("agreements")[0].values, code:"SYN-REPLACEMENT"}};
  host.rows.set("agreements", withCandidate ? [candidate] : []);
  host.bump("agreements");
  return host;
}

async function expectBasisRepair(shell, host) {
  const basis = shell.$("terms-basis");
  assert.equal(shell.$("terms-draft").value, "draft-synthetic");
  assert.equal(shell.$("terms-package").value, "package-synthetic");
  assert.equal(basis.disabled, false);
  assert.equal(shell.$("terms-package").disabled, true);
  assert.equal(basis.selectedIndex, -1);
  assert.match(shell.$("terms-feedback").textContent, /原依据合同.*无依据/);
  assert.doesNotMatch(shell.$("terms-a3").textContent, /180\.00|2026-01-31/);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-confirm").disabled, true);
  shell.click(shell.$("terms-save")); shell.click(shell.$("terms-confirm")); await flush(6);
  assert.deepEqual(host.writes(), []);
}

async function previewBasisRepair(shell, host, reference) {
  const note = shell.$("terms-note").value;
  assert.equal(shell.$("terms-save").disabled, false);
  shell.click(shell.$("terms-save")); await flush(12);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview"]);
  const {operations} = host.writes()[0].params.plan;
  assert.equal(operations.length, 1);
  const [op] = operations;
  assert.equal(op.kind, "update");
  assert.equal(op.entity, "terms_drafts");
  assert.equal(op.recordId, "draft-synthetic");
  assert.equal(op.expectedDigest, "opaque-draft-synthetic-r1");
  assert.equal(op.values.package, "package-synthetic");
  assert.equal(op.values.basis_reference, reference);
  assert.equal(op.values.note, note);
  assert.deepEqual(shell.pageErrors, []);
}

for (const action of ["明确改选","切换草稿后重选","候选变化后仍须选择","零候选主动清空","主动清空再重读","拒读后仍须选择"]) {
  test("F5 原草稿引用的依据合同已删除：" + action, async t => {
    const host = missingBasisHost(action !== "零候选主动清空");
    const shell = await openCatalog(t, host);
    shell.type(shell.$("field-name"), "在编项目");
    selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
    if (action === "切换草稿后重选") {
      selectValue(shell, "terms-draft", ""); await flush(10);
      selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
    }
    await expectBasisRepair(shell, host);
    shell.type(shell.$("terms-note"), "修复说明");
    const clear = action.includes("清空");
    if (clear) {
      const option = [...shell.$("terms-basis").options].find(item => item.value === "" && !item.disabled);
      assert.match(option.textContent, /无依据/);
      selectValue(shell, "terms-basis", "");
    }
    if (action.includes("重读") || action.includes("拒读") || action.includes("候选变化")) {
      if (!action.includes("候选变化")) {
        Object.assign(host.fault, {method:"data.query", table:"tbl_agreements"});
        shell.click(shell.$("terms-refresh-options")); await flush(10);
        assert.equal(shell.$("terms-basis").disabled, true);
        assert.equal(shell.$("terms-save").disabled, true);
        host.fault.method = "";
      }
      host.rows.get("agreements").push({id:"agreement-synthetic", values:{code:"合成同号新合同", currency:"CNY"}});
      host.bump("agreements");
      for (let i=0; i<2; i++) {
        shell.click(shell.$("terms-refresh-options")); await flush(10);
        if (clear) assert.equal(shell.$("terms-basis").selectedIndex, 0);
        else await expectBasisRepair(shell, host);
      }
    }
    if (clear) assert.equal(shell.$("terms-confirm").disabled, true);
    else selectValue(shell, "terms-basis", "replacement");
    assert.equal(shell.$("terms-note").value, "修复说明");
    await previewBasisRepair(shell, host, clear ? null : "replacement");
    assert.equal(shell.$("field-name").value, "在编项目");
  });
}

test("F5 旧编辑拒读后合同被删除，要先放弃原编辑并重新选草稿才能修复", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  await loadTermsHistory(shell);
  shell.type(shell.$("field-name"), "在编项目");
  shell.type(shell.$("terms-note"), "未保存旧说明");
  Object.assign(host.fault, {method:"data.query", table:"tbl_agreements"});
  selectValue(shell, "terms-version", "standard_terms:history"); await flush(10);
  host.fault.method = "";
  host.rows.set("agreements", [{id:"replacement", values:{code:"SYN-REPLACEMENT", currency:"CNY"}}]);
  host.bump("agreements");
  for (let i=0; i<2; i++) {
    shell.click(shell.$("terms-refresh-options")); await flush(10);
    assert.equal(shell.$("terms-basis").disabled, true);
    assert.equal(shell.$("terms-note").value, "未保存旧说明");
    assert.equal(shell.$("terms-save").disabled, true);
    assert.deepEqual(host.writes(), []);
  }
  selectValue(shell, "terms-draft", "draft-synthetic"); shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("terms-basis").disabled, true);
  selectValue(shell, "terms-draft", "draft-synthetic"); shell.click(shell.$("leave-confirm")); await flush(10);
  await expectBasisRepair(shell, host);
  assert.equal(shell.$("terms-note").value, "");
  selectValue(shell, "terms-basis", "replacement");
  shell.type(shell.$("terms-note"), "明确改选");
  await previewBasisRepair(shell, host, "replacement");
  assert.equal(shell.$("field-name").value, "在编项目");
});

for (const currency of ["USD", null]) test("F5 正式确认重读改选的合同币种 " + currency, async t => {
  const host = missingBasisHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  await expectBasisRepair(shell, host);
  selectValue(shell, "terms-basis", "replacement");
  host.rows.get("agreements")[0].values.currency = currency;
  host.bump("agreements");
  shell.click(shell.$("terms-confirm")); await flush(12);
  if (currency) {
    assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview"]);
    const {operations} = host.writes()[0].params.plan;
    assert.equal(operations[0].entity, "standard_terms");
    assert.equal(operations[0].values.currency, currency);
    assert.equal(operations[0].values.basis_reference, "replacement");
    assert.equal(operations.at(-1).kind, "delete");
    assert.equal(operations.at(-1).recordId, "draft-synthetic");
    assert.equal(operations.at(-1).expectedDigest, "opaque-draft-synthetic-r1");
  } else {
    assert.deepEqual(host.writes(), []);
    assert.match(shell.$("error").textContent, /币种未知/);
  }
  assert.deepEqual(shell.pageErrors, []);
});

for (const source of ["terms_drafts", "packages", "agreements"]) test("F5 修复期间原草稿、包件变化或改选的合同消失，禁止覆盖 " + source, async t => {
  const host = missingBasisHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  await expectBasisRepair(shell, host);
  selectValue(shell, "terms-basis", "replacement");
  shell.type(shell.$("terms-note"), "修复说明");
  if (source === "agreements") host.rows.set(source, []);
  else if (source === "packages") host.rows.get(source)[0].values.project = "other-project";
  else host.rows.get(source)[0].values.note = "已由他人修改";
  host.bump(source);
  if (source === "terms_drafts") {
    shell.click(shell.$("terms-refresh-options")); await flush(10);
  }
  // 包件和合同在点击预览前刚刚变化，不先刷新候选也要核对。
  shell.click(shell.$("terms-save")); await flush(10);
  shell.click(shell.$("terms-confirm")); await flush(10);
  assert.equal(shell.$("terms-note").value, "修复说明");
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-confirm").disabled, true);
  assert.match(shell.$("terms-conflict").textContent, /变化/);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

for (const [path, choice, changed] of [
  ["回看历史", "replacement", false],
  ["确认条款", "replacement", true],
  ["切换草稿", undefined, false],
  ["切换草稿", null, false],
  ["切换草稿", "replacement", true],
  ["保存草稿", "replacement", false],
]) test("F5 修复时" + path + "拒读，核对原选择和合同守卫 " + String(choice), async t => {
  const host = missingBasisHost();
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  await expectBasisRepair(shell, host);
  shell.type(shell.$("terms-note"), "保留修复说明");
  if (choice !== undefined) selectValue(shell, "terms-basis", "replacement");
  if (choice === null) selectValue(shell, "terms-basis", "");
  const save = shell.$("terms-save").onclick;
  Object.assign(host.fault, {method:"data.query", table:path === "切换草稿" ? "tbl_terms_drafts" : "tbl_agreements"});
  if (path === "切换草稿") {
    selectValue(shell, "terms-draft", ""); shell.click(shell.$("leave-confirm")); await flush(10);
    shell.click(shell.$("leave-cancel"));
  } else if (path === "回看历史") selectValue(shell, "terms-version", "standard_terms:history");
  else shell.click(shell.$(path === "确认条款" ? "terms-confirm" : "terms-save"));
  await flush(12);
  assert.match(shell.$("record-read-warning").textContent, /合成来源/);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-confirm").disabled, true);
  save(); await flush(8);
  assert.deepEqual(host.writes(), []);
  if (changed) {
    host.rows.get("agreements")[0].values.currency = "USD"; host.bump("agreements");
  }
  host.fault.method = "";
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.equal(shell.$("terms-note").value, "保留修复说明");
  if (changed) {
    assert.match(shell.$("terms-conflict").textContent, /变化/);
    assert.equal(shell.$("terms-save").disabled, true);
    assert.equal(shell.$("terms-confirm").disabled, true);
    assert.deepEqual(host.writes(), []);
  } else if (choice === undefined) await expectBasisRepair(shell, host);
  else await previewBasisRepair(shell, host, choice);
  assert.deepEqual(shell.pageErrors, []);
});

test("F5 原包件缺失时不能以合同修复为由重挂其他包件", async t => {
  const host = missingBasisHost();
  host.rows.get("packages")[0].id = "other-package"; host.bump("packages");
  const shell = await openCatalog(t, host);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  assert.equal(shell.$("terms-package").disabled, true);
  assert.equal(shell.$("terms-basis").disabled, true);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-confirm").disabled, true);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("历史合同拒读不撤下无关的建档预览，删除原合同后多次刷新不能再用条款", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  await loadTermsHistory(shell);
  shell.type(shell.$("terms-note"), "合同依据待核实");
  shell.type(shell.$("field-code"), "本次项目");
  shell.type(shell.$("field-name"), "独立项目");
  shell.click(shell.$("record-save")); await flush(8);
  Object.assign(host.fault, {method:"data.query", table:"tbl_agreements"});
  selectValue(shell, "terms-version", "standard_terms:history"); await flush(10);
  assert.equal(shell.$("transaction-submit").disabled, false);
  shell.click(shell.$("settings-shortcut")); await flush(6);
  shell.click(shell.$("transaction-discard")); await flush(6);
  shell.click(shell.navButton("projects")); await flush(8);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("record-save").disabled, false);
  assert.doesNotMatch(shell.$("project-manager").textContent, /SYN-AGR|180\.00|2026-01-31/);
  host.fault.method = "";
  host.rows.set("agreements", []); host.bump("agreements");
  for (let attempt = 0; attempt < 2; attempt++) {
    shell.click(shell.$("terms-refresh-options")); await flush(8);
    assert.equal(shell.$("terms-note").value, "合同依据待核实");
    assert.equal(shell.$("terms-basis").value, "");
    assert.equal(shell.$("terms-save").disabled, true);
  }
  assert.deepEqual(host.writes().map(m => m.method), ["transaction.preview"]);
  assert.deepEqual(shell.pageErrors, []);
});

test("模型拒读后明确放弃两份在编输入，修复并重返时不带回旧字段", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host, false);
  await loadTermsHistory(shell);
  shell.type(shell.$("field-code"), "放弃本次项目");
  shell.type(shell.$("terms-note"), "放弃本次条款");
  shell.click(shell.$("settings-shortcut")); await flush(6);
  host.fault.method = "model.read";
  shell.click(shell.$("model-read")); await flush(8);
  shell.click(shell.navButton("projects")); await flush(8);
  shell.click(shell.navButton("planning")); await flush(4);
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-confirm")); await flush(12);
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.$("field-code").value, "");
  assert.equal(shell.$("terms-note").value, "");
  host.fault.method = "";
  shell.click(shell.navButton("settings")); await flush(6);
  shell.click(shell.$("model-read")); await flush(8);
  shell.click(shell.$("rules-configure")); await flush(10);
  shell.click(shell.navButton("projects")); await flush(10);
  assert.equal(shell.$("field-code").value, "");
  assert.equal(shell.$("terms-note").value, "");
  assert.equal(shell.$("terms-draft").value, "");
  assert.equal(shell.$("terms-save").disabled, false);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("同样的错误文案，读取超时保留有效资料和预览，恢复只提交一次", async t => {
  const host = catalogReadHost({submit:"applied"});
  const shell = await openCatalog(t, host);
  await loadTermsHistory(shell);
  shell.type(shell.$("terms-note"), "合法条款");
  shell.click(shell.$("terms-save")); await flush(8);
  Object.assign(host.fault, {method:"data.query", table:"tbl_packages", code:"plugin_timeout"});
  selectValue(shell, "terms-version", "standard_terms:history"); await flush(8);
  assert.match(shell.$("error").textContent, /合成来源/);
  assert.match(shell.$("terms-a3").textContent, /180\.00.*2026-01-31/);
  assert.equal(shell.$("terms-note").value, "合法条款");
  assert.equal(shell.$("transaction-submit").disabled, false);
  host.fault.method = "";
  shell.click(shell.$("settings-shortcut")); await flush(6);
  shell.click(shell.$("transaction-submit")); await flush(10);
  assert.equal(host.getPending(), null);
  assert.deepEqual(host.writes().map(m => m.method), ["transaction.preview", "transaction.submit"]);
  assert.deepEqual(shell.pageErrors, []);
});

for (const [action, delayed] of [
  ["新建条款", false], ["新建条款", true],
  ["新建包件物料", false], ["新建包件物料", true],
  ["更新条款", false], ["更新包件物料", true],
  ["确认条款", true],
]) test("F4 待核验时拒读包件，" + action + "已应用后" + (delayed ? "稍后" : "立即") + "重读不恢复已存输入", async t => {
  const host = catalogReadHost({submit:"unknown"});
  const record = action.endsWith("包件物料"), update = action.startsWith("更新"), confirm = action === "确认条款";
  host.rows.set("package_materials", record && update ? [{id:"material-draft", values:{
    package:"package-synthetic", material:"mat1", note:"原包件物料备注",
  }}] : []);
  const shell = await openCatalog(t, host);
  selectValue(shell, "entity-select", record ? "package_materials" : "materials"); await flush(10);
  const save = record ? "record-save" : "terms-save";
  const saved = record ? "field-note" : "terms-note", other = record ? "terms-note" : "field-name";
  if (record) {
    if (update) { shell.click(shell.doc.querySelector("#record-list button")); await flush(8); }
    else {
      selectValue(shell, "field-package", "package-synthetic");
      selectValue(shell, "field-material", "mat1");
    }
    selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
  } else if (update || confirm) {
    selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10);
    shell.type(shell.$("terms-common-base"), "700");
  } else selectValue(shell, "terms-package", "package-synthetic");
  shell.type(shell.$(other), "另一侧未保存输入");
  shell.type(shell.$(saved), "本次待核验备注");
  shell.click(shell.$(confirm ? "terms-confirm" : save)); await flush(12);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview"]);
  const {operations} = host.writes()[0].params.plan;
  const first = operations[0];
  assert.equal(first.entity, record ? "package_materials" : confirm ? "standard_terms" : "terms_drafts");
  assert.equal(first.kind, update ? "update" : "create");
  assert.equal(first.values.note, "本次待核验备注");
  if (confirm) assert.equal(operations.at(-1).kind, "delete");
  if (shell.panel("settings").hidden) shell.click(shell.$("settings-shortcut"));
  shell.click(shell.$("transaction-submit")); await flush(10);
  assert.equal(host.getPending().phase, "submitted");
  shell.click(shell.navButton("projects")); await flush(8);
  assert.equal(shell.panel("projects").hidden, false);
  Object.assign(host.fault, {method:"data.query", table:"tbl_packages"});
  selectValue(shell, "terms-version", "standard_terms:history"); await flush(10);
  assert.match(shell.$("record-read-warning").textContent, /合成来源/);
  shell.click(shell.$("settings-shortcut")); await flush(6);
  shell.click(shell.$("transaction-recover")); await flush(8);
  assert.equal(host.getPending().phase, "submitted");
  assert.equal(shell.$("transaction-identity").textContent, "original-request");
  assert.equal(shell.$(save).disabled, true);
  assert.equal(shell.$(saved).value, "本次待核验备注");
  assert.equal(shell.$(other).value, "另一侧未保存输入");
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview", "transaction.submit"]);

  // 在合成列表中反映原计划的建档、草稿更新或条款确认结果，再由原请求返回 applied。
  if (update) host.rows.get(first.entity).find(row => row.id === first.recordId).values = {...first.values};
  else host.rows.get(first.entity).push({id:"saved-row", values:{...first.values, ...(confirm ? {guard_target:"saved-row"} : {})}});
  host.bump(first.entity);
  if (confirm) {
    host.rows.set("terms_drafts", host.rows.get("terms_drafts").filter(row => row.id !== operations.at(-1).recordId));
    host.bump("terms_drafts");
  }
  if (!delayed) host.fault.method = "";
  host.markApplied();
  shell.click(shell.$("transaction-recover")); await flush(12);
  assert.equal(host.getPending(), null);
  if (delayed) {
    assert.match(shell.$("error").textContent, /原请求已应用.*刷新失败/);
    assert.equal(shell.$(save).disabled, true);
    assert.equal(shell.$(saved).value, "本次待核验备注");
  }
  shell.click(shell.navButton("projects")); await flush(10);
  if (delayed) {
    host.fault.method = "";
    shell.click(shell.$("terms-refresh-options")); await flush(12);
  }
  assert.equal(shell.panel("projects").hidden, false);
  assert.equal(shell.$(other).value, "另一侧未保存输入");
  if (record) assert.equal(shell.$("terms-draft").value, "draft-synthetic");
  assert.equal(shell.$(save).disabled, false, shell.$("record-read-warning").textContent);
  shell.click(shell.$(save)); await flush(8);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview", "transaction.submit"]);
  assert.deepEqual(host.calls.filter(call => call.method === "transaction.status").map(call => call.params.requestId),
    ["original-request","original-request"]);
  assert.equal(shell.$(saved).value, "");
  assert.equal(shell.$(record ? "field-package" : "terms-package").value, "");
  if (record) assert.ok(shell.doc.querySelector("#record-list button"));
  else {
    assert.equal(shell.$("terms-draft").value, "");
    assert.equal(shell.$("terms-common-base").value, "");
    const ids = [...shell.$("terms-draft").options].map(option => option.value);
    assert.equal(ids.includes("draft-synthetic"), !confirm);
    if (!update && !confirm) assert.ok(ids.includes("saved-row"));
  }
  assert.deepEqual(shell.pageErrors, []);
});

test("资料已应用，后半段历史读取拒绝时旧行不能恢复上一版守卫", async t => {
  const host = catalogReadHost({submit:"applied"});
  const shell = await openCatalog(t, host);
  selectValue(shell, "entity-select", "materials"); await flush(10);
  const old = shell.doc.querySelector("#record-list button");
  shell.click(old); await flush(6);
  shell.type(shell.$("field-name"), "已保存的新名称");
  shell.type(shell.$("terms-note"), "未保存的独立备注");
  shell.click(shell.$("record-save")); await flush(8);
  shell.click(shell.$("settings-shortcut")); await flush(6);
  Object.assign(host.fault, {method:"data.query",table:"tbl_special_terms"});
  shell.click(shell.$("transaction-submit")); await flush(12);
  assert.match(shell.$("error").textContent, /保存已应用。刷新失败/);
  assert.equal(host.getPending(), null);
  shell.click(shell.navButton("projects")); await flush(6);
  shell.click(old); await flush(6);
  shell.click(shell.$("record-save")); await flush(8);
  assert.deepEqual(host.writes().map(m => m.method), ["transaction.preview", "transaction.submit"]);
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("terms-note").value, "未保存的独立备注");
  assert.equal(shell.$("terms-save").disabled, false);
  host.fault.method = "";
  host.rows.get("materials")[0].values.name = "已保存的新名称";
  host.bump("materials");
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.match(shell.$("record-list").textContent, /已保存的新名称/);
  assert.equal(shell.$("field-name").value, "");
  assert.equal(shell.$("terms-note").value, "未保存的独立备注");
  assert.deepEqual(shell.pageErrors, []);
});

test("初次建档读取被拒仍能进入独立的条款编辑器，恢复后只补回新资料", async t => {
  const host = catalogReadHost();
  Object.assign(host.fault, {method:"data.query",table:"tbl_projects"});
  const shell = await openCatalog(t, host, false);
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("record-read-warning").hidden, false);
  assert.match(shell.$("terms-package").textContent, /SYN-PKG/);
  assert.equal(shell.$("terms-note").disabled, false);
  shell.type(shell.$("terms-note"), "首次进入时手填");
  host.fault.method = "";
  host.rows.set("projects", [{id:"p1",values:{code:"SYN-NEW", name:"恢复后项目"}}]);
  host.bump("projects");
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.match(shell.$("record-list").textContent, /恢复后项目/);
  assert.equal(shell.$("terms-note").value, "首次进入时手填");
  assert.equal(shell.$("record-read-warning").hidden, true);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("再次读取时包件所选项目已删除，不补造旧选项或以缺失的引用保存", async t => {
  const host = catalogReadHost();
  host.rows.set("projects", [{id:"project-synthetic", values:{code:"P1", name:"原所属项目"}}]);
  const shell = await openCatalog(t, host);
  selectValue(shell, "entity-select", "packages"); await flush(10);
  shell.click(shell.doc.querySelector("#record-list button")); await flush(6);
  shell.type(shell.$("field-name"), "手填包件名称");
  Object.assign(host.fault, {method:"data.query", table:"tbl_projects"});
  shell.click(shell.$("records-refresh")); shell.click(shell.$("leave-confirm")); await flush(10);
  shell.click(shell.$("leave-cancel"));
  assert.doesNotMatch(shell.$("field-project").textContent, /原所属项目/);
  assert.equal(shell.$("field-name").value, "手填包件名称");
  host.fault.method = "";
  host.rows.set("projects", []); host.bump("projects");
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("field-project").value, "");
  assert.equal(shell.$("field-name").value, "手填包件名称");
  shell.click(shell.doc.querySelector("#record-list button")); shell.click(shell.$("leave-confirm")); await flush(10);
  assert.equal(shell.$("field-project").value, "");
  assert.doesNotMatch(shell.$("field-project").textContent, /project-synthetic|原所属项目/);
  shell.click(shell.$("record-save")); await flush(8);
  assert.match(shell.$("error").textContent, /不可用|必填|必须/);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("手改合法枚举后再拒读，仅保留新选择，撤下宿主原有的待修复选项", async t => {
  const host = catalogReadHost();
  host.rows.set("parties", [{id:"customer", values:{code:"SYN-C", name:"合成往来单位", kind:"旧类型"}}]);
  host.rows.get("terms_drafts")[0].values.warranty_duration_unit = "旧单位";
  const shell = await openCatalog(t, host);
  selectValue(shell, "entity-select", "parties"); await flush(8);
  shell.click(shell.doc.querySelector("#record-list button")); await flush(6);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(8);
  assert.match(shell.$("field-kind").textContent, /待修复.*旧类型/);
  assert.match(shell.$("terms-warranty-unit").textContent, /待修复.*旧单位/);
  selectValue(shell, "field-kind", "supplier");
  selectValue(shell, "terms-warranty-unit", "day");
  shell.type(shell.$("terms-note"), "替换单位");
  Object.assign(host.fault, {method:"data.versions",table:"tbl_parties"});
  shell.click(shell.$("records-refresh")); shell.click(shell.$("leave-confirm")); await flush(10);
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("field-kind").value, "supplier");
  assert.equal(shell.$("terms-warranty-unit").value, "day");
  assert.equal(shell.$("terms-note").value, "替换单位");
  assert.doesNotMatch(shell.$("field-kind").textContent, /待修复|旧类型/);
  assert.doesNotMatch(shell.$("terms-warranty-unit").textContent, /待修复|旧单位/);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

for (const [scenario, description] of [
  ["first", "首个包件可供已有输入直接选择"],
  ["retry", "刷新失败可重读包件，不放弃未保存的条款"],
  ["updated", "保留在编条款的原始行版本并提示变更"],
  ["moved", "另一窗口移动草稿时保留原包件归属与冲突提示"],
  ["removed", "另一窗口删除草稿时保留原包件归属与冲突提示"],
]) test("新建包件后" + description, async t => {
  const editing = !["first", "retry"].includes(scenario);
  let deny = false;
  const host = editing ? termsHost({ submit: "applied" }) : managerHost({ submit: "applied" });
  host.rows.set("projects", [{ id: "project-synthetic", values: { code: "FIRST", name: "合成项目" } }]);
  const shell = withShell(t, { respond: message => {
    if (deny && message.method === "data.query" && message.params.collection === "tbl_packages")
      return { error: { code: "plugin_read_denied", message: "包件暂不可读" } };
    const reply = host.respond(message);
    if (message.method === "transaction.submit") {
      const created = { id: "new-package", values: { code: "NEW-PKG", project: "project-synthetic" } };
      host.rows.set("packages", [...(host.rows.get("packages") ?? []), created]);
      host.bump("packages");
      deny = scenario === "retry";
      if (editing) {
        const draft = host.rows.get("terms_drafts")[0];
        if (scenario === "removed") host.rows.set("terms_drafts", []);
        else if (scenario === "moved") draft.values.package = created.id;
        else draft.values.note = "另一窗口已经编辑";
        host.bump("terms_drafts");
      }
    }
    return reply;
  } });
  await flush(8);
  shell.click(shell.navButton("settings"));
  shell.click(shell.$("rules-configure")); await flush(10);
  shell.click(shell.navButton("projects")); await flush(8);
  selectValue(shell, "entity-select", "packages"); await flush(12);
  if (editing) { selectValue(shell, "terms-draft", "draft-synthetic"); await flush(10); }
  shell.type(shell.$("terms-note"), "先写的条款备注");
  shell.type(shell.$("field-code"), "NEW-PKG");
  selectValue(shell, "field-project", "project-synthetic");
  shell.click(shell.$("record-save")); await flush(8);
  assert.equal(host.getPending()?.phase, "prepared", shell.$("error").textContent);
  shell.click(shell.$("settings-shortcut"));
  assert.equal(shell.panel("settings").hidden, false);
  shell.click(shell.$("transaction-submit")); await flush(15);
  if (deny) {
    assert.match(shell.$("error").textContent, /保存已应用。刷新失败/);
    assert.equal(shell.$("record-save").disabled, true);
    assert.equal(shell.$("field-code").disabled, true, "已保存的旧表单不能继续输入");
    assert.equal(host.getPending(), null);
  } else assert.equal(shell.$("error").textContent, "");
  shell.click(shell.navButton("projects")); await flush(8);
  if (deny) {
    assert.equal(shell.$("terms-note").value, "先写的条款备注");
    assert.doesNotMatch(shell.$("terms-package").textContent, /NEW-PKG/);
    deny = false;
    shell.click(shell.$("terms-refresh-options")); await flush(12);
    assert.equal(shell.$("leave").hidden, true);
    assert.equal(shell.$("record-save").disabled, false);
    assert.equal(shell.$("field-code").value, "");
    assert.equal(host.calls.filter(c => c.method === "transaction.preview").length, 1);
  }
  assert.equal(shell.panel("projects").hidden, false);
  assert.equal(shell.$("terms-note").value, "先写的条款备注");
  assert.equal(shell.$("terms-draft").value, editing ? "draft-synthetic" : "");
  assert.equal(shell.$("terms-package").value, editing ? "package-synthetic" : "");
  assert.match(shell.$("terms-package").textContent, /NEW-PKG/);
  if (!editing) {
    assert.equal(shell.$("terms-conflict").textContent, "");
    selectValue(shell, "terms-package", "new-package");
  } else {
    const selected = shell.$("terms-draft").selectedOptions[0];
    assert.match(selected.textContent, /SYN-PKG/);
    assert.doesNotMatch(selected.textContent, /NEW-PKG/);
    const warning = shell.$("terms-conflict");
    assert.equal(warning.getAttribute("role"), "alert");
    assert.match(warning.textContent, { updated: /已修改/, moved: /已移至.*NEW-PKG/, removed: /已删除/ }[scenario]);
    const message = warning.textContent;
    shell.type(shell.$("terms-note"), "草稿核对");
    assert.equal(warning.textContent, message);
    shell.type(shell.$("terms-note"), "先写的条款备注");
  }
  shell.click(shell.$("terms-save")); await flush(10);
  const previews = host.calls.filter(c => c.method === "transaction.preview");
  assert.equal(previews.length, 2, shell.$("error").textContent);
  const op = previews.at(-1).params.plan.operations[0];
  assert.equal(op.entity, "terms_drafts");
  assert.equal(op.values.note, "先写的条款备注");
  assert.equal(op.values.package, editing ? "package-synthetic" : "new-package");
  if (editing) {
    assert.equal(op.recordId, "draft-synthetic");
    assert.equal(op.expectedDigest, "opaque-draft-synthetic-r1", "选项读取到 r2 时仍使用原编辑版本");
  }
  assert.equal(host.calls.filter(c => c.method === "transaction.submit").length, 1);
  if (editing) {
    shell.click(shell.$("transaction-discard")); await flush(8);
    shell.click(shell.$("terms-reload")); await flush(4);
    assert.equal(shell.$("leave").hidden, false);
    shell.click(shell.$("leave-cancel")); await flush(4);
    assert.equal(shell.$("terms-note").value, "先写的条款备注");
    shell.click(shell.$("terms-reload")); await flush(4);
    shell.click(shell.$("leave-confirm")); await flush(12);
    assert.equal(shell.$("terms-conflict").textContent, "");
    assert.equal(shell.$("terms-draft").value, scenario === "removed" ? "" : "draft-synthetic");
    assert.equal(shell.$("terms-package").value, { updated: "package-synthetic", moved: "new-package", removed: "" }[scenario]);
    assert.equal(shell.$("terms-note").value, scenario === "updated" ? "另一窗口已经编辑" : "");
  }
  assert.deepEqual(shell.pageErrors, []);
});

test("历史条款读取发现合同已改名时不混用新依据，不干扰在编草稿及到期推导", async t => {
  const host = termsHost();
  host.rows.set("standard_terms", [{ id: "history", values: { package: "package-synthetic",
    basis_reference: "agreement-synthetic", currency: "CNY", warranty_duration_value: "12",
    warranty_duration_unit: "month", warranty_start_rule: "acceptance" } }]);
  host.rows.get("packages")[0].values.acceptance_date = "2026-01-01";
  const shell = withShell(t, { respond: host.respond }); await flush(10);
  shell.click(shell.navButton("projects")); await flush(8);
  selectValue(shell, "entity-select", "agreements"); await flush(12);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(12);
  shell.type(shell.$("terms-note"), "在编条款说明");
  const due = shell.$("terms-a3").textContent;
  assert.match(due, /2026-01-31/);
  host.rows.get("agreements")[0].values.code = "NEW-AGR";
  host.rows.get("packages")[0].values.acceptance_date = "2026-02-01";
  host.bump("agreements"); host.bump("packages");
  selectValue(shell, "terms-version", "standard_terms:history"); await flush(12);
  assert.match(shell.$("error").textContent, /已变化.*刷新/);
  assert.equal(shell.$("terms-history").textContent, "");
  assert.match(shell.$("terms-basis").textContent, /SYN-AGR/);
  assert.match(shell.$("record-list").textContent, /SYN-AGR/);
  assert.equal(shell.$("terms-note").value, "在编条款说明");
  assert.equal(shell.$("terms-a3").textContent, due);
  assert.deepEqual(shell.pageErrors, []);
});

test("条款真实交互：选中已保存草稿、普通共同基数只写头、五阶段和结束草稿同笔预览",async t=>{
  const host=termsHost();const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);selectValue(shell,"terms-draft","draft-synthetic");await flush(4);
  assert.equal(shell.$("terms-common-base").value,"600");assert.equal(shell.$("terms-b1").disabled,true);assert.match(shell.$("terms-a3").textContent,/验收事实缺失/);assert.equal(shell.$("terms-g5").checked,true);
  shell.click(shell.$("terms-confirm"));await flush(8);const plan=host.calls.find(call=>call.method==="transaction.preview").params.plan;
  assert.equal(plan.operations.length,7);assert.equal(plan.operations[0].values.base_amount,"600.00");assert.equal(plan.operations[0].values.currency,"CNY");assert.equal(plan.operations[0].values.basis_reference,"agreement-synthetic");assert.ok(plan.operations.slice(1,6).every(operation=>!Object.hasOwn(operation.values,"base_amount")));
  assert.equal(plan.operations[3].values.trigger,"acceptance");assert.equal(plan.operations.at(-1).expectedDigest,"opaque-draft-synthetic-r1");assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);assert.deepEqual(shell.pageErrors,[]);
});

test("确认条款时合同版本跨表变化，保留原草稿且不借新数据提交", async t => {
  const host = termsHost();
  let confirming = false, probes = 0;
  const shell = withShell(t, { respond: message => {
    const response = host.respond(message);
    if (confirming && message.method === "data.versions" && ++probes === 2) {
      response.result.versions.tbl_agreements.dataRevision++;
    }
    return response;
  } });
  await flush(8);
  shell.click(shell.$("rules-configure")); await flush(8);
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(8);
  shell.type(shell.$("terms-note"), "本次未保存的条款");
  confirming = true;
  shell.click(shell.$("terms-confirm")); await flush(12);
  assert.match(shell.$("error").textContent, /读取期间来源已变化/);
  assert.equal(shell.$("terms-draft").value, "draft-synthetic");
  assert.equal(shell.$("terms-note").value, "本次未保存的条款");
  assert.equal(host.calls.filter(call => call.method === "transaction.preview").length, 0);
});

test("打开包件详情只使用列表同次读取的关联，刷新时合同变化不会串入旧包件", async t => {
  const host = termsHost();
  let drift = false;
  const shell = withShell(t, { respond: message => {
    const response = host.respond(message);
    if (drift && message.method === "data.query" && message.params.collection === "tbl_package_agreement_bindings") {
      response.result.dataRevision = 2;
    }
    return response;
  } });
  await flush(12);
  selectValue(shell, "entity-select", "packages"); await flush(12);
  host.rows.get("packages")[0].values.code = "SYN-CHANGED";
  host.rows.set("package_agreement_bindings", [{ id:"binding", values: { package:"package-synthetic", agreement:"agreement-synthetic" } }]);
  const before = host.calls.length;
  shell.click(shell.$("record-list").querySelector("button")); await flush(6);
  assert.equal(shell.$("field-code").value, "SYN-PKG");
  assert.match(shell.$("record-detail").textContent, /尚未绑定/);
  assert.equal(host.calls.slice(before).some(call => call.method.startsWith("data.")), false);
  drift = true;
  shell.click(shell.$("records-refresh")); await flush(12);
  assert.match(shell.$("error").textContent, /读取期间来源已变化/);
  assert.equal(shell.$("field-code").value, "SYN-PKG");
  assert.doesNotMatch(shell.$("record-detail").textContent, /SYN-AGR/);
  drift = false;
  shell.click(shell.$("records-refresh")); await flush(12);
  shell.click(shell.$("record-list").querySelector("button")); await flush(6);
  assert.equal(shell.$("field-code").value, "SYN-CHANGED");
  assert.match(shell.$("record-detail").textContent, /SYN-AGR/);
  assert.deepEqual(shell.pageErrors, []);
});

test("联合刷新时同一包件在资料和条款中必须同名，读取中途变更时保留原视图", async t => {
  const host = termsHost();
  let refresh = false, readPackage = false, changed = false;
  const shell = withShell(t, { respond: message => {
    const reply = host.respond(message);
    if (!refresh) return reply;
    if (message.method === "data.query" && message.params.collection === "tbl_packages") {
      readPackage = true;
      if (changed) reply.result.dataRevision = 2;
    }
    if (message.method === "data.versions" && readPackage && reply.result.versions.tbl_terms_drafts) {
      host.rows.get("packages")[0].values.code = "SYN-OTHER";
      changed = true;
      reply.result.versions.tbl_packages.dataRevision = 2;
    }
    return reply;
  } });
  await flush(12);
  selectValue(shell, "entity-select", "packages"); await flush(12);
  refresh = true;
  shell.click(shell.$("records-refresh")); await flush(15);
  assert.equal(changed, true);
  assert.match(shell.$("error").textContent, /读取期间来源已变化/);
  for (const id of ["record-list", "terms-package", "terms-draft"]) {
    assert.match(shell.$(id).textContent, /SYN-PKG/);
    assert.doesNotMatch(shell.$(id).textContent, /SYN-OTHER/);
  }
  assert.deepEqual(shell.pageErrors, []);
});

test("首次列出条款时并发确认草稿，拒绝展示草稿和替代它的新版本", async t => {
  const host = termsHost();
  let changed = false;
  const shell = withShell(t, { respond: message => {
    const response = host.respond(message);
    if (message.method === "data.query" && message.params.collection === "tbl_terms_drafts" && !changed) {
      host.rows.set("terms_drafts", []);
      host.rows.set("standard_terms", [{ id:"new-version", values:{ package:"package-synthetic" } }]);
      changed = true;
    }
    if (message.method === "data.versions" && changed && response.result.versions.tbl_terms_drafts) {
      response.result.versions.tbl_terms_drafts.dataRevision++;
      response.result.versions.tbl_standard_terms.dataRevision++;
    }
    if (message.method === "data.query" && changed && message.params.collection === "tbl_standard_terms") response.result.dataRevision++;
    return response;
  } });
  await flush(15);
  assert.equal(changed, true);
  assert.match(shell.$("error").textContent, /读取期间来源已变化/);
  assert.equal(shell.$("terms-draft").options.length, 1);
  assert.equal(shell.$("terms-version").options.length, 1);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(host.calls.some(call => call.method === "transaction.preview"), false);
  assert.deepEqual(shell.pageErrors, []);
});

test("建档翻读中途版本变化不发布半份记录，终止时释放下一页游标", async t => {
  const host = managerHost();
  const calls = [];
  let changing = false;
  const shell = withShell(t, { respond: message => {
    if (changing && message.method === "data.query" && message.params.collection === "tbl_projects") {
      if (message.params.cursor === "cursor-two") throw Error("不应继续读取过期列表");
      const next = message.params.cursor === "cursor-one";
      // 每次返回一行。第一页计数、字段和游标均有效，只在第二页改变数据版本。
      const page = host.respond({ ...message, params: { ...message.params, cursor: next ? "1" : undefined, pageSize: 1 } }).result;
      assert.equal(page.totalRows, 3);
      assert.deepEqual(page.items.map(row => row.id), [next ? "second" : "new"]);
      calls.push(message.params.cursor);
      return { result: { ...page, dataRevision: next ? 2 : 1, nextCursor: next ? "cursor-two" : "cursor-one" } };
    }
    if (changing && message.method === "data.releaseCursor") {
      calls.push(message.params.cursor);
      return { result: { released: true } };
    }
    return host.respond(message);
  } });
  await flush(8);
  host.rows.set("projects", [
    { id: "new", values: { code: "HALF-READ", name: "合成未完成页" } },
    { id: "second", values: { code: "HALF-READ-2", name: "合成第二页" } },
    { id: "third", values: { code: "HALF-READ-3", name: "合成末页" } },
  ]);
  changing = true;
  shell.click(shell.$("records-refresh")); await flush(12);
  assert.match(shell.$("error").textContent, /读取期间来源已变化/);
  assert.doesNotMatch(shell.$("record-list").textContent, /HALF-READ/);
  assert.deepEqual(calls, [undefined, "cursor-one", "cursor-two"]);
  assert.equal(shell.$("record-save").disabled, true);
  changing = false;
  shell.click(shell.$("records-refresh")); await flush(12);
  assert.match(shell.$("record-list").textContent, /HALF-READ/);
  assert.match(shell.$("record-list").textContent, /HALF-READ-3/);
});

test("条款预览读取未完成时离开不能越过忙碌并清除脏状态，结束后仍可无损导航与取消",async t=>{
  const host=termsHost({submit:"cancelled"});const gate=Promise.withResolvers();let delay=false;
  const shell=withShell(t,{respond:message=>{const reply=host.respond(message);return delay&&message.method==="data.query"&&message.params.collection==="tbl_agreements"?gate.promise.then(()=>reply):reply;}});
  t.after(()=>gate.resolve());await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.navButton("projects"));selectValue(shell,"terms-draft","draft-synthetic");await flush(8);shell.type(shell.$("terms-note"),"异步期间必须保留");
  delay=true;shell.click(shell.$("terms-confirm"));await flush();shell.click(shell.navButton("delivery"));shell.click(shell.$("leave-confirm"));gate.resolve();await flush(12);
  assert.equal(shell.panel("projects").hidden,false,"未完成预览时不得离开后再生成隐藏预览");assert.equal(shell.$("leave").hidden,true);assert.equal(shell.$("terms-note").value,"异步期间必须保留");assert.equal(host.getPending().phase,"prepared");assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);
  shell.click(shell.navButton("settings"));await flush();assert.equal(shell.$("leave").hidden,true);shell.click(shell.$("transaction-submit"));await flush(8);assert.equal(host.getPending().phase,"prepared");shell.click(shell.$("transaction-discard"));await flush(8);
  shell.click(shell.navButton("delivery"));await flush();assert.equal(shell.$("leave").hidden,false,"取消原生确认和放弃预览不能清掉条款脏状态");shell.click(shell.$("leave-cancel"));assert.equal(shell.$("terms-note").value,"异步期间必须保留");assert.equal(shell.doc.activeElement,shell.navButton("delivery"));assert.deepEqual(shell.pageErrors,[]);
});

test("延迟预览失败、原生取消和未知恢复均锁住导航到响应结束，不自动重提或清输入",async t=>{
  for(const phase of ["preview-failed","submit-cancelled","recover-unknown"]) {
    const host=termsHost({submit:phase==="submit-cancelled"?"cancelled":"unknown"});
    const gate=Promise.withResolvers();let delayed=false;
    const method=phase==="preview-failed"?"transaction.preview":phase==="submit-cancelled"?"transaction.submit":"transaction.status";
    const shell=withShell(t,{respond:message=>{
      const reply=host.respond(message);
      return delayed&&message.method===method?gate.promise.then(()=>phase==="preview-failed"?{error:{code:"plugin_write_conflict",message:"合成延迟预览拒绝"}}:reply):reply;
    }});
    t.after(()=>gate.resolve());await flush(8);shell.click(shell.$("rules-configure"));await flush(8);
    shell.click(shell.navButton("projects"));selectValue(shell,"terms-draft","draft-synthetic");await flush(8);shell.type(shell.$("terms-note"),`保护-${phase}`);
    if(phase!=="preview-failed") {shell.click(shell.$("terms-confirm"));await flush(8);shell.click(shell.navButton("settings"));}
    if(phase==="recover-unknown") {shell.click(shell.$("transaction-submit"));await flush(8);}
    delayed=true;shell.click(shell.$(phase==="preview-failed"?"terms-confirm":phase==="submit-cancelled"?"transaction-submit":"transaction-recover"));await flush();
    assert.equal(shell.$("workspace").getAttribute("aria-busy"),"true");
    for(const button of [...shell.doc.querySelectorAll("#nav button")]) assert.equal(button.disabled,true);
    // 即便收到程序派发的click，业务处理器也不能绕过同一活动门禁。
    shell.navButton("delivery").dispatchEvent(new shell.doc.defaultView.MouseEvent("click",{bubbles:true}));
    shell.$("back").dispatchEvent(new shell.doc.defaultView.MouseEvent("click",{bubbles:true}));
    assert.equal(shell.$("leave").hidden,true);assert.equal(shell.hostActions.filter(method=>method==="navigation.back").length,0);
    gate.resolve();await flush(12);
    assert.equal(shell.$("workspace").getAttribute("aria-busy"),"false");assert.equal(shell.navButton("delivery").disabled,false);
    assert.equal(shell.$("terms-note").value,`保护-${phase}`);
    assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,1);
    assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,phase==="preview-failed"?0:1);
    if(phase==="preview-failed") {
      assert.match(shell.$("error").textContent,/延迟预览拒绝/);assert.equal(host.getPending(),null);
    } else {
      assert.equal(host.getPending().requestId,"original-request");assert.equal(host.getPending().phase,phase==="submit-cancelled"?"prepared":"submitted");
      shell.click(shell.navButton("projects"));assert.equal(shell.$("leave").hidden,true);
      if(phase==="submit-cancelled") {shell.click(shell.$("transaction-discard"));await flush(8);}
    }
    if(phase!=="recover-unknown") {
      shell.click(shell.navButton("delivery"));assert.equal(shell.$("leave").hidden,false);shell.key("Escape");
      assert.equal(shell.$("terms-note").value,`保护-${phase}`);assert.equal(shell.doc.activeElement,shell.navButton("delivery"));
    }
    assert.deepEqual(shell.pageErrors,[]);
  }
});

test("离开确认期间阻止管理操作，取消恢复原入口与表单；放弃重读失败不清任一脏表单",async t=>{
  const host=termsHost();let deny=false;
  const shell=withShell(t,{respond:message=>deny&&message.method==="data.query"&&message.params.collection==="tbl_terms_drafts"?{error:{code:"plugin_read_denied",message:"合成放弃前读取拒绝"}}:host.respond(message)});
  await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.navButton("projects"));selectValue(shell,"terms-draft","draft-synthetic");await flush(8);
  shell.type(shell.$("field-code"),"SYN-KEEP");shell.type(shell.$("field-name"),"保留建档");shell.type(shell.$("terms-note"),"保留条款");shell.click(shell.navButton("delivery"));
  assert.equal(shell.$("workspace").inert,true);assert.equal(shell.$("leave").getAttribute("role"),"dialog");assert.equal(shell.$("leave").getAttribute("aria-modal"),"true");
  const before=host.calls.length;shell.click(shell.$("terms-confirm"));shell.click(shell.$("record-save"));selectValue(shell,"terms-draft","");await flush();
  assert.equal(host.calls.length,before,"离开确认期间不得发起读取或预览");assert.equal(shell.$("terms-draft").value,"draft-synthetic");
  shell.click(shell.$("leave-cancel"));assert.equal(shell.doc.activeElement,shell.navButton("delivery"));assert.equal(shell.$("workspace").inert,false);
  shell.click(shell.navButton("delivery"));deny=true;shell.click(shell.$("leave-confirm"));await flush(12);
  assert.equal(shell.panel("projects").hidden,false);assert.equal(shell.$("leave").hidden,false);assert.match(shell.$("error").textContent,/放弃前读取拒绝/);assert.equal(shell.doc.activeElement,shell.$("leave-cancel"));
  assert.equal(shell.$("field-code").value,"SYN-KEEP");assert.equal(shell.$("field-name").value,"保留建档");assert.equal(shell.$("terms-note").value,"保留条款");assert.equal(shell.$("terms-draft").value,"draft-synthetic");
  shell.click(shell.$("leave-cancel"));shell.click(shell.navButton("reports"));assert.equal(shell.$("leave").hidden,false,"失败不能清除离开保护");
  shell.click(shell.$("leave-cancel"));assert.equal(host.calls.filter(call=>call.method==="transaction.preview"||call.method==="transaction.submit").length,0);assert.deepEqual(shell.pageErrors,[]);
});

test("资料替换读取失败保留原类别、原输入和脏状态，修复后可显式完成导航",async t=>{
  const host=termsHost();let deny=true;
  const shell=withShell(t,{respond:message=>deny&&message.method==="data.query"&&message.params.collection==="tbl_materials"?{error:{code:"plugin_read_denied",message:"合成资料替换拒绝"}}:host.respond(message)});
  await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.navButton("projects"));shell.type(shell.$("field-code"),"SYN-ORIGINAL");shell.type(shell.$("field-name"),"原项目");
  selectValue(shell,"entity-select","materials");shell.click(shell.$("leave-confirm"));await flush(8);
  assert.equal(shell.$("entity-select").value,"projects");assert.equal(shell.$("field-code").value,"SYN-ORIGINAL");assert.equal(shell.$("field-name").value,"原项目");assert.equal(shell.$("leave").hidden,false);assert.match(shell.$("error").textContent,/资料替换拒绝/);
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("record-save").disabled,false,"保留的项目仍可按原守卫预览");
  deny=false;selectValue(shell,"entity-select","materials");shell.click(shell.$("leave-confirm"));await flush(8);assert.equal(shell.$("entity-select").value,"materials");assert.equal(shell.$("field-code").value,"");assert.equal(shell.$("leave").hidden,true);assert.equal(shell.doc.activeElement,shell.$("entity-select"));
  shell.click(shell.navButton("delivery"));assert.equal(shell.$("leave").hidden,true);assert.deepEqual(shell.pageErrors,[]);
});

test("整页刷新后半段读取失败也保留两份草稿，不能先替换建档再报条款失败",async t=>{
  const host=termsHost();let deny=false;
  const shell=withShell(t,{respond:message=>deny&&message.method==="data.query"&&message.params.collection==="tbl_special_terms"?{error:{code:"plugin_read_denied",message:"合成历史条款读取拒绝"}}:host.respond(message)});
  await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.navButton("projects"));selectValue(shell,"terms-draft","draft-synthetic");await flush(8);
  shell.type(shell.$("field-code"),"SYN-KEEP-BOTH");shell.type(shell.$("field-name"),"完整保留");shell.type(shell.$("terms-note"),"刷新失败仍保留");
  deny=true;shell.click(shell.$("records-refresh"));shell.click(shell.$("leave-confirm"));await flush(12);
  assert.equal(shell.$("field-code").value,"SYN-KEEP-BOTH");assert.equal(shell.$("field-name").value,"完整保留");assert.equal(shell.$("terms-note").value,"刷新失败仍保留");assert.equal(shell.$("terms-draft").value,"draft-synthetic");assert.equal(shell.$("leave").hidden,false);assert.match(shell.$("error").textContent,/历史条款读取拒绝/);
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("record-save").disabled,false);
  assert.equal(shell.$("terms-save").disabled,false);
  shell.click(shell.$("terms-save"));await flush(8);
  assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,1);
  assert.equal(shell.$("terms-note").value,"刷新失败仍保留");
  assert.deepEqual(shell.pageErrors,[]);
});

test("换草稿被拒后可用原草稿身份预览未保存的输入", async t => {
  const host = termsHost();
  let deny = false;
  const shell = withShell(t, {respond: message => deny && message.method === "data.query" && message.params.collection === "tbl_terms_drafts"
    ? {error:{code:"plugin_read_denied",message:"无法读取草稿列表"}} : host.respond(message)});
  await flush(8);
  shell.click(shell.$("rules-configure")); await flush(8);
  selectValue(shell,"terms-draft","draft-synthetic"); await flush(8);
  shell.type(shell.$("terms-note"),"保存在原条款草稿");
  deny = true;
  selectValue(shell,"terms-draft",""); shell.click(shell.$("leave-confirm")); await flush(8);
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("terms-draft").value,"draft-synthetic");
  shell.click(shell.$("terms-save")); await flush(8);
  const plan = host.calls.find(call => call.method === "transaction.preview")?.params.plan;
  assert.equal(plan?.operations[0].recordId,"draft-synthetic");
  assert.equal(plan.operations[0].values.note,"保存在原条款草稿");
});

test("新条款已应用但刷新失败时锁定已存内容，更新可选资料恢复空白表单并保留在编项目", async t => {
  const host = termsHost({ submit: "applied" });
  let deny = false;
  const shell = withShell(t, {respond: message => deny && message.method === "data.query" && message.params.collection === "tbl_terms_drafts"
    ? {error: {code: "plugin_read_denied", message: "暂时无法读取草稿"}} : host.respond(message)});
  await flush(8);
  shell.click(shell.$("rules-configure")); await flush(8);
  shell.type(shell.$("field-code"), "KEEP-PROJECT");
  selectValue(shell, "terms-package", "package-synthetic");
  shell.type(shell.$("terms-note"), "已保存条款");
  shell.click(shell.$("terms-save")); await flush(8);
  assert.equal(shell.$("terms-refresh-options").disabled, true);
  deny = true;
  shell.click(shell.$("transaction-submit")); await flush(10);
  assert.equal(host.getPending(), null);
  assert.match(shell.$("error").textContent, /保存已应用。刷新失败/);
  assert.equal(shell.$("terms-note").disabled, true);
  assert.equal(shell.$("record-read-warning").hidden, false);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("field-code").disabled, false);
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-note").value, "已保存条款");
  deny = false;
  shell.click(shell.$("terms-refresh-options")); await flush(10);
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.$("terms-note").value, "");
  assert.equal(shell.$("terms-note").disabled, false);
  assert.equal(shell.$("terms-package").value, "");
  assert.equal(shell.$("record-read-warning").hidden, true);
  assert.equal(shell.$("field-code").value, "KEEP-PROJECT");
  assert.equal(host.calls.filter(c => c.method === "transaction.preview").length, 1);
  assert.equal(host.calls.filter(c => c.method === "transaction.submit").length, 1);
  assert.deepEqual(shell.pageErrors, []);
});

test("已应用后重读失败仍提示保存结果，按钮与 Enter 均不能用旧表单再预览", async t => {
  const host = managerHost({submit:"applied"});
  let deny = false;
  const shell = withShell(t, {respond: message => deny && message.method === "data.query" && message.params.collection === "tbl_projects"
    ? {error:{code:"plugin_read_denied",message:"无法刷新项目列表"}} : host.respond(message)});
  await flush(8);
  shell.click(shell.$("rules-configure")); await flush(8);
  shell.type(shell.$("field-code"),"SYN-APPLIED"); shell.type(shell.$("field-name"),"合成项目");
  shell.click(shell.$("record-save")); await flush(8);
  deny = true;
  shell.click(shell.$("transaction-submit")); await flush(8);
  assert.equal(host.getPending(),null);
  assert.match(shell.$("error").textContent,/保存已应用。刷新失败/);
  assert.equal(shell.$("record-save").disabled,true);
  shell.$("field-name").dispatchEvent(new shell.doc.defaultView.KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));
  await flush(8);
  assert.equal(host.calls.filter(call => call.method === "transaction.preview").length,1);
  deny = false;
  shell.click(shell.$("records-refresh")); await flush(8);
  assert.equal(shell.$("record-save").disabled,false);
});

test("返回平台等待与拒绝保留原输入、脏标记及pending身份，仅实际关闭页面才丢内存",async t=>{
  const host=termsHost();const gate=Promise.withResolvers();let wait=false;
  const shell=withShell(t,{respond:host.respond,navigate:()=>wait?gate.promise:{error:{code:"host_navigation_denied",message:"合成返回拒绝"}}});
  t.after(()=>gate.resolve({error:{code:"host_navigation_denied",message:"合成返回拒绝"}}));
  await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.navButton("projects"));selectValue(shell,"terms-draft","draft-synthetic");await flush(8);shell.type(shell.$("terms-note"),"返回失败仍保留");
  shell.click(shell.$("back"));assert.equal(shell.$("leave").hidden,false);shell.click(shell.$("leave-confirm"));await flush(8);
  assert.equal(shell.$("leave").hidden,false);assert.match(shell.$("error").textContent,/返回平台失败/);assert.equal(shell.$("terms-note").value,"返回失败仍保留");shell.key("Escape");assert.equal(shell.doc.activeElement,shell.$("back"));
  shell.click(shell.$("terms-confirm"));await flush(8);const pending=structuredClone(host.getPending());
  wait=true;shell.click(shell.$("back"));shell.click(shell.$("leave-confirm"));await flush();
  assert.equal(shell.$("workspace").getAttribute("aria-busy"),"true");assert.equal(shell.$("back").disabled,true);shell.key("Escape");assert.equal(shell.$("leave").hidden,true);
  gate.resolve({error:{code:"host_navigation_denied",message:"合成返回拒绝"}});await flush(8);
  assert.equal(shell.$("leave").hidden,false);assert.equal(host.getPending().requestId,pending.requestId);assert.equal(host.getPending().phase,pending.phase);assert.equal(shell.$("terms-note").value,"返回失败仍保留");assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,1);assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);
  shell.click(shell.$("leave-cancel"));shell.click(shell.navButton("settings"));assert.equal(shell.$("leave").hidden,true);assert.equal(shell.$("transaction-identity").textContent,"original-request");assert.equal(shell.$("transaction-submit").disabled,false);assert.deepEqual(shell.pageErrors,[]);
});

test("无草稿返回也占用同一活动门禁，宿主拒绝后正常恢复导航",async t=>{
  const gate=Promise.withResolvers();const shell=withShell(t,{navigate:()=>gate.promise});t.after(()=>gate.resolve({result:{navigated:true}}));
  await flush(8);shell.click(shell.$("back"));await flush();assert.equal(shell.$("workspace").getAttribute("aria-busy"),"true");assert.equal(shell.$("back").disabled,true);
  const posted=shell.webviewPosted.length;shell.click(shell.$("model-read"));await flush();assert.equal(shell.webviewPosted.length,posted,"返回请求期间也不能启动管理操作");
  shell.navButton("delivery").dispatchEvent(new shell.doc.defaultView.MouseEvent("click",{bubbles:true}));shell.$("back").dispatchEvent(new shell.doc.defaultView.MouseEvent("click",{bubbles:true}));assert.equal(shell.panel("dashboard").hidden,false);assert.equal(shell.hostActions.filter(method=>method==="navigation.back").length,1);
  gate.resolve({error:{code:"host_navigation_denied",message:"合成返回拒绝"}});await flush(8);assert.equal(shell.$("workspace").getAttribute("aria-busy"),"false");assert.equal(shell.navButton("delivery").disabled,false);shell.click(shell.navButton("delivery"));assert.equal(shell.panel("delivery").hidden,false);assert.deepEqual(shell.pageErrors,[]);
});

test("切换资料类别后完整旧草稿仍按宿主合同币种与最新包件事件确认，未保存输入保留",async t=>{
  const host=termsHost();host.rows.get("packages")[0].values.acceptance_date="2026-01-01";
  const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);
  selectValue(shell,"entity-select","materials");await flush(8);selectValue(shell,"terms-draft","draft-synthetic");await flush(8);
  const loadedProjection=shell.$("terms-a3").textContent;assert.equal(shell.$("terms-confirm").disabled,false);
  shell.type(shell.$("terms-note"),"未保存的条款说明");selectValue(shell,"entity-select","parties");await flush(8);assert.equal(shell.$("leave").hidden,true);assert.equal(shell.$("terms-note").value,"未保存的条款说明");
  host.rows.get("agreements")[0].values.currency="USD";host.rows.get("packages")[0].values.acceptance_date="2026-02-01";
  shell.click(shell.$("terms-confirm"));await flush(12);const previews=host.calls.filter(call=>call.method==="transaction.preview");
  assert.equal(previews.length,1,shell.$("error").textContent);assert.equal(previews[0].params.plan.operations[0].values.currency,"USD");assert.equal(previews[0].params.plan.operations[0].values.note,"未保存的条款说明");assert.match(loadedProjection,/2026-01-31/);assert.match(shell.$("terms-a3").textContent,/2026-03-03/);assert.equal(shell.$("terms-note").value,"未保存的条款说明");assert.equal(host.calls.filter(call=>call.method==="transaction.submit").length,0);assert.deepEqual(shell.pageErrors,[]);
});

test("条款确认重读遇到未知币种或权限拒绝时不预览、不清草稿，也不猜到期日期",async t=>{
  for(const failure of ["currency","read-denied"]){
    const host=termsHost();host.rows.get("packages")[0].values.acceptance_date="2026-01-01";let denied=false;
    const shell=withShell(t,{respond:message=>denied&&message.method==="data.query"&&message.params.collection==="tbl_agreements"?{error:{code:"plugin_read_denied",message:"合成合同读取被拒绝"}}:host.respond(message)});
    await flush(8);shell.click(shell.$("rules-configure"));await flush(8);selectValue(shell,"entity-select","materials");await flush(8);selectValue(shell,"terms-draft","draft-synthetic");await flush(8);shell.type(shell.$("terms-note"),"必须保留的未存说明");
    if(failure==="currency")host.rows.get("agreements")[0].values.currency=null;else denied=true;
    shell.click(shell.$("terms-confirm"));await flush(12);assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,0);assert.equal(shell.$("terms-note").value,"必须保留的未存说明");assert.equal(shell.$("terms-draft").value,"draft-synthetic");assert.equal(shell.$("terms-package").value,"package-synthetic");assert.equal(shell.$("terms-basis").value,"agreement-synthetic");
    if(failure==="currency")assert.match(shell.$("error").textContent,/币种未知/);else{assert.match(shell.$("error").textContent,/读取被拒绝/);assert.equal(shell.$("terms-confirm").disabled,true);assert.ok(!shell.$("terms-a3").textContent.includes("2026-01-31"));}
    assert.equal(shell.$("terms-save").disabled,false);assert.deepEqual(shell.pageErrors,[]);
  }
});

test("条款真实交互：未知/非法比例可原样保存草稿，101%普通拒绝、有依据特殊显式保存",async t=>{
  const host=termsHost();const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);selectValue(shell,"terms-draft","draft-synthetic");await flush(8);shell.type(shell.$("terms-r5"),"0.06");shell.click(shell.$("terms-confirm"));await flush(8);
  assert.equal(shell.$("terms-confirm").disabled,true);assert.match(shell.$("terms-feedback").textContent,/合计必须恰为 100%.*101\.00%/);assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,0);
  selectValue(shell,"terms-kind","staged_non_full");shell.$("terms-kind").dispatchEvent(new shell.doc.defaultView.Event("input",{bubbles:true}));shell.type(shell.$("terms-total"),"1.01");shell.click(shell.$("terms-confirm"));await flush(8);
  const plan=host.calls.find(call=>call.method==="transaction.preview").params.plan;assert.equal(plan.operations[0].entity,"special_terms");assert.equal(plan.operations[0].values.basis_kind,"staged_non_full");assert.equal(plan.operations[0].values.total_ratio,"101.00");assert.ok(plan.operations.slice(1,6).every(operation=>operation.values.base_amount==="600.00"));
  shell.click(shell.$("transaction-discard"));await flush(8);shell.type(shell.$("terms-r1"),"尚未约定");shell.type(shell.$("terms-r2"),"");shell.type(shell.$("terms-r3"),"0");shell.click(shell.$("terms-save"));await flush(8);
  const draftPlan=host.calls.filter(call=>call.method==="transaction.preview").at(-1).params.plan;assert.equal(draftPlan.operations[0].kind,"update");assert.equal(draftPlan.operations[0].values.r1,"尚未约定");assert.equal(draftPlan.operations[0].values.r2,null);assert.equal(draftPlan.operations[0].values.r3,"0");assert.equal(draftPlan.operations[0].values.base_kind,"package_net");assert.deepEqual(shell.pageErrors,[]);
});

test("扩展字段切表后不采纳迟到的目录或值，投影未更新时不发布部分结果", async t => {
  const host = managerHost({ configured: false });
  const contract = "vibetable.plugin-data.v2";
  let wait, metadata, complete = true;
  const respond = message => {
    if (message.method === "data.describe") {
      const { collection } = message.params;
      if (!collection) return { result: { contract, tables: ["tbl_a", "tbl_b"].map(collection => ({ collection, displayName: collection, schemaRevision: "s1" })) } };
      const reply = { result: { contract, collection, displayName: collection, schemaRevision: "s1",
        fields: [{ fieldId: "fld_" + collection, displayName: "字段", logicalType: "text" }] } };
      if (collection === "tbl_a") return new Promise(resolve => { metadata = () => resolve(reply); });
      return reply;
    }
    if (message.method === "data.query") {
      const reply = { result: { contract: "vibetable.plugin-query-page.v2", items: [{ id: "sample", fld_tbl_b: "历史内容" }],
        nextCursor: null, complete, rowGuards: {}, schemaRevision: "s1", dataRevision: 1, filteredRows: 1, totalRows: 1 } };
      if (complete) return new Promise(resolve => { wait = () => resolve(reply); });
      return reply;
    }
    return host.respond(message);
  };
  const shell = withShell(t, { respond }); await flush(8);
  shell.click(shell.$("extension-describe")); await flush();
  const pick = value => selectValue(shell, "extension-table", value);
  pick("tbl_a"); shell.click(shell.$("extension-fields-load")); await flush();
  pick("tbl_b"); metadata(); await flush();
  assert.equal(shell.$("extension-field").options.length, 1);
  assert.equal(shell.$("extension-query").disabled, true);
  const read = async () => {
    shell.click(shell.$("extension-fields-load")); await flush();
    selectValue(shell, "extension-field", "fld_tbl_b");
    shell.click(shell.$("extension-query")); await flush(6);
  };
  await read();
  pick("tbl_a"); wait(); await flush(6);
  assert.equal(shell.$("extension-result").textContent, "");
  assert.equal(shell.$("extension-field").value, "");
  pick("tbl_b"); complete = false;
  await read();
  assert.match(shell.$("error").textContent, /未更新|不完整/);
  assert.equal(shell.$("extension-result").textContent, "");
  assert.deepEqual(shell.pageErrors, []);
});

test("扩展字段仅在选择表和字段后查询，不增加写权限或改写用户字段",async t=>{
  const host=managerHost({configured:false});const selectedQueries=[];
  const respond=message=>{
    if(message.method==="data.describe") return message.params.collection?{result:{contract:"vibetable.plugin-data.v2",collection:"tbl_user_extension",displayName:"合成用户表",schemaRevision:"s1",fields:[{fieldId:"fld_aux_note",displayName:"用户成本备注",logicalType:"text"}]}}:{result:{contract:"vibetable.plugin-data.v2",tables:[{collection:"tbl_user_extension",displayName:"合成用户表",schemaRevision:"s1"}]}};
    if(message.method==="data.query"){selectedQueries.push(message.params);return {result:{contract:"vibetable.plugin-query-page.v2",items:[{id:"extension-row",fld_aux_note:"合成辅助备注"}],nextCursor:null,complete:true,rowGuards:{},schemaRevision:"s1",dataRevision:1,filteredRows:1,totalRows:1}};}
    return host.respond(message);
  };
  const shell=withShell(t,{respond});await flush(8);assert.equal(selectedQueries.length,0);shell.click(shell.$("extension-describe"));await flush();selectValue(shell,"extension-table","tbl_user_extension");shell.click(shell.$("extension-fields-load"));await flush();assert.equal(selectedQueries.length,0);assert.equal(shell.$("extension-field").value,"");selectValue(shell,"extension-field","fld_aux_note");shell.click(shell.$("extension-query"));await flush(8);
  assert.equal(selectedQueries.length,1);assert.deepEqual(Array.from(selectedQueries[0].fields),["id","fld_aux_note"]);assert.match(shell.$("extension-result").textContent,/合成辅助备注/);assert.equal(host.calls.filter(call=>call.method.startsWith("transaction.")||call.method.startsWith("mutation.")).length,0);assert.equal(shell.$("record-save").disabled,true);assert.deepEqual(shell.pageErrors,[]);
});

test("建档替换入口复用离开确认，取消保留输入与原选择；确认后才替换",async t=>{
  const host=termsHost();host.rows.set("projects",[{id:"existing-project",values:{code:"SYN-EXISTING",name:"已存项目"}}]);const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.navButton("projects"));
  shell.type(shell.$("field-code"),"SYN-UNSAVED");shell.type(shell.$("field-name"),"未存项目");
  shell.setTheme(presentation({ mode: "dark", density: "compact" }));
  await flush();
  assert.equal(shell.doc.documentElement.dataset.theme, "dark");
  assert.equal(shell.doc.documentElement.dataset.density, "compact");
  assert.equal(shell.$("field-code").value, "SYN-UNSAVED");
  assert.equal(shell.$("field-name").value, "未存项目");
  for(const action of [()=>selectValue(shell,"entity-select","materials"),()=>shell.click(shell.$("record-new")),()=>shell.click(shell.$("records-refresh")),()=>shell.click(shell.doc.querySelector("#record-list button"))]) {
    action();await flush();assert.equal(shell.$("leave").hidden,false);assert.equal(shell.$("field-code").value,"SYN-UNSAVED");assert.equal(shell.$("entity-select").value,"projects");shell.click(shell.$("leave-cancel"));await flush();assert.equal(shell.$("field-name").value,"未存项目");
  }
  selectValue(shell,"entity-select","materials");await flush();shell.click(shell.$("leave-confirm"));await flush(8);assert.equal(shell.$("entity-select").value,"materials");assert.equal(shell.$("field-code").value,"");assert.equal(shell.doc.activeElement,shell.$("entity-select"));assert.deepEqual(shell.pageErrors,[]);
});

test("条款草稿选择与刷新保护脏输入，取消不切换，Escape保留并恢复焦点",async t=>{
  const host=termsHost();host.rows.get("terms_drafts").push({...host.rows.get("terms_drafts")[0],id:"other-draft"});const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.navButton("projects"));selectValue(shell,"terms-draft","draft-synthetic");await flush(8);shell.type(shell.$("terms-note"),"尚未保存的依据");
  selectValue(shell,"terms-draft","other-draft");await flush();assert.equal(shell.$("terms-draft").value,"draft-synthetic");assert.equal(shell.$("leave").hidden,false);shell.key("Escape");await flush();assert.equal(shell.$("terms-note").value,"尚未保存的依据");assert.equal(shell.doc.activeElement,shell.$("terms-draft"));
  shell.click(shell.$("records-refresh"));await flush();shell.click(shell.$("leave-cancel"));await flush();assert.equal(shell.$("terms-note").value,"尚未保存的依据");assert.equal(shell.$("terms-draft").value,"draft-synthetic");assert.deepEqual(shell.pageErrors,[]);
});

test("确认刷新选中的条款草稿会重载其内容和身份，草稿删除后回到空表单", async t => {
  const host = termsHost(), shell = withShell(t, { respond: host.respond });
  await flush(8);
  shell.click(shell.$("rules-configure")); await flush(8);
  shell.click(shell.navButton("projects"));
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(8);
  shell.type(shell.$("terms-note"), "尚未保存的本地说明");
  host.rows.get("terms_drafts")[0].values.note = "已更新的依据";
  shell.click(shell.$("records-refresh"));
  shell.click(shell.$("leave-confirm")); await flush(12);
  assert.equal(shell.$("terms-draft").value, "draft-synthetic");
  assert.equal(shell.$("terms-note").value, "已更新的依据");
  shell.click(shell.$("terms-save")); await flush(8);
  const [operation] = host.calls.find(call => call.method === "transaction.preview").params.plan.operations;
  assert.equal(operation.kind, "update");
  assert.equal(operation.recordId, "draft-synthetic");
  shell.click(shell.navButton("settings")); shell.click(shell.$("transaction-discard")); await flush(8);
  assert.equal(shell.$("transaction-effects").textContent, "");
  shell.click(shell.navButton("projects"));
  host.rows.set("terms_drafts", []);
  shell.click(shell.$("records-refresh")); await flush(12);
  for (const field of ["terms-draft", "terms-note", "terms-package", "terms-common-base", "terms-r1"])
    assert.equal(shell.$(field).value, "", field);
  assert.deepEqual(shell.pageErrors, []);
});

test("准备预览可无损前往设置；建档和条款分别保存，另一份脏输入与离开保护不被清除",async t=>{
  for(const save of ["record-save","terms-save"]) {
    const host=termsHost({submit:"applied"});const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);shell.click(shell.navButton("projects"));selectValue(shell,"terms-draft","draft-synthetic");await flush(8);shell.type(shell.$("field-code"),"SYN-DIRTY");shell.type(shell.$("field-name"),"未存建档");shell.type(shell.$("terms-note"),"未存条款");shell.click(shell.$(save));await flush(8);
    shell.click(shell.navButton("settings"));await flush();assert.equal(shell.$("leave").hidden,true);assert.equal(shell.$("field-code").value,"SYN-DIRTY");assert.equal(shell.$("terms-note").value,"未存条款");shell.click(shell.$("transaction-submit"));await flush(8);
    shell.click(shell.navButton("projects")); await flush();
    assert.equal(shell.$("leave").hidden, true, "返回同一编辑区无需放弃另一份草稿");
    assert.equal(shell.panel("projects").hidden, false);
    assert.equal(host.getPending(),null);assert.equal(save==="record-save"?shell.$("terms-note").value:shell.$("field-code").value,save==="record-save"?"未存条款":"SYN-DIRTY");shell.click(shell.navButton("delivery"));await flush();assert.equal(shell.$("leave").hidden,false,"保存一方不能解除另一方离开保护");shell.click(shell.$("leave-cancel"));assert.deepEqual(shell.pageErrors,[]);
  }
});

test("期限非法原文保留，字段即时反馈且不能确认；仍可保存原样草稿",async t=>{
  const host=termsHost();host.rows.get("packages")[0].values.acceptance_date="2026-01-01";const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);selectValue(shell,"terms-draft","draft-synthetic");await flush(8);assert.match(shell.$("terms-a3").textContent,/2026-01-31/);
  shell.type(shell.$("terms-d3"),"待约定");assert.equal(shell.$("terms-d3").getAttribute("aria-invalid"),"true");assert.match(shell.$("terms-feedback").textContent,/验收款期限.*待约定/);assert.ok(!shell.$("terms-a3").textContent.includes("2026-01-31"));assert.equal(shell.$("terms-confirm").disabled,true);assert.equal(shell.$("terms-save").disabled,false);shell.click(shell.$("terms-save"));await flush(8);assert.equal(host.calls.find(call=>call.method==="transaction.preview").params.plan.operations[0].values.d3,"待约定");assert.deepEqual(shell.pageErrors,[]);
});

test("历史质保只读所选版本快照，编辑新草稿不令旧版本漂移；非法原生文本按版本/阶段诊断",async t=>{
  const host=termsHost();host.rows.get("packages")[0].values.acceptance_date="2026-01-01 00:00:00.000Z";
  function version(id,duration) {
    const plan=confirmStandardTermsPlan({packageRecordId:"package-synthetic",basisAgreementRecordId:"agreement-synthetic",currency:"CNY",ratios:["1","0","0","0","0"],bases:Array(5).fill("600"),triggers:Array(5).fill(null),dueDays:Array(5).fill("0"),events:Array(5).fill("warranty_end"),bankGuarantee:Array(5).fill(false),note:null,draft:{recordId:"draft",expectedDigest:"guard"},warranty:{durationValue:duration,durationUnit:"month",startRule:"acceptance"}});
    (host.rows.get("standard_terms")??host.rows.set("standard_terms",[]).get("standard_terms")).push({id,values:plan.operations[0].values});
    (host.rows.get("standard_stages")??host.rows.set("standard_stages",[]).get("standard_stages")).push(...plan.operations.slice(1,6).map((op,i)=>({id:`${id}-${i}`,values:{...op.values,terms:id}})));
  }
  version("version-one","12");version("version-two","24");version("version-invalid","12");host.rows.get("standard_terms")[2].values.warranty_duration_value="待约定";host.rows.get("standard_stages")[5].values.due_days="待核对";
  const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);selectValue(shell,"terms-version","standard_terms:version-one");await flush(8);assert.match(shell.$("terms-history").textContent,/2027-01-01/);
  selectValue(shell,"entity-select","materials");await flush(8);selectValue(shell,"terms-version","standard_terms:version-one");await flush(8);assert.match(shell.$("terms-history").textContent,/2027-01-01/);assert.match(shell.$("terms-history").textContent,/SYN-AGR/);
  shell.type(shell.$("terms-warranty-duration"),"24");selectValue(shell,"terms-version","standard_terms:version-one");await flush(8);assert.match(shell.$("terms-history").textContent,/2027-01-01/);assert.ok(!shell.$("terms-history").textContent.includes("2028-01-01"));
  selectValue(shell,"terms-version","standard_terms:version-two");await flush(8);assert.match(shell.$("terms-history").textContent,/2028-01-01/);assert.match(shell.$("terms-history").textContent,/约定无效.*待核对/);
  selectValue(shell,"terms-version","standard_terms:version-invalid");await flush(8);assert.match(shell.$("terms-history").textContent,/质保约定无效.*待约定/);assert.ok(!shell.$("terms-history").textContent.includes("2027-01-01"));assert.deepEqual(shell.pageErrors,[]);
});

test("报表目录使用真实 Authority 拒绝非午夜预算日期，交付初次进入和刷新保持可用", async t => {
  const host = termsHost();
  const profile = { id: "bad-date", values: { cutoff: "2026-01-31 12:00:00.000Z", month: "2026-01", label: "合成预算" } };
  host.rows.set("budget_profiles", [profile]);
  host.rows.set("delivery_series", [{ id: "series", values: { package: "package-synthetic", code: "系列" } }]);
  const plans = [{ id: "v1", values: { series: "series", version: "1", confirmed: "1" } }];
  host.rows.set("delivery_plan_versions", plans);
  const shell = withShell(t, { respond: host.respond });
  const { $, click } = shell;
  const choices = () => [...$("report-plan").options].map(o => o.value);
  await flush(8);
  click($("rules-configure")); await flush(8);
  click(shell.navButton("reports")); await flush(14);
  assert.equal($("report-filters").disabled, false, "损坏的预算不应使公共目录不可用");
  selectValue(shell, "report-template", "T03");
  assert.deepEqual(choices(), ["", "v1"]);
  selectValue(shell, "report-template", "T06");
  assert.equal($("report-preview").disabled, true);
  assert.equal($("report-budget-save").disabled, true);
  assert.match($("report-budget-error").textContent, /budget_profiles.*cutoff.*UTC 午夜/);
  selectValue(shell, "report-template", "T03");
  plans.push({ id: "v2", values: { series: "series", version: "2", confirmed: "1" } });
  host.bump("delivery_plan_versions");
  click($("report-refresh")); await flush(14);
  assert.deepEqual(choices(), ["", "v1", "v2"]);
  assert.equal($("report-preview").disabled, false);
  profile.values.cutoff = "2026-01-31 00:00:00.000Z";
  host.bump("budget_profiles");
  click($("report-refresh")); await flush(14);
  selectValue(shell, "report-template", "T06");
  assert.equal($("report-budget-error").hidden, true);
  assert.equal($("report-budget-save").disabled, false);
  assert.equal($("report-preview").disabled, false);
  assert.equal(host.calls.filter(item => item.method === "transaction.preview").length, 0);
});

test("权威date午夜载体读为日历日，再保存保留日期及原rowGuard；非午夜值明确阻断",async t=>{
  const host=termsHost();host.rows.get("packages")[0].values.acceptance_date="2026-01-31 00:00:00.000Z";
  host.rows.set("projects", [{id:"project-synthetic",values:{code:"SYN-P",name:"合法关联项目"}}]);
  const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);selectValue(shell,"entity-select","packages");await flush(8);shell.click(shell.doc.querySelector("#record-list button"));await flush(8);
  assert.equal(shell.$("field-acceptance_date").value,"2026-01-31");shell.type(shell.$("field-name"),"修改其它字段");shell.click(shell.$("record-save"));await flush(8);const operation=host.calls.find(call=>call.method==="transaction.preview").params.plan.operations[0];assert.equal(operation.values.acceptance_date,"2026-01-31");assert.equal(operation.expectedDigest,"opaque-package-synthetic-r1");
  for(const raw of ["2026-01-31 12:00:00.000Z","2026-01-31T00:00:00+08:00","2026-02-30 00:00:00.000Z"]){const invalid=termsHost();invalid.rows.get("packages")[0].values.acceptance_date=raw;const bad=withShell(t,{respond:invalid.respond});await flush(8);bad.click(bad.$("rules-configure"));await flush(8);selectValue(bad,"entity-select","packages");await flush(8);assert.match(bad.$("error").textContent,/宿主日期 packages\.package-synthetic\.acceptance_date/);assert.ok(bad.$("error").textContent.includes(raw));assert.equal(bad.$("record-save").disabled,true);assert.equal(invalid.calls.filter(call=>call.method==="transaction.preview").length,0);}
});

test("价格表单唯一适配系数/标度，读取还原业务单价，写入不带虚拟price字段",async t=>{
  const host=termsHost();host.rows.set("price_versions",[{id:"stored-price",values:{code:"SYN-PRICE",agreement:"agreement-synthetic",version:1,currency:"CNY",price_coefficient:"12345",price_scale:"4",minimum:"0",version_minimum:"1",guard_target:"stored-price"}}]);
  const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);selectValue(shell,"entity-select","price_versions");await flush(8);shell.click(shell.doc.querySelector("#record-list button"));await flush(8);assert.match(shell.$("record-detail").textContent,/单价1.2345/);assert.ok(!/(price_coefficient|guard_target|minimum)/.test(shell.$("record-detail").textContent));
  shell.click(shell.$("record-new"));await flush(8);shell.type(shell.$("field-code"),"SYN-NEW-PRICE");shell.type(shell.$("field-version"),"2");selectValue(shell,"field-agreement","agreement-synthetic");selectValue(shell,"field-currency","CNY");shell.type(shell.$("field-price"),"10.2215");shell.click(shell.$("record-save"));await flush(8);
  const values=host.calls.find(call=>call.method==="transaction.preview").params.plan.operations[0].values;assert.equal(values.price_coefficient,"102215");assert.equal(values.price_scale,"4");assert.ok(!Object.hasOwn(values,"price"));assert.deepEqual(shell.pageErrors,[]);
});

test("保存按钮和Enter走业务事件，不依赖固定Host禁止的HTML表单提交",async t=>{
  const host=managerHost();const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);assert.equal(shell.$("record-save").type,"button");
  let submissions=0;shell.$("record-form").addEventListener("submit",()=>submissions++);shell.type(shell.$("field-code"),"QA-ENTER");shell.type(shell.$("field-name"),"合成键盘建档");shell.$("field-name").dispatchEvent(new shell.doc.defaultView.KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));await flush(8);
  assert.equal(submissions,0);assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,1);assert.equal(host.getPending().phase,"prepared");assert.deepEqual(shell.pageErrors,[]);
});

test("新建空白表单不提前报错，点击或Enter尝试后保留字段级校验",async t=>{
  const host=managerHost();const shell=withShell(t,{respond:host.respond});await flush(8);shell.click(shell.$("rules-configure"));await flush(8);
  assert.equal(shell.$("record-feedback").textContent,"");assert.equal(shell.$("field-code").getAttribute("aria-invalid"),"false");assert.equal(shell.$("status").textContent,"");assert.equal(shell.doc.defaultView.getComputedStyle(shell.$("status")).display,"none");
  shell.click(shell.$("record-save"));await flush(8);assert.equal(shell.$("field-code").getAttribute("aria-invalid"),"true");assert.match(shell.$("record-feedback").textContent,/必填/);assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,0);
  shell.click(shell.$("record-new"));await flush(8);assert.equal(shell.$("record-feedback").textContent,"");shell.$("field-code").dispatchEvent(new shell.doc.defaultView.KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));await flush(8);assert.equal(shell.$("field-name").getAttribute("aria-invalid"),"true");assert.equal(host.calls.filter(call=>call.method==="transaction.preview").length,0);
});

test("初始化只显示一个状态，unknown持续警示不被普通消息和主题更新清除",async t=>{
  const initial=withShell(t);await flush(8);assert.equal(initial.$("status").hidden,false);assert.equal(initial.$("blocked-write").hidden,true);
  const host=managerHost({saved:{requestId:"original-request",phase:"submitted"}});const shell=withShell(t,{respond:host.respond});await flush(8);assert.equal(shell.$("blocked-write").hidden,false);shell.setTheme(presentation({mode:"dark"}));shell.click(shell.$("transaction-recover"));await flush(8);assert.equal(shell.$("blocked-write").hidden,false);assert.match(shell.$("blocked-write").textContent,/待核验/);assert.equal(shell.$("record-save").disabled,true);
});

test("开放指令跨页改选：取消保留数量，确认弃稿后实际焦点落在所选来源", async t => {
  const host = managerHost();
  const row = (id, values) => ({ id, values });
  const documents = [row("ins", { phase: "instruction_open", document_no: "INS-1", date: "2026-01-05", source_revision: 0 })];
  const detail = { order: 1, package: "pkg", project: "project", material: "mat", unit: "件", purpose: "normal",
    quantity: "10", unit_price: "10", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "10000", tax_amount: "0", gross_amount: "10000" };
  const lines = [row("line", { ...detail, document: "ins" })];
  for (let i = 0; i < 151; i++) {
    documents.push(row("d" + i, { phase: "delivery_confirmed", document_no: "DL-" + i, date: "2026-02-02" }));
    lines.push(row("line" + i, { ...detail, document: "d" + i }));
  }
  for (const [entity, rows] of Object.entries({
    projects: [row("project", { code: "A" })], packages: [row("pkg", { code: "P", project: "project" })],
    materials: [row("mat", { code: "A", name: "配件", unit: "件" })],
    obligations: [1, 2].map(i => row("o" + i, { package: "pkg", material: "mat", quantity: "5", unit: "件", source_key: "S" + i })),
    delivery_documents: documents, delivery_lines: lines,
    delivery_sources: [1, 2].map(i => row("s" + i, { owner_line: "line", order: i, obligation: "o" + i, quantity: "5",
      net_amount: "5000", tax_amount: "0", gross_amount: "5000" })),
  })) host.rows.set(entity, rows);
  const shell = withShell(t, { respond: host.respond });
  await flush(8);
  shell.click(shell.$("rules-configure")); await flush(8);
  shell.click(shell.navButton("delivery")); await flush(12);
  selectValue(shell, "delivery-view", "documents");
  const select = shell.$("delivery-open");
  select.closest("details").open = true;
  selectValue(shell, "delivery-open", "dls_s2");
  const view = shell.$("delivery-open-action").querySelector("button");
  assert.ok(view, shell.$("delivery-feedback").textContent);
  shell.click(view);
  assert.match(shell.$("delivery-pages").textContent, /151–152 \/ 152/);
  const previous = shell.doc.activeElement;
  assert.equal(previous.dataset.instructionSource, "dls_s2");
  shell.type(previous, "3");
  selectValue(shell, "delivery-open", "dls_s1");
  shell.click(view);
  assert.equal(shell.$("workspace").inert, true);
  assert.equal(shell.doc.activeElement, shell.$("leave-cancel"));
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.doc.activeElement, view);
  assert.ok(previous.isConnected);
  assert.equal(previous.value, "3");
  shell.click(view);
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-confirm")); await flush(8);
  assert.equal(shell.$("workspace").inert, false);
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.doc.activeElement.dataset.instructionSource, "dls_s1");
  assert.equal(shell.doc.activeElement.value, "");
  assert.deepEqual([...shell.$("instruction-registration").querySelectorAll("[data-instruction-source]")].map(el => el.value), ["", ""]);
  assert.equal(host.calls.some(call => call.method === "transaction.preview" || call.method === "transaction.submit"), false);
  assert.deepEqual(shell.pageErrors, []);
});

test("真实壳：已确认冻结、未归档原件的替换先经公共确认区（放弃未归档原件），默认「保留原件」；草稿确认仍为「保留草稿」", async t => {
  const host = managerHost({ submit: "applied" });
  const row = (id, values) => ({ id, values });
  for (const [entity, rows] of Object.entries({
    projects: [row("project", { code: "合成项目" })],
    agreements: [row("agreement", { code: "合成合同", customer: "customer" })],
    packages: [row("package", { code: "合成包件", project: "project" })],
    package_agreement_bindings: [row("binding", { package: "package", agreement: "agreement", state: "bound", bound_date: "2026-01-01" })],
    materials: [row("mat_a", { code: "合成物料", name: "零件", spec: "样稿" })],
    package_materials: [row("package-material", { package: "package", material: "mat_a" })],
    customer_material_codes: [row("map", { party: "customer", material: "mat_a", agreement: "agreement", code: "合成映射" })],
    addresses: [row("address", { party: "customer", label: "本次地址" })],
    delivery_documents: [row("note", { document_no: "合成发货", phase: "delivery_confirmed", date: "2026-12-01", agreement: "agreement" })],
    delivery_lines: [row("line", { document: "note", order: 1, package: "package", project: "project", material: "mat_a", purpose: "normal", unit: "件", quantity: "1.125", currency: "CNY", tax_basis: "exclusive" })],
  })) host.rows.set(entity, rows);
  // 合成宿主输出能力：按真实 SDK 契约回复 create / write / seal；应用回执补上新记录行供报表读取版本 ID。
  const outputs = [];
  const respond = message => {
    if (message.method === "output.create") {
      outputs.push(message.params);
      return { result: { outputId: "synthetic-output-" + outputs.length, contract: "vibetable.plugin-output.v1", maxBytes: 32 * 1024 * 1024, blockBytes: 256 * 1024 } };
    }
    if (message.method === "output.write") return { result: { offset: message.params.offset + Buffer.from(message.params.base64, "base64").length } };
    if (message.method === "output.seal") return { result: null };
    if (message.method === "transaction.submit") {
      const reply = host.respond(message);
      reply.result.receipt.rows = host.calls.findLast(call => call.method === "transaction.preview").params.plan.operations.map((op, i) => ({ tableId: "tbl_" + op.entity, recordId: "new_" + i, operation: "insert" }));
      return reply;
    }
    return host.respond(message);
  };
  const shell = withShell(t, { respond });
  await flush(8);
  shell.click(shell.$("rules-configure")); await flush(8);
  shell.click(shell.navButton("reports")); await flush(8);
  selectValue(shell, "report-template", "T02"); await flush();
  selectValue(shell, "report-period-start", "2026-12-01"); selectValue(shell, "report-period-end", "2026-12-31"); selectValue(shell, "report-as-of", "2026-12-31");
  selectValue(shell, "report-delivery-kind", "actual"); await flush(); selectValue(shell, "report-delivery-documents", "note"); await flush();
  shell.click(shell.$("report-preview")); await flush(8);
  assert.match(shell.$("report-feedback").textContent, /预览已更新/, shell.$("report-feedback").textContent);
  shell.click(shell.$("report-generate")); await flush(8);
  assert.equal(outputs.length, 1, "生成当前原件");
  // 冻结事务在真实壳里经设置面板确认；回执应用后当前原件受保护
  shell.click(shell.$("report-freeze")); await flush(8);
  shell.click(shell.navButton("settings")); await flush();
  assert.match(shell.$("pending-report").textContent, /待签发核对.*尚未保存.*T02.*2026-12-01 至 2026-12-31/);
  assert.match(shell.$("pending-report").textContent, /实际发货单.*合成发货/);
  assert.match(shell.$("transaction-summary").textContent, /新增签发与冻结版本 1 条/);
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 0);
  shell.click(shell.$("transaction-submit")); await flush(12);
  assert.match(shell.$("status").textContent, /保存已应用/, shell.$("status").textContent);
  assert.equal(shell.$("pending-report").hidden, true);
  assert.equal(shell.$("pending-report").textContent, "");
  shell.click(shell.navButton("reports")); await flush(8);
  selectValue(shell, "report-period-start", "2026-12-02"); selectValue(shell, "report-period-end", "2026-12-31"); selectValue(shell, "report-as-of", "2026-12-31"); await flush();
  shell.click(shell.$("report-preview")); await flush(8);
  assert.match(shell.$("report-feedback").textContent, /预览已更新/, shell.$("report-feedback").textContent);
  // 生成新版：公共确认区显示原件放弃文案（不是草稿提示），默认焦点在「保留原件」，工作区 inert，尚未生成
  shell.click(shell.$("report-generate")); await flush();
  const leave = shell.$("leave");
  assert.equal(leave.hidden, false);
  assert.equal(leave.getAttribute("aria-label"), "放弃未归档原件");
  assert.match(shell.$("leave-text").textContent, /已确认冻结、尚未归档的原件：T02 .*。生成新版「.*」会释放这份原件/);
  assert.doesNotMatch(shell.$("leave-text").textContent, /草稿/);
  assert.equal(shell.$("leave-confirm").textContent, "放弃原件并继续");
  assert.equal(shell.$("leave-cancel").textContent, "保留原件");
  assert.equal(shell.doc.activeElement, shell.$("leave-cancel"));
  assert.equal(shell.$("workspace").inert, true);
  assert.equal(outputs.length, 1, "确认前不替换");
  // 取消 / Escape：保留原件，焦点回到来源按钮，可以再次发起
  shell.click(shell.$("leave-cancel")); await flush();
  assert.equal(leave.hidden, true); assert.equal(outputs.length, 1); assert.equal(shell.doc.activeElement, shell.$("report-generate"));
  shell.click(shell.$("report-generate")); await flush(); assert.equal(leave.hidden, false);
  shell.key("Escape"); await flush(); assert.equal(leave.hidden, true); assert.equal(outputs.length, 1);
  // 确认放弃：只替换这一次；确认区关闭，版本提示不再显示尚未归档
  shell.click(shell.$("report-generate")); await flush(); assert.equal(leave.hidden, false);
  shell.click(shell.$("leave-confirm")); await flush(12);
  assert.equal(outputs.length, 2, "确认后才生成新版");
  assert.equal(leave.hidden, true);
  shell.click(shell.$("report-generate")); await flush(8);
  assert.equal(leave.hidden, true, "替换后不再要求放弃"); assert.equal(outputs.length, 3);
  // 普通草稿确认仍使用草稿文案与「保留草稿」
  shell.click(shell.navButton("projects")); await flush(8);
  shell.type(shell.$("field-code"), "SYN-33"); shell.click(shell.navButton("reports")); await flush();
  assert.equal(leave.hidden, false);
  assert.equal(leave.getAttribute("aria-label"), "未保存草稿");
  assert.equal(shell.$("leave-text").textContent, "草稿有未保存内容，关闭即丢失。是否丢弃并继续？");
  assert.equal(shell.$("leave-cancel").textContent, "保留草稿"); assert.equal(shell.$("leave-confirm").textContent, "丢弃并继续");
  shell.click(shell.$("leave-cancel")); await flush();
  assert.deepEqual(shell.pageErrors, []);
});

function syntheticEdition({ template = "T06", title = "合成待签报表", rows = [], source = [] } = {}) {
  const selection = { from: "2027-03-01", to: "2027-03-31", asOf: "2027-03-28", dataVersion: "qa-original" };
  const dataset = { schemaVersion: 1, template, templateVersion: template + ".1", dataVersion: selection.dataVersion, title,
    metadata: [["currency", "CNY"], ["displayUnit", "major"]], issues: [], notes: [], signatures: [],
    sections: [{ title: "冻结明细", columns: ["项目", "销售价", "材料成本"], rows,
      totals: [{ cells: ["合计", { number: "9007199254740993.01" }, { number: "0.00" }], sources: source }] }] };
  return { dataset, selection, revisions: {} };
}

async function budgetIssuance(month, endDay, amount, code) {
  const from = month + "-01", to = month + "-" + endDay;
  const selection = { from, to, asOf: to, dataVersion: "合成历史版本", projectId: "original-project" };
  const config = { id: "qa-profile", state: "frozen", versionKey: "k1", digest: "guard-config", label: "合成预算",
    basis: "manualEstimate", taxBasis: "exclusive", currency: "CNY", displayUnit: "major", month, cutoff: to };
  const projects = [{ id: "original-project", digest: "guard-original", values: { code, name: "原合成项目", customer: "buyer" } }];
  const parties = [{ id: "buyer", digest: "guard-buyer", values: { code: "原合成客户" } }];
  const estimates = [["periodSales", amount], ["periodCost", "5000"]].map(([kind, periodMinor]) => ({
    id: kind, digest: "guard-" + kind, profile: config.id, kind, scopeKey: "project:original-project", month, currency: "CNY",
    periodMinor, basis: "合成复核依据", unitCost: null, project: "original-project", package: null, material: null,
  }));
  const dataset = buildBudgetReport({ projects, parties, packages: [], package_agreement_bindings: [] }, selection, config, estimates);
  assert.deepEqual(dataset.issues, []);
  return freezeEdition({ dataset, selection, revisions: {} }, "synthetic-" + code);
}

const issuanceMarker = { requestId: "original-request", phase: "prepared" };
async function settingsReplay(t, plan, { options, intercept, frameSetup } = {}) {
  const host = managerHost({ saved: issuanceMarker, ...options });
  host.respond({ method: "transaction.preview", params: { plan } });
  host.rows.set("projects", [{ id: "original-project", values: { code: "新主档", name: "不能串入原件" } }]);
  const shell = withShell(t, { frameSetup, respond: message => {
    const reply = host.respond(message);
    return intercept ? intercept(message, reply) : reply;
  } });
  const click = async id => {
    assert.equal(shell.$(id).disabled, false, id);
    shell.click(shell.$(id));
    await flush(8);
  };
  await flush(8);
  shell.click(shell.navButton("settings")); await flush(8);
  const panel = shell.$("pending-report");
  const absent = () => { assert.equal(panel.hidden, true); assert.equal(panel.textContent, ""); };
  absent();
  assert.equal(shell.$("transaction-submit").disabled, true);
  await click("transaction-recover");
  absent();
  await click("rules-configure");
  return { host, shell, click, panel, absent };
}

function lookupFields(panel) {
  return Object.fromEntries([...panel.querySelectorAll(".report-review-fields > div")]
    .map(field => [field.querySelector("dt").textContent, field.querySelector("dd").textContent]));
}

test("两个等条数月份和同月不同金额用原报表合计区别，现有主档不能替换原项目", async t => {
  const seen = [];
  for (const [month, day, amount, code, sales] of [
    ["2026-02", "28", "32110", "A", "321.10"], ["2026-03", "31", "65420", "B", "654.20"],
    ["2026-02", "28", "87560", "A", "875.60"],
  ]) await t.test(month + " " + sales, async t => {
    const plan = await budgetIssuance(month, day, amount, code);
    const { host, shell, click, panel, absent } = await settingsReplay(t, plan);
    const start = host.calls.length;
    await click("transaction-refresh");
    const fields = lookupFields(panel);
    assert.equal(fields["期间"], month + "-01 至 " + month + "-" + day);
    assert.equal(fields["截止日"], month + "-" + day);
    assert.equal(fields["原数据版本"], "合成历史版本");
    assert.equal(fields["项目"], code + " 原合成项目");
    assert.equal(fields["销售价合计"], sales);
    assert.equal(fields["材料成本合计"], "50.00");
    assert.equal(fields["币种"], "CNY");
    assert.equal(fields["金额单位"], "币种主单位");
    assert.equal(fields["销售依据"], "期间销售预计");
    assert.equal(fields["税口径"], "无税");
    assert.equal(fields["包件"], "未按包件筛选");
    assert.match(panel.textContent, /待签发核对.*尚未保存/);
    assert.doesNotMatch(panel.textContent, /新主档|不能串入原件/);
    assert.equal(shell.$("transaction-submit").disabled, false);
    assert.match(shell.$("transaction-effects").textContent, /tbl_report_editions/);
    assert.equal(shell.$("transaction-identity").textContent, issuanceMarker.requestId);
    seen.push([shell.$("transaction-summary").textContent, panel.textContent]);
    assert.equal(fields["模板版本"], "T06.2");
    panel.querySelector("summary").click();
    await flush();
    [...panel.querySelectorAll("summary")].find(node => node.textContent.startsWith("预算核对")).click();
    await flush();
    const adopted = [...panel.querySelector("table").tBodies[0].rows].map(row => {
      assert.equal(row.cells[8].textContent, "合成复核依据");
      assert.equal(row.cells[8].style.whiteSpace, "pre-wrap");
      return row.cells[6].textContent;
    });
    assert.deepEqual(adopted.sort(), [sales, "50.00"].sort());
    assert.equal(lookupFields(panel)["销售价合计"], sales);
    assert.equal(lookupFields(panel)["材料成本合计"], "50.00");
    assert.deepEqual(host.calls.slice(start).filter(call => call.method.startsWith("transaction.")).map(call => call.method),
      ["transaction.status", "transaction.preview"]);
    assert.ok(host.calls.slice(start).every(call => !call.method.startsWith("storage.")));
    assert.deepEqual(host.getPending(), issuanceMarker);
    await click("transaction-discard");
    absent();
    assert.equal(host.getPending(), null);
    assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 0);
    assert.deepEqual(shell.pageErrors, []);
  });
  assert.equal(new Set(seen.map(([impact]) => impact)).size, 1);
  assert.equal(new Set(seen.map(([, review]) => review)).size, 3);
});

test("T01 到 T06 的旧格式可复用冻结明细，零、空值、中文、精确数和行来源沿用原值", async t => {
  for (const template of ["T01", "T02", "T03", "T04", "T05", "T06"]) await t.test(template, async t => {
    const plan = await freezeEdition(syntheticEdition({ template, rows: [{ cells: ["原项目甲", null, { number: "0.00" }],
      sources: [{ entity: "projects", id: "original-project", digest: "原来源凭据" }] }] }), "original-artifact");
    assert.ok(plan.operations[1].values.payload.startsWith("{"));
    const { click, panel, shell } = await settingsReplay(t, plan);
    await click("transaction-refresh");
    assert.equal(shell.$("transaction-submit").disabled, false);
    assert.match(panel.textContent, new RegExp(template + " · 合成待签报表"));
    assert.equal(panel.querySelector("table"), null);
    panel.querySelector("summary").click();
    await flush();
    [...panel.querySelectorAll("summary")].find(summary => summary.textContent.startsWith("冻结明细")).click();
    await flush();
    const table = panel.querySelector("table");
    assert.deepEqual([...table.tBodies[0].rows[0].cells].slice(0, 3).map(cell => cell.textContent), ["原项目甲", "—", "0.00"]);
    assert.equal(table.tFoot.rows[0].cells[1].textContent, "9007199254740993.01");
    const origin = table.querySelector("tbody summary");
    origin.focus();
    assert.equal(shell.doc.activeElement, origin);
    origin.click(); await flush();
    assert.match(origin.parentElement.textContent, /projects \/ original-project · 原来源凭据/);
    assert.equal(table.parentElement.tabIndex, 0);
  });
});

test("发货范围取自原计划版本和清单地址，能够辨认同期间的送货地点", async t => {
  const saved = syntheticEdition({ template: "T04", title: "计划发货清单" });
  saved.selection.shippingAddressId = "qa-address";
  saved.selection.planVersionId = "qa-v2";
  saved.dataset.metadata = [["交付计划版本", "合成交付批次 v2"], ["包件", "合成包件 K"]];
  saved.dataset.sections = ["03", "04"].map(month => ({ title: "2027-" + month, columns: ["地址"],
    rows: [{ cells: ["合成库房甲"], sources: [] }] }));
  const { click, panel } = await settingsReplay(t, await freezeEdition(saved, "dispatch-artifact"));
  await click("transaction-refresh");
  const fields = lookupFields(panel);
  assert.equal(fields["包件"], "合成包件 K");
  assert.equal(fields["交付计划版本"], "合成交付批次 v2");
  assert.equal(fields["收货地点"], "合成库房甲");
});

test("压缩大版只读取当前回包，反序解码和退出后的迟到完成不复写，分页保留原合计", async t => {
  const releaseFirst = Promise.withResolvers(), started = Promise.withResolvers();
  let decodes = 0;
  const rows = Array.from({ length: 121 }, (_, i) => ({
    cells: ["原项目-" + (i + 1) + " 长名称".repeat(100), { number: "0.01" }, null],
    sources: [{ entity: "projects", id: "row-" + i, digest: "合成来源" }],
  }));
  const source = rows.flatMap(row => row.sources);
  const plan = await freezeEdition(syntheticEdition({ rows, source }), "original-large");
  assert.match(plan.operations[1].values.payload, /^pmvt-report:gzip-v1:/);
  const { panel, shell, click, absent } = await settingsReplay(t, plan, { frameSetup(frame) {
    Object.assign(frame, { Blob, TextDecoder, TextEncoder });
    frame.DecompressionStream = class {
      constructor(format) {
        const native = new DecompressionStream(format);
        const first = ++decodes === 1;
        if (first) started.resolve();
        this.writable = native.writable;
        this.readable = first ? native.readable.pipeThrough(new TransformStream({
          async transform(chunk, controller) { await releaseFirst.promise; controller.enqueue(chunk); },
        })) : native.readable;
      }
    };
  } });
  try {
    await click("transaction-refresh");
    await started.promise;
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.match(panel.textContent, /正在读取/);
    await click("transaction-refresh");
    for (let i = 0; i < 30 && shell.$("transaction-submit").disabled; i++) await flush(2);
    assert.equal(shell.$("transaction-submit").disabled, false);
    assert.equal(decodes, 2);
    assert.doesNotMatch(panel.textContent, /pmvt-report/);
    const mainDetails = panel.querySelector("details");
    mainDetails.querySelector("summary").click();
    await flush();
    [...panel.querySelectorAll("summary")].find(summary => summary.textContent.startsWith("冻结明细")).click();
    await flush();
    const table = panel.querySelector("table"), pages = panel.querySelector(".report-review-pages");
    assert.equal(table.tBodies[0].rows.length, 50);
    pages.querySelector("button:last-of-type").click();
    pages.querySelector("button:last-of-type").click();
    assert.equal(table.tBodies[0].rows.length, 21);
    assert.match(table.tBodies[0].rows[20].cells[0].textContent, /^原项目-121/);
    assert.equal(table.tFoot.rows[0].cells[1].textContent, "9007199254740993.01");
    table.tFoot.querySelector("summary").click();
    await flush();
    assert.equal(table.tFoot.querySelectorAll("li").length, 50);
    shell.click(shell.navButton("reports")); await flush(8);
    shell.click(shell.navButton("settings")); await flush(8);
    assert.equal(panel.querySelector("details"), mainDetails);
    assert.equal(decodes, 2, "不因普通可用状态更新重复解压或重建 DOM");
    await click("transaction-discard");
    absent();
    releaseFirst.resolve();
    await flush(10);
    absent();
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.deepEqual(shell.pageErrors, []);
  } finally { releaseFirst.resolve(); }
});

test("缺段、错接、头载荷冲突或解码错误可核验与放弃，不能确认", async t => {
  const plan = await freezeEdition(syntheticEdition(), "qa-original");
  for (const [name, corrupt] of [
    ["缺段", copy => copy.operations[0].values.part_count++],
    ["错接头", copy => copy.operations[1].values.edition.tempId = "other-edition"],
    ["头载荷不符", copy => copy.operations[0].values.title = "另一张签发单"],
    ["重复分段位置", copy => copy.operations[1].values.position = 2],
    ["无法解码", copy => copy.operations[1].values.payload = "pmvt-report:damaged"],
  ]) await t.test(name, async t => {
    const copy = structuredClone(plan);
    corrupt(copy);
    const { host, shell, click, panel, absent } = await settingsReplay(t, copy);
    await click("transaction-refresh");
    assert.match(panel.textContent, /无法核对待签发报表/);
    assert.doesNotMatch(panel.textContent, /合成待签报表|另一张签发单|pmvt-report/);
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.ok(shell.$("transaction-effects").textContent.includes("tbl_report_parts"));
    await click("transaction-recover");
    assert.equal(shell.$("transaction-submit").disabled, true);
    await click("transaction-discard");
    absent();
    assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 0);
  });
});

test("迟到刷新期间清空内容，交换同计数签发计划或错回请求 ID 不能确认，同请求重排 JSON 键允许刷新", async t => {
  const plan = await budgetIssuance("2026-02", "28", "32110", "A");
  const other = await budgetIssuance("2026-03", "31", "65420", "B");
  let mode = "";
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const reverseKeys = value => Array.isArray(value) ? value.map(reverseKeys) : value && typeof value === "object"
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reverseKeys(child)])) : value;
  const { host, shell, click, panel, absent } = await settingsReplay(t, plan, { intercept(message, reply) {
    if (message.method !== "transaction.preview" || !message.params.refresh) return reply;
    if (mode === "other plan") return { result: { ...reply.result, plan: other }};
    if (mode === "other id") return { result: { ...reply.result, requestId: "another-request" }};
    if (mode === "held") { waiting.resolve(); return release.promise.then(() => reply); }
    if (mode === "keys") return { result: { ...reply.result, plan: reverseKeys(reply.result.plan) }};
    return reply;
  } });
  await click("transaction-refresh");
  assert.match(panel.textContent, /321\.10/);
  mode = "held";
  shell.click(shell.$("transaction-refresh"));
  await waiting.promise;
  absent();
  assert.equal(shell.$("transaction-submit").disabled, true);
  release.resolve();
  await flush(8);
  assert.match(panel.textContent, /321\.10/);
  for (mode of ["other plan", "other id"]) {
    await click("transaction-refresh");
    absent();
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.match(shell.$("error").textContent, /不一致|不符/);
    assert.deepEqual(host.getPending(), issuanceMarker);
  }
  mode = "keys";
  await click("transaction-refresh");
  assert.match(panel.textContent, /321\.10/);
  assert.doesNotMatch(panel.textContent, /654\.20/);
  assert.equal(shell.$("transaction-submit").disabled, false);
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 0);
});

test("宿主核验报告原计划失效，撤下旧金额，保留原请求核验和显式刷新路径", async t => {
  const plan = await budgetIssuance("2026-02", "28", "32110", "A");
  let stale = false;
  const { host, shell, click, panel, absent } = await settingsReplay(t, plan, { intercept(message, reply) {
    return stale && message.method === "transaction.status"
      ? { error: { code: "transaction.plan_stale", message: "合成计划失效" } } : reply;
  } });
  await click("transaction-refresh");
  assert.match(panel.textContent, /321\.10/);
  stale = true;
  await click("transaction-recover");
  absent();
  assert.match(shell.$("error").textContent, /合成计划失效/);
  assert.equal(shell.$("transaction-submit").disabled, true);
  assert.deepEqual(host.getPending(), issuanceMarker);
  stale = false;
  await click("transaction-recover");
  absent();
  assert.equal(shell.$("transaction-submit").disabled, true);
  await click("transaction-refresh");
  assert.match(panel.textContent, /321\.10/);
  assert.equal(shell.$("transaction-submit").disabled, false);
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 0);
});

test("原请求刷新失败、提交拒绝、未知或已应用都清除待签内容", async t => {
  for (const state of ["refresh failed", "rejected", "unknown", "applied"]) await t.test(state, async t => {
    const plan = await freezeEdition(syntheticEdition(), "qa-original");
    let fail = false;
    const options = state === "rejected" ? { submitError: "合成唯一约束拒绝", submitErrorCode: "transaction.unique_violation" } : { submit: state };
    const { host, shell, click, panel, absent } = await settingsReplay(t, plan, { options, intercept(message, reply) {
      if (fail && message.method === "transaction.preview" && message.params.refresh)
        return { error: { code: "mutation.digest_conflict", message: "来源已变化" } };
      return reply;
    } });
    await click("transaction-refresh");
    assert.match(panel.textContent, /合成待签报表/);
    fail = state === "refresh failed";
    await click(fail ? "transaction-refresh" : "transaction-submit");
    absent();
    assert.equal(shell.$("transaction-submit").disabled, true);
    assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, fail ? 0 : 1);
    if (state === "unknown") {
      assert.equal(shell.$("transaction-refresh").disabled, true);
      assert.equal(shell.$("transaction-discard").disabled, true);
      await click("transaction-recover");
      absent();
    } else if (state === "applied") assert.equal(host.getPending(), null);
    else {
      assert.equal(shell.$("transaction-recover").disabled, false);
      assert.equal(shell.$("transaction-discard").disabled, false);
    }
  });
});

test("非签发事务保留确认权限和事务详情，待签区不出现", async t => {
  const plan = catalogPlan("projects", { code: "QA-P67", name: "合成项目" });
  const { click, shell, absent } = await settingsReplay(t, plan);
  await click("transaction-refresh");
  absent();
  assert.equal(shell.$("transaction-submit").disabled, false);
  assert.match(shell.$("transaction-summary").textContent, /新增项目 1 条/);
  assert.match(shell.$("transaction-effects").textContent, /tbl_projects/);
  assert.match(shell.$("pending-catalog").textContent, /QA-P67.*合成项目/);
});

test("缺项目编号的残缺建档原计划不能按普通项目确认，也不能误作签发", async t => {
  const plan = transaction([{ kind: "create", entity: "projects", tempId: "record", values: { name: "合成项目" } }]);
  const { host, click, shell, absent } = await settingsReplay(t, plan);
  await click("transaction-refresh");
  absent();
  assert.match(shell.$("error").textContent, /缺少项目编号/);
  assert.equal(shell.$("transaction-submit").disabled, true);
  assert.equal(shell.$("pending-catalog").textContent, "");
  assert.equal(shell.$("transaction-identity").textContent, issuanceMarker.requestId);
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 0);
  await click("transaction-discard");
  assert.equal(host.getPending(), null);
});

test("宿主在写入前取消，恢复同一份已核对的签发内容并保留退出入口", async t => {
  const plan = await freezeEdition(syntheticEdition(), "qa-original");
  const { host, click, panel, absent, shell } = await settingsReplay(t, plan, { options: { submit: "cancelled" } });
  await click("transaction-refresh");
  const original = panel.textContent;
  await click("transaction-submit");
  assert.equal(panel.textContent, original);
  assert.equal(shell.$("transaction-submit").disabled, false);
  assert.deepEqual({ ...host.getPending() }, issuanceMarker);
  await click("transaction-discard");
  absent();
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 1);
  assert.equal(host.getPending(), null);
});

function lookupFixture({ fillers = 0 } = {}) {
  const rows = lookupBase();
  rows.delivery_documents = [
    lookupDocument("ins", "instruction_open", "LOOK-DUP", "2026-01-05"),
    lookupDocument("d2", "delivery_draft", "LOOK-DRAFT", "2026-03-01"),
    lookupDocument("same-key", "delivery_confirmed", "Look-Dup", "2026-02-10"),
    lookupDocument("dup-delivery", "delivery_confirmed", "LOOK-DUP", "2026-02-11"),
    ...Array.from({ length: fillers }, (_, index) => {
      const n = index + 1;
      return lookupDocument("filler-" + n, "delivery_draft", "LOOK-DUP-" + n, "2026-03-05");
    }),
  ];
  rows.delivery_lines.find(row => row.values.document === "dlv1").values.document = "same-key";
  rows.delivery_lines.push(lookupLine("same-key", 2, "1", null, { project: "proj2", package: "pkg2", material: "mat2" }));
  rows.invoice_requests[0].id = "same-key";
  rows.invoice_requests[0].values.request_no = "LOOK-DUP";
  rows.invoice_request_lines[0].values.request = "same-key";
  rows.actual_invoices = [lookupRow("paper-key", { direction: "blue", invoice_no: "LOOK-DUP", invoice_code: "PAPER", date: "2026-02-12",
    currency: "CNY", sign_convention: "signed", original_invoice: null, agreement: null, package: null })];
  rows.actual_invoice_lines = [lookupRow("face-key", { invoice: "paper-key", order: 1, face_name: "合成票面", face_unit: "件",
    quantity: "1", unit_price: "10", tax_rate: "0", net_amount: "1000", tax_amount: "0", gross_amount: "1000" })];
  return rows;
}

function lookupResult(shell, entity, id) {
  return shell.doc.querySelector(`#ov-document-results button[data-document-entity="${entity}"][data-document-id="${id}"]`);
}

async function lookupShell(t, { fillers, saved, submit, intercept } = {}) {
  const host = managerHost({ saved, submit });
  for (const [key, rows] of Object.entries(lookupFixture({ fillers }))) host.rows.set(key, rows);
  const shell = withShell(t, { respond: message => intercept?.(message) ?? host.respond(message) });
  await flush(8);
  return { shell, host };
}

test("同号原单从数量核对打开后返回原行，变化后撤下旧入口", async t => {
  const { shell, host } = await lookupShell(t);
  for (const [key, rows] of Object.entries(quantityFixture())) host.rows.set(key, rows);
  shell.click(shell.$("ov-refresh"));
  await flush(8);
  shell.type(shell.$("ov-document-search"), "DLV-1");
  shell.click(shell.doc.querySelector("#ov-quantity > summary"));
  await flush(2);
  shell.type(shell.$("ov-quantity-search"), "DLV-1");
  const group = () => shell.doc.querySelector('#ov-quantity-rows tr[data-package="pkg1"]');
  shell.click(group().querySelector("button"));
  const detail = id => shell.doc.querySelector('#ov-quantity-lines button[data-document-id="' + id + '"]');
  for (const [id, target] of [["dlv1", "delivery"], ["bill", "invoicing"]]) {
    const button = detail(id);
    assert.ok(lookupResult(shell, button.dataset.documentEntity, id));
    shell.click(button);
    await flush(8);
    assert.equal(shell.panel(target).hidden, false);
    shell.click(shell.$("document-lookup-return"));
    await flush(8);
    assert.equal(shell.doc.activeElement, detail(id));
    assert.equal(shell.$("ov-document-lookup").hidden, true, "从数量核对返回时保持查单收起");
    assert.equal(shell.$("ov-document-search").value, "DLV-1");
    assert.equal(shell.$("ov-quantity-search").value, "DLV-1");
  }
  shell.click(detail("bill"));
  await flush(8);
  host.rows.get("actual_invoices")[0].values.date = "2099-01-01";
  host.bump("actual_invoices");
  shell.click(shell.$("document-lookup-return"));
  await flush(8);
  assert.equal(detail("bill"), null);
  assert.equal(shell.doc.activeElement, shell.$("ov-quantity-search"));
  assert.equal(group().querySelector('[data-quantity="difference"]').textContent, "3");
  assert.equal(host.calls.filter(call => call.method === "transaction.preview").length, 0);
});

test("取消离开或原单版本变化时保留跟进输入，返回核验遇撤权时不复活旧来源", async t => {
  let pending;
  const { shell, host } = await lookupShell(t, { intercept(message) {
    if (message.method === "data.versions" && message.params.sources.some(source => source.collection === "tbl_actual_invoices")) return pending;
  } });
  for (const [key, rows] of Object.entries(quantityFixture())) host.rows.set(key, rows);
  shell.click(shell.navButton("overview"));
  await flush(8);
  shell.click(shell.$("ov-case-new"));
  const draft = shell.$("ov-edit-title");
  shell.type(draft, "未保存的跟进");
  shell.click(shell.doc.querySelector("#ov-quantity > summary"));
  await flush(2);
  const expand = () => shell.click(shell.doc.querySelector("#ov-quantity-rows button"));
  const open = () => shell.doc.querySelector('#ov-quantity-lines button[data-document-id="bill"]');
  expand();
  shell.click(open());
  shell.click(shell.$("leave-cancel"));
  assert.equal(draft.value, "未保存的跟进");
  assert.equal(shell.doc.activeElement, open());
  host.rows.get("invoice_requests")[0].values.request_no = "CHANGED-REQUEST";
  host.bump("invoice_requests");
  shell.click(open());
  shell.click(shell.$("leave-confirm"));
  await flush(8);
  assert.equal(shell.panel("overview").hidden, false);
  assert.equal(draft.value, "未保存的跟进");
  assert.match(shell.$("ov-quantity-state").textContent, /数量归属依据已变化/);
  assert.equal(shell.doc.activeElement, shell.$("ov-quantity-state"));
  shell.click(shell.$("ov-refresh"));
  await flush(8);
  expand();
  shell.click(open());
  shell.click(shell.$("leave-confirm"));
  await flush(8);
  assert.equal(shell.panel("invoicing").hidden, false);
  let denied;
  pending = new Promise(resolve => { denied = resolve; });
  shell.click(shell.$("document-lookup-return"));
  await flush(4);
  assert.equal(shell.$("ov-quantity-rows").childElementCount, 0);
  assert.equal(shell.$("ov-quantity-lines").childElementCount, 0);
  denied({ error: { code: "plugin_read_denied", message: "返回时撤权" } });
  await flush(8);
  assert.equal(shell.doc.activeElement, shell.$("ov-quantity-state"));
  assert.equal(open(), null);
  assert.equal(shell.$("ov-quantity-rows").childElementCount, 0);
  assert.equal(shell.$("ov-trace-rows").childElementCount, 0);
  assert.equal(host.calls.some(call => call.method === "transaction.preview"), false);
  assert.deepEqual(shell.pageErrors, []);
});

test("查单跨统计范围、四种业务、同号和同 ID，结果和业务列表均可跨页并安全回到原入口", async t => {
  const { shell, host } = await lookupShell(t, { fillers: 205 });
  const search = shell.$("ov-document-search");
  const results = shell.$("ov-document-results");
  const delivery = id => lookupResult(shell, "delivery_documents", id);
  shell.click(shell.$("ov-refresh"));
  await flush(8);
  assert.equal(results.hidden, true);
  assert.equal(results.childElementCount, 0);
  assert.equal(shell.$("ov-filters").hidden, true);
  assert.equal(shell.$("ov-document-lookup").hidden, true);
  shell.click(shell.$("ov-toggle"));
  shell.$("ov-project").value = "proj2";
  shell.$("ov-project").dispatchEvent(new shell.doc.defaultView.Event("change", { bubbles: true }));
  shell.click(shell.$("ov-toggle"));
  const stats = shell.$("ov-metrics").textContent;
  const scope = shell.$("ov-effective-scope").textContent;
  assert.match(scope, /项目.*另一项目/s);
  const reports = host.calls.length;
  shell.click(shell.$("ov-lookup-toggle"));
  assert.equal(shell.doc.activeElement, search);
  shell.type(search, "  lOoK-dUp  ");
  assert.equal(host.calls.length, reports);
  assert.equal(shell.$("ov-project").value, "proj2");
  assert.equal(shell.$("ov-metrics").textContent, stats);
  assert.equal(shell.$("ov-effective-scope").textContent, scope);
  assert.match(shell.$("ov-document-state").textContent, /找到 210 笔/);
  assert.deepEqual([...results.querySelectorAll("button")].slice(0, 6).map(button => [button.dataset.documentEntity, button.dataset.documentId]),
    [["delivery_documents", "ins"], ["delivery_documents", "same-key"], ["delivery_documents", "dup-delivery"],
      ["invoice_requests", "same-key"], ["actual_invoices", "paper-key"], ["delivery_documents", "filler-1"]]);
  assert.match(delivery("same-key").closest("li").textContent, /交付单据.*Look-Dup.*2026-02-10.*已确认交付.*合同（单头） C.*项目（交付行） A \/ 合成项目、B \/ 另一项目/);
  assert.match(lookupResult(shell, "actual_invoices", "paper-key").closest("li").textContent, /真实票据.*蓝字.*未知.*未知.*票据代码 PAPER/);

  const first = delivery("same-key");
  shell.click(shell.$("ov-document-pages").querySelector('[aria-label="查单结果，下一页"]'));
  assert.match(shell.$("ov-document-pages").textContent, /151–210/);
  assert.equal(delivery("filler-205")?.closest("li").querySelector("strong").textContent, "交付单据 · LOOK-DUP-205");
  assert.equal(first.isConnected, false);
  shell.click(first);
  assert.equal(host.calls.length, reports, "已经换页的结果不能重新触发定位");
  shell.click(delivery("filler-205"));
  await flush(8);
  assert.match(shell.$("document-detail").querySelector("h3").textContent, /LOOK-DUP-205.*交付草稿/);
  shell.click(shell.$("document-lookup-return"));
  await flush(8);
  assert.match(shell.$("ov-document-pages").textContent, /151–210/);
  assert.equal(shell.doc.activeElement, delivery("filler-205"));
  shell.click(shell.$("ov-document-pages").querySelector('[aria-label="查单结果，上一页"]'));

  shell.click(delivery("same-key"));
  await flush(8);
  assert.equal(shell.panel("delivery").hidden, false);
  assert.match(shell.$("delivery-pages").textContent, /151–209/);
  assert.match(shell.$("document-detail").querySelector("h3").textContent, /Look-Dup.*2026-02-10/);
  assert.equal(shell.doc.activeElement, shell.$("document-detail").querySelector("h3"));
  shell.click(shell.$("document-lookup-return"));
  await flush(8);
  assert.equal(shell.panel("dashboard").hidden, false);
  assert.equal(shell.doc.activeElement, delivery("same-key"));
  assert.equal(search.value.trim(), "lOoK-dUp");
  assert.equal(shell.$("ov-project").value, "proj2");
  assert.equal(shell.$("ov-filters").hidden, true);
  assert.equal(shell.$("ov-document-lookup").hidden, false);
  assert.equal(shell.$("ov-effective-scope").textContent, scope);

  shell.click(shell.navButton("overview"));
  assert.equal(shell.panel("overview").hidden, false);
  const asOf = shell.$("ov-as-of");
  const date = asOf.value;
  asOf.value = "";
  asOf.dispatchEvent(new shell.doc.defaultView.Event("change", { bubbles: true }));
  assert.equal(results.hidden, false, "统计输入无效也可查找独立的授权快照");
  asOf.value = date;
  asOf.dispatchEvent(new shell.doc.defaultView.Event("change", { bubbles: true }));
  for (const [entity, id, view, expected] of [
    ["invoice_requests", "same-key", "requests", /LOOK-DUP.*2026-01-20/],
    ["actual_invoices", "paper-key", "actual", /LOOK-DUP.*2026-02-12/],
  ]) {
    shell.click(lookupResult(shell, entity, id));
    await flush(8);
    assert.equal(shell.panel("invoicing").hidden, false);
    assert.equal(shell.$("invoice-view").value, view);
    const heading = shell.$("invoice-detail").querySelector(".invoice-document-heading");
    assert.match(heading.textContent, expected);
    assert.equal(shell.doc.activeElement, heading);
    shell.click(shell.$("document-lookup-return"));
    await flush(8);
    assert.equal(shell.panel("overview").hidden, false);
    assert.equal(shell.doc.activeElement, lookupResult(shell, entity, id));
  }
  shell.type(search, "xyz");
  assert.match(shell.$("ov-document-state").textContent, /没有找到/);
  shell.click(shell.$("ov-document-clear"));
  assert.equal(search.value, "");
  assert.equal(shell.doc.activeElement, search);
  assert.equal(results.childElementCount, 0);
  assert.equal(shell.$("ov-project").value, "proj2");
  assert.equal(host.calls.some(call => /^(transaction\.|storage\.(set|delete))/.test(call.method)), false);
  assert.deepEqual(shell.pageErrors, []);
});

test("旧按钮、删改单据、重读失败和权限撤销均拒绝定位，同号原单及旧详情不会顶替", async t => {
  let error;
  const { shell, host } = await lookupShell(t, { intercept: message => {
    if (!error) return;
    const queried = message.method === "data.query" && message.params.collection === "tbl_actual_invoices";
    const revoked = error.code === "plugin_read_denied" && message.method === "data.versions"
      && message.params.sources.some(source => source.collection === "tbl_actual_invoices");
    if (queried || revoked) return { error };
  } });
  const search = shell.$("ov-document-search");
  const paper = () => lookupResult(shell, "actual_invoices", "paper-key");
  shell.click(shell.$("ov-refresh"));
  await flush(8);
  shell.click(shell.$("ov-lookup-toggle"));
  shell.type(search, "DUP");
  const old = paper();
  shell.type(search, "LOOK");
  old.click();
  assert.equal(shell.panel("dashboard").hidden, false);
  const staleFromRefresh = paper();
  shell.click(shell.$("ov-refresh"));
  await flush(8);
  staleFromRefresh.click();
  assert.equal(shell.panel("dashboard").hidden, false, "版本相同的新版读取也不能使用旧点击");

  const previousStatus = shell.$("status").textContent;
  shell.click(lookupResult(shell, "invoice_requests", "same-key"));
  await flush(8);
  assert.match(shell.$("invoice-detail").textContent, /2026-01-20/);
  shell.click(shell.$("document-lookup-return"));
  await flush(8);

  const face = host.rows.get("actual_invoice_lines")[0];
  face.values.face_name = "另一版票面";
  host.bump("actual_invoice_lines");
  shell.click(paper());
  await flush(8);
  assert.equal(shell.panel("dashboard").hidden, false);
  assert.match(shell.$("ov-document-state").textContent, /已变化.*刷新数据/);
  assert.equal(shell.$("status").textContent, previousStatus);
  assert.equal(shell.$("invoice-detail").childElementCount, 0);
  assert.equal(search.value, "LOOK");
  assert.equal(shell.doc.activeElement, search);

  shell.click(shell.$("ov-refresh"));
  await flush(8);
  const original = host.rows.get("actual_invoices")[0];
  host.rows.set("actual_invoices", [{ ...original, id: "same-number" }]);
  host.rows.get("actual_invoice_lines")[0].values.invoice = "same-number";
  host.bump("actual_invoice_lines");
  host.bump("actual_invoices");
  shell.click(paper());
  await flush(8);
  assert.equal(shell.panel("invoicing").hidden, true);
  assert.match(shell.$("ov-document-state").textContent, /已删除/);
  assert.equal(shell.$("invoice-detail").childElementCount, 0);

  shell.click(shell.$("ov-refresh"));
  await flush(8);
  const sameNumber = () => lookupResult(shell, "actual_invoices", "same-number");
  const readDetails = shell.$("ov-read-details").textContent;
  assert.match(readDetails, /个来源/);
  error = { code: "plugin_query_failed", message: "合成重读失败" };
  shell.click(sameNumber());
  await flush(8);
  assert.equal(shell.panel("invoicing").hidden, true);
  assert.match(shell.$("ov-document-state").textContent, /合成重读失败.*重新核对/);
  assert.equal(shell.$("ov-read-details").textContent, readDetails);
  assert.ok(shell.$("ov-revision-rows").childElementCount > 0);
  assert.equal(shell.$("ov-document-results").childElementCount, 0);
  error = null;
  shell.click(shell.$("ov-refresh"));
  await flush(8);
  error = { code: "plugin_read_denied", message: "合成票面撤权" };
  shell.click(sameNumber());
  await flush(8);
  assert.equal(shell.panel("invoicing").hidden, true);
  assert.match(shell.$("ov-document-state").textContent, /合成票面撤权/);

  shell.click(shell.$("ov-refresh"));
  await flush(8);
  assert.match(shell.$("ov-feedback").textContent, /合成票面撤权/);
  assert.equal(shell.$("ov-document-results").textContent, "");
  assert.equal(search.value, "LOOK");
  assert.deepEqual(shell.pageErrors, []);
});

test("打开原单时撤权或绑定失效，清除旧总览来源并保留取消与恢复入口", async t => {
  for (const [code, reason] of [
    ["plugin_read_denied", "合成读取权限撤销"],
    ["plugin_model_binding_stale", "合成宿主绑定失效"],
  ]) {
    await t.test(code, async t => {
      let denied = false;
      const { shell, host } = await lookupShell(t, { intercept: message => {
        if (denied && message.method === "data.versions" && message.params.sources.some(source => source.collection === "tbl_actual_invoices"))
          return { error: { code, message: reason } };
      } });
      const search = shell.$("ov-document-search");
      const globalStatus = shell.$("status").textContent;
      selectValue(shell, "ov-period-start", "2026-02-01");
      selectValue(shell, "ov-period-end", "2026-02-28");
      selectValue(shell, "ov-as-of", "2026-02-28");
      shell.click(shell.navButton("overview"));
      await flush(8);
      shell.click(shell.$("ov-case-new"));
      const draft = shell.$("ov-edit-title");
      shell.type(draft, "尚未提交的合成跟进");
      shell.type(search, "LOOK");
      const target = () => lookupResult(shell, "actual_invoices", "paper-key");
      const trace = shell.doc.querySelector('#ov-metrics [data-metric="delivery.actual"] button[data-ov-action="trace"]:enabled');
      assert.ok(trace);
      shell.click(trace);
      assert.equal(shell.$("ov-trace").hidden, false);
      assert.ok(shell.$("ov-trace-rows").childElementCount > 0);

      const callCount = host.calls.length;
      shell.click(target());
      assert.equal(shell.$("leave").hidden, false);
      shell.click(shell.$("leave-cancel"));
      assert.equal(host.calls.length, callCount);
      assert.equal(shell.$("ov-trace").hidden, false);
      assert.equal(shell.doc.activeElement, target());

      denied = true;
      const oldTarget = target();
      shell.click(oldTarget);
      shell.click(shell.$("leave-confirm"));
      await flush(8);
      assert.equal(shell.panel("overview").hidden, false);
      assert.equal(shell.panel("invoicing").hidden, true);
      assert.equal(shell.$("ov-revision-rows").childElementCount, 0);
      assert.equal(shell.$("ov-read-details").textContent, "");
      assert.equal(shell.$("ov-metrics").childElementCount, 0);
      assert.equal(shell.$("ov-trace").hidden, true);
      assert.equal(shell.$("ov-trace-rows").childElementCount, 0);
      assert.equal(shell.$("ov-document-results").childElementCount, 0);
      assert.match(shell.$("ov-document-state").textContent, new RegExp(reason));
      assert.match(shell.$("ov-feedback").textContent, new RegExp(reason));
      assert.equal(shell.$("status").textContent, globalStatus);
      assert.equal(search.value, "LOOK");
      assert.equal(draft.value, "尚未提交的合成跟进");
      assert.equal(shell.doc.activeElement, search);

      const afterError = host.calls.length;
      assert.equal(trace.isConnected, false);
      shell.click(trace);
      shell.click(oldTarget);
      assert.equal(host.calls.length, afterError, "撤下的来源和查单按钮均不可再次下钻");
      assert.equal(shell.$("ov-trace").hidden, true);

      denied = false;
      shell.click(shell.$("ov-refresh"));
      await flush(8);
      assert.ok(target());
      assert.ok(shell.$("ov-revision-rows").childElementCount > 0);
      assert.equal(shell.$("ov-trace").hidden, true);
      assert.equal(search.value, "LOOK");
      assert.equal(draft.value, "尚未提交的合成跟进");
      assert.deepEqual(shell.pageErrors, []);
    });
  }
});

test("查单保留待编辑输入，确认后只有核对成功才离开，交付草稿另行载入并保护返回", async t => {
  const { shell, host } = await lookupShell(t);
  shell.click(shell.navButton("overview"));
  await flush(8);
  shell.click(shell.$("ov-case-new"));
  const draft = shell.$("ov-edit-title");
  shell.type(draft, "未保存的合成跟进");
  const search = shell.$("ov-document-search");
  shell.type(search, "DRAFT");
  const target = () => lookupResult(shell, "delivery_documents", "d2");
  assert.match(target().closest("li").textContent, /交付草稿.*载入草稿编辑/);
  assert.equal(draft.value, "未保存的合成跟进");
  shell.click(target());
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-cancel"));
  assert.equal(draft.value, "未保存的合成跟进");
  assert.equal(search.value, "DRAFT");
  assert.equal(shell.doc.activeElement, target());

  host.rows.get("delivery_documents").find(row => row.id === "d2").values.note = "他处更新的合成草稿";
  host.bump("delivery_documents");
  shell.click(target());
  shell.click(shell.$("leave-confirm"));
  await flush(8);
  assert.equal(shell.panel("overview").hidden, false);
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(draft.value, "未保存的合成跟进");
  assert.match(shell.$("ov-document-state").textContent, /已变化/);
  assert.equal(shell.doc.activeElement, search);

  shell.click(shell.$("ov-refresh"));
  await flush(8);
  shell.click(target());
  shell.click(shell.$("leave-confirm"));
  await flush(8);
  assert.equal(shell.panel("delivery").hidden, false);
  assert.equal(draft.value, "");
  assert.equal(shell.$("delivery-view").value, "documents");
  assert.equal(shell.$("delivery-reset").hidden, true);
  const load = [...shell.$("document-detail").querySelectorAll("button")].find(button => button.textContent === "载入草稿编辑");
  shell.click(load);
  assert.equal(shell.$("delivery-view").value, "editor");
  assert.equal(shell.$("document-no").value, "LOOK-DRAFT");
  shell.type(shell.$("document-no"), "编辑中的草稿");
  shell.click(shell.$("document-lookup-return"));
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("document-no").value, "编辑中的草稿");
  shell.click(shell.$("document-lookup-return"));
  shell.click(shell.$("leave-confirm"));
  await flush(8);
  assert.equal(shell.panel("overview").hidden, false);
  assert.equal(search.value, "DRAFT");
  assert.equal(shell.doc.activeElement, target());
  assert.equal(host.calls.some(call => /^(transaction\.|storage\.(set|delete))/.test(call.method)), false);
  assert.deepEqual(shell.pageErrors, []);
});

test("设置保存更改单号和重读映射后，返回查单使用新授权快照并恢复查询和统计条件", async t => {
  let currentHost;
  const { shell, host } = await lookupShell(t, { submit: "applied", intercept: message => {
    if (message.method !== "transaction.submit") return;
    const plan = currentHost.calls.findLast(call => call.method === "transaction.preview").params.plan;
    const change = plan.operations.find(operation => operation.entity === "invoice_requests");
    assert.equal(change.recordId, "same-key");
    assert.equal(change.values.request_no, "NEW-REQUEST");
    Object.assign(currentHost.rows.get("invoice_requests")[0].values, change.values);
    currentHost.bump("invoice_requests");
  } });
  currentHost = host;
  shell.click(shell.navButton("settings"));
  await flush(8);
  shell.click(shell.$("rules-configure"));
  await flush(8);
  shell.click(shell.navButton("overview"));
  await flush(8);
  const search = shell.$("ov-document-search");
  selectValue(shell, "ov-project", "proj2");
  shell.type(search, "LOOK-DUP");
  const request = () => lookupResult(shell, "invoice_requests", "same-key");
  shell.click(request());
  await flush(8);
  shell.click([...shell.$("invoice-detail").querySelectorAll("button")].find(button => button.textContent === "继续编辑"));
  shell.type(shell.$("invoice-number"), "NEW-REQUEST");
  shell.click(shell.$("invoice-save-draft"));
  await flush(8);
  assert.equal(host.getPending()?.phase, "prepared", shell.$("error").textContent);
  shell.click(shell.navButton("settings"));
  await flush(8);
  shell.click(shell.$("transaction-submit"));
  await flush(8);
  if (shell.panel("settings").hidden === false) {
    shell.click(shell.navButton("invoicing"));
    await flush(8);
  }
  assert.notEqual(request(), null, "离开前的查单快照还没有核对本次保存");
  const savedStatus = shell.$("status").textContent;
  assert.match(savedStatus, /保存已应用/);
  shell.click(shell.$("document-lookup-return"));
  await flush(8);
  assert.equal(shell.panel("overview").hidden, false);
  assert.equal(shell.$("ov-project").value, "proj2");
  assert.equal(search.value, "LOOK-DUP");
  assert.equal(request(), null);
  assert.equal(shell.doc.activeElement, search);
  shell.type(search, "NEW");
  assert.match(request().closest("li").textContent, /NEW-REQUEST/);

  shell.click(request());
  await flush(8);
  assert.equal(shell.$("status").textContent, savedStatus, "查单成功只聚焦原单标题，保留保存回执");
  shell.click(shell.navButton("settings"));
  await flush(8);
  shell.click(shell.$("model-map"));
  await flush(8);
  host.rows.get("invoice_requests")[0].values.request_no = "NEW-MAPPED";
  host.bump("invoice_requests");
  shell.click(shell.navButton("invoicing"));
  await flush(8);
  shell.click(shell.$("document-lookup-return"));
  await flush(8);
  assert.equal(shell.panel("overview").hidden, false);
  assert.equal(search.value, "NEW");
  assert.match(request().closest("li").textContent, /NEW-MAPPED/);
  assert.doesNotMatch(request().closest("li").textContent, /NEW-REQUEST/);
  assert.equal(shell.doc.activeElement, request());
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 1);
  assert.deepEqual(shell.pageErrors, []);
});

test("返回查单时先隐藏旧行，已撤销的权限不能恢复旧结果", async t => {
  let pendingVersions;
  const { shell } = await lookupShell(t, { intercept: message => {
    if (message.method === "data.versions" && message.params.sources.some(item => item.collection === "tbl_actual_invoices"))
      return pendingVersions;
  } });
  shell.click(shell.$("ov-refresh"));
  await flush(8);
  const search = shell.$("ov-document-search");
  shell.click(shell.$("ov-lookup-toggle"));
  shell.type(search, "LOOK");
  const previousStatus = shell.$("status").textContent;
  shell.click(lookupResult(shell, "actual_invoices", "paper-key"));
  await flush(8);
  assert.equal(shell.panel("invoicing").hidden, false);

  let rejectVersions;
  pendingVersions = new Promise(resolve => { rejectVersions = resolve; });
  shell.click(shell.$("document-lookup-return"));
  await flush(4);
  assert.equal(shell.panel("dashboard").hidden, false);
  assert.equal(shell.$("ov-document-results").textContent, "");
  assert.match(shell.$("ov-document-state").textContent, /正在核对工作区/);
  rejectVersions({ error: { code: "plugin_read_denied", message: "返回时授权已撤销" } });
  await flush(8);
  assert.equal(shell.$("ov-document-results").textContent, "");
  assert.match(shell.$("ov-feedback").textContent, /授权已撤销/);
  assert.equal(shell.$("ov-revision-rows").childElementCount, 0);
  assert.equal(shell.$("ov-metrics").childElementCount, 0);
  assert.equal(shell.$("status").textContent, previousStatus);
  assert.equal(search.value, "LOOK");
  assert.equal(shell.doc.activeElement, search);
  assert.deepEqual(shell.pageErrors, []);
});

test("冷开检测到原请求待核验时，查单不能读取或启动定位", async t => {
  const { shell, host } = await lookupShell(t, { saved: { requestId: "original-request", phase: "submitted" } });
  shell.click(shell.navButton("overview"));
  await flush(5);
  const count = host.calls.length;
  shell.type(shell.$("ov-document-search"), "LOOK");
  assert.match(shell.$("ov-document-state").textContent, /先在设置核验/);
  assert.equal(shell.$("ov-document-results").childElementCount, 0);
  assert.equal(shell.$("ov-refresh").disabled, true);
  assert.equal(host.calls.length, count);
  assert.equal(host.getPending().requestId, "original-request");
  assert.deepEqual(shell.pageErrors, []);
});

for (const [section, collection, picker] of [
  ["invoicing", "actual_invoices", "invoice-original"],
  ["delivery", "delivery_documents", "delivery-package"],
  ["planning", "obligations", "planning-package"],
]) test("普通导航拒读撤下旧选择和原单，重新授权只列新数据 " + section, async t => {
  let denied = false;
  const { shell, host } = await lookupShell(t, { intercept: message => {
    if (denied && message.method === "data.versions" && message.params.sources.some(source => source.collection === "tbl_" + collection))
      return { error: { code: "plugin_read_denied", message: "合成普通导航撤权" } };
  } });
  const enter = async name => { shell.click(shell.navButton(name)); await flush(8); };
  await enter(section);
  if (section === "invoicing") selectValue(shell, "invoice-view", "actual");
  else selectValue(shell, picker, "pkg1");
  const list = shell.$(section === "invoicing" ? "invoice-list" : "document-list");
  const old = section === "planning" ? null : list.querySelector("button");
  if (section !== "planning") {
    assert.match(list.textContent, /LOOK-DUP/i);
    shell.click(old);
    await flush();
  }
  assert.ok(shell.$(picker).options.length > 1);
  await enter("projects");
  denied = true;
  await enter(section);
  assert.match(shell.$("error").textContent, /合成普通导航撤权/);
  assert.equal(shell.$(picker).options.length, 1);
  assert.equal(shell.$(picker).value, "");
  old?.click();
  assert.doesNotMatch(shell.panel(section).textContent, /LOOK-DUP|LOOK-DRAFT|合成票面/i);
  host.rows.get("actual_invoices")[0].values.invoice_no = "SYN-NEW";
  host.rows.get("delivery_documents")[0].values.document_no = "SYN-NEW";
  host.rows.get("packages")[0].values.name = "合成新包件";
  denied = false;
  await enter("projects");
  await enter(section);
  old?.click();
  assert.equal(shell.$(picker).value, "");
  assert.match(section === "planning" ? shell.$(picker).textContent : list.textContent, /SYN-NEW|合成新包件/);
  assert.doesNotMatch(shell.$(section === "invoicing" ? "invoice-detail" : "document-detail").textContent, /LOOK|合成票面|SYN-NEW/);
  assert.equal(host.calls.some(call => /^transaction\.(preview|submit)$/.test(call.method)), false);
  assert.deepEqual(shell.pageErrors, []);
});

test("设置读到绑定失效后，即使草稿使返回时跳过加载，也只能查看自己的输入", async t => {
  const host = invoiceCorrectionHost();
  let stale = false;
  const shell = withShell(t, { respond: message => stale && message.method === "model.read"
    ? { result: { ...host.model(), status: "stale" } } : host.respond(message) });
  await flush(8);
  shell.click(shell.navButton("invoicing")); await flush(8);
  selectValue(shell, "invoice-view", "actual");
  shell.click(shell.doc.querySelector("#invoice-list button"));
  shell.click([...shell.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "有依据更正"));
  shell.type(shell.$("invoice-evidence"), "合成核对依据");
  shell.click(shell.$("settings-shortcut")); await flush(8);
  stale = true;
  shell.click(shell.$("model-read")); await flush(8);
  assert.match(shell.$("model-summary").textContent, /失效/);
  shell.click(shell.navButton("invoicing")); await flush(8);
  assert.equal(shell.panel("invoicing").hidden, false);
  assert.equal(shell.$("invoice-evidence").value, "合成核对依据");
  assert.equal(shell.$("invoice-number").value, "");
  assert.doesNotMatch(shell.panel("invoicing").textContent, /合成票面|SYN-CORRECTION/);
  assert.match(shell.$("invoice-feedback").textContent, /绑定.*修复/);
  assert.equal(shell.$("invoice-save").disabled, true);
  shell.click(shell.navButton("projects"));
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("invoice-evidence").value, "合成核对依据");
  assert.equal(host.calls.some(call => /^transaction\.(preview|submit)$/.test(call.method)), false);
  assert.deepEqual(shell.pageErrors, []);
});

for (const [method, code] of [["model.read", "plugin_model_binding_stale"], ["model.read", "plugin_read_denied"], ["model.status", "plugin_read_denied"]])
test("复核 设置重读出错后撤下旧映射和原票，保留更正依据 " + method + " " + code, async t => {
  const host = invoiceCorrectionHost();
  let denied = false;
  const shell = withShell(t, { respond: message => {
    if (denied && message.method === method) return { error: { code, message: "合成映射重读受阻" } };
    if (message.method === "model.read") return { result: { ...host.model(), requestId: "model-original" } };
    return host.respond(message);
  } });
  await flush(8);
  shell.click(shell.navButton("invoicing")); await flush(8);
  selectValue(shell, "invoice-view", "actual");
  shell.click(shell.doc.querySelector("#invoice-list button"));
  shell.click([...shell.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "有依据更正"));
  shell.type(shell.$("invoice-evidence"), "合成保留依据");
  shell.click(shell.$("settings-shortcut")); await flush(8);
  denied = true;
  shell.click(shell.$(method === "model.read" ? "model-read" : "model-status")); await flush(8);
  assert.match(shell.$("error").textContent, /合成映射重读受阻/);
  assert.equal(shell.$("invoice-number").value, "");
  assert.doesNotMatch(shell.panel("invoicing").textContent, /合成票面|SYN-CORRECTION/);
  assert.doesNotMatch(shell.$("model-summary").textContent, /表组已配置|绑定已失效/);
  assert.equal(shell.$("model-bindings").childElementCount, 0);
  assert.equal(shell.$("rules-configure").disabled, true);
  assert.equal(shell.$("model-read").disabled, false);
  denied = false;
  shell.click(shell.$("model-read")); await flush(8);
  assert.match(shell.$("model-summary").textContent, /表组已配置/);
  shell.click(shell.navButton("invoicing")); await flush(8);
  assert.equal(shell.$("invoice-evidence").value, "合成保留依据");
  assert.equal(shell.$("invoice-save").disabled, true);
  assert.equal(host.calls.some(call => /^transaction\.(preview|submit)$/.test(call.method)), false);
  assert.deepEqual(shell.pageErrors, []);
});

async function savedInstructionShell(t, { date, line, denyBeforeRecovery, navigate }) {
  const newIds = { delivery_documents: { document: "docf15" }, delivery_lines: { line_0: "linef15" } };
  const host = managerHost({ newIds });
  for (const [key, rows] of Object.entries(lookupFixture())) host.rows.set(key, rows);
  let denied = false;
  const shell = withShell(t, { navigate, respond: message => denied && message.method === "model.read"
    ? { error: { code: "plugin_read_denied", message: "合成映射重读受阻" } } : host.respond(message) });
  const click = async control => { shell.click(control); await flush(8); };
  await flush(8);
  await click(shell.$("rules-configure"));
  await click(shell.navButton("delivery"));
  selectValue(shell, "delivery-view", "editor");
  selectValue(shell, "delivery-package", "pkg1");
  shell.type(shell.$("document-no"), "F15-A");
  shell.type(shell.$("document-date"), "2026-03-01");
  selectValue(shell, "line-material", "mat1");
  shell.type(shell.$("line-quantity"), "2");
  shell.click(shell.$("line-add"));
  if (date) shell.type(shell.$("issue-date"), "2026-04-08");
  if (line) {
    selectValue(shell, "line-currency", "USD");
    selectValue(shell, "line-tax", "inclusive");
    shell.type(shell.$("line-quantity"), "5.4");
    shell.type(shell.$("line-price"), "15.01");
  }
  await click(shell.$("delivery-save-draft"));
  assert.equal(host.getPending()?.phase, "prepared", shell.$("delivery-feedback").textContent);
  await click(shell.navButton("settings"));
  await click(shell.$("transaction-submit"));
  assert.equal(host.getPending().phase, "submitted");
  if (denyBeforeRecovery) {
    denied = true;
    await click(shell.$("model-read"));
    assert.match(shell.$("error").textContent, /合成映射重读受阻/);
    assert.equal(shell.$("document-no").value, "F15-A");
    denied = false;
    await click(shell.$("model-read"));
  }
  const { operations } = host.calls.find(call => call.method === "transaction.preview").params.plan;
  assert.deepEqual(Array.from(operations, op => op.entity), ["delivery_documents", "delivery_lines"]);
  for (const { entity, tempId, values } of operations) {
    const row = entity === "delivery_lines" ? { ...values, document: newIds.delivery_documents[values.document.tempId] } : values;
    host.rows.get(entity).push(lookupRow(newIds[entity][tempId], row));
    host.bump(entity);
  }
  assert.equal(operations[0].values.date, "2026-03-01");
  assert.equal(operations[1].values.quantity, "2");
  host.markApplied();
  await click(shell.$("transaction-recover"));
  assert.equal(host.getPending(), null);
  return { shell, host, click, denyRead: value => { denied = value; } };
}

test("原请求恢复后取消放弃仍可编辑，明确放弃后可另开无指令交付", async t => {
  const { shell, host, click } = await savedInstructionShell(t, { date: true, line: true });
  await click(shell.navButton("delivery"));
  const mode = shell.$("delivery-mode");
  assert.equal(mode.disabled, true);
  await click(shell.$("delivery-reset"));
  await click(shell.$("leave-cancel"));
  assert.equal(mode.value, "instruction");
  assert.equal(shell.$("document-no").value, "F15-A");
  assert.equal(shell.$("issue-date").value, "2026-04-08");
  assert.equal(shell.$("line-price").value, "15.01");
  shell.type(shell.$("document-date"), "2026-03-02");
  await click(shell.$("delivery-reset"));
  await click(shell.$("leave-confirm"));
  assert.equal(mode.disabled, false);
  assert.equal(shell.doc.activeElement, mode);
  selectValue(shell, "delivery-mode", "register");
  assert.equal(shell.$("document-no").value, "");
  assert.equal(shell.$("issue-date").value, "");
  assert.equal(shell.$("line-price").value, "");
  selectValue(shell, "delivery-package", "pkg1");
  shell.type(shell.$("document-no"), "SYN-90");
  shell.type(shell.$("actual-date"), "2026-05-01");
  selectValue(shell, "line-material", "mat1");
  shell.type(shell.$("line-quantity"), "2");
  await click(shell.$("line-add"));
  await click(shell.$("delivery-confirm"));
  const previews = host.calls.filter(call => call.method === "transaction.preview");
  assert.equal(previews.length, 2, shell.$("delivery-feedback").textContent);
  const ops = previews[1].params.plan.operations;
  assert.deepEqual(Array.from(ops, op => [op.entity, op.kind]), [
    ["delivery_documents", "create"], ["delivery_lines", "create"],
    ["packages", "update"], ["package_agreement_bindings", "update"],
  ]);
  assert.equal(ops[0].values.phase, "delivery_confirmed");
  assert.equal(ops[0].values.date, "2026-05-01");
  assert.equal(host.calls.filter(call => call.method === "transaction.submit").length, 1);
  assert.deepEqual(shell.pageErrors, []);
});

test("F15 提交待核验的交付草稿在设置中拒读，恢复原请求后可以确认放弃未加入的下一行", async t => {
  const { shell, host, click } = await savedInstructionShell(t, { line: true, denyBeforeRecovery: true });
  await click(shell.navButton("delivery"));
  assert.equal(shell.panel("delivery").hidden, false);
  assert.equal(shell.$("delivery-save-draft").disabled, true);
  assert.deepEqual(["line-currency", "line-tax", "line-quantity", "line-price"].map(id => shell.$(id).value),
    ["USD", "inclusive", "5.4", "15.01"]);
  await click(shell.$("delivery-reset"));
  assert.equal(shell.$("leave").hidden, false);
  assert.equal(shell.$("document-no").value, "");
  await click(shell.$("leave-confirm"));
  assert.equal(shell.$("line-quantity").value, "");
  assert.equal(shell.$("delivery-fields").disabled, false);
  assert.deepEqual(host.calls.map(call => call.method).filter(method => /^transaction\.(preview|submit|status)$/.test(method)),
    ["transaction.preview", "transaction.submit", "transaction.status"]);
  assert.deepEqual(shell.pageErrors, []);
});

for (const [description, date, line] of [
  ["下达日", true, false], ["下一行", false, true], ["下达日和下一行", true, true], ["无待用输入", false, false],
]) test(`F18 保存指令后${description}，页签往返重读，返回平台只在丢失输入时确认`, async t => {
  const { shell, host, click } = await savedInstructionShell(t, { date, line });
  const backCount = () => shell.hostActions.filter(method => method === "navigation.back").length;
  const checkInputs = () => {
    assert.equal(shell.$("issue-date").value, date ? "2026-04-08" : "2026-03-01");
    assert.deepEqual(["line-quantity", "line-price", "line-currency", "line-tax"].map(id => shell.$(id).value),
      line ? ["5.4", "15.01", "USD", "inclusive"] : ["", "", "CNY", "exclusive"]);
  };
  checkInputs();
  if (date || line) {
    await click(shell.$("back"));
    assert.equal(backCount(), 0, "从核验结果页返回也要保护待用输入");
    assert.equal(shell.doc.activeElement, shell.$("leave-cancel"));
    shell.key("Escape");
    assert.equal(shell.doc.activeElement, shell.$("back"));
  }
  await click(shell.navButton("projects"));
  assert.equal(shell.panel("projects").hidden, false);
  host.rows.get("delivery_documents").at(-1).values.document_no = "SYN-NEW";
  host.bump("delivery_documents");
  await click(shell.navButton("delivery"));
  assert.equal(shell.panel("delivery").hidden, false);
  assert.equal(shell.$("document-no").value, "SYN-NEW", "保留待用输入不应阻止原草稿重读");
  checkInputs();
  await click(shell.$("back"));
  assert.equal(shell.$("leave").hidden, !date && !line);
  if (date || line) {
    assert.equal(backCount(), 0);
    assert.match(shell.$("leave-text").textContent, /交付/);
    await click(shell.$("leave-cancel"));
    checkInputs();
    await click(shell.$("back"));
    await click(shell.$("leave-confirm"));
  }
  assert.equal(backCount(), 1);
  assert.equal(shell.$("leave").hidden, true);
  assert.deepEqual(host.calls.map(call => call.method).filter(method => /^transaction\.(preview|submit|status)$/.test(method)),
    ["transaction.preview", "transaction.submit", "transaction.status"]);
  assert.deepEqual(shell.pageErrors, []);
});

test("F18 放弃另一页草稿不清除交付待用输入，宿主拒绝返回仍可继续编辑或明确放弃", async t => {
  const { shell, host, click } = await savedInstructionShell(t, { line: true, date: true,
    navigate: () => ({ error: { code: "host_navigation_denied", message: "合成返回拒绝" } }) });
  await click(shell.navButton("projects"));
  shell.type(shell.$("field-code"), "SYN-OTHER");
  await click(shell.navButton("delivery"));
  assert.equal(shell.$("leave").hidden, false);
  await click(shell.$("leave-cancel"));
  assert.equal(shell.$("field-code").value, "SYN-OTHER");
  assert.equal(shell.$("line-price").value, "15.01");
  await click(shell.navButton("delivery"));
  assert.match(shell.$("leave-text").textContent, /交付页.*会保留.*丢弃其他页/);
  await click(shell.$("leave-confirm"));
  assert.equal(shell.panel("delivery").hidden, false);
  assert.equal(shell.$("field-code").value, "");
  assert.equal(shell.$("issue-date").value, "2026-04-08");
  assert.equal(shell.$("line-price").value, "15.01");
  await click(shell.$("back"));
  await click(shell.$("leave-confirm"));
  assert.match(shell.$("error").textContent, /返回平台失败/);
  assert.equal(shell.$("leave").hidden, false);
  await click(shell.$("leave-cancel"));
  assert.equal(shell.$("issue-date").value, "2026-04-08");
  assert.equal(shell.$("line-price").value, "15.01");
  await click(shell.$("delivery-reset"));
  assert.equal(shell.$("leave").hidden, false);
  await click(shell.$("leave-confirm"));
  await click(shell.$("back"));
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.hostActions.filter(method => method === "navigation.back").length, 2);
  assert.deepEqual(host.calls.map(call => call.method).filter(method => /^transaction\.(preview|submit|status)$/.test(method)),
    ["transaction.preview", "transaction.submit", "transaction.status"]);
  assert.deepEqual(shell.pageErrors, []);
});

test("F18 设置快捷入口撤权后放弃项目草稿，交付待用输入仍可核对", async t => {
  const { shell, click, denyRead } = await savedInstructionShell(t, { line: true, date: true });
  await click(shell.$("model-read"));
  await click(shell.navButton("projects"));
  shell.type(shell.$("field-code"), "SYN-KEEP");
  await click(shell.$("settings-shortcut"));
  assert.equal(shell.panel("settings").hidden, false);
  denyRead(true);
  await click(shell.$("model-read"));
  assert.match(shell.$("error").textContent, /合成映射重读受阻/);
  denyRead(false);
  await click(shell.$("model-read"));
  await click(shell.navButton("delivery"));
  assert.equal(shell.$("leave").hidden, false);
  await click(shell.$("leave-confirm"));
  assert.equal(shell.$("field-code").value, "");
  assert.equal(shell.panel("delivery").hidden, false);
  assert.equal(shell.$("document-no").value, "");
  assert.equal(shell.$("issue-date").value, "2026-04-08");
  assert.equal(shell.$("line-price").value, "15.01");
  assert.equal(shell.$("delivery-save-draft").disabled, true);
  await click(shell.$("back"));
  assert.equal(shell.$("leave").hidden, false);
  assert.equal(shell.hostActions.includes("navigation.back"), false);
  await click(shell.$("leave-cancel"));
  await click(shell.navButton("projects"));
  assert.match(shell.$("leave-text").textContent, /交付页有.*未提交的下达日期.*丢弃/);
  await click(shell.$("leave-confirm"));
  assert.equal(shell.panel("projects").hidden, false);
  assert.equal(shell.$("line-price").value, "");
  assert.equal(shell.$("issue-date").value, "");
  assert.deepEqual(shell.pageErrors, []);
});

test("F18 清除待用项再次保存草稿，返回平台不再提示", async t => {
  const { shell, host, click } = await savedInstructionShell(t, { line: true, date: true });
  await click(shell.navButton("delivery"));
  for (const id of ["line-quantity", "line-price", "issue-date"]) shell.type(shell.$(id), "");
  await click(shell.$("delivery-save-draft"));
  assert.equal(host.getPending()?.phase, "prepared", shell.$("delivery-feedback").textContent);
  await click(shell.$("settings-shortcut"));
  await click(shell.$("transaction-submit"));
  assert.equal(host.getPending().phase, "submitted");
  host.markApplied();
  await click(shell.$("transaction-recover"));
  assert.equal(host.getPending(), null);
  await click(shell.$("back"));
  assert.equal(shell.$("leave").hidden, true);
  assert.equal(shell.hostActions.filter(method => method === "navigation.back").length, 1);
  assert.deepEqual(shell.pageErrors, []);
});

function largeWorkspace(options) {
  const host = managerHost(options);
  host.rows.set("materials", Array.from({length:201}, (_, i) => ({
    id: "material-" + i, values: { code:"M-" + i, name:"合成配件" + i, unit:"件" },
  })));
  const fault = {};
  function respond(message) {
    const reply = host.respond(message);
    if (message.method === "context.read") return { result: {surfacePhase:"foreground"} };
    if (message.method === "snapshot.open")
      return {error:{code:"plugin_snapshot_limit", message:"合成快照无法打开"}};
    if (message.method === "data.query" && message.params.cursor === "200") {
      if (fault.deny) return {error:{code:"plugin_read_denied",message:"合成末页拒读"}};
      if (fault.guard) reply.result.rowGuards["material-200"] = " ";
      if (fault.short) reply.result.items.pop();
    }
    return reply;
  }
  const count = method => host.calls.filter(call => call.method === method).length;
  return {...host, respond, count, fault};
}

function togglePaging(shell) {
  const entry = shell.$("workspace-read-mode");
  if (!entry.open) shell.click(shell.$("workspace-read-state"));
  assert.equal(entry.open, true);
  shell.click(shell.$("workspace-read-toggle"));
}

test("真实应用壳先超限，明确切换后用原 ID 和最新守卫办理末页，保留手填和原请求，已应用后重读失败不重提", async t => {
  const host = largeWorkspace({submit:"applied"});
  const shell = withShell(t, {respond:host.respond});
  await flush(8);
  const { $, click, navButton } = shell;
  assert.match($("ov-feedback").textContent, /合成快照无法打开/);
  assert.match($("ov-feedback").textContent, /plugin_snapshot_limit.*本窗口读取.*完整分页/);
  assert.match($("workspace-read-state").textContent, /普通模式/);
  assert.match($("workspace-read-mode").textContent, /较慢.*刷新数据.*刷新列表/s);
  assert.deepEqual([host.count("snapshot.open"), host.count("data.query"), host.count("data.versions")], [1,0,0]);
  const before = host.calls.length;
  togglePaging(shell);
  assert.equal(host.calls.length, before);
  assert.match($("workspace-read-state").textContent, /完整分页/);
  click(navButton("settings")); await flush(5);
  click($("rules-configure")); await flush(8);
  click(navButton("projects")); await flush(5);
  selectValue(shell,"entity-select","materials"); await flush(6);
  assert.equal($("record-count").textContent, "共 201 条");
  assert.equal(host.count("snapshot.open"), 1);
  host.bump("materials");
  host.rows.get("materials").at(-1).values.name = "新版末页";
  togglePaging(shell);
  click($("records-refresh")); await flush(5);
  assert.match($("error").textContent, /合成快照无法打开.*plugin_snapshot_limit.*本窗口读取.*完整分页/s);
  assert.equal(host.count("snapshot.open"), 2);
  togglePaging(shell);
  click($("records-refresh")); await flush(6);
  shell.type($("record-search"), "新版末页");
  click($("record-list").querySelector("button")); await flush(4);
  assert.equal($("field-name").value, "新版末页");
  shell.type($("field-name"), "  末页手填  ");
  shell.type($("terms-note"), "未存的条款");
  togglePaging(shell);
  assert.equal($("leave").hidden, true);
  assert.equal($("field-name").value, "  末页手填  ");
  assert.equal($("terms-note").value, "未存的条款");
  togglePaging(shell);
  click($("record-save")); await flush(6);
  const operation = host.calls.find(c => c.method === "transaction.preview").params.plan.operations[0];
  assert.equal(operation.recordId, "material-200");
  assert.equal(operation.expectedDigest, "opaque-material-200-r2");
  click($("settings-shortcut")); await flush(4);
  const pending = host.getPending(), count = host.calls.length;
  togglePaging(shell);
  assert.equal(host.calls.length, count);
  assert.deepEqual(host.getPending(), pending);
  click($("transaction-refresh")); await flush(6);
  assert.match($("error").textContent, /plugin_snapshot_limit.*本窗口读取/);
  assert.equal(host.count("transaction.preview"), 1);
  togglePaging(shell);
  click($("transaction-refresh")); await flush(6);
  assert.equal(host.count("transaction.preview"), 2);
  assert.equal(host.getPending().requestId, pending.requestId);
  host.fault.deny = true;
  click($("transaction-submit")); await flush(6);
  assert.match($("error").textContent, /已应用.*刷新失败.*合成末页拒读/s);
  assert.equal(host.getPending(), null);
  assert.equal($("record-list").children.length, 0);
  assert.equal($("record-save").disabled, true);
  assert.equal($("terms-note").value, "未存的条款");
  assert.equal(host.count("transaction.submit"), 1);
  assert.equal(host.count("snapshot.open"), 3);
  assert.deepEqual(shell.pageErrors, []);
  const cold = withShell(t, {respond:host.respond}); await flush(6);
  assert.match(cold.$("workspace-read-state").textContent, /普通模式/);
  assert.match(cold.$("ov-feedback").textContent, /plugin_snapshot_limit/);
  assert.equal(host.count("snapshot.open"), 4);
});

test("仪表盘、项目总览、物料计划、交付和开票都使用所选读法，失败不发布半份数据", async t => {
  const host = largeWorkspace();
  const shell = withShell(t, {respond:host.respond}); await flush(8);
  const { $, click, navButton } = shell;
  togglePaging(shell);
  for (const [fault, problem] of [["short", /分页进度/], ["guard", /守卫/]]) {
    host.fault[fault] = true;
    click($("ov-refresh")); await flush(6);
    assert.match($("ov-feedback").textContent, problem);
    assert.equal($("ov-read-details").textContent, "");
    host.fault[fault] = false;
  }
  for (const section of ["dashboard", "planning", "delivery", "invoicing", "overview"]) {
    if (section === "overview") host.bump("materials");
    const start = host.calls.length;
    click(navButton(section)); await flush(10);
    const calls = host.calls.slice(start);
    const probes = calls.filter(c => c.method === "data.versions");
    const pages = calls.filter(c => c.method === "data.query");
    assert.equal(probes.length, 2, section);
    assert.deepEqual(probes[0].params.sources, probes[1].params.sources);
    assert.equal(pages.length, section === "overview" ? 2 : probes[0].params.sources.length + 1, section);
    assert.deepEqual(pages.filter(c => c.params.collection === "tbl_materials").map(c => c.params.cursor), [undefined, "200"]);
    assert.equal($("error").textContent, "", section);
  }
  assert.match($("ov-read-details").textContent, /完整读取 1 个来源，版本复用 39 个/);
  assert.equal(host.count("snapshot.open"), 1);
  assert.equal(host.count("dataset.open"), 0);
  assert.deepEqual(shell.pageErrors, []);
});

test("资料类别超限恢复后清除旧错误", async t => {
  const limited = largeWorkspace();
  const fresh = withShell(t, {respond:limited.respond}); await flush(6);
  fresh.click(fresh.navButton("projects")); await flush(5);
  selectValue(fresh, "entity-select", "materials"); await flush(5);
  assert.match(fresh.$("error").textContent, /plugin_snapshot_limit/);
  assert.equal(fresh.$("entity-select").value, "projects");
  togglePaging(fresh);
  selectValue(fresh, "entity-select", "materials"); await flush(6);
  assert.equal(fresh.$("record-count").textContent, "共 201 条");
  assert.equal(fresh.$("error").textContent, "");
  assert.deepEqual(fresh.pageErrors, []);
});

test("条款与资料联合读取时拒读单表只撤下该侧，原版本可核对后恢复输入", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host);
  const { $, click, type } = shell;
  togglePaging(shell);
  selectValue(shell, "entity-select", "packages"); await flush(6);
  click($("records-refresh")); await flush(6);
  await loadTermsHistory(shell);
  type($("field-code"), "在编包件");
  type($("terms-note"), "在编条款");
  Object.assign(host.fault, {method:"data.query", table:"tbl_terms_drafts"});
  click($("terms-refresh-options")); await flush(6);
  assert.equal($("terms-note").value, "在编条款");
  assert.equal($("terms-save").disabled, true);
  assert.equal($("terms-common-base").value, "");
  assert.equal($("field-code").value, "在编包件");
  assert.equal($("record-save").disabled, false);
  host.fault.method = "";
  click($("terms-refresh-options")); await flush(6);
  assert.equal($("terms-note").value, "在编条款");
  assert.equal($("terms-common-base").value, "600");
  assert.equal($("terms-save").disabled, false);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

async function openMaterialList(t, host, configure = true) {
  const shell = await openCatalog(t, host, configure);
  assert.ok(shell.$("material-list-open")?.hidden, "只在物料类别显示清单入口");
  selectValue(shell, "entity-select", "materials"); await flush(8);
  assert.equal(shell.$("material-list-open").hidden, false);
  shell.click(shell.$("material-list-open")); await flush(4);
  assert.equal(shell.doc.activeElement, shell.$("material-list-input"));
  return shell;
}

async function checkList(shell, text) {
  shell.type(shell.$("material-list-input"), text);
  shell.click(shell.$("material-list-check")); await flush(6);
}
const materialText = "物料编号\t物料名称\t规格图号\t计量单位\r\n\r\n0007\t合成零件\t\t米\r\n7\t部件 B\t图 1\t件\r\n";

test("物料清单在原文定位错误，核对失效和重做，一次预览保存后保留另一侧草稿", async t => {
  const host = catalogReadHost({submit:"applied"});
  host.rows.set("materials", [{id:"old", values:{code:"OLD", name:"原件"}}]);
  const shell = await openMaterialList(t, host), { $, click, type } = shell;
  const text = $("material-list-input");
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(6);
  type($("terms-note"), "暂不保存条款");
  await checkList(shell, materialText + "\r\n7\t同号\t\t米\r\nOLD\t已建\t\t件");
  assert.match($("material-list-summary").textContent, /3 行待修改/);
  assert.match($("material-list-issues").textContent, /第 4 行.*物料编号.*批内/);
  const old = [...$("material-list-issues").querySelectorAll("button")].find(btn => /第 7 行.*已建/.test(btn.textContent));
  assert.ok(old);
  click(old);
  assert.equal(shell.doc.activeElement, text);
  assert.equal(text.value.slice(text.selectionStart, text.selectionEnd), "OLD\t已建\t\t件");
  assert.equal($("material-list-save").disabled, true);
  await checkList(shell, materialText);
  assert.match($("material-list-summary").textContent, /表头.*空行.*2 行通过/);
  const table = id => [...$(id).querySelectorAll("tbody tr")].map(row => [...row.cells].map(c => c.textContent));
  const expected = [["3","0007","合成零件","未填写","米"],["4","7","部件 B","图 1","件"]];
  assert.deepEqual(table("material-list-table"), expected);
  await checkList(shell, "0007\t合成零件\t未填写\t米\n0008\t合成零件\t“未填写”（原文）\t米");
  assert.deepEqual(table("material-list-table").map(row => row[3]), ["“未填写”（原文）", "““未填写”（原文）”（原文）"]);
  type(text, text.value + "缺列");
  assert.equal($("material-list-save").disabled, true);
  assert.equal($("material-list-table").querySelector("tbody tr"), null);
  assert.deepEqual(host.writes(), []);
  await checkList(shell, materialText);
  click($("material-list-save")); await flush(12);
  assert.equal(text.disabled, true);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview"], $("error").textContent);
  assert.deepEqual(Array.from(host.writes()[0].params.plan.operations, op => op.values.code), ["0007","7"]);
  assert.equal(host.writes()[0].params.plan.operations[0].values.spec, null);
  click(shell.navButton("settings")); await flush(6);
  assert.deepEqual(table("pending-material-list"), expected);
  assert.equal($("transaction-effects").textContent.split("\n").length, 2);
  click($("transaction-submit")); await flush(12);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview","transaction.submit"]);
  assert.equal(host.getPending(), null);
  assert.equal($("pending-material-list").hidden, true);
  click(shell.navButton("projects")); await flush(6);
  assert.equal($("terms-note").value, "暂不保存条款");
  assert.equal($("terms-draft").value, "draft-synthetic");
  assert.equal(text.value, "");
  assert.equal($("record-save").disabled, false);
  assert.equal($("record-form").hidden, false);
  click(shell.navButton("delivery")); await flush();
  assert.equal($("leave").hidden, false);
  assert.deepEqual(shell.pageErrors, []);
});

test("单笔与清单互换、刷新、切换类别或记录及返回均保护原文，校验后可继续预览", async t => {
  const host = catalogReadHost();
  const shell = await openCatalog(t, host, false), { $, click, type } = shell;
  selectValue(shell, "entity-select", "materials"); await flush(6);
  type($("field-code"), "SINGLE");
  click($("material-list-open")); await flush();
  assert.equal($("leave").hidden, false);
  click($("leave-cancel")); assert.equal($("field-code").value, "SINGLE");
  click($("material-list-open")); click($("leave-confirm")); await flush(6);
  assert.equal(shell.doc.activeElement, $("material-list-input"));
  await checkList(shell, materialText);
  const text = $("material-list-input"), original = text.value;
  assert.equal($("material-list-save").disabled, true);
  click($("settings-shortcut")); await flush(6);
  click($("rules-configure")); await flush(10);
  click(shell.navButton("projects")); await flush(6);
  assert.equal(text.value, original);
  assert.equal($("material-list-save").disabled, false);
  for (const action of [() => click($("record-new")), () => click($("records-refresh")),
    () => click($("record-list").querySelector("button")), () => selectValue(shell, "entity-select", "projects"),
    () => click($("back")), () => click(shell.navButton("planning"))]) {
    action(); await flush();
    assert.equal($("leave").hidden, false);
    shell.key("Escape"); await flush();
    assert.equal(text.value, original);
    assert.equal($("entity-select").value, "materials");
    assert.equal($("material-list-save").disabled, false);
  }
  click($("record-new")); click($("leave-confirm")); await flush(8);
  assert.equal(text.value, "");
  assert.equal($("record-form").hidden, false);
  assert.equal($("record-save").disabled, false);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("材料拒读撤下核对结果，恢复后仍须重新核对。预览放弃保留原文", async t => {
  const host = catalogReadHost();
  const shell = await openMaterialList(t, host), { $, click } = shell;
  await checkList(shell, materialText);
  const text = $("material-list-input"), original = text.value;
  Object.assign(host.fault, {method:"data.query", table:"tbl_materials"});
  click($("material-list-save")); await flush(10);
  assert.deepEqual(host.writes(), []);
  assert.equal(text.disabled, true);
  assert.equal(text.value, original);
  assert.equal($("material-list-table").textContent, "");
  assert.equal($("record-list").textContent, "");
  host.fault.method = "";
  click($("terms-refresh-options")); await flush(10);
  assert.equal(text.disabled, false);
  assert.equal(text.value, original);
  assert.equal($("material-list-save").disabled, true);
  click($("material-list-check")); await flush(6);
  click($("material-list-save")); await flush(10);
  assert.equal(host.getPending().phase, "prepared");
  click(shell.navButton("settings")); await flush();
  click($("transaction-discard")); await flush(8);
  click(shell.navButton("projects")); await flush();
  assert.equal(text.value, original);
  assert.equal(text.disabled, false);
  assert.equal($("pending-material-list").textContent, "");
  assert.equal(host.getPending(), null);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview"]);
  assert.deepEqual(shell.pageErrors, []);
});

for (const cancelled of [true, false]) test("" + (cancelled ? "原生取消" : "提交时并发重号明确拒绝") + "后只保留原请求，未保存原文可修正", async t => {
  const host = catalogReadHost(cancelled ? {submit:"cancelled"} :
    {submitError:"保存期间出现同号物料", submitErrorCode:"transaction.unique_violation"});
  const shell = await openMaterialList(t, host), { $, click } = shell;
  await checkList(shell, materialText);
  const original = $("material-list-input").value;
  click($("material-list-save")); await flush(10);
  click(shell.navButton("settings")); await flush();
  click($("transaction-submit")); await flush(10);
  assert.equal(host.getPending().phase, "prepared");
  assert.equal($("transaction-submit").disabled, !cancelled);
  assert.equal($("pending-material-list").hidden, !cancelled);
  assert.equal($("transaction-discard").disabled, false);
  click($("transaction-discard")); await flush(8);
  click(shell.navButton("projects")); await flush();
  assert.equal($("material-list-input").value, original);
  assert.equal($("material-list-input").disabled, false);
  host.rows.get("materials").push({id:"newly-created", values:{code:"0007"}});
  host.bump("materials");
  click($("material-list-check")); await flush(8);
  assert.match($("material-list-issues").textContent, /第 3 行.*已建/);
  assert.equal($("material-list-save").disabled, true);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview","transaction.submit"]);
  assert.deepEqual(shell.pageErrors, []);
});

for (const saveList of [true,false]) test("" + (saveList ? "物料" : "条款") + "结果未知、回看历史被拒、原请求已应用后不把已存数据恢复为新草稿", async t => {
  const host = catalogReadHost();
  const shell = await openMaterialList(t, host), { $, click, type } = shell;
  selectValue(shell, "terms-draft", "draft-synthetic"); await flush(6);
  selectValue(shell, "terms-kind", "per_stage_basis");
  type($("terms-b4"), "881");
  type($("terms-note"), "核对条款");
  await checkList(shell, materialText);
  const text = $("material-list-input"), original = text.value;
  click($(saveList ? "material-list-save" : "terms-save")); await flush(10);
  click(shell.navButton("settings")); await flush();
  click($("transaction-submit")); await flush(10);
  assert.equal(host.getPending().phase, "submitted");
  assert.equal($("transaction-submit").disabled, true);
  assert.equal($("transaction-discard").disabled, true);
  assert.equal($("pending-material-list").textContent, "");
  click(shell.navButton("projects")); await flush();
  Object.assign(host.fault, {method:"data.query",table:"tbl_packages"});
  selectValue(shell, "terms-version", "standard_terms:history"); await flush(10);
  assert.match($("record-read-warning").textContent, /不可用/);
  assert.equal(text.value, original);
  assert.equal($("terms-note").value, "核对条款");
  host.markApplied();
  click(shell.navButton("settings")); await flush();
  click($("transaction-recover")); await flush(10);
  assert.equal(host.getPending(), null);
  assert.match($("error").textContent, /原请求已应用.*刷新失败/);
  assert.equal(host.calls.findLast(m => m.method === "transaction.status").params.requestId, "original-request");
  assert.equal($(saveList ? "material-list-save" : "terms-save").disabled, true);
  host.fault.method = "";
  click(shell.navButton("projects")); await flush();
  click($("terms-refresh-options")); await flush(10);
  assert.equal(text.value, saveList ? "" : original);
  assert.equal($("terms-note").value, saveList ? "核对条款" : "");
  if (saveList) {
    assert.equal($("terms-draft").value, "draft-synthetic");
    assert.equal($("terms-b4").value, "881");
    assert.equal($("record-form").hidden, false);
  } else assert.equal(text.disabled, false);
  click(shell.navButton("planning")); await flush();
  assert.equal($("leave").hidden, false);
  assert.deepEqual(host.writes().map(call => call.method), ["transaction.preview","transaction.submit"]);
  assert.deepEqual(shell.pageErrors, []);
});

test("单行清单冷开只能从同一请求刷新核对，核验期间和读取失败不展示旧计划", async t => {
  const host = catalogReadHost();
  const first = await openMaterialList(t, host);
  await checkList(first, "0007\t仅一件\t\t米");
  first.click(first.$("material-list-save")); await flush(10);
  assert.deepEqual(Object.keys(host.getPending()).sort(), ["phase","previewRevision","requestId"]);
  assert.ok(host.calls.filter(m => m.method === "storage.set").every(m => !JSON.stringify(m.params).includes("仅一件")));
  let hold = false, release;
  const cold = withShell(t, {respond: message => {
    if (hold && message.method === "transaction.status")
      return new Promise(resolve => { release = () => resolve(host.respond(message)); });
    return host.respond(message);
  }});
  const { $, click } = cold;
  await flush(8);
  click(cold.navButton("settings")); await flush(6);
  click($("rules-configure")); await flush(10);
  assert.equal($("material-list-input").value, "");
  assert.equal($("transaction-submit").disabled, true);
  click($("transaction-refresh")); await flush(10);
  assert.equal($("transaction-submit").disabled, false, $("error").textContent);
  assert.match($("pending-material-list").textContent, /0007仅一件未填写米/);
  hold = true;
  click($("transaction-refresh")); await flush();
  assert.equal($("pending-material-list").textContent, "");
  assert.equal($("transaction-summary").textContent, "");
  assert.equal($("transaction-effects").textContent, "");
  assert.equal($("transaction-submit").disabled, true);
  Object.assign(host.fault, {method:"data.query",table:"tbl_projects"});
  release(); await flush(10);
  assert.equal($("pending-material-list").textContent, "");
  assert.equal($("transaction-submit").disabled, true);
  assert.equal(host.getPending().requestId, "original-request");
  assert.deepEqual(host.writes().map(m => [m.method,m.params.requestId]), [
    ["transaction.preview",undefined],["transaction.preview","original-request"],
  ]);
  assert.deepEqual(cold.pageErrors, []);
});

function specificationMaterials() {
  const material = (id, code, spec, unit = "件") => lookupRow(id, { code, name: "定位组件", spec, unit });
  return [
    ...Array.from({ length: 120 }, (_, index) => {
      const drawing = 120 - index;
      const code = drawing === 87 ? "A-0008" : "Z-" + String(index + 1).padStart(4, "0");
      return material("drawing-" + drawing, code, "QA-DWG-" + String(drawing).padStart(3, "0"));
    }),
    material("drawing-repeat", "QA-重复", "定位图号-QA-DWG-087-" + "长" + "UNBROKEN".repeat(12), "米"),
    material("drawing-blank", "000012", null, "套"),
  ];
}

async function openSpecificationEntry(shell, entry) {
  const section = ["requests", "actual"].includes(entry) ? "invoicing" : entry;
  shell.click(shell.navButton(section));
  await flush(8);
  if (entry === "projects") {
    selectValue(shell, "entity-select", "materials");
    await flush(8);
  } else if (entry === "planning") {
    selectValue(shell, "planning-view", "source");
    selectValue(shell, "planning-package", "pkg1");
  } else if (entry === "delivery") {
    selectValue(shell, "delivery-view", "editor");
    selectValue(shell, "delivery-package", "pkg1");
  } else {
    if (entry === "actual") selectValue(shell, "invoice-view", "actual");
    shell.click(shell.$("invoice-new"));
  }
}

for (const [entry, pickerId] of [["projects", "record"], ["planning", "source-material"],
  ["delivery", "line-material"], ["requests", "invoice-line-material"], ["actual", "invoice-line-material"]]) {
  test("真实应用壳按图号找同名物料、保留候选身份 " + entry, async t => {
    const { shell, host } = await lookupShell(t);
    host.rows.get("materials").push(...specificationMaterials(),
      lookupRow("double-space", { code: "SP  A", name: "空格样例", spec: "图甲", unit: "件" }),
      lookupRow("literal-space", { code: "SP␠␠A", name: "空格样例", spec: "图甲", unit: "件" }),
      lookupRow("single-space", { code: "SP A", name: "空格样例", spec: "图甲", unit: "件" }));
    host.rows.get("agreements")[0].values.customer = "pty1";
    host.rows.set("customer_material_codes", [lookupRow("drawing-code-87", { material: "drawing-87", party: "pty1", agreement: "agr1", code: "QA-CUSTOMER-87" })]);
    shell.click(shell.$("rules-configure"));
    await flush(8);
    await openSpecificationEntry(shell, entry);
    const search = shell.$(pickerId + "-search");
    assert.ok(search, "应有图号筛选框");
    const catalog = entry === "projects", select = catalog ? null : shell.$(pickerId);
    const candidates = () => catalog
      ? [...shell.$("record-list").querySelectorAll("button")].map(button => [button.dataset.record, button.textContent])
      : [...select.options].filter(option => option.value).map(option => [option.value, option.textContent]);
    const selected = () => catalog
      ? shell.$("record-list").querySelector('[aria-current="true"]')?.dataset.record
      : select.value;
    const start = host.calls.length;
    const docWindow = shell.doc.defaultView;
    shell.type(search, "空格样例");
    assert.deepEqual(new Set(candidates().map(([, label]) => label.split(" · ")[0])), new Set(["SP A", "SP␠␠A", "SP\\␠\\␠A"]));
    shell.type(search, "SP  A");
    assert.deepEqual(candidates().map(([id]) => id), ["double-space"]);
    assert.match(candidates()[0][1], /SP␠␠A/);
    shell.type(search, "定位组件");
    assert.equal(candidates().length, catalog ? 50 : 122);
    shell.type(search, "qa-dwg-087");
    assert.deepEqual(candidates().map(([id]) => id), ["drawing-87", "drawing-repeat"]);
    assert.match(candidates()[0][1], /A-0008.*定位组件.*QA-DWG-087.*件/);
    assert.match(candidates()[1][1], /QA-重复.*定位组件.*定位图号-QA-DWG-087-长.*米/);
    assert.equal(selected(), catalog ? undefined : "");
    for (const ctrlKey of [false, true]) {
      const key = new docWindow.KeyboardEvent("keydown", { key: "Enter", ctrlKey, bubbles: true, cancelable: true });
      assert.equal(search.dispatchEvent(key), false, "回车及预览快捷键仅留在筛选框");
    }
    assert.equal(selected(), catalog ? undefined : "");
    shell.type(search, "000012");
    assert.deepEqual(candidates().map(([id]) => id), ["drawing-blank"]);
    assert.match(candidates()[0][1], /000012.*无规格.*套/);
    search.dispatchEvent(new docWindow.CompositionEvent("compositionstart", { bubbles: true }));
    shell.type(search, "定");
    assert.deepEqual(candidates().map(([id]) => id), ["drawing-blank"]);
    search.value = "定位图号";
    search.dispatchEvent(new docWindow.CompositionEvent("compositionend", { bubbles: true }));
    assert.deepEqual(candidates().map(([id]) => id), ["drawing-repeat"]);
    shell.type(search, "qa-dwg-087");
    if (catalog) {
      shell.click(shell.$("record-list").querySelector('[data-record="drawing-87"]'));
      assert.equal(shell.$("field-spec").value, "QA-DWG-087");
      assert.equal(shell.$("field-unit").value, "件");
      await flush();
      assert.equal(search.disabled, false, "等待资料选择完成后才能继续筛选");
    } else {
      selectValue(shell, pickerId, "drawing-87");
    }
    shell.type(search, "没有这个物料");
    assert.match(shell.$(catalog ? "record-count" : pickerId + "-matches").textContent, /没有匹配.*当前所选物料不匹配筛选/);
    if (catalog) {
      assert.equal(shell.$("field-code").value, "A-0008");
      assert.equal(candidates().length, 0);
      shell.type(search, "");
    } else {
      assert.deepEqual(candidates().map(([id]) => id), ["drawing-87"]);
      assert.equal(select.value, "drawing-87");
      shell.click(shell.$(pickerId + "-clear"));
      assert.equal(search.value, "");
      assert.equal(select.value, "drawing-87");
      assert.equal(shell.doc.activeElement, search);
    }
    assert.equal(host.calls.length, start);

    if (catalog) {
      shell.type(shell.$("field-spec"), "手工输入的新图号");
      shell.type(search, "定位组件");
      shell.click([...shell.$("record-pages").querySelectorAll("button")].find(button => button.textContent === "下一页"));
      assert.match(shell.$("record-pages").textContent, /51–100 \/ 122/);
      assert.equal(shell.$("field-spec").value, "手工输入的新图号");
      assert.equal(host.calls.length, start);
      return;
    }

    const quantityId = entry === "planning" ? "source-quantity" : entry === "delivery" ? "line-quantity" : "invoice-line-quantity";
    const prefix = entry === "delivery" ? "line-" : "invoice-line-";
    if (entry === "planning") {
      shell.type(shell.$("source-code"), "QA-DWG-SOURCE");
      shell.type(shell.$("source-note"), "合成依据");
      selectValue(shell, "source-currency", "CNY");
    } else {
      shell.type(shell.$(prefix + "price"), "10.2215");
      shell.type(shell.$(prefix + "rate"), "0");
    }
    if (entry === "delivery") {
      shell.type(shell.$("document-no"), "QA-DWG-DELIVERY");
      shell.type(shell.$("document-date"), "2026-02-04");
    }
    if (entry === "requests" || entry === "actual") {
      shell.type(shell.$("invoice-number"), entry === "actual" ? "QA-DWG-PAPER" : "QA-DWG-REQUEST");
      shell.type(shell.$("invoice-date"), "2026-02-04");
      if (entry === "actual") {
        shell.type(shell.$("invoice-line-name"), "合成票面名称");
        shell.type(shell.$("invoice-line-spec"), "合成票面规格");
        shell.type(shell.$("invoice-line-unit"), "组");
        shell.type(shell.$("invoice-line-net"), "20.44");
        shell.type(shell.$("invoice-line-tax-amount"), "0.00");
        shell.type(shell.$("invoice-line-gross"), "20.44");
      } else {
        selectValue(shell, "invoice-agreement", "agr1");
      }
    }
    shell.type(shell.$(quantityId), "2");
    shell.type(search, "定位图号");
    selectValue(shell, pickerId, "drawing-repeat");
    assert.equal(select.value, "drawing-repeat");
    if (entry === "planning") assert.equal(shell.$("source-unit").textContent, "米");
    if (entry === "requests") assert.equal(shell.$("invoice-line-unit").value, "米");
    shell.type(search, "A-0008");
    selectValue(shell, pickerId, "drawing-87");
    if (entry === "planning") assert.equal(shell.$("source-unit").textContent, "件");
    if (entry === "requests") {
      assert.equal(shell.$("invoice-line-customer").value, "QA-CUSTOMER-87");
      shell.type(shell.$("invoice-line-customer"), "QA-MANUAL-87");
    }
    shell.type(search, "空匹配");
    assert.equal(shell.$(quantityId).value, "2");
    if (entry !== "planning") assert.equal(shell.$(prefix + "price").value, "10.2215");
    if (entry === "requests") assert.equal(shell.$("invoice-line-customer").value, "QA-MANUAL-87");
    if (entry === "actual") {
      assert.equal(shell.$("invoice-line-name").value, "合成票面名称");
      assert.equal(shell.$("invoice-line-spec").value, "合成票面规格");
      assert.equal(shell.$("invoice-line-unit").value, "组");
    }
    assert.equal(host.calls.length, start, "只有明确预览才访问宿主");

    const [add, save, entity] = {
      planning: [null, "source-confirm", "obligations"],
      delivery: ["line-add", "delivery-save-draft", "delivery_lines"],
      requests: ["invoice-line-add", "invoice-save-draft", "invoice_request_lines"],
      actual: ["invoice-line-add", "invoice-save", "actual_invoice_lines"],
    }[entry];
    if (add) shell.click(shell.$(add));
    if (entry === "requests") {
      shell.type(search, "定位图号");
      selectValue(shell, pickerId, "drawing-repeat");
      shell.type(shell.$(quantityId), "3");
      shell.type(shell.$("invoice-line-customer"), "QA-SECOND");
      shell.click(shell.$(add));
      shell.click(shell.doc.querySelector("#invoice-edit-lines tr:first-child button"));
      assert.equal(select.value, "drawing-87", "编辑旧行可恢复当前筛选外的原物料 ID");
      assert.equal(shell.$("invoice-line-customer").value, "QA-MANUAL-87");
      assert.equal(shell.$(quantityId).value, "2");
      assert.match(shell.$(pickerId + "-matches").textContent, /当前所选物料不匹配筛选/);
    }
    shell.click(shell.$(save));
    await flush(8);
    assert.equal(host.getPending()?.phase, "prepared", shell.$(entry === "planning" ? "planning-feedback" : entry === "delivery" ? "delivery-feedback" : "invoice-feedback").textContent || shell.$("error").textContent);
    const row = host.calls.findLast(call => call.method === "transaction.preview").params.plan.operations.find(op => op.entity === entity).values;
    assert.equal(row.material, "drawing-87");
    assert.equal(Number(row.quantity), 2);
    if (entry !== "planning") assert.equal(row.unit_price, "10.2215");
    if (entry === "planning" || entry === "delivery") assert.equal(row.unit, "件");
    if (entry === "requests") {
      assert.equal(row.customer_material_code, "QA-MANUAL-87");
      assert.equal(row.material_name, "定位组件");
      assert.equal(row.material_unit, "件");
    }
    if (entry === "actual") {
      assert.deepEqual([row.face_name, row.face_spec, row.face_unit, row.net_amount, row.tax_amount, row.gross_amount],
        ["合成票面名称", "合成票面规格", "组", "2044", "0", "2044"]);
    }
    assert.deepEqual(shell.pageErrors, []);
  });
}


for (const [entry, pickerId] of [["projects", "record"], ["planning", "source-material"],
  ["delivery", "line-material"], ["requests", "invoice-line-material"]]) {
  test("刷新和拒读后不展示失效图号，恢复后仅用新资料 " + entry, async t => {
    let denied = false;
    const { shell, host } = await lookupShell(t, { intercept: message => {
      if (denied && message.method === "data.versions" && message.params.sources.some(source => source.collection === "tbl_materials"))
        return { error: { code: "plugin_read_denied", message: "合成物料拒读" } };
    } });
    const materials = host.rows.get("materials");
    materials.push(...specificationMaterials());
    shell.click(shell.$("rules-configure"));
    await flush(8);
    await openSpecificationEntry(shell, entry);
    const search = shell.$(pickerId + "-search"), catalog = entry === "projects";
    const choices = () => catalog ? shell.$("record-list") : shell.$(pickerId);
    shell.type(search, "QA-DWG-087");
    assert.match(choices().textContent, /A-0008/);
    assert.match(choices().textContent, /QA-重复/);
    shell.click(shell.navButton("settings"));
    await flush(8);
    if (entry === "requests") {
      assert.equal(shell.$("leave").hidden, false, "原有新建申请草稿仍需明确放弃");
      shell.click(shell.$("leave-confirm"));
      await flush(8);
    } else {
      assert.equal(shell.$("leave").hidden, true, "筛选本身没有打开离开确认");
    }

    denied = true;
    await openSpecificationEntry(shell, entry);
    assert.match(shell.$("error").textContent, /合成物料拒读/);
    assert.doesNotMatch(choices().textContent, /A-0008|QA-重复|QA-DWG-087/);
    shell.type(search, "定位");
    assert.doesNotMatch(choices().textContent, /定位组件/);

    materials.splice(materials.findIndex(row => row.id === "drawing-repeat"), 1);
    Object.assign(materials.find(row => row.id === "drawing-87").values, { code: "A-0600", spec: "QA-DWG-改号", unit: "箱" });
    host.bump("materials");
    denied = false;
    shell.click(shell.navButton("settings"));
    await flush(8);
    await openSpecificationEntry(shell, entry);
    shell.type(search, "QA-DWG-087");
    assert.doesNotMatch(choices().textContent, /A-0008|QA-重复|QA-DWG-087/);
    shell.type(search, "QA-DWG-改号");
    assert.match(choices().textContent, /A-0600.*QA-DWG-改号.*箱/);
    assert.equal(catalog ? choices().querySelector("button").dataset.record : choices().options[1].value, "drawing-87");
    assert.equal(host.calls.some(call => /^transaction\.(preview|submit)$/.test(call.method)), false);
    assert.deepEqual(shell.pageErrors, []);
  });
}

function dossierFixture(options) {
  const host = catalogReadHost(options);
  host.rows.set("projects", Array.from({length:6}, (_, index) => ({
    id:`dossier-${index}`, values:{code:`P-SYN-00${index}`, name:"合成同名项目"},
  })));
  host.rows.set("packages", Array.from({length:120}, (_, index) => ({
    id:`dossier-package-${index}`,
    values:{code:`K-${String(index).padStart(3,"0")}`, name:"合成安装件", project:`dossier-${index % 6}`},
  })));
  host.rows.set("terms_drafts", []);
  host.rows.set("standard_terms", []);
  host.rows.set("standard_stages", []);
  return host;
}

const dossierRows = shell => [...shell.$("record-list").querySelectorAll("button")];
async function openDossier(shell, index) {
  shell.type(shell.$("record-search"), `P-SYN-00${index}`);
  const [project] = dossierRows(shell);
  assert.equal(project?.dataset.record, `dossier-${index}`);
  shell.click(project);
  await flush(6);
  shell.click(shell.$("project-packages"));
  await flush(14);
}

test("项目范围内查看、查询、分页、取消、返回与显式查看全部包件", async t => {
  const host = dossierFixture();
  const shell = await openCatalog(t, host);
  shell.type(shell.$("terms-note"), "独立条款备注");
  shell.type(shell.$("record-search"), "P-SYN-003");
  shell.click(dossierRows(shell)[0]); await flush(6);
  shell.type(shell.$("field-name"), "未提交项目修改");
  shell.click(shell.$("project-packages"));
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-cancel"));
  assert.equal(shell.$("field-name").value, "未提交项目修改");
  assert.equal(shell.doc.activeElement.id, "project-packages");
  shell.click(shell.$("project-packages"));
  shell.click(shell.$("leave-confirm")); await flush(14);
  assert.match(shell.$("package-scope").textContent, /P-SYN-003.*合成同名项目/);
  assert.match(shell.$("record-count").textContent, /匹配 20 条.*所属 20 条.*全部 120 条/);
  assert.equal(shell.doc.activeElement.id, "record-search");
  assert.equal(shell.$("record-form").hidden, true);
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("record-read-warning").hidden, true, "已读到包件清单，等待选择无需提示刷新");
  assert.equal(shell.$("record-new").textContent, "新建包件");
  const firstPage = dossierRows(shell);
  assert.ok(firstPage.length > 0 && firstPage.length < 20);
  assert.ok(firstPage.every(row => Number(row.dataset.record.split("-").at(-1)) % 6 === 3));
  const reads = host.calls.filter(call => call.method === "data.query").length;
  shell.click(shell.$("record-pages").querySelector("button:last-child"));
  assert.equal(dossierRows(shell).length + firstPage.length, 20);
  assert.ok(dossierRows(shell).every(row => Number(row.dataset.record.split("-").at(-1)) % 6 === 3));
  shell.type(shell.$("record-search"), "K-004");
  assert.match(shell.$("record-count").textContent, /匹配 0 条.*所属 20 条.*全部 120 条/);
  assert.equal(dossierRows(shell).length, 0);
  shell.click(shell.$("record-search-clear"));
  assert.equal(shell.$("record-search").value, "");
  assert.equal(dossierRows(shell).length, firstPage.length);
  assert.equal(host.calls.filter(call => call.method === "data.query").length, reads);
  shell.click(firstPage[0]); await flush(6);
  assert.equal(shell.$("record-form").hidden, true, "脱离列表的旧按钮不可打开编辑器");
  shell.click(shell.$("record-new")); await flush(12);
  assert.equal(shell.doc.activeElement.id, "field-code");
  assert.equal(shell.$("field-project").value, "dossier-3");
  assert.match(shell.$("field-project").textContent, /P-SYN-003.*合成同名项目/);
  shell.type(shell.$("field-code"), "DRAFT-PKG");
  shell.click(shell.$("record-cancel"));
  assert.equal(shell.$("leave").hidden, false);
  shell.click(shell.$("leave-confirm")); await flush(6);
  assert.equal(shell.$("record-form").hidden, true);
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("record-read-warning").hidden, true);
  assert.equal(shell.doc.activeElement.id, "record-new");
  shell.click(shell.$("package-return-project")); await flush(12);
  assert.equal(shell.$("record-heading").textContent, "查看 / 编辑项目");
  assert.equal(shell.$("record-selection").textContent, "P-SYN-003 · 合成同名项目");
  assert.equal(shell.$("record-search").value, "P-SYN-003");
  assert.equal(shell.doc.activeElement.id, "project-packages");
  await openDossier(shell, 4);
  shell.click(shell.$("record-new")); await flush(12);
  assert.equal(shell.$("field-code").value, "");
  assert.equal(shell.$("field-project").value, "dossier-4");
  shell.click(shell.$("package-show-all")); await flush(12);
  assert.equal(shell.$("package-scope").hidden, true);
  assert.equal(shell.$("field-project").value, "");
  assert.equal(shell.$("field-project").options.length, 7);
  assert.match(shell.$("record-count").textContent, /共 120 条/);
  assert.equal(shell.$("terms-note").value, "独立条款备注");
  assert.ok(host.calls.filter(call => call.method === "data.query").every(call => !call.params.ids), "目录按表批量读取");
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("零包件可新建，原请求保留明确项目，核验 applied 后范围内可回看", async t => {
  const host = dossierFixture({newIds:{packages:{record:"new-dossier-package"}}});
  host.rows.set("packages", host.rows.get("packages").filter(row => row.values.project !== "dossier-5"));
  const shell = await openCatalog(t, host);
  await openDossier(shell, 5);
  assert.match(shell.$("record-count").textContent, /匹配 0 条.*所属 0 条.*全部 100 条/);
  shell.click(shell.$("record-new")); await flush(12);
  shell.type(shell.$("field-code"), "K-NEW");
  shell.type(shell.$("field-name"), "新增合成安装件");
  shell.click(shell.$("record-save")); await flush(12);
  const preview = host.writes()[0];
  assert.equal(preview.method, "transaction.preview");
  assert.equal(preview.params.plan.operations[0].values.project, "dossier-5");
  shell.click(shell.$("settings-shortcut")); await flush(8);
  shell.click(shell.$("transaction-submit")); await flush(12);
  assert.match(shell.$("status").textContent, /原请求|回执/);
  assert.equal(host.getPending().phase, "submitted");
  const reopened = await openCatalog(t, host, false);
  assert.equal(reopened.$("package-scope").hidden, true, "冷开不保存本会话项目范围");
  assert.equal(reopened.$("record-new").disabled, true);
  host.rows.get("packages").push({id:"new-dossier-package", values:preview.params.plan.operations[0].values});
  host.bump("packages");
  host.markApplied();
  shell.click(shell.$("transaction-recover")); await flush(14);
  assert.match(shell.$("status").textContent, /原请求已应用/);
  assert.equal(host.writes().filter(call => call.method === "transaction.submit").length, 1);
  shell.click(shell.navButton("projects")); await flush(6);
  assert.match(shell.$("record-count").textContent, /匹配 1 条.*所属 1 条.*全部 101 条/);
  assert.deepEqual(dossierRows(shell).map(row => row.dataset.record), ["new-dossier-package"]);
  assert.match(shell.$("record-selection").textContent, /K-NEW/);
  assert.deepEqual(shell.pageErrors, []);
  assert.deepEqual(reopened.pageErrors, []);
});

for (const [scenario, failure] of [
  ["拒读", {method:"data.query", table:"tbl_projects"}],
  ["重读超时", {method:"data.query", table:"tbl_packages", code:"plugin_timeout"}],
]) test("" + scenario + " 撤下项目与旧列表，仅保留手填内容", async t => {
  const host = dossierFixture();
  const shell = await openCatalog(t, host);
  shell.type(shell.$("terms-note"), "独立的条款输入");
  await openDossier(shell, 3);
  const previousRow = dossierRows(shell)[0];
  const previousPage = shell.$("record-pages").querySelector("button:last-child");
  const previousReturn = shell.$("package-return-project");
  shell.click(shell.$("record-new")); await flush(12);
  shell.type(shell.$("field-code"), "待核对的包件编码");
  Object.assign(host.fault, failure);
  shell.click(shell.$("record-save")); await flush(14);
  assert.match(shell.$("error").textContent, /合成来源/);
  assert.equal(shell.$("package-scope").hidden, true);
  assert.equal(shell.$("field-project").value, "");
  assert.equal(shell.$("field-code").value, "待核对的包件编码");
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("record-read-warning").hidden, false);
  assert.match(shell.$("record-read-warning").textContent, /不可用|无法核验/);
  shell.click(previousRow);
  shell.click(previousPage);
  shell.click(previousReturn);
  assert.equal(dossierRows(shell).length, 0);
  assert.deepEqual(host.writes(), []);
  host.fault.method = "";
  shell.click(shell.$("terms-refresh-options")); await flush(14);
  assert.equal(shell.$("package-scope").hidden, true);
  assert.equal(shell.$("field-project").value, "", "恢复权限也不能恢复隐含的项目选择");
  assert.equal(shell.$("field-code").value, "待核对的包件编码");
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("terms-note").value, "独立的条款输入");
  selectValue(shell, "entity-select", "projects");
  shell.click(shell.$("leave-confirm")); await flush(14);
  await openDossier(shell, 4);
  shell.click(shell.$("record-new")); await flush(12);
  assert.equal(shell.$("field-code").value, "");
  assert.equal(shell.$("field-project").value, "dossier-4");
  assert.deepEqual(shell.pageErrors, []);
});

for (const change of ["改号", "删除"]) test("项目" + change + "后不能用旧项目详情进入范围", async t => {
  const host = dossierFixture();
  const shell = await openCatalog(t, host);
  shell.type(shell.$("record-search"), "P-SYN-003");
  shell.click(dossierRows(shell)[0]); await flush(6);
  const prior = shell.$("project-packages");
  if (change === "删除") host.rows.set("projects", host.rows.get("projects").filter(row => row.id !== "dossier-3"));
  else host.rows.get("projects")[3].values.code = "PROJECT-RENAMED";
  host.bump("projects");
  shell.click(prior); await flush(14);
  assert.match(shell.$("error").textContent, /当前项目已删除、改号或变更/);
  assert.equal(shell.$("package-scope").hidden, true);
  shell.click(prior); await flush(6);
  assert.equal(shell.$("project-packages"), null);
  assert.equal(shell.$("record-new").disabled, true);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("包件外部改属后，分页旧行不能编辑，主动进入全部包件可按真实项目编辑", async t => {
  const host = dossierFixture();
  const shell = await openCatalog(t, host);
  await openDossier(shell, 3);
  const oldPage = shell.$("record-pages").querySelector("button:last-child");
  shell.click(oldPage);
  const target = dossierRows(shell)[0];
  const moved = host.rows.get("packages").find(row => row.id === target.dataset.record);
  moved.values.project = "dossier-4";
  host.bump("packages");
  shell.click(target); await flush(14);
  assert.match(shell.$("error").textContent, /包件已变更、删除或转到其他项目/);
  assert.equal(shell.$("package-scope").hidden, true);
  assert.equal(dossierRows(shell).length, 0);
  shell.click(oldPage); shell.click(target);
  assert.equal(dossierRows(shell).length, 0);
  shell.click(shell.$("records-refresh")); await flush(14);
  shell.type(shell.$("record-search"), moved.values.code);
  shell.click(dossierRows(shell)[0]); await flush(8);
  assert.equal(shell.$("field-project").value, "dossier-4");
  assert.equal(shell.$("field-project").disabled, false);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("批量重读的迟到结果遇到项目变化，旧分页和等待期间的切换不能恢复之前的项目", async t => {
  const host = dossierFixture();
  const respond = host.respond;
  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  let delay = false;
  host.respond = message => {
    const reply = respond(message);
    if (delay && message.method === "data.query" && message.params.collection === "tbl_projects") {
      delay = false;
      captured.resolve();
      return release.promise.then(() => reply);
    }
    return reply;
  };
  t.after(() => release.resolve());
  const shell = await openCatalog(t, host);
  await openDossier(shell, 3);
  const previousPage = shell.$("record-pages").querySelector("button:last-child");
  const previousAll = shell.$("package-show-all");
  selectValue(shell, "terms-package", "dossier-package-3");
  shell.type(shell.$("terms-note"), "迟到时保留的条款备注");
  delay = true;
  shell.click(shell.$("record-new"));
  await captured.promise;
  assert.equal(previousAll.disabled, true);
  selectValue(shell, "entity-select", "projects");
  shell.click(previousAll);
  host.rows.get("projects")[3].values.name = "已更名的项目";
  host.bump("projects");
  release.resolve(); await flush(14);
  assert.match(shell.$("error").textContent, /读取期间来源已变化/);
  assert.equal(shell.$("package-scope").hidden, true);
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("terms-package").value, "");
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(shell.$("terms-note").value, "迟到时保留的条款备注");
  shell.click(previousAll);
  shell.click(previousPage);
  assert.equal(dossierRows(shell).length, 0);
  selectValue(shell, "entity-select", "projects"); await flush(14);
  await openDossier(shell, 4);
  shell.click(shell.$("record-new")); await flush(14);
  assert.equal(shell.$("field-project").value, "dossier-4");
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

for (const when of ["刷新前", "刷新中", "提交前"]) test("包件预览核对暂时失败后仍按原项目拦截改号：" + when, async t => {
  const host = dossierFixture();
  const rename = () => {
    host.rows.get("projects")[3].values.code = "PROJECT-RENAMED";
    host.bump("projects");
  };
  const respond = host.respond;
  host.respond = message => {
    if (when === "刷新中" && message.method === "transaction.status") rename();
    if (message.method === "transaction.preview" && !message.params.refresh)
      Object.assign(host.fault, {method:"data.query", table:"tbl_projects", code:"plugin_request_failed"});
    return respond(message);
  };
  const shell = await openCatalog(t, host);
  await openDossier(shell, 3);
  shell.click(shell.$("record-new")); await flush(14);
  shell.type(shell.$("field-code"), "K-RETRY");
  shell.click(shell.$("record-save")); await flush(14);
  assert.match(shell.$("error").textContent, /原请求的资料核对未通过/);
  const pending = host.getPending();
  assert.equal(pending.phase, "prepared");
  assert.equal(shell.$("transaction-project").hidden, true);
  delete host.fault.method;
  shell.click(shell.$("settings-shortcut")); await flush(8);
  assert.equal(shell.$("transaction-submit").disabled, true);
  if (when === "提交前") {
    shell.click(shell.$("transaction-refresh")); await flush(14);
    assert.equal(shell.$("transaction-submit").disabled, false, shell.$("error").textContent);
    assert.match(shell.$("transaction-project").textContent, /P-SYN-003.*合成同名项目/);
  }
  if (when !== "刷新中") rename();
  shell.click(shell.$(when === "提交前" ? "transaction-submit" : "transaction-refresh")); await flush(14);
  assert.match(shell.$("error").textContent, /当前项目已删除、改号或变更/);
  assert.equal(host.getPending().requestId, pending.requestId);
  assert.equal(shell.$("transaction-project").hidden, true);
  assert.equal(shell.$("transaction-submit").disabled, true);
  assert.equal(host.writes().length, when === "刷新前" ? 1 : 2);
  assert.deepEqual(shell.pageErrors, []);
});

test("预览后原项目改号，确认前停留在原请求核验，放弃后不恢复所属项目", async t => {
  const host = dossierFixture();
  const shell = await openCatalog(t, host);
  await openDossier(shell, 3);
  shell.click(shell.$("record-new")); await flush(14);
  const code = shell.$("field-code");
  shell.type(code, "K-NEW");
  code.dispatchEvent(new shell.doc.defaultView.KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}));
  await flush(14);
  assert.equal(host.writes()[0].params.plan.operations[0].values.project, "dossier-3");
  shell.click(shell.$("settings-shortcut")); await flush(8);
  assert.match(shell.$("transaction-project").textContent, /P-SYN-003.*合成同名项目/);
  host.rows.get("projects")[3].values.code = "PROJECT-RENAMED";
  host.bump("projects");
  shell.click(shell.$("transaction-submit")); await flush(14);
  assert.match(shell.$("error").textContent, /当前项目已删除、改号或变更/);
  assert.equal(shell.$("transaction-project").hidden, true);
  assert.equal(host.getPending().phase, "prepared");
  assert.equal(host.writes().length, 1);
  shell.click(shell.$("transaction-recover")); await flush(14);
  assert.match(shell.$("status").textContent, /prepared/);
  shell.click(shell.$("transaction-discard")); await flush(14);
  assert.equal(host.getPending(), null);
  shell.click(shell.navButton("projects")); await flush(6);
  assert.equal(shell.$("package-scope").hidden, true);
  assert.equal(shell.$("field-project").value, "");
  assert.equal(shell.$("field-code").value, "K-NEW");
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(host.writes().length, 1);
  assert.deepEqual(shell.pageErrors, []);
});

test("已有包件可显式改属，预览前发现新项目改号就保留手填内容并阻断", async t => {
  const host = dossierFixture();
  const shell = await openCatalog(t, host);
  await openDossier(shell, 3);
  shell.click(dossierRows(shell)[0]); await flush(14);
  assert.equal(shell.$("field-project").disabled, false);
  selectValue(shell, "field-project", "dossier-4");
  shell.type(shell.$("field-name"), "待核对的包件名称");
  host.rows.get("projects")[4].values.code = "DESTINATION-RENAMED";
  host.bump("projects");
  shell.click(shell.$("record-save")); await flush(14);
  assert.match(shell.$("error").textContent, /改选的项目已删除、改号或变更/);
  assert.equal(shell.$("field-name").value, "待核对的包件名称");
  assert.equal(shell.$("field-project").value, "");
  assert.equal(host.rows.get("packages")[3].values.project, "dossier-3");
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

test("换资料类别因条款的共同来源变更而失败，保留原文并解除包件范围", async t => {
  const host = dossierFixture();
  const shell = await openCatalog(t, host);
  shell.type(shell.$("terms-note"), "未提交的条款备注");
  await openDossier(shell, 3);
  shell.click(shell.$("record-new")); await flush(14);
  shell.type(shell.$("field-name"), "未提交的包件名称");
  host.rows.get("agreements")[0].values.code = "EXTERNAL-AGR";
  host.bump("agreements");
  selectValue(shell, "entity-select", "agreements");
  shell.click(shell.$("leave-confirm")); await flush(14);
  assert.match(shell.$("error").textContent, /条款资料已变化，输入已保留/);
  assert.equal(shell.$("package-scope").hidden, true);
  assert.equal(shell.$("field-name").value, "未提交的包件名称");
  assert.equal(shell.$("field-project").value, "");
  assert.equal(shell.$("terms-note").value, "未提交的条款备注");
  assert.equal(shell.$("record-save").disabled, true);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});

for (const entry of ["project-packages", "package-show-all", "package-return-project", "record-new", "existing"]) {
  for (const dirty of [false, true]) test(`F1 编号互换后 ${entry} 同步条款候选 ${dirty ? "保留手填输入" : "更新未编辑候选"}`, async t => {
    const host = dossierFixture();
    const shell = await openCatalog(t, host);
    if (entry === "project-packages") {
      shell.type(shell.$("record-search"), "P-SYN-003");
      shell.click(dossierRows(shell)[0]); await flush(8);
    } else await openDossier(shell, 3);
    if (dirty) {
      selectValue(shell, "terms-package", "dossier-package-3");
      shell.type(shell.$("terms-note"), "按原编号选择时输入的条款备注");
    }
    const [old, next] = [host.rows.get("packages")[3], host.rows.get("packages")[9]];
    [old.values.code, next.values.code] = [next.values.code, old.values.code];
    host.bump("packages");
    shell.click(entry === "existing" ? dossierRows(shell)[0] : shell.$(entry));
    await flush(14);
    const current = [...shell.$("terms-package").options].find(option => option.textContent.startsWith("K-003"));
    assert.equal(current?.value, "dossier-package-9");
    if (dirty) {
      assert.equal(shell.$("terms-package").value, "");
      assert.equal(shell.$("terms-save").disabled, true);
      assert.equal(shell.$("terms-note").value, "按原编号选择时输入的条款备注");
      assert.match(shell.$("terms-conflict").textContent, /重新选择/);
    } else {
      selectValue(shell, "terms-package", current.value);
      shell.click(shell.$("terms-save")); await flush(12);
      assert.equal(host.writes()[0]?.params.plan.operations[0].values.package, "dossier-package-9");
    }
    assert.deepEqual(shell.pageErrors, []);
  });
}

test("F1 确认包件前发现共同编号变化，保留原请求与独立条款输入", async t => {
  const host = dossierFixture();
  const shell = await openCatalog(t, host);
  await openDossier(shell, 3);
  selectValue(shell, "terms-package", "dossier-package-3");
  shell.type(shell.$("terms-note"), "编号互换前选择的条款");
  shell.click(shell.$("record-new")); await flush(14);
  shell.type(shell.$("field-code"), "K-NEW");
  shell.click(shell.$("record-save")); await flush(14);
  shell.click(shell.$("settings-shortcut")); await flush(8);
  const [old, next] = [host.rows.get("packages")[3], host.rows.get("packages")[9]];
  [old.values.code, next.values.code] = [next.values.code, old.values.code];
  host.bump("packages");
  shell.click(shell.$("transaction-submit")); await flush(14);
  assert.match(shell.$("error").textContent, /包件或合同资料已变化/);
  assert.equal(host.getPending().phase, "prepared");
  assert.equal(host.writes().length, 1);
  assert.equal(shell.$("terms-package").value, "");
  assert.equal(shell.$("terms-note").value, "编号互换前选择的条款");
  shell.click(shell.$("transaction-recover")); await flush(14);
  assert.match(shell.$("status").textContent, /prepared/);
  shell.click(shell.$("transaction-discard")); await flush(14);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.equal(host.writes().length, 1);
  assert.deepEqual(shell.pageErrors, []);
});

for (const [mode, changed] of [["仅备注",true],["原包件与备注",true],["来源未变",false]]) {
  test(`F2 保存校验时联读项目范围与条款：${mode}`, async t => {
    const host = dossierFixture();
    const shell = await openCatalog(t, host, false);
    await openDossier(shell, 3);
    shell.click(dossierRows(shell)[0]); await flush(14);
    assert.equal(shell.$("field-code").value, "K-003");
    if (mode !== "仅备注") selectValue(shell, "terms-package", "dossier-package-3");
    shell.type(shell.$("terms-note"), "原始备注");
    if (changed) {
      const [original, outside] = [host.rows.get("packages")[3], host.rows.get("packages")[4]];
      [original.values.code, outside.values.code] = [outside.values.code, original.values.code];
      host.bump("packages");
    }
    shell.click(shell.$("settings-shortcut")); await flush(8);
    shell.click(shell.$("rules-configure")); await flush(14);
    shell.click(shell.navButton("projects")); await flush(8);
    assert.equal(shell.$("terms-note").value, "原始备注");
    if (changed) {
      assert.equal(dossierRows(shell).some(row => row.dataset.record === "dossier-package-3" && row.textContent.startsWith("K-003")), false);
      assert.equal(shell.$("field-code").value.includes("K-003"), false);
      assert.equal(shell.$("record-save").disabled, true);
      assert.equal(shell.$("terms-package").value, "");
      assert.equal(shell.$("terms-save").disabled, true);
      assert.match(shell.$("record-read-warning").textContent, /重新读取|更新可选资料/);
      shell.click(shell.$("terms-refresh-options")); await flush(14);
      assert.equal(shell.$("terms-note").value, "原始备注");
      const current = [...shell.$("terms-package").options].find(option => option.textContent.startsWith("K-003"));
      assert.equal(current?.value, "dossier-package-4");
      assert.equal(shell.$("terms-package").value, "");
      if (mode === "原包件与备注") assert.equal(shell.$("terms-save").disabled, true);
    } else {
      assert.equal(shell.$("package-scope").hidden, false);
      assert.equal(shell.$("field-code").value, "K-003");
      assert.equal(shell.$("terms-package").value, "dossier-package-3");
      assert.equal(shell.$("terms-save").disabled, false);
    }
    assert.deepEqual(host.writes(), []);
    assert.deepEqual(shell.pageErrors, []);
  });
}

test("F2 条款侧所选草稿消失时撤掉共用包件表的旧列表和旧候选", async t => {
  const host = dossierFixture();
  host.rows.set("terms_drafts", [{id:"scope-existing-draft",values:{package:"dossier-package-3",kind:"standard"}}]);
  const shell = await openCatalog(t, host);
  await openDossier(shell, 3);
  shell.click(dossierRows(shell)[0]); await flush(14);
  assert.equal(shell.$("field-code").value, "K-003");
  const [original, outside] = [host.rows.get("packages")[3], host.rows.get("packages")[4]];
  [original.values.code, outside.values.code] = [outside.values.code, original.values.code];
  host.bump("packages");
  host.rows.set("terms_drafts", []);
  host.bump("terms_drafts");
  selectValue(shell, "terms-draft", "scope-existing-draft"); await flush(14);
  assert.match(shell.$("error").textContent, /所选草稿已删除/);
  assert.equal(dossierRows(shell).length, 0);
  assert.equal(shell.$("field-code").value, "");
  assert.equal(shell.$("record-save").disabled, true);
  assert.equal(shell.$("terms-save").disabled, true);
  assert.doesNotMatch(shell.$("terms-package").textContent, /K-003/);
  assert.deepEqual(host.writes(), []);
  assert.deepEqual(shell.pageErrors, []);
});
