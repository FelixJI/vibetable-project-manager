import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { store } from "./helpers/overview-fixture.mjs";
import { startDelivery } from "../plugin/src/delivery.ts";
import { confirmDeliveryDraft, deliveryFactsFromRows } from "../plugin/src/delivery-writes.ts";
import { openInstructionSources } from "../plugin/src/domain/delivery.ts";
import { JSDOM } from "jsdom";

/** 直接运行交付面板，使用 jsdom 与可控的 authority 验证交互、阻断和草稿保留。宿主事务与桌面集成另行验证。 */

const html = readFileSync(new URL("../plugin/ui/index.html", import.meta.url), "utf8");

function dataset() {
  const row = (id, values) => ({ id, digest: "guard-" + id, values });
  return {
    packages: [row("pkg_p", { code: "P", project: "prj_a" })],
    projects: [row("prj_a", { code: "A" }), row("prj_b", { code: "B" })],
    materials: [row("mat_a", { code: "A", name: "配件", unit: "件" })],
    obligations: [row("obl_o", { package: "pkg_p", material: "mat_a", quantity: "10", unit: "件", source_key: "S1" })],
    delivery_series: [row("s1", { package: "pkg_p", current_version: "plv_1" })],
    delivery_plan_versions: [row("plv_1", { series: "s1", version: 1 })],
    delivery_plan_logical_items: [row("lg1", { series: "s1", obligation: "obl_o" })],
    delivery_plan_items: [row("pli_1", { plan_version: "plv_1", logical_item: "lg1", share: 1, quantity: "10", plan_date: "2026-01-31" })],
    column_batches: [], agreements: [row("agr_c", { code: "C" })], price_versions: [], package_agreement_bindings: [],
    delivery_documents: [row("ins", { phase: "instruction_open", document_no: "INS-1", date: "2026-01-05", agreement: "agr_c", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: 0 })],
    delivery_lines: [row("l1", { document: "ins", order: 1, package: "pkg_p", project: "prj_a", material: "mat_a", unit: "件", purpose: "normal", quantity: "10", price_version: null, price_note: null, unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "10222", tax_amount: "0", gross_amount: "10222", original_line: null })],
    delivery_sources: [row("s1", { owner_line: "l1", order: 1, obligation: "obl_o", plan_item: "pli_1", column_batch: null, instruction_source: null, transferred_from: null, quantity: "10", net_amount: "10222", tax_amount: "0", gross_amount: "10222" })],
  };
}

function mount(data, { bindings } = {}) {
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  const plans = [];
  let confirmDiscarded = null, dirty = false, inFlight = null;
  const host = store({}, key => data[key]);
  const { authority } = host;
  if (bindings) authority.model.bindings = bindings;
  const panel = doc.getElementById("delivery");
  panel.hidden = false;
  const ui = startDelivery(panel, authority,
    action => (inFlight = action().then(() => true)),
    async (plan, after) => { plans.push(JSON.parse(JSON.stringify(plan))); confirmDiscarded = after; authority.pending = { requestId: "req_original" }; },
    state => { dirty = state; },
    (action, origin) => { confirmDiscarded = { action, origin }; });
  const pick = (id, val, event = "change") => {
    const el = doc.getElementById(id); el.value = val;
    el.dispatchEvent(new dom.window.Event(event, { bubbles: true }));
    return el;
  };
  return { dom, doc, ui, authority, host, plans, get dirty() { return dirty; }, pick, confirm: () => confirmDiscarded, inFlight: () => inFlight };
}

test("交付读取拒绝缺失外键、非文本价格版本和错误枚举，不能默认为有效业务行", async () => {
  for (const [field, bad, code] of [["material", undefined, "id_format"], ["material", "  ", "id_format"],
    ["price_version", 42, "id_format"], ["purpose", ["normal"], "line_purpose"], ["tax_basis", false, "line_tax_basis"],
    ["currency", null, "currency_unknown"], ["currency", ["CNY"], "currency_unknown"], ["tax_basis", null, "line_tax_basis"]]) {
    const data = dataset();
    data.delivery_lines[0].values[field] = bad;
    const shell = mount(data);
    try {
      await assert.rejects(shell.ui.load(), error => error.code === code);
      assert.equal(shell.doc.getElementById("delivery-fields").disabled, true);
      assert.deepEqual(shell.plans, []);
    } finally { shell.dom.window.close(); }
  }
});

function addRecentDeliveries(data) {
  for (let i = 0; i < 151; i++) {
    data.delivery_documents.push({ id: "d" + i, digest: "guard-" + i,
      values: { ...data.delivery_documents[0].values, phase: "delivery_confirmed", document_no: "S-" + i, date: "2026-03-01" } });
    data.delivery_lines.push({ id: "l_" + i, digest: "line-" + i,
      values: { ...data.delivery_lines[0].values, document: "d" + i } });
  }
}

test("交付列表分页和来源定位使用完整数据，编辑时不重置已输入的量价选项", async () => {
  const data = dataset();
  addRecentDeliveries(data);
  const shell = mount(data);
  try {
    await shell.ui.load();
    const { doc, pick } = shell;
    const pages = doc.getElementById("delivery-pages");
    assert.equal(doc.querySelectorAll("#document-list tr").length, 150);
    assert.match(doc.getElementById("delivery-projection").textContent, /正常净交付 1510/);
    assert.equal(doc.getElementById("line-original").options.length, 152);
    pages.querySelector("button:last-child").click();
    assert.match(pages.textContent, /151–152 \/ 152/);
    pages.querySelector("button").click();
    shell.ui.locate("delivery_sources", "s1", "pkg_p");
    assert.match(pages.textContent, /151–152 \/ 152/);
    assert.match(doc.getElementById("document-detail").textContent, /INS-1/);
    const visible = doc.querySelector("#document-list tr");
    pick("delivery-view", "editor");
    pick("line-material", "mat_a"); pick("line-purpose", "gift"); pick("line-currency", "USD"); pick("line-tax", "inclusive");
    pick("line-quantity", "3.5", "input");
    pick("delivery-mode", "register");
    assert.deepEqual(["line-material", "line-purpose", "line-currency", "line-tax", "line-quantity"].map(id => doc.getElementById(id).value),
      ["mat_a", "gift", "USD", "inclusive", "3.5"]);
    assert.equal(doc.querySelector("#document-list tr"), visible);
    pick("line-purpose", "");
    doc.getElementById("line-add").click();
    assert.match(doc.getElementById("delivery-feedback").textContent, /用途/);
    assert.equal(doc.querySelectorAll("#delivery-lines tr").length, 0);
  } finally { shell.dom.window.close(); }
});

test("交付实体未绑定模型时准确阻断，不伪造宿主能力", async () => {
  const shell = mount(dataset(), { bindings: {} });
  try {
    await shell.ui.load();
    const pick = shell.pick;
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /尚未纳入本工作区模型/);
    assert.equal(shell.doc.getElementById("delivery-fields").disabled, true);
    assert.equal(shell.plans.length, 0);
  } finally { shell.dom.window.close(); }
});

test("从开放指令登记实际交付：8/10 承接、guard 并发守卫、未分配呈现、计划原子", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    const pick = shell.pick;
    assert.match(shell.doc.getElementById("delivery-projection").textContent, /正常净交付 0/);
    pick("delivery-view", "editor");
    pick("delivery-mode", "register");
    pick("delivery-package", "pkg_p");
    pick("document-no", "D1", "input");
    pick("actual-date", "2026-01-10", "input");
    pick("line-material", "mat_a");
    pick("line-quantity", "8", "input");
    pick("line-price", "10.2215", "input");
    pick("line-rate", "0", "input");
    shell.doc.getElementById("line-add").click();
    assert.equal(shell.doc.querySelectorAll("#delivery-lines tr").length, 1);
    assert.equal(shell.dirty, true);
    // 选中行并承接指令源 8：未分配为 0。
    shell.doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    pick("source-instruction-filter", "dls_s1");
    pick("source-quantity-filter", "8", "input");
    shell.doc.getElementById("source-add").click();
    assert.equal(shell.doc.querySelectorAll("#source-lines tr").length, 1);
    assert.doesNotMatch(shell.doc.getElementById("delivery-unallocated").textContent, /未分配/);
    shell.doc.getElementById("delivery-confirm").click();
    await shell.inFlight();
    const plan = shell.plans[0];
    const head = plan.operations.find(op => op.entity === "delivery_documents" && op.kind === "create");
    assert.deepEqual([head.values.phase, head.values.date], ["delivery_confirmed", "2026-01-10"]);
    const guard = plan.operations.find(op => op.kind === "update" && op.recordId === "ins");
    assert.deepEqual([guard.expectedDigest, guard.values.source_revision], ["guard-ins", 1]);
    assert.deepEqual(plan.operations.find(op => op.entity === "delivery_sources").values.instruction_source, "s1");
    assert.equal(plan.operations.find(op => op.entity === "delivery_lines").values.project, "prj_a", "项目快照随行封存");
  } finally { shell.dom.window.close(); }
});

test("余量不足整笔拒绝并保留输入；刷新失败不引导重复登记", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    const pick = shell.pick;
    pick("delivery-view", "editor");
    pick("delivery-mode", "register");
    pick("delivery-package", "pkg_p");
    pick("document-no", "D2", "input");
    pick("actual-date", "2026-01-11", "input");
    pick("line-material", "mat_a");
    pick("line-quantity", "11", "input");
    pick("line-price", "10.2215", "input");
    pick("line-rate", "0", "input");
    shell.doc.getElementById("line-add").click();
    shell.doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    pick("source-instruction-filter", "dls_s1");
    pick("source-quantity-filter", "11", "input");
    shell.doc.getElementById("source-add").click();
    shell.doc.getElementById("delivery-confirm").click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 0, "余量不足整笔拒绝，不生成预览");
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /余量不足/);
    assert.equal(shell.doc.querySelectorAll("#delivery-lines tr").length, 1, "输入保留");
    assert.equal(shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]').value, "11");
    // 修正后可重新预览：直接改行内数量与来源数量为 8（同一输入显式调整，不是偷偷截断）。
    const quantityInput = shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]');
    quantityInput.value = "8";
    quantityInput.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
    const sourceQuantity = shell.doc.querySelector('#source-lines input[aria-label="来源数量"]');
    sourceQuantity.value = "8";
    sourceQuantity.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
    shell.doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    shell.doc.getElementById("delivery-confirm").click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 1);
    shell.authority.readFixture = async () => { throw new Error("宿主查询中断"); };
    await shell.confirm()({ status: "applied", requestId: "req_original_abcdef12", newIds: {} });
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /不要重复登记/);
  } finally { shell.dom.window.close(); }
});

test("applied 后清除可再提交 payload：再次点击不会生成新请求重复登记", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    const pick = shell.pick;
    pick("delivery-view", "editor");
    pick("delivery-mode", "register");
    pick("delivery-package", "pkg_p");
    pick("document-no", "D9", "input");
    pick("actual-date", "2026-01-15", "input");
    pick("line-material", "mat_a");
    pick("line-quantity", "3", "input");
    pick("line-price", "10.2215", "input");
    pick("line-rate", "0", "input");
    shell.doc.getElementById("line-add").click();
    shell.doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    pick("source-instruction-filter", "dls_s1");
    pick("source-quantity-filter", "3", "input");
    shell.doc.getElementById("source-add").click();
    shell.doc.getElementById("delivery-confirm").click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 1);
    await shell.confirm()({ status: "applied", requestId: "req_ok_0001", newIds: {} });
    assert.equal(shell.plans.length, 1);
    shell.authority.pending = null;
    shell.doc.getElementById("delivery-confirm").click();
    await shell.inFlight();
    // 核心不变量：payload 已清除，第二次点击不产生第二笔登记请求（计划数仍为 1）。
    assert.equal(shell.plans.length, 1, "applied 后不可重复登记同一实际");
    assert.equal(shell.doc.querySelectorAll("#delivery-lines tr").length, 0, "编辑器行已清空");
  } finally { shell.dom.window.close(); }
});

test("UI 拆行走领域 helper：10 拆 6+4 行数量守恒、来源份额显式累计恰等，不产生 12", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    const pick = shell.pick;
    pick("delivery-view", "editor");
    pick("delivery-mode", "instruction");
    pick("delivery-package", "pkg_p");
    pick("document-no", "INS-D", "input");
    pick("document-date", "2026-01-06", "input");
    pick("line-material", "mat_a");
    pick("line-quantity", "10", "input");
    pick("line-price", "10.2215", "input");
    pick("line-rate", "0", "input");
    shell.doc.getElementById("line-add").click();
    shell.doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    pick("source-obligation-filter", "obl_o");
    pick("source-quantity-filter", "10", "input");
    shell.doc.getElementById("source-add").click();
    const split = [...shell.doc.querySelectorAll("#delivery-lines button")].find(button => button.textContent === "拆分");
    split.click();
    const inputs = [...shell.doc.querySelectorAll("#delivery-lines .fields input")];
    inputs.find(input => input.getAttribute("aria-label") === "保留数量").value = "6";
    inputs.find(input => input.getAttribute("aria-label") === "拆出数量").value = "4";
    inputs.find(input => input.getAttribute("aria-label") === "来源1随拆出行数量").value = "4";
    [...shell.doc.querySelectorAll("#delivery-lines button")].find(button => button.textContent === "确定拆行").click();
    const quantities = [...shell.doc.querySelectorAll('#delivery-lines input[aria-label="行数量"]')].map(input => input.value).sort();
    assert.deepEqual(quantities, ["4", "6"], "两行数量守恒 6+4，不会出现 6+6=12");
    shell.doc.getElementById("delivery-save-draft").click();
    await shell.inFlight();
    const plan = shell.plans[0];
    const lineOps = plan.operations.filter(op => op.entity === "delivery_lines" && op.kind === "create");
    assert.deepEqual(lineOps.map(op => op.values.quantity).sort(), ["4", "6"]);
    const sourceOps = plan.operations.filter(op => op.entity === "delivery_sources" && op.kind === "create");
    assert.equal(sourceOps.reduce((sum, op) => sum + Number(op.values.quantity), 0), 10, "来源份额累计恰等原源量 10");
  } finally { shell.dom.window.close(); }
});

test("编辑草稿后确认：同一事务提交所见数量 8（非旧 facts 的 10）；价格版本/列批往返保留", async () => {
  const data = dataset();
  data.delivery_documents.push({ id: "dd", digest: "g-dd", values: { phase: "delivery_draft", document_no: "DD", date: "2026-01-08", agreement: "agr_c", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  data.delivery_lines.push({ id: "dl", digest: "g-ld", values: { document: "dd", order: 1, package: "pkg_p", project: "prj_a", material: "mat_a", unit: "件", purpose: "normal", quantity: "10", price_version: "pxv1", price_note: "合同价", unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "10222", tax_amount: "0", gross_amount: "10222", original_line: null } });
  data.delivery_sources.push({ id: "ds", digest: "g-sd", values: { owner_line: "dl", order: 1, obligation: "obl_o", plan_item: null, column_batch: "col_b1", instruction_source: "s1", transferred_from: null, quantity: "10", net_amount: "10222", tax_amount: "0", gross_amount: "10222" } });
  data.column_batches.push({ id: "col_b1", digest: "g-cb", values: { package: "pkg_p", label: "01" } });
  const shell = mount(data);
  try {
    await shell.ui.load();
    const pick = shell.pick;
    const edit = [...shell.doc.querySelectorAll("#document-list button")].find(button => button.textContent === "编辑草稿");
    edit.click();
    [...shell.doc.querySelectorAll("#document-detail button")].find(button => button.textContent === "载入草稿编辑").click();
    shell.doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    const rowQuantity = shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]');
    rowQuantity.value = "8";
    rowQuantity.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
    const sourceQuantity = shell.doc.querySelector('#source-lines input[aria-label="来源数量"]');
    sourceQuantity.value = "8";
    sourceQuantity.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
    pick("actual-date", "2026-01-09", "input");
    shell.doc.getElementById("delivery-confirm").click();
    await shell.inFlight();
    const plan = shell.plans[0];
    assert.deepEqual(plan.operations.map(op => op.kind), ["update", "update", "update", "update", "update"], "替换行/源+确认+守卫同一事务");
    const head = plan.operations[0];
    assert.equal(head.recordId, "dd");
    assert.equal(head.values.phase, "delivery_confirmed");
    const created = plan.operations.find(op => op.entity === "delivery_lines" && op.kind === "update");
    assert.equal(created.values.quantity, "8", "确认数量为当前编辑值 8");
    assert.equal(created.values.price_version, "pxv1", "价格版本往返保留");
    assert.equal(created.values.price_note, "合同价", "价格说明快照往返保留");
    const createdSource = plan.operations.find(op => op.entity === "delivery_sources" && op.kind === "update");
    assert.equal(createdSource.values.column_batch, "col_b1", "列批追溯往返保留");
    assert.equal(createdSource.values.instruction_source, "s1");
  } finally { shell.dom.window.close(); }
});

test("指令余量转移与关闭：从单据列表发起，生成同口径原子计划；历史行只读", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    const pick = shell.pick;
    const close = [...shell.doc.querySelectorAll("#document-list button")].find(button => button.textContent === "关闭指令");
    close.click();
    shell.doc.getElementById("close-date").value = "2026-02-05";
    shell.doc.getElementById("close-reason").value = "客户取消剩余";
    [...shell.doc.querySelectorAll("#document-detail button")].find(button => button.textContent === "预览关闭指令").click();
    await shell.inFlight();
    assert.deepEqual(shell.plans[0].operations, [{ kind: "update", entity: "delivery_documents", recordId: "ins", expectedDigest: "guard-ins", values: { phase: "instruction_closed", closed_date: "2026-02-05", closed_reason: "客户取消剩余" } }]);
    shell.plans.length = 0;
    shell.authority.pending = null;
    const transfer = [...shell.doc.querySelectorAll("#document-list button")].find(button => button.textContent === "转移余量");
    transfer.click();
    shell.doc.getElementById("transfer-no").value = "INS-2";
    shell.doc.getElementById("transfer-date").value = "2026-02-02";
    [...shell.doc.querySelectorAll("#document-detail button")].find(button => button.textContent === "预览转移余量").click();
    await shell.inFlight();
    const plan = shell.plans[0];
    assert.equal(plan.operations.find(op => op.recordId === "ins").values.phase, "instruction_transferred");
    assert.equal(plan.operations.find(op => op.entity === "delivery_documents" && op.kind === "create").values.phase, "instruction_open");
    assert.equal(plan.operations.find(op => op.entity === "delivery_sources").values.quantity, "10");
    assert.equal(plan.operations.find(op => op.entity === "delivery_sources").values.transferred_from, "s1");
    // 历史真实行只读：查看开放指令不提供行编辑入口。
    const view = [...shell.doc.querySelectorAll("#document-list button")].find(button => button.textContent === "查看");
    view.click();
    assert.equal([...shell.doc.querySelectorAll("#document-detail button")].some(button => button.textContent === "载入草稿编辑"), false);
  } finally { shell.dom.window.close(); }
});

test("dirty 保护：编辑后放弃需显式确认", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    const pick = shell.pick;
    pick("delivery-view", "editor");
    pick("delivery-package", "pkg_p");
    pick("line-material", "mat_a");
    pick("line-quantity", "3", "input");
    shell.doc.getElementById("line-add").click();
    assert.equal(shell.dirty, true);
    shell.doc.getElementById("delivery-reset").click();
    const confirm = shell.confirm();
    assert.ok(confirm && typeof confirm.action === "function", "放弃编辑必须经确认对话框");
    await confirm.action();
    assert.equal(shell.dirty, false);
  } finally { shell.dom.window.close(); }
});

async function editTwoSourceLine(shell) {
  await shell.ui.load();
  const pick = shell.pick;
  pick("delivery-view", "editor"); pick("delivery-mode", "instruction"); pick("delivery-package", "pkg_p");
  pick("document-no", "SPLIT-2-SOURCES", "input"); pick("document-date", "2026-03-01", "input");
  pick("line-material", "mat_a"); pick("line-quantity", "10", "input");
  shell.doc.getElementById("line-add").click();
  pick("source-obligation-filter", "obl_o"); pick("source-quantity-filter", "2", "input"); shell.doc.getElementById("source-add").click();
  pick("source-obligation-filter", "obl_b"); pick("source-quantity-filter", "8", "input"); shell.doc.getElementById("source-add").click();
  [...shell.doc.querySelectorAll("#delivery-lines button")].find(button => button.textContent === "拆分").click();
}

test("待确认拆行保留数量和逐源输入，切换包件或行不丢失，保存前要求处理拆行", async () => {
  const data = dataset();
  data.packages.push({ id: "pkg_b", digest: "g-p2", values: { code: "B", project: "prj_b" } });
  data.obligations.push({ id: "obl_b", digest: "g-b", values: { ...data.obligations[0].values, source_key: "S2" } });
  const shell = mount(data);
  try {
    await editTwoSourceLine(shell);
    const input = label => shell.doc.querySelector(`#delivery-lines input[aria-label="${label}"]`);
    const expected = { "保留数量": "2", "拆出数量": "8", "来源1随拆出行数量": "0.000", "来源2随拆出行数量": "8" };
    for (const [name, value] of Object.entries(expected)) {
      input(name).value = value;
      input(name).dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
    }
    input("选择合并行").click();
    shell.pick("delivery-package", "pkg_b");
    for (const [name, value] of Object.entries(expected)) assert.equal(input(name)?.value, value, name);
    assert.equal(input("选择合并行").checked, true);
    shell.pick("line-material", "mat_a"); shell.pick("line-quantity", "3", "input");
    shell.doc.getElementById("line-add").click();
    input("选择行编辑来源").click();
    for (const [name, value] of Object.entries(expected)) assert.equal(input(name)?.value, value, name);
    shell.doc.getElementById("delivery-save-draft").click();
    assert.deepEqual(shell.plans, []);
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /拆行/);
    const button = label => [...shell.doc.querySelectorAll("#delivery-lines button")].find(node => node.textContent === label);
    button("确定拆行").click();
    assert.deepEqual([...shell.doc.querySelectorAll('#delivery-lines input[aria-label="行数量"]')].map(node => node.value), ["2", "8", "3"]);
    assert.equal(input("拆出数量"), null);
    assert.equal(input("选择合并行").checked, false);
    button("拆分").click(); button("取消").click();
    shell.pick("delivery-package", "pkg_p");
    assert.equal(input("保留数量"), null);
  } finally { shell.dom.window.close(); }
});

