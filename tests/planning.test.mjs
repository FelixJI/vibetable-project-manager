import test from "node:test";
import assert from "node:assert/strict";
import { store } from "./helpers/overview-fixture.mjs";
import { batchWritePlan, startPlanning } from "../plugin/src/planning.ts";

test("列批范围用一笔宿主事务保存，保留显示码、编组和独立定额", () => {
  const rows = [{ id: "other", digest: "1", values: { package: "other-package", label: "01" } }];
  const plan = batchWritePlan("selected-package", "01–02、A05", "4", "quota-v3", rows);
  const batches = plan.operations.filter(op => op.entity === "column_batches");
  const uses = plan.operations.filter(op => op.entity === "batch_quota_uses");
  assert.deepEqual(batches.map(op => op.values.label), ["01", "02", "A05"]);
  assert.equal(new Set(plan.operations.map(op => op.tempId)).size, 6);
  for (const [i, op] of batches.entries()) {
    assert.equal(op.entity, "column_batches");
    assert.equal(op.values.package, "selected-package");
    assert.equal(op.values.group_id, "4");
    assert.equal(op.values.quota_scheme, undefined);
    assert.deepEqual(uses[i].values, { batch: { entity: "column_batches", tempId: op.tempId }, quota_scheme: "quota-v3", seq: 1, confirmed: "1" });
  }
  assert.throws(() => batchWritePlan("other-package", "01、02", "", "", rows), /已有列批“01”/);
  assert.throws(() => batchWritePlan("selected-package", "1–3、3–5", "", "", rows), /重叠：3/);
  assert.throws(() => batchWritePlan("selected-package", "1–1001", "", "", rows), /1000/);
});


import { planningEntities, confirmSource, confirmException, currentSchedule, editBatch, publishQuota, publishSchedule, suggestions } from "../plugin/src/planning-writes.ts";
import { simulatePlanning } from "../plugin/src/planning-simulation.ts";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const row = (id, values) => ({ id, digest: "guard-" + id, values });
function dataset() {
  const data = Object.fromEntries(planningEntities.map(key => [key, []]));
  Object.assign(data, {
    packages: [row("p", { code: "P" }), row("other", { code: "Q" })],
    materials: [row("a", { code: "A", name: "配件", unit: "件" }), row("b", { code: "B", unit: "个" })],
    quota_schemes: [row("q", { code: "配件组", name: "初版", version: 1 }), row("q2", { code: "配件组", name: "修订", version: 2 })],
    quota_items: [row("qi", { scheme: "q", material: "a", unit_quantity: "2", confirmed: "1" }), row("qi2", { scheme: "q", material: "b", unit_quantity: "0", confirmed: "1" }), row("qi3", { scheme: "q2", material: "a", unit_quantity: "5", confirmed: "1" })],
    column_batches: [row("c1", { package: "p", label: "01", group_id: "4" }), row("c2", { package: "p", label: "A03", group_id: "4" })],
    batch_quota_uses: [row("u1", { batch: "c1", quota_scheme: "q", seq: 1 }), row("u2", { batch: "c2", quota_scheme: "q2", seq: 1 })],
    obligations: [row("o", { package: "p", material: "a", source_key: "确认A", unit: "件", quantity: "10", unpriced_currency: "CNY" }),
      row("o2", { package: "p", material: "a", source_key: "另一个来源", unit: "件", quantity: "20", unpriced_currency: "CNY" })],
    package_materials: [row("draft", { package: "p", material: "a", quantity: null })],
  });
  return data;
}
const initial = { obligation: "o", batch: "c1", use: "u1", exception: "", quantity: "10", date: "2026-01-31", logical: "", draftGroup: "first", share: 1 };

test("定额与编组独立；选用更新追加新事实，旧选用仍可追溯，例外可明确写零", () => {
  const d = dataset();
  const publication = publishQuota(d, "配件组", "再修订", [{ material: "a", quantity: "1.500" }, { material: "b", quantity: "0" }]);
  assert.deepEqual(publication.operations[0].values, { code: "配件组", name: "再修订", version: 3, status: "published", expected_items: "2" });
  assert.deepEqual(publication.operations.slice(1).map(op => op.values.unit_quantity), ["1.5", "0"]);
  assert.throws(() => publishQuota(d, "Q", "重复", [{ material: "a", quantity: "1" }, { material: "a", quantity: "2" }]), /重复/);
  assert.deepEqual(suggestions(d, "p", ["c1", "c2"]).map(s => s.items.map(i => i.suggestedQuantity)), [["2", "0"], ["5"]]);
  const edit = editBatch(d, "p", "c1", "8", "q2");
  assert.deepEqual(edit.operations.map(op => [op.entity, op.kind]), [["column_batches", "update"], ["batch_quota_uses", "create"]]);
  assert.equal(edit.operations[0].expectedDigest, "guard-c1");
  assert.equal(edit.operations[1].values.seq, 2);
  d.batch_quota_uses.push(row("u3", edit.operations[1].values));
  const exception = confirmException(d, "p", "c2", "a", "o", "0", "单独约定").operations[0];
  d.obligation_exceptions.push(row("ex", exception.values));
  assert.deepEqual(suggestions(d, "p", ["c1", "c2"]).map(s => [s.use.id, s.items[0].suggestedQuantity, s.items[0].basis]),
    [["u3", "5", "scheme"], ["u2", "0", "exception"]]);
  assert.throws(() => confirmException(d, "p", "c2", "a", "", "3", "重复"), /已有/);
});

