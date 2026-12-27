import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { awaitPreparedRequestId, logicalRows, physicalFields } from "./delivery-flow.mjs";

const project = "QA7-P", initial = "QA7-PKG", added = "QA8-PKG2", name = "合成总览包件二";
const label = /QA7-P.*合成报表项目/;

// 用 同一项新增，先按项目定位，再分别从真实预览、回执和原表核对所属关系。
export async function verifyProjectPackages(context, ids) {
  const { page, frame, owner, workspace, bindings, hostRead, observeTable, confirmTransaction, observed } = context;
  const hot = owner.phase === "qualification-overview-hot";
  assert.ok(hot || owner.phase === "qualification-overview-cold");
  const at = id => frame.locator("#" + id);
  const search = at("record-search"), list = at("record-list").locator("button[data-record]");
  const press = id => at(id).press("Enter");
  const ready = async () => {
    await at("entity-select:not([disabled])").waitFor({ state:"attached" });
    await at("record-search:not([disabled])").waitFor({ state:"attached" });
  };
  const visibleIds = () => list.evaluateAll(items => items.map(row => row.dataset.record).sort());
  const evidence = { runId:owner.runId, workspaceId:workspace.workspaceId, project:ids.project };
  const binding = bindings.packages, tableId = binding.tableId;
  observeTable(tableId);
  const shape = physicalFields(await hostRead("schema.getTable", { tableId }), binding, ["code","name","project"], "packages");
  async function packages() {
    const reply = await hostRead("query.page", { tableId, query:{ filters:[], sorts:[], offset:0, limit:100 } });
    assert.ok(reply.rows.length < 100, "拒绝截断的包件证据");
    return logicalRows(reply.rows, shape, "packages");
  }
  const before = await packages();
  const other = before.find(row => row.code === "QA-QUAL-PACKAGE");
  assert.ok(other?.project && other.project !== ids.project);
  assert.equal(before.find(row => row.id === ids.pkg && row.project === ids.project)?.code, initial);

  async function assertCleanList() {
    assert.ok(await at("record-form").isHidden());
    assert.ok(await at("record-save").isDisabled(), "等待选行时不能保存");
    assert.ok(await at("record-read-warning").isHidden(), "已读取的所属包件无需再次刷新");
  }
  async function enter() {
    assert.equal(await at("entity-select").inputValue(), "projects");
    assert.equal(await at("field-code").inputValue(), project);
    await press("project-packages");
    await at("package-scope").waitFor();
    await ready();
    assert.equal(await at("entity-select").inputValue(), "packages");
    assert.match(await at("package-scope").innerText(), label);
    assert.ok(await search.evaluate(el => el === document.activeElement));
    await assertCleanList();
  }
  await ready();
  assert.ok(!await at("package-scope").isVisible());
  await at("entity-select").selectOption("projects");
  await ready();
  await search.fill(project);
  await list.filter({ hasText:label }).waitFor();
  assert.equal(await list.filter({ hasText:label }).getAttribute("data-record"), ids.project);
  await list.filter({ hasText:label }).press("Enter");
  await enter();
  assert.deepEqual(await visibleIds(), hot ? [ids.pkg] : [ids.pkg, ids.pkg2].sort());

  async function newPackage() {
    await press("record-new");
    await at("field-code").waitFor();
    await ready();
    assert.equal(await at("field-code").inputValue(), "");
    assert.equal(await at("field-project").inputValue(), ids.project);
    assert.match(await at("field-project").locator("option:checked").textContent(), label);
  }
  let pkg2 = ids.pkg2;
  if (hot) {
    await newPackage();
    await at("field-code").fill("QA92-CANCEL");
    await press("record-cancel");
    await press("leave-cancel");
    assert.equal(await at("field-code").inputValue(), "QA92-CANCEL");
    await press("record-cancel");
    await press("leave-confirm");
    await at("record-form").waitFor({ state:"hidden" });
    await ready();
    await assertCleanList();
    assert.equal(await at("transaction-identity").textContent(), "");
    assert.deepEqual(await packages(), before);
    await newPackage();
    await at("field-code").fill(added);
    await at("field-name").fill(name);
    await press("record-save");
    const requestId = await awaitPreparedRequestId(frame);
    const preview = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "prepared");
    assert.equal(preview.plan.operations.length, 1);
    const [op] = preview.plan.operations;
    assert.equal(op.kind, "create");
    assert.equal(op.entity, "packages");
    assert.equal(op.values.project, ids.project);
    assert.equal(op.values.code, added);
    assert.equal(op.values.name, name);
    await frame.locator('[data-section="settings"]').click();
    await at("transaction-project").waitFor();
    const confirmation = await at("transaction-project").innerText();
    assert.match(confirmation, label);
    await at("transaction-project").scrollIntoViewIfNeeded();
    await page.screenshot({ path:path.join(owner.runRoot, "project-packages-confirm.png") });
    const marker = Date.now();
    await confirmTransaction(false, { evidence:"project-packages-expected" });
    const result = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "applied", marker);
    assert.equal(result.workspaceId, workspace.workspaceId);
    assert.equal(result.receipt.status, "applied");
    assert.ok(result.receipt.changeSetId);
    pkg2 = result.newIds.packages[op.tempId];
    assert.ok(pkg2 && pkg2 !== ids.pkg);
    assert.equal(preview.newIds.packages[op.tempId], pkg2);
    evidence.saved = { requestId, confirmation, plan:op.values, applied:pkg2, changeSet:result.receipt.changeSetId };
    await ready();
    await list.filter({ hasText:added }).waitFor();
  }

  const actual = await packages();
  const selected = actual.filter(row => row.project === ids.project);
  assert.deepEqual(selected.map(row => row.id).sort(), [ids.pkg, pkg2].sort());
  assert.deepEqual(actual.find(row => row.id === pkg2), { id:pkg2, code:added, name, project:ids.project });
  assert.deepEqual(actual.filter(row => !hot || row.id !== pkg2), before);
  assert.deepEqual(await visibleIds(), [ids.pkg, pkg2].sort());
  assert.match(await at("package-scope").innerText(), label);
  evidence.packages = actual;
  evidence.count = await at("record-count").innerText();
  assert.match(evidence.count, new RegExp("匹配 2 条.*所属 2 条.*全部 " + actual.length + " 条"));
  await search.fill("QA-QUAL-PACKAGE");
  assert.deepEqual(await visibleIds(), []);
  await search.fill("qa8-pkg2");
  assert.deepEqual(await visibleIds(), [pkg2]);
  await press("record-search-clear");
  assert.equal(await search.inputValue(), "");
  assert.deepEqual(await visibleIds(), [ids.pkg, pkg2].sort());
  const tag = hot ? "hot" : "cold";
  if (!hot) await assertCleanList();
  await at("package-scope").scrollIntoViewIfNeeded();
  await page.screenshot({ path:path.join(owner.runRoot, "project-packages-" + tag + ".png") });
  if (hot) {
    const host = await page.evaluate(() => ({ width:innerWidth, height:innerHeight, dpr:devicePixelRatio }));
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width:Math.floor(host.width / 2), height:Math.floor(host.height / 2), deviceScaleFactor:host.dpr * 2, mobile:false,
      });
      await page.waitForFunction(dpr => Math.abs(devicePixelRatio - dpr) < 0.01, host.dpr * 2);
      await at("package-return-project").focus();
      evidence.narrow = await at("package-return-project").evaluate(button => {
        const root = document.documentElement, box = button.getBoundingClientRect();
        return { width:root.clientWidth, content:root.scrollWidth, left:box.left, right:box.right, focus:button === document.activeElement };
      });
      const view = evidence.narrow;
      assert.ok(view.width > 0 && view.width < host.width * 0.65);
      assert.ok(view.focus && view.content <= view.width + 1 && view.left >= -1 && view.right <= view.width + 1);
      await page.screenshot({ path:path.join(owner.runRoot, "project-packages-narrow.png") });
    } finally {
      await cdp.send("Emulation.clearDeviceMetricsOverride");
      await cdp.detach();
    }
  }
  await press("package-return-project");
  await at("project-packages").waitFor();
  await ready();
  assert.equal(await at("entity-select").inputValue(), "projects");
  assert.equal(await at("field-code").inputValue(), project);
  assert.equal(await search.inputValue(), project);
  assert.equal(await list.filter({ hasText:label }).getAttribute("aria-current"), "true");
  await enter();
  await press("package-show-all");
  await at("package-scope").waitFor({ state:"hidden" });
  await ready();
  assert.equal(await at("entity-select").inputValue(), "packages");
  assert.deepEqual(await visibleIds(), actual.map(row => row.id).sort());
  assert.equal(await at("field-project").inputValue(), "");
  assert.equal(await at("transaction-identity").textContent(), "");
  await fs.writeFile(path.join(owner.runRoot, "project-packages-" + tag + ".json"), JSON.stringify(evidence), { flag:"wx" });
  return pkg2;
}