test("多来源整份拆2/8省略零来源；默认0允许未分配拆出且负数仍拒绝", async () => {
  for (const move of ["8", "0", "9"]) {
    const data = dataset();
    data.obligations.push({ id: "obl_b", digest: "g-b", values: { ...data.obligations[0].values, source_key: "S2" } });
    const shell = mount(data);
    try {
      await editTwoSourceLine(shell);
      const input = label => shell.doc.querySelector(`#delivery-lines input[aria-label="${label}"]`);
      input("保留数量").value = move === "0" ? "10" : "2";
      input("拆出数量").value = move === "0" ? "1" : "8";
      if (move === "0") { // 默认0本身合法；原行增加1明确未分配，总量仍必须守恒。
        const qty = shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]'); qty.value = "11";
        qty.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
      }
      if (move !== "0") input("来源2随拆出行数量").value = move;
      if (move === "8") input("来源1随拆出行数量").value = "0.000";
      [...shell.doc.querySelectorAll("#delivery-lines button")].find(button => button.textContent === "确定拆行").click();
      const values = [...shell.doc.querySelectorAll('#delivery-lines input[aria-label="行数量"]')].map(node => node.value);
      if (move === "9") {
        assert.deepEqual(values, ["10"], "超过原源量产生负保留份额必须拒绝且留输入");
        assert.match(shell.doc.getElementById("delivery-feedback").textContent, /负|不允许/);
      } else {
        assert.deepEqual(values, move === "0" ? ["10", "1"] : ["2", "8"]);
        shell.doc.getElementById("delivery-save-draft").click(); await shell.inFlight();
        const sources = shell.plans[0].operations.filter(op => op.entity === "delivery_sources" && op.kind === "create");
        const quantities = sources.map(op => op.values.quantity);
        assert.deepEqual(quantities, ["2", "8"]);
        assert.deepEqual(sources.map(op => op.values.obligation), ["obl_o", "obl_b"]);
        assert.ok(quantities.every(quantity => Number(quantity) > 0), "真实source仍严格正数");
      }
    } finally { shell.dom.window.close(); }
  }
});

test("切换两份交付草稿时可见实际日期各自回填，提交不串用上一单", async () => {
  const data = dataset(); data.delivery_documents = []; data.delivery_lines = []; data.delivery_sources = [];
  for (const [index, date] of ["2026-01-10", "2026-02-20"].entries()) {
    data.delivery_documents.push({ id: "draft" + index, digest: "g-d" + index, values: { phase: "delivery_draft", document_no: "DRAFT-" + index, date, agreement: null, closed_date: null, closed_reason: null, transferred_to: null, note: null } });
    data.delivery_lines.push({ id: "line" + index, digest: "g-l" + index, values: { document: "draft" + index, order: 1, package: "pkg_p", project: "prj_a", material: "mat_a", unit: "件", purpose: "normal", quantity: "1", unit_price: null, currency: "CNY", tax_basis: "exclusive", tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null, original_line: null } });
  }
  const shell = mount(data);
  try {
    await shell.ui.load(); shell.pick("actual-date", "2025-12-01", "input");
    for (const [index, date] of ["2026-01-10", "2026-02-20"].entries()) {
      [...shell.doc.querySelectorAll("#document-list tr")].find(row => row.textContent.includes("DRAFT-" + index)).querySelector("button").click();
      assert.deepEqual([...shell.doc.querySelectorAll("#document-detail button")].map(button => button.textContent), ["载入草稿编辑"], "列表详情不能读取隐藏日期直接确认");
      [...shell.doc.querySelectorAll("#document-detail button")].find(button => button.textContent === "载入草稿编辑").click();
      assert.equal(shell.doc.getElementById("actual-date").value, date);
      if (index === 0) {
        shell.doc.getElementById("delivery-reset").click(); await shell.confirm().action();
        shell.pick("delivery-view", "documents");
      }
    }
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans[0].operations[0].values.date, "2026-02-20");
  } finally { shell.dom.window.close(); }
});

test("正式E2E选择器能勾选实际UI的两项合并行", async () => {
  const { selectDeliveryMergeLines } = await import("./e2e/delivery-flow.mjs");
  const shell = mount(dataset());
  try {
    await shell.ui.load(); shell.pick("delivery-view", "editor"); shell.pick("delivery-package", "pkg_p");
    for (const quantity of ["2", "8"]) { shell.pick("line-material", "mat_a"); shell.pick("line-quantity", quantity, "input"); shell.doc.getElementById("line-add").click(); }
    const locator = { getByLabel: label => {
      const boxes = [...shell.doc.querySelectorAll("#delivery-lines input[aria-label]")].filter(input => input.getAttribute("aria-label") === label);
      return { count: async () => boxes.length, all: async () => boxes.map(box => ({ check: async () => box.click() })) };
    } };
    await selectDeliveryMergeLines(locator);
    assert.equal(shell.doc.querySelectorAll("#delivery-lines input.merge-pick:checked").length, 2);
  } finally { shell.dom.window.close(); }
});

test("交付界面随当前工作显示模式和主动作，退回字段仅按用途出现且仍必填", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    const doc = shell.doc;
    assert.equal(doc.getElementById("delivery-mode-label").hidden, true);
    assert.doesNotMatch(doc.getElementById("document-list").textContent, /（不占用）|（计实际）|（已占用）/);
    shell.pick("delivery-view", "editor");
    assert.equal(doc.getElementById("delivery-mode-label").hidden, false);
    assert.equal(doc.getElementById("delivery-confirm").textContent, "预览下达");
    shell.pick("delivery-mode", "register");
    assert.equal(doc.getElementById("delivery-confirm").textContent, "预览登记");
    assert.equal(doc.getElementById("line-add").textContent, "添加明细");
    assert.equal(doc.getElementById("line-original-label").hidden, true);
    assert.match(doc.getElementById("line-price").placeholder, /未知.*0.*免费/);
    shell.pick("line-purpose", "salesReturn");
    shell.pick("delivery-package", "pkg_p");
    shell.pick("line-purpose", "salesReturn");
    assert.equal(doc.getElementById("line-original-label").hidden, false);
    shell.pick("line-material", "mat_a"); shell.pick("line-quantity", "1", "input");
    doc.getElementById("line-add").click();
    shell.pick("document-no", "RETURN-DRAFT", "input"); shell.pick("actual-date", "2026-03-01", "input");
    doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.match(doc.getElementById("delivery-feedback").textContent, /关联原已确认/);
    assert.equal(doc.querySelectorAll("#delivery-lines tr").length, 1, "草稿行保留，完整关联在确认时必填");
    shell.pick("line-purpose", "normal");
    assert.equal(doc.getElementById("line-original-label").hidden, true);
  } finally { shell.dom.window.close(); }
});

async function addUnallocatedPair(shell) {
  await shell.ui.load();
  const pick = shell.pick;
  pick("delivery-view", "editor"); pick("delivery-mode", "register");
  pick("document-no", "UNALLOCATED", "input"); pick("actual-date", "2026-03-01", "input");
  for (const [pkg, quantity] of [["pkg_p", "2"], ["pkg_q", "8"]]) {
    pick("delivery-package", pkg); pick("line-material", "mat_a"); pick("line-quantity", quantity, "input");
    shell.doc.getElementById("line-add").click();
  }
}
function twoPackageDataset(same = false) {
  const data = dataset();
  data.packages.push({ id: "pkg_q", digest: "guard-q", values: { code: "Q", project: "prj_a" } });
  data.agreements.push({ id: "agr_d", digest: "guard-d", values: { code: "D" } });
  data.package_agreement_bindings = data.packages.map((pkg, i) => ({ id: "binding" + i, digest: "binding-guard" + i, values: { package: pkg.id, agreement: i && !same ? "agr_d" : "agr_c" } }));
  return data;
}
test("真实UI未合行和合行均拒绝不同合同无来源2+8并保留输入", async () => {
  for (const merge of [false, true]) {
    const shell = mount(twoPackageDataset());
    try {
      await addUnallocatedPair(shell);
      if (merge) {
        for (const pick of shell.doc.querySelectorAll("input.merge-pick")) pick.checked = true;
        shell.doc.getElementById("delivery-merge").click();
        assert.equal(shell.doc.querySelectorAll("#delivery-lines tr").length, 2, "合同检查必须在丢包件身份前进行");
      } else shell.doc.getElementById("delivery-confirm").click();
      await shell.inFlight();
      assert.equal(shell.plans.length, 0);
      assert.match(shell.doc.getElementById("delivery-feedback").textContent, /合同/);
      assert.equal(shell.doc.querySelectorAll("#delivery-lines tr").length, 2);
    } finally { shell.dom.window.close(); }
  }
});
test("真实UI同合同无来源跨包合行保留项目合同及两份读守卫", async () => {
  const shell = mount(twoPackageDataset(true));
  try {
    await addUnallocatedPair(shell);
    for (const pick of shell.doc.querySelectorAll("input.merge-pick")) pick.checked = true;
    shell.doc.getElementById("delivery-merge").click();
    assert.equal(shell.doc.querySelectorAll("#delivery-lines tr").length, 1);
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 1);
    const plan = shell.plans[0], line = plan.operations.find(op => op.entity === "delivery_lines");
    assert.deepEqual([line.values.package, line.values.project], [null, "prj_a"]);
    assert.equal(plan.operations.find(op => op.entity === "delivery_documents").values.agreement, "agr_c");
    for (const entity of ["packages", "package_agreement_bindings"]) assert.equal(plan.operations.filter(op => op.entity === entity).length, 2);
  } finally { shell.dom.window.close(); }
});
test("真实UI缺原行退回可暂存且提示待补全，直接确认拒绝", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    shell.pick("delivery-view", "editor"); shell.pick("delivery-mode", "register"); shell.pick("delivery-package", "pkg_p");
    shell.pick("document-no", "INCOMPLETE-RETURN", "input"); shell.pick("actual-date", "2026-03-01", "input");
    shell.pick("line-material", "mat_a"); shell.pick("line-purpose", "salesReturn"); shell.pick("line-quantity", "1", "input");
    shell.doc.getElementById("line-add").click();
    assert.equal(shell.doc.querySelectorAll("#delivery-lines tr").length, 1);
    assert.match(shell.doc.getElementById("delivery-lines").textContent, /待补全/);
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 0); assert.match(shell.doc.getElementById("delivery-feedback").textContent, /关联原已确认/);
    shell.doc.getElementById("delivery-save-draft").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 1);
    assert.equal(shell.plans[0].operations.find(op => op.entity === "delivery_lines").values.original_line, null);
  } finally { shell.dom.window.close(); }
});

test("退回缺原行草稿冷读后可载入补全原行，再预览确认", async () => {
  const data = dataset(); data.delivery_documents[0].values.phase = "delivery_confirmed";
  data.delivery_documents.push({ id: "return_draft", digest: "g-draft", values: { ...data.delivery_documents[0].values, document_no: "RETURN-DRAFT", phase: "delivery_draft" } });
  data.delivery_lines.push({ id: "return_line", digest: "g-line", values: { ...data.delivery_lines[0].values, document: "return_draft", purpose: "salesReturn", quantity: "1", original_line: null, unit_price: null, tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null } });
  const shell = mount(data);
  try {
    await shell.ui.load();
    const view = [...shell.doc.querySelectorAll("#document-list tr")].find(row => row.textContent.includes("RETURN-DRAFT"));
    view.querySelector("button").click();
    assert.match(shell.doc.getElementById("document-detail").textContent, /待补全原交付明细/);
    [...shell.doc.querySelectorAll("#document-detail button")].find(b => b.textContent === "载入草稿编辑").click();
    assert.match(shell.doc.getElementById("delivery-lines").textContent, /待补全/);
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 0);
    const original = shell.doc.querySelector('#delivery-lines select[aria-label="本行退回原交付明细"]');
    original.value = "ln_l1"; original.dispatchEvent(new shell.dom.window.Event("change", { bubbles: true }));
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 1);
    assert.equal(shell.plans[0].operations.find(op => op.entity === "delivery_lines" && op.kind === "update").values.original_line, "l1");
  } finally { shell.dom.window.close(); }
});

function providedOriginalDraftData({ originalConfirmed, quantity }) {
  const data = dataset(); data.delivery_documents[0].values.phase = originalConfirmed ? "delivery_confirmed" : "delivery_draft";
  data.delivery_documents.push({ id: "return_draft", digest: "g-draft", values: { ...data.delivery_documents[0].values, document_no: "RETURN-PROVIDED", phase: "delivery_draft" } });
  data.delivery_lines.push({ id: "return_line", digest: "g-line", values: { ...data.delivery_lines[0].values, document: "return_draft", purpose: "salesReturn", quantity, original_line: "l1", unit_price: null, tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null } });
  return data;
}
function loadProvidedReturn(shell) {
  const view = [...shell.doc.querySelectorAll("#document-list tr")].find(row => row.textContent.includes("RETURN-PROVIDED"));
  view.querySelector("button").click();
  [...shell.doc.querySelectorAll("#document-detail button")].find(b => b.textContent === "载入草稿编辑").click();
}
test("退回草稿UI：已填未确认原行可冷读载入修订，确认报原单未确认而不锁全区", async () => {
  const shell = mount(providedOriginalDraftData({ originalConfirmed: false, quantity: "1" }));
  try {
    await shell.ui.load(); loadProvidedReturn(shell);
    assert.equal(shell.doc.getElementById("delivery-fields").disabled, false);
    assert.equal(shell.doc.querySelector('#delivery-lines select[aria-label="本行退回原交付明细"]').value, "ln_l1", "待确认原行身份仍在选择器可见");
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 0); assert.match(shell.doc.getElementById("delivery-feedback").textContent, /只能退回已确认/);
    const quantity = shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]'); quantity.value = "2";
    quantity.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
    shell.doc.getElementById("delivery-save-draft").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 1);
    assert.equal(shell.plans[0].operations.find(op => op.entity === "delivery_lines" && op.kind === "update").values.quantity, "2");
  } finally { shell.dom.window.close(); }
});
test("退回草稿UI：原10退11草稿冷读可编辑，拒确认留11，改4正常预览确认", async () => {
  const shell = mount(providedOriginalDraftData({ originalConfirmed: true, quantity: "11" }));
  try {
    await shell.ui.load(); loadProvidedReturn(shell);
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 0); assert.match(shell.doc.getElementById("delivery-feedback").textContent, /超过原交付行可退余量/);
    assert.equal(shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]').value, "11");
    assert.equal(shell.doc.getElementById("document-no").value, "RETURN-PROVIDED");
    const quantity = shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]'); quantity.value = "4";
    quantity.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 1);
    const plan = shell.plans[0];
    assert.equal(plan.operations.find(op => op.entity === "delivery_lines" && op.kind === "update").values.quantity, "4");
    assert.equal(plan.operations.find(op => op.entity === "delivery_documents").values.phase, "delivery_confirmed");
  } finally { shell.dom.window.close(); }
});

function loadNamedDraft(shell, no) {
  if (shell.doc.getElementById("delivery-view").value !== "documents") shell.pick("delivery-view", "documents");
  const view = [...shell.doc.querySelectorAll("#document-list tr")].find(row => row.textContent.includes(no));
  view.querySelector("button").click();
  [...shell.doc.querySelectorAll("#document-detail button")].find(b => b.textContent === "载入草稿编辑").click();
}
test("真实UI普通编辑保留原行源ID和native备注，不将扩展复制或重建", async () => {
  for (const confirm of [false, true]) {
    const data = dataset(); data.delivery_documents[0].values.phase = "delivery_draft"; data.delivery_documents[0].values.note = "原生备注";
    data.delivery_lines[0].values.extra = "native-line"; data.delivery_sources[0].values.extra = "native-source";
    const shell = mount(data);
    try {
      await shell.ui.load(); loadNamedDraft(shell, "INS-1");
      for (const [selector, value] of [['#delivery-lines input[aria-label="行数量"]', "8"], ['#source-lines input[aria-label="来源数量"]', "8"]]) {
        const input = shell.doc.querySelector(selector); input.value = value; input.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
      }
      shell.doc.getElementById(confirm ? "delivery-confirm" : "delivery-save-draft").click(); await shell.inFlight();
      assert.equal(shell.plans.length, 1);
      const plan = shell.plans[0];
      assert.equal(plan.operations.find(op => op.entity === "delivery_documents").values.note, "原生备注");
      for (const [entity, id] of [["delivery_lines", "l1"], ["delivery_sources", "s1"]]) {
        const op = plan.operations.find(op => op.entity === entity);
        assert.deepEqual([op.kind, op.recordId, op.values.quantity], ["update", id, "8"]);
        assert.ok(!Object.hasOwn(op.values, "extra"));
      }
    } finally { shell.dom.window.close(); }
  }
});
test("已保存结构合拆明确拒绝并留输入，显式移除仍能生成精确删除", async () => {
  const data = dataset(); data.delivery_documents[0].values.phase = "delivery_draft";
  const shell = mount(data);
  try {
    await shell.ui.load(); loadNamedDraft(shell, "INS-1");
    [...shell.doc.querySelectorAll("#delivery-lines button")].find(b => b.textContent === "拆分").click();
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /已保存.*拆/);
    assert.equal(shell.doc.querySelector('#delivery-lines input[aria-label="拆出数量"]'), null);
    shell.pick("line-material", "mat_a"); shell.pick("line-quantity", "1", "input"); shell.doc.getElementById("line-add").click();
    for (const pick of shell.doc.querySelectorAll("input.merge-pick")) pick.checked = true;
    shell.doc.getElementById("delivery-merge").click();
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /已保存.*合/);
    assert.equal(shell.doc.querySelectorAll("#delivery-lines tr").length, 2);
    [...shell.doc.querySelectorAll("#delivery-lines tr")][0].querySelectorAll("button")[1].click();
    shell.doc.getElementById("delivery-save-draft").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 1);
    assert.deepEqual(shell.plans[0].operations.filter(op => op.kind === "delete").map(op => op.recordId), ["s1", "l1"]);
  } finally { shell.dom.window.close(); }
});

test("UI新草稿回执接续canonical，保存后编辑确认不重新创建行源", async () => {
  const data = dataset(), shell = mount(data);
  try {
    await shell.ui.load();
    shell.pick("delivery-view", "editor"); shell.pick("delivery-mode", "register"); shell.pick("delivery-package", "pkg_p");
    shell.pick("document-no", "NEW-SAVED", "input"); shell.pick("actual-date", "2026-03-01", "input");
    shell.pick("line-material", "mat_a"); shell.pick("line-quantity", "10", "input"); shell.doc.getElementById("line-add").click();
    shell.pick("source-instruction-filter", "dls_s1"); shell.pick("source-quantity-filter", "10", "input"); shell.doc.getElementById("source-add").click();
    shell.doc.getElementById("delivery-save-draft").click(); await shell.inFlight();
    const newIds = { delivery_documents: { document: "new-doc" }, delivery_lines: { line_0: "new-line" }, delivery_sources: { source_0_0: "new-source" } };
    for (const op of shell.plans[0].operations.filter(op => op.kind === "create")) {
      data[op.entity].push({ id: newIds[op.entity][op.tempId], digest: "saved-" + op.entity, values: Object.fromEntries(Object.entries(op.values).map(([key, value]) => [key, value && typeof value === "object" ? newIds[value.entity][value.tempId] : value])) });
    }
    await shell.confirm()({ status: "applied", requestId: "req-saved", newIds }); shell.authority.pending = null;
    for (const selector of ['#delivery-lines input[aria-label="行数量"]', '#source-lines input[aria-label="来源数量"]']) {
      const field = shell.doc.querySelector(selector); field.value = "8"; field.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
    }
    shell.doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.equal(shell.plans.length, 2);
    for (const [entity, id] of [["delivery_lines", "new-line"], ["delivery_sources", "new-source"]]) {
      const op = shell.plans[1].operations.find(op => op.entity === entity);
      assert.deepEqual([op.kind, op.recordId, op.values.quantity], ["update", id, "8"]);
    }
  } finally { shell.dom.window.close(); }
});

test("真实UI保留草稿物料时主数据件改箱，保存/确认/下达仍件", async () => {
  for (const action of ["update", "confirm", "issue"]) {
    const data = dataset(); data.delivery_documents[0].values.phase = action === "issue" ? "instruction_draft" : "delivery_draft";
    data.delivery_sources = []; data.materials[0].values.unit = "箱";
    const shell = mount(data);
    try {
      await shell.ui.load(); loadNamedDraft(shell, "INS-1");
      const qty = shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]'); qty.value = "8";
      qty.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true }));
      shell.doc.getElementById(action === "update" ? "delivery-save-draft" : "delivery-confirm").click(); await shell.inFlight();
      assert.equal(shell.plans.length, 1);
      const op = shell.plans[0].operations.find(op => op.entity === "delivery_lines");
      assert.deepEqual([op.kind, op.recordId, op.values.unit, op.values.unit_price, op.values.net_amount], ["update", "l1", "件", "10.2215", "8177"]);
    } finally { shell.dom.window.close(); }
  }
});

test("真实UI项目正常净交付与全局一致，单位及币种量价分桶保留", async () => {
  const data = dataset(); data.delivery_documents[0].values.phase = "delivery_confirmed";
  const original = data.delivery_lines[0];
  const add = (id, purpose, quantity, overrides = {}) => {
    id = id.toLowerCase();
    data.delivery_documents.push({ id: "doc-" + id, digest: "g", values: { ...data.delivery_documents[0].values, document_no: id } });
    data.delivery_lines.push({ id, digest: "g", values: { ...original.values, document: "doc-" + id, quantity, purpose,
      unit_price: null, tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null, original_line: purpose === "salesReturn" ? "l1" : null, ...overrides } });
  };
  // Keep every line in the first bucket's exact price/tax basis, with real independently rounded amounts.
  original.values.unit_price = null; original.values.tax_rate = null; original.values.net_amount = null; original.values.tax_amount = null; original.values.gross_amount = null;
  data.delivery_sources[0].values.net_amount = null; data.delivery_sources[0].values.tax_amount = null; data.delivery_sources[0].values.gross_amount = null;
  add("RETURN", "salesReturn", "2"); add("GIFT", "gift", "7"); add("AFTER", "afterSales", "3"); add("REPAIR", "repairRecycle", "4");
  add("BOX-USD", "normal", "5", { unit: "箱", currency: "USD" });
  add("PRICED", "normal", "3", { project: "prj_b", unit_price: "2", tax_rate: "0", net_amount: "600", tax_amount: "0", gross_amount: "600" });
  const shell = mount(data);
  try {
    await shell.ui.load(); const text = shell.doc.getElementById("delivery-projection").textContent;
    assert.match(text, /件 · CNY · 单价 未知[^。]*正常净交付 8；项目正常净交付 A 8/);
    assert.match(text, /箱 · USD · 单价 未知[^。]*正常净交付 5；项目正常净交付 A 5/);
    assert.match(text, /件 · CNY · 单价 2[^。]*正常净交付 3；项目正常净交付 B 3/);
    assert.match(text, /赠品 7/); assert.match(text, /免费售后 3/); assert.match(text, /返修回收 4/);
    assert.doesNotMatch(text, /项目快照 A 26|项目正常净交付 A 31/);
  } finally { shell.dom.window.close(); }
});