test("来源确认保留空草稿与独立义务身份；跨包件/合同或货币不能借用价格", () => {
  const d = dataset();
  const input = { material: "a", quantity: "2.5", currency: "CNY", draft: "draft", sourceKey: "忽略", note: "", price: "" };
  const [op] = confirmSource(d, "p", input).operations;
  assert.equal(op.entity, "obligations");
  assert.deepEqual([op.values.draft_source, op.values.source_key, op.values.quantity, op.values.unit], ["draft", "draft", "2.5", "件"]);
  assert.equal(d.package_materials[0].values.quantity, null);
  assert.equal(op.values.unpriced_currency, "CNY");
  assert.equal(op.values.currency, undefined);
  assert.throws(() => confirmSource(d, "other", input), /草稿来源/);
  const direct = { ...input, draft: "", sourceKey: "独立合同依据", note: "补充条款" };
  assert.equal(confirmSource(d, "p", direct).operations[0].values.source_key, direct.sourceKey);
  assert.throws(() => confirmSource(d, "p", { ...direct, sourceKey: "确认A" }), /唯一来源/);
  d.package_agreement_bindings.push(row("binding", { package: "p", agreement: "agreement" }));
  d.price_versions.push(row("price", { agreement: "another-agreement", currency: "CNY" }));
  assert.throws(() => confirmSource(d, "p", { ...direct, price: "price" }), /合同或币种/);
  d.price_versions[0].values.agreement = "agreement";
  const priced = confirmSource(d, "p", { ...direct, price: "price" }).operations[0].values;
  assert.equal(priced.price_version, "price");
  assert.equal(priced.unpriced_currency, null);
  assert.equal(priced.currency, undefined);
  assert.throws(() => confirmSource(d, "p", { ...direct, price: "price", currency: "USD" }), /合同或币种/);
});

test("交付及开票分别切版；日期拆分共用不可变逻辑来源，其他系列额度不能重复使用", () => {
  for (const dir of ["delivery", "invoice"]) {
    const d = dataset();
    const s = dir + "_series", v = dir + "_plan_versions", l = dir + "_plan_logical_items", i = dir + "_plan_items";
    const split = [{ ...initial, quantity: "6" }, { ...initial, quantity: "4", date: "2026-02-01", share: 2 }];
    const first = publishSchedule(d, dir, "p", "", "系列", split);
    assert.equal(first.operations.filter(op => op.entity === l).length, 1);
    assert.deepEqual(first.operations.find(op => op.entity === l).values, { series: { entity: s, tempId: "series" }, obligation: "o", column_batch: "c1", quota_use: "u1", quota_item: "qi", exception: null, confirmed: "1" });
    const items = first.operations.filter(op => op.entity === i);
    assert.deepEqual(items.map(op => [op.values.share, op.values.quantity, op.values.plan_date]), [[1, "6", "2026-01-31"], [2, "4", "2026-02-01"]]);
    assert.deepEqual(items[0].values.logical_item, items[1].values.logical_item);
    assert.equal(items[0].values.material, undefined);
    assert.deepEqual(first.operations[0].values.current_version, { entity: v, tempId: "version" });
    d[s].push(row("s", { package: "p", code: "系列", current_version: "v" }));
    d[v].push(row("v", { series: "s", version: 1 }));
    d[l].push(row("l", { series: "s", obligation: "o", column_batch: "c1", quota_use: "u1", quota_item: "qi" }));
    d[i].push(...items.map((op, index) => row("i" + index, { ...op.values, plan_version: "v", logical_item: "l" })));
    const current = currentSchedule(d, dir, d[s][0]);
    assert.deepEqual(current.map(x => [x.logical, x.share, x.batch, x.use]), [["l", 1, "c1", "u1"], ["l", 2, "c1", "u1"]]);
    const revised = publishSchedule(d, dir, "p", "s", "", [current[0], { ...current[1], date: "2026-03-02" }]);
    assert.deepEqual(revised.operations.at(-1), { entity: s, kind: "update", recordId: "s", expectedDigest: "guard-s", values: { current_version: { entity: v, tempId: "version" } } });
    assert.equal(revised.operations.some(op => op.entity === l), false);
    assert.equal(d[i][1].values.plan_date, "2026-02-01");
    assert.throws(() => publishSchedule(d, dir, "p", "s", "", [current[0], { ...current[1], obligation: "o2" }]), /来源依据/);
    assert.throws(() => publishSchedule(d, dir, "p", "", "另一个", [initial]), /超过确认来源/);
    assert.throws(() => publishSchedule(d, dir, "p", "s", "", [current[0], current[0]]), /重复的日期份额/);
    assert.throws(() => publishSchedule(d, dir, "p", "s", "", [{ ...initial, use: "u2" }]), /不属于此列批/);
  }
});

test("合成试算独立于业务事务，改期只移动未执行量", () => {
  for (const d of ["delivery", "invoice"]) {
    const calc = a => simulatePlanning(d, "12", "10", "8", "4", "2026-01-31", "2026-02-01", a);
    const open = calc("open"), closed = calc("close"), transferred = calc("transfer");
    assert.deepEqual(open.schedule[0].parts, [{ quantity: "4", planDate: "2026-01-31" }, { quantity: "6", planDate: "2026-02-01" }]);
    assert.deepEqual([open.availableQuantity, open.openCommittedQuantity, open.activeUnacceptedQuantity], ["2", "4", "2"]);
    assert.deepEqual([closed.openCommittedQuantity, closed.activeUnacceptedQuantity, transferred.openCommittedQuantity], ["0", "6", "4"]);
  }
});

test("计划读取中来源版本变化或绑定被替换时不开放写入", async t => {
  const shell = planningPanel(t);
  shell.host.options.beforeVersions = call => {
    if (call === 2) shell.host.options.revision.set("column_batches", 2);
  };
  await assert.rejects(shell.ui.load(), /读取期间来源已变化/);
  assert.equal(shell.get("planning-fields").disabled, true);
  shell.host.options.beforeVersions = call => {
    if (call === 4) shell.authority.model = structuredClone(shell.authority.model);
  };
  await assert.rejects(shell.ui.load(), /读取期间工作区绑定已变化/);
  assert.equal(shell.get("planning-fields").disabled, true);
  await shell.ui.load();
  assert.equal(shell.get("planning-fields").disabled, false);
});

