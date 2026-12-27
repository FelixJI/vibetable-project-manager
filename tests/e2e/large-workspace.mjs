import assert from "node:assert/strict";
import path from "node:path";

// 同一物料表以合法长规格跨过固定宿主的快照字节上限。行数边界另由 4530 条侧车测试核对。
const wide = Array.from({length: 18}, (_, index) => {
  const code = "QA-" + String(index + 1).padStart(6, "0");
  return { code, name: "合成配件 " + code, spec: code + "&".repeat(4890), unit: "件" };
});
const tail = wide.at(-1);
const next = {code: "QA98-NEXT", name: "分页下补录配件", spec: "G-19", unit: "套"};

// 授权表和字段以本次完成的模型为准。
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


async function verifyMaterialRows(helpers, original, extra) {
  const data = await readMaterials(helpers);
  const items = extra ? [...wide, next] : wide;
  assert.equal(data.length, items.length + 1);
  assert.deepEqual(data.find(row => row.id === original.id), original);
  assert.equal(new Set(data.map(row => row.id)).size, data.length);
  for (const expected of items) {
    const found = data.filter(row => row.code === expected.code);
    assert.equal(found.length, 1, expected.code);
    const [{ id, ...values }] = found;
    assert.ok(id);
    assert.deepEqual(values, expected);
  }
  return data;
}

