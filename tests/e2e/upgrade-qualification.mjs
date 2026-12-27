import { baselineManifest } from "../helpers/baselines.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { loadQualification, assertCompleteBindings, assertRetainedBindings } from "./qualification.mjs";
import { runPlanningFlow } from "./planning-flow.mjs";
import { awaitPreparedRequestId, runDeliveryFlow } from "./delivery-flow.mjs";
import { runInvoiceFlow, seedInvoicePredecessor, assertQualificationPreserved } from "./invoice-flow.mjs";
import { runOverviewFlow } from "./overview-flow.mjs";
import { verifyLargeWorkspace } from "./large-workspace.mjs";
import { exerciseBatch, prepareSingleRow, verifySavedList, verifyPendingList } from "./material-list-flow.mjs";
import { checkBusinessPreview } from "./business-preview.mjs";
import { runReportFlow, observeReportReceipts } from "./report-flow.mjs";
import { modelObserver, verifyProjectRead } from "./model-scenarios.mjs";

export async function runUpgradeQualification({
  page, owner, repo, native, hostRead, receiptRequired, observeTable, expectation, check,
  saveRecord, confirmTransaction, relatedId, settle, setFrame, setHostTheme, interruptApplied,
}) {
  const input = await loadQualification(repo, owner.qualificationFile);
  assert.equal(input.platformSha, owner.pin);
  const prefix = owner.phase, cold = prefix.endsWith("-cold"), upgrading = prefix.includes("upgrade");
  const pluginId = input.old.manifest.pluginId;
  const workspaceName = "QA-QUAL-" + owner.runId.slice(0, 8);
  let frame;
  const stateFile = path.join(owner.runRoot, "qualification-seed.json");
  const large = process.env.PMVT_LARGE_WORKSPACE === "1" && input.profile === "overview"
    && (prefix === "qualification-fresh" || prefix === "qualification-fresh-cold");
  const list = input.profile === "overview" && !large && (prefix === "qualification-fresh" || prefix === "qualification-fresh-cold");
  const listTools = current => ({ page, frame, owner, settle, saveRecord, observed, expectation, confirmTransaction,
    bindings: current.bindings, schema, rows });
  const largeRun = (current, saved) => verifyLargeWorkspace({ page, frame, owner,
    settle, saveRecord, observedReply, expectation, check, bindings:current.bindings, schema, rows }, saved);
  const schema = async tableId => { observeTable(tableId); return hostRead("schema.getTable", { tableId }); };
  const rows = async tableId => { observeTable(tableId); const result = (await hostRead("query.page", { tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } })).rows; assert.ok(result.length < 100, "Refusing truncated qualification evidence"); return result; };
  const evidence = () => frame.locator("body").evaluate(() => window.__pmvtModelEvidence ?? []);
  async function observedReply(predicate, after = 0, timeout = 30000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const entries = await evidence(), found = entries.filter(item => item.at >= after && predicate(item.reply)).at(-1);
      if (found) return found.reply;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error("No matching actual formal SDK response; preserve the owned request and progress");
  }
  async function observed(predicate, after, timeout) {
    return (await observedReply(predicate, after, timeout)).result;
  }
  async function settings() {
    await frame.locator('#workspace[aria-busy="false"]').waitFor({ state: "attached", timeout: 180000 });
    await frame.locator('[data-section="settings"]').click();
  }
  async function launch() {
    await page.getByTestId("nav-plugins").click();
    await page.locator(".plugin-row").filter({ hasText: pluginId }).click();
    await page.getByRole("button", { name: "运行", exact: true }).click();
    frame = page.frameLocator("iframe"); setFrame(frame);
    await frame.locator("#model-state").waitFor({ state: "attached" });
  }
  async function open() {
    await launch();
    if (receiptRequired) {
      // CDP 连接前创建的预热文档不能补装回执监听。只允许在办理前、无待处理请求时从真实入口重开一次。
      const inspect = () => frame.locator("body").evaluate(() => {
        const observer = window.__pmvtReceiptObserver;
        return observer ? { registered: observer.registered, readyState: observer.readyState } : null;
      });
      if (!await inspect()) await check("retire an already warm surface before any transaction and reopen with the receipt observer", async () => {
        await frame.locator('#workspace[aria-busy="false"]').waitFor({ state: "attached", timeout: 180000 });
        assert.equal(await frame.locator("#transaction-identity").textContent(), "", "Preserve the existing request");
        const original = await page.locator("iframe").elementHandle();
        await page.getByTestId("plugin-app-return").click();
        await page.waitForFunction(element => !element.isConnected, original);
        await original.dispose();
        await launch();
      });
      assert.deepEqual(await inspect(), { registered: true, readyState: "loading" }, "Receipt observer must precede SDK execution before qualification begins");
    }
    // 非中断阶段允许在已预热的文档中从此处开始观察后续模型读取。
    await frame.locator("body").evaluate(modelObserver);
  }
  async function readModel(manifest) {
    await settings();
    const marker = Date.now();
    await frame.locator("#model-read").click();
    return observed(reply => reply.result?.contract === "vibetable.plugin-model.v1"
      && (reply.result.status === "unconfigured" || reply.result.model?.version === manifest.permissions.model.version), marker);
  }
  // 在当前正式包中只预览一次物料改名。冷重开要从宿主取回原计划，不借用原表单。
  async function prepareMaterialEdit(originalId) {
    const at = id => frame.locator("#" + id);
    await at("entity-select").selectOption("materials");
    const row = at("record-list").locator('button[data-record="' + originalId + '"]');
    await row.press("Enter");
    await settle();
    assert.equal(await at("field-code").inputValue(), "QA-QUAL-MATERIAL");
    assert.equal(await at("field-name").inputValue(), "合成完整模型物料");
    const code = "QA-QUAL-MATERIAL-01";
    const name = "冷重开仅核对，不改名 · " + "合成耐磨组件与随附连接件".repeat(5) + "（末项）";
    await at("field-code").fill(code);
    await at("field-name").fill(name);
    await at("record-save").click();
    const requestId = await awaitPreparedRequestId(frame);
    const preview = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "prepared");
    const [op] = preview.plan.operations;
    assert.equal(preview.plan.operations.length, 1);
    assert.equal(op.entity, "materials");
    assert.equal(op.kind, "update");
    assert.equal(op.recordId, originalId);
    assert.ok(op.expectedDigest);
    assert.equal(op.values.code, code);
    assert.equal(op.values.name, name);
    assert.ok(preview.previewRevision > 0);
    await settings();
    await checkBusinessPreview({ page, frame, owner, expectation }, preview, "material-hot");
    return { requestId, plan: preview.plan, revision: preview.previewRevision };
  }

  async function restoreMaterialPreview(original) {
    const label = list ? "material-list-preview-cold" : "catalog-preview-cold";
    const at = id => frame.locator("#" + id);
    const ready = () => frame.locator('#workspace[aria-busy="false"]').waitFor({ state: "attached" });
    await ready();
    assert.equal(await at("transaction-identity").textContent(), original.requestId);
    assert.equal(await at("transaction-submit").isDisabled(), true);
    assert.equal(await at("transaction-discard").isDisabled(), true);
    await at("transaction-recover").click();
    await ready();
    const prepared = reply => reply.result?.requestId === original.requestId && reply.result.status === "prepared";
    const status = await observed(prepared);
    assert.deepEqual(status.plan, original.plan);
    assert.equal(status.previewRevision, original.revision);
    assert.equal(await at("transaction-submit").isDisabled(), true);
    assert.equal(await at("transaction-discard").isEnabled(), true);
    await at("transaction-refresh").click();
    await ready();
    const refreshed = await observed(reply => prepared(reply) && reply.result.previewRevision > original.revision);
    assert.deepEqual(refreshed.plan, original.plan);
    assert.equal(await awaitPreparedRequestId(frame), original.requestId);
    const effects = await at("transaction-effects").textContent();
    if (list) {
      assert.equal(refreshed.plan.operations.length, 1);
      assert.equal(refreshed.plan.operations[0].kind, "create");
      assert.equal(refreshed.plan.operations[0].entity, "materials");
      assert.match(effects, /^insert · /m);
      await verifyPendingList(frame);
    } else {
      assert.ok(effects.split("\n").some(line => line.startsWith("update · ") && line.endsWith(" / " + original.plan.operations[0].recordId)));
      await checkBusinessPreview({ page, frame, owner, expectation }, refreshed, "material-cold");
    }
    await at("transaction-summary").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, label + ".png") });
    await at("transaction-discard").click();
    await ready();
    assert.equal(await at("transaction-identity").textContent(), "");
    assert.equal(await at("transaction-submit").isDisabled(), true);
    await expectation(label, { requestId: original.requestId, original: status.previewRevision,
      refreshed: refreshed.previewRevision, samePlan: true, discarded: true });
    await frame.locator('[data-section="projects"]').click();
  }

  async function rules(manifest, bindings, pendingMaterial) {
    await settings();
    const marker = Date.now();
    const declaration = structuredClone(manifest.permissions.transactions);
    for (const rule of declaration.rules) {
      if (rule.kind === "atMostOne") {
        rule.fieldIds = Object.fromEntries(rule.fields.map(key => {
          const id = bindings[rule.entity].fields[key];
          assert.ok(id, rule.entity + "." + key);
          return [key, id];
        }));
      }
      const paths = rule.kind === "sameTarget" ? rule : rule.currentWhen;
      if (!paths) continue;
      for (const path of [paths.left, paths.right]) {
        let entity = rule.entity;
        for (const hop of path) {
          Object.assign(hop, { tableId: bindings[entity].tableId, fieldId: bindings[entity].fields[hop.field], targetTableId: bindings[hop.target].tableId });
          assert.ok(hop.fieldId, "Every expected native path must use a confirmed physical field");
          entity = hop.target;
        }
      }
    }
    await frame.locator("#rules-configure:not([disabled])").click();
    native("rules-approve", await expectation(prefix + "-rules", { kind: "rules", declaration }));
    await observed(reply => reply.result?.contract === "vibetable.plugin-transactions.v1"
      && reply.result.status === "configured" && reply.result.version === manifest.permissions.transactions.version, marker);
    if (pendingMaterial) await restoreMaterialPreview(pendingMaterial);
    await settle();
  }
  async function verifySchemas(manifest, state, previousBindings) {
    for (const entity of manifest.permissions.model.entities) {
      const binding = state.bindings[entity.key], actual = await schema(binding.tableId);
      for (const field of entity.fields) {
        const match = actual.fields.filter(item => item.identity.fieldId === binding.fields[field.key]);
        assert.equal(match.length, 1, "Every completed logical field needs one real canonical schema field");
        assert.equal(match[0].logicalType, field.type);
      }
      if (!(entity.key in previousBindings))
        assert.equal((await rows(binding.tableId)).length, 0, "New model tables cannot contain invented business data");
    }
  }
  async function configure(manifest, previousBindings = {}) {
    await settings();
    const modelReply = reply => reply.result?.contract === "vibetable.plugin-model.v1"
      && reply.result.model?.version === manifest.permissions.model.version;
    let state, partial;
    do {
      const marker = Date.now();
      await frame.locator("#model-create:not([disabled])").click({ noWaitAfter: true });
      native("model-confirm", await expectation(prefix + (partial ? "-resume-" + partial.completed : "-model"), {
        kind: "model", pluginId, model: manifest.permissions.model, exactModel: true,
        previousBindings: partial?.bindings ?? previousBindings,
      }));
      const terminal = await observedReply(reply => reply.error || (modelReply(reply) && reply.result.status === "completed"), marker, 125000);
      if (terminal.error) {
        await expectation(prefix + "-configure-error-" + (partial?.completed ?? 0), {
          code: terminal.error.code, previousRequestId: partial?.requestId, completed: partial?.completed ?? 0,
        });
        assert.equal(terminal.error.code, "plugin_timeout", "Unexpected native configure error");
        // 先由真实设置页读回已落盘的进度；只有原请求取得新进展才能人工确认继续。
        const statusMarker = Date.now();
        await frame.locator("#model-status:not([disabled])").click();
        state = await observed(modelReply, statusMarker);
        await expectation(prefix + "-progress-" + state.completed, { status: state.status, requestId: state.requestId,
          completed: state.completed, total: state.total, errorCode: state.errorCode });
      } else state = terminal.result;
      if (partial) {
        assert.equal(state.requestId, partial.requestId, "Resume must reuse the original host model request");
        assert.equal(state.total, partial.total);
        assertRetainedBindings(partial.bindings, state.bindings);
      }
      if (state.status === "completed") break;
      assert.equal(state.status, "partial");
      assert.equal(state.errorCode, "plugin_timeout");
      assert.ok(state.requestId && state.completed > (partial?.completed ?? 0) && state.completed < state.total);
      partial = state;
    } while (partial);
    assertCompleteBindings(manifest.permissions.model, state);
    assertRetainedBindings(previousBindings, state.bindings);
    await verifySchemas(manifest, state, previousBindings);
    const plan = JSON.parse((await fs.readFile(path.join(owner.runRoot, "qualification-model-plan.json"), "utf8")).replace(/^\uFEFF/, ""));
    for (const [entity, binding] of Object.entries(plan.bindings)) {
      if (binding.tableId !== "尚未选择") assert.equal(state.bindings[entity].tableId, binding.tableId);
      for (const [key, id] of Object.entries(binding.fields))
        if (id !== "新建") assert.equal(state.bindings[entity].fields[key], id);
    }
    await expectation(prefix + "-completed-native-plan", { plan, state });
    return state;
  }
  async function install(item, upgrade = false) {
    const rechecked = await loadQualification(repo, owner.qualificationFile);
    assert.deepEqual(rechecked, input, "Prepared package/source changed during the owned run");
    await fs.writeFile(path.join(owner.controls, "plugin-source.txt"), item.archive);
    await page.getByTestId("nav-plugins").click();
    if (upgrade) await page.locator(".plugin-row").filter({ hasText: pluginId }).click();
    await page.getByTestId(upgrade ? "plugin-upgrade" : "plugin-install-package").click();
    await page.getByTestId("plugin-install-plan").waitFor();
    const plan = page.getByTestId("plugin-install-plan");
    const title = plan.locator(".plan-title strong");
    assert.ok((await title.textContent()).includes(item.manifest.displayName["zh-CN"]));
    assert.equal((await title.locator("code").textContent()).trim(), item.manifest.version);
    const text = await plan.textContent();
    await expectation(prefix + (upgrade ? "-upgrade-inspect" : "-install-inspect"), { archive: item.archive, source: item.source, manifest: item.manifest, visibleInspection: text });
    await page.getByTestId("plugin-install-commit").click({ noWaitAfter: true });
    await page.getByTestId("plugin-install-plan").waitFor({ state: "hidden" });
    await page.locator(".plugin-row").filter({ hasText: pluginId + " · v" + item.manifest.version }).waitFor();
    await open();
  }
  async function capture(bindings, previous = null) {
    const result = {};
    for (const [entity, binding] of Object.entries(bindings)) {
      const actual = await schema(binding.tableId);
      const keys = previous?.[entity]?.fields.map(field => field.identity.fieldId);
      const fields = actual.fields.filter(field => !keys || keys.includes(field.identity.fieldId)).map(field => ({
        identity: field.identity, displayName: field.displayName, logicalType: field.logicalType,
        nullable: field.nullable ?? null, constraints: field.constraints ?? null, storage: field.storage ?? null, value: field.value ?? null,
      })).sort((a, b) => a.identity.fieldId.localeCompare(b.identity.fieldId));
      const physical = fields.map(field => field.identity.physicalName);
      const data = (await rows(binding.tableId)).map(row => ({ id: row.id, cells: Object.fromEntries(physical.map(key => [key, { present: Object.hasOwn(row, key), value: row[key] ?? null }])) }))
        .sort((a, b) => a.id.localeCompare(b.id));
      result[entity] = { fields, rows: data };
    }
    return result;
  }
  async function assertPreserved(seed, current) {
    const actual = await capture(seed.oldBindings, seed.before);
    assert.deepEqual(actual, seed.before, "Upgrade/cold reopen changed old schema identities, renamed fields or raw values");
    assertRetainedBindings(seed.oldBindings, current.bindings);
    const extension = seed.userExtension;
    const manifest = input.candidate.manifest;
    const verifyEdit = prefix === "qualification-upgrade-cold" && input.profile === "overview";
    const verifyList = list && cold;
    if (verifyEdit) assert.ok(seed.pendingMaterial?.requestId);
    if (verifyList) assert.ok(seed.pendingList?.requestId && seed.materialBatch?.requestId);
    await rules(manifest, current.bindings, verifyEdit ? seed.pendingMaterial : verifyList ? seed.pendingList : undefined);
    if (verifyEdit || verifyList) {
      const after = await capture({ materials: seed.oldBindings.materials }, seed.before);
      assert.deepEqual(after.materials, seed.before.materials, "Refreshing or discarding changed an original material");
    }
    await verifyProjectRead(frame, settle, current.bindings.projects, extension);
    return actual;
  }
  async function hostInput(id, value) {
    const root = page.getByTestId(id), input = root.locator("input");
    await ((await input.count()) ? input : root).fill(value);
  }
  // Host 在 899px CSS 断点以下隐藏侧栏并改用工具栏紧凑表切换器：只走当前可见的正式入口。
  async function selectWorkspaceTable(tableId) {
    const row = page.locator('[data-table-id="' + tableId + '"] .table-select');
    const switcher = page.getByTestId("compact-table-switcher");
    await row.or(switcher).filter({ visible: true }).waitFor();
    if (await row.isVisible()) return row.click();
    const label = (await page.locator('[data-table-id="' + tableId + '"] [data-testid="sidebar-table-name"]').textContent()).trim();
    assert.ok(label, "Narrow layout must still publish the canonical table display name");
    const exact = new RegExp("^\\s*(?:" + label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")\\s*$");
    await switcher.hover();
    await page.locator(".n-dropdown-option-body__label").filter({ hasText: exact }).click();
    await switcher.locator(".compact-table-label").filter({ hasText: exact }).waitFor();
  }
  async function extendAndRename(state) {
    const tableId = state.bindings.projects.tableId;
    const before = await schema(tableId), name = before.fields.find(field => field.identity.fieldId === state.bindings.projects.fields.name);
    const code = before.fields.find(field => field.identity.fieldId === state.bindings.projects.fields.code);
    const record = (await rows(tableId)).find(row => row[code.identity.physicalName] === "QA-QUAL-PROJECT");
    assert.ok(name && code && record);
    await frame.locator("#back").click({ noWaitAfter: true });
    await page.getByTestId("nav-tables").click();
    await selectWorkspaceTable(tableId);
    await page.getByTestId("toolbar-field-manager").click();
    await page.getByRole("button", { name: "设置字段 " + name.displayName, exact: true }).click();
    await hostInput("field-display-name", "QA用户改名项目名称");
    await page.getByTestId("field-plan-button").click();
    await page.getByTestId("field-apply-button").click();
    await page.locator(".dirty-dot").waitFor({ state: "hidden" });
    await page.getByTestId("field-close-button").click();
    await page.getByTestId("field-display-name").waitFor({ state: "hidden" });
    await page.getByTestId("field-manager-create").click();
    await hostInput("field-display-name", "QA完整模型用户扩展");
    await page.getByTestId("field-logical-type").click();
    await page.locator(".n-base-select-option").filter({ hasText: /^单行文本$/ }).click();
    await page.getByTestId("field-plan-button").click();
    await page.getByTestId("field-apply-button").click();
    await page.locator(".dirty-dot").waitFor({ state: "hidden" });
    await page.getByTestId("field-display-name").waitFor({ state: "hidden" });
    const actual = await schema(tableId);
    const extra = actual.fields.find(field => field.displayName === "QA完整模型用户扩展");
    assert.equal(actual.fields.find(field => field.identity.fieldId === name.identity.fieldId).displayName, "QA用户改名项目名称");
    assert.ok(extra);
    await page.getByTestId("view-all-records").click();
    const cell = page.locator('.grid-wrapper[aria-busy="false"] .tabulator-row').filter({
      has: page.locator('.tabulator-cell[tabulator-field="' + code.identity.physicalName + '"]').filter({ hasText: /^QA-QUAL-PROJECT$/ }),
    }).locator('.tabulator-cell[tabulator-field="' + extra.identity.physicalName + '"].tabulator-editable');
    await cell.dblclick();
    const editor = cell.locator("input,textarea").first();
    await editor.fill("用户扩展原值必须保留");
    await editor.press("Enter");
    const deadline = Date.now() + 10000;
    while (!(await rows(tableId)).some(row => row.id === record.id && row[extra.identity.physicalName] === "用户扩展原值必须保留")) {
      if (Date.now() >= deadline) throw Error("Real Host extension edit did not persist");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await open();
    return { recordId: record.id, fieldId: extra.identity.fieldId, physicalName: extra.identity.physicalName };
  }
  async function seedRows(manifest, model) {
    await rules(manifest, model.bindings);
    await frame.locator('[data-section="projects"]').click();
    await saveRecord("projects", { code: "QA-QUAL-PROJECT", name: "完整模型升级前项目", owner: "QA负责人" });
    const project = await relatedId("packages", "project", "QA-QUAL-PROJECT");
    await saveRecord("packages", { code: "QA-QUAL-PACKAGE", name: "合成完整模型包件", project });
    await saveRecord("materials", { code: "QA-QUAL-MATERIAL", name: "合成完整模型物料", unit: "件" });
    const packageId = await relatedId("package_materials", "package", "QA-QUAL-PACKAGE");
    const material = await relatedId("package_materials", "material", "QA-QUAL-MATERIAL");
    await saveRecord("package_materials", { package: packageId, material, quantity: "", note: "QA-RAW-NULL" });
    await saveRecord("package_materials", { package: packageId, material, quantity: "10", note: "QA-RAW-TEXT" });
    const actual = await schema(model.bindings.package_materials.tableId);
    const physical = key => actual.fields.find(field => field.identity.fieldId === model.bindings.package_materials.fields[key]).identity.physicalName;
    const saved = await rows(model.bindings.package_materials.tableId);
    assert.equal(saved.length, 2);
    assert.equal(saved.find(row => row[physical("note")] === "QA-RAW-NULL")[physical("quantity")], null);
    assert.equal(saved.find(row => row[physical("note")] === "QA-RAW-TEXT")[physical("quantity")], "10");
  }
  async function workspaceIdentity() {
    const registry = JSON.parse((await fs.readFile(path.join(owner.dataRoot, "shell/workspace-registry-v2.json"), "utf8")).replace(/^\uFEFF/, ""));
    assert.equal(registry.workspaces.length, 1);
    const workspace = registry.workspaces[0];
    assert.ok(path.resolve(workspace.selectedRoot).startsWith(path.resolve(owner.dataRoot) + path.sep));
    const identity = JSON.parse((await fs.readFile(path.join(workspace.selectedRoot, ".vibetable/workspace.json"), "utf8")).replace(/^\uFEFF/, ""));
    assert.equal(identity.workspaceId, workspace.workspaceId);
    return { workspaceId: workspace.workspaceId, root: workspace.selectedRoot };
  }
  const reportsPhase = prefix === "qualification-reports-hot" || prefix === "qualification-reports-cold";
  const overviewPhase = prefix === "qualification-overview-hot" || prefix === "qualification-overview-cold";
  if (cold || reportsPhase || overviewPhase || ["qualification-planning-hot", "qualification-delivery-hot", "qualification-delivery-visual"].includes(prefix) || prefix.startsWith("qualification-invoice-")) {
    const seed = JSON.parse(await fs.readFile(stateFile, "utf8"));
    assert.deepEqual({ profile: seed.input.profile ?? "planning", ...seed.input }, input);
    assert.deepEqual(await workspaceIdentity(), seed.workspace);
    const openWorkspace = page.getByRole("button", { name: "打开工作区 " + workspaceName, exact: true });
    const activeWorkspace = page.getByTestId("workspace-switcher").filter({ hasText: workspaceName });
    await activeWorkspace.or(openWorkspace).first().waitFor();
    if (!await activeWorkspace.isVisible()) await openWorkspace.click();
    await activeWorkspace.waitFor();
    await page.getByTestId("nav-plugins").waitFor({ timeout: 90000 });
    if (overviewPhase) {
      assert.equal(input.profile, "overview");
      await setHostTheme(cold ? "深色" : "浅色");
      await open();
      const current = await readModel(input.candidate.manifest);
      assertCompleteBindings(input.candidate.manifest.permissions.model, current);
      assert.deepEqual(current.bindings, seed.current.bindings);
      assertRetainedBindings(seed.oldBindings, current.bindings);
      assert.equal(await frame.locator("#transaction-identity").textContent(), "");
      await rules(input.candidate.manifest, current.bindings);
      return runOverviewFlow({ page, frame, owner, workspace: seed.workspace, bindings: current.bindings, extension: seed.userExtension,
        hostRead, observeTable, check, saveRecord, confirmTransaction, observed, capture, openForProject: async () => {
          await frame.locator("#back").click({noWaitAfter: true});
          await page.getByTestId("nav-tables").click();
          await selectWorkspaceTable(current.bindings.projects.tableId);
          await open();
          await readModel(input.candidate.manifest);
          await rules(input.candidate.manifest,current.bindings);
        } });
    }
    if (reportsPhase) {
      assert.ok(["reports", "overview"].includes(input.profile), "Report phase requires a formal report-capable package");
      await page.context().addInitScript(observeReportReceipts);
      await setHostTheme(cold ? "深色" : "浅色");
      await open();
      await frame.locator("body").evaluate(observeReportReceipts);
      const current = await readModel(input.candidate.manifest);
      assertCompleteBindings(input.candidate.manifest.permissions.model, current);
      assert.deepEqual(current.bindings, seed.current.bindings);
      assertRetainedBindings(seed.oldBindings, current.bindings);
      assert.equal(await frame.locator("#transaction-identity").textContent(), "", "Report phases cannot consume a pending transaction");
      await rules(input.candidate.manifest, current.bindings);
      const business = Object.fromEntries(Object.entries(current.bindings).filter(([entity]) => !["report_editions", "report_parts"].includes(entity)));
      return runReportFlow({ page, frame, owner, workspace: seed.workspace, bindings: current.bindings, hostRead, observeTable, check,
        saveRecord, confirmTransaction, native, expectation, settle, observed, verifyOriginalRetention: input.profile === "overview",
        verifyDeliveryDraft: input.profile === "overview",
        verifyMaterialSearch: input.profile === "overview",
        verifyCatalogReferences: input.profile === "overview",
        verifyBudgetRollover: input.profile === "overview",
        verifyInvoiceRounding: input.profile === "overview" && !!seed.oldBindings.followup_cases, captureBusiness: () => capture(business) });
    }
    if (prefix.startsWith("qualification-planning-")) {
      await setHostTheme(cold ? "深色" : "浅色");
      await open();
      const current = await readModel(input.candidate.manifest);
      assertCompleteBindings(input.candidate.manifest.permissions.model, current);
      assert.deepEqual(current.bindings, seed.current.bindings);
      await rules(input.candidate.manifest, current.bindings);
      assert.equal(await frame.locator("html").getAttribute("data-theme"), cold ? "dark" : "light");
      if (cold) await page.setViewportSize({ width: 760, height: 1000 });
      return runPlanningFlow({ page, frame, owner, bindings: current.bindings, hostRead, observeTable, check, saveRecord, confirmTransaction, cold });
    }
    if (prefix.startsWith("qualification-delivery-")) {
      // Task5 requires its formal completed binding; no synthetic reply or fallback model.
      const visual = prefix === "qualification-delivery-visual";
      await setHostTheme(cold ? "深色" : "浅色");
      await open();
      const current = await readModel(input.candidate.manifest);
      assertCompleteBindings(input.candidate.manifest.permissions.model, current);
      assert.deepEqual(current.bindings, seed.current.bindings);
      if (visual) assert.equal(await frame.locator("#transaction-identity").textContent(), "",
        "Visual reopen cannot consume a pending request; run delivery-cold first");
      if (cold) {
        const recovery = JSON.parse(await fs.readFile(path.join(owner.runRoot, "delivery-flow-seed.json"), "utf8"));
        assert.equal(await frame.locator("#transaction-identity").textContent(), recovery.pendingRequestId);
        assert.equal(await frame.locator("#transaction-submit").isDisabled(), true, "Cold recovery cannot resubmit");
        const marker = Date.now();
        await frame.locator("#transaction-recover").click();
        const applied = await observed(reply => reply.result?.requestId === recovery.pendingRequestId && reply.result.status === "applied", marker);
        const interrupted = JSON.parse(await fs.readFile(path.join(owner.runRoot, "delivery-interrupted-receipt.json"), "utf8"));
        assert.equal(applied.receipt.changeSetId, interrupted.receipt.changeSetId);
        await frame.locator("#transaction-identity").filter({ hasText: /^$/ }).waitFor({ state: "attached" });
      }
      if (!visual) await rules(input.candidate.manifest, current.bindings);
      assert.equal(await frame.locator("html").getAttribute("data-theme"), cold ? "dark" : "light");
      return runDeliveryFlow({ page, frame, owner, bindings: current.bindings, hostRead, observeTable, check, saveRecord, confirmTransaction, native, expectation, interruptApplied,
        verifyRegistration: input.profile === "overview",
        presentationFrame: async label => {
          await frame.locator("#back").click({ noWaitAfter: true }); await setHostTheme(label); await open();
          if (!visual) await rules(input.candidate.manifest, current.bindings); return frame;
        }, cold, visual });
    }
    if (prefix.startsWith("qualification-invoice-")) {
      assert.ok(["invoice", "overview"].includes(input.profile), "Invoice phase requires a formal invoice-capable package");
      const visual = prefix === "qualification-invoice-visual";
      await setHostTheme(cold ? "深色" : "浅色"); await open();
      const current = await readModel(input.candidate.manifest);
      assertCompleteBindings(input.candidate.manifest.permissions.model, current);
      assert.deepEqual(current.bindings, seed.current.bindings);
      if (cold) {
        const hot = prefix.replace("qualification-", "").replace(/-cold$/, "-hot");
        const recovery = JSON.parse(await fs.readFile(path.join(owner.runRoot, hot + "-seed.json"), "utf8"));
        assert.equal(recovery.workspaceId, seed.workspace.workspaceId);
        assert.equal(recovery.runId, owner.runId);
        assert.ok(recovery.pendingRequestId, "No original request to recover; preserve the existing workspace");
        assert.equal(await frame.locator("#transaction-identity").textContent(), recovery.pendingRequestId);
        assert.equal(await frame.locator("#transaction-submit").isDisabled(), true, "Cold may only query the original request");
        const marker = Date.now(); await frame.locator("#transaction-recover").click();
        const applied = await observed(reply => reply.result?.requestId === recovery.pendingRequestId && reply.result.status === "applied", marker);
        const interrupted = JSON.parse(await fs.readFile(path.join(owner.runRoot, hot + "-interrupted-receipt.json"), "utf8"));
        assert.equal(applied.workspaceId, seed.workspace.workspaceId);
        assert.equal(applied.receipt.changeSetId, interrupted.receipt.changeSetId);
        await frame.locator("#transaction-identity").filter({ hasText: /^$/ }).waitFor({ state: "attached" });
      } else assert.equal(await frame.locator("#transaction-identity").textContent(), "", "Cannot start another operation with an unresolved request");
      if (!visual) await rules(input.candidate.manifest, current.bindings);
      assertRetainedBindings(seed.oldBindings,current.bindings);
      // Both fresh and upgrade phases preserve all Task5 fields plus the user's extension.
      const legacyBindings={},legacyBaseline={};
      const legacyModel = input.profile === "overview"
        ? baselineManifest("0.4.0").permissions.model
        : input.old.manifest.permissions.model;
      if (input.profile === "overview") {
        // Preserve the registered 0.6 seed as well as all 0.4 fields covered by invoice recovery.
        assertQualificationPreserved(seed.before, await capture(seed.oldBindings, seed.before));
      }
      for(const entity of legacyModel.entities){
        legacyBindings[entity.key]=current.bindings[entity.key];
        const original=seed.before[entity.key];
        const ids=new Set(entity.fields.map(field=>current.bindings[entity.key].fields[field.key]));ids.add(seed.userExtension.fieldId);
        const fields=("invoice_requests" in seed.oldBindings)?original.fields.filter(field=>ids.has(field.identity.fieldId)):original.fields;
        const physical=new Set(fields.map(field=>field.identity.physicalName));
        legacyBaseline[entity.key]={fields,rows:original.rows.map(row=>({...row,cells:Object.fromEntries(Object.entries(row.cells).filter(([key])=>physical.has(key)))}))};
      }
      const qualificationCapture=()=>capture(legacyBindings,legacyBaseline);
      assertQualificationPreserved(legacyBaseline,await qualificationCapture());
      return runInvoiceFlow({ qualificationBaseline:legacyBaseline, qualificationCapture, page, frame, owner, bindings: current.bindings, hostRead, observeTable, check, saveRecord, confirmTransaction, native, expectation, interruptApplied,
        presentationFrame: async label => {
          await frame.locator("#back").click({ noWaitAfter: true }); await setHostTheme(label); await open();
          if (!visual) await rules(input.candidate.manifest, current.bindings); return frame;
        } });
    }
    await check("cold real Host reads the same completed full-model canonical identities", async () => {
      await open();
      const current = await readModel(input.candidate.manifest);
      assertCompleteBindings(input.candidate.manifest.permissions.model, current);
      assert.deepEqual(current.bindings, seed.current.bindings);
      await verifySchemas(input.candidate.manifest, current, current.bindings);
      assert.equal(current.requestId, seed.current.requestId);
      const preserved = await assertPreserved(seed, current);
      await expectation(prefix + "-preserved", { current, preserved, input });
    });
    if (prefix === "qualification-fresh-cold") {
      assert.equal(!!seed.large, large, "请用相同的 PMVT_LARGE_WORKSPACE 设置恢复全新工作区");
      if (large) await largeRun(seed.current, seed.large);
      if (list) await check("冷重开核对 30 行实际物料、原值和回执，单行清单核验后放弃未写入", async () => {
        await verifySavedList(listTools(seed.current), seed.materialBatch);
      });
    }
  } else {
    await check("create an empty qualification workspace and install the exact prepared package", async () => {
      await page.getByRole("button", { name: "创建第一个工作区", exact: true }).click();
      await page.getByPlaceholder("例如：季度规划").fill(workspaceName);
      await page.getByRole("button", { name: "在默认位置创建", exact: true }).click();
      await page.getByRole("button", { name: "打开工作区 " + workspaceName, exact: true }).click();
      await page.getByTestId("nav-plugins").waitFor({ timeout: 90000 });
      await install(upgrading ? input.old : input.candidate);
    });
    let original, seed;
    await check("native exact model confirmation then real formal forms persist raw null/text and user edits", async () => {
      const manifest = upgrading ? input.old.manifest : input.candidate.manifest;
      original = await configure(manifest);
      await seedRows(manifest, original);
      if (upgrading && ["delivery", "invoice"].includes(input.profile)) {
        await runPlanningFlow({ page, frame, owner, bindings: original.bindings, hostRead, observeTable, check, saveRecord, confirmTransaction });
      }
      if (upgrading && input.profile === "invoice") {
        await seedInvoicePredecessor({ frame, confirmTransaction });
        const binding=original.bindings.delivery_lines, shape=await schema(binding.tableId);
        const physical=key=>shape.fields.find(field=>field.identity.fieldId===binding.fields[key]).identity.physicalName;
        const oldLines=await rows(binding.tableId);
        assert.equal(oldLines.length,2);assert.ok(oldLines.some(row=>row[physical("net_amount")]===null));assert.ok(oldLines.some(row=>row[physical("net_amount")]!==null&&BigInt(row[physical("net_amount")])===0n));
      }
      const userExtension = await extendAndRename(original);
      seed = { input, workspace: await workspaceIdentity(), oldBindings: original.bindings, before: await capture(original.bindings), userExtension };
      await expectation(prefix + "-before", seed);
    });
    let current = original;
    if (upgrading) {
      await check("formal " + input.old.manifest.version + " upgrades to the complete candidate with explicit model and rule grants", async () => {
        await frame.locator("#back").click({ noWaitAfter: true });
        await install(input.candidate, true);
        const waiting = await readModel(input.candidate.manifest);
        assert.equal(waiting.status, "unconfigured", "Installing a new model cannot silently grant it");
        current = await configure(input.candidate.manifest, original.bindings);
        await assertPreserved(seed, current);
      });
    } else await assertPreserved(seed, current);
    if (large) {
      seed.large = await largeRun(current);
      const after = await capture(seed.oldBindings, seed.before);
      for (const [entity, table] of Object.entries(seed.before))
        if (entity !== "materials") assert.deepEqual(after[entity], table, "补录物料不能修改 " + entity);
      seed.before = after;
    }
    if (list) {
      const tools = listTools(current);
      await check("从表格粘贴清单，修正重号，放弃后复核，一笔新增 30 项并新建普通项目", async () => {
        seed.materialBatch = await exerciseBatch(tools);
        const after = await capture(seed.oldBindings, seed.before);
        for (const [entity, table] of Object.entries(seed.before)) {
          const known = new Set(table.rows.map(row => row.id));
          const extra = entity === "materials" ? 30 : entity === "projects" ? 1 : 0;
          assert.equal(after[entity].rows.length, table.rows.length + extra, entity);
          assert.deepEqual(after[entity].fields, table.fields, entity);
          assert.deepEqual(after[entity].rows.filter(row => known.has(row.id)), table.rows, entity);
        }
        seed.before = after;
      });
      await check("按原 ID 回看物料并保留一行清单的待确认请求供冷重开", async () => {
        await verifySavedList(tools, seed.materialBatch);
        seed.pendingList = await prepareSingleRow(tools);
      });
    }
    if (upgrading && input.profile === "overview") {
      await check("预览已保存物料的改名，保留原请求供冷重开核对", async () => {
        assert.equal(seed.before.materials.rows.length, 1);
        seed.pendingMaterial = await prepareMaterialEdit(seed.before.materials.rows[0].id);
      });
    }
    await fs.writeFile(stateFile, JSON.stringify({ ...seed, current }, null, 2));
  }
  await page.screenshot({ path: path.join(owner.runRoot, prefix + ".png"), fullPage: true });
  return {
    status: "passed-" + prefix,
    candidateKind: input.candidate.kind, provenance: input.candidate.provenance,
    modelEntities: input.candidate.manifest.permissions.model.entities.length,
    modelFields: input.candidate.manifest.permissions.model.entities.reduce((sum, entity) => sum + entity.fields.length, 0),
    rules: input.candidate.manifest.permissions.transactions.rules.length,
    notRun: ["列批、定额与物料计划完整业务UI另测；本结果只证明完整schema与正式设置/SDK、旧数据和Host升级契约"],
  };
}