function planningPanel(t, data = dataset(), confirmDiscard = () => assert.fail("不应放弃编辑")) {
  const dom = new JSDOM(readFileSync(new URL("../plugin/ui/index.html", import.meta.url), "utf8"));
  t.after(() => dom.window.close());
  const doc = dom.window.document, get = id => doc.getElementById(id), plans = [];
  const host = store({}, key => data[key]);
  const { authority } = host;
  let confirm, pending;
  const ui = startPlanning(get("planning"), authority, action => (pending = action().then(() => true)),
    async (plan, after) => { plans.push(plan); confirm = after; }, () => {}, confirmDiscard);
  return { data, get, plans, ui, authority, host, set(id, value, event = "change") {
    const field = get(id);
    field.value = value;
    field.dispatchEvent(new dom.window.Event(event, { bubbles: true }));
  }, async commit(receipt) { await pending; await confirm(receipt); } };
}

test("计划先选择包件再录入，空工作区指明建档入口，定额和试算不受限", async t => {
  const { get, set, ui } = planningPanel(t);
  await ui.load();
  const picker = get("planning-package");
  for (const view of ["batch", "source", "exception", "delivery", "invoice"]) {
    set("planning-view", view);
    assert.equal(picker.required, true);
    assert.equal(picker.disabled, false);
    assert.match(get("planning-feedback").textContent, /选择包件/);
    assert.equal(get("planning-fields").querySelector("[data-editor]:not([hidden])"), null, "不开放会在输入后锁死空包件的表单");
    set("planning-package", "p");
    assert.equal(get("planning-feedback").textContent, "");
    assert.equal(get("planning-fields").querySelector("[data-editor]:not([hidden])").dataset.editor,
      ["delivery", "invoice"].includes(view) ? "schedule" : view);
    set("planning-package", "");
  }
  for (const view of ["quota", "simulation"]) {
    set("planning-view", view);
    assert.equal(get("planning-package-label").hidden, true);
    assert.equal(picker.required, false);
    assert.equal(get("planning-fields").querySelector("[data-editor]:not([hidden])").dataset.editor, view);
  }
  const blank = planningPanel(t, { ...dataset(), packages: [] });
  await blank.ui.load();
  assert.match(blank.get("planning-feedback").textContent, /项目与合同.*新建包件/);
  assert.equal(blank.get("planning-view").disabled, false);
});

test("计划从来源定位包件、计量单位、列批和历史版本，历史版本不能替代当前编辑依据", async t => {
  const { data, ui, get } = planningPanel(t);
  data.column_batches = Object.freeze([...data.column_batches].reverse());
  data.obligation_exceptions.push(row("ex", { package: "p", column_batch: "c2", material: "a", obligation: "o2", unit_quantity: "3", reason: "单列补充" }));
  data.delivery_series.push(row("series", { package: "p", code: "两期", current_version: "v2" }));
  data.delivery_plan_logical_items.push(row("logic", { series: "series", obligation: "o", column_batch: null, quota_use: null, exception: null }));
  for (const version of [1, 2]) {
    data.delivery_plan_versions.push(row("v" + version, { series: "series", version }));
    data.delivery_plan_items.push(row("i" + version, { plan_version: "v" + version, logical_item: "logic", obligation: "o",
      quantity: "3", share: 1, plan_date: version === 1 ? "2026-01-17" : "2026-02-19" }));
  }
  await ui.load();
  assert.deepEqual(data.column_batches.map(item => item.id), ["c2", "c1"]);
  ui.locate("batch_quota_uses", "u1", null);
  assert.equal(get("planning-package").value, "p");
  assert.equal(get("batch-edit").value, "c1");
  ui.locate("package_materials", "draft", null);
  assert.equal(get("source-draft").value, "draft");
  ui.locate("obligations", "o2", null);
  assert.equal(get("source-material").value, "a");
  assert.equal(get("source-unit").textContent, "件");
  assert.equal(get("source-draft").value, "");
  ui.locate("obligation_exceptions", "ex", null);
  assert.equal(get("exception-batch").value, "c2");
  assert.equal(get("exception-material").value, "a");
  assert.equal(get("exception-source").value, "o2");
  assert.match(get("exception-list").textContent, /单列补充/);
  ui.locate("delivery_plan_items", "i1", "other");
  assert.equal(get("planning-package").value, "p");
  assert.equal(get("schedule-series").value, "series");
  assert.equal(get("history-version").value, "v1");
  assert.match(get("history-lines").textContent, /2026-01-17/);
  assert.equal(get("schedule-lines").querySelector('input[aria-label="计划行日期"]').value, "2026-02-19");
});

test("定额编辑保留零用量，拒绝遗漏和重复物料，应用回执后定位新版本", async t => {
  const { data, ui, get, set, plans, commit } = planningPanel(t);
  await ui.load();
  ui.locate("quota_items", "qi", null);
  assert.equal(get("quota-existing").value, "q");
  assert.equal(get("quota-lines").children.length, 2);
  get("quota-lines").querySelector("button").click();
  set("quota-material", "b");
  set("quota-quantity", "4", "input");
  get("quota-add").click();
  assert.match(get("planning-feedback").textContent, /该物料已在方案中/);
  get("quota-publish").click();
  assert.match(get("planning-feedback").textContent, /未加入方案/);
  assert.equal(plans.length, 0);
  set("quota-material", "a");
  get("quota-add").click();
  get("quota-publish").click();
  assert.equal(plans.length, 1);
  assert.equal(plans[0].operations[0].values.version, 3);
  assert.deepEqual(plans[0].operations.slice(1).map(op => op.values.unit_quantity), ["0", "4"]);
  data.quota_schemes.push(row("q3", plans[0].operations[0].values));
  data.quota_items.push(...plans[0].operations.slice(1).map((op, i) => row("new" + i, { ...op.values, scheme: "q3" })));
  await commit({ newIds: { quota_schemes: { scheme: "q3" } } });
  assert.equal(get("quota-existing").value, "q3");
  assert.equal(get("quota-existing").disabled, false);
  assert.equal(get("quota-lines").children.length, 2);
});