test("币种选择器无空值占位：按 label 首个匹配即真实 CNY，保存草稿不再未知币种拒绝", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    shell.pick("delivery-view", "editor"); shell.pick("delivery-mode", "instruction"); shell.pick("delivery-package", "pkg_p");
    const currency = shell.doc.getElementById("line-currency");
    assert.ok([...currency.options].every(option => option.value !== ""), "不提供与真实选项重名的空值占位（会落入空币种）");
    // 复现真实选择器语义（Playwright 单选首个匹配胜出）：按 label=CNY 的首个匹配选项。
    const firstByLabel = [...currency.options].find(option => option.label === "CNY");
    assert.equal(firstByLabel.value, "CNY");
    currency.value = firstByLabel.value;
    currency.dispatchEvent(new shell.dom.window.Event("change", { bubbles: true }));
    shell.pick("document-no", "INS-CUR", "input"); shell.pick("document-date", "2026-01-05", "input");
    shell.pick("line-material", "mat_a"); shell.pick("line-quantity", "10", "input");
    shell.pick("line-price", "10.2215", "input"); shell.pick("line-rate", "0", "input");
    shell.doc.getElementById("line-add").click();
    shell.doc.getElementById("delivery-save-draft").click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 1, "真实 CNY 生成预览，不再被未知币种阻断");
    assert.doesNotMatch(shell.doc.getElementById("delivery-feedback").textContent, /未知币种/);
    const lineOp = shell.plans[0].operations.find(op => op.entity === "delivery_lines");
    assert.deepEqual([lineOp.values.currency, lineOp.values.net_amount], ["CNY", "10222"]);
  } finally { shell.dom.window.close(); }
});

test("详情金额按币种显示 10222→102.22 CNY，null 与 0 区分；动态表具备表头/命名滚动区语义", async () => {
  const data = dataset();
  data.delivery_documents.push({ id: "doc_mixed", digest: "g-m", values: { phase: "delivery_confirmed", document_no: "MIXED", date: "2026-01-10", agreement: "agr_c", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  data.delivery_lines.push(
    { id: "line_priced", digest: "g-p", values: { ...data.delivery_lines[0].values, document: "doc_mixed", order: 1 } },
    { id: "line_unknown", digest: "g-u", values: { ...data.delivery_lines[0].values, document: "doc_mixed", order: 2, unit_price: null, tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null } },
    { id: "line_free", digest: "g-f", values: { ...data.delivery_lines[0].values, document: "doc_mixed", order: 3, unit_price: "0", net_amount: "0", tax_amount: "0", gross_amount: "0" } },
  );
  data.delivery_sources.push({ id: "src_free", digest: "g-sf", values: { ...data.delivery_sources[0].values, owner_line: "line_free", quantity: "10", net_amount: "0", tax_amount: "0", gross_amount: "0" } });
  const shell = mount(data);
  try {
    await shell.ui.load();
    shell.pick("delivery-view", "documents");
    [...shell.doc.querySelectorAll("#document-list tr")].find(row => row.textContent.includes("MIXED")).querySelector("button").click();
    const detail = shell.doc.getElementById("document-detail");
    const table = detail.querySelector("table");
    assert.match(table.querySelector("caption").textContent, /MIXED 明细与来源分配/);
    assert.deepEqual([...table.querySelectorAll("thead th[scope='col']")].map(th => th.textContent),
      ["序号", "物料", "用途", "数量", "单价", "净额", "项目", "关联"]);
    const wrap = detail.querySelector(".table-scroll");
    assert.deepEqual([wrap.tabIndex, wrap.getAttribute("role"), wrap.getAttribute("aria-label")],
      [0, "region", "MIXED 明细与来源分配"], "宽表在可聚焦命名滚动区，不溢出到页面根");
    const rows = [...table.querySelectorAll("tbody tr")].map(tr => [...tr.cells].map(td => td.textContent));
    assert.ok(rows.some(cells => cells[4] === "10.2215" && cells[5] === "102.22 CNY"), "最小单位整数 10222 按币种显示 102.22 CNY");
    assert.equal(rows.find(cells => cells[4] === "未知价格")[5], "—", "未知价格金额保持 null 显示 —");
    assert.ok(rows.some(cells => cells[4] === "0" && cells[5] === "0.00 CNY"), "免费 0 显示 0.00，不与 null 混淆");
    assert.ok(rows.some(cells => cells[0] === "来源 1" && cells[5] === "0.00 CNY"), "来源金额同样按币种格式化");
  } finally { shell.dom.window.close(); }
});

test("详情来源子行与每列表头逐列对应，义务/计划/指令追溯归关联列", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    shell.pick("delivery-view", "documents");
    [...shell.doc.querySelectorAll("#document-list tr")].find(row => row.textContent.includes("INS-1")).querySelector("button").click();
    const table = shell.doc.querySelector("#document-detail table");
    const headers = [...table.querySelectorAll("thead th[scope='col']")].map(th => th.textContent);
    assert.deepEqual(headers, ["序号", "物料", "用途", "数量", "单价", "净额", "项目", "关联"]);
    const rows = [...table.querySelectorAll("tbody tr")].map(tr => [...tr.cells].map(td => td.textContent));
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.find(cells => cells[2] === "正常"), ["1", "A · 配件", "正常", "10", "10.2215", "102.22 CNY", "A", ""],
      "真实行逐列对应：序号/物料/用途/数量/单价/净额/项目显示项目名称，退回关联空");
    assert.deepEqual(rows.find(cells => cells[0].startsWith("来源")), ["来源 1", "A · 配件", "", "10", "", "102.22 CNY", "", "义务 S1 · 计划 pli_1"],
      "来源子行逐列与表头对应：序号列=来源序号、物料列=义务物料、用途/单价留空、数量/净额对齐、项目为行级快照不重复、义务/计划追溯归关联列");
    for (const cells of rows) assert.equal(cells.length, headers.length, "每行单元格数与表头列数一致");
  } finally { shell.dom.window.close(); }
});

test("详情项目列显示项目名称，快照读取不到时保留明确 fallback", async () => {
  const data = dataset();
  data.delivery_documents.push({ id: "doc_ghost", digest: "g-ghost", values: { phase: "delivery_confirmed", document_no: "GHOST", date: "2026-01-12", agreement: "agr_c", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  data.delivery_lines.push({ id: "line_ghost", digest: "g-lg", values: { ...data.delivery_lines[0].values, document: "doc_ghost", order: 1, project: "prjnotfound123" } });
  const shell = mount(data);
  try {
    await shell.ui.load();
    shell.pick("delivery-view", "documents");
    const openDoc = async no => {
      [...shell.doc.querySelectorAll("#document-list tr")].find(row => row.textContent.includes(no)).querySelector("button").click();
      return [...shell.doc.querySelectorAll("#document-detail tbody tr")].map(tr => [...tr.cells].map(td => td.textContent));
    };
    assert.equal((await openDoc("INS-1")).find(cells => cells[2] === "正常")[6], "A", "已读取项目显示名称（复用 nameFor），不显示 canonical ID");
    assert.equal((await openDoc("GHOST")).find(cells => cells[2] === "正常")[6], "未知项目 prjnotfound123",
      "项目主数据未读到时保留明确 fallback 与完整 canonical 追溯，不改归属/数据");
  } finally { shell.dom.window.close(); }
});

test("动态来源选择器具备可访问名称且逐行唯一", async () => {
  const shell = mount(dataset());
  try {
    await shell.ui.load();
    shell.pick("delivery-view", "editor"); shell.pick("delivery-mode", "instruction"); shell.pick("delivery-package", "pkg_p");
    shell.pick("line-material", "mat_a"); shell.pick("line-quantity", "10", "input");
    shell.pick("line-price", "10.2215", "input"); shell.pick("line-rate", "0", "input");
    shell.doc.getElementById("line-add").click();
    shell.doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    for (const quantity of ["2", "8"]) {
      shell.pick("source-obligation-filter", "obl_o"); shell.pick("source-quantity-filter", quantity, "input");
      shell.doc.getElementById("source-add").click();
    }
    const labels = [...shell.doc.querySelectorAll("#source-lines select")].map(select => select.getAttribute("aria-label"));
    assert.deepEqual(labels, ["来源1确认义务", "来源1计划项", "来源1承接指令源", "来源1归属列批", "来源2确认义务", "来源2计划项", "来源2承接指令源", "来源2归属列批"]);
    assert.equal(new Set(labels).size, labels.length, "逐行命名不重复");
  } finally { shell.dom.window.close(); }
});

test("直接交付来源保存显式列批，承接指令时继承原列批", async () => {
  const data = dataset();
  data.obligations[0].values.quantity = "11";
  data.column_batches.push({ id: "batch_a", digest: "guard-batch-a", values: {package: "pkg_p", label: "A01"} });
  const shell = mount(data);
  try {
    await shell.ui.load();
    const {pick, doc} = shell;
    pick("delivery-view", "editor"); pick("delivery-mode", "register"); pick("delivery-package", "pkg_p");
    pick("document-no", "ACT-DIRECT", "input"); pick("actual-date", "2026-01-10", "input");
    pick("line-material", "mat_a"); pick("line-quantity", "1", "input");
    pick("line-price", "10", "input"); pick("line-rate", "0", "input");
    doc.getElementById("line-add").click();
    pick("source-batch-filter", "batch_a"); pick("source-instruction-filter", "dls_s1");
    assert.equal(doc.getElementById("source-batch-filter").disabled, true);
    assert.equal(doc.getElementById("source-batch-filter").value, "");
    pick("source-instruction-filter", "");
    pick("source-obligation-filter", "obl_o"); pick("source-batch-filter", "batch_a");
    pick("source-quantity-filter", "1", "input"); doc.getElementById("source-add").click();
    doc.getElementById("delivery-confirm").click(); await shell.inFlight();
    assert.ok(shell.plans[0], doc.getElementById("delivery-feedback").textContent);
    assert.equal(shell.plans[0].operations.find(op => op.entity === "delivery_sources").values.column_batch, "batch_a");
  } finally { shell.dom.window.close(); }
});

/** 已存交付草稿 DD：一行 10（单价 10.2215）+ 一来源 10（义务直排，无计划项/指令源）。 */
function draftFixture() {
  const data = dataset();
  data.delivery_documents.push({ id: "dd", digest: "g-dd", values: { phase: "delivery_draft", document_no: "DD", date: "2026-01-08", agreement: "agr_c", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: null } });
  data.delivery_lines.push({ id: "dl", digest: "g-ld", values: { document: "dd", order: 1, package: "pkg_p", project: "prj_a", material: "mat_a", unit: "件", purpose: "normal", quantity: "10", price_version: null, price_note: null, unit_price: "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: "10222", tax_amount: "0", gross_amount: "10222", original_line: null } });
  data.delivery_sources.push({ id: "ds", digest: "g-sd", values: { owner_line: "dl", order: 1, obligation: "obl_o", plan_item: null, column_batch: null, instruction_source: null, transferred_from: null, quantity: "10", net_amount: "10222", tax_amount: "0", gross_amount: "10222" } });
  return data;
}
const typeInto = (shell, element, value) => { element.value = value; element.dispatchEvent(new shell.dom.window.Event("input", { bubbles: true })); };
/** 保存草稿到 applied：宿主回执后插件先 mark(false) 再重读（真实链路），这里把 pending 复位。 */
async function saveDraftApplied(shell) {
  shell.doc.getElementById("delivery-save-draft").click(); await shell.inFlight();
  await shell.confirm()({ status: "applied", requestId: "req-applied", newIds: {} });
  shell.authority.pending = null;
}

test("跨表读取期间交付头发生变化时禁用编辑，不发布新旧混合单据，重试后读取同一版本", async t => {
  const data = draftFixture(), shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  const list = shell.doc.getElementById("document-list");
  const previous = list.textContent;
  shell.authority.readFixture = key => {
    if (key === "delivery_lines") {
      data.delivery_documents[1].values.document_no = "DD-NEW";
      Object.assign(data.delivery_lines[1].values, { quantity: "8", gross_amount: "8177", net_amount: "8177" });
      Object.assign(data.delivery_sources[1].values, { quantity: "8", gross_amount: "8177", net_amount: "8177" });
      shell.host.options.revision.set("delivery_documents", 2);
      shell.host.options.revision.set("delivery_lines", 2);
    }
    return data[key];
  };
  await assert.rejects(shell.ui.load(), /读取期间来源已变化/);
  assert.equal(list.textContent, previous);
  assert.equal(shell.doc.getElementById("delivery-fields").disabled, true);
  await shell.ui.load();
  assert.match(list.textContent, /DD-NEW/);
  loadNamedDraft(shell, "DD-NEW");
  assert.equal(shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]').value, "8");
});

test("宿主倒序回读行与来源时，只改日期不会重排业务顺序或转移尾差", async t => {
  const data = dataset();
  data.delivery_documents[0].values.phase = "delivery_draft";
  const first = data.delivery_lines[0], sourceA = data.delivery_sources[0];
  Object.assign(first.values, { quantity: "2", unit_price: "0.005", net_amount: "1", gross_amount: "1" });
  data.delivery_lines.unshift({ id: "l2", digest: "g-l2", values: { ...first.values, order: 2, quantity: "1" } });
  Object.assign(sourceA.values, { quantity: "1", net_amount: "1", gross_amount: "1" });
  data.delivery_sources.unshift({ id: "s2", digest: "g-s2", values: { ...sourceA.values, order: 2, net_amount: "0", gross_amount: "0" } });
  const shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  loadNamedDraft(shell, "INS-1");
  shell.pick("actual-date", "2026-02-10", "input");
  shell.doc.getElementById("delivery-save-draft").click();
  await shell.inFlight();
  assert.equal(shell.plans.length, 1, shell.doc.getElementById("delivery-feedback").textContent);
  const changes = shell.plans[0].operations;
  const order = entity => changes.filter(op => op.entity === entity).map(op => [op.recordId, op.values.order, op.values.net_amount]);
  assert.deepEqual(order("delivery_lines"), [["l1", 1, "1"], ["l2", 2, "1"]]);
  assert.deepEqual(order("delivery_sources"), [["s1", 1, "1"], ["s2", 2, "0"]]);
});

test("切换新行包件后，原行来源的义务与列批仍显示预览将采用的实际值", async t => {
  const data = twoPackageDataset(true);
  data.delivery_documents[0].values.phase = "delivery_draft";
  data.column_batches.push({ id: "batch_a", digest: "g-b", values: { package: "pkg_p", label: "合成第一批" } });
  data.delivery_sources[0].values.column_batch = "batch_a";
  const shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  loadNamedDraft(shell, "INS-1");
  shell.pick("delivery-package", "pkg_q");
  const obligation = shell.doc.querySelector('#source-lines [aria-label="来源1确认义务"]');
  const batch = shell.doc.querySelector('#source-lines [aria-label="来源1归属列批"]');
  assert.equal(obligation.value, "obl_o");
  assert.equal(batch.value, "batch_a");
  assert.match(batch.selectedOptions[0].textContent, /合成第一批/);
  shell.doc.getElementById("delivery-save-draft").click();
  await shell.inFlight();
  const source = shell.plans[0].operations.find(op => op.recordId === "s1");
  assert.deepEqual([source.values.obligation, source.values.column_batch], [obligation.value, batch.value]);
});

test("关闭与转移跨页保留目标指令和输入，替换详情前可以取消或确认放弃", async t => {
  for (const [name, input] of [["关闭指令", "close-reason"], ["转移余量", "transfer-no"]]) {
    const data = dataset();
    for (let i = 0; i < 150; i++) {
      data.delivery_documents.push({ id: "d" + i, digest: "g-" + i,
        values: { ...data.delivery_documents[0].values, phase: "delivery_confirmed", document_no: "D-" + i, date: "2026-01-01" } });
      data.delivery_lines.push({ id: "l_" + i, digest: "gl-" + i, values: { ...data.delivery_lines[0].values, document: "d" + i } });
    }
    const shell = mount(data);
    t.after(() => shell.dom.window.close());
    await shell.ui.load();
    const { doc } = shell;
    const initial = [...doc.querySelectorAll("#document-list button")].find(button => button.textContent === name);
    initial.click();
    shell.pick(input, "保留我的输入", "input");
    doc.querySelector("#delivery-pages button:last-child").click();
    const next = doc.querySelector("#document-list button");
    next.click();
    assert.equal(shell.confirm()?.origin, next);
    assert.match(doc.getElementById("document-detail").textContent, /INS-1/);
    assert.equal(doc.getElementById(input).value, "保留我的输入");
    assert.equal(shell.dirty, true);
    next.click();
    assert.equal(await shell.confirm().action(), true);
    assert.equal(doc.getElementById(input), null);
    assert.match(doc.getElementById("document-detail").textContent, /D-149/);
    assert.equal(shell.dirty, false);
    assert.deepEqual(shell.plans, []);
  }
});

test("刷新清除旧单据详情，过期的载入操作不能把旧单号与日期带入新草稿", async () => {
  const data = draftFixture(), shell = mount(data);
  const { doc } = shell;
  try {
    await shell.ui.load();
    const row = [...doc.querySelectorAll("#document-list tr")].find(row => row.cells[0].textContent === "DD");
    row.querySelector("button").click();
    const load = doc.querySelector("#document-detail button");
    const updated = data.delivery_documents.find(item => item.id === "dd");
    updated.values.document_no = "DD-2";
    updated.values.date = "2026-03-03";
    updated.digest = "g-dd-2";
    await shell.ui.load();
    assert.equal(doc.getElementById("document-detail").childElementCount, 0);
    load.click();
    assert.equal(doc.getElementById("document-no").value, "");
    assert.equal(shell.dirty, false);
    loadNamedDraft(shell, "DD-2");
    assert.equal(doc.getElementById("document-no").value, "DD-2");
    assert.equal(doc.getElementById("actual-date").value, "2026-03-03");
  } finally { shell.dom.window.close(); }
});

test("放弃发生冲突的草稿后，新建单据不沿用原草稿的阻断或记录标识", async () => {
  const data = draftFixture(), shell = mount(data);
  const { doc, pick } = shell;
  try {
    await shell.ui.load();
    loadNamedDraft(shell, "DD");
    pick("document-no", "DD-EDIT", "input");
    const head = data.delivery_documents.find(item => item.id === "dd");
    head.values.note = "另一处更新";
    head.digest = "g-dd-other";
    await shell.ui.load();
    assert.match(doc.getElementById("delivery-feedback").textContent, /阻止保存/);
    doc.getElementById("delivery-reset").click();
    await shell.confirm().action();
    pick("delivery-view", "editor");
    pick("delivery-mode", "register");
    pick("delivery-package", "pkg_p");
    pick("document-no", "NEW-01", "input");
    pick("actual-date", "2026-03-04", "input");
    pick("line-material", "mat_a");
    pick("line-quantity", "2", "input");
    doc.getElementById("line-add").click();
    doc.getElementById("delivery-save-draft").click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 1, doc.getElementById("delivery-feedback").textContent);
    const next = shell.plans[0].operations.find(op => op.entity === "delivery_documents");
    assert.equal(next.kind, "create");
    assert.equal(next.values.document_no, "NEW-01");
    assert.equal(shell.plans[0].operations.some(op => ["dd", "dl", "ds"].includes(op.recordId)), false);
  } finally { shell.dom.window.close(); }
});

test("草稿重读对齐最新事实：他处改为 5 后再读取显示 5，再次保存用新 digest 配 5 而非旧 10", async () => {
  const data = draftFixture(), shell = mount(data);
  try {
    const rowQuantity = () => shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]');
    await shell.ui.load(); loadNamedDraft(shell, "DD");
    assert.equal(rowQuantity().value, "10");
    await saveDraftApplied(shell);
    assert.equal(shell.dirty, false, "保存已应用后编辑器回到未脏");
    assert.equal(rowQuantity().value, "10", "保存后重读仍是权威值");
    // 他处把同一记录改成 5（digest 随之变化）；总览下钻无论脏否都会重读。
    const line = data.delivery_lines.find(row => row.id === "dl"), source = data.delivery_sources.find(row => row.id === "ds");
    line.digest = "g-ld-2"; line.values.quantity = "5"; line.values.net_amount = "5111"; line.values.gross_amount = "5111";
    source.digest = "g-sd-2"; source.values.quantity = "5"; source.values.net_amount = "5111"; source.values.gross_amount = "5111";
    await shell.ui.load();
    assert.equal(rowQuantity().value, "5", "编辑器显示最新数量 5（反例：仍显示旧 10）");
    assert.equal(shell.doc.getElementById("delivery-feedback").textContent, "");
    shell.doc.getElementById("delivery-save-draft").click(); await shell.inFlight();
    const savedLine = shell.plans[1].operations.find(op => op.entity === "delivery_lines");
    assert.deepEqual([savedLine.recordId, savedLine.expectedDigest, savedLine.values.quantity], ["dl", "g-ld-2", "5"], "新 digest 必须配最新内容（反例：g-ld-2 配旧 10 覆盖他处改动）");
    assert.equal(shell.plans[1].operations.find(op => op.entity === "delivery_sources").values.quantity, "5");
  } finally { shell.dom.window.close(); }
});

test("编辑中的草稿被他处删除：有未保存输入则保留并拒绝保存；无输入则退出编辑并提示", async () => {
  const data = draftFixture(), shell = mount(data);
  const { doc } = shell;
  const rowQuantity = () => doc.querySelector('#delivery-lines input[aria-label="行数量"]');
  const feedback = () => doc.getElementById("delivery-feedback").textContent;
  const removeDraft = () => {
    data.delivery_documents = data.delivery_documents.filter(row => row.id !== "dd");
    data.delivery_lines = data.delivery_lines.filter(row => row.id !== "dl");
    data.delivery_sources = data.delivery_sources.filter(row => row.id !== "ds");
  };
  try {
    await shell.ui.load(); loadNamedDraft(shell, "DD");
    typeInto(shell, rowQuantity(), "7");
    removeDraft();
    await shell.ui.load();
    assert.equal(rowQuantity().value, "7", "未保存输入不被重读清掉");
    assert.match(feedback(), /已被删除.*不能再按原身份保存/);
    doc.getElementById("delivery-save-draft").click(); doc.getElementById("delivery-confirm").click();
    assert.equal(shell.plans.length, 0, "被删草稿不再生成任何更新/确认计划");
    assert.match(feedback(), /不能再按原身份保存/);
    doc.getElementById("delivery-reset").click(); await shell.confirm().action();
    assert.equal(doc.getElementById("document-no").value, "", "放弃后编辑身份与表头一并清空");
    // 保存已应用（无未保存输入）后草稿被删：重读即退出编辑，不会拿空身份再更新。
    Object.assign(data, draftFixture());
    await shell.ui.load(); loadNamedDraft(shell, "DD");
    await saveDraftApplied(shell);
    assert.equal(shell.dirty, false);
    removeDraft();
    await shell.ui.load();
    assert.equal(doc.querySelectorAll("#delivery-lines tr").length, 0, "无未保存输入：退出草稿编辑");
    assert.equal(doc.getElementById("document-no").value, "");
    assert.match(feedback(), /已被删除，已退出草稿编辑/);
    shell.pick("actual-date", "2026-03-02", "input");
    doc.getElementById("delivery-save-draft").click();
    assert.equal(shell.plans.length, 1, "只剩先前那一次保存，不会再为被删草稿生成计划");
    assert.match(feedback(), /请至少添加一条交付明细/, "编辑器已空：按新草稿校验，而不是更新被删草稿");
  } finally { shell.dom.window.close(); }
});

test("编辑中的草稿被他处确认：阶段已变则保留输入并拒绝按草稿身份保存/确认", async () => {
  const data = draftFixture(), shell = mount(data);
  try {
    const rowQuantity = () => shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]');
    await shell.ui.load(); loadNamedDraft(shell, "DD");
    typeInto(shell, rowQuantity(), "6");
    data.delivery_documents.find(row => row.id === "dd").values.phase = "delivery_confirmed";
    await shell.ui.load();
    assert.equal(rowQuantity().value, "6", "输入保留");
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /已变为「已确认交付」.*不能再按原身份保存/);
    shell.doc.getElementById("delivery-save-draft").click(); shell.doc.getElementById("delivery-confirm").click();
    assert.equal(shell.plans.length, 0, "已确认单据不会被草稿保存/确认覆盖");
  } finally { shell.dom.window.close(); }
});

test("脏编辑器重读：他处改了同一草稿则阻止保存（不拿旧内容配新 digest）；未改则照常保存", async () => {
  const data = draftFixture(), shell = mount(data);
  try {
    const rowQuantity = () => shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]');
    await shell.ui.load(); loadNamedDraft(shell, "DD");
    await saveDraftApplied(shell);
    typeInto(shell, rowQuantity(), "7");
    await shell.ui.load();
    assert.equal(shell.doc.getElementById("delivery-feedback").textContent, "", "草稿未被改：脏输入照常保留、不阻断");
    const line = data.delivery_lines.find(row => row.id === "dl");
    line.digest = "g-ld-3"; line.values.price_note = "他处备注";
    await shell.ui.load();
    assert.equal(rowQuantity().value, "7", "未保存输入保留");
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /已被他处修改.*已阻止保存/);
    shell.doc.getElementById("delivery-save-draft").click();
    assert.equal(shell.plans.length, 1, "不生成计划");
    // 放弃输入后重新载入：按最新事实重建，可继续保存。
    shell.doc.getElementById("delivery-reset").click(); await shell.confirm().action();
    loadNamedDraft(shell, "DD");
    assert.equal(rowQuantity().value, "10");
    shell.doc.getElementById("delivery-save-draft").click(); await shell.inFlight();
    assert.equal(shell.plans[1].operations.find(op => op.entity === "delivery_lines").values.price_note, "他处备注", "重新载入后携带他处改动");
  } finally { shell.dom.window.close(); }
});

