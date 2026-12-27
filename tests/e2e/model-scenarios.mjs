import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";

// Only observes actual SDK responses; it never sends, modifies or resolves a message.
// 自包含脚本：既作为 init script 覆盖之后新建的文档，也可由调用方注入 Playwright 连接时已存在的插件帧（#596 预热包在 Q 自动恢复的工作区里后台帧可能早已存在）。
export function modelObserver() {
    if (window === window.top || !window.chrome?.webview?.addEventListener)
      return;
    if (window.__pmvtModelEvidence) return;
    const evidence = [];
    window.__pmvtModelEvidence = evidence;
    window.chrome.webview.addEventListener("message", (event) => {
      let reply = event.data;
      if (typeof reply === "string") {
        try {
          reply = JSON.parse(reply);
        } catch {
          return;
        }
      }
      const result = reply?.result;
      if (window.__pmvtProjectReads && (result?.contract === "vibetable.plugin-query-page.v2" ||
          result?.contract === "vibetable.plugin-snapshot.v1" || (result?.snapshotId && Array.isArray(result.chunks)))) {
        window.__pmvtProjectReads.push(structuredClone(result));
      }
      if (
        reply?.result?.contract?.startsWith("vibetable.plugin-") ||
        reply?.error
      ) {
        evidence.push({ at: Date.now(), reply: structuredClone(reply) });
        if (evidence.length > 1000) evidence.shift();
      }
    });
}

export async function installModelObserver(context) {
  await context.addInitScript(modelObserver);
  return modelObserver;
}

/** Scope raw snapshot batches to this inspection so performance runs don't clone the whole dataset. */
export async function verifyProjectRead(frame, settle, binding, extension) {
  await frame.locator('[data-section="projects"]').click();
  await frame.locator("#entity-select").selectOption("projects");
  await settle();
  const body = frame.locator("body");
  await body.evaluate(() => {
    if (!window.__pmvtModelEvidence) throw Error("No SDK observer for the project refresh");
    window.__pmvtProjectReads = [];
  });
  try {
    await frame.locator("#records-refresh").click();
    await settle();
    const replies = await body.evaluate(() => window.__pmvtProjectReads);
    assertProjectRead(replies, binding, extension);
  } finally {
    await body.evaluate(() => { delete window.__pmvtProjectReads; });
  }
}

export function assertProjectRead(replies, binding, extension) {
  const snapshots = replies.filter(reply => reply.contract === "vibetable.plugin-snapshot.v1");
  let rows;
  if (snapshots.length) {
    const matching = snapshots.filter(reply => reply.sources.some(source => source.collection === binding.tableId));
    assert.equal(matching.length, 1, "Expected the projects snapshot from this refresh");
    const { snapshotId, sources } = matching[0];
    const project = sources.find(source => source.collection === binding.tableId);
    assert.ok(snapshotId && project.complete);
    assert.deepEqual([...project.fields].sort(), ["id", ...Object.values(binding.fields)].sort(), "Project projection must match its authorized fields");
    const batches = replies.filter(reply => reply.snapshotId === snapshotId && Array.isArray(reply.chunks));
    assert.equal(batches.at(-1)?.next, null, "Missing final snapshot batch");
    const chunks = batches.flatMap(batch => batch.chunks).filter(chunk => chunk.collection === binding.tableId);
    assert.equal(chunks.at(-1)?.nextOffset, null, "Missing project rows");
    rows = chunks.flatMap(chunk => chunk.items);
    assert.equal(rows.length, project.filteredRows, "Incomplete project evidence");
  } else {
    const pages = replies.filter(reply => reply.contract === "vibetable.plugin-query-page.v2");
    assert.ok(pages.length, "Expected an actual SDK response to the project refresh");
    rows = pages.flatMap(page => page.items);
  }
  if (!extension) return assert.deepEqual(rows, [], "Repaired project table should be empty");
  assert.ok(rows.some(row => row.id === extension.recordId && binding.fields.code in row), "Missing original project row");
  assert.ok(rows.every(row => !(extension.fieldId in row) && !(extension.physicalName in row)), "User extension must not become a plugin grant");
}

export function assertSingleFieldChange(before, after, key, nextId) {
  assert.ok(["owner", "code"].includes(key));
  const expected = structuredClone(before);
  expected.projects.fields[key] = nextId;
  assert.deepEqual(
    after,
    expected,
    "Only the explicitly selected canonical field may change",
  );
}