for (const kind of ["delivery", "invoice"]) test(kind + " 计划拆分确认或取消前不允许发布、增删或另拆一行", async t => {
  const { ui, get, set, plans } = planningPanel(t);
  await ui.load();
  set("planning-package", "p");
  set("planning-view", kind);
  set("schedule-code", "系列", "input");
  for (const source of ["o", "o2"]) {
    set("schedule-obligation", source);
    set("schedule-quantity", "10", "input");
    set("schedule-date", "2026-01-31", "input");
    get("schedule-add").click();
  }
  const table = get("schedule-lines");
  const control = (i, text) => [...table.rows[i].querySelectorAll("button")].find(button => button.textContent === text);
  const moved = () => table.querySelector('[aria-label="移出数量"]');
  const date = () => table.querySelector('[aria-label="移至日期"]');
  control(0, "拆分").click();
  moved().value = "4";
  date().value = "2026-02-01";
  get("schedule-publish").click();
  assert.equal(plans.length, 0);
  assert.match(get("planning-feedback").textContent, /拆分/);
  control(1, "移除").click();
  assert.equal(table.rows.length, 2);
  control(1, "拆分").click();
  assert.equal(table.querySelectorAll('[aria-label="移出数量"]').length, 1);
  set("schedule-obligation", "o2");
  set("schedule-quantity", "1", "input");
  set("schedule-date", "2026-03-01", "input");
  get("schedule-add").click();
  assert.equal(table.rows.length, 2);
  assert.equal(get("schedule-quantity").value, "1");
  assert.equal(moved().value, "4");
  assert.equal(date().value, "2026-02-01");
  control(0, "确定拆分").click();
  assert.equal(table.rows.length, 3);
  get("schedule-add").click();
  assert.equal(table.rows.length, 4);
  control(2, "拆分").click();
  moved().value = "2";
  control(2, "取消").click();
  assert.equal(moved(), null);
  control(3, "移除").click();
  get("schedule-publish").click();
  assert.equal(plans.length, 1, get("planning-feedback").textContent);
  const items = plans[0].operations.filter(op => op.entity === kind + "_plan_items");
  assert.deepEqual(items.map(op => [op.values.quantity, op.values.plan_date]),
    [["6", "2026-01-31"], ["4", "2026-02-01"], ["10", "2026-01-31"]]);
});

test("计划编辑器：采纳一项建议、拆到两个月并经同一预览回执刷新；合成试算不写工作区", async () => {
  const html = readFileSync(new URL("../plugin/ui/index.html", import.meta.url), "utf8");
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    const panel = doc.querySelector("#planning");
    const d = dataset(), plans = [], reads = [];
    d.quota_items[0].values.unit_quantity = "0";
    let confirmation, dirty = false, inFlight;
    const { authority } = store({}, key => { reads.push(key); return d[key]; });
    const ui = startPlanning(panel, authority, action => (inFlight = action().then(() => true)),
      async (plan, after) => { plans.push(JSON.parse(JSON.stringify(plan))); confirmation = after; authority.pending = { requestId: "original" }; },
      state => { dirty = state; }, () => { throw new Error("意外丢弃草稿"); });
    const pick = (id, val, event = "change") => {
      const el = doc.getElementById(id); el.value = val;
      el.dispatchEvent(new dom.window.Event(event, { bubbles: true }));
      return el;
    };
    const click = id => doc.getElementById(id).click();
    await ui.load();
    assert.ok(reads.includes("batch_quota_uses"));
    pick("planning-package", "p");
    assert.equal(doc.querySelector("#batch-create").disabled, true);
    pick("batch-edit", "c1");
    assert.match(doc.querySelector("#batch-use-history").textContent, /初版/);
    pick("batch-edit", "");
    pick("batch-range", "03、03", "input");
    assert.equal(doc.querySelector("#batch-create").disabled, true);
    pick("batch-range", "03", "input");
    assert.equal(doc.querySelector("#batch-create").disabled, false);
    doc.querySelector("#batch-range").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await inFlight; assert.equal(plans.pop().operations[0].values.label, "03");
    authority.pending = null; ui.clear();
    pick("planning-view", "delivery");
    pick("schedule-code", "系列", "input");
    assert.equal(dirty, true);
    assert.equal(doc.querySelector("#planning-package").disabled, true);
    const check = doc.querySelector("#suggestion-batches input[value=c1]"); check.click();
    assert.equal(doc.querySelectorAll("#suggestion-lines tr").length, 2);
    doc.querySelector("#suggestion-lines tr button").click();
    assert.equal(doc.querySelector("#schedule-obligation").value, ""); // 同物料两个来源时必须明确选择。
    assert.equal(doc.querySelector("#schedule-quantity").value, "0"); // 显式零仍可采纳，再手工填写本次计划量。
    pick("schedule-obligation", "o"); pick("schedule-quantity", "10", "input"); pick("schedule-date", "2026-01-31", "input"); click("schedule-add");
    assert.equal(doc.querySelectorAll("#schedule-lines tr").length, 1);
    doc.querySelector("#schedule-lines button").click();
    doc.querySelector('[aria-label="移出数量"]').value = "4";
    doc.querySelector('[aria-label="移至日期"]').value = "2026-02-01";
    [...doc.querySelectorAll("#schedule-lines button")].find(b => b.textContent === "确定拆分").click();
    click("schedule-publish"); await inFlight;
    assert.equal(plans.length, 1);
    const plan = plans[0], items = plan.operations.filter(op => op.entity === "delivery_plan_items");
    assert.deepEqual(items.map(op => [op.values.quantity, op.values.plan_date]), [["6", "2026-01-31"], ["4", "2026-02-01"]]);
    assert.equal(plan.operations.find(op => op.entity === "delivery_plan_logical_items").values.quota_use, "u1");
    assert.equal(plan.operations.find(op => op.entity === "delivery_plan_logical_items").values.quota_item, "qi");
    ui.availability(false); assert.equal(doc.querySelector("#planning-fields").disabled, true);
    assert.equal(dirty, true); // 未取得 applied 时仍保留草稿。
    d.delivery_series.push(row("new-s", { package: "p", code: "系列", current_version: "new-v" }));
    d.delivery_plan_versions.push(row("new-v", { series: "new-s", version: 1 }));
    d.delivery_plan_logical_items.push(row("new-l", { series: "new-s", obligation: "o", column_batch: "c1", quota_use: "u1", quota_item: "qi" }));
    d.delivery_plan_items.push(...items.map((op, idx) => row("new-i" + idx, { ...op.values, logical_item: "new-l", plan_version: "new-v" })));
    authority.pending = null;
    await confirmation({ status: "applied", requestId: "original", newIds: { delivery_series: { series: "new-s" } } });
    assert.equal(dirty, false);
    assert.equal(doc.querySelector("#schedule-series").value, "new-s");
    assert.equal(doc.querySelectorAll("#history-lines tr").length, 2);
    assert.match(doc.querySelector("#history-lines").textContent, /初版/);
    pick("planning-view", "simulation"); pick("sim-action", "close"); click("sim-run");
    assert.match(doc.querySelector("#sim-result").textContent, /已执行 4.*本计划未承接 6/);
    assert.equal(plans.length, 1);
    assert.equal(dirty, false);
  } finally { dom.window.close(); }
});


