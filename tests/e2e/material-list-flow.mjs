import assert from "node:assert/strict";
import path from "node:path";
import { materialList } from "../helpers/material-list.mjs";
import { awaitPreparedRequestId } from "./delivery-flow.mjs";

const ready = frame => frame.locator('#workspace[aria-busy="false"]').waitFor({ state:"attached", timeout:180000 });
const at = (frame, id) => frame.locator("#" + id);
const projects = frame => frame.locator('[data-section="projects"]');
const shot = ({page, owner}, label) => page.screenshot({ path:path.join(owner.runRoot, "material-list-" + label + ".png") });

async function readReview(frame, id, expected) {
  const table = at(frame, id);
  await table.waitFor();
  const rows = await table.locator("tbody tr").evaluateAll(lines => lines.map(row =>
    [...row.cells].map(cell => cell.textContent.trim())));
  assert.equal(rows.length, expected.length);
  for (const [i, item] of expected.entries()) {
    assert.deepEqual(rows[i].slice(1), [item.code, item.name, item.spec ?? "未填写", item.unit]);
    assert.equal(Number(rows[i][0]), expected.length === 1 ? 1 : i + 3);
  }
}

async function openInput({frame, settle}) {
  await at(frame, "entity-select").selectOption("materials");
  await settle();
  await at(frame, "material-list-open").press("Enter");
  const input = at(frame, "material-list-input");
  await input.waitFor();
  assert.equal(await input.evaluate(node => node === document.activeElement), true);
  return input;
}

async function checkInput(frame, text, expected) {
  await at(frame, "material-list-input").fill(text);
  await at(frame, "material-list-check").press("Enter");
  await ready(frame);
  await readReview(frame, "material-list-table", expected);
  assert.equal(await at(frame, "transaction-identity").textContent(), "");
}

async function prepareList(helpers, text, expected) {
  const {frame, observed} = helpers;
  await checkInput(frame, text, expected);
  await at(frame, "material-list-save").press("Enter");
  const requestId = await awaitPreparedRequestId(frame);
  const preview = await verifyBatchPlan(observed, requestId, expected);
  await frame.locator('[data-section="settings"]').click();
  await ready(frame);
  await readReview(frame, "pending-material-list", expected);
  return preview;
}

async function verifyNarrow(helpers, text) {
  const {page, frame, expectation} = helpers;
  const host = await page.evaluate(() => ({width:innerWidth,height:innerHeight,dpr:devicePixelRatio}));
  const normal = await frame.locator("html").evaluate(root => root.clientWidth);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width:Math.floor(host.width / 2), height:Math.floor(host.height / 2), deviceScaleFactor:host.dpr * 2, mobile:false,
    });
    await page.waitForFunction(dpr => Math.abs(devicePixelRatio - dpr) < 0.01, host.dpr * 2);
    const issue = at(frame, "material-list-issues").locator("button").filter({hasText:/第\s*9\s*行/});
    await issue.waitFor();
    assert.match(await issue.textContent(), /编号/);
    await issue.press("Enter");
    const view = await at(frame, "material-list-input").evaluate(node => ({
      focused: node === document.activeElement,
      selected: node.value.slice(node.selectionStart, node.selectionEnd),
      viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
    }));
    assert.equal(view.focused, true);
    assert.equal(view.selected, text.split("\n")[8]);
    assert.ok(view.viewport > 0 && view.viewport <= normal * 0.65 && view.content <= view.viewport + 1);
    await expectation("material-list-narrow", { normal, ...view });
    await shot(helpers, "narrow");
  } finally {
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await cdp.detach();
  }
}

export async function exerciseBatch(helpers) {
  const {frame, confirmTransaction, expectation, saveRecord} = helpers;
  const initial = await readMaterials(helpers);
  assert.equal(initial.length, 1);
  const [original] = initial;
  assert.equal(original.code, "QA-QUAL-MATERIAL");
  const input = await openInput(helpers);
  const conflict = materialList(original.code).text;
  await input.fill(conflict);
  await at(frame, "material-list-check").press("Enter");
  await ready(frame);
  await at(frame, "material-list-issues").waitFor();
  assert.equal(await at(frame, "material-list-save").isEnabled(), false);
  assert.equal(await at(frame, "transaction-identity").textContent(), "");
  assert.equal(await input.inputValue(), conflict);
  assert.deepEqual(await readMaterials(helpers), initial);
  await verifyNarrow(helpers, conflict);
  const {rows, text} = materialList();
  const first = await prepareList(helpers, text, rows);
  await shot(helpers, "preview");
  await at(frame, "transaction-discard").press("Enter");
  await ready(frame);
  assert.equal(await at(frame, "transaction-identity").textContent(), "");
  await projects(frame).click();
  await ready(frame);
  assert.equal(await input.inputValue(), text);
  assert.equal(await input.isEditable(), true);
  assert.deepEqual(await readMaterials(helpers), initial);
  const {requestId} = await prepareList(helpers, text, rows);
  assert.notEqual(requestId, first.requestId);
  await expectation("material-list-previews", { first:first.requestId, second:requestId, operations: rows.length });
  await confirmTransaction(false, { evidence: "material-batch-confirmation" });
  const applied = await frame.locator("body").evaluate(() => window.__pmvtApplied);
  assert.equal(applied?.requestId, requestId);
  assert.equal(applied.status, "applied");
  const receiptRows = applied.receipt.rows;
  await assertMaterials(helpers, original, receiptRows);
  await expectation("material-batch-applied", { original, requestId, receiptRows });
  await saveRecord("projects", { code: "QA81-NEXT", name: "建档后项目" });
  const projectBinding = helpers.bindings.projects;
  const shape = await helpers.schema(projectBinding.tableId);
  const code = shape.fields.find(field => field.identity.fieldId === projectBinding.fields.code).identity.physicalName;
  assert.deepEqual((await helpers.rows(projectBinding.tableId)).map(row => row[code]).sort(), ["QA-QUAL-PROJECT", "QA81-NEXT"]);
  return {original, requestId, receiptRows};
}