test("重读失败不覆盖：读取抛错时 load 拒绝、字段禁用，保存点击不产生计划", async () => {
  const data = draftFixture(), shell = mount(data);
  try {
    await shell.ui.load(); loadNamedDraft(shell, "DD");
    assert.equal(shell.doc.querySelector('#delivery-lines input[aria-label="行数量"]').value, "10");
    shell.authority.readFixture = async key => { if (key === "delivery_lines") throw new Error("网络中断"); return data[key] ?? []; };
    await assert.rejects(shell.ui.load(), /网络中断/);
    assert.equal(shell.doc.getElementById("delivery-fields").disabled, true);
    shell.doc.getElementById("delivery-save-draft").click(); shell.doc.getElementById("delivery-confirm").click();
    assert.equal(shell.plans.length, 0, "读取失败时不会用旧内容生成任何计划");
  } finally { shell.dom.window.close(); }
});

test("来源数量改动即时同步「已分配」与未分配提示；中间输入不当 0 也不炸表，恢复后重算", async () => {
  const shell = mount(dataset());
  const { doc } = shell;
  const allocatedCell = () => doc.querySelector("#delivery-lines tr").cells[4].textContent;
  const hint = () => doc.getElementById("delivery-unallocated").textContent;
  const sourceQuantity = () => doc.querySelector('#source-lines input[aria-label="来源数量"]');
  const rowQuantity = () => doc.querySelector('#delivery-lines input[aria-label="行数量"]');
  try {
    await shell.ui.load();
    const { pick } = shell;
    pick("delivery-view", "editor"); pick("delivery-mode", "register"); pick("delivery-package", "pkg_p");
    pick("document-no", "ALLOC", "input"); pick("actual-date", "2026-03-02", "input");
    pick("line-material", "mat_a"); pick("line-quantity", "10", "input"); pick("line-price", "10", "input"); pick("line-rate", "0", "input");
    doc.getElementById("line-add").click();
    doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    pick("source-obligation-filter", "obl_o"); pick("source-quantity-filter", "8", "input"); doc.getElementById("source-add").click();
    assert.deepEqual([allocatedCell(), hint().includes("未分配 2")], ["8", true]);
    const before = sourceQuantity();
    typeInto(shell, before, "7");
    assert.deepEqual([allocatedCell(), hint().includes("未分配 3")], ["7", true], "改来源数量即时重算（反例：仍显示 8 / 未分配 2）");
    assert.equal(sourceQuantity(), before, "来源输入未重建（焦点、光标保留）");
    for (const intermediate of ["", "1."]) {
      typeInto(shell, sourceQuantity(), intermediate);
      assert.equal(allocatedCell(), "—", `中间输入 ${JSON.stringify(intermediate)} 显示占位而不是 0`);
      assert.match(hint(), /未填完整/);
      assert.doesNotMatch(hint(), /未分配 10|未分配 9/, "中间输入不当 0 参与「未分配」计算");
      assert.equal(doc.getElementById("delivery-feedback").textContent, "", "中间输入不抛错");
    }
    assert.equal(doc.querySelectorAll("#delivery-lines tr").length, 1, "表格未被清空");
    // 中间输入态切换选中行（重建来源表）也不炸；恢复 8 后重算一致。
    doc.querySelector('#delivery-lines input[name="line-pick"]').click();
    assert.deepEqual([doc.querySelectorAll("#delivery-lines tr").length, doc.querySelectorAll("#source-lines tr").length, sourceQuantity().value], [1, 1, "1."]);
    typeInto(shell, sourceQuantity(), "8");
    assert.deepEqual([allocatedCell(), hint().includes("未分配 2")], ["8", true], "恢复有效值后重新同步");
    typeInto(shell, rowQuantity(), "");
    assert.equal(doc.querySelectorAll("#delivery-lines tr").length, 1, "行数量清空不炸表");
    assert.match(hint(), /未填完整/);
    typeInto(shell, rowQuantity(), "9");
    assert.equal(hint().includes("未分配 1"), true);
    assert.equal(allocatedCell(), "8");
  } finally { shell.dom.window.close(); }
});


// 快捷登记使用合成的双列批指令。面板取真实领域命令产生的事务计划，宿主原子提交另作桌面验证。
function registrationFixture({ separateLines = false, inferredBatch = false } = {}) {
  const data = dataset();
  const row = (id, values) => ({ id, digest: "guard-" + id, values });
  data.package_agreement_bindings.push(row("bound", { package: "pkg_p", agreement: "agr_c", state: "bound" }));
  data.column_batches.push(row("batch1", { package: "pkg_p", label: "A01" }), row("batch2", { package: "pkg_p", label: "101" }));
  const firstLogical = data.delivery_plan_logical_items[0];
  firstLogical.values.column_batch = "batch1";
  data.delivery_plan_logical_items.push(row("lg2", { ...firstLogical.values, column_batch: "batch2" }));
  const firstPlan = data.delivery_plan_items[0];
  firstPlan.values.quantity = separateLines ? "2" : "5";
  data.delivery_plan_items.push(row("pli_2", { ...firstPlan.values, logical_item: "lg2", quantity: separateLines ? "8" : "5" }));
  const firstLine = data.delivery_lines[0], firstSource = data.delivery_sources[0];
  Object.assign(firstSource.values, {
    quantity: separateLines ? "2" : "5", net_amount: separateLines ? "2044" : "5111",
    gross_amount: separateLines ? "2044" : "5111", column_batch: inferredBatch ? null : "batch1",
  });
  if (separateLines) {
    Object.assign(firstLine.values, { quantity: "2", net_amount: "2044", gross_amount: "2044" });
    data.delivery_lines.unshift(row("l2", { ...firstLine.values, order: 2, quantity: "8", net_amount: "8177", gross_amount: "8177" }));
  }
  data.delivery_sources.unshift(row("s2", {
    ...firstSource.values, owner_line: separateLines ? "l2" : "l1", order: separateLines ? 1 : 2,
    plan_item: "pli_2", column_batch: "batch2", quantity: separateLines ? "8" : "5",
    net_amount: separateLines ? "8177" : "5111", gross_amount: separateLines ? "8177" : "5111",
  }));
  return data;
}

test("开放指令余量能跨页定位指定来源，替换输入前确认，重读后废止旧入口", async t => {
  const data = registrationFixture();
  addRecentDeliveries(data);
  const shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  const { doc, pick } = shell;
  const detail = doc.getElementById("document-detail");
  doc.getElementById("delivery-open").closest("details").open = true;
  pick("delivery-open", "dls_s2");
  assert.doesNotMatch(doc.getElementById("document-list").textContent, /INS-1/);
  assert.equal(detail.textContent, "");
  const view = doc.querySelector("#delivery-open-action button");
  assert.ok(view, "余量选项应能打开原指令");
  view.click();
  assert.match(doc.getElementById("delivery-pages").textContent, /151–152 \/ 152/);
  assert.match(doc.getElementById("document-list").textContent, /INS-1/);
  assert.equal(doc.activeElement.dataset.instructionSource, "dls_s2");
  assert.equal(doc.activeElement.value, "");
  assert.equal(shell.dirty, false);

  const input = doc.activeElement;
  typeInto(shell, input, "3");
  pick("delivery-open", "dls_s1");
  view.click();
  assert.equal(shell.confirm().origin, view);
  assert.equal(input.value, "3");
  assert.equal(await shell.confirm().action(), true);
  assert.equal(doc.activeElement.dataset.instructionSource, "dls_s1");
  assert.equal(shell.dirty, false);
  await shell.ui.load();
  view.click();
  assert.equal(detail.textContent, "");
  assert.deepEqual(shell.plans, []);
});

function showInstruction(shell) {
  shell.ui.locate("delivery_documents", "ins", "pkg_p");
  assert.match(shell.doc.getElementById("document-detail").textContent, /INS-1/);
}
function enterRegistration(shell, first = "3", second = "5") {
  const inputs = shell.doc.querySelectorAll("[data-instruction-source]");
  assert.equal(inputs.length, 2);
  typeInto(shell, inputs[0], first);
  typeInto(shell, inputs[1], second);
  shell.doc.getElementById("instruction-start-registration").click();
}
async function previewRegistration(shell, no = "DLV-8", date = "2026-01-10", action = "delivery-confirm") {
  shell.pick("document-no", no, "input");
  shell.pick("actual-date", date, "input");
  const count = shell.plans.length;
  shell.doc.getElementById(action).click();
  await shell.inFlight();
  assert.equal(shell.plans.length, count + 1, shell.doc.getElementById("delivery-feedback").textContent);
  return shell.plans[count];
}
function addExecution(data, id, phase, sourceId, quantity, net) {
  const origin = data.delivery_sources.find(source => source.id === sourceId);
  const line = data.delivery_lines.find(row => row.id === origin.values.owner_line);
  data.delivery_documents.push({ id, digest: "guard-" + id, values: {
    ...data.delivery_documents[0].values, phase, document_no: id, date: "2026-01-08",
  } });
  data.delivery_lines.push({ id: id + "-line", digest: "guard-" + id + "-line", values: {
    ...line.values, document: id, order: 1, quantity, net_amount: net, gross_amount: net,
  } });
  data.delivery_sources.push({ id: id + "-source", digest: "guard-" + id + "-source", values: {
    ...origin.values, owner_line: id + "-line", order: 1, instruction_source: sourceId, quantity, net_amount: net, gross_amount: net,
  } });
}

test("按指令起草六次控件操作：同额错批按稳定来源、计划、列批、余额和并发守卫区分", async t => {
  for (const [first, second, firstNet, secondNet, firstRest, secondRest] of [
    ["3", "5", "3066", "5111", "2", "0"],
    ["5", "3", "5111", "3066", "0", "2"],
  ]) {
    const data = registrationFixture(), shell = mount(data);
    t.after(() => shell.dom.window.close());
    const { doc } = shell;
    await shell.ui.load();
    const reads = shell.host.reads.length;
    showInstruction(shell);
    const detail = doc.getElementById("instruction-registration");
    const inputs = [...detail.querySelectorAll("input")];
    assert.deepEqual(inputs.map(input => [input.dataset.instructionSource, input.getAttribute("aria-label")]), [
      ["dls_s1", "本次实发量 · 第 1 行 · 来源 1 · 列批 A01"],
      ["dls_s2", "本次实发量 · 第 1 行 · 来源 2 · 列批 101"],
    ]);
    assert.equal(inputs.every(input => input.tabIndex === 0 && !input.disabled), true);
    assert.match(detail.textContent, /包件 P · A · 配件 · 义务 S1.*已执行 0 件 · 余量 5 件/);
    assert.match(doc.activeElement.textContent, /INS-1/);
    const open = [...doc.getElementById("delivery-open").options].map(option => option.textContent);
    assert.match(open[0], /列批 A01 · 指令 INS-1 · 第 1 行 · 来源 1/);
    assert.match(open[1], /列批 101 · 指令 INS-1 · 第 1 行 · 来源 2/);

    let actions = 0;
    const fill = (element, value) => { actions++; typeInto(shell, element, value); };
    const click = id => { actions++; doc.getElementById(id).click(); };
    fill(inputs[0], first); fill(inputs[1], second); click("instruction-start-registration");
    assert.equal(shell.dirty, true);
    assert.equal(doc.activeElement.id, "document-no");
    assert.equal(doc.getElementById("instruction-registration"), null);
    assert.match(doc.getElementById("delivery-registration-origin").textContent, /INS-1.*1 行、2 个来源/);
    for (const id of ["document-no", "actual-date", "issue-date", "line-material", "line-quantity", "source-quantity-filter"])
      assert.equal(doc.getElementById(id).value, "");
    assert.equal(shell.plans.length, 0, "带入仅打开未保存编辑");
    assert.equal(doc.getElementById("delivery-package").value, "pkg_p");
    assert.equal(doc.getElementById("delivery-mode").value, "register");
    assert.deepEqual([...doc.querySelectorAll('#delivery-lines input[aria-label="行数量"]')].map(input => input.value), ["8"]);
    assert.deepEqual([...doc.querySelectorAll('#source-lines select[aria-label$="承接指令源"]')].map(input => input.value), ["dls_s1", "dls_s2"]);
    const manual = [...doc.getElementById("source-instruction-filter").options].slice(1).map(option => option.textContent);
    assert.deepEqual(manual, open);

    fill(doc.getElementById("document-no"), "DLV-8");
    fill(doc.getElementById("actual-date"), "2026-01-10");
    click("delivery-confirm"); await shell.inFlight();
    assert.equal(actions, 6);
    assert.equal(shell.host.reads.length, reads, "选择来源到预览复用同次工作区读取");
    assert.equal(shell.plans.length, 1, doc.getElementById("delivery-feedback").textContent);
    const plan = shell.plans[0], create = entity => plan.operations.filter(op => op.entity === entity && op.kind === "create");
    const head = create("delivery_documents")[0].values;
    assert.deepEqual([head.document_no, head.date, head.phase, head.agreement], ["DLV-8", "2026-01-10", "delivery_confirmed", "agr_c"]);
    const lines = create("delivery_lines");
    assert.equal(lines.length, 1, "两来源形成一条真实行");
    assert.deepEqual([lines[0].values.quantity, lines[0].values.net_amount, lines[0].values.project, lines[0].values.unit_price], ["8", "8177", "prj_a", "10.2215"]);
    assert.deepEqual(create("delivery_sources").map(op => [op.values.owner_line.tempId, op.values.instruction_source, op.values.plan_item, op.values.column_batch, op.values.quantity, op.values.net_amount]), [
      ["line_0", "s1", "pli_1", "batch1", first, firstNet],
      ["line_0", "s2", "pli_2", "batch2", second, secondNet],
    ]);
    assert.deepEqual(plan.operations.filter(op => op.kind === "update").map(op =>
      [op.entity, op.recordId, op.expectedDigest, op.values]), [
      ["delivery_documents", "ins", "guard-ins", { source_revision: 1 }],
      ["packages", "pkg_p", "guard-pkg_p", { project: "prj_a" }],
      ["package_agreement_bindings", "bound", "guard-bound", { agreement: "agr_c" }],
    ]);
    const preview = doc.getElementById("delivery-registration-preview");
    assert.equal(preview.hidden, false);
    assert.match(preview.textContent, /第 1 行.*净额 81\.77 CNY/);
    assert.ok(preview.textContent.includes(`A01 · ${first} 件 · 净额 ${firstNet.slice(0, -2)}.${firstNet.slice(-2)} CNY`));
    assert.ok(preview.textContent.includes(`101 · ${second} 件 · 净额 ${secondNet.slice(0, -2)}.${secondNet.slice(-2)} CNY`));

    await applyRegistrationFixture(shell, data, plan);
    assert.deepEqual(openInstructionSources(deliveryFactsFromRows(data)).map(status =>
      [status.source.id, status.executedQuantity, status.remainingQuantity]), [["dls_s1", first, firstRest], ["dls_s2", second, secondRest]]);
    assert.equal(doc.querySelector("#delivery-lines tr"), null);
    assert.equal(preview.hidden, true);
  }
});

test("有效来源才可带入：输入整组拒绝、空值跳过、计划列批只作识别、三位小数精确保存", async t => {
  const shell = mount(registrationFixture({ inferredBatch: true }));
  t.after(() => shell.dom.window.close());
  const { doc } = shell;
  await shell.ui.load();
  showInstruction(shell);
  const inputs = [...doc.querySelectorAll("[data-instruction-source]")];
  const carry = doc.getElementById("instruction-start-registration");
  carry.click();
  assert.match(doc.getElementById("delivery-feedback").textContent, /至少填写一项/);
  assert.equal(shell.dirty, false);
  typeInto(shell, inputs[0], "1.125");
  for (const [quantity, problem] of [["0", /大于 0/], ["-1", /正数/], ["1.2345", /最多 3 位/], ["5.001", /超过余量 5/], ["abc", /正数/]]) {
    typeInto(shell, inputs[1], quantity);
    carry.click();
    assert.equal(doc.activeElement, inputs[1]);
    assert.equal(inputs[1].getAttribute("aria-invalid"), "true");
    assert.match(doc.getElementById("instruction-quantity-error-1-2").textContent, problem);
    assert.equal(inputs[0].value, "1.125");
    assert.equal(inputs[1].value, quantity);
    assert.equal(doc.querySelector("#delivery-lines tr"), null);
    assert.deepEqual(shell.plans, []);
  }
  typeInto(shell, inputs[1], " ");
  assert.match(inputs[0].getAttribute("aria-label"), /列批 A01/);
  carry.click();
  const batch = doc.querySelector('#source-lines [aria-label="来源1归属列批"]');
  assert.deepEqual([batch.value, batch.selectedOptions[0].textContent], ["", "随计划 · A01"]);
  const plan = await previewRegistration(shell);
  const line = plan.operations.find(op => op.entity === "delivery_lines").values;
  assert.deepEqual([line.quantity, line.net_amount], ["1.125", "1150"]);
  assert.deepEqual(plan.operations.filter(op => op.entity === "delivery_sources").map(({ values: v }) =>
    [v.instruction_source, v.plan_item, v.column_batch, v.quantity, v.net_amount]), [["s1", "pli_1", null, "1.125", "1150"]]);
});

test("全部余量只带入未执行的有效来源，草稿不扣，未分配数量明确留在指令", async t => {
  const data = registrationFixture();
  const second = data.delivery_sources.find(row => row.id === "s2");
  Object.assign(second.values, { quantity: "4", net_amount: "4089", gross_amount: "4089" });
  addExecution(data, "act-a", "delivery_confirmed", "s1", "3", "3066");
  addExecution(data, "act-b", "delivery_confirmed", "s2", "4", "4089");
  addExecution(data, "draft-a", "delivery_draft", "s1", "2", "2044");
  data.delivery_documents[0].values.source_revision = 2;
  const shell = mount(data);
  t.after(() => shell.dom.window.close());
  const { doc } = shell;
  await shell.ui.load();
  showInstruction(shell);
  const detail = doc.getElementById("instruction-registration");
  assert.match(detail.textContent, /已执行 3 件 · 余量 2 件/);
  assert.match(detail.textContent, /已执行 4 件 · 余量 0 件/);
  assert.match(detail.textContent, /有 1 件 未分配来源/);
  assert.deepEqual([...detail.querySelectorAll("input")].map(input => input.dataset.instructionSource), ["dls_s1"]);
  doc.getElementById("instruction-fill-remaining").click();
  assert.equal(shell.dirty, true);
  assert.equal(detail.querySelector("input").value, "2");
  assert.deepEqual(shell.plans, []);
  doc.getElementById("instruction-start-registration").click();
  const plan = await previewRegistration(shell, "DLV-REST");
  assert.deepEqual(plan.operations.filter(op => op.entity === "delivery_sources").map(({ values: v }) =>
    [v.instruction_source, v.quantity, v.net_amount]), [["s1", "2", "2044"]]);
  assert.equal(plan.operations.find(op => op.recordId === "ins").values.source_revision, 3);
});

test("宿主倒序返回的两条真实行保持业务顺序、价税依据和独立舍入", async t => {
  const data = registrationFixture({ separateLines: true });
  data.materials[0].values.unit = "箱";
  data.price_versions.push({ id: "pv", digest: "guard-pv", values: { code: "PV-1" } });
  for (const row of data.delivery_lines) Object.assign(row.values, { price_version: "pv", price_note: "合成报价依据", currency: "USD" });
  const shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  showInstruction(shell);
  enterRegistration(shell, "2", "8");
  const plan = await previewRegistration(shell);
  assert.deepEqual(plan.operations.filter(op => op.entity === "delivery_lines").map(({ values: v }) =>
    [v.order, v.quantity, v.net_amount, v.unit, v.purpose, v.currency, v.price_version, v.price_note, v.unit_price, v.tax_basis, v.tax_rate]), [
    [1, "2", "2044", "件", "normal", "USD", "pv", "合成报价依据", "10.2215", "exclusive", "0"],
    [2, "8", "8177", "件", "normal", "USD", "pv", "合成报价依据", "10.2215", "exclusive", "0"],
  ]);
  assert.deepEqual(plan.operations.filter(op => op.entity === "delivery_sources").map(({ values: v }) =>
    [v.owner_line.tempId, v.instruction_source, v.column_batch, v.net_amount]), [
    ["line_0", "s1", "batch1", "2044"], ["line_1", "s2", "batch2", "8177"],
  ]);
});