test("例外依据精确保存，直接、定额与例外互斥，拆份改期不能更换依据", () => {
  for (const dir of ["delivery", "invoice"]) {
    const d = dataset(), l = dir + "_plan_logical_items";
    d.obligation_exceptions.push(row("ex", { package: "p", column_batch: "c1", material: "a", obligation: "o", unit_quantity: "3", reason: "单列补充条款" }),
      row("ex2", { package: "p", column_batch: "c1", material: "a", obligation: null, unit_quantity: "3", reason: "其他依据" }));
    const line = { ...initial, use: "", exception: "ex", quantity: "3" };
    const first = publishSchedule(d, dir, "p", "", "例外系列", [line, { ...line, quantity: "2", share: 2 }]);
    assert.deepEqual(first.operations.filter(op => op.entity === l).map(op => [op.values.quota_use, op.values.quota_item, op.values.exception]), [[null, null, "ex"]]);
    const direct = publishSchedule(d, dir, "p", "", "直接系列", [{ ...line, batch: "", exception: "" }]);
    assert.equal(direct.operations.find(op => op.entity === l).values.exception, null);
    assert.throws(() => publishSchedule(d, dir, "p", "", "S", [{ ...line, use: "u1" }]), /互斥/);
    for (const changed of [{ batch: "c2" }, { obligation: "o2" }])
      assert.throws(() => publishSchedule(d, dir, "p", "", "S", [{ ...line, ...changed }]), /例外/);
    d.obligation_exceptions[0].values.material = "b";
    assert.throws(() => publishSchedule(d, dir, "p", "", "S", [line]), /例外/);
    d.obligation_exceptions[0].values.material = "a";
    d.obligation_exceptions[0].values.package = "other";
    assert.throws(() => publishSchedule(d, dir, "p", "", "S", [line]), /例外/);
    d.obligation_exceptions[0].values.package = "p";
    assert.throws(() => publishSchedule(d, dir, "p", "", "S", [line, { ...line, exception: "ex2", share: 2 }]), /相同来源依据/);
    d[dir + "_series"].push(row("s", { package: "p", current_version: "v" }));
    d[dir + "_plan_versions"].push(row("v", { series: "s", version: 1 }));
    d[l].push(row("logical", { series: "s", obligation: "o", column_batch: "c1", quota_use: null, exception: "ex" }));
    d[dir + "_plan_items"].push(row("item", { plan_version: "v", logical_item: "logical", obligation: "o", quantity: "3", share: 1, plan_date: "2026-01-31" }));
    const [stored] = currentSchedule(d, dir, d[dir + "_series"][0]);
    assert.equal(stored.exception, "ex");
    const revised = publishSchedule(d, dir, "p", "s", "", [{ ...stored, quantity: "2" }, { ...stored, quantity: "1", date: "2026-03-01", share: 2 }]);
    assert.equal(revised.operations.some(op => op.entity === l), false);
    for (const exception of ["", "ex2"])
      assert.throws(() => publishSchedule(d, dir, "p", "s", "", [{ ...stored, exception }]), /保留原逻辑项的来源依据/);
  }
});