export async function runFormalModelScenario({
  page,
  owner,
  manifest,
  native,
  hostRead,
  observeTable,
  expectation,
  check,
  saveRecord,
  settle,
  setFrame,
}) {
  const pluginId = "pmvt.project-manager";
  const model = manifest.permissions.model;
  assert.equal(model.entities.length, 16);
  assert.equal(
    model.entities.reduce((sum, e) => sum + e.fields.length, 0),
    168,
  );
  let frame;
  const prefix = owner.phase;
  async function evidence() {
    return frame
      .locator("body")
      .evaluate(() => window.__pmvtModelEvidence ?? []);
  }
  async function latestModel(after = 0) {
    const until = Date.now() + 30000;
    do {
      const entries = await evidence();
      const found = entries
        .filter(
          (e) =>
            e.at >= after &&
            e.reply.result?.contract === "vibetable.plugin-model.v1" &&
            (e.reply.result.status === "unconfigured" ||
              e.reply.result.model?.modelId === model.modelId) &&
            e.reply.result.bindings,
        )
        .at(-1);
      if (found) return found.reply.result;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < until);
    throw Error("No real formal-plugin SDK model response observed");
  }
  async function settings() {
    await frame.locator('[data-section="settings"]').click();
    await frame.locator("#model-read").waitFor();
  }
  async function read() {
    await settings();
    const marker = Date.now();
    await frame.locator("#model-read").click();
    const value = await latestModel(marker);
    await frame.locator('[data-section="projects"]:not([disabled])').waitFor();
    return value;
  }
  async function open() {
    await page.getByTestId("nav-plugins").click();
    await page.locator(".plugin-row").filter({ hasText: pluginId }).click();
    await page
      .getByRole("button", { name: "运行", exact: true })
      .click({ noWaitAfter: true });
    frame = page.frameLocator("iframe");
    setFrame(frame);
    await frame.locator("#model-state").waitFor({ state: "attached" });
    return latestModel();
  }
  async function schema(tableId) {
    observeTable(tableId);
    return hostRead("schema.getTable", { tableId });
  }
  async function rows(tableId) {
    observeTable(tableId);
    return (
      await hostRead("query.page", {
        tableId,
        query: { filters: [], sorts: [], offset: 0, limit: 20 },
      })
    ).rows;
  }
  async function assertBlank(bindings) {
    for (const binding of Object.values(bindings)) {
      assert.equal((await rows(binding.tableId)).length, 0);
      assert.equal((await schema(binding.tableId)).dataRevision, 0);
    }
  }
  async function newWorkspace() {
    const name = "QA-MODEL-" + owner.runId.slice(0, 8);
    await page
      .getByRole("button", { name: "创建第一个工作区", exact: true })
      .click();
    await page.getByPlaceholder("例如：季度规划").fill(name);
    await page
      .getByRole("button", { name: "在默认位置创建", exact: true })
      .click();
    await page
      .getByRole("button", { name: "打开工作区 " + name, exact: true })
      .click();
    await page.getByTestId("nav-plugins").waitFor({ timeout: 90000 });
    await fs.writeFile(
      path.join(owner.controls, "plugin-source.txt"),
      path.join(owner.runRoot, "task3.vtplugin"),
    );
    await page.getByTestId("nav-plugins").click();
    await page.getByTestId("plugin-install-package").click();
    await page.getByTestId("plugin-install-plan").waitFor();
    await page
      .getByTestId("plugin-install-commit")
      .click({ noWaitAfter: true });
    await page.getByTestId("plugin-install-plan").waitFor({ state: "hidden" });
    await open();
    await settings();
    const marker = Date.now();
    await frame.locator("#model-create").click({ noWaitAfter: true });
    native(
      "model-confirm",
      await expectation(prefix + "-create", { kind: "model", pluginId, model }),
    );
    await frame
      .locator("#model-state")
      .filter({ hasText: /completed/ })
      .waitFor({ state: "attached", timeout: 120000 });
    const state = await latestModel(marker);
    assert.equal(state.status, "completed");
    return state;
  }
  async function hostInput(id, value) {
    const root = page.getByTestId(id),
      input = root.locator("input");
    await ((await input.count()) ? input : root).fill(value);
  }
  async function addSpares(bindings) {
    await frame.locator("#back").click({ noWaitAfter: true });
    await page.getByTestId("nav-tables").click();
    await page
      .locator(
        '[data-table-id="' + bindings.projects.tableId + '"] .table-select',
      )
      .click();
    await page.getByTestId("toolbar-field-manager").click();
    for (const label of ["QA负责人备用一", "QA负责人备用二"]) {
      await page.getByTestId("field-manager-create").click();
      await hostInput("field-display-name", label);
      await page.getByTestId("field-logical-type").click();
      await page
        .locator(".n-base-select-option")
        .filter({ hasText: /^单行文本$/ })
        .click();
      await page.getByTestId("field-plan-button").click();
      await page.getByTestId("field-apply-button").click();
      await page.locator(".dirty-dot").waitFor({ state: "hidden" });
      await page.getByTestId("field-display-name").waitFor({ state: "hidden" });
    }
    const actual = await schema(bindings.projects.tableId);
    const spares = ["QA负责人备用一", "QA负责人备用二"].map((label) => {
      const found = actual.fields.filter(
        (f) => f.displayName === label && f.logicalType === "text",
      );
      assert.equal(found.length, 1);
      return found[0];
    });
    await open();
    return { schema: actual, spares };
  }
  async function repairExpectation(
    before,
    key,
    field,
    { blocked = null, stale = false } = {},
  ) {
    const next = structuredClone(before.bindings);
    next.projects.fields[key] = field.identity.fieldId;
    assertSingleFieldChange(before.bindings, next, key, field.identity.fieldId);
    const actual = await schema(next.projects.tableId);
    const fields = Object.fromEntries(
      model.entities
        .find((e) => e.key === "projects")
        .fields.map((f) => {
          const match = actual.fields.find(
            (a) => a.identity.fieldId === next.projects.fields[f.key],
          );
          assert.ok(match);
          return [f.key, match.displayName + " · " + match.logicalType];
        }),
    );
    const change = {
      path: "projects." + key,
      oldTableId: before.bindings.projects.tableId,
      newTableId: next.projects.tableId,
      oldFieldId: before.bindings.projects.fields[key],
      newFieldId: field.identity.fieldId,
    };
    const value = {
      kind: "model",
      pluginId,
      model,
      previousBindings: before.bindings,
      bindings: next,
      selections: { projects: { table: actual.displayName, fields } },
      change,
      diagnostic: blocked
        ? {
            path: change.path,
            fieldLabel: model.entities
              .find((e) => e.key === "projects")
              .fields.find((f) => f.key === key).label,
            text: blocked,
          }
        : null,
    };
    if (stale) {
      const old = actual.fields.find(
        (f) => f.identity.fieldId === change.oldFieldId,
      );
      assert.ok(old);
      value.pickerDiagnostic = {
        path: change.path,
        oldTableId: change.oldTableId,
        oldFieldId: change.oldFieldId,
        reason: "字段不可访问",
        controlId: "PluginModelField_projects_owner",
        tableControlId: "PluginModelTable_projects",
        excluded: {
          id: old.identity.fieldId,
          label: old.displayName + " · " + old.logicalType,
        },
        included: [
          {
            id: field.identity.fieldId,
            label: field.displayName + " · " + field.logicalType,
          },
        ],
      };
    }
    return {
      file: await expectation(prefix + "-plan-" + crypto.randomUUID(), value),
      next,
    };
  }
  async function change(
    before,
    key,
    field,
    { cancel = false, blocked = null } = {},
  ) {
    const plan = await repairExpectation(before, key, field, { blocked });
    await settings();
    await frame
      .locator("#model-repair:not([disabled])")
      .click({ noWaitAfter: true });
    native("model-repair-preview", plan.file);
    native(
      blocked
        ? "model-blocked-cancel"
        : cancel
          ? "model-repair-cancel"
          : "model-confirm",
      plan.file,
    );
    await frame.locator('[data-section="projects"]:not([disabled])').waitFor();
    const after = await read();
    if (cancel || blocked) {
      assert.equal(after.requestId, before.requestId);
      assert.deepEqual(after.bindings, before.bindings);
    } else {
      assert.equal(after.status, "completed");
      assert.deepEqual(after.bindings, plan.next);
      assert.notEqual(after.requestId, before.requestId);
    }
    return after;
  }
  async function rules() {
    await settings();
    await frame.locator("#rules-configure:not([disabled])").click();
    native(
      "rules-approve",
      await expectation(prefix + "-rules", {
        kind: "rules",
        declaration: manifest.permissions.transactions,
      }),
    );
    await settle();
  }
  async function checkSaved(state) {
    const actual = await schema(state.bindings.projects.tableId),
      physical = (key) =>
        actual.fields.find(
          (f) => f.identity.fieldId === state.bindings.projects.fields[key],
        ).identity.physicalName;
    const found = (await rows(state.bindings.projects.tableId)).filter(
      (row) => row[physical("code")] === "QA-FORMAL-REPAIR",
    );
    assert.equal(found.length, 1);
    assert.equal(found[0][physical("owner")], "QA正式负责人");
    assert.equal(found[0][physical("name")], "正式设置修复后保存");
    return found[0];
  }

  if (owner.phase === "model-drift-verify") {
    const seed = JSON.parse(
      await fs.readFile(
        path.join(owner.runRoot, "model-drift-seed.json"),
        "utf8",
      ),
    );
    const proof = JSON.parse(
      await fs.readFile(
        path.join(owner.runRoot, "model-drift-injection.json"),
        "utf8",
      ),
    );
    assert.equal(proof.runId, owner.runId);
    assert.equal(proof.totalChanges, 1);
    const opener = page.getByRole("button", {
      name: "打开工作区 QA-MODEL-" + owner.runId.slice(0, 8),
      exact: true,
    });
    if (await opener.isVisible()) await opener.click();
    await page.getByTestId("nav-plugins").waitFor({ timeout: 90000 });
    await open();
    let stale;
    await check(
      "formal settings show only the injected field stale and real SDK data access is denied",
      async () => {
        stale = await read();
        assert.equal(stale.status, "stale");
        assert.equal(stale.requestId, seed.initial.requestId);
        assert.deepEqual(stale.bindings, seed.initial.bindings);
        assert.equal(stale.diagnostics.length, 1);
        assert.equal(stale.diagnostics[0].path, "projects.owner");
        assert.equal(
          stale.diagnostics[0].code,
          "plugin_model_field_access_denied",
        );
        await frame.locator("#model-diagnostics").waitFor({ state: "visible" });
        const diagnostic = await frame
          .locator("#model-diagnostics")
          .textContent();
        assert.ok(diagnostic.includes("projects.owner"));
        assert.ok(diagnostic.includes(seed.field.identity.fieldId));
        const entries = await evidence();
        assert.ok(
          entries.some(
            (e) => e.reply.error?.code === "plugin_model_binding_stale",
          ),
          "An actual SDK authority rejection must be observed",
        );
        assert.equal(await frame.locator("#record-save").isDisabled(), true);
        assert.equal(
          await frame.locator("#transaction-submit").isDisabled(),
          true,
        );
        await assertBlank(stale.bindings);
        await page.screenshot({
          path: path.join(owner.runRoot, prefix + "-stale.png"),
          fullPage: true,
        });
        await expectation(prefix + "-stale", {
          state: stale,
          diagnostic,
          sdkEvidence: entries,
        });
      },
    );
    await check(
      "formal settings repair first picker diagnoses old target; native cancel preserves stale authority",
      async () => {
        const plan = await repairExpectation(stale, "owner", seed.spare, {
          stale: true,
        });
        await frame.locator("#model-repair").click({ noWaitAfter: true });
        native("model-picker-stale-cancel", plan.file);
        await frame
          .locator('[data-section="projects"]:not([disabled])')
          .waitFor();
        const after = await read();
        assert.deepEqual(after.bindings, stale.bindings);
        assert.equal(after.requestId, stale.requestId);
        assert.equal(after.status, "stale");
        assert.equal(await frame.locator("#record-save").isDisabled(), true);
        assert.equal(
          await frame.locator("#transaction-submit").isDisabled(),
          true,
        );
        await assertBlank(after.bindings);
        await expectation(prefix + "-cancel", after);
      },
    );
    let repaired;
    await check(
      "formal settings approve the exact compatible target then explicitly restore rule and read authority",
      async () => {
        repaired = await change(stale, "owner", seed.spare);
        await assertBlank(repaired.bindings);
        await rules();
        await verifyProjectRead(frame, settle, repaired.bindings.projects);
        assert.equal(await frame.locator("#record-list button").count(), 0);
        const entries = await evidence();
        await expectation(prefix + "-repaired", {
          state: repaired,
          rows: [],
          sdkEvidence: entries,
        });
      },
    );
    await page.screenshot({
      path: path.join(owner.runRoot, prefix + ".png"),
      fullPage: true,
    });
    return {
      status: "passed-formal-offline-hidden-repair",
      initialState: "离线故障注入的合成正式模型；正常UI不能制造",
      notRun: [],
    };
  }
  let initial;
  await check(
    "create the complete formal model in a fresh isolated workspace before rule registration",
    async () => {
      initial = await newWorkspace();
      await assertBlank(initial.bindings);
    },
  );
  let extra;
  await check(
    "create compatible empty spares only through actual Host UI",
    async () => {
      extra = await addSpares(initial.bindings);
      await assertBlank(initial.bindings);
    },
  );
  if (owner.phase === "model-drift-seed") {
    const registry = JSON.parse(
      await fs.readFile(
        path.join(owner.dataRoot, "shell/workspace-registry-v2.json"),
        "utf8",
      ),
    );
    assert.equal(registry.workspaces.length, 1);
    const workspace = registry.workspaces[0];
    assert.ok(
      path
        .resolve(workspace.selectedRoot)
        .startsWith(path.resolve(owner.dataRoot) + path.sep),
    );
    const field = extra.schema.fields.find(
      (f) => f.identity.fieldId === initial.bindings.projects.fields.owner,
    );
    assert.ok(field);
    const schemas = {};
    for (const [key, binding] of Object.entries(initial.bindings))
      schemas[key] = await schema(binding.tableId);
    await expectation("model-drift-seed", {
      contract: "pmvt.formal-offline-hidden.v1",
      runId: owner.runId,
      pin: owner.pin,
      pluginId,
      workspaceId: workspace.workspaceId,
      workspaceRoot: workspace.selectedRoot,
      initial,
      field,
      spare: extra.spares[0],
      schemas,
      rows: [],
      registeredRules: 0,
    });
    await page.screenshot({
      path: path.join(owner.runRoot, prefix + ".png"),
      fullPage: true,
    });
    return {
      status: "passed-formal-model-drift-seed",
      notRun: ["离线注入/新进程诊断和修复待执行"],
    };
  }
  let safe;
  await check(
    "formal repair cancel preserves every canonical target then exact approval changes only owner",
    async () => {
      const cancelled = await change(initial, "owner", extra.spares[0], {
        cancel: true,
      });
      await assertBlank(cancelled.bindings);
      safe = await change(initial, "owner", extra.spares[0]);
      await assertBlank(safe.bindings);
      await expectation(prefix + "-safe-approved", safe);
    },
  );
  await check(
    "actual registered project-code rule blocks repair without data and native cancel preserves all bindings",
    async () => {
      await rules();
      const after = await change(safe, "code", extra.spares[1], {
        blocked: "原目标或新目标受已登记事务规则保护",
      });
      await assertBlank(after.bindings);
      await expectation(prefix + "-rule-blocked", after);
    },
  );
  let saved;
  await check(
    "formal forms save one actual owner value through atomic preview and native approval",
    async () => {
      await rules();
      await frame.locator('[data-section="projects"]').click();
      await saveRecord("projects", {
        code: "QA-FORMAL-REPAIR",
        name: "正式设置修复后保存",
        owner: "QA正式负责人",
      });
      saved = await checkSaved(safe);
      await expectation(prefix + "-saved", { state: safe, row: saved });
    },
  );
  await check(
    "real row history blocks later owner repair and preserves the original record identity and values",
    async () => {
      const after = await change(safe, "owner", extra.spares[1], {
        blocked: "原表或目标表已有记录或写入历史",
      });
      assert.deepEqual(await checkSaved(after), saved);
      await expectation(prefix + "-history-blocked", after);
    },
  );
  await page.screenshot({
    path: path.join(owner.runRoot, prefix + ".png"),
    fullPage: true,
  });
  return {
    status: "passed-formal-settings-repair",
    recordId: saved.id,
    notRun: ["外部漂移stale另见独立ModelScenario drift结果"],
  };
}