export async function verifyLargeWorkspace(helpers, saved) {
  const { frame, page, owner, settle, saveRecord, expectation, bindings, check } = helpers;
  const at = id => frame.locator("#" + id);
  const idle = () => frame.locator('#workspace[aria-busy="false"]').waitFor({ state:"attached", timeout:180000 });
  const projects = async () => { await frame.locator('[data-section="projects"]').click(); await idle(); };
  const shot = async name => page.screenshot({ path: path.join(owner.runRoot, "large-" + name + ".png") });
  const mode = at("workspace-read-state");
  async function checkMode(paged) {
    await idle();
    assert.match(await mode.innerText(), paged ? /完整分页/ : /普通模式/);
    assert.equal(await at("transaction-identity").textContent(), "");
  }
  async function switchMode(enabled) {
    await checkMode(!enabled);
    if (!await at("workspace-read-toggle").isVisible()) await mode.press("Enter");
    const action = at("workspace-read-toggle");
    assert.match(await action.innerText(), enabled ? /启用完整分页/ : /恢复普通模式/);
    await mode.press("Tab");
    assert.equal(await action.evaluate(node => node === document.activeElement), true);
    await action.press("Enter");
    await checkMode(enabled);
  }
  async function switchInNarrowView() {
    const cdp = await page.context().newCDPSession(page);
    const size = await page.evaluate(() => ({ width:innerWidth, height:innerHeight, dpr:devicePixelRatio }));
    const normal = await frame.locator("html").evaluate(root => root.clientWidth);
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: Math.floor(size.width / 2), height: Math.floor(size.height / 2),
        deviceScaleFactor: size.dpr * 2, mobile: false,
      });
      await page.waitForFunction(dpr => Math.abs(devicePixelRatio - dpr) < 0.01, size.dpr * 2);
      await switchMode(true);
      const layout = await at("workspace-read-mode").evaluate(group => ({
        viewport: document.documentElement.clientWidth, visible:group.clientWidth, content:group.scrollWidth,
      }));
      assert.ok(layout.viewport > 0 && layout.viewport <= normal * 0.65);
      assert.ok(layout.visible > 0 && layout.visible <= layout.viewport && layout.content <= layout.visible + 1);
      await at("workspace-read-toggle").scrollIntoViewIfNeeded();
      await shot("cold-narrow");
      await expectation("large-narrow", { normal, ...layout });
    } finally {
      await cdp.send("Emulation.clearDeviceMetricsOverride");
      await cdp.detach();
    }
  }
  async function rereadMaterials() {
    // 首次选择失败后可能仍停留在原类别。切换模式本身不发起任何业务读写。
    if (await at("entity-select").inputValue() === "materials") await at("records-refresh").click();
    else await at("entity-select").selectOption("materials");
    await idle();
  }
  async function showMaterial(item) {
    await settle();
    await at("record-search").fill(item.code);
    const row = at("record-list").locator("button");
    await row.first().waitFor();
    assert.equal(await row.count(), 1);
    assert.equal(await row.getAttribute("data-record"), item.id);
    await row.press("Enter");
    await settle();
    for (const key of ["code","name","spec","unit"]) assert.equal(await at("field-" + key).inputValue(), item[key]);
  }
  const screenshot = saved ? "cold" : "hot";
  let original = saved?.original;
  if (!saved) await check("从普通首开切换为本窗口分页，正式建档 18 条长规格合成物料", async () => {
    const initial = await readMaterials(helpers);
    assert.equal(initial.length, 1);
    [original] = initial;
    assert.equal(original.code, "QA-QUAL-MATERIAL");
    await projects();
    await switchMode(true);
    for (const values of wide) await saveRecord("materials", values);
    await verifyMaterialRows(helpers, original, false);
    // 从已读取的项目列表重新选物料，确认失败时不能误认上次分页的物料列表是本次读取结果。
    await at("entity-select").selectOption("projects");
    await settle();
    assert.equal(await at("entity-select").inputValue(), "projects");
    await switchMode(false);
  });
  let data;
  await check("普通快照超限时保留原始错误，主动切换后从完整资料选取末条", async () => {
    await checkMode(false);
    await projects();
    const since = Date.now();
    await rereadMaterials();
    const error = await helpers.observedReply(r => r.error?.code === "plugin_snapshot_limit", since);
    const warning = at("error");
    await warning.waitFor({state:"visible"});
    assert.match(await warning.innerText(), /plugin_snapshot_limit/);
    assert.match(await warning.innerText(), /完整分页/);
    await warning.scrollIntoViewIfNeeded();
    assert.equal(await at("entity-select").inputValue(), "projects");
    assert.equal(await at("record-list").locator("button").filter({ hasText: tail.code }).count(), 0);
    await shot(screenshot + "-limit");
    if (saved) await switchInNarrowView();
    else await switchMode(true);
    const start = Date.now();
    await rereadMaterials();
    await settle();
    assert.equal(await at("error").textContent(), "");
    assert.equal(await at("entity-select").inputValue(), "materials");
    const table = bindings.materials;
    data = await verifyMaterialRows(helpers, original, !!saved);
    const last = data.find(row => row.code === tail.code);
    const reply = await helpers.observedReply(r => r.result?.contract === "vibetable.plugin-query-page.v2"
      && r.result.items?.some(item => item.id === last.id), start);
    const result = reply.result;
    assert.equal(result.complete, true);
    assert.equal(result.totalRows, data.length);
    assert.equal(result.filteredRows, data.length);
    assert.equal(result.items.length, data.length);
    assert.equal(result.nextCursor, null);
    assert.equal(result.items.find(item => item.id === last.id)[table.fields.spec], tail.spec);
    for (const row of data) assert.ok(result.rowGuards[row.id]);
    if (saved) assert.equal(last.id, saved.tailId);
    await showMaterial(last);
    await shot(screenshot + "-selected");
    await expectation("large-" + screenshot, { runId: owner.runId, code:error.error.code, tailId:last.id,
      count:result.totalRows, guards: Object.keys(result.rowGuards).length, schema:result.schemaRevision, data:result.dataRevision });
  });
  if (saved) {
    await check("冷重开后按原回执找到补录物料，核实实际字段", async () => {
      const expected = data.find(row => row.code === next.code);
      assert.equal(expected.id, saved.newId);
      await showMaterial(expected);
      assert.equal(await at("transaction-identity").textContent(), "");
    });
    return;
  }
  let checkpoint;
  await check("完整分页下继续保存单笔物料并核对同一工作区的回执、原值和刷新", async () => {
    await at("record-search").fill("");
    await at("record-new").click();
    await saveRecord("materials", next);
    const receipt = await frame.locator("body").evaluate(() => window.__pmvtApplied?.receipt);
    assert.equal(receipt.status, "applied");
    assert.equal(receipt.rows.length, 1);
    const added = receipt.rows[0];
    assert.equal(added.operation, "insert");
    assert.equal(added.tableId, bindings.materials.tableId);
    await at("records-refresh").click();
    await settle();
    const current = await verifyMaterialRows(helpers, original, true);
    const found = current.find(row => row.code === next.code);
    assert.equal(found.id, added.recordId);
    const order = (a, b) => a.id.localeCompare(b.id);
    assert.deepEqual(current.filter(row => row.id !== found.id).sort(order), data.sort(order));
    await showMaterial(found);
    checkpoint = { original, tailId:data.find(row => row.code === tail.code).id, newId:found.id };
    await expectation("large-saved", checkpoint);
  });
  return checkpoint;
}