test("编辑器采纳具体例外并在历史显示理由，来源草稿优先显示备注和冻结价格币种", async () => {
  const dom = new JSDOM(readFileSync(new URL("../plugin/ui/index.html", import.meta.url), "utf8"));
  try {
    const doc = dom.window.document, d = dataset(), plans = [];
    d.package_materials[0].values.note = "确认后另行编辑的草稿";
    d.package_materials[0].values.quantity = "200";
    d.obligations[0].values = { ...d.obligations[0].values, basis_note: "安装追加清单", source_key: "draft", draft_source: "draft", price_version: "price", unpriced_currency: null };
    d.package_agreement_bindings.push(row("binding", { package: "p", agreement: "agreement" }));
    d.price_versions.push(row("price", { code: "约定价", version: 1, agreement: "agreement", currency: "USD" }),
      row("cny-price", { code: "人民币价", version: 1, agreement: "agreement", currency: "CNY" }),
      row("other-price", { code: "别的合同", version: 1, agreement: "other", currency: "USD" }));
    d.obligation_exceptions.push(row("ex", { package: "p", column_batch: "c2", material: "a", obligation: "o", unit_quantity: "3", reason: "单列补充条款" }));
    d.delivery_series.push(row("s", { package: "p", code: "历史", current_version: "v" }));
    d.delivery_plan_versions.push(row("v", { series: "s", version: 1 }));
    d.delivery_plan_logical_items.push(row("l", { series: "s", obligation: "o", column_batch: "c2", quota_use: null, exception: "ex" }));
    d.delivery_plan_items.push(row("i", { plan_version: "v", logical_item: "l", obligation: "o", quantity: "3", share: 1, plan_date: "2026-01-31" }));
    const { authority } = store({}, key => d[key]);
    const ui = startPlanning(doc.querySelector("#planning"), authority, async action => { await action(); return true; }, async plan => { plans.push(plan); }, () => {}, () => {});
    const pick = (id, val) => { const el = doc.getElementById(id); el.value = val; el.dispatchEvent(new dom.window.Event("change", { bubbles: true })); };
    await ui.load(); pick("planning-package", "p"); pick("planning-view", "source");
    assert.match(doc.querySelector("#source-draft").textContent, /确认后另行编辑的草稿/);
    assert.doesNotMatch(doc.querySelector("#source-draft").textContent, /draft/);
    assert.match(doc.querySelector("#source-list").textContent, /USD/);
    assert.match(doc.querySelector("#source-list").textContent, /CNY/);
    pick("source-currency", "USD");
    assert.deepEqual([...doc.querySelectorAll("#source-price option")].map(o => o.value), ["", "price"]);
    pick("source-currency", "CNY");
    assert.deepEqual([...doc.querySelectorAll("#source-price option")].map(o => o.value), ["", "cny-price"]);
    pick("planning-view", "delivery"); pick("schedule-series", "s");
    assert.match(doc.querySelector("#history-lines").textContent, /已确认例外.*单列补充条款/);
    assert.match(doc.querySelector("#history-lines").textContent, /安装追加清单/);
    assert.doesNotMatch(doc.querySelector("#history-lines").textContent, /另行编辑的草稿|200/);
    pick("schedule-series", ""); doc.getElementById("schedule-code").value = "例外新系列";
    doc.querySelector("#suggestion-batches input[value=c2]").click();
    doc.querySelector("#suggestion-lines button").click(); doc.getElementById("schedule-add").click();
    doc.getElementById("schedule-publish").click();
    assert.equal(plans.length, 1);
    const logical = plans[0].operations.find(op => op.entity === "delivery_plan_logical_items").values;
    assert.equal(logical.exception, "ex"); assert.equal(logical.quota_use, null);
  } finally { dom.window.close(); }
});


test("两方向定额依据只认固定方案的已确认物料条目，零条目可手工安排且改期保留永久关系", () => {
  for (const dir of ["delivery", "invoice"]) {
    const d = dataset(), s = dir + "_series", v = dir + "_plan_versions", l = dir + "_plan_logical_items", i = dir + "_plan_items";
    d.quota_items = [d.quota_items[0]]; // q 只含 A；B 的独立义务不得冒用它。
    d.obligations.push(row("ob", { package: "p", material: "b", quantity: "10", unit: "个", unpriced_currency: "CNY" }));
    assert.throws(() => publishSchedule(d, dir, "p", "", "冒用", [{ ...initial, obligation: "ob", quantity: "1" }]), /唯一已确认的定额条目/);
    const direct = publishSchedule(d, dir, "p", "", "直接B", [{ ...initial, obligation: "ob", use: "", quantity: "1" }]);
    assert.equal(direct.operations.find(op => op.entity === l).values.quota_item, null);
    d.quota_items[0].values.unit_quantity = "0";
    assert.equal(suggestions(d, "p", ["c1"])[0].items[0].suggestedQuantity, "0");
    const planned = publishSchedule(d, dir, "p", "", "零定额手工安排", [{ ...initial, quantity: "1" }]);
    assert.equal(planned.operations.find(op => op.entity === l).values.quota_item, "qi");
    d.quota_items[0].values.confirmed = "0";
    assert.throws(() => publishSchedule(d, dir, "p", "", "未确认", [initial]), /唯一已确认的定额条目/);
    d.quota_items[0].values.confirmed = "1";
    d.quota_items.push(row("duplicate", { ...d.quota_items[0].values }));
    assert.throws(() => publishSchedule(d, dir, "p", "", "重复", [initial]), /唯一已确认的定额条目/);
    d.quota_items.pop();
    d[s].push(row("s", { package: "p", current_version: "v" }));
    d[v].push(row("v", { series: "s", version: 1 }));
    const logical = row("l", { series: "s", obligation: "o", column_batch: "c1", quota_use: "u1", quota_item: "qi" });
    d[l].push(logical);
    d[i].push(row("i", { plan_version: "v", logical_item: "l", obligation: "o", share: 1, quantity: "2", plan_date: "2026-01-31" }));
    const [stored] = currentSchedule(d, dir, d[s][0]);
    assert.equal(stored.quotaItem, "qi");
    const revised = publishSchedule(d, dir, "p", "s", "", [{ ...stored, quantity: "1" }, { ...stored, quantity: "1", share: 2, date: "2026-03-01" }]);
    assert.equal(revised.operations.some(op => op.entity === l), false);
    assert.throws(() => publishSchedule(d, dir, "p", "s", "", [{ ...stored, quotaItem: "forged" }]), /定额条目/);
    d.quota_items.push(row("other_item", { scheme: "q2", material: "a", unit_quantity: "1", confirmed: "1" }));
    d.batch_quota_uses.push(row("other_use", { batch: "c1", quota_scheme: "q2", seq: 2 }));
    assert.throws(() => publishSchedule(d, dir, "p", "s", "", [{ ...stored, use: "other_use", quotaItem: "other_item" }]), /来源依据/);
    for (const quota_item of [null, "other_item"]) {
      logical.values.quota_item = quota_item;
      assert.throws(() => currentSchedule(d, dir, d[s][0]), /定额条目/);
      assert.throws(() => publishSchedule(d, dir, "p", "s", "", [stored]), /来源依据/);
    }
  }
});