// 插件行列表有分页，验收须直接核对宿主原始单元格和正式提交回执。
async function readMaterials({ bindings, schema, rows }) {
  const binding = bindings.materials;
  const actual = await schema(binding.tableId);
  const fields = ["code", "name", "spec", "unit"].map(key => {
    const column = actual.fields.find(field => field.identity.fieldId === binding.fields[key]);
    assert.ok(column, "Missing material column " + key);
    return [key, column.identity.physicalName];
  });
  return (await rows(binding.tableId)).map(row => ({
    id: row.id, ...Object.fromEntries(fields.map(([key, column]) => {
      assert.ok(Object.hasOwn(row, column), "Missing raw cell " + key);
      return [key, row[column]];
    })),
  }));
}

async function assertMaterials(helpers, original, receiptRows) {
  const saved = await readMaterials(helpers);
  const { rows } = materialList();
  assert.equal(saved.length, 1 + rows.length);
  const prior = saved.find(row => row.id === original.id);
  assert.deepEqual(prior, original);
  assert.equal(receiptRows.length, rows.length);
  const ids = new Set(receiptRows.map(row => {
    assert.equal(row.tableId, helpers.bindings.materials.tableId);
    assert.equal(row.operation, "insert");
    assert.notEqual(row.recordId, prior.id);
    return row.recordId;
  }));
  assert.equal(ids.size, rows.length);
  for (const expected of rows) {
    const found = saved.filter(row => row.code === expected.code);
    assert.equal(found.length, 1, "Expected one material for " + expected.code);
    const [{ id, ...actual }] = found;
    assert.ok(id && ids.delete(id), "Receipt does not cover " + expected.code);
    assert.deepEqual(actual, expected);
  }
  assert.equal(ids.size, 0);
  return saved;
}

async function verifyBatchPlan(observed, requestId, expected) {
  const preview = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "prepared");
  const {plan} = preview;
  assert.equal(plan.operations.length, expected.length);
  const ids = new Set();
  for (const [i, operation] of plan.operations.entries()) {
    assert.equal(operation.kind, "create");
    assert.equal(operation.entity, "materials");
    assert.ok(operation.tempId && !ids.has(operation.tempId));
    ids.add(operation.tempId);
    for (const field of ["code", "name", "spec", "unit"]) {
      assert.equal(operation.values[field], expected[i][field], "Wrong " + field + " at material " + (i + 1));
    }
  }
  return preview;
}

export async function verifySavedList(helpers, batch) {
  const {frame, settle} = helpers;
  const saved = await assertMaterials(helpers, batch.original, batch.receiptRows);
  const at = id => frame.locator("#" + id);
  await at("entity-select").selectOption("materials");
  await settle();
  const list = at("record-list").locator("button[data-record]");
  assert.equal(await list.count(), saved.length);
  for (const code of ["0007", "7", "0029", "QA-QUAL-MATERIAL"]) {
    const material = saved.find(item => item.code === code);
    assert.ok(material);
    await at("record-search").fill(code);
    const target = at("record-list").locator('button[data-record="' + material.id + '"]');
    await target.press("Enter");
    await settle();
    for (const key of ["code", "name", "spec", "unit"])
      assert.equal(await at("field-" + key).inputValue(), material[key] ?? "");
  }
  await at("record-search").fill("");
  assert.equal(await list.count(), saved.length);
  assert.equal(await at("transaction-identity").textContent(), "");
}

// 冷开后只能从核验过的宿主计划恢复。单行粘贴也应按清单显示，不能把它当成普通单笔表单。
const unsent = { code: "QA81-ONE", name: "仅核对未保存的备件", spec: null, unit: "套" };
export async function prepareSingleRow(helpers) {
  await openInput(helpers);
  const text = [unsent.code, unsent.name, "", unsent.unit].join("\t");
  const preview = await prepareList(helpers, text, [unsent]);
  const { requestId } = preview;
  assert.ok(preview.previewRevision > 0);
  return { requestId, plan: preview.plan, revision: preview.previewRevision };
}

export async function verifyPendingList(frame) {
  await readReview(frame, "pending-material-list", [unsent]);
}