test("带入未定价和免费用途时保留 null 与零", async t => {
  const data = registrationFixture({ separateLines: true });
  const unknownLine = data.delivery_lines.find(row => row.id === "l1");
  const unknownSource = data.delivery_sources.find(row => row.id === "s1");
  Object.assign(unknownLine.values, { unit_price: null, tax_rate: null, net_amount: null, tax_amount: null, gross_amount: null });
  Object.assign(unknownSource.values, { net_amount: null, tax_amount: null, gross_amount: null });
  const freeLine = data.delivery_lines.find(row => row.id === "l2");
  const freeSource = data.delivery_sources.find(row => row.id === "s2");
  Object.assign(freeLine.values, { purpose: "gift", unit_price: "0", tax_basis: "inclusive", tax_rate: "0", net_amount: "0", tax_amount: "0", gross_amount: "0" });
  Object.assign(freeSource.values, { net_amount: "0", tax_amount: "0", gross_amount: "0" });
  const shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  showInstruction(shell);
  enterRegistration(shell, "2", "8");
  const plan = await previewRegistration(shell);
  assert.deepEqual(plan.operations.filter(op => op.entity === "delivery_lines").map(({ values: v }) =>
    [v.purpose, v.unit_price, v.tax_basis, v.tax_rate, v.net_amount, v.tax_amount, v.gross_amount]), [
    ["normal", null, "exclusive", null, null, null, null],
    ["gift", "0", "inclusive", "0", "0", "0", "0"],
  ]);
  assert.match(shell.doc.getElementById("delivery-registration-preview").textContent, /单价未知.*净额 —.*含税单价 0 CNY.*净额 0\.00 CNY/);
});


function addOriginalDelivery(data) {
  data.delivery_documents.push({ id: "actual", digest: "guard-actual", values: {
    ...data.delivery_documents[0].values, phase: "delivery_confirmed", document_no: "ORIGINAL", date: "2026-01-04",
  } });
  data.delivery_lines.push({ id: "orig", digest: "guard-orig", values: { ...data.delivery_lines[0].values, document: "actual" } });
}
function applyRegistrationFixture(shell, data, plan) {
  Object.assign(shell.host.records, structuredClone(data));
  const { receipt } = shell.host.apply(plan);
  const newIds = {};
  for (const [index, operation] of plan.operations.entries()) {
    if (operation.kind === "create") (newIds[operation.entity] ??= {})[operation.tempId] = receipt.rows[index].recordId;
  }
  Object.assign(data, shell.host.records);
  return shell.confirm()({ status: "applied", requestId: "req_registration", newIds });
}

async function savedInstructionRegistration(second = "") {
  const data = registrationFixture();
  const shell = mount(data);
  try {
    await shell.ui.load();
    showInstruction(shell);
    enterRegistration(shell, "3", second);
    const draft = await previewRegistration(shell, "DLV-COLD", "2026-01-10", "delivery-save-draft");
    await applyRegistrationFixture(shell, data, draft);
    return data;
  } finally { shell.dom.window.close(); }
}
async function reopenRegistration(data) {
  const shell = mount(data);
  await shell.ui.load();
  const row = [...shell.doc.querySelectorAll("#document-list tr")].find(tr => tr.cells[0].textContent === "DLV-COLD");
  row.querySelector("button").click();
  [...shell.doc.querySelectorAll("#document-detail button")].find(button => button.textContent === "载入草稿编辑").click();
  assert.equal(shell.doc.getElementById("document-no").value, "DLV-COLD");
  return shell;
}

function legacyRegistration({ inferredBatch = false, plan = null, batch = null } = {}) {
  const data = registrationFixture({ inferredBatch });
  addExecution(data, "legacy", "delivery_draft", "s1", "3", "3066");
  data.delivery_documents.find(row => row.id === "legacy").values.document_no = "DLV-COLD";
  const saved = data.delivery_sources.find(row => row.id === "legacy-source");
  Object.assign(saved.values, { plan_item: plan, column_batch: batch });
  return data;
}

for (const [name, options, expectedBatch, shown] of [
  ["原指令明示列批", {}, "batch1", "A01"],
  ["列批仅随计划展示", { inferredBatch: true }, null, "随计划 · A01"],
  ["只有草稿明示列批", { inferredBatch: true, batch: "batch2" }, "batch2", "101"],
]) {
  test("旧承接草稿缺省计划：" + name + "，锁定项、预览和交付来源一致", async t => {
    const data = legacyRegistration(options);
    const shell = await reopenRegistration(data);
    t.after(() => shell.dom.window.close());
    const { doc } = shell;
    const plan = doc.querySelector('#source-lines [aria-label="来源1计划项"]');
    const batch = doc.querySelector('#source-lines [aria-label="来源1归属列批"]');
    assert.ok(plan.disabled && batch.disabled);
    assert.equal(plan.value, "pli_1");
    assert.match(plan.selectedOptions[0].textContent, /计划 5.*pli_1/);
    assert.deepEqual([batch.value, batch.selectedOptions[0].textContent], [expectedBatch ?? "", shown]);
    assert.deepEqual(shell.plans, []);
    doc.getElementById("delivery-confirm").click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 1, doc.getElementById("delivery-feedback").textContent);
    const op = shell.plans[0].operations.find(item => item.entity === "delivery_sources");
    assert.deepEqual([op.recordId, op.values.instruction_source, op.values.plan_item, op.values.column_batch, op.values.net_amount],
      ["legacy-source", "s1", "pli_1", expectedBatch, "3066"]);
    assert.match(doc.getElementById("delivery-registration-preview").textContent,
      expectedBatch === "batch2" ? /INS-1.*来源 1.*列批 101.*3 件/ : /INS-1.*来源 1.*列批 A01.*3 件/);
  });
}

test("旧承接草稿明示列批冲突：保存和确认均保留原输入，重新指定承接后才能预览", async t => {
  const shell = await reopenRegistration(legacyRegistration({ batch: "batch2" }));
  t.after(() => shell.dom.window.close());
  const { doc } = shell;
  const linked = doc.querySelector('#source-lines [aria-label="来源1承接指令源"]');
  const batch = doc.querySelector('#source-lines [aria-label="来源1归属列批"]');
  for (const id of ["delivery-save-draft", "delivery-confirm"]) {
    doc.getElementById(id).click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 0);
    const feedback = doc.getElementById("delivery-feedback");
    assert.equal(doc.activeElement, feedback);
    assert.match(feedback.textContent, /第 1 行.*来源 1.*列批.*101.*A01.*重新选择/);
    assert.deepEqual([linked.value, batch.value], ["dls_s1", "batch2"]);
    assert.equal(doc.querySelector('#source-lines [aria-label="来源数量"]').value, "3");
    assert.ok(shell.dirty);
  }
  linked.focus();
  for (const value of ["", "dls_s1"]) {
    linked.value = value;
    linked.dispatchEvent(new shell.dom.window.Event("change", { bubbles: true }));
  }
  assert.equal(batch.value, "batch1");
  doc.getElementById("delivery-confirm").click();
  await shell.inFlight();
  assert.equal(shell.plans.length, 1, doc.getElementById("delivery-feedback").textContent);
  const updated = shell.plans[0].operations.find(op => op.entity === "delivery_sources").values;
  assert.deepEqual([updated.instruction_source, updated.column_batch, updated.quantity], ["s1", "batch1", "3"]);
});

test("未编辑确认也拒绝原指令与草稿明确冲突的计划或列批，历史记录仍可读", () => {
  for (const [options, message] of [[{ batch: "batch2" }, /列批.*101.*A01/], [{ plan: "pli_2" }, /原计划份额/]]) {
    const data = legacyRegistration(options);
    const facts = deliveryFactsFromRows(data);
    const draft = facts.documents.find(doc => doc.phase === "delivery_draft");
    assert.throws(() => confirmDeliveryDraft(data, facts, draft.id, "2026-01-11"), message);
  }
});

test("按指令保存后冷重开，当前包件重绑或缺失时不能借原指令记到另一项目", async t => {
  const original = await savedInstructionRegistration();
  for (const [label, change, message] of [
    ["项目重绑", data => { data.packages[0].values.project = "prj_b"; }, /项目.*指令|指令.*项目/],
    ["合同重绑", data => { data.package_agreement_bindings[0].values.agreement = "other"; }, /合同/],
    ["来源缺失包件", data => { data.obligations[0].values.package = null; }, /包件/],
  ]) {
    const data = structuredClone(original);
    change(data);
    const shell = await reopenRegistration(data);
    t.after(() => shell.dom.window.close());
    for (const id of ["delivery-save-draft", "delivery-confirm"]) {
      shell.doc.getElementById(id).click();
      await shell.inFlight();
      assert.equal(shell.plans.length, 0, label);
      assert.match(shell.doc.getElementById("delivery-feedback").textContent, message, label);
    }
    assert.equal(shell.doc.getElementById("document-no").value, "DLV-COLD");
    assert.equal(shell.doc.querySelector('#source-lines [aria-label="来源数量"]').value, "3");
    assert.equal(shell.dirty, true);
  }
});

test("冷重开仍可按原指令预览草稿，摘要和原子计划均保留原来源", async t => {
  const data = await savedInstructionRegistration(), shell = await reopenRegistration(data);
  t.after(() => shell.dom.window.close());
  const draft = data.delivery_documents.find(row => row.values.document_no === "DLV-COLD");
  assert.match(shell.doc.getElementById("delivery-registration-origin").textContent, /INS-1.*1 行、1 个来源/);
  shell.doc.getElementById("delivery-confirm").click();
  await shell.inFlight();
  assert.equal(shell.plans.length, 1);
  const ops = shell.plans[0].operations;
  assert.equal(ops.find(op => op.recordId === draft.id).values.phase, "delivery_confirmed");
  assert.equal(ops.find(op => op.entity === "delivery_lines").values.project, "prj_a");
  assert.equal(ops.find(op => op.entity === "delivery_sources").values.instruction_source, "s1");
  assert.equal(ops.find(op => op.recordId === "ins").values.source_revision, 1);
  const preview = shell.doc.getElementById("delivery-registration-preview");
  assert.equal(preview.hidden, false);
  assert.match(preview.textContent, /INS-1.*来源 1.*A01.*3 件.*30\.66/);
});

function addBoxInstruction(data) {
  const copy = (row, id, changes) => ({ id, digest: "guard-" + id, values: { ...row.values, ...changes } });
  data.materials[0].values.unit = "箱";
  data.obligations.push(copy(data.obligations[0], "box", { source_key: "BOX", unit: "箱" }));
  data.delivery_documents.push(copy(data.delivery_documents.find(row => row.id === "ins"), "ins_box", { document_no: "INS-BOX" }));
  data.delivery_lines.push(copy(data.delivery_lines.find(row => row.id === "l1"), "l_box", { document: "ins_box", unit: "箱" }));
  data.delivery_sources.push(copy(data.delivery_sources.find(row => row.id === "s1"), "s_box",
    { owner_line: "l_box", obligation: "box", plan_item: null, column_batch: null, quantity: "10", net_amount: "10222", gross_amount: "10222" }));
}

for (const [reopen, second] of [[true, ""], [false, "5"], [true, "5"]]) {
  test(`${reopen ? "重开" : "新建"}${second ? "双来源" : "单来源"}改选箱指令时指出行和来源，恢复后仍按件价办理`, async t => {
    const data = reopen ? await savedInstructionRegistration(second) : registrationFixture();
    addBoxInstruction(data);
    const shell = reopen ? await reopenRegistration(data) : mount(data);
    t.after(() => shell.dom.window.close());
    const { doc, pick } = shell;
    if (!reopen) {
      await shell.ui.load();
      showInstruction(shell);
      enterRegistration(shell, "3", second);
      pick("document-no", "UNIT-MIX", "input");
      pick("actual-date", "2026-01-15", "input");
    }
    const which = second ? 2 : 1;
    const select = doc.querySelector(`#source-lines [aria-label="来源${which}承接指令源"]`);
    const choose = value => {
      select.focus();
      select.value = value;
      select.dispatchEvent(new shell.dom.window.Event("change", { bubbles: true }));
      assert.equal(select.value, value);
    };
    const initial = select.value;
    assert.equal(initial, second ? "dls_s2" : "dls_s1");
    choose("dls_s_box");
    for (const id of ["delivery-save-draft", "delivery-confirm"]) {
      doc.getElementById(id).click();
      await shell.inFlight();
      assert.equal(shell.plans.length, 0);
      const feedback = doc.getElementById("delivery-feedback");
      assert.equal(doc.activeElement, feedback);
      assert.match(feedback.textContent, new RegExp(`第 1 行.*件.*来源 ${which}.*箱.*换算`));
      assert.equal(doc.querySelector('#delivery-lines [aria-label="行数量"]').value, second ? "8" : "3");
      assert.equal(select.value, "dls_s_box");
      assert.ok(shell.dirty);
    }
    choose(initial);
    doc.getElementById("delivery-confirm").click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 1, doc.getElementById("delivery-feedback").textContent);
    const ops = shell.plans[0].operations;
    const line = ops.find(op => op.entity === "delivery_lines").values;
    assert.deepEqual([line.unit, line.net_amount], ["件", second ? "8177" : "3066"]);
    assert.deepEqual(ops.filter(op => op.entity === "delivery_sources").map(op => op.values.instruction_source),
      second ? ["s1", "s2"] : ["s1"]);
  });
}

function twoOpenInstructions() {
  const data = registrationFixture({ separateLines: true });
  data.delivery_documents.push({ id: "ins_b", digest: "guard-ins-b", values: {
    ...data.delivery_documents[0].values, document_no: "INS-B",
  } });
  Object.assign(data.delivery_lines.find(row => row.id === "l2").values, { document: "ins_b", order: 1 });
  return data;
}
function chooseOtherInstruction(shell) {
  const source = shell.doc.querySelector('#source-lines select[aria-label$="承接指令源"]');
  source.focus();
  source.value = "dls_s2";
  source.dispatchEvent(new shell.dom.window.Event("change", { bubbles: true }));
  assert.equal(source.value, "dls_s2");
}
function splitCarriedLine(shell, moved) {
  const { doc } = shell;
  const use = title => [...doc.querySelectorAll("#delivery-lines button")].find(button => button.textContent === title).click();
  typeInto(shell, doc.querySelector('#delivery-lines [aria-label="行数量"]'), "4");
  use("拆分");
  for (const [label, qty] of [["保留数量", "3"], ["拆出数量", "1"], ["来源1随拆出行数量", moved]])
    typeInto(shell, doc.querySelector(`#delivery-lines [aria-label="${label}"]`), qty);
  use("确定拆行");
  assert.deepEqual([...doc.querySelectorAll('#delivery-lines [aria-label="行数量"]')].map(el => el.value), ["3", "1"]);
}

test("带入件价后拆出未分配行、移除来源或改选箱指令，保存和确认均不能把件改成箱", async t => {
  for (const action of ["拆出未分配行", "移除来源", "改选箱指令"]) {
    const data = action === "改选箱指令" ? twoOpenInstructions() : registrationFixture();
    data.materials[0].values.unit = "箱";
    if (action === "改选箱指令") {
      data.obligations.push({ id: "box", digest: "g-box", values: { ...data.obligations[0].values, source_key: "BOX", unit: "箱" } });
      data.delivery_lines.find(row => row.id === "l2").values.unit = "箱";
      Object.assign(data.delivery_sources.find(row => row.id === "s2").values, { obligation: "box", plan_item: null });
    }
    const shell = mount(data);
    t.after(() => shell.dom.window.close());
    const { doc, pick } = shell;
    await shell.ui.load();
    showInstruction(shell);
    typeInto(shell, doc.querySelector("[data-instruction-source]"), action === "改选箱指令" ? "2" : "3");
    doc.getElementById("instruction-start-registration").click();
    typeInto(shell, doc.querySelector('#delivery-lines [aria-label="行数量"]'), "3");
    if (action === "拆出未分配行") splitCarriedLine(shell, "0");
    else if (action === "移除来源") doc.querySelector("#source-lines button").click();
    else chooseOtherInstruction(shell);
    pick("document-no", "UNIT", "input");
    pick("actual-date", "2026-01-15", "input");
    for (const id of ["delivery-save-draft", "delivery-confirm"]) {
      doc.getElementById(id).click();
      await shell.inFlight();
      assert.equal(shell.plans.length, 0, action);
      assert.match(doc.getElementById("delivery-feedback").textContent, action === "拆出未分配行" ? /第 2 行.*件.*箱/ : /第 1 行.*件.*箱/);
      assert.equal(doc.activeElement, doc.getElementById("delivery-feedback"), "预览失败后让键盘用户看见具体行和单位冲突");
      assert.ok(shell.dirty);
      assert.equal(doc.getElementById("document-no").value, "UNIT");
      assert.equal(doc.querySelector('#delivery-lines [aria-label="行数量"]').value, "3");
    }
  }
});

test("同单位超发拆分与各自保留原件单位的拆分都能确认，分配和未分配数量准确", async t => {
  for (const [unit, moved] of [["件", "0"], ["箱", "1"]]) {
    const data = registrationFixture();
    data.materials[0].values.unit = unit;
    const shell = mount(data);
    t.after(() => shell.dom.window.close());
    await shell.ui.load();
    showInstruction(shell);
    enterRegistration(shell, "3", "");
    splitCarriedLine(shell, moved);
    const plan = await previewRegistration(shell);
    assert.deepEqual(plan.operations.filter(op => op.entity === "delivery_lines").map(({ values: v }) =>
      [v.quantity, v.unit, v.net_amount]), [["3", "件", "3066"], ["1", "件", "1022"]]);
    const parts = plan.operations.filter(op => op.entity === "delivery_sources").map(({ values: v }) => [v.instruction_source, v.quantity]);
    assert.deepEqual(parts, moved === "0" ? [["s1", "3"]] : [["s1", "2"], ["s1", "1"]]);
    assert.equal(plan.operations.filter(op => op.recordId === "ins").length, 1);
    assert.deepEqual([...shell.doc.querySelectorAll("#delivery-lines tr")].map(row => row.cells[2].textContent.trim()), ["件", "件"]);
  }
});

async function startTwoInstructions(data, append) {
  const shell = mount(data);
  await shell.ui.load();
  showInstruction(shell);
  const { doc, pick } = shell;
  typeInto(shell, doc.querySelector("[data-instruction-source]"), "2");
  doc.getElementById("instruction-start-registration").click();
  if (append) {
    typeInto(shell, doc.querySelector('#delivery-lines [aria-label="行数量"]'), "4");
    pick("source-instruction-filter", "dls_s2");
    pick("source-quantity-filter", "2", "input");
    doc.getElementById("source-add").click();
    assert.equal(doc.querySelectorAll("#source-lines tr").length, 2);
  } else chooseOtherInstruction(shell);
  return shell;
}
function executeOneElsewhere(data, id, source) {
  addExecution(data, "prior", "delivery_confirmed", source, "1", "1022");
  const head = data.delivery_documents.find(doc => doc.id === id);
  head.digest = "elsewhere";
  head.values.source_revision = 1;
}

test("改选或追加指令后，草稿回执期间他处执行了新来源，即使实发量仍够也不换用新版本", async t => {
  for (const append of [false, true]) {
    const data = twoOpenInstructions(), shell = await startTwoInstructions(data, append);
    t.after(() => shell.dom.window.close());
    const draft = await previewRegistration(shell, "DLV-SWITCH", "2026-01-10", "delivery-save-draft");
    assert.deepEqual(draft.operations.filter(op => op.entity === "delivery_sources").map(op => op.values.instruction_source),
      append ? ["s1", "s2"] : ["s2"]);
    executeOneElsewhere(data, "ins_b", "s2");
    await applyRegistrationFixture(shell, data, draft);
    shell.authority.pending = null;
    shell.ui.availability(false);
    const { doc } = shell;
    assert.match(doc.getElementById("delivery-feedback").textContent, /原指令、来源余量或包件归属已变化/);
    const label = doc.getElementById("delivery-registration-origin").textContent;
    assert.match(label, /INS-B/);
    assert.equal(label.includes("INS-1"), append);
    typeInto(shell, doc.querySelector('#source-lines input[aria-label="来源数量"]'), "2");
    for (const id of ["delivery-confirm", "delivery-save-draft"]) doc.getElementById(id).click();
    await shell.inFlight();
    assert.equal(shell.plans.length, 1, "不得重放或更新草稿");
    assert.equal(doc.getElementById("document-no").value, "DLV-SWITCH");
    assert.equal(doc.querySelector('#delivery-lines [aria-label="行数量"]').value, append ? "4" : "2");
  }
});

test("改选后已解除的原指令变化不误拦截，只核对并递增当前指令守卫", async t => {
  const data = twoOpenInstructions(), shell = await startTwoInstructions(data, false);
  t.after(() => shell.dom.window.close());
  const draft = await previewRegistration(shell, "DLV-B", "2026-01-10", "delivery-save-draft");
  executeOneElsewhere(data, "ins", "s1");
  await applyRegistrationFixture(shell, data, draft);
  shell.authority.pending = null;
  shell.ui.availability(false);
  const plan = await previewRegistration(shell, "DLV-B");
  const guards = plan.operations.filter(op => op.entity === "delivery_documents" && op.values.source_revision != null);
  assert.deepEqual(guards.map(op => [op.recordId, op.expectedDigest, op.values.source_revision]), [["ins_b", "guard-ins-b", 1]]);
  assert.doesNotMatch(shell.doc.getElementById("delivery-registration-origin").textContent, /INS-1/);
  assert.match(shell.doc.getElementById("delivery-registration-preview").textContent, /INS-B.*101/);
});

test("保存前改选另一项目的原指令，不能扣错指令余量", async t => {
  const data = twoOpenInstructions();
  data.delivery_lines.find(row => row.id === "l2").values.project = "prj_b";
  const shell = await startTwoInstructions(data, false);
  t.after(() => shell.dom.window.close());
  shell.pick("document-no", "DLV-OTHER", "input");
  shell.pick("actual-date", "2026-01-14", "input");
  shell.doc.getElementById("delivery-confirm").click();
  await shell.inFlight();
  assert.equal(shell.plans.length, 0);
  assert.match(shell.doc.getElementById("delivery-feedback").textContent, /项目/);
});