test("正式交付占用联动计划改版：已执行8不能缩到7或丢稳定份额，保留10不双计", () => {
  const d = dataset();
  d.delivery_series = [row("s", { package: "p", code: "S", current_version: "v1" })];
  d.delivery_plan_versions = [row("v1", { series: "s", version: 1 })];
  d.delivery_plan_logical_items = [row("logical", { series: "s", obligation: "o", column_batch: null, quota_use: null, quota_item: null, exception: null })];
  d.delivery_plan_items = [row("item", { plan_version: "v1", logical_item: "logical", share: 1, obligation: "o", quantity: "10", plan_date: "2026-01-10" })];
  d.delivery_documents = [row("actual", { phase: "delivery_confirmed", document_no: "ACTUAL", date: "2026-01-09", agreement: null, note: null, closed_date: null, closed_reason: null, transferred_to: null })];
  d.delivery_lines = [row("actual_line", { document: "actual", order: 1, package: "p", project: "project-snapshot", material: "a", unit: "件", purpose: "normal", quantity: "8", unit_price: null, currency: "CNY", tax_basis: "exclusive", tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null, original_line: null })];
  d.delivery_sources = [row("actual_source", { owner_line: "actual_line", order: 1, obligation: "o", plan_item: "item", column_batch: null, instruction_source: null, transferred_from: null, quantity: "8", net_amount: null, tax_amount: null, gross_amount: null })];
  const item = { use: "", quotaItem: "", exception: "", share: 1, draftGroup: "", obligation: "o", batch: "", quantity: "10", date: "2026-02-01", logical: "logical" };
  assert.throws(() => publishSchedule(d, "delivery", "p", "s", "S", [{ ...item, quantity: "7" }]), /已执行|超过当前计划/);
  assert.throws(() => publishSchedule(d, "delivery", "p", "s", "S", [{ ...item, logical: "", draftGroup: "replacement" }]), /已有执行.*保留/);
  const kept = publishSchedule(d, "delivery", "p", "s", "S", [item]);
  assert.equal(kept.operations.find(op => op.entity === "delivery_plan_items").values.quantity, "10");
});


test("列批计数单位显式登记，修改编组和单位使用同一行版本", () => {
  const data = dataset();
  const update = editBatch(data, "p", "c1", "8", "q", "列").operations[0];
  assert.deepEqual(update.values, { group_id: "8", count_unit: "列" });
  assert.equal(update.expectedDigest, "guard-c1");
  assert.throws(() => editBatch(data, "p", "c1", "8", "q", "件"), /计数单位/);
});

test("计划页绑定失效保留手填范围、清空历史候选，迟到读取不能覆盖拒绝", async t => {
  const { get, set, ui, host, plans } = planningPanel(t);
  await ui.load();
  set("planning-package", "p");
  assert.match(get("batch-quota").textContent, /初版/);
  set("batch-range", "201-203", "input");
  const wait = Promise.withResolvers(), started = Promise.withResolvers();
  host.options.beforeVersions = () => { started.resolve(); return wait.promise; };
  const delayed = ui.load();
  await started.promise;
  host.options.beforeVersions = null;
  host.options.versionError = "plugin_model_binding_stale";
  await assert.rejects(ui.load(), /plugin_model_binding_stale/);
  host.options.versionError = null;
  wait.resolve(); await delayed;
  assert.equal(get("planning-package").value, "");
  assert.equal(get("batch-list").childElementCount, 0);
  assert.doesNotMatch(get("planning").textContent, /初版|修订/);
  assert.match(get("planning-feedback").textContent, /修复/);
  await ui.load();
  assert.equal(get("batch-range").value, "201-203");
  assert.equal(get("batch-create").disabled, true);
  get("batch-create").click();
  assert.equal(plans.length, 0);
});

test("拆分后再拒读，已加入的手填计划数量和日期仍可核对", async t => {
  const { ui, get, set, host, plans } = planningPanel(t);
  await ui.load();
  set("planning-package", "p");
  set("planning-view", "delivery");
  set("schedule-obligation", "o");
  set("schedule-quantity", "10", "input");
  set("schedule-date", "2026-01-31", "input");
  get("schedule-add").click();
  const body = get("schedule-lines");
  body.querySelector("button").click();
  body.querySelector('[aria-label="移出数量"]').value = "3";
  body.querySelector('[aria-label="移至日期"]').value = "2026-03-01";
  body.querySelector("[data-split-editor] button").click();
  host.options.deny.add("obligations");
  await assert.rejects(ui.load(), /合成撤权/);
  assert.deepEqual([...body.querySelectorAll("input")].map(input => input.value), ["7", "2026-01-31", "3", "2026-03-01"]);
  assert.doesNotMatch(body.textContent, /配件/);
  assert.equal(body.querySelector("button"), null);
  assert.equal(plans.length, 0);
});

