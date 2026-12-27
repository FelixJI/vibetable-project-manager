import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import {
  installModelObserver,
  runFormalModelScenario,
} from "./model-scenarios.mjs";
import { runUpgradeQualification } from "./upgrade-qualification.mjs";
import { installOverviewPerfObserver, runOverviewPerf } from "./overview-perf.mjs";
import { runOverviewPrewarm } from "./overview-prewarm.mjs";
const [ownerFile, modulePath] = process.argv.slice(2);
if (!ownerFile || !modulePath)
  throw new Error(
    "Use scripts/run-e2e.ps1 -PlaywrightModule <installed module>",
  );
const owner = JSON.parse(
  (await fs.readFile(ownerFile, "utf8")).replace(/^\uFEFF/, ""),
);
const overviewPerf = owner.phase === "overview-perf";
const repo = path.resolve(import.meta.dirname, "../..");
const loadModule = createRequire(import.meta.url);
const { chromium } = loadModule(modulePath);
const manifest = JSON.parse(
  await fs.readFile(owner.qualificationFile || overviewPerf ? path.join(repo, "plugin/manifest.json") : path.join(owner.runRoot, "task3-source/manifest.json"), "utf8"),
);
const result = {
  runId: owner.runId,
  phase: owner.phase ?? "main",
  startedAt: new Date().toISOString(),
  checks: [],
  notRun: [
    "异名表手动映射、改名与扩展字段保留",
    "质保新旧版本实际写入",
    "真实未知结果中断恢复",
    "缺价格/客户编码草稿真实保存",
    "特殊条款及保函实际保存",
    "第二合同重复绑定原生拒绝",
    "冷重开与0.2.0升级",
    "亮暗和窄屏布局",
  ],
  status: "running",
};
const resultFile = path.join(
  owner.runRoot,
  owner.phase && owner.phase !== "main"
    ? `${owner.phase}-result.json`
    : "result.json",
);
let browser, context, page, frame;
let tracingStopped = false;
const observedTables = new Set();
async function hostRead(method, params) {
  assert.ok(["schema.getTable", "query.page"].includes(method));
  assert.ok(
    observedTables.has(params.tableId),
    "Read table must come from this run canonical UI binding",
  );
  const response = await page.evaluate(
    ({ method, params }) =>
      new Promise((resolve, reject) => {
        const port = window.__vibetableE2EWorkspaceWirePort;
        if (!port) {
          reject(new Error("Owned Host read port unavailable"));
          return;
        }
        const requestId = `pmvt-qa-read-${crypto.randomUUID()}`;
        const scope = port.reserve(crypto.randomUUID());
        const timer = setTimeout(() => {
          window.chrome.webview.removeEventListener("message", receive);
          reject(new Error("Owned Host read timeout"));
        }, 20000);
        function receive(event) {
          let message = event.data;
          if (typeof message === "string") {
            try {
              message = JSON.parse(message);
            } catch {
              return;
            }
          }
          if (message?.requestId !== requestId) return;
          clearTimeout(timer);
          window.chrome.webview.removeEventListener("message", receive);
          resolve(message);
        }
        window.chrome.webview.addEventListener("message", receive);
        window.chrome.webview.postMessage({
          type: method,
          requestId,
          payload: params,
          scope,
        });
      }),
    { method, params },
  );
  assert.equal(response.type, method, JSON.stringify(response));
  return response.payload;
}
async function assertUserRow(expected) {
  const schema = await hostRead("schema.getTable", {
    tableId: expected.tableId,
  });
  for (const field of expected.fields)
    assert.ok(
      schema.fields.some(
        (actual) =>
          actual.identity.fieldId === field.fieldId &&
          actual.identity.physicalName === field.physicalName,
      ),
    );
  const queried = await hostRead("query.page", {
    tableId: expected.tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 20 },
  });
  const row = queried.rows.find((item) => item.id === expected.recordId);
  assert.ok(row, "Existing user row identity retained");
  for (const [key, value] of Object.entries(expected.values))
    assert.equal(row[key], value);
}
async function check(name, action) {
  result.currentCheck = name;
  await fs.writeFile(resultFile, JSON.stringify(result, null, 2));
  await action();
  result.checks.push({ name, status: "passed", at: new Date().toISOString() });
  delete result.currentCheck;
  await fs.writeFile(resultFile, JSON.stringify(result, null, 2));
}
function native(action, expectedFile) {
  return execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-File",
      path.join(import.meta.dirname, "native.ps1"),
      "-OwnerFile",
      ownerFile,
      "-Action",
      action,
      ...(expectedFile ? ["-ExpectedFile", expectedFile] : []),
    ],
    {
      windowsHide: true,
      encoding: "utf8",
      timeout:
        action === "model-suggestion-preview"
          ? 240000
          : ["model-map-preview", "model-repair-preview"].includes(action)
            ? 180000
            : 40000,
    },
  );
}
async function expectation(name, value) {
  const target = path.join(owner.runRoot, `${name}.json`);
  await fs.writeFile(target, JSON.stringify(value));
  return target;
}
async function waitReady() {
  for (let i = 0; i < 120; i++) {
    try {
      const ready = JSON.parse(
        await fs.readFile(
          path.join(owner.runRoot, "vibetable-readiness.json"),
          "utf8",
        ),
      );
      if (ready.ready && ready.webViewReady && ready.rendererReady) {
        native("verify");
        return;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Owned Host readiness deadline");
}
async function settle() {
  await frame
    .locator("#record-save:not([disabled])")
    .waitFor({ state: "attached", timeout: 120000 });
}
async function selectEntity(entity) {
  await frame.locator("#entity-select").selectOption(entity);
  if (await frame.locator("#leave").isVisible())
    await frame.locator("#leave-confirm").click();
  await frame
    .locator("#record-fields input, #record-fields select")
    .first()
    .waitFor();
  await settle();
}
async function saveRecord(entity, values, { discard = false, review } = {}) {
  await selectEntity(entity);
  for (const [key, value] of Object.entries(values)) {
    const control = frame.locator(`#field-${key}`);
    if ((await control.evaluate((el) => el.tagName)) === "SELECT")
      await control.selectOption(value);
    else await control.fill(value);
  }
  await frame.locator("#record-save").click();
  if (discard) {
    await frame.locator("#transaction-submit:not([disabled])").waitFor({ state: "attached" });
    await frame.locator('[data-section="settings"]').click();
    assert.match(await frame.locator("#transaction-effects").textContent(), /^insert · /m);
    await frame.locator("#transaction-discard").click();
    await frame.locator('[data-section="projects"]').click();
    assert.equal(await frame.locator("#field-code").inputValue(), values.code);
    return;
  }
  await confirmTransaction(false, { review });
  if (values.code) {
    const row = frame
      .locator("#record-list button")
      .filter({ hasText: values.code });
    await row.waitFor();
    if (values.name) assert.ok((await row.textContent()).includes(values.name));
  }
}
// 固定宿主只为含删除的事务显示原生确认。所有写入（包括派生写入）仍须逐行匹配实际回执。
const requiresNativeConfirmation = effects => effects.some(effect => effect.endsWith(":delete"));
function assertAppliedEffects(result, requestId, effects) {
  assert.equal(result?.requestId, requestId, "Missing applied reply for the prepared request");
  assert.equal(result.status, "applied");
  assert.equal(result.receipt.status, "applied");
  assert.deepEqual(result.receipt.rows.map(row => `${row.tableId}:${row.recordId}:${row.operation}`).sort(), [...effects].sort());
}

async function preparedEffects() {
  const effects = await frame.locator("#transaction-effects").textContent();
  return effects
    .trim()
    .split("\n")
    .map((line) => {
      const match =
        /^(insert|update|delete|archive|restore) · ([^ ]+) \/ (.+)$/.exec(line);
      assert.ok(match, `Unexpected prepared effect: ${line}`);
      return `${match[2]}:${match[3]}:${match[1]}`;
    });
}

async function confirmTransaction(reject = false, { returnToProjects = true, overviewRefresh = false, evidence = "transaction-expected", review } = {}) {
  await frame
    .locator("#transaction-submit:not([disabled])")
    .waitFor({ state: "attached", timeout: 30000 });
  await frame.locator('[data-section="settings"]').click();
  const triples = await preparedEffects();
  const file = await expectation(evidence, { kind: "transaction", effects: triples });
  const requestId = await frame.locator("#transaction-identity").textContent();
  if (review) await review(requestId);
  await frame.locator("#transaction-recover").click();
  await frame
    .locator("#status")
    .filter({ hasText: /prepared/ })
    .waitFor();
  assert.equal(
    await frame.locator("#transaction-identity").textContent(),
    requestId,
  );
  const needsConfirmation = requiresNativeConfirmation(triples);
  assert.ok(requestId && triples.length > 0);
  if (reject) assert.ok(needsConfirmation, "A native rejection requires an actual deletion in the preview");
  else await frame.locator("body").evaluate((_, id) => {
    window.__pmvtApplied = null;
    function observe(event) {
      const result = event.data?.result;
      if (result?.requestId !== id || result.status !== "applied") return;
      window.__pmvtApplied = structuredClone(result);
      window.chrome.webview.removeEventListener("message", observe);
    }
    window.chrome.webview.addEventListener("message", observe);
  }, requestId);
  await frame.locator("#transaction-submit:not([disabled])").click();
  if (needsConfirmation) native(reject ? "transaction-reject" : "transaction-approve", file);
  if (overviewRefresh && !reject) {
    // 总览收到 applied 后重读并核对全工作区，完成后才显示最终保存状态。
    await frame.locator('#workspace[aria-busy="false"]').waitFor({ state: "attached", timeout: 180000 });
  }
  await frame
    .locator("#status")
    .filter({ hasText: reject ? /拒绝|取消/ : /已应用/ })
    .waitFor({ timeout: 60000 });
  if (reject) {
    assert.equal(await frame.locator("#transaction-identity").textContent(), requestId);
    return; // 保留被拒的预览，由具体用例核验表单和业务行后再放弃。
  }
  await settle();
  assertAppliedEffects(await frame.locator("body").evaluate(() => window.__pmvtApplied), requestId, triples);
  if (!returnToProjects) return;
  await frame.locator('[data-section="projects"]').click();
  if (await frame.locator("#leave").isVisible())
    await frame.locator("#leave-confirm").click();
}
async function relatedId(entity, key, label) {
  await selectEntity(entity);
  return frame
    .locator(`#field-${key} option`)
    .filter({ hasText: label })
    .getAttribute("value");
}
async function openApp() {
  await page.getByTestId("nav-plugins").click();
  await page
    .locator(".plugin-row")
    .filter({ hasText: "pmvt.project-manager" })
    .click();
  await page
    .getByRole("button", { name: "运行", exact: true })
    .click({ noWaitAfter: true });
  frame = page.frameLocator("iframe");
  await frame
    .locator("#model-state")
    .filter({ hasText: /completed|unconfigured/ })
    .waitFor({ state: "attached" });
}
async function confirmModelGrant() {
  if (
    (await frame.locator("#model-state").textContent()).includes("unconfigured")
  ) {
    await frame.locator('[data-section="settings"]').click();
    await frame.locator("#model-create:not([disabled])").click();
    native(
      "model-confirm",
      await expectation("model-regrant-expected", {
        kind: "model",
        model: manifest.permissions.model,
      }),
    );
    await frame
      .locator("#model-state")
      .filter({ hasText: /completed/ })
      .waitFor({ state: "attached", timeout: 120000 });
    result.explicitModelRegrant = true;
  }
}
async function applyField({ create = true } = {}) {
  await page.getByTestId("field-plan-button").click();
  await page.getByTestId("field-apply-button").click();
  await page.locator(".dirty-dot").waitFor({ state: "hidden" });
  if (!create) await page.getByTestId("field-close-button").click();
  await page.getByTestId("field-display-name").waitFor({ state: "hidden" });
}
async function hostInput(id, value) {
  const root = page.getByTestId(id);
  const input = root.locator("input");
  await ((await input.count()) ? input : root).fill(value);
}
async function terms(
  packageCode,
  base,
  {
    ratios = ["0.1", "0.4", "0.3", "0.15", "0.05"],
    confirm = true,
    warranty = "12",
    special = false,
    guarantee = false,
  } = {},
) {
  const priorDrafts = new Set(
    await frame
      .locator("#terms-draft option")
      .evaluateAll((options) => options.map((o) => o.value)),
  );
  const priorVersions = new Set(
    await frame
      .locator("#terms-version option")
      .evaluateAll((options) => options.map((o) => o.value)),
  );
  const packageId = await frame
    .locator("#terms-package option")
    .filter({ hasText: packageCode })
    .getAttribute("value");
  const agreementId = await frame
    .locator("#terms-basis option")
    .filter({ hasText: /^QA-AGR ·/ })
    .getAttribute("value");
  await frame.locator("#terms-draft").selectOption("");
  const leave = frame.locator("#leave");
  if (await leave.isVisible()) await frame.locator("#leave-confirm").click();
  await frame.locator("#terms-package").selectOption(packageId);
  await frame.locator("#terms-basis").selectOption(agreementId);
  await frame
    .locator("#terms-kind")
    .selectOption(special ? "staged_non_full" : "standard");
  if (special) {
    await frame.locator("#terms-total").fill("1.01");
    await frame
      .locator("#terms-note")
      .fill("合成补充合同：五阶段增量101%，逐阶段约定。");
    for (let i = 1; i <= 5; i++) await frame.locator(`#terms-b${i}`).fill(base);
  }
  if (!special) await frame.locator("#terms-common-base").fill(base);
  await frame.locator("#terms-warranty-duration").fill(warranty);
  await frame.locator("#terms-warranty-unit").selectOption("month");
  await frame.locator("#terms-warranty-start").selectOption("acceptance");
  for (let i = 0; i < 5; i++)
    await frame.locator(`#terms-r${i + 1}`).fill(ratios[i]);
  await frame.locator("#terms-g5").setChecked(guarantee);
  await frame.locator("#terms-e5").selectOption("warranty_end");
  await frame.locator("#terms-d5").fill("0");
  await frame.locator("#terms-save").click();
  await confirmTransaction();
  const drafts = await frame
    .locator("#terms-draft option")
    .evaluateAll((options) =>
      options
        .filter((o) => o.value)
        .map((o) => ({ value: o.value, text: o.textContent })),
    );
  const createdDrafts = drafts.filter(
    (o) => o.text.includes(packageCode) && !priorDrafts.has(o.value),
  );
  assert.equal(
    createdDrafts.length,
    1,
    "Exactly one new canonical draft identity",
  );
  const draft = createdDrafts[0];
  assert.ok(draft);
  await frame.locator("#terms-draft").selectOption(draft.value);
  if (confirm) {
    await frame.locator("#terms-confirm:not([disabled])").click();
    await confirmTransaction();
  }
  const createdVersions = await frame
    .locator("#terms-version option")
    .evaluateAll((options) => options.map((o) => o.value));
  return {
    draftId: draft.value,
    versionId: createdVersions.find((id) => id && !priorVersions.has(id)),
  };
}
async function setHostTheme(label) {
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("theme-select").click();
  await page.locator(".n-base-select-option").filter({ hasText: new RegExp("^" + label + "$") }).click();
}
async function capturePresentation() {
  for (const [label, theme] of [
    ["浅色", "light"],
    ["深色", "dark"],
  ]) {
    await frame.locator("#back").click({ noWaitAfter: true });
    await setHostTheme(label);
    await page.getByTestId("nav-plugins").click();
    await page
      .locator(".plugin-row")
      .filter({ hasText: "pmvt.project-manager" })
      .click();
    await page
      .getByRole("button", { name: "运行", exact: true })
      .click({ noWaitAfter: true });
    frame = page.frameLocator("iframe");
    await frame
      .locator("html")
      .filter({ has: frame.locator("h1") })
      .waitFor();
    await frame.locator('[data-section="settings"]').click();
    await frame.locator("#rules-configure:not([disabled])").click();
    native(
      "rules-approve",
      await expectation("rules-expected", {
        kind: "rules",
        declaration: manifest.permissions.transactions,
      }),
    );
    await settle();
    await frame.locator('[data-section="projects"]').click();
    assert.equal(await frame.locator("html").getAttribute("data-theme"), theme);
    await page.screenshot({
      path: path.join(owner.runRoot, `layout-${theme}.png`),
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 760, height: 1000 });
  await page.screenshot({
    path: path.join(owner.runRoot, "layout-narrow-webview.png"),
    fullPage: true,
  });
  assert.equal(
    await frame
      .locator("body")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
  );
}
try {
  await waitReady();
  for (let i = 0; i < 50; i++) {
    try {
      const response = await fetch(
        `http://127.0.0.1:${owner.port}/json/version`,
      );
      if (response.ok) break;
    } catch {}
    if (i === 49) throw new Error("Owned CDP endpoint unavailable");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  native("verify-cdp");
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${owner.port}`);
  context = browser.contexts()[0];
  page = context.pages()[0];
  page.setDefaultTimeout(30000);
  if (!overviewPerf) await context.tracing.start({
    screenshots: true,
    snapshots: true,
    sources: true,
  });
  const receiptRequired = ["proof-interrupt", "qualification-delivery-hot", "qualification-invoice-hot", "qualification-invoice-allocation-hot", "qualification-invoice-correction-hot"].includes(owner.phase);
  if (receiptRequired)
    await context.addInitScript(() => {
      if (window === window.top) return;
      const observer = {
        registered: false,
        readyState: document.readyState,
        armed: null,
        reply: null,
      };
      window.__pmvtReceiptObserver = observer;
      if (typeof window.chrome?.webview?.addEventListener !== "function")
        return;
      window.chrome.webview.addEventListener(
        "message",
        function pmvtObserveAppliedReceipt(event) {
          const reply = event.data;
          if (
            observer.armed &&
            reply?.result?.requestId === observer.armed &&
            reply.result.status === "applied"
          ) {
            observer.reply = structuredClone(reply);
            debugger;
          }
        },
      );
      observer.registered = true;
    });
  if (overviewPerf && owner.driver === "prewarm") {
    // #596 预热门禁：Q 自动恢复的工作区（主窗口与后台帧可能已存在）→ 平台表页可交互 + 后台帧不抢焦点 → 已有正常入口“运行” → 总览可用。
    // 不跑 UIA 原生测量，也不做保存回执；证据与边界由 overview-prewarm.mjs 如实记录。
    result.notRun = [];
    result.measurements = { mode: "playwright-cdp-prewarm", variant: owner.variant, pin: owner.pin };
    await runOverviewPrewarm({ page, context, owner, manifest, setFrame: value => { frame = value; }, evidence: result.measurements });
    result.status = "passed-overview-prewarm";
  } else if (overviewPerf) {
    const detachedSave = owner.driver === "detached-save";
    const readback = owner.driver === "readback";
    if (!detachedSave) {
      await installModelObserver(context);
      await installOverviewPerfObserver(context);
    }
    result.notRun = [];
    result.measurements = { mode: readback ? "playwright-readback" : detachedSave ? "playwright-prepare-only" : "playwright-cdp", variant: owner.variant, pin: owner.pin };
    await runOverviewPerf({ page, owner, manifest, native, expectation, hostRead,
      observeTable: id => observedTables.add(id), setFrame: value => { frame = value; }, evidence: result.measurements });
    result.status = readback ? "passed-overview-readback" : detachedSave ? "prepared-overview-save" : "passed-overview-perf";
  } else if (owner.phase?.startsWith("qualification-")) {
    await installModelObserver(context);
    const completed = await runUpgradeQualification({
      page, owner, repo, native, hostRead, receiptRequired, observeTable: id => observedTables.add(id),
      expectation, check, saveRecord, confirmTransaction, relatedId, settle, setHostTheme,
      setFrame: value => { frame = value; },
      interruptApplied: async requestId => {
        await frame.locator('[data-section="settings"]').click();
        const effects = await preparedEffects();
        await frame.locator("body").evaluate((_, id) => {
          const observer = window.__pmvtReceiptObserver;
          if (!observer?.registered || observer.readyState !== "loading") throw Error("Receipt observer must precede SDK execution");
          observer.armed = id;
        }, requestId);
        const session = await context.newCDPSession(page);
        await session.send("Debugger.enable");
        const paused = new Promise(resolve => session.once("Debugger.paused", resolve));
        await frame.locator("#transaction-submit").click();
        const receiptLabel = owner.phase.startsWith("qualification-invoice-") ? owner.phase.replace("qualification-", "") : "delivery";
        const expected = await expectation(receiptLabel + "-interrupt-effects", { kind: "transaction", effects });
        if (requiresNativeConfirmation(effects)) native("transaction-approve", expected);
        let timer;
        const event = await Promise.race([paused, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("No actual receipt pause")), 15000); })]).finally(() => clearTimeout(timer));
        const observed = await session.send("Debugger.evaluateOnCallFrame", { callFrameId: event.callFrames[0].callFrameId,
          expression: 'JSON.stringify({reply:window.__pmvtReceiptObserver.reply,status:document.getElementById("status").textContent})', returnByValue: true });
        const proof = JSON.parse(observed.result.value);
        assertAppliedEffects(proof.reply.result, requestId, effects);
        assert.ok(!proof.status.includes("保存已应用"));
        await expectation(receiptLabel + "-interrupted-receipt", proof.reply.result);
        native("verify");
        const disconnected = new Promise(resolve => browser.once("disconnected", resolve));
        await fs.writeFile(path.join(owner.controls, "host-normal-close.request"), "");
        await Promise.race([disconnected, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Owned Host did not close")), 30000); })]).finally(() => clearTimeout(timer));
      },
    });
    result.status = completed.status;
    result.modelScenario = completed;
    result.notRun = completed.notRun;
  } else if (owner.phase?.startsWith("model-")) {
    await installModelObserver(context);
    const completed = await runFormalModelScenario({
      page,
      context,
      owner,
      repo,
      manifest,
      native,
      hostRead,
      observeTable: (id) => observedTables.add(id),
      expectation,
      check,
      saveRecord,
      settle,
      setFrame: (value) => {
        frame = value;
      },
    });
    result.status = completed.status;
    result.modelScenario = completed;
    result.notRun = completed.notRun ?? [];
  } else if (owner.phase === "mapping") {
    if (!owner.resumed) {
      await check("create isolated empty mapping workspace", async () => {
        await page
          .getByRole("button", { name: "创建第一个工作区", exact: true })
          .click();
        await page
          .getByPlaceholder("例如：季度规划")
          .fill(`QA-${owner.runId.slice(0, 8)}`);
        await page
          .getByRole("button", { name: "在默认位置创建", exact: true })
          .click();
        await page
          .getByRole("button", {
            name: `打开工作区 QA-${owner.runId.slice(0, 8)}`,
            exact: true,
          })
          .click();
        await page.getByTestId("nav-plugins").waitFor({ timeout: 90000 });
        const registry = JSON.parse(
          await fs.readFile(
            path.join(owner.dataRoot, "shell/workspace-registry-v2.json"),
            "utf8",
          ),
        );
        assert.equal(registry.workspaces.length, 1);
        assert.ok(
          path
            .resolve(registry.workspaces[0].selectedRoot)
            .startsWith(path.resolve(owner.dataRoot) + path.sep),
        );
      });
    }
    const seed = JSON.parse(
      (
        await fs.readFile(
          path.join(owner.runRoot, "baseline-source/manifest.json"),
          "utf8",
        )
      ).replace(/^\uFEFF/, ""),
    );
    async function install(file, id) {
      await page.getByTestId("nav-plugins").click();
      if (
        !(await page.locator(".plugin-row").filter({ hasText: id }).count())
      ) {
        await fs.writeFile(
          path.join(owner.controls, "plugin-source.txt"),
          file,
        );
        await page.getByTestId("nav-plugins").click();
        await page.getByTestId("plugin-install-package").click();
        await page.getByTestId("plugin-install-plan").waitFor();
        await page
          .getByTestId("plugin-install-commit")
          .click({ noWaitAfter: true });
        await page
          .getByTestId("plugin-install-plan")
          .waitFor({ state: "hidden" });
      }
      await page.locator(".plugin-row").filter({ hasText: id }).click();
      await page
        .getByRole("button", { name: "运行", exact: true })
        .click({ noWaitAfter: true });
      frame = page.frameLocator("iframe");
      await frame
        .locator("#model-state")
        .filter({ hasText: /unconfigured/ })
        .waitFor({ state: "attached" });
    }
    let seedBindings;
    if (owner.resumed) {
      await page.getByTestId("nav-plugins").waitFor({ timeout: 90000 });
      seedBindings = JSON.parse(
        await fs.readFile(
          path.join(owner.runRoot, "mapping-seed-bindings.json"),
          "utf8",
        ),
      );
    } else {
      await check(
        "native seed creates sixteen existing tables with one table and two fields renamed",
        async () => {
          await install(
            path.join(owner.runRoot, "mapping-seed.vtplugin"),
            seed.pluginId,
          );
          await frame.locator('[data-section="settings"]').click();
          await frame.locator("#model-create").click();
          native(
            "model-confirm",
            await expectation("mapping-seed-model", {
              kind: "model",
              model: seed.permissions.model,
            }),
          );
          await frame
            .locator("#model-state")
            .filter({ hasText: /completed/ })
            .waitFor({ state: "attached", timeout: 120000 });
          seedBindings = await frame
            .locator("#model-bindings > details")
            .evaluateAll((nodes) =>
              Object.fromEntries(
                nodes.map((node) => {
                  const summary = / · ([^ ]+) → ([^ ]+) ·/.exec(
                    node.querySelector("summary").textContent,
                  );
                  return [
                    summary[1],
                    {
                      tableId: summary[2],
                      fields: Object.fromEntries(
                        Array.from(node.querySelectorAll("p")).map((p) => {
                          const field = / · ([^ ]+) → ([^ ]+) ·/.exec(
                            p.textContent,
                          );
                          return [field[1], field[2]];
                        }),
                      ),
                    },
                  ];
                }),
              ),
            );
          await expectation("mapping-seed-bindings", seedBindings);
          await frame.locator("#back").click({ noWaitAfter: true });
        },
      );
    }
    const selections = {};
    const targets = {};
    const tableCandidates = seed.permissions.model.entities.map((entity) => ({
      id: seedBindings[entity.key].tableId,
      label: entity.label,
    }));
    for (const entity of seed.permissions.model.entities) {
      const binding = seedBindings[entity.key];
      observedTables.add(binding.tableId);
      const schema = await hostRead("schema.getTable", {
        tableId: binding.tableId,
      });
      targets["PluginModelTable_" + entity.key] = {
        expectedId: binding.tableId,
        candidates: tableCandidates,
      };
      for (const field of entity.fields)
        targets["PluginModelField_" + entity.key + "_" + field.key] = {
          expectedId: binding.fields[field.key],
          candidates: schema.fields.map((actual) => ({
            id: actual.identity.fieldId,
            label: actual.displayName + " · " + actual.logicalType,
          })),
        };
      selections[entity.key] = {
        table: entity.label,
        fields: Object.fromEntries(
          entity.fields.map((field) => {
            const actual = schema.fields.find(
              (item) => item.identity.fieldId === binding.fields[field.key],
            );
            assert.ok(actual);
            return [field.key, `${actual.displayName} · ${actual.logicalType}`];
          }),
        ),
      };
    }
    await check(
      "181 native suggestions persist beyond 125 seconds; three manual choices complete exact 184 canonical targets",
      async () => {
        await install(
          path.join(owner.runRoot, "task3.vtplugin"),
          "pmvt.project-manager",
        );
        await frame.locator('[data-section="settings"]').click();
        await frame.locator("#model-map").click();
        const expected = await expectation("mapping-plan", {
          kind: "model",
          model: manifest.permissions.model,
          selections,
          bindings: seedBindings,
          targets,
          holdSeconds: owner.suggestionHoldSeconds,
          manualIds: [
            "PluginModelTable_packages",
            "PluginModelField_packages_code",
            "PluginModelField_materials_name",
          ],
        });
        assert.equal(Object.keys(targets).length, 184);
        native("model-suggestion-preview", expected);
        native("model-confirm", expected);
        await frame
          .locator("#model-state")
          .filter({ hasText: /completed/ })
          .waitFor({ state: "attached", timeout: 120000 });
        const actual = await frame
          .locator("#model-bindings > details")
          .evaluateAll((nodes) =>
            Object.fromEntries(
              nodes.map((node) => {
                const summary = / · ([^ ]+) → ([^ ]+) ·/.exec(
                  node.querySelector("summary").textContent,
                );
                return [
                  summary[1],
                  {
                    tableId: summary[2],
                    fields: Object.fromEntries(
                      Array.from(node.querySelectorAll("p")).map((p) => {
                        const field = / · ([^ ]+) → ([^ ]+) ·/.exec(
                          p.textContent,
                        );
                        return [field[1], field[2]];
                      }),
                    ),
                  },
                ];
              }),
            ),
          );
        assert.deepEqual(actual, seedBindings);
        await frame.locator("#rules-configure").click();
        native(
          "rules-approve",
          await expectation("rules-expected", {
            kind: "rules",
            declaration: manifest.permissions.transactions,
          }),
        );
        await settle();
        await frame.locator('[data-section="projects"]').click();
        await saveRecord("projects", {
          code: "QA-MAPPED",
          name: "异名映射后真实建档",
        });
        const tableId = seedBindings.projects.tableId;
        const schema = await hostRead("schema.getTable", { tableId });
        const physical = (key) => {
          const found = schema.fields.filter(
            (f) => f.identity.fieldId === seedBindings.projects.fields[key],
          );
          assert.equal(found.length, 1);
          return found[0].identity.physicalName;
        };
        const queried = await hostRead("query.page", {
          tableId,
          query: { filters: [], sorts: [], offset: 0, limit: 20 },
        });
        const saved = queried.rows.filter(
          (row) => row[physical("code")] === "QA-MAPPED",
        );
        assert.equal(saved.length, 1);
        assert.equal(saved[0][physical("name")], "异名映射后真实建档");
        await expectation("mapped-record-authoritative", {
          tableId,
          recordId: saved[0].id,
          values: saved[0],
        });
      },
    );
    await page.screenshot({
      path: path.join(owner.runRoot, "mapped-record.png"),
      fullPage: true,
    });
    result.status = "passed-mixed-native-mapping";
    result.notRun = [
      "正式插件安全修复和离线stale诊断见独立ModelScenario结果",
      "真实未知结果中断恢复",
    ];
  } else if (
    [
      "reopen",
      "verify-preserved",
      "proof-binding",
      "proof-interrupt",
      "proof-recover",
      "proof-draft",
    ].includes(owner.phase)
  ) {
    reopenScenario: {
      await check(
        "cold Host opens exact isolated saved workspace",
        async () => {
          await page.getByTestId("nav-plugins").waitFor({ timeout: 90000 });
          assert.ok(
            (await page.locator("body").textContent()).includes(
              `QA-${owner.runId.slice(0, 8)}`,
            ),
          );
          await page.getByTestId("nav-plugins").click();
          await page
            .locator(".plugin-row")
            .filter({ hasText: "pmvt.project-manager" })
            .click();
          if (owner.refreshPackage) {
            await fs.writeFile(
              path.join(owner.controls, "plugin-source.txt"),
              path.join(owner.runRoot, "task3.vtplugin"),
            );
            await page.getByTestId("plugin-upgrade").click();
            await page.getByTestId("plugin-install-plan").waitFor();
            assert.equal(
              await page
                .getByTestId("plugin-upgrade-internal-only")
                .isVisible(),
              false,
              "Host does not expose this upgrade action",
            );
            await page
              .getByTestId("plugin-install-commit")
              .click({ noWaitAfter: true });
            await page
              .getByTestId("plugin-install-plan")
              .waitFor({ state: "hidden" });
            result.refreshedCurrentPackage = true;
          }
          await page
            .getByRole("button", { name: "运行", exact: true })
            .click({ noWaitAfter: true });
          frame = page.frameLocator("iframe");
          await frame
            .locator("#model-state")
            .filter({ hasText: /completed|unconfigured/ })
            .waitFor({ state: "attached" });
          await confirmModelGrant();
          await frame.locator('[data-section="settings"]').click();
          if (owner.phase === "proof-recover") {
            const original = JSON.parse(
              await fs.readFile(
                path.join(owner.runRoot, "interrupted-request.json"),
                "utf8",
              ),
            );
            assert.equal(
              await frame.locator("#transaction-identity").textContent(),
              original.requestId,
            );
            assert.match(
              await frame.locator("#transaction-state").textContent(),
              /待核验/,
            );
            await frame.locator("#transaction-recover:not([disabled])").click();
            await frame
              .locator("#status")
              .filter({ hasText: /applied|已应用/ })
              .waitFor();
            result.recoveredOriginalRequest = original.requestId;
          }
          await frame.locator("#rules-configure:not([disabled])").click();
          native(
            "rules-approve",
            await expectation("rules-expected", {
              kind: "rules",
              declaration: manifest.permissions.transactions,
            }),
          );
          assert.equal(
            await frame.locator("#transaction-identity").textContent(),
            "",
            "Resolve the original pending request explicitly before running another scenario",
          );
          await settle();
          await frame.locator('[data-section="projects"]').click();
          await selectEntity("packages");
          assert.equal(
            await frame
              .locator("#record-list button")
              .filter({ hasText: "QA-PKG-" })
              .count(),
            2,
          );
        },
      );
      const projectBinding = await frame
        .locator("#model-bindings > details")
        .evaluateAll((nodes) =>
          nodes
            .map((n) => n.querySelector("summary").textContent)
            .find((t) => t.includes(" · projects → ")),
        );
      const projectTable = / · projects → ([^ ]+) ·/.exec(projectBinding)[1];
      observedTables.add(projectTable);
      const previousUserRow = await fs
        .readFile(path.join(owner.runRoot, "user-row-before.json"), "utf8")
        .then(JSON.parse)
        .catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
      if (previousUserRow) {
        assert.equal(previousUserRow.tableId, projectTable);
        await assertUserRow(previousUserRow);
        result.coldUserRowVerified = true;
      }
      if (owner.phase === "proof-draft") {
        await check(
          "catalog category eviction does not break existing draft facts or native confirmation preview",
          async () => {
            const prior = await fs
              .readFile(
                path.join(owner.runRoot, "draft-confirm-prepared.json"),
                "utf8",
              )
              .then(JSON.parse)
              .catch((error) => {
                if (error.code === "ENOENT") return null;
                throw error;
              });
            const previous = prior?.plan.operations.find(
              (operation) =>
                operation.entity === "terms_drafts" &&
                operation.kind === "delete",
            )?.recordId;
            const saved =
              previous &&
              (await frame
                .locator(`#terms-draft option[value="${previous}"]`)
                .count())
                ? { draftId: previous }
                : await terms("QA-PKG-600", "600", { confirm: false });
            await selectEntity("materials");
            await frame.locator("#terms-draft").selectOption("");
            await frame
              .locator("#terms-save:not([disabled])")
              .waitFor({ state: "attached" });
            const chosen = saved.draftId;
            await frame.locator("#terms-draft").selectOption(chosen);
            await frame
              .locator("#terms-save:not([disabled])")
              .waitFor({ state: "attached" });
            assert.equal(
              await frame.locator("#terms-confirm").isDisabled(),
              false,
            );
            assert.match(
              await frame.locator("#terms-a5").textContent(),
              /2027-01-31/,
            );
            const note = "QA未保存条款说明";
            await frame.locator("#terms-note").fill(note);
            await selectEntity("parties");
            assert.equal(await frame.locator("#leave").isVisible(), false);
            assert.equal(await frame.locator("#terms-note").inputValue(), note);
            const child = page
              .frames()
              .filter((item) => item.parentFrame() === page.mainFrame());
            assert.equal(child.length, 1);
            await child[0].evaluate(() => {
              window.__pmvtDraftPrepared = [];
              window.chrome.webview.addEventListener("message", (event) => {
                if (
                  event.data?.result?.status === "prepared" &&
                  event.data.result.plan
                )
                  window.__pmvtDraftPrepared.push(
                    structuredClone(event.data.result),
                  );
              });
            });
            await frame.locator("#terms-confirm").click();
            await frame
              .locator("#transaction-submit:not([disabled])")
              .waitFor({ state: "attached" });
            const prepared = await child[0].evaluate(
              () => window.__pmvtDraftPrepared,
            );
            assert.equal(prepared.length, 1);
            assert.equal(prepared[0].plan.operations.length, 7);
            assert.equal(prepared[0].plan.operations[0].values.currency, "CNY");
            assert.equal(prepared[0].plan.operations[0].values.note, note);
            await expectation("draft-confirm-prepared", prepared[0]);
            await frame.locator('[data-section="settings"]').click();
            assert.equal(await frame.locator("#leave").isVisible(), false);
            const effects = await preparedEffects();
            assert.ok(requiresNativeConfirmation(effects), "Confirming terms must delete the selected draft");
            await frame.locator("#transaction-submit").click();
            native(
              "transaction-reject",
              await expectation("draft-cancel-effects", {
                kind: "transaction",
                effects,
              }),
            );
            await frame
              .locator("#status")
              .filter({ hasText: /拒绝|取消/ })
              .waitFor();
            assert.equal(await frame.locator("#terms-note").inputValue(), note);
            assert.equal(
              await frame.locator("#transaction-identity").textContent(),
              prepared[0].requestId,
            );
            await frame.locator("#transaction-discard").click();
            await frame
              .locator("#transaction-identity")
              .filter({ hasText: /^$/ })
              .waitFor({ state: "attached" });
            await frame.locator('[data-section="projects"]').click();
            await frame.locator("#leave").waitFor();
            await frame.locator("#leave-cancel").click();
            assert.equal(await frame.locator("#terms-note").inputValue(), note);
            result.draftConfirmation = {
              draftId: chosen,
              currency: "CNY",
              operationCount: 7,
              native: "cancelled",
              unsavedTextPreserved: true,
            };
          },
        );
        result.status = "passed-draft-confirmation-facts";
        result.notRun = [];
        break reopenScenario;
      }
      if (owner.phase === "proof-binding") {
        await check(
          "second contract cannot bind an already bound package and leaves one authoritative fact",
          async () => {
            const prior = await fs
              .readFile(
                path.join(
                  owner.runRoot,
                  "binding-authoritative-rejections.json",
                ),
                "utf8",
              )
              .then(JSON.parse)
              .catch((error) => {
                if (error.code === "ENOENT") return null;
                throw error;
              });
            if (
              !prior?.some(
                (reply) =>
                  reply.error?.code ===
                    "mutation.relation.reciprocal_cardinality" ||
                  JSON.stringify(reply).includes("binding_package_unique"),
              )
            ) {
              const customer = await relatedId(
                "agreements",
                "customer",
                "QA-CUSTOMER",
              );
              await saveRecord("agreements", {
                code: "QA-AGR-SECOND",
                name: "合成第二合同",
                kind: "contract",
                currency: "CNY",
                customer,
              });
              const packageId = await relatedId(
                "package_agreement_bindings",
                "package",
                "QA-PKG-600",
              );
              const agreement = await relatedId(
                "package_agreement_bindings",
                "agreement",
                "QA-AGR-SECOND",
              );
              const child = page
                .frames()
                .filter((item) => item.parentFrame() === page.mainFrame());
              assert.equal(child.length, 1);
              await child[0].evaluate(() => {
                window.__pmvtBindingRejections = [];
                window.chrome.webview.addEventListener("message", (event) => {
                  const reply = event.data;
                  if (
                    reply?.error ||
                    ["rejected", "invalid"].includes(reply?.result?.status)
                  )
                    window.__pmvtBindingRejections.push(structuredClone(reply));
                });
              });
              await frame.locator("#field-package").selectOption(packageId);
              await frame.locator("#field-agreement").selectOption(agreement);
              await frame.locator("#field-bound_date").fill("2026-02-01");
              await frame.locator("#record-save").click();
              await frame
                .locator(
                  "#transaction-submit:not([disabled]), #error:not(:empty)",
                )
                .first()
                .waitFor({ state: "attached" });
              if (!(await frame.locator("#transaction-submit").isDisabled())) {
                await frame.locator('[data-section="settings"]').click();
                const effects = await preparedEffects();
                await frame.locator("#transaction-submit").click();
                const expected = await expectation("binding-rejection-effects", { kind: "transaction", effects });
                if (requiresNativeConfirmation(effects)) native("transaction-approve", expected);
              }
              await frame.locator("#error:not(:empty)").waitFor();
              const rejected = await child[0].evaluate(
                () => window.__pmvtBindingRejections,
              );
              await expectation("binding-authoritative-rejections", rejected);
              assert.match(
                JSON.stringify(rejected) +
                  (await frame.locator("#error").textContent()),
                /mutation\.relation\.reciprocal_cardinality|binding_package_unique|unique|唯一|重复/,
              );
              result.bindingRejection = await frame
                .locator("#error")
                .textContent();
              if (!(await frame.locator("#transaction-discard").isDisabled()))
                await frame.locator("#transaction-discard").click();
              await frame.locator('[data-section="projects"]').click();
              if (await frame.locator("#leave").isVisible())
                await frame.locator("#leave-confirm").click();
            } else
              result.bindingDenialEvidence =
                "prior bounded actual Host attempt; this process performs fresh readback only";
            await selectEntity("package_agreement_bindings");
            assert.equal(
              await frame
                .locator("#record-list button")
                .filter({ hasText: "QA-PKG-600" })
                .count(),
              1,
            );
            assert.equal(
              await frame
                .locator("#record-list button")
                .filter({ hasText: "QA-AGR-SECOND" })
                .count(),
              0,
            );
          },
        );
        result.status = "passed-second-binding-rejection";
        result.notRun = [];
        break reopenScenario;
      }
      if (owner.phase === "proof-interrupt") {
        await check(
          "observe actual applied receipt and pause before client consumption",
          async () => {
            const child = page
              .frames()
              .filter((item) => item.parentFrame() === page.mainFrame());
            assert.equal(child.length, 1);
            const registration = await child[0].evaluate(
              () =>
                window.__pmvtReceiptObserver && {
                  registered: window.__pmvtReceiptObserver.registered,
                  readyState: window.__pmvtReceiptObserver.readyState,
                },
            );
            assert.deepEqual(
              registration,
              { registered: true, readyState: "loading" },
              "Observer must register before SDK module execution",
            );
            await selectEntity("parties");
            assert.equal(
              await frame
                .locator("#record-list button")
                .filter({ hasText: "QA-RECEIPT-UNKNOWN" })
                .count(),
              0,
            );
            await frame.locator("#field-code").fill("QA-RECEIPT-UNKNOWN");
            await frame.locator("#field-name").fill("合成真实回执中断");
            await frame.locator("#field-kind").selectOption("customer");
            await frame.locator("#record-save").click();
            await frame
              .locator("#transaction-submit:not([disabled])")
              .waitFor({ state: "attached" });
            await frame.locator('[data-section="settings"]').click();
            const requestId = await frame
              .locator("#transaction-identity")
              .textContent();
            await expectation("interrupted-request", {
              requestId,
              code: "QA-RECEIPT-UNKNOWN",
            });
            const effects = await preparedEffects();
            await child[0].evaluate((id) => {
              window.__pmvtReceiptObserver.armed = id;
            }, requestId);
            const session = await context.newCDPSession(page);
            await session.send("Debugger.enable");
            const paused = new Promise((resolve) =>
              session.once("Debugger.paused", resolve),
            );
            await frame.locator("#transaction-submit").click();
            const expected = await expectation("receipt-interrupt-effects", { kind: "transaction", effects });
            if (requiresNativeConfirmation(effects)) native("transaction-approve", expected);
            const event = await Promise.race([
              paused,
              new Promise((_, reject) =>
                setTimeout(
                  () =>
                    reject(
                      new Error("No actual applied receipt debugger event"),
                    ),
                  15000,
                ),
              ),
            ]);
            const observed = await session.send(
              "Debugger.evaluateOnCallFrame",
              {
                callFrameId: event.callFrames[0].callFrameId,
                expression:
                  'JSON.stringify({reply:window.__pmvtReceiptObserver.reply,status:document.getElementById("status").textContent})',
                returnByValue: true,
              },
            );
            const proof = JSON.parse(observed.result.value);
            assertAppliedEffects(proof.reply.result, requestId, effects);
            assert.ok(!proof.status.includes("保存已应用"));
            await expectation("actual-interrupted-reply", proof);
            result.interruptedRequestId = requestId;
            await Promise.race([
              context.tracing
                .stop({
                  path: path.join(owner.runRoot, "proof-interrupt-trace.zip"),
                })
                .then(() => {
                  tracingStopped = true;
                })
                .catch(() => {}),
              new Promise((resolve) => setTimeout(resolve, 3000)),
            ]);
            native("verify");
            await fs.writeFile(
              path.join(owner.controls, "host-normal-close.request"),
              "",
            );
            await Promise.race([
              new Promise((resolve) => browser.once("disconnected", resolve)),
              new Promise((_, reject) =>
                setTimeout(
                  () => reject(new Error("Owned Host close deadline")),
                  30000,
                ),
              ),
            ]);
          },
        );
        result.status = "passed-actual-receipt-interruption";
        result.notRun = ["原请求冷重开恢复需独立proof-recover"];
        break reopenScenario;
      }
      if (owner.phase === "proof-recover") {
        await check(
          "original interrupted request recovers applied and exactly one real row",
          async () => {
            const original = JSON.parse(
              await fs.readFile(
                path.join(owner.runRoot, "interrupted-request.json"),
                "utf8",
              ),
            );
            assert.equal(result.recoveredOriginalRequest, original.requestId);
            await selectEntity("parties");
            assert.equal(
              await frame
                .locator("#record-list button")
                .filter({ hasText: original.code })
                .count(),
              1,
            );
            assert.equal(
              await frame.locator("#transaction-identity").textContent(),
              "",
            );
          },
        );
        result.status = "passed-actual-receipt-recovery";
        result.notRun = [];
        break reopenScenario;
      }
      if (owner.phase === "verify-preserved") {
        assert.ok(
          previousUserRow,
          "Must have a recorded real user row baseline",
        );
        await check(
          "saved special 101 percent terms retain exact amount and nominal guarantee",
          async () => {
            const selected = await frame
              .locator("#terms-version option")
              .filter({ hasText: "QA-PKG-400" })
              .filter({ hasText: "特殊" })
              .first()
              .getAttribute("value");
            assert.ok(selected);
            await frame.locator("#terms-version").selectOption(selected);
            await frame
              .locator("#terms-history")
              .filter({ hasText: "24.00" })
              .waitFor();
            const history = await frame.locator("#terms-history").textContent();
            assert.match(history, /依据：QA-AGR/);
            assert.match(history, /6\.00% × 400\.00 = 24\.00/);
            assert.match(history, /约定是（不代表到账）/);
          },
        );
        await check(
          "missing customer code and price persist as independent draft unknowns",
          async () => {
            await selectEntity("materials");
            if (
              !(await frame
                .locator("#record-list button")
                .filter({ hasText: "QA-MAT-DRAFT" })
                .count())
            )
              await saveRecord("materials", {
                code: "QA-MAT-DRAFT",
                name: "合成缺价物料",
                spec: "QA-INTERNAL",
                unit: "件",
              });
            const packageId = await relatedId(
              "package_materials",
              "package",
              "QA-PKG-600",
            );
            const material = await relatedId(
              "package_materials",
              "material",
              "QA-MAT-DRAFT",
            );
            if (
              !(await frame
                .locator("#record-list button")
                .filter({ hasText: "QA-MAT-DRAFT" })
                .count())
            )
              await saveRecord("package_materials", {
                package: packageId,
                material,
                quantity: "1",
                note: "合成缺价、缺客户编码草稿",
              });
            await selectEntity("package_materials");
            await frame
              .locator("#record-list button")
              .filter({ hasText: "QA-MAT-DRAFT" })
              .click();
            await settle();
            assert.equal(
              await frame.locator("#field-price_version").inputValue(),
              "",
            );
            assert.equal(
              await frame.locator("#field-quantity").inputValue(),
              "1",
            );
            await selectEntity("customer_material_codes");
            assert.equal(await frame.locator("#record-list button").count(), 0);
            await selectEntity("customer_global_codes");
            assert.equal(await frame.locator("#record-list button").count(), 0);
          },
        );
        await check(
          "Host-selected light and dark theme and narrow WebView layout",
          capturePresentation,
        );
        result.status = "passed-cold-values-special-drafts-layout";
        result.notRun = [
          "真实未知结果中断恢复",
          "第二合同重复绑定原生拒绝",
          "异名映射见独立mapping结果",
        ];
        break reopenScenario;
      }
      await check(
        "real Host creates user table and extension and renames core display field",
        async () => {
          await frame.locator("#back").click({ noWaitAfter: true });
          await page.getByTestId("nav-tables").click();
          await page
            .locator(`[data-table-id="${projectTable}"] .table-select`)
            .click();
          await page.getByTestId("toolbar-field-manager").click();
          if (
            !(await page
              .getByRole("button", { name: "设置字段 QA用户备注", exact: true })
              .count())
          ) {
            await page.getByTestId("field-manager-create").click();
            await hostInput("field-display-name", "QA用户备注");
            await page.getByTestId("field-logical-type").click();
            await page
              .locator(".n-base-select-option")
              .filter({ hasText: /^单行文本$/ })
              .click();
            await page.getByTestId("field-default-enabled").click();
            await hostInput("field-default-text", "合成扩展默认值");
            await applyField();
          }
          if (
            !(await page
              .getByRole("button", {
                name: "设置字段 QA成本辅助（元）",
                exact: true,
              })
              .count())
          ) {
            await page.getByTestId("field-manager-create").click();
            await hostInput("field-display-name", "QA成本辅助（元）");
            await applyField();
          }
          const originalName = manifest.permissions.model.entities
            .find((e) => e.key === "projects")
            .fields.find((f) => f.key === "name").label;
          const rename = page.getByRole("button", {
            name: `设置字段 ${originalName}`,
            exact: true,
          });
          if (await rename.count()) {
            await rename.click();
            await hostInput("field-display-name", "QA用户修改名称");
            await applyField({ create: false });
          }
          await page
            .getByRole("button", {
              name: "设置字段 QA用户修改名称",
              exact: true,
            })
            .waitFor();
          if (
            !(await page
              .getByTestId("sidebar-table-name")
              .filter({ hasText: /^QA用户独立表$/ })
              .count())
          ) {
            await page.getByTestId("sidebar-new-table").click();
            await hostInput("create-table-name-input", "QA用户独立表");
            await page.getByTestId("create-table-submit").click();
            await page.getByTestId("field-display-name").waitFor();
            await hostInput("field-display-name", "QA独立字段");
            await applyField();
          }
          await expectation("user-extension-before", {
            tableCount: await page.locator(".table-row[data-table-id]").count(),
            projectTable,
          });
          await openApp();
          await frame.locator('[data-section="settings"]').click();
          await frame.locator("#rules-configure").click();
          native(
            "rules-approve",
            await expectation("rules-expected", {
              kind: "rules",
              declaration: manifest.permissions.transactions,
            }),
          );
          await settle();
          await frame.locator('[data-section="projects"]').click();
          await selectEntity("projects");
          if (
            !(await frame
              .locator("#record-list button")
              .filter({ hasText: "QA-PROJECT-EXT" })
              .count())
          )
            await saveRecord("projects", {
              code: "QA-PROJECT-EXT",
              name: "扩展字段测试项目",
            });
          await frame.locator("#back").click({ noWaitAfter: true });
          await page.getByTestId("nav-tables").click();
          await page
            .locator(`[data-table-id="${projectTable}"] .table-select`)
            .click();
          await page.getByTestId("view-all-records").click();
          const schema = await hostRead("schema.getTable", {
            tableId: projectTable,
          });
          const code = schema.fields.find(
            (field) => field.displayName === "项目编号",
          );
          const fields = ["QA用户备注", "QA成本辅助（元）"].map((label) =>
            schema.fields.find((field) => field.displayName === label),
          );
          assert.ok(code && fields.every(Boolean));
          const queried = await hostRead("query.page", {
            tableId: projectTable,
            query: { filters: [], sorts: [], offset: 0, limit: 20 },
          });
          const saved = queried.rows.find(
            (row) => row[code.identity.physicalName] === "QA-PROJECT-EXT",
          );
          assert.ok(saved);
          const values = {};
          for (const [field, value] of [
            [fields[0], "用户实际编辑的合成备注"],
            [fields[1], "9876.54"],
          ]) {
            const row = page
              .locator('.grid-wrapper[aria-busy="false"] .tabulator-row')
              .filter({
                has: page
                  .locator(
                    `.tabulator-cell[tabulator-field="${code.identity.physicalName}"]`,
                  )
                  .filter({ hasText: /^QA-PROJECT-EXT$/ }),
              });
            const cell = row.locator(
              `.tabulator-cell[tabulator-field="${field.identity.physicalName}"].tabulator-editable`,
            );
            await cell.dblclick();
            const editor = cell.locator("input,textarea").first();
            await editor.fill(value);
            await editor.press("Enter");
            values[field.identity.physicalName] = value;
            const partial = {
              tableId: projectTable,
              recordId: saved.id,
              fields: fields.map((item) => ({
                fieldId: item.identity.fieldId,
                physicalName: item.identity.physicalName,
              })),
              values: { ...values },
            };
            for (let attempt = 0; attempt < 40; attempt++) {
              try {
                await assertUserRow(partial);
                break;
              } catch (error) {
                if (attempt === 39) throw error;
                await new Promise((resolve) => setTimeout(resolve, 150));
              }
            }
          }
          const expected = {
            tableId: projectTable,
            recordId: saved.id,
            fields: fields.map((field) => ({
              fieldId: field.identity.fieldId,
              physicalName: field.identity.physicalName,
            })),
            values,
          };
          for (let attempt = 0; attempt < 40; attempt++) {
            try {
              await assertUserRow(expected);
              break;
            } catch (error) {
              if (attempt === 39) throw error;
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
          }
          await expectation("user-row-before", expected);
          await openApp();
          await frame.locator('[data-section="settings"]').click();
          await frame.locator("#rules-configure").click();
          native(
            "rules-approve",
            await expectation("rules-expected", {
              kind: "rules",
              declaration: manifest.permissions.transactions,
            }),
          );
          await settle();
        },
      );
      await check(
        "actual offline package upgrade 0.1.0 to 0.2.0 preserves canonical identities and rows",
        async () => {
          await frame.locator('[data-section="settings"]').click();
          let baseline = await fs
            .readFile(path.join(owner.runRoot, "upgrade-before.json"), "utf8")
            .then(JSON.parse)
            .catch((error) => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
          if (!baseline) {
            baseline = {
              bindings: await frame.locator("#model-bindings").textContent(),
              packages: await frame
                .locator("#terms-package option")
                .evaluateAll((options) =>
                  options
                    .filter((o) => o.value)
                    .map((o) => ({ id: o.value, label: o.textContent })),
                ),
            };
            await expectation("upgrade-before", baseline);
          }
          await frame.locator("#back").click({ noWaitAfter: true });
          await page.getByTestId("nav-plugins").click();
          await page
            .locator(".plugin-row")
            .filter({ hasText: "pmvt.project-manager" })
            .click();
          if (
            (await page.locator(".plugin-row.active").textContent()).includes(
              "v0.1.0",
            )
          ) {
            await fs.writeFile(
              path.join(owner.controls, "plugin-source.txt"),
              path.join(owner.runRoot, "task3.vtplugin"),
            );
            await page.getByTestId("plugin-upgrade").click();
            await page.getByTestId("plugin-install-plan").waitFor();
            await page
              .getByTestId("plugin-install-commit")
              .click({ noWaitAfter: true });
            await page
              .getByTestId("plugin-install-plan")
              .waitFor({ state: "hidden" });
            result.upgradeAction = "applied-this-process";
          } else
            result.upgradeAction =
              "verified-already-applied-from-earlier-process";
          await page
            .locator(".plugin-row.active")
            .filter({ hasText: "pmvt.project-manager · v0.2.0" })
            .waitFor();
          await page
            .getByRole("button", { name: "运行", exact: true })
            .click({ noWaitAfter: true });
          frame = page.frameLocator("iframe");
          await frame
            .locator("#model-state")
            .filter({ hasText: /completed|unconfigured/ })
            .waitFor({ state: "attached" });
          await confirmModelGrant();
          assert.equal(
            await frame.locator("#model-bindings").textContent(),
            baseline.bindings,
          );
          await frame.locator('[data-section="settings"]').click();
          await frame.locator("#rules-configure:not([disabled])").click();
          native(
            "rules-approve",
            await expectation("rules-expected", {
              kind: "rules",
              declaration: manifest.permissions.transactions,
            }),
          );
          await settle();
          await frame.locator('[data-section="projects"]').click();
          await selectEntity("packages");
          assert.equal(
            await frame
              .locator("#record-list button")
              .filter({ hasText: "QA-PKG-" })
              .count(),
            2,
          );
          assert.deepEqual(
            await frame
              .locator("#terms-package option")
              .evaluateAll((options) =>
                options
                  .filter((o) => o.value)
                  .map((o) => ({ id: o.value, label: o.textContent })),
              ),
            baseline.packages,
          );
          const versions = await frame
            .locator("#terms-version option")
            .allTextContents();
          assert.ok(
            versions.some((v) => v.includes("QA-PKG-600")) &&
              versions.some((v) => v.includes("QA-PKG-400")),
          );
        },
      );
      await check(
        "upgrade preserves user table and extension definition including default and renamed field",
        async () => {
          await frame.locator("#back").click({ noWaitAfter: true });
          await page.getByTestId("nav-tables").click();
          const baseline = JSON.parse(
            await fs.readFile(
              path.join(owner.runRoot, "user-extension-before.json"),
              "utf8",
            ),
          );
          assert.equal(
            await page.locator(".table-row[data-table-id]").count(),
            baseline.tableCount,
          );
          assert.equal(
            await page
              .getByTestId("sidebar-table-name")
              .filter({ hasText: /^QA用户独立表$/ })
              .count(),
            1,
          );
          await page
            .locator(`[data-table-id="${projectTable}"] .table-select`)
            .click();
          await page.getByTestId("toolbar-field-manager").click();
          await page
            .getByRole("button", {
              name: "设置字段 QA用户修改名称",
              exact: true,
            })
            .waitFor();
          await page
            .getByRole("button", { name: "设置字段 QA用户备注", exact: true })
            .click();
          assert.equal(
            await page
              .getByTestId("field-default-text")
              .locator("input")
              .inputValue(),
            "合成扩展默认值",
          );
          await page.getByTestId("field-close-button").click();
          await assertUserRow(
            JSON.parse(
              await fs.readFile(
                path.join(owner.runRoot, "user-row-before.json"),
                "utf8",
              ),
            ),
          );
          await openApp();
          await frame.locator('[data-section="settings"]').click();
          await frame.locator("#rules-configure").click();
          native(
            "rules-approve",
            await expectation("rules-expected", {
              kind: "rules",
              declaration: manifest.permissions.transactions,
            }),
          );
          await settle();
          await frame.locator('[data-section="projects"]').click();
        },
      );
      result.notRun = result.notRun.filter((item) => !item.includes("异名表"));
      result.notRun.push("异名表手动映射");
      await check(
        "unknown and explicit zero persist and reload as different draft values",
        async () => {
          const made = await terms("QA-PKG-600", "600", { confirm: false });
          await frame.locator("#terms-r5").fill("");
          await frame.locator("#terms-save").click();
          await confirmTransaction();
          const draft = made.draftId;
          await frame.locator("#terms-draft").selectOption(draft);
          assert.equal(await frame.locator("#terms-r5").inputValue(), "");
          await frame.locator("#terms-r5").fill("0");
          await frame.locator("#terms-save").click();
          await confirmTransaction();
          await frame.locator("#terms-draft").selectOption(draft);
          assert.equal(await frame.locator("#terms-r5").inputValue(), "0");
          assert.equal(
            await frame.locator("#terms-confirm").isDisabled(),
            true,
          );
        },
      );
      await check(
        "immutable warranty versions retain 12 and 24 month due projections",
        async () => {
          await selectEntity("packages");
          await frame
            .locator("#record-list button")
            .filter({ hasText: "QA-PKG-600" })
            .click();
          await frame.locator("#field-acceptance_date").fill("2026-01-31");
          await frame.locator("#record-save").click();
          await confirmTransaction();
          const first = await terms("QA-PKG-600", "600", {
            warranty: "12",
            guarantee: true,
          });
          const second = await terms("QA-PKG-600", "600", { warranty: "24" });
          await frame.locator("#terms-version").selectOption(first.versionId);
          await frame
            .locator("#terms-history")
            .filter({ hasText: "2027-01-31" })
            .waitFor();
          assert.match(
            await frame.locator("#terms-history").textContent(),
            /保函替代 约定是（不代表到账）/,
          );
          await frame.locator("#terms-version").selectOption(second.versionId);
          await frame
            .locator("#terms-history")
            .filter({ hasText: "2028-01-31" })
            .waitFor();
        },
      );
      result.notRun = result.notRun.filter((item) => !item.includes("质保"));
      await check(
        "special 101 percent terms require explicit basis and retain nominal guarantee ratio",
        async () => {
          const made = await terms("QA-PKG-400", "400", {
            ratios: ["0.1", "0.4", "0.3", "0.15", "0.06"],
            special: true,
            guarantee: true,
          });
          await frame.locator("#terms-version").selectOption(made.versionId);
          await frame
            .locator("#terms-history")
            .filter({ hasText: "24.00" })
            .waitFor();
          const history = await frame.locator("#terms-history").textContent();
          assert.match(history, /依据：QA-AGR/);
          assert.match(history, /6\.00% × 400\.00 = 24\.00/);
          assert.match(history, /约定是（不代表到账）/);
        },
      );
      result.notRun = result.notRun.filter(
        (item) => !item.includes("特殊条款"),
      );
      await check(
        "Host-selected light and dark theme and narrow WebView layout",
        capturePresentation,
      );
      result.notRun = result.notRun.filter(
        (item) => !item.includes("冷重开") && !item.includes("亮暗"),
      );
      result.status = "passed-reopen-upgrade";
    }
  } else {
    await check("create isolated synthetic workspace", async () => {
      await page
        .getByRole("button", { name: "创建第一个工作区", exact: true })
        .click();
      await page
        .getByPlaceholder("例如：季度规划")
        .fill(`QA-${owner.runId.slice(0, 8)}`);
      await page
        .getByRole("button", { name: "在默认位置创建", exact: true })
        .click();
      await page
        .getByRole("button", {
          name: `打开工作区 QA-${owner.runId.slice(0, 8)}`,
          exact: true,
        })
        .click();
      await page.getByTestId("nav-plugins").waitFor({ timeout: 90000 });
      const registry = JSON.parse(
        await fs.readFile(
          path.join(owner.dataRoot, "shell/workspace-registry-v2.json"),
          "utf8",
        ),
      );
      assert.equal(registry.workspaces.length, 1);
      assert.ok(
        path
          .resolve(registry.workspaces[0].selectedRoot)
          .startsWith(path.resolve(owner.dataRoot) + path.sep),
      );
    });
    await check(
      "install actual version-only compatibility baseline through Host picker and plan",
      async () => {
        await fs.writeFile(
          path.join(owner.controls, "plugin-source.txt"),
          path.join(owner.runRoot, "baseline.vtplugin"),
        );
        await page.getByTestId("nav-plugins").click();
        await page
          .getByTestId("plugin-install-package")
          .waitFor({ timeout: 90000 });
        await page
          .getByTestId("plugin-install-package")
          .click({ timeout: 90000 });
        await page.getByTestId("plugin-install-plan").waitFor();
        await page
          .getByTestId("plugin-install-commit")
          .click({ noWaitAfter: true });
        await page
          .getByTestId("plugin-install-plan")
          .waitFor({ state: "hidden" });
        await page
          .getByRole("button", { name: "运行", exact: true })
          .click({ noWaitAfter: true });
        frame = page.frameLocator("iframe");
        await frame
          .locator("#model-state")
          .filter({ hasText: /unconfigured/ })
          .waitFor({ state: "attached", timeout: 30000 });
      },
    );
    const modelExpected = await expectation("model-expected", {
      kind: "model",
      model: manifest.permissions.model,
    });
    await check(
      "cancel native model creation without assuming rollback",
      async () => {
        await frame.locator('[data-section="settings"]').click();
        await frame.locator("#model-create").click();
        native("model-cancel", modelExpected);
        await frame
          .locator("#model-state")
          .filter({ hasText: /unconfigured/ })
          .waitFor({ state: "attached" });
      },
    );
    await check("create complete native model", async () => {
      await frame.locator("#model-create:not([disabled])").click();
      native("model-confirm", modelExpected);
      await frame
        .locator("#model-state")
        .filter({ hasText: /completed/ })
        .waitFor({ state: "attached", timeout: 120000 });
    });
    await check(
      "register actual persistent rules with native confirmation",
      async () => {
        await frame.locator("#rules-configure:not([disabled])").click();
        native(
          "rules-approve",
          await expectation("rules-expected", {
            kind: "rules",
            declaration: manifest.permissions.transactions,
          }),
        );
        await settle();
        await frame.locator('[data-section="projects"]').click();
      },
    );
    await check("discarding a prepared insertion leaves no business record", async () => {
      await saveRecord(
        "parties",
        { code: "QA-CANCEL", name: "合成取消记录", kind: "customer" },
        { discard: true },
      );
      assert.equal(
        await frame
          .locator("#record-list button")
          .filter({ hasText: "QA-CANCEL" })
          .count(),
        0,
      );
    });
    await check("save party and project", async () => {
      await saveRecord("parties", {
        code: "QA-CUSTOMER",
        name: "合成客户",
        kind: "customer",
      });
      await saveRecord("projects", { code: "QA-PROJECT", name: "合成项目" });
    });
    await page.screenshot({
      path: path.join(owner.runRoot, "first-synthetic-records.png"),
      fullPage: true,
    });
    await check("save agreement and two independent packages", async () => {
      const customer = await relatedId("agreements", "customer", "QA-CUSTOMER");
      await saveRecord("agreements", {
        code: "QA-AGR",
        name: "合成合同",
        kind: "contract",
        currency: "CNY",
        customer,
      });
      const project = await relatedId("packages", "project", "QA-PROJECT");
      await saveRecord("packages", {
        code: "QA-PKG-600",
        name: "合成包件600",
        project,
      });
      await saveRecord("packages", {
        code: "QA-PKG-400",
        name: "合成包件400",
        project,
      });
    });
    await check(
      "late agreement binding keeps both package identities",
      async () => {
        const before = await frame
          .locator("#terms-package option")
          .evaluateAll((options) =>
            options
              .filter((o) => o.value)
              .map((o) => ({ id: o.value, label: o.textContent })),
          );
        const agreement = await relatedId(
          "package_agreement_bindings",
          "agreement",
          "QA-AGR",
        );
        for (const code of ["QA-PKG-600", "QA-PKG-400"]) {
          const packageId = await relatedId(
            "package_agreement_bindings",
            "package",
            code,
          );
          assert.equal(
            packageId,
            before.find((item) => item.label.includes(code)).id,
          );
          await saveRecord("package_agreement_bindings", {
            package: packageId,
            agreement,
            bound_date: "2026-01-01",
          });
        }
        const after = await frame
          .locator("#terms-package option")
          .evaluateAll((options) =>
            options
              .filter((o) => o.value)
              .map((o) => ({ id: o.value, label: o.textContent })),
          );
        assert.deepEqual(after, before);
        await selectEntity("packages");
        for (const code of ["QA-PKG-600", "QA-PKG-400"]) {
          await frame
            .locator("#record-list button")
            .filter({ hasText: code })
            .click();
          await frame
            .locator("#record-detail")
            .filter({ hasText: "合同归属：QA-AGR" })
            .waitFor();
        }
      },
    );
    await check(
      "600/400 bases and independent ten-percent stage amounts",
      async () => {
        await terms("QA-PKG-600", "600");
        await terms("QA-PKG-400", "400");
        const versions = await frame
          .locator("#terms-version option")
          .evaluateAll((options) =>
            options
              .filter((o) => o.value)
              .map((o) => ({ value: o.value, text: o.textContent })),
          );
        for (const [code, amount] of [
          ["QA-PKG-600", "60.00"],
          ["QA-PKG-400", "40.00"],
        ]) {
          await frame
            .locator("#terms-version")
            .selectOption(versions.find((v) => v.text.includes(code)).value);
          await frame
            .locator("#terms-history")
            .filter({ hasText: amount })
            .waitFor();
          assert.match(
            await frame.locator("#terms-history").textContent(),
            /待确认/,
          );
        }
      },
    );
    await check(
      "101 percent and unknown/zero remain explicit drafts",
      async () => {
        await terms("QA-PKG-600", "600", {
          ratios: ["0.1", "0.4", "0.3", "0.15", "0.06"],
          confirm: false,
        });
        assert.equal(await frame.locator("#terms-confirm").isDisabled(), true);
        await frame.locator("#terms-r5").fill("");
        assert.equal(await frame.locator("#terms-confirm").isDisabled(), true);
        await frame.locator("#terms-r5").fill("0");
        assert.equal(await frame.locator("#terms-r5").inputValue(), "0");
      },
    );
    await page.screenshot({
      path: path.join(owner.runRoot, "main-chain.png"),
      fullPage: true,
    });
    result.status = "passed-main-chain";
  }
} catch (error) {
  result.status = "failed";
  result.error = error.stack ?? String(error);
  if (frame) {
    result.sdkErrors = await frame.locator("body").evaluate(() =>
      (window.__pmvtModelEvidence ?? []).filter(entry => entry.reply?.error).map(entry => ({
        at: entry.at, requestId: entry.reply.requestId, code: entry.reply.error.code,
      })),
    ).catch(() => null);
    result.ui = {};
    for (const id of [
      "status",
      "record-feedback",
      "blocked-write",
      "error",
      "model-state",
      "transaction-state",
      "terms-feedback",
      "delivery-feedback",
      "delivery-unallocated",
      "invoice-feedback",
      "invoice-notice",
      "report-feedback",
      "report-file-state",
      ...(overviewPerf ? ["ov-feedback", "ov-metrics-state", "ov-read-details"] : []),
    ])
      result.ui[id] = await frame
        .locator("#" + id)
        .textContent({ timeout: 500 })
        .catch(() => null);
  }
  if (page)
    await page
      .screenshot({
        path: path.join(owner.runRoot, "failure.png"),
        fullPage: true,
      })
      .catch(() => {});
  process.exitCode = 1;
} finally {
  result.finishedAt = new Date().toISOString();
  await fs.writeFile(resultFile, JSON.stringify(result, null, 2));
  if (context && !tracingStopped && !overviewPerf)
    await context.tracing
      .stop({
        path: path.join(
          owner.runRoot,
          owner.phase && owner.phase !== "main"
            ? `${owner.phase}-trace.zip`
            : "trace.zip",
        ),
      })
      .catch(() => {});
  if (browser?.isConnected()) await browser.close();
  console.log(JSON.stringify(result, null, 2));
}