test("交付预览只显示当前单据真实行和用途，新建或草稿确认均不把退回原行守卫列为明细", async t => {
  for (const saveFirst of [false, true]) {
    const data = registrationFixture();
    addOriginalDelivery(data);
    const shell = mount(data);
    t.after(() => shell.dom.window.close());
    const { doc, pick } = shell;
    await shell.ui.load();
    showInstruction(shell);
    enterRegistration(shell, "3", "");
    pick("line-material", "mat_a");
    pick("line-purpose", "salesReturn");
    pick("line-original", "ln_orig");
    pick("line-quantity", "1", "input");
    pick("line-price", "10.2215", "input");
    pick("line-rate", "0", "input");
    doc.getElementById("line-add").click();
    if (saveFirst) {
      const draft = await previewRegistration(shell, "DLV-MIXED", "2026-01-10", "delivery-save-draft");
      assert.equal(draft.operations.some(op => op.recordId === "ins"), false, "草稿不递增原指令并发序号");
      await applyRegistrationFixture(shell, data, draft);
      shell.authority.pending = null;
      shell.ui.availability(false);
    }
    const plan = await previewRegistration(shell, "DLV-MIXED");
    const guard = plan.operations.find(op => op.recordId === "orig");
    assert.deepEqual([guard.expectedDigest, guard.values], ["guard-orig", { quantity: "10" }]);
    assert.equal(plan.operations.some(op => op.entity === "delivery_lines" && op.kind === (saveFirst ? "update" : "create") && op.values.purpose === "salesReturn"), true);
    const rows = [...doc.querySelectorAll("#delivery-registration-preview-lines > li")];
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent, /第 1 行.*正常.*净额 30\.66 CNY/);
    assert.match(rows[1].textContent, /第 2 行.*销售退回.*净额 10\.22 CNY/);
    assert.doesNotMatch(doc.getElementById("delivery-registration-preview").textContent, /undefined/);
  }
});

test("行内已承接来源只保留锁定选项，聚焦可重新选择全部来源且不丢键盘焦点", async t => {
  const data = registrationFixture(), shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  showInstruction(shell);
  enterRegistration(shell, "3", "");
  const { doc } = shell;
  const source = doc.querySelector("#source-lines tr");
  const [obligation, plan, instruction, batch] = [...source.querySelectorAll("select")];
  for (const select of [obligation, plan, batch]) assert.deepEqual([select.disabled, select.options.length], [true, 1]);
  assert.deepEqual([...instruction.options].map(option => option.value), ["", "dls_s1"]);
  instruction.focus();
  assert.deepEqual([...instruction.options].map(option => option.value), ["", "dls_s1", "dls_s2"]);
  instruction.value = "dls_s2";
  instruction.dispatchEvent(new shell.dom.window.Event("change", { bubbles: true }));
  assert.equal(doc.activeElement, instruction);
  assert.deepEqual([obligation.value, plan.value, batch.value], ["obl_o", "pli_2", "batch2"]);
  source.querySelector("input").focus();
  assert.deepEqual([...instruction.options].map(option => option.value), ["", "dls_s2"]);
  const planToWrite = await previewRegistration(shell);
  const values = planToWrite.operations.find(op => op.entity === "delivery_sources").values;
  assert.deepEqual([values.instruction_source, values.plan_item, values.column_batch, values.quantity], ["s2", "pli_2", "batch2", "3"]);
});

test("关闭和转移后的旧指令不重复启动，转移后的开放来源仍可单独起草", async t => {
  for (const phase of ["instruction_closed", "instruction_transferred"]) {
    const data = registrationFixture();
    const head = data.delivery_documents[0];
    head.values.phase = phase;
    if (phase === "instruction_closed") {
      Object.assign(head.values, { closed_date: "2026-01-08", closed_reason: "合成关闭" });
    } else {
      head.values.transferred_to = "next";
      data.delivery_documents.push({ id: "next", digest: "guard-next", values: {
        ...head.values, phase: "instruction_open", document_no: "INS-NEXT", date: "2026-01-08", transferred_to: null,
      } });
      data.delivery_lines.push({ id: "next_line", digest: "guard-next-line", values: { ...data.delivery_lines[0].values, document: "next" } });
      for (const source of [...data.delivery_sources]) data.delivery_sources.push({ id: "next_" + source.id, digest: "guard-next-" + source.id, values: {
        ...source.values, owner_line: "next_line", transferred_from: source.id,
      } });
    }
    const shell = mount(data);
    t.after(() => shell.dom.window.close());
    await shell.ui.load();
    showInstruction(shell);
    assert.equal(shell.doc.getElementById("instruction-start-registration"), null);
    const choices = [...shell.doc.getElementById("delivery-open").options].map(option => option.value);
    if (phase === "instruction_closed") {
      assert.deepEqual(choices, []);
    } else {
      assert.deepEqual(choices, ["dls_next_s1", "dls_next_s2"]);
      shell.ui.locate("delivery_documents", "next", "pkg_p");
      assert.deepEqual([...shell.doc.querySelectorAll("[data-instruction-source]")].map(input => input.dataset.instructionSource), choices);
    }
    assert.deepEqual(shell.plans, []);
  }
});

test("合同和项目不兼容、归属缺失或退回用途会解释手工路径，无来源行只显示待核对量", async t => {
  for (const [label, change, notice] of [
    ["项目重绑", data => { data.packages[0].values.project = "prj_b"; }, /当前项目与指令快照不一致/],
    ["合同重绑", data => { data.package_agreement_bindings[0].values.agreement = "another_agreement"; }, /当前合同与指令快照不一致/],
    ["义务包件未知", data => { data.obligations[0].values.package = null; }, /来源包件或项目归属待核对/],
    ["销售退回", data => { addOriginalDelivery(data); Object.assign(data.delivery_lines[0].values, { purpose: "salesReturn", original_line: "orig" }); }, /销售退回需要核对原交付明细/],
    ["无来源", data => { data.delivery_sources.length = 0; }, /10 件 未分配来源/],
  ]) {
    const data = registrationFixture();
    change(data);
    const shell = mount(data);
    t.after(() => shell.dom.window.close());
    await shell.ui.load();
    showInstruction(shell);
    const detail = shell.doc.getElementById("instruction-registration");
    assert.match(detail.textContent, notice, label);
    assert.match(detail.textContent, /手工/, label);
    assert.equal(detail.querySelector("input"), null, label);
    assert.equal(shell.doc.getElementById("instruction-start-registration"), null, label);
    assert.deepEqual(shell.plans, []);
  }
});

test("带入前保护占用的草稿、脏详情和待核验原请求，确认放弃后旧按钮不能再带入", async t => {
  const data = registrationFixture();
  data.delivery_documents.push({ id: "saved", digest: "guard-saved", values: {
    ...data.delivery_documents[0].values, phase: "delivery_draft", document_no: "SAVED", date: "2026-01-08",
  } });
  data.delivery_lines.push({ id: "saved_line", digest: "guard-saved-line", values: { ...data.delivery_lines[0].values, document: "saved" } });
  const shell = mount(data);
  t.after(() => shell.dom.window.close());
  const { doc } = shell;
  const listed = no => [...doc.querySelectorAll("#document-list tr")].find(row => row.cells[0].textContent === no).querySelector("button");
  await shell.ui.load();
  showInstruction(shell);
  const old = doc.getElementById("instruction-start-registration");
  const input = doc.querySelector("[data-instruction-source]");
  typeInto(shell, input, "2");
  listed("SAVED").click();
  assert.equal(shell.confirm().origin, listed("SAVED"));
  assert.equal(input.value, "2", "取消替换仍保留原详情输入");
  assert.equal(shell.dirty, true);
  shell.pick("delivery-view", "editor");
  assert.equal(doc.getElementById("delivery-view").value, "documents");
  for (const pending of [{ phase: "submitted", requestId: "req-original" }, null]) {
    shell.authority.pending = pending;
    shell.authority.pendingUnknown = pending === null;
    shell.ui.availability(false);
    assert.equal(old.disabled, true);
    old.onclick();
    assert.equal(doc.getElementById("delivery-view").value, "documents");
    assert.equal(await shell.confirm().action(), false, "原来的丢弃回调也受待核验保护");
  }
  shell.authority.pending = null;
  shell.authority.pendingUnknown = false;
  shell.ui.availability(false);
  assert.equal(await shell.confirm().action(), true);
  old.onclick();
  assert.match(doc.getElementById("document-detail").textContent, /SAVED/);
  doc.querySelector("#document-detail button").click();
  assert.equal(doc.getElementById("document-no").value, "SAVED");

  await previewRegistration(shell, "SAVED", "2026-01-08", "delivery-save-draft");
  await shell.confirm()({ status: "applied", requestId: "req_saved", newIds: {} });
  shell.authority.pending = null;
  shell.ui.availability(false);
  shell.pick("delivery-view", "documents");
  listed("INS-1").click();
  assert.match(doc.getElementById("instruction-registration").textContent, /交付编辑器已有内容/);
  assert.equal(doc.getElementById("instruction-start-registration"), null);
  assert.equal(doc.getElementById("document-no").value, "SAVED");
  assert.equal(shell.plans.length, 1);
});

test("详情重读中及读取失败后禁用陈旧操作，保留输入；成功读取后也须重新打开", async t => {
  const data = registrationFixture(), shell = mount(data);
  t.after(() => shell.dom.window.close());
  const { doc } = shell;
  await shell.ui.load();
  showInstruction(shell);
  const input = doc.querySelector("[data-instruction-source]");
  const old = doc.getElementById("instruction-start-registration");
  typeInto(shell, input, "2");
  const wait = Promise.withResolvers();
  shell.authority.readFixture = async key => {
    if (key === "delivery_lines") await wait.promise;
    return data[key];
  };
  const loading = shell.ui.load();
  assert.equal(doc.getElementById("delivery-fields").disabled, true);
  assert.equal(old.disabled, true);
  old.onclick();
  assert.equal(input.value, "2");
  const failed = assert.rejects(loading, /合成读取中断/);
  wait.reject(new Error("合成读取中断"));
  await failed;
  assert.equal(input.value, "2");
  assert.equal(old.disabled, true);
  assert.equal(doc.querySelector("#delivery-lines tr"), null);

  shell.authority.readFixture = key => data[key];
  await shell.ui.load();
  assert.equal(input.value, "2");
  assert.equal(input.disabled, true);
  assert.equal(old.disabled, true);
  old.onclick();
  assert.match(doc.getElementById("delivery-feedback").textContent, /详情输入仍可查看/);
  assert.equal(doc.querySelector("#delivery-lines tr"), null);
  const view = doc.querySelector("#document-list button");
  view.click();
  assert.equal(await shell.confirm().action(), true);
  assert.equal(doc.querySelector("[data-instruction-source]").value, "");
  assert.notEqual(doc.getElementById("instruction-start-registration"), old);
});

test("带入后他处已执行、关闭或重绑均禁止用更新的守卫重放旧稿，保持原输入", async t => {
  for (const [label, change] of [
    ["别人先执行 1，旧稿 3 仍装得下", data => {
      addExecution(data, "other", "delivery_confirmed", "s1", "1", "1022");
      Object.assign(data.delivery_documents[0], { digest: "guard-ins-2" });
      data.delivery_documents[0].values.source_revision = 1;
    }],
    ["关闭", data => Object.assign(data.delivery_documents[0].values, { phase: "instruction_closed", closed_date: "2026-01-08", closed_reason: "合成关闭" })],
    ["项目重绑", data => { data.packages[0].values.project = "prj_b"; }],
    ["合同重绑", data => { data.package_agreement_bindings[0].values.agreement = "another_agreement"; }],
  ]) {
    const data = registrationFixture(), shell = mount(data);
    t.after(() => shell.dom.window.close());
    const { doc } = shell;
    await shell.ui.load();
    showInstruction(shell);
    enterRegistration(shell, "3", "");
    shell.pick("document-no", "DLV-STALE", "input");
    shell.pick("actual-date", "2026-01-10", "input");
    change(data);
    await shell.ui.load();
    assert.match(doc.getElementById("delivery-feedback").textContent, /原指令、来源余量或包件归属已变化/, label);
    doc.getElementById("delivery-confirm").click();
    doc.getElementById("delivery-save-draft").click();
    assert.deepEqual(shell.plans, [], label);
    assert.equal(doc.getElementById("document-no").value, "DLV-STALE");
    assert.equal(doc.querySelector('#delivery-lines [aria-label="行数量"]').value, "3");
    assert.equal(shell.dirty, true);
  }
});

test("快捷登记保留原待核验请求；应用后即使刷新失败也清掉表头、明细和预览", async t => {
  const shell = mount(registrationFixture());
  t.after(() => shell.dom.window.close());
  const { doc } = shell;
  await shell.ui.load();
  showInstruction(shell);
  enterRegistration(shell);
  await previewRegistration(shell);
  const submit = doc.getElementById("delivery-confirm");
  shell.authority.pending.phase = "submitted";
  shell.ui.availability(false);
  submit.onclick();
  assert.equal(shell.authority.pending.requestId, "req_original");
  assert.equal(shell.plans.length, 1);
  assert.equal(doc.getElementById("document-no").value, "DLV-8");
  shell.authority.readFixture = () => { throw new Error("合成刷新中断"); };
  await shell.confirm()({ status: "applied", requestId: "req_original", newIds: {} });
  assert.match(doc.getElementById("delivery-feedback").textContent, /保存已应用.*不要重复登记/);
  assert.equal(doc.getElementById("document-no").value, "");
  assert.equal(doc.getElementById("actual-date").value, "");
  assert.equal(doc.querySelector("#delivery-lines tr"), null);
  assert.equal(doc.querySelector("#source-lines tr"), null);
  assert.equal(doc.getElementById("delivery-registration-preview").hidden, true);
  shell.authority.pending = null;
  shell.ui.availability(false);
  submit.onclick();
  assert.equal(shell.plans.length, 1);
});

test("撤权保留实发量，旧指令和已脱离的分页按钮不能恢复来源", async t => {
  const data = registrationFixture(), shell = mount(data);
  t.after(() => shell.dom.window.close());
  for (let i = 0; i < 155; i++) data.delivery_documents.push({
    id: "extra" + i, digest: "extra" + i,
    values: { ...data.delivery_documents[0].values, document_no: "SYN-OLD-" + i, date: "2025-01-01", phase: "delivery_draft" },
  });
  const get = id => shell.doc.getElementById(id);
  await shell.ui.load();
  showInstruction(shell);
  const old = get("instruction-start-registration");
  const next = get("delivery-pages").querySelector("button:last-child");
  const quantity = shell.doc.querySelector("[data-instruction-source]");
  typeInto(shell, quantity, "2");
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  old.onclick(); next.click();
  assert.equal(get("document-list").childElementCount, 0);
  assert.equal(get("document-detail").textContent, "");
  assert.equal(quantity.isConnected, true);
  assert.equal(quantity.value, "2");
  assert.equal(quantity.disabled, true);
  assert.equal(shell.dirty, true);
  assert.doesNotMatch(get("delivery").textContent, /INS-1|SYN-OLD|配件/);
  data.delivery_documents.splice(1);
  data.delivery_documents[0].values.document_no = "SYN-NEW";
  shell.host.options.deny.clear();
  await shell.ui.load();
  next.click(); old.onclick();
  assert.doesNotMatch(get("document-list").textContent, /SYN-OLD/);
  assert.match(get("document-list").textContent, /SYN-NEW/);
  assert.equal(get("delivery-lines").childElementCount, 0);
  assert.equal(shell.plans.length, 0);
});

test("按指令起草再撤权，行、分配和未确认拆分的输入不丢，旧行事件不能重建指令", async t => {
  const shell = mount(registrationFixture());
  t.after(() => shell.dom.window.close());
  const get = id => shell.doc.getElementById(id);
  await shell.ui.load();
  showInstruction(shell);
  enterRegistration(shell, "2", "3");
  shell.pick("document-no", "合成未提交单号", "input");
  const old = get("delivery-lines").querySelector('input[type="radio"]');
  get("delivery-lines").querySelector("button").click();
  const split = get("delivery-lines").querySelector('[aria-label="拆出数量"]');
  typeInto(shell, split, "1");
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  old.dispatchEvent(new shell.dom.window.Event("change"));
  assert.equal(get("document-no").value, "合成未提交单号");
  assert.equal(get("delivery-lines").querySelector('[aria-label="行数量"]').value, "5");
  assert.equal(get("delivery-lines").querySelector('[aria-label="拆出数量"]').value, "1");
  assert.match(get("source-lines").textContent, /2.*3/);
  assert.doesNotMatch(get("delivery").textContent, /配件|INS-1|A01/);
  assert.equal(get("delivery-confirm").disabled, true);
  assert.equal(shell.plans.length, 0);
});

test("复核 按指令起草后手工添加的单价和零价仍可核对，不能显示指令价格", async t => {
  const shell = mount(registrationFixture());
  t.after(() => shell.dom.window.close());
  const get = id => shell.doc.getElementById(id);
  await shell.ui.load();
  showInstruction(shell);
  enterRegistration(shell, "2", "3");
  for (const [quantity, price] of [["1.125", "27.3845"], ["1", "0"]]) {
    shell.pick("line-material", "mat_a");
    shell.pick("line-quantity", quantity, "input");
    shell.pick("line-price", price, "input");
    shell.pick("line-rate", "0.13", "input");
    get("line-add").click();
  }
  const prices = () => [...get("delivery-lines").rows].map(row => row.cells[3].textContent);
  assert.deepEqual(prices(), ["10.2215", "27.3845", "0"]);
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  assert.deepEqual([...get("delivery-lines").querySelectorAll("input")].map(input => input.value), ["5", "1.125", "1"]);
  assert.deepEqual(prices(), ["", "27.3845", "0"]);
  assert.doesNotMatch(get("delivery").textContent, /10\.2215|INS-1/);
  assert.equal(shell.plans.length, 0);
});

test("混合合并保留亲手输入的同价，全部来自指令的合并行仍隐藏单价", async t => {
  for (const manual of [true, false]) {
    const shell = mount(registrationFixture({ separateLines: !manual }));
    t.after(() => shell.dom.window.close());
    const get = id => shell.doc.getElementById(id);
    await shell.ui.load();
    showInstruction(shell);
    enterRegistration(shell, "2", "3");
    if (manual) {
      shell.pick("line-material", "mat_a");
      shell.pick("line-quantity", "1.125", "input");
      shell.pick("line-price", "10.2215", "input");
      shell.pick("line-rate", "0", "input");
      get("line-add").click();
    }
    const body = get("delivery-lines");
    assert.equal(body.rows.length, 2);
    for (const checkbox of body.querySelectorAll(".merge-pick")) checkbox.click();
    get("delivery-merge").click();
    assert.equal(body.rows.length, 1, get("delivery-feedback").textContent);
    shell.host.options.deny.add("delivery_documents");
    await assert.rejects(shell.ui.load(), /合成撤权/);
    assert.equal(body.querySelector("input").value, manual ? "6.125" : "5");
    assert.equal(body.rows[0].cells[3].textContent, manual ? "10.2215" : "");
    assert.deepEqual(readDraftColumns(body, ["币种", "价税口径", "税率"]), [manual ? ["CNY", "无税", "0"] : ["", "", ""]]);
    assert.equal(shell.plans.length, 0);
  }
});

test("交付旧控件在拒读和重读后不能改动提示、来源候选或手填行", async t => {
  const shell = mount(registrationFixture());
  t.after(() => shell.dom.window.close());
  const get = id => shell.doc.getElementById(id);
  await shell.ui.load();
  showInstruction(shell);
  enterRegistration(shell, "2", "3");
  shell.pick("line-material", "mat_a");
  shell.pick("line-quantity", "1.125", "input");
  shell.pick("line-price", "27.3845", "input");
  shell.pick("line-rate", "0.13", "input");
  get("line-add").click();
  const changes = [get("delivery-package").onchange, get("source-instruction-filter").onchange];
  const clicks = ["delivery-merge", "line-add", "source-add", "delivery-confirm"].map(id => get(id).onclick);
  get("delivery-reset").click();
  const oldDiscard = shell.confirm().action;
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  for (const restored of [false, true]) {
    if (restored) { shell.host.options.deny.clear(); await shell.ui.load(); }
    const notice = get("delivery-feedback").textContent;
    assert.match(notice, restored ? /无法核对/ : /合成撤权/);
    for (const action of [...changes, ...clicks]) {
      action();
      assert.equal(get("delivery-feedback").textContent, notice);
      assert.equal(get("source-batch-filter").options.length, 0);
    }
    assert.equal(await oldDiscard(), false);
    assert.deepEqual([...get("delivery-lines").querySelectorAll("input")].map(input => input.value), ["5", "1.125"]);
    assert.deepEqual([...get("delivery-lines").rows].map(row => row.cells[3].textContent), ["", "27.3845"]);
    assert.equal(shell.plans.length, 0);
  }
  get("delivery-reset").click();
  assert.equal(await shell.confirm().action(), true);
  assert.equal(get("delivery-lines").rows.length, 0);
  assert.equal(get("delivery-fields").disabled, false);
});

test("交付回填选项不沿用原草稿阶段，保留手填日期与币种", async t => {
  const shell = mount(providedOriginalDraftData({ originalConfirmed: true, quantity: "1" }));
  t.after(() => shell.dom.window.close());
  const get = id => shell.doc.getElementById(id);
  await shell.ui.load();
  loadProvidedReturn(shell);
  assert.equal(get("delivery-mode").value, "register");
  shell.pick("actual-date", "2026-04-18", "input");
  shell.pick("line-currency", "JPY", "input");
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  shell.host.options.deny.clear();
  await shell.ui.load();
  assert.doesNotMatch(get("delivery-lines").textContent, /销售退回/);
  assert.equal(get("actual-date").value, "2026-04-18");
  assert.equal(get("actual-date-label").hidden, false);
  assert.equal(get("line-currency").value, "JPY");
  get("delivery-reset").click();
  assert.equal(await shell.confirm().action(), true);
  assert.equal(get("delivery-mode").value, "instruction");
  assert.equal(shell.plans.length, 0);
});

function addPricedLine(shell, quantity, price, currency, basis, rate) {
  shell.pick("line-material", "mat_a");
  for (const [id, value] of [["quantity", quantity], ["price", price], ["currency", currency], ["tax", basis], ["rate", rate]])
    shell.pick("line-" + id, value, "input");
  shell.doc.getElementById("line-add").click();
}

// 以页面上能看到的列名核对值，防止金额或拆分数量落在不相关的表头下。
function readDraftColumns(body, columns) {
  const headers = [...body.closest("table").tHead.rows[0].cells].map(cell => cell.textContent);
  return [...body.rows].map(row => columns.map(label => {
    const cell = row.cells[headers.indexOf(label)];
    assert.ok(cell, "缺少可核对的列 " + label);
    return cell.querySelector("input")?.value ?? cell.textContent;
  }));
}