for (const [view, picker, field, text, submit] of [
  ["delivery", "schedule-series", "schedule-code", "SYN-444", "schedule-publish"],
  ["quota", "quota-existing", "quota-name", "合成定额", "quota-publish"],
  ["batch", "batch-edit", "batch-range", "201-203", "batch-create"],
  ["source", "source-draft", "source-code", "合成来源", "source-confirm"],
]) {
  test(`计划旧控件 ${picker} 在拒读和重读后都不能覆盖待核对的编辑`, async t => {
    const { ui, get, set, host, plans } = planningPanel(t);
    await ui.load();
    set("planning-package", "p");
    set("planning-view", view);
    set(field, text, "input");
    if (view === "delivery") {
      set("schedule-obligation", "o");
      set("schedule-quantity", "10", "input");
      set("schedule-date", "2026-01-31", "input");
      get("schedule-add").click();
    } else if (view === "quota") {
      set("quota-material", "a");
      set("quota-quantity", "4", "input");
      get("quota-add").click();
    }
    const select = get(picker).onchange, save = get(submit).onclick;
    host.options.deny.add("obligations");
    await assert.rejects(ui.load(), /合成撤权/);
    for (const restored of [false, true]) {
      if (restored) { host.options.deny.clear(); await ui.load(); }
      const notice = get("planning-feedback").textContent;
      assert.match(notice, restored ? /无法核对/ : /合成撤权/);
      select();
      save();
      assert.equal(get(field).value, text);
      if (view === "delivery") {
        get("schedule-batch").onchange();
        get("schedule-add").onclick();
        assert.deepEqual([...get("schedule-lines").querySelectorAll("input")].map(input => input.value), ["10", "2026-01-31"]);
        assert.equal(get("schedule-obligation").options.length, 0);
      } else if (view === "quota") {
        assert.match(get("quota-lines").textContent, /4/);
      } else if (view === "source") {
        get("source-currency").onchange();
        assert.equal(get("source-price").options.length, 0);
      }
      assert.equal(get("planning-feedback").textContent, notice);
      assert.equal(plans.length, 0);
    }
  });
}

test("计划旧控件的放弃确认不能跨越撤权，重新确认后能新建和试算", async t => {
  let discard;
  const { get, ui, set, host, plans } = planningPanel(t, dataset(), action => { discard = action; });
  set("planning-view", "simulation");
  get("sim-run").click();
  assert.match(get("sim-result").textContent, /已执行/);
  await ui.load();
  set("planning-view", "batch");
  set("planning-package", "p");
  set("batch-range", "201-203", "input");
  get("planning-reset").click();
  host.options.deny.add("obligations");
  await assert.rejects(ui.load(), /合成撤权/);
  assert.equal(await discard(), false);
  assert.equal(get("batch-range").value, "201-203");
  host.options.deny.clear(); await ui.load();
  get("planning-reset").click();
  assert.equal(await discard(), true);
  assert.equal(get("batch-range").value, "");
  set("planning-package", "p");
  set("batch-range", "204", "input");
  get("batch-create").click();
  assert.equal(plans.length, 1);
});

test("计划未读到工作区时保留拒读提示，仍可使用合成试算", async t => {
  const { get, ui, set, host, plans } = planningPanel(t);
  const changeView = get("planning-view").onchange;
  host.options.deny.add("obligations");
  await assert.rejects(ui.load(), /合成撤权/);
  changeView();
  assert.match(get("planning-feedback").textContent, /合成撤权/);
  set("planning-view", "simulation");
  get("sim-run").click();
  assert.match(get("sim-result").textContent, /已执行/);
  assert.equal(plans.length, 0);
});

for (const [view, picker, record, field, original, manual] of [
  ["batch", "batch-edit", "c1", "batch-unit", "批", "辆"],
  ["source", "source-draft", "draft", "source-currency", "JPY", "USD"],
]) {
  test(`回填选项 ${field} 拒读时撤下，保留本次手选值`, async t => {
    for (const change of [true, false]) {
      const data = dataset();
      data.column_batches[0].values.count_unit = "批";
      data.package_materials[0].values.price_version = "price";
      data.price_versions.push(row("price", { code: "合成价格", version: 1, agreement: "agreement", currency: "JPY" }));
      const { ui, set, get, host, plans } = planningPanel(t, data);
      await ui.load();
      set("planning-package", "p");
      set("planning-view", view);
      set(picker, record);
      assert.equal(get(field).value, original);
      if (change) { set(field, manual, "input"); set(field, manual); }
      set(view === "batch" ? "batch-group" : "source-note", "8", "input");
      host.options.deny.add("obligations");
      await assert.rejects(ui.load(), /合成撤权/);
      assert.equal(get(field).value, change ? manual : "");
      host.options.deny.clear();
      await ui.load();
      assert.equal(get(field).value, change ? manual : "");
      assert.equal(plans.length, 0);
    }
  });
}

test("计划采用建议与手填数量相同时，撤权只保留最后一次手输或已加入的数量", async t => {
  for (const [before, after, added] of [["", "", false], ["10", "", false], ["", "2", false], ["", "", true], ["2", "", false]]) {
    const { ui, set, get, host, plans } = planningPanel(t);
    await ui.load();
    set("planning-package", "p");
    set("planning-view", "delivery");
    get("suggestion-batches").querySelector('input[value="c1"]').click();
    if (before) set("schedule-quantity", before, "input");
    get("suggestion-lines").querySelector("button").click();
    assert.equal(get("schedule-quantity").value, "2");
    if (after) set("schedule-quantity", after, "input");
    if (added) {
      set("schedule-obligation", "o");
      get("schedule-add").click();
    }
    host.options.deny.add("obligations");
    await assert.rejects(ui.load(), /合成撤权/);
    assert.equal(get("schedule-quantity").value, after);
    if (added) assert.equal(get("schedule-lines").querySelector("input").value, "2");
    assert.equal(plans.length, 0);
  }
});