test("交付逐行量价与正常预览一致，反复拒读和恢复仍能核对，放弃还原两张表", async t => {
  const prepare = async () => {
    const shell = mount(dataset());
    t.after(() => shell.dom.window.close());
    await shell.ui.load();
    shell.pick("delivery-view", "editor");
    shell.pick("delivery-package", "pkg_p");
    shell.pick("document-no", "SYN-PRICE", "input");
    shell.pick("document-date", "2026-03-01", "input");
    addPricedLine(shell, "3", "121.5", "JPY", "inclusive", "0.0765");
    addPricedLine(shell, "4", "23.7", "CNY", "exclusive", "0.09");
    return shell;
  };
  const control = await prepare();
  control.doc.getElementById("delivery-save-draft").click();
  await control.inFlight();
  assert.equal(control.plans.length, 1, control.doc.getElementById("delivery-feedback").textContent);
  const preview = control.plans[0].operations.filter(op => op.entity === "delivery_lines");
  assert.deepEqual(preview.map(({ values: v }) => [v.quantity, v.unit_price, v.currency, v.tax_basis, v.tax_rate]), [
    ["3", "121.5", "JPY", "inclusive", "0.0765"], ["4", "23.7", "CNY", "exclusive", "0.09"],
  ]);

  const shell = await prepare(), get = id => shell.doc.getElementById(id);
  const lines = get("delivery-lines"), sources = get("source-lines");
  const headers = () => [lines, sources].map(body => body.closest("table").tHead.textContent);
  const before = headers();
  addPricedLine(shell, "1", "0", "USD", "exclusive", "0");
  addPricedLine(shell, "2", "", "EUR", "inclusive", "");
  for (const denied of [true, true, false, true, false]) {
    if (denied) {
      shell.host.options.deny.add("delivery_documents");
      await assert.rejects(shell.ui.load(), /合成撤权/);
    } else {
      shell.host.options.deny.clear();
      await shell.ui.load();
    }
    assert.match(lines.rows[0].textContent, /JPY/);
    assert.deepEqual(readDraftColumns(lines, ["数量", "单价", "币种", "价税口径", "税率"]), [
      ["3", "121.5", "JPY", "含税", "0.0765"], ["4", "23.7", "CNY", "无税", "0.09"],
      ["1", "0", "USD", "无税", "0"], ["2", "未填", "EUR", "含税", "未填"],
    ]);
    assert.equal(get("delivery-save-draft").disabled, true);
    assert.equal(shell.plans.length, 0);
  }
  get("delivery-reset").click();
  assert.equal(await shell.confirm().action(), true);
  assert.deepEqual(headers(), before);
  assert.equal(lines.rows.length, 0);
  assert.equal(sources.rows.length, 0);
});

test("交付逐行量价跟随已确认拆行，未确认的拆分和逐源输入仍对应各自明细", async t => {
  const shell = mount(dataset());
  t.after(() => shell.dom.window.close());
  const get = id => shell.doc.getElementById(id);
  await shell.ui.load();
  shell.pick("delivery-view", "editor");
  shell.pick("delivery-package", "pkg_p");
  addPricedLine(shell, "5", "8.1234", "JPY", "inclusive", "0.08");
  shell.pick("source-obligation-filter", "obl_o");
  shell.pick("source-quantity-filter", "5", "input");
  get("source-add").click();
  const lines = get("delivery-lines"), sources = get("source-lines");
  const split = (row, keep, move, source) => {
    row.querySelector("button").click();
    for (const [label, amount] of [["保留数量", keep], ["拆出数量", move], ["来源1随拆出行数量", source]])
      typeInto(shell, row.querySelector(`[aria-label="${label}"]`), amount);
  };
  split(lines.rows[0], "3", "2", "2");
  [...lines.querySelectorAll("button")].find(b => b.textContent === "确定拆行").click();
  assert.equal(lines.rows.length, 2, get("delivery-feedback").textContent);
  split(lines.rows[1], "0.875", "1.125", "1.125");
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  shell.host.options.deny.clear(); await shell.ui.load();
  assert.deepEqual(readDraftColumns(lines, ["明细", "数量", "单价", "币种", "价税口径", "税率", "拆出数量", "保留数量"]), [
    ["第 1 行", "3", "8.1234", "JPY", "含税", "0.08", "", ""],
    ["第 2 行", "2", "8.1234", "JPY", "含税", "0.08", "1.125", "0.875"],
  ]);
  assert.deepEqual(readDraftColumns(sources, ["明细", "来源序号", "数量", "随拆出行数量"]), [
    ["第 1 行", "1", "3", ""], ["第 2 行", "1", "2", "1.125"],
  ]);
  assert.doesNotMatch(sources.textContent, /obl_o|S1|INS-1/);
  assert.equal(shell.plans.length, 0);
});

test("交付逐行量价不显示原草稿同价行及其来源数量，手工新增的同值照常保留", async t => {
  const shell = mount(draftFixture());
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  loadNamedDraft(shell, "DD");
  addPricedLine(shell, "1", "10.2215", "CNY", "exclusive", "0");
  shell.pick("source-obligation-filter", "obl_o");
  shell.pick("source-quantity-filter", "1", "input");
  shell.doc.getElementById("source-add").click();
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  assert.deepEqual(readDraftColumns(shell.doc.getElementById("delivery-lines"), ["明细", "数量", "单价", "币种", "价税口径", "税率"]), [
    ["第 1 行", "", "", "", "", ""], ["第 2 行", "1", "10.2215", "CNY", "无税", "0"],
  ]);
  const sources = shell.doc.getElementById("source-lines");
  assert.deepEqual(readDraftColumns(sources, ["明细", "数量"]), [["第 2 行", "1"]]);
  assert.equal(shell.plans.length, 0);
});

for (const position of [1, 2]) {
  test(`交付余量仅保留第 ${position} 个手填实发量及其原序号`, async t => {
    const shell = mount(registrationFixture());
    t.after(() => shell.dom.window.close());
    const get = id => shell.doc.getElementById(id);
    await shell.ui.load();
    showInstruction(shell);
    get("instruction-fill-remaining").click();
    const detail = get("document-detail");
    const entries = [...detail.querySelectorAll("[data-instruction-source]")];
    assert.deepEqual(entries.map(input => input.value), ["5", "5"]);
    const edited = entries[position - 1], value = position === 1 ? "2.7" : "5";
    typeInto(shell, edited, value);
    for (const denied of [true, true, false, true]) {
      if (denied) {
        shell.host.options.deny.add("delivery_documents");
        await assert.rejects(shell.ui.load(), /合成撤权/);
      } else {
        shell.host.options.deny.clear(); await shell.ui.load();
      }
      assert.deepEqual([...detail.querySelectorAll("input")].map(input => input.value), [value]);
      assert.equal(edited.isConnected, true);
      assert.equal(edited.getAttribute("aria-label"), "未核对的实发量 " + position);
      assert.equal(edited.hasAttribute("data-instruction-source"), false);
      assert.equal(edited.disabled, true);
      assert.equal(shell.dirty, true);
      assert.equal(shell.plans.length, 0);
    }
  });
}

test("交付余量再次批量回填覆盖同值手输，撤权后不虚报已保留输入", async t => {
  const shell = mount(registrationFixture());
  t.after(() => shell.dom.window.close());
  const get = id => shell.doc.getElementById(id);
  await shell.ui.load();
  showInstruction(shell);
  typeInto(shell, shell.doc.querySelector("[data-instruction-source]"), "5");
  get("instruction-fill-remaining").click();
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  assert.equal(get("document-detail").querySelector("input"), null);
  assert.match(get("delivery-feedback").textContent, /合成撤权/);
  assert.doesNotMatch(get("delivery-feedback").textContent, /已保留|放弃/);
  assert.equal(shell.dirty, false);
  shell.host.options.deny.clear(); await shell.ui.load();
  assert.doesNotMatch(get("delivery-feedback").textContent, /详情输入|放弃/);
  assert.equal(get("delivery-view").disabled, false);
  assert.equal(shell.plans.length, 0);
});

test("交付余量已经明确带入编辑器后，撤权仍可核对数量及逐源分配", async t => {
  const shell = mount(registrationFixture());
  t.after(() => shell.dom.window.close());
  const get = id => shell.doc.getElementById(id);
  await shell.ui.load();
  showInstruction(shell);
  get("instruction-fill-remaining").click();
  get("instruction-start-registration").click();
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  assert.deepEqual(readDraftColumns(get("delivery-lines"), ["数量"]), [["10"]]);
  assert.deepEqual(readDraftColumns(get("source-lines"), ["来源序号", "数量"]), [["1", "5"], ["2", "5"]]);
  assert.equal(shell.dirty, true);
  assert.equal(shell.plans.length, 0);
});

async function pricedDraft(t, mode, nextInputs = {}) {
  const data = dataset(), shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  const { doc, pick } = shell;
  pick("delivery-view", "editor");
  pick("delivery-mode", mode);
  pick("delivery-package", "pkg_p");
  pick("document-no", "SYN-SAVED-85", "input");
  pick(mode === "register" ? "actual-date" : "document-date", "2026-03-01", "input");
  if (mode === "instruction") pick("issue-date", "2026-03-01", "input");
  addPricedLine(shell, "10", "10.2215", mode === "register" ? "CNY" : "JPY", "inclusive", "0.0765");
  if (mode === "register") pick("source-instruction-filter", "dls_s1");
  else pick("source-obligation-filter", "obl_o");
  pick("source-quantity-filter", "10", "input");
  doc.getElementById("source-add").click();
  for (const [id, value] of Object.entries(nextInputs)) pick(id, value, "input");
  doc.getElementById("delivery-save-draft").click();
  await shell.inFlight();
  assert.equal(shell.plans.length, 1, doc.getElementById("delivery-feedback").textContent);
  return { data, shell, async apply() {
    await applyRegistrationFixture(shell, data, shell.plans[0]);
    shell.authority.pending = null; shell.ui.availability(false);
    assert.equal(shell.dirty, false);
    assert.equal(doc.getElementById("document-no").value, "SYN-SAVED-85");
  } };
}

for (const mode of ["register", "instruction"]) {
  test(`保存后继续编辑 ${mode} 与重开一致，撤权只保留新修改的数量`, async t => {
    const { data, shell, apply } = await pricedDraft(t, mode);
    await apply();
    const reopened = mount(data);
    t.after(() => reopened.dom.window.close());
    await reopened.ui.load();
    loadNamedDraft(reopened, "SYN-SAVED-85");
    for (const current of [reopened, shell]) {
      const { doc, ui, plans, host } = current;
      const get = id => doc.getElementById(id);
      typeInto(current, get("delivery-lines").querySelector('[aria-label="行数量"]'), "8");
      host.options.deny.add("delivery_documents");
      await assert.rejects(ui.load(), /合成撤权/);
      for (const restored of [false, true]) {
        if (restored) { host.options.deny.clear(); await ui.load(); }
        const values = ["document-no", "document-date", "issue-date", "actual-date", "line-rate", "line-currency", "line-tax"].map(id => get(id).value);
        assert.deepEqual(values, ["", "", "", "", "", "CNY", "exclusive"]);
        assert.deepEqual(readDraftColumns(get("delivery-lines"), ["数量", "单价", "税率"]), [["8", "", ""]]);
        assert.equal(get("source-lines").rows.length, 0);
        assert.equal(get("delivery-save-draft").disabled, true);
        assert.equal(plans.length, current === shell ? 1 : 0);
      }
    }
  });

  test(`保存后继续编辑 ${mode} 重输相同单号日期和新值均保留，来源数量独立核对`, async t => {
    for (const same of [false, true]) {
      const { shell, apply } = await pricedDraft(t, mode);
      await apply();
      const { doc, ui, plans, host, pick } = shell;
      const get = id => doc.getElementById(id);
      const number = same ? "SYN-SAVED-85" : "SYN-NEW", date = same ? "2026-03-01" : "2026-04-01";
      const dates = mode === "register" ? ["actual-date"] : ["document-date", "issue-date"];
      pick("document-no", number, "input");
      for (const id of dates) pick(id, date, "input");
      const pending = { "line-quantity": "2.125", "line-price": "8.1234", "line-rate": "0.0765",
        "line-currency": "JPY", "line-tax": "inclusive", "source-quantity-filter": "1.125" };
      for (const [id, value] of Object.entries(pending)) pick(id, value, "input");
      typeInto(shell, get("source-lines").querySelector('[aria-label="来源数量"]'), "7.5");
      host.options.deny.add("delivery_documents");
      await assert.rejects(ui.load(), /合成撤权/);
      host.options.deny.clear(); await ui.load();
      assert.equal(get("document-no").value, number);
      for (const id of dates) assert.equal(get(id).value, date);
      for (const [id, value] of Object.entries(pending)) assert.equal(get(id).value, value, id);
      assert.deepEqual(readDraftColumns(get("source-lines"), ["数量"]), [["7.5"]]);
      assert.deepEqual(readDraftColumns(get("delivery-lines"), ["数量", "税率"]), [["", ""]]);
      assert.equal(plans.length, 1);
    }
  });
}

test("保存后继续编辑时，上一行已保存的税率和下一行尚未加入的同值税率独立核对", async t => {
  for (const nextRate of ["0.0765", "0.013"]) {
    const { shell, apply } = await pricedDraft(t, "instruction", { "line-rate": nextRate });
    await apply();
    const get = id => shell.doc.getElementById(id);
    typeInto(shell, get("delivery-lines").querySelector('[aria-label="行数量"]'), "8");
    shell.host.options.deny.add("delivery_documents");
    await assert.rejects(shell.ui.load(), /合成撤权/);
    assert.equal(get("line-rate").value, nextRate);
    assert.deepEqual(readDraftColumns(get("delivery-lines"), ["数量", "税率"]), [["8", ""]]);
  }
});

test("保存后继续编辑的分界是已应用回执，待核验时仍保留本次输入", async t => {
  const { shell } = await pricedDraft(t, "register");
  const pending = shell.authority.pending;
  assert.ok(pending);
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  assert.equal(shell.doc.getElementById("document-no").value, "SYN-SAVED-85");
  assert.equal(shell.doc.getElementById("actual-date").value, "2026-03-01");
  assert.deepEqual(readDraftColumns(shell.doc.getElementById("delivery-lines"), ["数量", "税率"]), [["10", "0.0765"]]);
  assert.equal(shell.authority.pending, pending);
  assert.equal(shell.dirty, true);
  assert.equal(shell.plans.length, 1);
});

test("交付保存后立即失去读取权限，只剩尚未加入的手填值才需要放弃确认", async t => {
  const entered = { "line-quantity": "2.125", "line-price": "0", "line-rate": "0.013", "source-quantity-filter": "1.125" };
  for (const next of [{}, { "source-quantity-filter": "0.77" }, { "line-rate": "0.0765" }, entered]) {
    const { shell, apply } = await pricedDraft(t, "instruction", next);
    await apply();
    const { doc, ui, host } = shell, get = id => doc.getElementById(id);
    const keep = Object.keys(next).length > 0;
    for (const [id, value] of Object.entries(next)) assert.equal(get(id).value, value);
    const rows = shell.plans[0].operations.filter(op => op.entity === "delivery_lines");
    assert.deepEqual(rows.map(row => [row.values.quantity, row.values.unit_price, row.values.tax_rate]), [["10", "10.2215", "0.0765"]]);
    for (const denied of [true, true, false]) {
      if (denied) {
        host.options.deny.add("delivery_documents");
        await assert.rejects(ui.load(), /合成撤权/);
      } else { host.options.deny.clear(); await ui.load(); }
      for (const id of Object.keys(entered)) assert.equal(get(id).value, next[id] ?? "", id);
      const format = ["line-currency", "line-tax"].map(id => get(id).value);
      assert.deepEqual(format, next["line-rate"] ? ["JPY", "inclusive"] : ["CNY", "exclusive"]);
      assert.equal(get("document-no").value, "");
      assert.equal(get("delivery-lines").rows.length, 0);
      assert.equal(get("source-lines").rows.length, 0);
      assert.equal(shell.dirty, keep);
      assert.equal(get("delivery-save-draft").disabled, denied || keep);
      assert.equal(shell.plans.length, 1);
    }
    if (keep) {
      get("delivery-reset").click();
      assert.equal(await shell.confirm().action(), true);
      assert.equal(shell.dirty, false);
      for (const id of Object.keys(entered)) assert.equal(get(id).value, "", id);
    }
  }
});

const unaddedLine = { "line-purpose": "gift", "line-currency": "USD", "line-tax": "inclusive",
  "line-quantity": "5.4", "line-price": "15.01", "line-rate": "0.013", "source-quantity-filter": "0.77" };

for (const deniedAtSave of [true, false]) {
  test(`未加入交付行在${deniedAtSave ? "保存已应用的首次" : "正常重读后再次"}读取被拒时保留手选用途和计价条件`, async t => {
    const { data, shell, apply } = await pricedDraft(t, "instruction", unaddedLine);
    const { doc, ui, plans, host } = shell, get = id => doc.getElementById(id);
    const pending = () => Object.fromEntries(Object.keys(unaddedLine).map(id => [id, get(id).value]));
    if (deniedAtSave) {
      host.options.deny.add("delivery_documents");
      await applyRegistrationFixture(shell, data, plans[0]);
      shell.authority.pending = null; ui.availability(false);
      assert.match(get("delivery-feedback").textContent, /保存已应用.*合成撤权/);
    } else {
      await apply();
      assert.deepEqual(pending(), unaddedLine);
      host.options.deny.add("delivery_documents");
      await assert.rejects(ui.load(), /合成撤权/);
    }
    for (const restored of [false, true]) {
      if (restored) { host.options.deny.clear(); await ui.load(); }
      assert.deepEqual(pending(), unaddedLine);
      for (const id of ["document-no", "delivery-package", "line-material", "source-obligation-filter"])
        assert.equal(get(id).value, "", id);
      assert.equal(get("delivery-save-draft").disabled, true);
      assert.equal(plans.length, 1);
    }
    get("delivery-reset").click();
    assert.equal(await shell.confirm().action(), true);
    assert.deepEqual(Object.values(pending()), ["normal", "CNY", "exclusive", "", "", "", ""]);
  });
}

test("未加入交付行随草稿重读后只重选物料，下一份预览使用手选币种和含税价", async t => {
  const { shell, apply } = await pricedDraft(t, "instruction", { ...unaddedLine, "line-purpose": "normal" });
  await apply();
  const { doc, pick, plans } = shell;
  pick("line-material", "mat_a");
  doc.getElementById("line-add").click();
  doc.getElementById("delivery-save-draft").click();
  await shell.inFlight();
  assert.equal(plans.length, 2, doc.getElementById("delivery-feedback").textContent);
  const created = plans[1].operations.find(op => op.entity === "delivery_lines" && op.kind === "create").values;
  assert.deepEqual([created.quantity, created.unit_price, created.tax_rate, created.currency, created.tax_basis],
    ["5.4", "15.01", "0.013", "USD", "inclusive"]);
});

test("未加入交付行不随另开草稿带入", async t => {
  const { data, shell, apply } = await pricedDraft(t, "instruction", unaddedLine);
  await apply();
  const fixture = draftFixture();
  for (const key of ["delivery_documents", "delivery_lines", "delivery_sources"]) data[key].push(fixture[key].at(-1));
  await shell.ui.load();
  const get = id => shell.doc.getElementById(id);
  get("delivery-reset").click();
  assert.equal(shell.confirm().origin, get("delivery-reset"));
  assert.equal(get("line-price").value, "15.01");
  shell.pick("delivery-view", "documents");
  assert.equal(get("delivery-view").value, "editor");
  assert.equal(shell.confirm().origin, get("delivery-view"));
  const stale = shell.confirm().action;
  await shell.ui.load();
  assert.equal(await stale(), false, "旧确认不能跨过一次成功重读");
  assert.deepEqual(Object.keys(unaddedLine).map(id => get(id).value), Object.values(unaddedLine));
  shell.pick("delivery-view", "documents");
  assert.equal(await shell.confirm().action(), true);
  assert.equal(get("delivery-view").value, "documents");
  loadNamedDraft(shell, "DD");
  assert.equal(shell.doc.getElementById("document-no").value, "DD");
  assert.deepEqual(Object.keys(unaddedLine).map(id => shell.doc.getElementById(id).value),
    ["normal", "CNY", "exclusive", "", "", "", ""]);
});

for (const verify of [false, true]) {
  test(`未加入交付行阻止${verify ? "查单核验" : "总览直接"}定位，明确放弃后可重新进入原单`, async t => {
    const { shell, apply } = await pricedDraft(t, "instruction", unaddedLine);
    await apply();
    const { doc, ui, host } = shell, get = id => doc.getElementById(id);
    let routed = false;
    const locate = () => ui.locate("delivery_documents", "ins", "pkg_p", verify ? rows => { routed = !!rows; } : undefined);
    await ui.load(verify);
    assert.throws(locate, /未加入.*放弃编辑/);
    assert.equal(routed, false);
    assert.match(get("delivery-feedback").textContent, /未加入.*放弃编辑/);
    assert.equal(get("delivery-view").value, "editor");
    assert.equal(get("document-no").value, "SYN-SAVED-85");
    assert.equal(get("document-detail").textContent, "");
    if (verify) {
      host.options.deny.add("delivery_documents");
      await assert.rejects(ui.load(), /合成撤权/);
      host.options.deny.clear(); await ui.load();
    }
    assert.deepEqual(Object.keys(unaddedLine).map(id => get(id).value), Object.values(unaddedLine));
    get("delivery-reset").click();
    assert.equal(await shell.confirm().action(), true);
    await ui.load(verify);
    assert.match(locate().textContent, /INS-1/);
    assert.equal(routed, verify);
    assert.equal(get("delivery-view").value, "documents");
    assert.equal(shell.plans.length, 1);
  });
}

// 回执和读取的先后顺序由测试控制。这里只应用 pricedDraft 的单行、单来源合成预览。
async function settlePricedDraft({ shell, data }, beforeReceipt) {
  const { authority, host, plans, ui } = shell;
  Object.assign(host.records, structuredClone(data));
  const { newIds } = host.apply(plans[0]);
  Object.assign(data, host.records);
  beforeReceipt?.(newIds);
  const { requestId } = authority.pending;
  authority.pending = null;
  await shell.confirm()({ status: "applied", requestId, newIds });
  ui.availability(false);
}

function assertUnaddedOnly(shell, planCount = 1) {
  const get = id => shell.doc.getElementById(id);
  assert.deepEqual(Object.keys(unaddedLine).map(id => get(id).value), Object.values(unaddedLine));
  for (const id of ["document-no", "actual-date", "document-date", "issue-date", "delivery-package",
    "line-material", "line-original", "source-obligation-filter", "source-instruction-filter"])
    assert.equal(get(id).value, "", id);
  for (const id of ["delivery-lines", "source-lines", "delivery-unallocated", "document-detail"])
    assert.equal(get(id).textContent, "", id);
  assert.equal(get("delivery-view").value, "editor");
  assert.match(get("delivery-feedback").textContent, /未加入.*放弃编辑/);
  assert.equal(shell.dirty, true);
  assert.equal(get("delivery-fields").disabled, true);
  for (const id of ["delivery-save-draft", "delivery-confirm"]) {
    assert.equal(get(id).disabled, true);
    get(id).onclick();
  }
  assert.equal(shell.plans.length, planCount);
}

async function discardUnadded(shell, planCount = 1) {
  const get = id => shell.doc.getElementById(id);
  const reset = get("delivery-reset");
  assert.equal(reset.hidden || reset.disabled, false);
  reset.click();
  assert.equal(shell.confirm().origin, reset);
  assertUnaddedOnly(shell, planCount);
  assert.equal(await shell.confirm().action(), true);
  assert.equal(shell.dirty, false);
  assert.equal(get("delivery-feedback").textContent, "");
  assert.equal(get("delivery-save-draft").disabled, false);
  assert.deepEqual(Object.keys(unaddedLine).map(id => get(id).value), ["normal", "CNY", "exclusive", "", "", "", ""]);
  assert.match(shell.ui.locate("delivery_documents", "ins", "pkg_p").textContent, /INS-1/);
  assert.equal(shell.plans.length, planCount);
}

for (const mode of ["instruction", "register"]) {
  for (const deleted of [false, true]) {
    test(`F14 ${mode} 草稿${deleted ? "删除" : "转阶段"}后定位重读只保留待用行，放弃后才能再定位`, async t => {
      const { data, shell, apply } = await pricedDraft(t, mode, unaddedLine);
      await apply();
      if (deleted) {
        for (const name of ["delivery_documents", "delivery_lines", "delivery_sources"]) data[name].pop();
      } else {
        data.delivery_documents.at(-1).values.phase = mode === "register" ? "delivery_confirmed" : "instruction_open";
      }
      await shell.ui.load(true);
      assertUnaddedOnly(shell);
      assert.match(shell.doc.getElementById("delivery-feedback").textContent, deleted ? /删除/ : /已变为/);
      for (const verify of [undefined, () => assert.fail("待用行未处理，不能核验另一张单")]) {
        assert.throws(() => shell.ui.locate("delivery_documents", "ins", "pkg_p", verify), /未加入.*放弃编辑/);
        assertUnaddedOnly(shell);
      }
      shell.host.options.deny.add("delivery_documents");
      await assert.rejects(shell.ui.load(), /合成撤权/);
      assertUnaddedOnly(shell);
      shell.host.options.deny.clear();
      await shell.ui.load();
      await discardUnadded(shell);
    });
  }
}

for (const viaModel of [false, true]) {
  for (const pending of [false, true]) {
    test(`F15 原请求待核验期间${viaModel ? "模型" : "交付"}拒读后应用，${pending ? "只留未加入量价" : "恢复正常操作"}`, async t => {
      const fixture = await pricedDraft(t, "instruction", pending ? unaddedLine : {});
      const { shell } = fixture, { authority, ui, host, doc } = shell;
      const get = id => doc.getElementById(id), original = authority.pending;
      if (viaModel) {
        const model = authority.model;
        authority.model = null;
        ui.revoke();
        authority.model = model;
      } else {
        host.options.deny.add("delivery_documents");
        await assert.rejects(ui.load(), /合成撤权/);
        host.options.deny.clear();
        await ui.load();
      }
      assert.equal(authority.pending, original);
      assert.equal(get("document-no").value, "SYN-SAVED-85");
      assert.equal(get("delivery-reset").disabled, true);
      await settlePricedDraft(fixture);
      for (const reload of [false, true]) {
        if (reload) await ui.load();
        if (pending) assertUnaddedOnly(shell);
        else {
          assert.equal(get("delivery-fields").disabled, false);
          assert.equal(get("delivery-save-draft").disabled, false);
          assert.doesNotMatch(get("delivery-feedback").textContent, /保留|放弃/);
          assert.equal(shell.dirty, false);
        }
      }
      if (pending) await discardUnadded(shell);
      else assert.match(ui.locate("delivery_documents", "ins", "pkg_p").textContent, /INS-1/);
      assert.equal(shell.plans.length, 1);
    });
  }
}

for (const reason of ["重读中断", "再次拒读", "缺少记录身份"]) {
  test(`F15 原请求已应用但${reason}，保留待用量价并允许重读后放弃`, async t => {
    const fixture = await pricedDraft(t, "register", unaddedLine);
    const { shell } = fixture, { host, ui } = shell;
    if (reason !== "缺少记录身份") ui.revoke();
    if (reason === "重读中断") host.options.versionError = "network_error";
    if (reason === "再次拒读") host.options.deny.add("delivery_documents");
    await settlePricedDraft(fixture, ids => {
      if (reason === "缺少记录身份") delete ids.delivery_documents;
    });
    assert.match(shell.doc.getElementById("delivery-feedback").textContent, /已应用.*不要重复/);
    assertUnaddedOnly(shell);
    host.options.versionError = null;
    host.options.deny.clear();
    await ui.load();
    await discardUnadded(shell);
  });
}

test("F15 暂时中断时能确认放弃待用输入，重试成功保留可编辑草稿并作废旧确认", async t => {
  const fixture = await pricedDraft(t, "instruction", unaddedLine);
  const { shell } = fixture, { ui, doc, host } = shell;
  const get = id => doc.getElementById(id);
  host.options.versionError = "network_error";
  await settlePricedDraft(fixture);
  assert.match(get("delivery-feedback").textContent, /已应用.*不要重复.*未加入.*放弃编辑/);
  assert.equal(get("delivery-fields").disabled, true);
  get("delivery-reset").click();
  assert.equal(shell.confirm().origin, get("delivery-reset"));
  const oldDiscard = shell.confirm().action;
  host.options.versionError = null;
  await ui.load();
  assert.equal(await oldDiscard(), false);
  assert.equal(get("delivery-save-draft").disabled, false);
  assert.equal(get("document-no").value, "SYN-SAVED-85");
  assert.deepEqual(Object.keys(unaddedLine).map(id => get(id).value), Object.values(unaddedLine));
  assert.equal(shell.plans.length, 1);
});

test("F15 回执中原单身份无法使用也应退出已保存草稿，只保留未加入量价", async t => {
  const fixture = await pricedDraft(t, "instruction", unaddedLine);
  await settlePricedDraft(fixture, ids => { ids.delivery_documents.document = "无效 标识"; });
  assert.match(fixture.shell.doc.getElementById("delivery-feedback").textContent, /已应用.*记录身份.*不要重复/);
  await discardUnadded(fixture.shell);
});

test("F15 登记待核验时撤权，已确认回执后即使首次重读中断也不留已提交行", async t => {
  const shell = mount(registrationFixture());
  t.after(() => shell.dom.window.close());
  const { doc, ui, authority, host } = shell;
  await ui.load();
  showInstruction(shell);
  enterRegistration(shell);
  await previewRegistration(shell);
  ui.revoke();
  assert.ok(doc.querySelector("#delivery-lines tr"));
  host.options.versionError = "network_error";
  authority.pending = null;
  await shell.confirm()({ status: "applied", requestId: "req_original", newIds: {} });
  ui.availability(false);
  assert.match(doc.getElementById("delivery-feedback").textContent, /保存已应用.*不要重复登记/);
  assert.equal(doc.querySelector("#delivery-lines tr, #source-lines tr"), null);
  assert.equal(doc.getElementById("document-no").value, "");
  assert.equal(shell.dirty, false);
  host.options.versionError = null;
  await ui.load();
  assert.equal(doc.getElementById("delivery-fields").disabled, false);
  assert.equal(shell.plans.length, 1);
});

test("F15 待用行的旧放弃确认不能跨过设置模型更换", async t => {
  const { shell, apply } = await pricedDraft(t, "register", unaddedLine);
  await apply();
  shell.doc.getElementById("delivery-reset").click();
  const oldDiscard = shell.confirm().action;
  shell.authority.model = structuredClone(shell.authority.model);
  shell.ui.availability(false);
  assert.equal(await oldDiscard(), false);
  assert.deepEqual(Object.keys(unaddedLine).map(id => shell.doc.getElementById(id).value), Object.values(unaddedLine));
  assert.equal(shell.plans.length, 1);
});

for (const mode of ["instruction", "register"]) {
  const instruction = mode === "instruction", other = instruction ? "register" : "instruction";
  const phase = instruction ? "instruction_draft" : "delivery_draft";
  const date = instruction ? "document-date" : "actual-date";
  const otherDate = instruction ? "actual-date" : "document-date";

  test(`${mode} 保存后继续编辑与冷开载入均锁定类型，绕过控件也不能错写日期`, async t => {
    const { data, shell, apply } = await pricedDraft(t, mode);
    data.obligations[0].values.quantity = "30";
    await apply();
    const draft = data.delivery_documents.find(row => row.values.phase === phase);
    const cold = mount(data);
    t.after(() => cold.dom.window.close());
    await cold.ui.load();
    loadNamedDraft(cold, draft.values.document_no);
    for (const current of [shell, cold]) {
      const { pick, doc, plans } = current, get = id => doc.getElementById(id);
      const count = plans.length;
      const select = get("delivery-mode");
      assert.equal(select.disabled, true);
      assert.equal(get("delivery-mode-hint").hidden, false);
      assert.match(get("delivery-mode-hint").textContent, /放弃编辑.*编辑模式/);
      pick("delivery-mode", other);
      assert.equal(select.value, mode);
      assert.equal(get("document-date-label").hidden, !instruction);
      assert.equal(get("issue-date-label").hidden, !instruction);
      assert.equal(get("actual-date-label").hidden, instruction);
      assert.equal(get("delivery-confirm").textContent, instruction ? "预览下达" : "预览登记");
      for (const action of ["delivery-save-draft", "delivery-confirm"]) {
        select.value = other;
        get(otherDate).value = "2026-05-01";
        if (!instruction) get("issue-date").value = "2026-05-01";
        get(action).click();
        await current.inFlight();
        assert.equal(plans.length, count);
        assert.match(get("delivery-feedback").textContent, /模式/);
        assert.equal(select.value, mode);
      }
      get("delivery-save-draft").click();
      assert.equal(plans.length, count, "恢复模式后也不接收越过界面写入的另一类日期");
      get(otherDate).value = "";
      if (!instruction) get("issue-date").value = "";
      pick(date, "2026-03-12", "input");
      if (instruction) pick("issue-date", nextIssueDate, "input");
      const confirm = current === cold;
      get(confirm ? "delivery-confirm" : "delivery-save-draft").click();
      await current.inFlight();
      assert.equal(plans.length, count + 1, get("delivery-feedback").textContent);
      const head = plans.at(-1).operations.find(op => op.recordId === draft.id);
      const target = confirm ? (instruction ? "instruction_open" : "delivery_confirmed") : phase;
      assert.deepEqual([head.kind, head.expectedDigest, head.values.phase, head.values.date],
        ["update", draft.digest, target, instruction && confirm ? nextIssueDate : "2026-03-12"]);
    }
  });

  test(`${mode} 首次保存前保留日期、来源和待用量价，明确放弃后可另开空白单`, async t => {
    const shell = mount(dataset());
    t.after(() => shell.dom.window.close());
    const { doc, pick } = shell, get = id => doc.getElementById(id);
    await shell.ui.load();
    pick("delivery-view", "editor");
    pick("delivery-package", "pkg_p", "input");
    assert.equal(get("delivery-mode").disabled, false);
    pick("delivery-mode", other);
    pick("delivery-mode", mode);
    pick(date, "2026-03-01", "input");
    assert.equal(get("delivery-mode").disabled, true);
    if (instruction) pick("issue-date", nextIssueDate, "input");
    addPricedLine(shell, "10", "10.2215", "CNY", "inclusive", "0.0765");
    pick("source-obligation-filter", "obl_o");
    pick("source-quantity-filter", "10", "input");
    get("source-add").click();
    pick("line-price", "9.35", "input");
    pick("delivery-mode", other);
    assert.equal(get("delivery-mode").value, mode);
    assert.equal(get(date + "-label").hidden, false);
    assert.equal(get(date).value, "2026-03-01");
    if (instruction) assert.equal(get("issue-date").value, nextIssueDate);
    assert.equal(get("line-price").value, "9.35");
    assert.equal(get("source-lines").rows.length, 1);
    get("delivery-reset").click();
    assert.equal(shell.confirm().origin, get("delivery-reset"));
    assert.equal(await shell.confirm().action(), true);
    assert.equal(get("delivery-mode").disabled, false);
    pick("delivery-mode", other);
    assert.equal(get(otherDate + "-label").hidden, false);
    for (const id of ["document-date", "actual-date", "issue-date", "line-price", "source-obligation-filter"])
      assert.equal(get(id).value, "");
    assert.equal(get("delivery-lines").rows.length, 0);
    assert.equal(get("source-lines").rows.length, 0);
    assert.deepEqual(shell.plans, []);
  });
}

const nextIssueDate = "2026-04-08";

async function previewSavedConfirmation(fixture) {
  const { data, shell } = fixture;
  // 为发货指令留出足够的义务余量，已有指令及本次行各 10 件。
  data.obligations[0].values.quantity = "30";
  await fixture.apply();
  shell.doc.getElementById("delivery-confirm").click();
  await shell.inFlight();
  assert.equal(shell.plans.length, 2, shell.doc.getElementById("delivery-feedback").textContent);
  return shell.plans[1].operations;
}

async function settleConfirmation({ shell, data }) {
  shell.authority.pending = null;
  await applyRegistrationFixture(shell, data, shell.plans[1]);
  shell.ui.availability(false);
}

for (const mode of ["instruction", "register"]) {
  for (const revoked of [false, true]) {
    test(`F16 ${mode} 确认${revoked ? "待核验时拒读再恢复" : "正常应用"}只提交已加入的明细，保留下一行`, async t => {
      const fixture = await pricedDraft(t, mode, unaddedLine);
      const { shell } = fixture, { ui, host, authority, doc } = shell;
      const operations = await previewSavedConfirmation(fixture);
      const written = entity => operations.filter(op => op.entity === entity).map(op => op.values);
      assert.deepEqual(written("delivery_lines").map(v => [v.quantity, v.unit_price, v.currency, v.tax_rate]),
        [["10", "10.2215", mode === "register" ? "CNY" : "JPY", "0.0765"]]);
      assert.deepEqual(written("delivery_sources").map(v => v.quantity), ["10"]);
      const pending = authority.pending;
      assert.ok(pending);
      if (revoked) {
        host.options.deny.add("delivery_documents");
        await assert.rejects(ui.load(), /合成撤权/);
        host.options.deny.clear();
        await ui.load();
        assert.equal(authority.pending, pending);
        assert.deepEqual(Object.keys(unaddedLine).map(id => doc.getElementById(id).value), Object.values(unaddedLine));
      }
      await settleConfirmation(fixture);
      assertUnaddedOnly(shell, 2);
      await ui.load(true);
      assert.throws(() => ui.locate("delivery_documents", "ins", "pkg_p"), /未加入.*放弃编辑/);
      await discardUnadded(shell, 2);
    });
  }
}

test("F16 直接登记应用后首次重读失败，已提交行撤下，未加入行仍可核对", async t => {
  const data = registrationFixture(), shell = mount(data);
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  showInstruction(shell);
  enterRegistration(shell);
  for (const [id, value] of Object.entries(unaddedLine)) shell.pick(id, value, "input");
  const plan = await previewRegistration(shell);
  shell.host.options.versionError = "network_error";
  shell.authority.pending = null;
  await applyRegistrationFixture(shell, data, plan);
  shell.ui.availability(false);
  assert.match(shell.doc.getElementById("delivery-feedback").textContent, /保存已应用.*不要重复登记/);
  assertUnaddedOnly(shell);
  shell.host.options.versionError = null;
  await shell.ui.load();
  await discardUnadded(shell);
});

for (const timing of ["回执前拒读", "回执后拒读", "身份缺失", "转阶段", "改为交付草稿"]) {
  test(`F17 ${timing}仅保留草稿未提交的下达日，明确放弃前阻止定位和写入`, async t => {
    const fixture = await pricedDraft(t, "instruction", { "issue-date": nextIssueDate });
    const { data, shell } = fixture, { ui, doc, host } = shell;
    const get = id => doc.getElementById(id);
    const header = shell.plans[0].operations.find(op => op.entity === "delivery_documents").values;
    assert.equal(header.date, "2026-03-01");
    assert.doesNotMatch(JSON.stringify(shell.plans[0]), /2026-04-08/);
    async function deny() {
      host.options.deny.add("delivery_documents");
      await assert.rejects(ui.load(), /合成撤权/);
      host.options.deny.clear();
      assert.equal(get("issue-date").value, nextIssueDate);
    }
    if (timing === "回执前拒读") await deny();
    await settlePricedDraft(fixture, ids => { if (timing === "身份缺失") delete ids.delivery_documents; });
    if (timing === "回执后拒读") await deny();
    if (timing === "转阶段" || timing === "改为交付草稿") {
      data.delivery_documents.at(-1).values.phase = timing === "转阶段" ? "instruction_open" : "delivery_draft";
      await ui.load(true);
    }
    for (const retry of [false, true]) {
      if (retry) { await deny(); await ui.load(true); }
      assert.equal(get("issue-date").value, nextIssueDate);
      assert.equal(get("issue-date-label").hidden, false);
      for (const id of ["document-date", "document-no", "line-rate", "delivery-package"]) assert.equal(get(id).value, "", id);
      assert.equal(get("delivery-lines").rows.length, 0);
      assert.equal(get("delivery-save-draft").disabled, true);
      assert.equal(get("delivery-confirm").disabled, true);
      assert.match(get("delivery-feedback").textContent, /下达日期.*放弃编辑/);
      assert.throws(() => ui.locate("delivery_documents", "ins", "pkg_p"), /下达日期.*放弃编辑/);
    }
    get("delivery-reset").click();
    assert.equal(shell.confirm().origin, get("delivery-reset"));
    assert.equal(await shell.confirm().action(), true);
    assert.equal(get("issue-date").value, "");
    assert.match(ui.locate("delivery_documents", "ins", "pkg_p").textContent, /INS-1/);
    assert.equal(shell.plans.length, 1);
  });
}

test("F17 保存草稿和多次重读保留手填下达日期，正式下达预览才使用该日期，已应用后清空", async t => {
  const fixture = await pricedDraft(t, "instruction", { "issue-date": nextIssueDate });
  const { shell, data } = fixture, { doc, ui } = shell;
  const get = id => doc.getElementById(id);
  data.obligations[0].values.quantity = "30";
  await fixture.apply();
  for (const read of [false, true, true]) {
    if (read) await ui.load(true);
    assert.equal(get("document-date").value, "2026-03-01");
    assert.equal(get("issue-date").value, nextIssueDate);
    assert.throws(() => ui.locate("delivery_documents", "ins", "pkg_p"), /下达日期.*放弃编辑/);
  }
  shell.pick("delivery-view", "documents");
  assert.equal(get("delivery-view").value, "editor");
  assert.equal(shell.confirm().origin, get("delivery-view"));
  const stale = shell.confirm().action;
  await ui.load();
  assert.equal(await stale(), false);
  get("delivery-confirm").click();
  await shell.inFlight();
  assert.equal(shell.plans.length, 2, get("delivery-feedback").textContent);
  const issued = shell.plans[1].operations.find(op => op.entity === "delivery_documents" && op.values.phase === "instruction_open");
  assert.equal(issued.values.date, nextIssueDate);
  await settleConfirmation(fixture);
  assert.equal(get("issue-date").value, "");
  assert.equal(shell.dirty, false);
  assert.equal(get("delivery-fields").disabled, false);
  assert.equal(get("delivery-reset").hidden, true);
});

test("F17 手改草稿单据日期后直接下达，保留未提交的新单据日期而清除已下达日期", async t => {
  const fixture = await pricedDraft(t, "instruction", { "issue-date": nextIssueDate });
  const { data, shell } = fixture, { doc, ui, host } = shell;
  data.obligations[0].values.quantity = "30";
  await fixture.apply();
  shell.pick("document-date", "2026-05-01", "input");
  doc.getElementById("delivery-confirm").click();
  await shell.inFlight();
  const issued = shell.plans[1].operations.find(op => op.entity === "delivery_documents" && op.values.phase === "instruction_open");
  assert.equal(issued.values.date, nextIssueDate);
  assert.doesNotMatch(JSON.stringify(shell.plans[1]), /2026-05-01/);
  host.options.deny.add("delivery_documents");
  await assert.rejects(ui.load(), /合成撤权/);
  host.options.deny.clear();
  await settleConfirmation(fixture);
  assert.equal(doc.getElementById("document-date").value, "2026-05-01");
  assert.equal(doc.getElementById("document-date-label").hidden, false);
  assert.equal(doc.getElementById("issue-date").value, "");
  assert.match(doc.getElementById("delivery-feedback").textContent, /单据日期.*放弃编辑/);
  assert.equal(doc.getElementById("delivery-confirm").disabled, true);
  doc.getElementById("delivery-reset").click();
  assert.equal(await shell.confirm().action(), true);
  assert.equal(doc.getElementById("document-date").value, "");
  assert.equal(shell.plans.length, 2);
});

test("F16 F17 下达前仅待用的日期与量价并存，待核验期间撤权，回执应用后只剩待用行", async t => {
  const fixture = await pricedDraft(t, "instruction", { ...unaddedLine, "issue-date": nextIssueDate });
  const { shell } = fixture;
  const operations = await previewSavedConfirmation(fixture);
  assert.equal(operations.find(op => op.entity === "delivery_documents").values.date, nextIssueDate);
  shell.host.options.deny.add("delivery_documents");
  await assert.rejects(shell.ui.load(), /合成撤权/);
  assert.equal(shell.doc.getElementById("issue-date").value, nextIssueDate);
  assert.match(shell.doc.getElementById("delivery-feedback").textContent, /未加入.*下达日期/);
  shell.host.options.deny.clear();
  await settleConfirmation(fixture);
  assert.doesNotMatch(shell.doc.getElementById("delivery-feedback").textContent, /下达日期/);
  await discardUnadded(shell, 2);
});

test("F17 首次重读暂时中断后恢复，同一草稿再保存保留下达日期，主动放弃后不随别的草稿带入", async t => {
  const fixture = await pricedDraft(t, "instruction", { "issue-date": nextIssueDate });
  const { shell, data } = fixture, { host, ui, doc } = shell;
  const get = id => doc.getElementById(id);
  host.options.versionError = "network_error";
  await settlePricedDraft(fixture);
  assert.match(get("delivery-feedback").textContent, /已应用.*下达日期.*放弃编辑/);
  host.options.versionError = null;
  await ui.load();
  assert.equal(get("issue-date").value, nextIssueDate);
  get("delivery-save-draft").click();
  await shell.inFlight();
  assert.equal(shell.plans[1].operations.find(op => op.entity === "delivery_documents").values.date, "2026-03-01");
  await settleConfirmation(fixture);
  const other = draftFixture();
  for (const key of ["delivery_documents", "delivery_lines", "delivery_sources"]) data[key].push(other[key].at(-1));
  await ui.load();
  assert.equal(get("issue-date").value, nextIssueDate);
  shell.pick("delivery-view", "documents");
  assert.equal(shell.confirm().origin, get("delivery-view"));
  assert.equal(await shell.confirm().action(), true);
  loadNamedDraft(shell, "DD");
  assert.equal(get("document-no").value, "DD");
  assert.equal(get("issue-date").value, "");
  assert.equal(shell.plans.length, 2);
});
