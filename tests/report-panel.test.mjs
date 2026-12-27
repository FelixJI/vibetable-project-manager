import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { budgetSourceEntities, compareFrozenBudget, startReports } from "../plugin/src/reports-panel.ts";
import { buildBudgetReport, T06_COLUMNS } from "../plugin/src/reports/budget.ts";
import { confirmSource } from "../plugin/src/planning-writes.ts";
import { buildDeliveryNoteReport } from "../plugin/src/reports/delivery-reports.ts";
import { freezeEdition } from "../plugin/src/reports/editions.ts";
import { invoiceFactsFromRows, invoiceIds, invoiceReadEntities, saveInvoiceRequest } from "../plugin/src/invoice-writes.ts";

const html = readFileSync(new URL("../plugin/ui/index.html", import.meta.url), "utf8");
const modelEntities = JSON.parse(readFileSync(new URL("../plugin/manifest.json", import.meta.url), "utf8")).permissions.model.entities;
const row = (id, values) => ({ id, digest: "guard-" + id, values });
const fixture = () => ({
  projects: [row("project", { code: "合成项目" })],
  agreements: [row("agreement", { code: "合成合同", customer: "customer" })],
  packages: [row("package", { code: "合成包件", project: "project" })],
  package_agreement_bindings: [row("binding", { package: "package", agreement: "agreement", state: "bound", bound_date: "2026-01-01" })],
  materials: [row("mat_a", { code: "合成物料", name: "零件", spec: "样稿" })],
  package_materials: [row("package-material", { package: "package", material: "mat_a" })],
  customer_material_codes: [row("map", { party: "customer", material: "mat_a", agreement: "agreement", code: "合成映射" })],
  addresses: [row("address", { party: "customer", label: "本次地址" }), row("other", { party: "other-customer", label: "不匹配的地址" })],
  delivery_documents: [],
  delivery_lines: [],
});

function store(initial = fixture()) {
  const records = structuredClone(initial), bindings = Object.fromEntries(modelEntities.map(item =>
    [item.key, { tableId: item.key, fields: Object.fromEntries(item.fields.map(field => [field.key, "field-" + field.key])) }]));
  let serial = 0;
  const create = [], save = [], status = [], mutation = [], reopened = [], released = [], original = new Map(), archive = new Map(), reads = [];
  // comparisonMismatch：下一次版本核对失败；mismatch：这些集合的版本核对持续失败；hold：每次读来源前等待（模拟宿主慢请求）；createFailure：宿主生成文件失败一次。
  const options = { comparisonMismatch: false, mismatch: new Set(), hold: null, saveUnknown: false, saveState: "succeeded", createFailure: false, archiveReply: "succeeded" };
  const report = (id, source, data) => {
    const handle = {
      outputId: id, source, release() { released.push(id); },
      async save(saveId) {
        save.push(saveId);
        if (options.saveUnknown) { options.saveUnknown = false; throw new Error("应答丢失"); }
        return receipt(saveId);
      },
      async status(saveId) { status.push(saveId); return receipt(saveId); },
      async previewArchive(target) {
        assert.equal(target.expectedDigest, records.report_editions.find(row => row.id === target.recordId).digest);
        assert.equal(target.fieldId, "field-archive_file");
        mutation.push([target.recordId, id]);
        return { planId: id, affectedCount: 1 };
      },
    };
    const receipt = saveId => ({ outputId: id, saveId, state: options.saveState, committed: options.saveState === "succeeded",
      bytes: options.saveState === "succeeded" ? data.length : 0, displayName: "合成.xlsx", source });
    return handle;
  };
  const api = {
    data: {
      async query(request) {
        const mismatch = options.comparisonMismatch || options.mismatch.has(request.collection);
        options.comparisonMismatch = false;
        return { complete: true, totalRows: records[request.collection]?.length ?? 0, schemaRevision: "schema-" + request.collection, dataRevision: mismatch ? 2 : 1 };
      },
    },
    output: {
      async create(bytes, { source }) {
        assert.deepEqual([...bytes.slice(0, 2)], [80, 75]);
        if (options.createFailure) { options.createFailure = false; throw new Error("合成生成失败"); }
        const id = "output-" + (++serial);
        create.push(id);
        original.set(id, [source, bytes]);
        return report(id, source, bytes);
      },
      async reopen(id) {
        reopened.push(id);
        const data = archive.get(id);
        if (!data) throw new Error("宿主中没有该原件");
        return report("reopened-" + id, ...data);
      },
    },
    mutation: {
      async submit(id) {
        if (options.archiveReply === "rejected") return { status: "rejected", taskId: "synthetic-mutation" };
        archive.set(id, original.get(id));
        if (options.archiveReply === "lost") throw new Error("归档回执丢失");
        return { status: "succeeded", taskId: "synthetic-mutation" };
      },
    },
  };
  function authority() {
    return {
      model: { status: "completed", bindings }, ready: true, pending: null, api,
      async rows(name, onRevision) {
        reads.push(name);
        if (options.hold) await options.hold;
        onRevision?.("schema-" + name, 1);
        return structuredClone(records[name] ?? []);
      },
    };
  }
  function apply(plan) {
    const ids = new Map(plan.operations.map(operation => [operation.tempId, "persisted-" + (++serial)]));
    const affected = plan.operations.map(operation => {
      const recordId = ids.get(operation.tempId);
      const values = Object.fromEntries(Object.entries(operation.values).map(([key, value]) =>
        [key, value && typeof value === "object" && value.tempId ? ids.get(value.tempId) : value]));
      (records[operation.entity] ??= []).push(row(recordId, values));
      return { tableId: operation.entity, recordId, operation: "insert" };
    });
    return { receipt: { rows: affected } };
  }
  return { records, options, authority, apply, create, save, status, mutation, reopened, released, reads };
}

/** confirm：公共确认区收到确认请求时的处理（默认直接执行动作）；notices 记录每次请求的文案与来源控件。 */
async function mount(host, { confirm } = {}) {
  const dom = new JSDOM(html);
  const notices = [];
  const doc = dom.window.document;
  const authority = host.authority();
  const $ = id => doc.getElementById("report-" + id);
  let task = Promise.resolve(), pending = null;
  let dirty = false;
  const act = action => (task = (async () => {
    panel.availability(true);
    try { await action(); return true; }
    finally { panel.availability(false); }
  })());
  const panel = startReports(doc.getElementById("reports"), authority, act, async (plan, after) => {
    pending = { plan, after };
    authority.pending = { phase: "prepared" };
  }, value => { dirty = value; }, (action, origin, notice) => {
    notices.push({ notice, origin: origin?.id ?? null });
    (confirm ?? (action => void action()))(action, origin, notice);
  });
  const click = async id => { $(id).click(); await task; };
  // fire：点击后不等待任务完成，用于观察读取期间的即时反馈。
  const fire = id => { $(id).click(); return task; };
  const change = async (id, value) => {
    $(id).value = value;
    $(id).dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    $(id).dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await task;
  };
  await act(panel.load);
  return { dom, $, click, fire, change, notices, authority, get dirty() { return dirty; }, get pending() { return pending?.plan; },
    reject() {
      pending = null;
      authority.pending = null;
      panel.availability();
    },
    async apply() {
      const transaction = pending;
      pending = null;
      authority.pending = null;
      await act(() => transaction.after(host.apply(transaction.plan)));
    },
  };
}

test("实际发货单从一致快照预览，保存结果未知只检查原请求，冻结/归档后冷重开原件", async () => {
  const facts = fixture();
  facts.delivery_documents.push(row("note", { document_no: "合成发货", phase: "delivery_confirmed", date: "2026-12-01", agreement: "agreement" }));
  facts.delivery_lines.push(row("line", { document: "note", order: 1, package: "package", project: "project", material: "mat_a",
    purpose: "normal", unit: "件", quantity: "1.125", currency: "CNY", tax_basis: "exclusive" }));
  const host = store(facts);
  const shell = await mount(host);
  try {
    await shell.change("template", "T02");
    await shell.change("period-start", "2026-12-01");
    await shell.change("period-end", "2026-12-31");
    await shell.change("as-of", "2026-12-31");
    await shell.change("delivery-kind", "actual");
    await shell.change("delivery-documents", "note");
    host.options.comparisonMismatch = true;
    await shell.click("preview");
    assert.match(shell.$("feedback").textContent, /读取期间来源已变化/);
    assert.equal(shell.$("generate").disabled, true);
    await shell.click("preview");
    assert.match(shell.$("preview-content").textContent, /合成映射/);
    assert.match(shell.$("preview-content").textContent, /delivery_lines \/ line · guard-line/);
    await shell.click("generate");
    const original = host.create[0];
    host.options.saveUnknown = true;
    await shell.click("save-file");
    assert.match(shell.$("file-state").textContent, /结果未知/);
    assert.equal(shell.$("save-file").disabled, true);
    assert.equal(shell.$("generate").disabled, true);
    await shell.click("save-status");
    assert.deepEqual(host.save, host.status);
    assert.match(shell.$("file-state").textContent, /已保存/);

    await shell.click("freeze");
    assert.equal(shell.pending.operations[0].values.artifact_id, original);
    assert.equal(host.records.report_editions, undefined);
    await shell.apply();
    const issued = shell.$("edition").value;
    host.records.report_editions[0].digest = "new-generation-guard";
    await shell.click("archive");
    assert.deepEqual(host.mutation, [[issued, original]]);
    assert.equal(shell.$("archive").disabled, true);
    assert.match(shell.$("edition-state").textContent, /已确认归档/);

    const cold = await mount(host);
    try {
      await cold.change("edition", issued);
      assert.equal("archive_file" in host.records.report_editions[0].values, false);
      assert.match(cold.$("edition-state").textContent, /查询归档原件/);
      await cold.click("reopen-original");
      assert.deepEqual(host.reopened, [original]);
      assert.deepEqual(host.create, [original]);
      assert.match(cold.$("file-state").textContent, /已打开归档原件/);
      await cold.click("regenerate");
      assert.equal(host.create.length, 2);
      assert.match(cold.$("file-state").textContent, /从冻结数据重新生成文件/);
      assert.equal(cold.$("archive").disabled, true);
      host.options.saveState = "cancelled";
      await cold.click("save-file");
      assert.match(cold.$("file-state").textContent, /宿主已取消/);
    } finally { cold.dom.window.close(); }
  } finally { shell.dom.window.close(); }
});

// —— 已确认冻结、尚未归档的原件默认保留；替换须明确放弃，确认只授权当次操作、该原件与该目标 ——
/** 合成事实：一张已确认的实际发货单（需在挂载前进入宿主，选项目录才会包含它）。 */
function noteFacts() {
  const facts = fixture();
  facts.delivery_documents.push(row("note", { document_no: "合成发货", phase: "delivery_confirmed", date: "2026-12-01", agreement: "agreement" }));
  facts.delivery_lines.push(row("line", { document: "note", order: 1, package: "package", project: "project", material: "mat_a",
    purpose: "normal", unit: "件", quantity: "1.125", currency: "CNY", tax_basis: "exclusive" }));
  return facts;
}
async function seedFrozenNote(host, facts, version, { savedTemplate, from = "2026-12-01", asOf = "2026-12-31" } = {}) {
  const selection = { from, to: "2026-12-31", asOf, dataVersion: version, deliveryKind: "actual",
    deliveryDocumentIds: facts.delivery_documents.map(doc => doc.id) };
  const dataset = buildDeliveryNoteReport({ ...facts, delivery_sources: [] }, selection);
  if (savedTemplate) dataset.templateVersion = savedTemplate;
  const plan = await freezeEdition({ dataset, selection, revisions: {} }, "original-" + version);
  return host.apply(plan).receipt.rows[0].recordId;
}

test("按所选截至月核对冻结单号、期间与版本，旧版和缺段仍以原记录操作", async t => {
  const facts = noteFacts(), host = store(facts);
  facts.delivery_documents[0].values.document_no = "冻结原单-A";
  const first = await seedFrozenNote(host, facts, "合成版本-A");
  facts.delivery_documents[0].values.document_no = "冻结新单-B";
  const second = await seedFrozenNote(host, facts, "合成版本-B", { from: "2026-11-29" });
  const older = await seedFrozenNote(host, facts, "合成旧格式", { savedTemplate: "0.9.0" });
  const otherMonth = await seedFrozenNote(host, facts, "合成次月", { asOf: "2027-01-02" });
  facts.delivery_documents.push(row("note-2", { ...facts.delivery_documents[0].values }));
  facts.delivery_lines.push(row("line-2", { ...facts.delivery_lines[0].values, document: "note-2" }));
  const duplicate = await seedFrozenNote(host, facts, "合成两张同号");
  const missing = await seedFrozenNote(host, facts, "合成缺段");
  const missingPart = host.records.report_parts.findIndex(part => part.values.edition === missing);
  const [restorablePart] = host.records.report_parts.splice(missingPart, 1);
  host.records.report_parts.reverse();
  host.records.delivery_documents[0].values.document_no = "实时改名不得显示";
  const saved = structuredClone(host.records);
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  const option = id => [...$("edition").options].find(item => item.value === id).textContent;
  assert.equal(host.reads.includes("report_parts"), false);
  await change("edition", first);
  assert.equal(host.reads.includes("report_parts"), false, "仅选择一个版本时不读封存分段");
  assert.doesNotMatch(option(first), /冻结原单/);
  assert.match($("load-edition-documents").textContent, /2026-12/);
  host.reads.length = 0;
  await click("load-edition-documents");
  assert.deepEqual(host.reads, ["report_editions", "report_parts"]);
  assert.equal($("edition").value, first);
  assert.match(option(first), /冻结原单-A.*2026-12-01.*2026-12-31.*合成版本-A/);
  assert.match($("edition-documents").textContent, /冻结原单-A.*期间 2026-12-01 至 2026-12-31.*数据版本 合成版本-A/);
  assert.match(option(second), /冻结新单-B.*2026-11-29.*2026-12-31.*合成版本-B/);
  assert.match(option(duplicate), /冻结新单-B.*冻结新单-B.*合成两张同号/);
  assert.match(option(older), /单号不可用.*合成旧格式/);
  assert.match(option(missing), /单号不可用.*合成缺段/);
  assert.doesNotMatch(option(otherMonth), /冻结新单-B|单号不可用/);
  assert.doesNotMatch($("edition").textContent, /实时改名不得显示/);
  assert.deepEqual(host.records, saved);
  assert.equal(shell.pending, undefined);
  assert.equal(host.create.length, 0);
  assert.equal(host.reopened.length, 0);
  await change("edition", older);
  await click("view-edition");
  assert.match($("preview-content").textContent, /合成旧格式/);
  await change("edition", missing);
  host.options.mismatch.add("report_parts");
  await click("load-edition-documents");
  assert.match($("feedback").textContent, /读取期间来源已变化/);
  assert.doesNotMatch(option(first), /冻结原单-A/);
  assert.equal($("edition").value, missing);
  host.options.mismatch.clear();
  host.records.report_parts.push(restorablePart);
  await click("load-edition-documents");
  assert.match(option(missing), /冻结新单-B.*合成缺段/);
  assert.equal($("edition").value, missing);
});

test("核对冻结单号期间往返切换版本或更换模型，迟到的封存响应不更新选项", async t => {
  const facts = noteFacts(), host = store(facts);
  const first = await seedFrozenNote(host, facts, "合成原月");
  const second = await seedFrozenNote(host, facts, "合成次月", { asOf: "2027-01-02" });
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.change("edition", first);
  const changeWithoutWaiting = id => {
    shell.$("edition").value = id;
    shell.$("edition").dispatchEvent(new shell.dom.window.Event("change"));
  };
  let hold = Promise.withResolvers(), requestedParts = Promise.withResolvers();
  const read = shell.authority.rows;
  shell.authority.rows = async (...args) => {
    if (args[0] === "report_parts") { requestedParts.resolve(); await hold.promise; }
    return read(...args);
  };
  let pending = shell.fire("load-edition-documents");
  await requestedParts.promise;
  changeWithoutWaiting(second);
  changeWithoutWaiting(first);
  hold.resolve();
  await pending;
  assert.doesNotMatch(shell.$("edition").textContent, /合成发货|单号不可用/);
  hold = Promise.withResolvers();
  requestedParts = Promise.withResolvers();
  pending = shell.fire("load-edition-documents");
  await requestedParts.promise;
  shell.authority.model = structuredClone(shell.authority.model);
  hold.resolve();
  await pending;
  assert.doesNotMatch(shell.$("edition").textContent, /合成发货|单号不可用/);
  shell.authority.rows = read;
  await shell.click("refresh");
  await shell.click("load-edition-documents");
  assert.match(shell.$("edition").selectedOptions[0].textContent, /合成发货.*合成原月/);
});

test("刷新目录后不能用上次未冻结预览继续生成或确认，已有文件仍可保存", async () => {
  const host = store(noteFacts()), shell = await mount(host);
  try {
    await generateNote(shell);
    assert.equal(shell.$("freeze").disabled, false);
    await shell.click("refresh");
    assert.equal(shell.$("preview-panel").hidden, true);
    assert.equal(shell.$("generate").disabled, true);
    assert.equal(shell.$("freeze").disabled, true);
    assert.equal(shell.$("save-file").disabled, false);
    await shell.click("preview");
    assert.equal(shell.$("generate").disabled, false);
    assert.equal(shell.$("freeze").disabled, true);
  } finally { shell.dom.window.close(); }
});

test("重新预览时版本冲突使旧预览失效，旧文件仍可单独保存，重试成功后须重新生成", async () => {
  const host = store(noteFacts()), shell = await mount(host);
  try {
    await generateNote(shell);
    assert.equal(shell.$("freeze").disabled, false);
    host.options.comparisonMismatch = true;
    await shell.click("preview");
    assert.match(shell.$("feedback").textContent, /读取期间来源已变化/);
    assert.equal(shell.$("preview-panel").hidden, true);
    assert.equal(shell.$("generate").disabled, true);
    assert.equal(shell.$("freeze").disabled, true);
    assert.equal(shell.$("save-file").disabled, false);
    await shell.click("freeze");
    assert.equal(shell.pending, undefined);
    await shell.click("preview");
    assert.equal(shell.$("generate").disabled, false);
    assert.equal(shell.$("freeze").disabled, true);
    await shell.click("generate");
    assert.equal(shell.$("freeze").disabled, false);
  } finally { shell.dom.window.close(); }
});

/** 合成：T02 实际发货单预览 → 生成 → 冻结并应用，得到“已确认冻结、尚未归档”的原件；返回冻结版本记录 ID。 */
async function generateNote(shell) {
  for (const [id, value] of [["template", "T02"], ["period-start", "2026-12-01"], ["period-end", "2026-12-31"], ["as-of", "2026-12-31"], ["delivery-kind", "actual"], ["delivery-documents", "note"]])
    await shell.change(id, value);
  await shell.click("preview");
  await shell.click("generate");
}
test("冻结前检查累计历史和来源一致性，拒绝后仍可保存当前文件，恢复读取后才预览一次", async () => {
  for (const scenario of ["累计超量", "读取时变化", "缺少绑定"]) {
    const host = store(noteFacts());
    const shell = await mount(host);
    try {
      await generateNote(shell);
      const first = host.create[0];
      const bindings = shell.authority.model.bindings;
      const parts = bindings.report_parts;
      if (scenario === "累计超量") {
        host.records.report_parts = Array.from({ length: 500 }, (_, i) =>
          row("history-" + i, { edition: "earlier-" + Math.floor(i / 100), position: i % 100 + 1, payload: "x".repeat(1000) }));
      } else if (scenario === "读取时变化") host.options.mismatch.add("report_parts");
      else delete bindings.report_parts;
      await shell.click("freeze");
      assert.equal(shell.pending, undefined, scenario);
      assert.equal(shell.authority.pending, null, scenario);
      assert.equal(shell.$("save-file").disabled, false);
      assert.equal(shell.$("feedback").getAttribute("role"), "alert");
      assert.match(shell.$("feedback").textContent, scenario === "累计超量" ? /后续写入.*上限.*保存当前文件.*缩小/ : scenario === "读取时变化" ? /来源已变化/ : /缺少来源绑定/);
      await shell.click("save-file");
      assert.equal(host.save.length, 1);
      assert.ok(!host.released.includes(first));
      if (scenario === "累计超量") continue;
      bindings.report_parts = parts;
      host.options.mismatch.clear();
      await shell.click("freeze");
      assert.equal(shell.pending.operations[0].entity, "report_editions");
      assert.equal(shell.pending.operations[0].values.artifact_id, first);
    } finally { shell.dom.window.close(); }
  }
});

async function freezeNote(host, shell, { failRefresh = false } = {}) {
  await generateNote(shell);
  await shell.click("freeze");
  // failRefresh：冻结事务已应用，但随后读取历史目录版本核对失败；恢复后重新读取目录。
  if (failRefresh) {
    host.options.mismatch.add("report_editions");
    await assert.rejects(shell.apply(), /来源已变化/);
    host.options.mismatch.clear();
    await shell.click("refresh");
  } else await shell.apply();
  return host.records.report_editions[0].id;
}
/** 同一合成数据的另一冻结记录，有独立的原件标识。 */
function anotherEdition(host) {
  const head = host.records.report_editions[0];
  const other = structuredClone(head);
  other.id = "edition-b"; other.values.title = "另一版合成发货"; other.values.artifact_id = "archived-b";
  host.records.report_editions.push(other);
  // 先 map 出全部副本再一次性 push，避免边遍历边向同一数组追加。
  host.records.report_parts.push(...host.records.report_parts.map(part => ({ ...structuredClone(part), id: part.id + "-b", values: { ...part.values, edition: "edition-b" } })));
}

test("冻结准备期间预览失效时不预览事务，生成的文件仍可保存", async () => {
  const host = store(noteFacts());
  const shell = await mount(host);
  try {
    await generateNote(shell);
    const freezing = shell.fire("freeze");
    const changing = shell.change("period-start", "2026-12-02");
    await Promise.all([freezing, changing]);
    assert.equal(shell.pending, undefined);
    assert.match(shell.$("feedback").textContent, /冻结目标已变更/);
    assert.deepEqual(host.released, []);
    await shell.click("save-file");
    assert.match(shell.$("file-state").textContent, /已保存/);
  } finally { shell.dom.window.close(); }
});

test("乱码或重新读取期间切换版本时不再生成文件，归档原件仍可重印", async () => {
  const host = store(noteFacts());
  const shell = await mount(host);
  try {
    const issued = await freezeNote(host, shell), original = host.create[0];
    await shell.click("archive");
    anotherEdition(host);
    await shell.click("refresh");
    await shell.change("edition", issued);

    // 模拟宿主行查询待返回。真实面板此时已锁定选择，仍拒绝代码触发的变更。
    let resume;
    host.options.hold = new Promise(resolve => { resume = resolve; });
    const reading = shell.fire("regenerate");
    const selecting = shell.change("edition", "edition-b");
    host.options.hold = null;
    resume();
    await Promise.all([reading, selecting]);
    assert.match(shell.$("feedback").textContent, /选择已变更/);
    assert.deepEqual(host.create, [original]);
    assert.deepEqual(host.released, []);

    const piece = host.records.report_parts.find(part => part.values.edition === issued);
    piece.values.payload = "pmvt-report:gzip-v1:9:invalid!";
    await shell.change("edition", issued);
    host.options.mismatch.add("report_parts");
    await shell.click("reopen-original");
    assert.match(shell.$("feedback").textContent, /来源已变化/);
    assert.deepEqual(host.reopened, []);
    assert.deepEqual(host.released, []);
    host.options.mismatch.clear();
    await shell.click("view-edition");
    assert.match(shell.$("feedback").textContent, /编码损坏/);
    await shell.click("regenerate");
    assert.match(shell.$("feedback").textContent, /编码损坏/);
    assert.deepEqual(host.create, [original]);
    assert.deepEqual(host.released, []);
    await shell.click("reopen-original");
    assert.deepEqual(host.reopened, [original]);
    assert.match(shell.$("file-state").textContent, /已打开归档原件/);
    assert.match(shell.$("feedback").textContent, /冻结数据预览不可用/);
    assert.equal(shell.$("preview-panel").hidden, true);
    await shell.click("save-file");
    assert.match(shell.$("file-state").textContent, /归档原件已保存/);
  } finally { shell.dom.window.close(); }
});

test("冻结原件在取消、替换目标变化或生成失败后仍可归档，确认替换成功才释放", async () => {
  const host = store(noteFacts());
  let answer = "cancel";
  const shell = await mount(host, { confirm: action => {
    if (answer === "confirm") void action();
    // retarget：确认前版本选择被改动，模拟授权与当前目标不一致。
    else if (answer === "retarget") { shell.$("edition").value = "edition-b"; shell.$("edition").dispatchEvent(new shell.dom.window.Event("change")); void action(); }
  } });
  try {
    const issued = await freezeNote(host, shell), original = host.create[0];
    const dataVersion = host.records.report_editions[0].values.data_version;
    assert.match(shell.$("edition-state").textContent, /尚未归档/);
    // 生成新版：先确认，取消 → 不生成，原件与归档入口保留；文案点名原件与目标，不冒用草稿提示
    await shell.change("period-start", "2026-12-02");
    await shell.click("preview");
    await shell.click("generate");
    assert.deepEqual([host.create.length, shell.notices.length], [1, 1]);
    assert.deepEqual([shell.notices[0].origin, shell.notices[0].notice.label, shell.notices[0].notice.confirm, shell.notices[0].notice.cancel], ["report-generate", "放弃未归档原件", "放弃原件并继续", "保留原件"]);
    assert.match(shell.notices[0].notice.text, new RegExp("已确认冻结、尚未归档的原件：T02 .*数据版本 " + dataVersion));
    assert.match(shell.notices[0].notice.text, /生成新版「/);
    assert.doesNotMatch(shell.notices[0].notice.text, /草稿/);
    assert.equal(shell.$("archive").disabled, false);
    // 从冻结数据重新生成：取消 → 不生成
    await shell.click("regenerate");
    assert.deepEqual([host.create.length, shell.notices.length], [1, 2]);
    assert.match(shell.notices[1].notice.text, /从冻结版本「.*」重新生成文件会释放这份原件/);
    // 打开另一版原件：取消 → 不打开
    anotherEdition(host);
    await shell.click("refresh");
    await shell.change("edition", "edition-b");
    await shell.click("reopen-original");
    assert.deepEqual([host.reopened.length, shell.notices.length], [0, 3]);
    assert.match(shell.notices[2].notice.text, new RegExp("数据版本 " + dataVersion + "。打开冻结版本「T02 · 另一版合成发货"));
    // 同版本「重印原文件」是恢复而非替换：不需放弃；宿主无归档时失败，原件、保护与归档入口都保留
    await shell.change("edition", issued);
    await shell.click("reopen-original");
    assert.deepEqual([host.reopened, shell.notices.length], [[original], 3]);
    assert.match(shell.$("feedback").textContent, /宿主未能打开原件/);
    assert.match(shell.$("edition-state").textContent, /尚未归档/);
    assert.equal(shell.$("archive").disabled, false);
    // 确认后目标已变（版本选择被改动）：授权无效，不生成，原件保留
    answer = "retarget";
    await shell.click("regenerate");
    assert.deepEqual([shell.notices.length, host.create.length], [4, 1]);
    assert.match(shell.$("feedback").textContent, /默认保留/);
    await shell.change("edition", issued);
    // 确认放弃但生成失败：授权已用掉，原件仍受保护，再次替换须重新确认
    answer = "confirm";
    host.options.createFailure = true;
    await shell.click("regenerate");
    assert.equal(shell.notices.length, 5);
    assert.match(shell.$("feedback").textContent, /合成生成失败/);
    assert.match(shell.$("edition-state").textContent, /尚未归档/);
    assert.deepEqual(host.released, []);
    await shell.click("regenerate");
    assert.deepEqual([shell.notices.length, host.create.length], [6, 2]);
    assert.deepEqual(host.released, [original]);
    assert.doesNotMatch(shell.$("edition-state").textContent, /尚未归档/);
    assert.match(shell.$("file-state").textContent, /从冻结数据重新生成文件/);
    // 重生成的文件不是原件：之后的替换保持原行为
    await shell.click("regenerate");
    assert.deepEqual([shell.notices.length, host.create.length], [6, 3]);
  } finally { shell.dom.window.close(); }
});

test("冻结已应用但历史刷新失败仍保护原件；未决保存守卫先于放弃确认；归档成功后替换恢复原行为", async () => {
  const host = store(noteFacts());
  const shell = await mount(host, { confirm: () => {} });
  try {
    const issued = await freezeNote(host, shell, { failRefresh: true }), original = host.create[0];
    assert.equal(shell.$("edition").value, "", "历史目录刷新失败，版本下拉未更新");
    // 保护不依赖目录刷新：仍先确认，取消 → 不生成
    await shell.change("period-start", "2026-12-02");
    await shell.click("preview");
    await shell.click("generate");
    assert.deepEqual([host.create.length, shell.notices.length], [1, 1]);
    // 重新读取目录后可以归档：保存结果未知时先核对原保存请求，不弹放弃确认
    await shell.change("edition", issued);
    assert.match(shell.$("edition-state").textContent, /尚未归档/);
    host.options.saveUnknown = true;
    await shell.click("save-file");
    assert.match(shell.$("file-state").textContent, /结果未知/);
    // 未决保存期间点击替换：不新增确认、不释放当前原件；核对原保存请求后可恢复，保护仍在
    await shell.click("regenerate");
    assert.deepEqual([shell.notices.length, host.create.length, host.reopened.length], [1, 1, 0]);
    await shell.click("save-status");
    assert.match(shell.$("file-state").textContent, /已保存/);
    assert.match(shell.$("edition-state").textContent, /尚未归档/);
    // 归档成功：原件已归档，之后的替换不再确认；重新进入页面不改变已归档事实
    await shell.click("archive");
    assert.deepEqual(host.mutation, [[issued, original]]);
    assert.match(shell.$("edition-state").textContent, /已确认归档/);
    await shell.click("generate");
    assert.deepEqual([shell.notices.length, host.create.length], [1, 2]);
    await shell.click("refresh");
    assert.match(shell.$("edition-state").textContent, /已确认归档/);
  } finally { shell.dom.window.close(); }
});

test("归档被拒或回执丢失仍保留冻结原件，重印同版本成功后可直接替换", async () => {
  const host = store(noteFacts());
  const shell = await mount(host, { confirm: () => {} });
  try {
    await freezeNote(host, shell);
    const [original] = host.create;
    for (const reply of ["rejected", "lost"]) {
      host.options.archiveReply = reply;
      await shell.click("archive");
      await shell.click("regenerate");
      assert.equal(shell.$("archive").disabled, false);
      assert.deepEqual(host.released, []);
    }
    assert.equal(shell.notices.length, 2);
    await shell.click("reopen-original");
    assert.deepEqual(host.reopened, [original]);
    assert.deepEqual(host.released, [original]);
    assert.match(shell.$("edition-state").textContent, /已确认归档/);
    await shell.click("regenerate");
    assert.equal(shell.notices.length, 2);
    assert.equal(host.create.length, 2);
  } finally { shell.dom.window.close(); }
});

test("切换或移除预算预计前确认未加入的输入，更新原行不改变其他行顺序", async () => {
  let pending;
  const host = store();
  const shell = await mount(host, { confirm: (action, origin, notice) => { pending = { action, origin, notice }; } });
  const { $, change, click } = shell;
  const rows = () => [...$("estimates").querySelectorAll("tbody tr")];
  const control = (index, text) => [...rows()[index].querySelectorAll("button")].find(item => item.textContent === text);
  try {
    await change("template", "T06");
    await change("budget-month", "2026-12");
    await change("budget-currency", "CNY");
    for (const [kind, amount, basis] of [["periodCost", "200", "成本依据"], ["periodSales", "500", "销售依据"]]) {
      await change("estimate-kind", kind);
      await change("estimate-project", "project");
      await change("estimate-amount", amount);
      await change("estimate-basis", basis);
      await click("estimate-add");
    }
    assert.equal(rows().length, 2, $("feedback").textContent);
    control(0, "编辑").click();
    assert.equal($("estimate-amount").value, "200");
    await change("estimate-amount", "271");
    await change("estimate-basis", "成本修订依据");
    const other = control(1, "编辑");
    other.click();
    assert.equal($("estimate-amount").value, "271", "切到另一行不能覆盖本行输入");
    assert.equal($("estimate-basis").value, "成本修订依据");
    assert.equal(pending.origin, other);
    assert.match(pending.notice.text, /本行/);
    pending = undefined; // 用户取消切换。
    await click("estimate-add");
    assert.match(rows()[0].textContent, /271.*成本修订依据/);
    assert.match(rows()[1].textContent, /500.*销售依据/);
    assert.equal($("estimate-cancel").hidden, true);
    await change("estimate-amount", "285");
    assert.equal($("estimate-cancel").hidden, false);
    await click("estimate-cancel");
    assert.equal($("estimate-amount").value, "");
    assert.equal($("estimate-cancel").hidden, true);
    assert.equal(rows().length, 2);
    await change("estimate-basis", "另一条尚未加入的依据");
    assert.equal($("estimate-cancel").hidden, false);
    control(1, "编辑").click();
    assert.equal($("estimate-basis").value, "另一条尚未加入的依据");
    await pending.action();
    assert.equal($("estimate-basis").value, "销售依据");
    assert.equal($("estimate-amount").value, "500");
    await change("estimate-amount", "520");
    control(1, "移除").click();
    assert.equal(rows().length, 2);
    assert.equal($("estimate-amount").value, "520");
    assert.match(pending.notice.text, /移除/);
    await pending.action();
    assert.equal($("estimate-amount").value, "");
    assert.equal(rows().length, 1);
    assert.match(rows()[0].textContent, /成本修订依据/);
    assert.equal(shell.dirty, true);
    await change("budget-profile", "");
    assert.equal(rows().length, 1);
    assert.equal(pending.origin, $("budget-profile"));
    await pending.action();
    assert.equal(rows().length, 0);
    assert.equal(shell.dirty, false);
    assert.equal(shell.pending, undefined);
    assert.equal(host.records.budget_profiles, undefined);
  } finally { shell.dom.window.close(); }
});

test("刷新时保留已经移出项目的包件，期间成本不会自动扩大为整个项目", async t => {
  const host = store();
  host.records.projects.push(row("other", { code: "第二项目" }));
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, click, change } = shell;
  await budgetDraft(shell, "manualEstimate");
  await change("estimate-kind", "periodCost");
  await change("estimate-project", "project");
  await change("estimate-package", "package");
  await change("estimate-amount", "271");
  await change("estimate-basis", "仅含原包件");
  host.records.packages[0].values.project = "other";
  await click("refresh");
  assert.equal($("estimate-package").value, "package");
  assert.match($("estimate-package").selectedOptions[0].textContent, /失效|不在/);
  assert.equal($("estimate-package").getAttribute("aria-invalid"), "true");
  assert.equal($("estimate-amount").value, "271");
  assert.equal($("estimate-basis").value, "仅含原包件");
  assert.equal($("estimate-warning").hidden, false);
  assert.equal($("estimate-add").disabled, true);
  await click("estimate-add");
  assert.equal($("estimates").querySelector("tbody tr"), null);
  await click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.match($("feedback").textContent, /未加入/);
  await change("estimate-project", "other");
  assert.equal($("estimate-package").value, "package");
  assert.equal($("estimate-package").hasAttribute("aria-invalid"), false);
  assert.equal($("estimate-warning").hidden, true);
  assert.equal($("estimate-package").selectedOptions[0].disabled, false);
  await click("estimate-add");
  await click("budget-save");
  const entry = shell.pending.operations[1].values;
  assert.deepEqual([entry.project, entry.package, entry.period_minor], ["other", "package", "271"]);
});

test("重编辑期间销售时物料已解绑，明确接受整包前不改写原预计", async t => {
  const host = store();
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  await budgetDraft(shell, "manualEstimate");
  for (const [key, value] of [["kind", "periodSales"], ["project", "project"], ["package", "package"], ["material", "mat_a"],
      ["amount", "500"], ["basis", "单一物料"]]) await change("estimate-" + key, value);
  await click("estimate-add");
  host.records.package_materials = [];
  await click("refresh");
  assert.equal($("estimate-cancel").hidden, false, "上次沿用的失效范围可以单独清除");
  await click("estimate-cancel");
  assert.equal($("estimate-warning").hidden, true);
  $("estimates").querySelector("tbody button").click();
  assert.equal($("estimate-material").value, "mat_a");
  assert.equal($("estimate-material").getAttribute("aria-invalid"), "true");
  assert.equal($("estimate-amount").value, "500");
  await change("estimate-kind", "periodCost");
  assert.equal($("estimate-material-label").hidden, true);
  await change("estimate-kind", "periodSales");
  assert.equal($("estimate-material").value, "mat_a", "切换类型往返不能让已失效物料回落到整包");
  assert.equal($("estimate-add").disabled, true);
  await change("estimate-basis", "整包调整");
  await click("estimate-add");
  assert.match($("estimates").textContent, /单一物料/);
  await change("estimate-material", "");
  await click("estimate-add");
  await click("budget-save");
  const entry = shell.pending.operations[1].values;
  assert.deepEqual([entry.package, entry.material, entry.basis], ["package", null, "整包调整"]);
});

test("仅选择预计类型或范围也须确认后才能切换编辑行", async t => {
  const shell = await mount(store(), { confirm: () => {} });
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "periodCost", "200");
  for (const [field, value] of [["kind", "periodSales"], ["project", "project"], ["package", "package"]]) {
    if (field === "package") await change("estimate-project", "project");
    await change("estimate-" + field, value);
    const count = shell.notices.length;
    $("estimates").querySelector("tbody button").click();
    assert.equal(shell.notices.length, count + 1);
    assert.equal($("estimate-" + field).value, value);
    assert.equal($("estimate-amount").value, "");
    assert.equal($("estimate-cancel").hidden, false);
    await click("estimate-cancel");
  }
  assert.equal($("estimates").querySelectorAll("tbody tr").length, 1);
  await click("budget-save");
  assert.equal(shell.pending.operations.length, 2);
});

test("预算配置未确认仅草稿，多条成本和销售依据一次预览保存，已有版本只读可以另建修订", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.change("template", "T06");
    await shell.click("preview");
    assert.match(shell.$("preview-content").textContent, /会话草稿/);
    await shell.click("generate");
    assert.equal(shell.$("freeze").disabled, true);
    for (const [field, value] of [
      ["label", "合成预计"], ["revision", "1"], ["basis", "manualEstimate"], ["tax", "exclusive"],
      ["currency", "CNY"], ["unit", "major"], ["month", "2026-12"], ["cutoff", "2026-12-23"],
    ]) await shell.change("budget-" + field, value);
    assert.equal(shell.dirty, true);
    assert.equal(shell.$("period-end").value, "2026-12-31");
    for (const [kind, amount] of [["periodCost", "205"], ["periodSales", "500"]]) {
      await shell.change("estimate-kind", kind);
      await shell.change("estimate-project", "project");
      await shell.change("estimate-amount", amount);
      await shell.change("estimate-basis", "从空白构造的合成依据");
      await shell.click("estimate-add");
    }
    assert.equal(shell.$("estimates").querySelectorAll("tbody tr").length, 2);
    await shell.click("budget-save");
    assert.deepEqual(shell.pending.operations.map(item => item.entity), ["budget_profiles", "budget_estimates", "budget_estimates"]);
    assert.equal(host.records.budget_profiles, undefined);
    await shell.apply();
    assert.equal(shell.dirty, false);
    assert.notEqual(shell.$("budget-profile").value, "");
    assert.equal(shell.$("budget-editor").disabled, true);
    await shell.click("preview");
    assert.match(shell.$("preview-content").textContent, /5\.00/);
    assert.match(shell.$("preview-content").textContent, /2\.05/);
    await shell.click("budget-revise");
    assert.equal(shell.$("budget-revision").value, "2");
    assert.equal(shell.$("budget-editor").disabled, false);
    assert.equal(shell.$("estimates").querySelectorAll("tbody tr").length, 2);
  } finally { shell.dom.window.close(); }
});

test("冻结预算同范围按项目稳定身份相减，缺金额和未匹配项目保持未知", () => {
  const edition = (version, scope, title, sales, cost) => ({
    selection: { from: "2026-12-01", to: "2026-12-31", asOf: "2026-12-23", dataVersion: version, projectId: scope },
    dataset: { template: "T06", metadata: [["month", "2026-12"], ["salesBasis", "manualEstimate"], ["taxBasis", "inclusive"], ["currency", "CNY"], ["displayUnit", "major"]],
      sections: [{ columns: T06_COLUMNS, rows: [{ cells: [null, null, null, title, sales, cost, null], sources: [{ entity: "projects", id: "project", digest: "guard-" + version }] }] }] },
  });
  const before = edition("a", "project", "旧项目名", { number: "99.99" }, null);
  const after = edition("b", "project", "新项目名", { number: "100.01" }, { number: "15.00" });
  assert.deepEqual(compareFrozenBudget(before, after), [
    ["新项目名", {number:"99.99"}, {number:"100.01"}, {number:"0.02"}, null, {number:"15.00"}, "未知"],
  ]);
  assert.throws(() => compareFrozenBudget(before, edition("b", "another-project", "新项目名", null, null)), /相同期间、业务范围/);
});

test("刷新报表时不将移属的包件回退成全部，也不让已失效的项目和合同扩大范围", async t => {
  const host = store();
  host.records.packages.push(row("package-b", { code: "同项目其他包件", project: "project" }));
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "periodSales", "42000", "package-b");
  await change("project", "project");
  await change("package", "package");
  host.records.packages[0].values.project = "another";
  await click("refresh");
  assert.equal($("package").value, "package");
  assert.equal($("package").getAttribute("aria-invalid"), "true");
  assert.equal($("scope-warning").hidden, false);
  host.reads.length = 0;
  await click("preview");
  assert.equal($("preview-panel").hidden, true);
  assert.deepEqual(host.reads, [], "包件失效时不得默认按全部包件读取");
  await change("package", "");
  await click("preview");
  assert.match($("preview-content").textContent, /420\.00/);
  await change("agreement", "agreement");
  host.records.projects = [];
  host.records.agreements = [];
  await click("refresh");
  assert.equal($("preview-panel").hidden, true);
  assert.equal($("project").value, "project");
  assert.equal($("agreement").value, "agreement");
  await change("project", "");
  assert.equal($("preview").disabled, true);
  await change("agreement", "");
  assert.equal($("preview").disabled, false);
});

test("报表保留失效的特定计划版本、地址和申请，校验只针对当前模板", async t => {
  const host = store();
  host.records.delivery_series = [row("d", { package: "package", code: "系列" })];
  host.records.delivery_plan_versions = [row("v", { series: "d", version: 1, confirmed: "1" })];
  host.records.invoice_requests = [row("r", { request_no: "申请甲" })];
  host.records.standard_terms = [row("s", { package: "package", note: "合成质保依据" })];
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  await change("package", "package");
  await change("request", "r");
  await change("template", "T05");
  await change("warranty-package", "standard/s");
  await change("template", "T04");
  await change("plan", "v");
  await change("address", "address");
  host.records.delivery_plan_versions = [];
  host.records.addresses = [];
  host.records.invoice_requests = [];
  host.records.standard_terms = [];
  await click("refresh");
  assert.equal($("plan").value, "v");
  assert.equal($("address").value, "address");
  await change("plan", "");
  assert.equal($("preview").disabled, true);
  await change("template", "T03");
  assert.equal($("preview").disabled, false, "地址仅适用于 T04");
  for (const [code, key, id] of [["T01", "request", "r"], ["T05", "warranty-package", "standard/s"], ["T04", "address", "address"]]) {
    await change("template", code);
    assert.equal($(key).value, id);
    assert.equal($("preview").disabled, true);
    await change(key, "");
    assert.equal($("preview").disabled, false);
  }
});

test("多选发货单刷新时不静默丢掉其中一张，重选后才按剩余单据预览", async t => {
  const host = store(noteFacts());
  host.records.delivery_documents.push(row("missing", { document_no: "第二张合成单", phase: "delivery_confirmed" }));
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  await change("template", "T02");
  await change("delivery-kind", "actual");
  const documents = $("delivery-documents");
  for (const option of documents.options) option.selected = true;
  host.records.delivery_documents.pop();
  await click("refresh");
  assert.deepEqual([...documents.selectedOptions].map(option => option.value), ["note", "missing"]);
  assert.equal($("preview").disabled, true);
  await change("delivery-documents", "note");
  assert.equal($("preview").disabled, false);
  assert.deepEqual([...documents.options].map(option => option.value), ["note"]);
  await change("delivery-kind", "instruction");
  assert.equal(documents.selectedOptions.length, 0);
  assert.equal($("scope-warning").hidden, true);
});

test("切入质保模板才挂载范围内的约定，临时切出保留选择，失效时展开重选", async t => {
  const host = store();
  host.records.packages.push(row("b", { code: "乙包件", project: "project" }));
  host.records.standard_terms = [row("a", { package: "package", note: "合成普通约定" })];
  host.records.special_terms = [row("b", { package: "b", note: "合成特殊约定" })];
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  assert.equal($("warranty").childElementCount, 0);
  await change("template", "T05");
  assert.equal($("warranty").childElementCount, 2);
  assert.deepEqual([...$("warranty-b").options].map(o => o.value), ["", "special/b"]);
  await change("warranty-b", "special/b");
  await change("package", "package");
  assert.equal($("warranty-b"), null);
  await change("package", "");
  assert.equal($("warranty-b").value, "special/b");
  await change("template", "T01");
  assert.equal($("warranty").childElementCount, 0);
  host.records.special_terms = [];
  await click("refresh");
  assert.equal($("preview").disabled, false);
  await change("template", "T05");
  assert.equal($("warranty").closest("details").open, true);
  assert.equal($("warranty-b").value, "special/b");
  assert.equal($("preview").disabled, true);
});

test("期间成本不把临时隐藏的物料写为预计范围", async t => {
  const shell = await mount(store());
  t.after(() => shell.dom.window.close());
  const { change, click } = shell;
  await budgetDraft(shell, "manualEstimate");
  await change("estimate-project", "project");
  await change("estimate-package", "package");
  await change("estimate-material", "mat_a");
  await change("estimate-kind", "periodCost");
  await change("estimate-amount", "500");
  await change("estimate-basis", "整包成本");
  await click("estimate-add");
  await click("budget-save");
  const entry = shell.pending.operations[1].values;
  assert.deepEqual([entry.kind, entry.package, entry.material], ["periodCost", "package", null]);
});

test("计划清单地址只列所选包件客户，换合同清理显式选择", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.change("template", "T04");
    await shell.change("package", "package");
    assert.deepEqual([...shell.$("address").options].map(option => option.value), ["", "address"]);
    await shell.change("address", "address");
    await shell.change("agreement", "agreement");
    assert.equal(shell.$("address").value, "");
  } finally { shell.dom.window.close(); }
});
function planChoicesFixture() {
  const data = budgetFixture();
  for (const key of ["delivery", "invoice"]) {
    const series = key === "delivery" ? "s1" : "invoice";
    const version = key === "delivery" ? "plv_1" : "invoice-v1";
    data[key + "_series"] = [row(series, { package: "package", code: key, current_version: version })];
    data[key + "_plan_versions"] = [row(version, { series, version: 1, confirmed: "1" })];
  }
  return data;
}

for (const direction of ["delivery", "invoice"]) test(direction + " 合同跨期绑定按预算截至日选版，预览前再次核对绑定", async t => {
  const data = planChoicesFixture();
  data.packages.push(row("next", { code: "二月包件", project: "project" }));
  data.package_agreement_bindings.push(row("later", { package: "next", agreement: "agreement", state: "bound", bound_date: "2026-02-01" }));
  data[direction + "_series"].push(row("second", { package: "next", current_version: "next-v", code: "二月系列" }));
  data[direction + "_plan_versions"].push(row("next-v", { series: "second", version: 1, confirmed: "1" }));
  const host = store(data);
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  const id = data[direction + "_plan_versions"][0].id;
  const versions = () => [...$("plan").options].map(option => option.value);
  await budgetDraft(shell, direction + "Forecast");
  await change("agreement", "agreement");
  assert.equal($("package").value, "");
  assert.deepEqual(versions(), ["", id], "一月底不能使用二月才绑定的包件版本");
  await change("budget-cutoff", "2026-02-01");
  assert.deepEqual(versions(), ["", id, "next-v"], "绑定当天纳入范围");
  await change("plan", "next-v");
  await change("budget-cutoff", "2026-01-31");
  assert.equal($("plan").value, "next-v");
  assert.equal($("preview").disabled, true);
  await change("plan", id);
  assert.equal($("preview").disabled, false);
  host.records.package_agreement_bindings[0].values.bound_date = "2026-02-02";
  await click("preview");
  assert.equal($("preview-panel").hidden, true);
  assert.match($("feedback").textContent, /计划版本.*刷新/);
  assert.equal($("plan").value, id);
  if (direction === "delivery") {
    await change("template", "T03");
    await change("as-of", "2026-02-01");
    assert.deepEqual(versions(), ["", id, "next-v"]);
    await change("as-of", "2026-01-31");
    assert.deepEqual(versions(), ["", id]);
  }
});

test("预算草稿刷新时同步行与操作的最新名称，同时继续编辑原行", async t => {
  const host = store();
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, click, change } = shell;
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "unitCost", "12.5");
  $("estimates").querySelector("tbody button").click();
  await change("estimate-amount", "13.75");
  await change("estimate-basis", "核准后的成本");
  host.records.projects[0].values.name = "北区";
  host.records.packages[0].values.name = "二期";
  host.records.materials[0].values.name = "支架";
  await click("refresh");
  const expected = ["北区", "二期", "支架"];
  for (const [index, key] of ["project", "package", "material"].entries())
    assert.ok($("estimate-" + key).selectedOptions[0].textContent.includes(expected[index]));
  const row = $("estimates").querySelector("tbody tr");
  assert.match(row.textContent, /北区.*二期.*支架.*12\.5/);
  const buttons = [...row.querySelectorAll("button")];
  assert.equal(buttons.length, 2);
  for (const button of buttons) assert.match(button.getAttribute("aria-label"), /北区.*二期.*支架/);
  assert.equal($("estimate-amount").value, "13.75");
  assert.equal($("estimate-basis").value, "核准后的成本");
  await click("estimate-add");
  assert.equal($("estimates").querySelectorAll("tbody tr").length, 1);
  await click("budget-save");
  const entry = shell.pending.operations[1].values;
  assert.deepEqual([entry.project, entry.package, entry.material, entry.unit_cost, entry.basis],
    ["project", "package", "mat_a", "13.75", "核准后的成本"]);
});

test("预算目录核验失败不暴露部分候选，保留未存草稿，恢复后沿用输入", async t => {
  const host = store();
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "periodCost", "120");
  await change("estimate-amount", "432");
  host.records.projects[0].values.name = "北区项目";
  host.records.budget_profiles = [row("new", { label: "未经核验的版本" })];
  host.options.mismatch.add("budget_estimates");
  await click("refresh");
  assert.equal($("budget-profile").disabled, true);
  assert.doesNotMatch($("budget-profile").textContent, /未经核验/);
  assert.match($("estimate-project").selectedOptions[0].textContent, /北区项目/);
  assert.match($("estimates").textContent, /北区项目/);
  const controls = () => [...$("estimates").querySelectorAll("tbody button")];
  assert.equal(controls().length, 2);
  for (const button of controls()) button.click();
  assert.equal(shell.notices.length, 0, "目录不可用时不进入编辑或移除确认");
  assert.match($("estimates").textContent, /120/);
  assert.ok(controls().every(button => button.matches(":disabled")));
  host.records.projects[0].values.name = "北区一期";
  assert.equal($("budget-editor").hidden, false);
  assert.equal($("estimate-amount").value, "432");
  assert.equal($("budget-save").disabled, true);
  assert.equal($("preview").disabled, true);
  assert.equal(shell.dirty, true);
  host.options.mismatch.clear();
  await click("refresh");
  assert.equal($("budget-profile").disabled, false);
  assert.match($("budget-profile").textContent, /未经核验/);
  assert.match($("estimates").textContent, /北区一期/);
  assert.equal(controls().filter(button => !button.matches(":disabled")).length, 2);
  assert.equal($("estimate-amount").value, "432");
  assert.match($("estimates").textContent, /120/);
  await click("estimate-cancel");
  await click("budget-save");
  assert.equal(shell.pending.operations.length, 2);
});

test("预算已保存但版本回读失败，按原回执定位，重读后不再提交旧草稿", async t => {
  const host = store();
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { click, $ } = shell;
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "periodSales", "301");
  await click("budget-save");
  host.options.mismatch.add("budget_profiles");
  await shell.apply();
  const id = host.records.budget_profiles[0].id;
  assert.equal(shell.dirty, false);
  assert.equal($("budget-profile").value, id);
  assert.equal($("budget-save").disabled, true);
  assert.equal($("budget-revise").disabled, true);
  assert.match($("feedback").textContent, /已保存.*刷新/);
  host.options.mismatch.clear();
  await click("refresh");
  assert.equal($("budget-profile").value, id);
  assert.equal($("budget-editor").disabled, true);
  assert.equal($("budget-revise").disabled, false);
  assert.match($("estimates").textContent, /301/);
  assert.equal(host.records.budget_profiles.length, 1);
  assert.equal(shell.pending, undefined);
});

for (const source of ["budget_profiles", "report_editions"]) test("核验 " + source + " 时更换模型，不能发布前一绑定的公共目录", async t => {
  const host = store();
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, click } = shell;
  const original = shell.authority.api.data.query;
  host.records.projects.push(row("changed", { code: "旧绑定更新" }));
  shell.authority.api.data.query = async request => {
    if (request.collection === source) shell.authority.model = structuredClone(shell.authority.model);
    return original(request);
  };
  await click("refresh");
  assert.match($("feedback").textContent, /绑定已变化/);
  assert.equal($("filters").disabled, true);
  assert.doesNotMatch($("project").textContent, /旧绑定更新/);
  shell.authority.api.data.query = original;
  await click("refresh");
  assert.equal($("filters").disabled, false);
});

test("所选预算数据异常只阻断该预算，其他模板仍可重读新版本，修复后恢复原选", async t => {
  const host = store(planChoicesFixture());
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "periodSales", "1100");
  await click("budget-save");
  await shell.apply();
  const id = $("budget-profile").value;
  await change("template", "T03");
  host.records.budget_profiles[0].values.currency = "BAD";
  host.records.delivery_plan_versions.push(row("v2", { series: "s1", version: 2, confirmed: "1" }));
  await click("refresh");
  assert.deepEqual([...$("plan").options].map(o => o.value), ["", "plv_1", "v2"]);
  assert.equal($("preview").disabled, false);
  await change("template", "T06");
  assert.equal($("budget-profile").value, id);
  assert.equal($("budget-error").hidden, false);
  assert.match($("budget-error").textContent, /预算.*刷新/);
  assert.equal($("budget-editor").hidden, true);
  assert.equal($("estimates").hidden, true);
  assert.equal($("preview").disabled, true);
  assert.equal($("budget-revise").disabled, true);
  await change("project", "project");
  assert.equal($("preview").disabled, true);
  await change("template", "T03");
  assert.equal($("preview").disabled, false);
  host.records.budget_profiles[0].values.currency = "CNY";
  await click("refresh");
  await change("template", "T06");
  assert.equal($("budget-error").hidden, true);
  assert.equal($("budget-profile").value, id);
  assert.equal($("budget-editor").hidden, false);
  assert.equal($("budget-revise").disabled, false);
  assert.equal($("preview").disabled, false);
  assert.match($("estimates").textContent, /1100/);
});

test("交付与开票方向分别保留选版，临时换模板不能清除失效警告，手工预计不受无关计划阻断", async t => {
  const host = store(planChoicesFixture());
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  await budgetDraft(shell, "invoiceForecast");
  await change("plan", "invoice-v1");
  host.records.invoice_plan_versions = [];
  await click("refresh");
  assert.equal($("preview").disabled, true);
  await change("template", "T03");
  assert.equal($("preview").disabled, false);
  await change("plan", "plv_1");
  await change("template", "T06");
  assert.equal($("plan").value, "invoice-v1");
  assert.equal($("preview").disabled, true);
  await change("budget-basis", "deliveryForecast");
  assert.equal($("plan").value, "plv_1");
  host.records.delivery_plan_versions[0].values.confirmed = "0";
  await click("refresh");
  assert.equal($("preview").disabled, true);
  await change("budget-basis", "manualEstimate");
  assert.equal($("plan").closest("label").hidden, true);
  assert.equal($("scope-warning").hidden, true);
  assert.equal($("preview").disabled, false);
  host.reads.length = 0;
  await click("preview");
  assert.deepEqual(host.reads, BASE);
  assert.equal($("preview-panel").hidden, false, $("feedback").textContent);
  await change("template", "T04");
  assert.equal($("plan").value, "plv_1");
  assert.equal($("preview").disabled, true);
  await change("plan", "");
  assert.equal($("preview").disabled, false);
});

test("已保存预算方向在预览前改变，显式计划不能串用，刷新口径时保留用户所选期间", async t => {
  const host = store(planChoicesFixture());
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  await budgetDraft(shell, "deliveryForecast");
  await click("budget-save");
  await shell.apply();
  await change("period-start", "2026-01-03");
  await change("plan", "plv_1");
  host.records.budget_profiles[0].values.basis = "invoiceForecast";
  await click("preview");
  assert.equal($("preview-panel").hidden, true);
  assert.match($("feedback").textContent, /销售依据.*变化.*刷新/);
  assert.equal($("plan").value, "plv_1");
  await click("refresh");
  assert.equal($("budget-basis").value, "invoiceForecast");
  assert.equal($("period-start").value, "2026-01-03");
  assert.equal($("plan-label").textContent, "开票计划版本");
  assert.equal($("plan").value, "");
  await change("plan", "invoice-v1");
  await click("preview");
  assert.equal($("preview-panel").hidden, false, $("feedback").textContent);
  assert.equal(salesBasis(shell), "开票预测");
});

for (const direction of ["delivery", "invoice"]) test(direction + " 预览用已核验快照复核指定版本、确认状态、系列和包件", async t => {
  const initial = planChoicesFixture();
  const host = store(initial);
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { change, click, $ } = shell;
  await budgetDraft(shell, direction + "Forecast");
  await change("project", "project");
  const versions = direction + "_plan_versions", series = direction + "_series";
  const id = initial[versions][0].id;
  await change("plan", id);
  for (const mutate of [
    data => { data[versions] = []; },
    data => { data[versions][0].values.confirmed = "0"; },
    data => { data[series][0].values.package = "other"; },
    data => { data[versions][0].values.series = "other"; },
    data => { data[versions][0].digest = "guard-changed"; },
    data => { data.packages[0].values.project = "other"; },
  ]) {
    Object.assign(host.records, structuredClone(initial));
    mutate(host.records);
    await click("preview");
    assert.equal($("preview-panel").hidden, true);
    assert.equal($("generate").disabled, true);
    assert.match($("feedback").textContent, /计划版本.*刷新/, mutate.toString());
    assert.equal($("plan").value, id);
  }
  Object.assign(host.records, structuredClone(initial));
  await click("preview");
  assert.equal($("preview-panel").hidden, false, $("feedback").textContent);
});

test("预算销售依据切换时只提供对应方向的已确认计划版本", async () => {
  const data = fixture();
  for (const key of ["delivery", "invoice"]) {
    data[key + "_series"] = [row(key, { package:"package", code:key })];
    data[key + "_plan_versions"] = [row(key + "-v1", {series:key, version:1, confirmed:"1"})];
  }
  const shell = await mount(store(data));
  try {
    await shell.change("template", "T03");
    await shell.change("plan", "delivery-v1");
    await shell.change("template", "T06");
    await shell.change("budget-basis", "invoiceForecast");
    assert.equal(shell.$("plan-label").textContent, "开票计划版本");
    assert.deepEqual([...shell.$("plan").options].map(option => option.value), ["", "invoice-v1"]);
    assert.equal(shell.$("plan").value, "");
    await shell.change("plan", "invoice-v1");
    await shell.change("template", "T01");
    await shell.change("template", "T06");
    assert.equal(shell.$("plan").value, "invoice-v1", "不使用计划版本的模板不会重置原本选择");
  } finally {shell.dom.window.close();}
});

// —— T06 来源裁剪：按真实口径只读实际使用的来源（宿主约 1s/请求，原 33 表无条件读取会超时）——
const BASE = ["projects", "parties", "packages", "package_agreement_bindings"];
const DELIVERY = ["delivery_documents", "delivery_lines", "delivery_sources", "delivery_series", "delivery_plan_versions", "delivery_plan_logical_items", "delivery_plan_items", "obligations"];
const DELIVERY_COUNT = [...DELIVERY, "materials"];
const INVOICE = ["invoice_requests", "invoice_request_lines", "invoice_request_sources", "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments",
  "invoice_series", "invoice_plan_versions", "invoice_plan_logical_items", "invoice_plan_items", "obligations", "delivery_documents", "delivery_lines"];
/** 面板取数用：默认项目级（package=null）；包级预计传 packageId。 */
const estimateKind = (kind, month = "2026-01", packageId = null) => ({ kind, month, package: packageId });
const budgetLine = (doc, order, quantity, net, extra = {}) => row(`l_${doc}_${order}`, { document: doc, order, package: "package", project: "project", material: "mat_a", unit: "件",
  purpose: "normal", quantity, price_version: null, price_note: null, unit_price: net === null ? null : "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0",
  net_amount: net, tax_amount: net === null ? null : "0", gross_amount: net, original_line: null, ...extra });
const budgetSource = (owner, order, quantity, net, extra = {}) => row(`s_${owner}`, { owner_line: owner, order, obligation: "obl_o", plan_item: "pli_1", column_batch: null,
  instruction_source: null, transferred_from: null, quantity, net_amount: net, tax_amount: net === null ? null : "0", gross_amount: net, ...extra });
const budgetDocument = (key, phase, no, date) => row(key, { phase, document_no: no, date, agreement: "agreement", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: 0 });
/** 与 report-budget 测试同构：义务 15 件 = 计划 10（1 月）+ 5 未下达；开放指令 INS-1 10 件 @10.2215；开票实体为空表。 */
function budgetFixture() {
  const data = { ...Object.fromEntries(invoiceReadEntities.map(entity => [entity, []])), ...fixture() };
  return Object.assign(data, {
    parties: [row("customer", { code: "C", name: "合成客户", kind: "customer" })],
    projects: [row("project", { code: "A", name: "合成项目", customer: "customer", category: "标准" })],
    obligations: [row("obl_o", { package: "package", material: "mat_a", quantity: "15", unit: "件", source_key: "S1" })],
    delivery_series: [row("s1", { package: "package", current_version: "plv_1" })],
    delivery_plan_versions: [row("plv_1", { series: "s1", version: 1 })],
    delivery_plan_logical_items: [row("lg1", { series: "s1", obligation: "obl_o" })],
    delivery_plan_items: [row("pli_1", { plan_version: "plv_1", logical_item: "lg1", obligation: "obl_o", share: 1, quantity: "10", plan_date: "2026-01-31" }),
      row("pli_2", { plan_version: "plv_1", logical_item: "lg1", obligation: "obl_o", share: 1, quantity: "5", plan_date: "2026-01-31" })],
    delivery_documents: [budgetDocument("ins", "instruction_open", "INS-1", "2026-01-05")],
    delivery_lines: [budgetLine("ins", 1, "10", "10222")],
    delivery_sources: [budgetSource("l_ins_1", 1, "10", "10222")],
  });
}
/** 与 invoice-writes 测试同款的内存应用器：只检验序列化往返，不是宿主实现。 */
function applyWrite(data, write) {
  const next = structuredClone(data), newIds = {}; let n = Object.values(data).flat().length;
  for (const op of write.plan.operations) if (op.kind === "create") (newIds[op.entity] ??= {})[op.tempId] = "record_" + (++n);
  const decode = value => value && typeof value === "object" && !Array.isArray(value) && "tempId" in value ? newIds[value.entity][value.tempId] : value;
  for (const op of write.plan.operations) {
    if (op.kind === "create") next[op.entity].push(row(newIds[op.entity][op.tempId], Object.fromEntries(Object.entries(op.values).map(([k, v]) => [k, decode(v)]))));
    if (op.kind === "update") Object.assign(next[op.entity].find(item => item.id === op.recordId).values, Object.fromEntries(Object.entries(op.values).map(([k, v]) => [k, decode(v)])));
  }
  return next;
}
/** 已确认蓝字申请 10 件 @10000：默认来源为商业义务；shareKind="delivery" 时来源为合成发货单 DLV 的交付行（申请来源读投影需要 delivery_documents / delivery_lines）。 */
function withRequest(data, shareKind = "obligation") {
  let sourceData = data;
  if (shareKind === "delivery") {
    sourceData = structuredClone(data);
    sourceData.delivery_documents.push(budgetDocument("dlv", "delivery_confirmed", "DLV", "2026-01-10"));
    sourceData.delivery_lines.push(budgetLine("dlv", 1, "4", "4089"));
    sourceData.delivery_sources.push(budgetSource("l_dlv_1", 1, "4", "4089", { plan_item: null }));
  }
  const facts = invoiceFactsFromRows(sourceData);
  const input = { id: "req_new", direction: "blue", requestNo: "REQ", date: "2026-01-01", currency: "CNY", agreementId: invoiceIds.agreement("agreement"), status: "confirmed",
    lines: [{ id: invoiceIds.requestLine("new"), order: 1, basis: "quantity", quantity: "10", expectedNetAmount: "10000", expectedTaxAmount: "0", expectedGrossAmount: "10000", currency: "CNY",
      materialId: invoiceIds.material("mat_a"), customerMaterialCode: "C-A", materialName: "物料", materialUnit: "件", priceSnapshot: { taxBasis: "exclusive", unitPrice: "10", inclusiveUnitPrice: null, taxRate: "0" } }] };
  const document = facts.documents.find(item => item.kind === "delivery");
  const share = shareKind === "delivery"
    ? { id: "rs_one", source: { kind: "delivery", documentId: document.documentId, lineId: document.lineIds[0] }, quantity: "10", projectId: invoiceIds.project("project"), packageId: invoiceIds.package("package"), agreementId: invoiceIds.agreement("agreement") }
    : { id: "rs_one", source: { kind: "obligation", obligationId: invoiceIds.obligation("obl_o") }, quantity: "10" };
  return applyWrite(sourceData, saveInvoiceRequest(sourceData, facts, input, [{ requestId: input.id, lineId: input.lines[0].id, shares: [share] }]));
}
const budgetConfig = (basis, extra = {}) => ({ id: "draft", state: "draft", digest: "guard-draft", versionKey: "1", label: "合成预计", basis, taxBasis: "exclusive", currency: "CNY", displayUnit: "major", month: "2026-01", cutoff: "2026-01-31", ...extra });
const selectionOf = () => ({ from: "2026-01-01", to: "2026-01-31", asOf: "2026-01-31", dataVersion: "dv1" });
async function budgetDraft(shell, basis) {
  await shell.change("template", "T06");
  for (const [field, value] of [["label", "合成预计"], ["revision", "1"], ["basis", basis], ["tax", "exclusive"], ["currency", "CNY"], ["unit", "major"], ["month", "2026-01"], ["cutoff", "2026-01-31"]])
    await shell.change("budget-" + field, value);
}
async function addEstimate(shell, kind, amount, pkg = null, basis = "从空白构造的合成依据") {
  await shell.change("estimate-kind", kind);
  await shell.change("estimate-project", "project");
  if (kind === "unitCost") { await shell.change("estimate-package", "package"); await shell.change("estimate-material", "mat_a"); }
  else if (pkg) await shell.change("estimate-package", pkg);
  await shell.change("estimate-amount", amount);
  await shell.change("estimate-basis", basis);
  await shell.click("estimate-add");
}
const previewMetadata = (shell, label) => [...shell.$("preview-content").querySelectorAll("dt")]
  .find(node => node.textContent === label)?.nextElementSibling.textContent;
const salesBasis = shell => previewMetadata(shell, "销售依据");
const firstRow = report => report.sections[0].rows[0].cells.slice(4, 6).map(cell => cell?.number ?? null);

test("T06 读取集合按口径与预计种类决定：无依据与手工期间预计只读基础来源，unitCost/交付预测读交付链，开票预测读含交付单据行的开票链", () => {
  assert.deepEqual(budgetSourceEntities({ basis: null, month: "2026-01" }, []), BASE);
  assert.deepEqual(budgetSourceEntities({ basis: "manualEstimate", month: "2026-01" }, [estimateKind("periodSales"), estimateKind("periodCost")]), BASE);
  assert.deepEqual(budgetSourceEntities({ basis: "manualEstimate", month: "2026-01" }, [estimateKind("unitCost")]), [...BASE, ...DELIVERY_COUNT]);
  // 其他月份的 unitCost 或未定月份的草稿不触发本月计数链
  assert.deepEqual(budgetSourceEntities({ basis: "manualEstimate", month: "2026-02" }, [estimateKind("unitCost")]), BASE);
  assert.deepEqual(budgetSourceEntities({ basis: null, month: null }, [estimateKind("unitCost")]), BASE);
  assert.deepEqual(budgetSourceEntities({ basis: "deliveryForecast", month: "2026-01" }, []), [...BASE, ...DELIVERY]);
  assert.deepEqual(budgetSourceEntities({ basis: "invoiceForecast", month: "2026-01" }, []), [...BASE, ...INVOICE]);
  // 两条链共用 obligations / 交付单据行，只读一次
  assert.deepEqual(budgetSourceEntities({ basis: "invoiceForecast", month: "2026-01" }, [estimateKind("unitCost")]), [...new Set([...BASE, ...DELIVERY_COUNT, ...INVOICE])]);
  // F1 变体：包级 periodCost 需要计数链做覆盖检查（取数时选择范围未知，不能假定恰为已覆盖的单包）；项目级 periodCost 仍是快路径；其他月份不触发
  const pkgCost = estimateKind("periodCost", "2026-01", "package");
  assert.deepEqual(budgetSourceEntities({ basis: "manualEstimate", month: "2026-01" }, [estimateKind("periodSales"), pkgCost]), [...BASE, ...DELIVERY_COUNT]);
  assert.deepEqual(budgetSourceEntities({ basis: "invoiceForecast", month: "2026-01" }, [pkgCost]), [...new Set([...BASE, ...DELIVERY_COUNT, ...INVOICE])]);
  assert.deepEqual(budgetSourceEntities({ basis: "manualEstimate", month: "2026-02" }, [pkgCost]), BASE);
  assert.deepEqual(budgetSourceEntities({ basis: null, month: null }, [pkgCost]), BASE);
});

test("T06 预览开始即显示读取状态；无依据草稿与手工期间预计不读交付/开票链，金额仍按期间预计生成", async () => {
  const host = store(budgetFixture());
  const shell = await mount(host);
  try {
    await budgetDraft(shell, "");
    await shell.change("budget-cutoff", "");
    host.reads.length = 0;
    let release;
    host.options.hold = new Promise(resolve => { release = resolve; });
    const pending = shell.fire("preview");
    assert.equal(shell.$("feedback").textContent, "正在读取报表来源…");
    assert.equal(shell.$("feedback").getAttribute("role"), "status");
    release(); await pending; host.options.hold = null;
    assert.match(shell.$("feedback").textContent, /预览已更新/);
    assert.deepEqual(host.reads, BASE);
    assert.match(shell.$("preview-content").textContent, /会话草稿/);
    assert.equal(previewMetadata(shell, "配置截止日"), "待确认");
    assert.equal(previewMetadata(shell, "选择截止日"), shell.$("as-of").value);
    assert.equal(previewMetadata(shell, "计算采用日"), shell.$("as-of").value);
    assert.equal(previewMetadata(shell, "预算配置保存状态"), "未保存");

    await shell.change("budget-cutoff", "2026-01-31");
    await shell.change("budget-basis", "manualEstimate");
    await addEstimate(shell, "periodSales", "10000");
    await addEstimate(shell, "periodCost", "5000");
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, BASE);
    assert.equal(salesBasis(shell), "期间销售预计");
    assert.match(shell.$("preview-content").textContent, /100\.00/);
    assert.match(shell.$("preview-content").textContent, /50\.00/);
  } finally { shell.dom.window.close(); }
});

test("T06 unitCost 同格计数读交付链并计入计划未下达量；交付预测依据读交付链；每个来源只读一次", async () => {
  const host = store(budgetFixture());
  const shell = await mount(host);
  try {
    await budgetDraft(shell, "manualEstimate");
    await addEstimate(shell, "unitCost", "2.5");
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, [...BASE, ...DELIVERY_COUNT]);
    // 计数 15 = 开放剩余 10 + 未下达 5 → 2.5 × 15 × 100 = 37.50（漏读计划实体则漏计未下达 5）
    assert.match(shell.$("preview-content").textContent, /37\.50/);
    await shell.change("budget-basis", "deliveryForecast");
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, [...BASE, ...DELIVERY_COUNT]);
    assert.equal(salesBasis(shell), "交付预测");
    // 102.22 开放剩余 + 51.11 未下达
    assert.match(shell.$("preview-content").textContent, /153\.33/);
    assert.match(shell.$("preview-content").textContent, /37\.50/);
  } finally { shell.dom.window.close(); }
});

test("物料级期间销售仅在本月且命中范围时为核对表读取物料标签", async () => {
  const facts = budgetFixture();
  facts.packages.push(row("other", { code: "其它包件", project: "project" }));
  const host = store(facts);
  const shell = await mount(host);
  try {
    await budgetDraft(shell, "manualEstimate");
    for (const [field, value] of [["kind", "periodSales"], ["project", "project"], ["package", "package"],
      ["material", "mat_a"], ["amount", "32110"], ["basis", "材料销售调整依据"]]) await shell.change("estimate-" + field, value);
    await shell.click("estimate-add");
    await shell.click("budget-save");
    await shell.apply();
    const savedSources = ["budget_profiles", "budget_estimates", ...BASE];
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, [...savedSources, "materials"]);
    const audit = shell.$("preview-content").querySelector('[aria-label="预算核对"]');
    const sale = [...audit.querySelectorAll("tbody tr")].find(item => item.cells[1].textContent.startsWith("人工期间销售"));
    assert.match(sale.cells[0].textContent, /包件 合成包件.*物料 合成物料 · 零件（mat_a）/);
    assert.equal(sale.cells[6].textContent, "321.10");

    await shell.change("package", "other");
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, savedSources);
    assert.match(shell.$("preview-content").textContent, /包件 其它包件.*所选范围无人工期间销售/);
    assert.doesNotMatch(shell.$("preview-content").textContent, /材料销售调整依据/);

    await shell.change("package", "");
    host.records.budget_estimates.find(item => item.values.kind === "periodSales").values.month = "2026-02";
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, savedSources);
    assert.doesNotMatch(shell.$("preview-content").textContent, /材料销售调整依据/);
  } finally { shell.dom.window.close(); }
});

test("T06 核对预览与冷读冻结明细一致，签发报价和来源不会被新名称替换", async () => {
  const host = store(budgetFixture());
  const shell = await mount(host);
  const quote = '+合成报价' + "材料范围和计量依据📦".repeat(32) + "核对末尾";
  const evidence = pane => pane.$("preview-content").querySelector('[aria-label="预算核对"]');
  try {
    await budgetDraft(shell, "manualEstimate");
    await addEstimate(shell, "periodSales", "32110", null, "合成已签调整");
    await addEstimate(shell, "unitCost", "2.50", null, quote);
    await shell.click("budget-save");
    await shell.apply();
    await shell.click("preview");
    const audit = evidence(shell);
    assert.ok(audit);
    const lines = [...audit.querySelectorAll("tbody tr")];
    const shownUnit = lines.find(item => item.cells[1].textContent.startsWith("单价材料成本"));
    assert.match(shownUnit.cells[0].textContent, /包件 合成包件.*物料 合成物料 · 零件/);
    assert.deepEqual([...shownUnit.cells].slice(2, 7).map(cell => cell.textContent), ["合计 15 件", "件", "2.50", "—", "37.50"]);
    assert.ok(shownUnit.cells[4].hasAttribute("data-number"));
    assert.ok(shownUnit.cells[6].hasAttribute("data-number"));
    const quoteLines = lines.slice(1).filter(item => item.cells[1].textContent === "续上行" || item === shownUnit);
    assert.equal(quoteLines.map(item => item.cells[8].textContent).join(""), quote);
    assert.ok(audit.textContent.includes("合成已签调整"));
    const open = lines.find(item => item.cells[1].textContent === "开放指令剩余");
    assert.equal(open.cells[2].textContent, "10");
    assert.match(open.cells[7].textContent, /INS-1 第 1 行/);
    assert.match(open.lastElementChild.textContent, /delivery_sources \/ s_l_ins_1 · guard-s_l_ins_1/);
    assert.match(audit.textContent, /未下达计划5件/);

    await shell.click("generate");
    await shell.click("freeze");
    assert.equal(shell.pending.operations[0].values.template_version, "T06.2");
    await shell.apply();
    const issued = shell.$("edition").value;
    host.records.materials[0].values.name = "新主档名称";
    host.records.delivery_documents[0].values.document_no = "新单据显示";
    host.records.budget_estimates[1].values.basis = "后来修订的报价";
    const cold = await mount(host);
    try {
      await cold.change("edition", issued);
      host.reads.length = 0;
      await cold.click("view-edition");
      assert.deepEqual(host.reads, ["report_editions", "report_parts"]);
      assert.equal(evidence(cold).textContent, audit.textContent);
      assert.match(cold.$("preview-content").textContent, /冻结数据/);
    } finally { cold.dom.window.close(); }
  } finally { shell.dom.window.close(); }
});

test("T06 已保存单价预算预览可定位混合计量，生成草稿后不能冻结", async () => {
  const data = budgetFixture();
  data.materials[0].values.unit = "箱";
  data.delivery_documents.push(budgetDocument("manual-dlv", "delivery_confirmed", "DLV-2", "2026-01-20"));
  data.delivery_lines.push(budgetLine("manual-dlv", 1, "2", "2044", { unit: "箱" }));
  const host = store(data);
  const shell = await mount(host);
  try {
    await budgetDraft(shell, "manualEstimate");
    await addEstimate(shell, "periodSales", "32110");
    await addEstimate(shell, "unitCost", "2.50");
    await shell.click("budget-save");
    await shell.apply();
    assert.notEqual(shell.$("budget-profile").value, "");

    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, ["budget_profiles", "budget_estimates", ...BASE, ...DELIVERY_COUNT]);
    const preview = shell.$("preview-content");
    assert.match(preview.textContent, /缺项草稿/);
    assert.match(preview.textContent, /项目 A · 合成项目.*包件 合成包件.*物料 合成物料 · 零件/);
    assert.match(preview.textContent, /2 箱、15 件/);
    assert.match(preview.textContent, /请核对原交付行与义务单位/);
    const project = [...preview.querySelectorAll("tbody tr")].find(item => item.cells[3]?.textContent === "A 合成项目");
    assert.deepEqual([...project.cells].slice(4, 6).map(cell => cell.textContent), ["321.10", "—"]);
    assert.match(preview.textContent, /delivery_lines \/ l_manual-dlv_1 · guard-l_manual-dlv_1/);
    await shell.click("generate");
    assert.match(shell.$("file-state").textContent, /已生成 XLSX 草稿/);
    assert.equal(shell.$("freeze").disabled, true);
    assert.equal(host.records.report_editions, undefined);
  } finally { shell.dom.window.close(); }
});

test("T06 包级 periodCost 读交付计数链做覆盖检查：单包已覆盖时成本照常、无缺项；取数与报表范围判定同口径", async () => {
  const host = store(budgetFixture());
  const shell = await mount(host);
  try {
    await budgetDraft(shell, "manualEstimate");
    await addEstimate(shell, "periodSales", "10000");
    await addEstimate(shell, "periodCost", "5000", "package");
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, [...BASE, ...DELIVERY_COUNT]);
    assert.equal(salesBasis(shell), "期间销售预计");
    // 唯一包件已被包级 periodCost 覆盖：成本照常，覆盖检查不报缺项；漏读交付事实表则报表会拒绝而非静默当 0
    assert.match(shell.$("preview-content").textContent, /100\.00/);
    assert.match(shell.$("preview-content").textContent, /50\.00/);
    assert.doesNotMatch(shell.$("preview-content").textContent, /cost_scope_uncovered|entities_missing/);
  } finally { shell.dom.window.close(); }
});

test("T06 开票预测读开票链；申请来源为交付行时交付单据/行是读投影必需依赖，裁剪后预览与完整读取结果一致", async () => {
  const data = withRequest(budgetFixture(), "delivery");
  // 直接证据：缺交付行或交付单据时 invoiceFactsFromRows 拒绝，开票链不能省略这两表
  assert.throws(() => invoiceFactsFromRows({ ...data, delivery_lines: undefined }), /delivery_lines/);
  assert.throws(() => invoiceFactsFromRows({ ...data, delivery_documents: undefined }), /单据不存在/);
  const host = store(data);
  const shell = await mount(host);
  try {
    await budgetDraft(shell, "invoiceForecast");
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, [...BASE, ...INVOICE]);
    assert.equal(salesBasis(shell), "开票预测");
    assert.doesNotMatch(shell.$("preview-content").textContent, /entities_missing/);
    const [sales, cost] = firstRow(buildBudgetReport(host.records, selectionOf(), budgetConfig("invoiceForecast"), []));
    assert.equal(sales, "100.00");
    assert.match(shell.$("preview-content").textContent, /100\.00/);
    assert.equal(cost, null);
  } finally { shell.dom.window.close(); }
});

test("T06 已保存版本按经版本复核的快照决定来源而非面板缓存：宿主口径变化随之读链，版本被删报错，阶段间来源变化拒绝", async () => {
  const host = store(budgetFixture());
  const shell = await mount(host);
  try {
    await budgetDraft(shell, "manualEstimate");
    await addEstimate(shell, "periodSales", "10000");
    await addEstimate(shell, "periodCost", "5000");
    await shell.click("budget-save");
    await shell.apply();
    assert.notEqual(shell.$("budget-profile").value, "");
    host.reads.length = 0;
    await shell.click("preview");
    // 已保存版本：先读 budget_profiles / budget_estimates，按其口径只补基础来源
    assert.deepEqual(host.reads, ["budget_profiles", "budget_estimates", ...BASE]);
    for (const label of ["配置截止日", "选择截止日", "计算采用日"]) assert.equal(previewMetadata(shell, label), "2026-01-31");
    assert.equal(previewMetadata(shell, "预算配置保存状态"), "已保存");
    assert.match(shell.$("preview-content").textContent, /100\.00/);
    // 面板缓存仍是期间预计；宿主中版本口径已改为交付预测 → 读取集合跟随经版本复核的快照
    host.records.budget_profiles[0].values.basis = "deliveryForecast";
    host.reads.length = 0;
    await shell.click("preview");
    assert.deepEqual(host.reads, ["budget_profiles", "budget_estimates", ...BASE, ...DELIVERY]);
    assert.equal(salesBasis(shell), "交付预测");
    // 第一阶段读过的 budget_estimates 在补读期间变化：最终核对覆盖全部阶段，拒绝陈旧快照
    host.options.mismatch.add("budget_estimates");
    host.reads.length = 0;
    await shell.click("preview");
    assert.match(shell.$("feedback").textContent, /读取期间来源已变化/);
    host.options.mismatch.clear();
    // 所选版本已不存在：不回退到面板缓存
    host.records.budget_profiles = [];
    await shell.click("preview");
    assert.match(shell.$("feedback").textContent, /所选预算版本已无法读取/);
    const selected = shell.$("budget-profile").value;
    await shell.click("refresh");
    assert.equal(shell.$("budget-profile").value, selected);
    assert.match(shell.$("budget-profile").selectedOptions[0].textContent, /失效/);
    assert.equal(shell.$("budget-revise").disabled, true);
    await shell.change("budget-profile", "");
    assert.equal(shell.$("budget-profile").hasAttribute("aria-invalid"), false);
    assert.equal(shell.$("budget-editor").disabled, false);
  } finally { shell.dom.window.close(); }
});

function directBudgetSource(data, pkg = "package", sourceKey = "SYN-SOURCE", draft = "") {
  const plan = confirmSource(data, pkg, { sourceKey, material: "mat_a", quantity: "15", draft,
    currency: "CNY", price: "", note: draft ? "" : "合成直接依据" });
  const operation = plan.operations[0];
  assert.equal(operation.entity, "obligations");
  assert.equal(operation.values.confirmed, "1");
  assert.equal(operation.values.draft_source, draft || null);
  return row(sourceKey, operation.values);
}

function budgetMaterials(shell) {
  return [...shell.$("estimate-material").options].filter(option => option.value && !option.disabled);
}

async function chooseBudgetPackage(shell, kind = "periodSales", pkg = "package") {
  await shell.change("estimate-kind", kind);
  await shell.change("estimate-project", "project");
  await shell.change("estimate-package", pkg);
}

for (const [example, expected] of [
  ["仅确认", "确认义务"], ["仅草稿", "包件物料草稿"], ["确认与草稿并存", "包件物料草稿、确认义务"],
  ["未确认", null], ["其他包件", null], ["无来源", null],
]) test("T06 预算物料候选六场景 · " + example, async t => {
  const data = budgetFixture();
  data.materials[0].values.unit = "件";
  const withDraft = ["仅草稿", "确认与草稿并存"].includes(example);
  if (!withDraft) data.package_materials = [];
  data.obligations = [];
  data.packages.push(row("other_pkg", { project: "project", code: "合成包件" }));
  if (expected?.includes("确认") || example === "未确认" || example === "其他包件") {
    const source = directBudgetSource(data, example === "其他包件" ? "other_pkg" : "package");
    data.obligations.push(source);
    if (example === "未确认") source.values.confirmed = "0";
    if (withDraft) {
      data.package_materials.push(row("second_draft", { package: "package", material: "mat_a" }));
      data.obligations.push(directBudgetSource(data, "package", "SYN-SECOND", "second_draft"));
    }
  }
  // 合同是可后补事实。这个正例复现确认来源无草稿也无合同的合法状态。
  if (example === "仅确认") {
    data.package_agreement_bindings = [];
    delete data.obligations[0].values.basis_note;
  }
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  assert.equal(host.reads.includes("obligations"), false, "普通目录不读取义务");
  await budgetDraft(shell, "manualEstimate");
  await chooseBudgetPackage(shell, "unitCost");
  assert.deepEqual(budgetMaterials(shell).map(option => option.value), expected ? ["mat_a"] : []);
  assert.equal(shell.$("estimate-material").value, "", "不自动选择物料");
  if (expected) {
    assert.ok(budgetMaterials(shell)[0].textContent.includes("（" + expected + "）"));
    host.reads.length = 0;
    await shell.change("estimate-material", "mat_a");
    await shell.change("estimate-kind", "periodCost");
    await shell.change("estimate-kind", "unitCost");
    assert.deepEqual(host.reads, [], "同一范围改变类型或物料只核对已读取来源的版本");
    assert.equal(shell.$("estimate-material").value, "mat_a");
    await addEstimate(shell, "unitCost", "2.50");
    await shell.click("budget-save");
    assert.deepEqual(shell.pending.operations.map(op => op.entity), ["budget_profiles", "budget_estimates"]);
  }
});

test("T06 确认依据只匹配当前项目、包件和物料 ID，不借同名、无效依据或交付行", async t => {
  const data = budgetFixture();
  data.materials[0].values.unit = "件";
  data.materials.push(row("same_code", { ...data.materials[0].values }));
  data.projects.push(row("other_project", { ...data.projects[0].values }));
  data.packages.push(row("same_package", { project: "other_project", code: "合成包件" }));
  data.package_materials = [];
  data.obligations = [
    directBudgetSource(data, "same_package", "OTHER-PROJECT"),
    row("unverifiable", { package: "package", material: "mat_a", confirmed: "1", basis_note: "没有来源编号" }),
    row("wrong_draft", { package: "package", material: "mat_a", confirmed: "1", source_key: "missing_draft", draft_source: "missing_draft" }),
    row("deleted_id", { package: "package", material: "missing_material", confirmed: "1", source_key: "OLD-ID", basis_note: "原依据" }),
    row("old_flag", { package: "package", material: "mat_a", confirmed: "0", source_key: "OLD-FLAG", basis_note: "未确认" }),
  ];
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await budgetDraft(shell, "manualEstimate");
  await chooseBudgetPackage(shell);
  assert.deepEqual(budgetMaterials(shell), []);
  host.records.obligations.push(directBudgetSource(host.records));
  await shell.click("refresh");
  assert.deepEqual(budgetMaterials(shell).map(option => option.value), ["mat_a"]);

  host.records.package_materials.push(row("current_draft", { package: "package", material: "same_code" }));
  const wrongKey = row("wrong_key", { ...host.records.obligations.at(-1).values,
    material: "same_code", source_key: "OTHER", draft_source: "current_draft" });
  host.records.obligations.push(wrongKey);
  await shell.click("refresh");
  const sameCode = () => budgetMaterials(shell).find(option => option.value === "same_code").textContent;
  assert.match(sameCode(), /（包件物料草稿）/, "草稿引用有效但来源编号不匹配，独立草稿仍可用");
  wrongKey.values.source_key = "current_draft";
  await shell.click("refresh");
  assert.match(sameCode(), /（包件物料草稿、确认义务）/);
});

test("T06 按同格计数录入已确认物料的 2.50 成本及 321.10 物料销售，原请求拒绝后再保存和冷读", async t => {
  const data = budgetFixture();
  data.materials[0].values.unit = "件";
  data.package_materials = [];
  data.obligations = [row("obl_o", directBudgetSource(data).values)];
  const preexisting = structuredClone(data);
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "unitCost", "2.50");
  await chooseBudgetPackage(shell);
  for (const [field, value] of [["material", "mat_a"], ["amount", "32110"], ["basis", "独立的合成销售依据"]])
    await shell.change("estimate-" + field, value);
  await shell.click("estimate-add");
  await shell.click("budget-save");
  const first = shell.pending;
  assert.deepEqual(first.operations.map(op => op.entity), ["budget_profiles", "budget_estimates", "budget_estimates"]);
  assert.deepEqual(first.operations.slice(1).map(({ values }) => [values.material, values.unit_cost, values.period_minor, values.scope_key]),
    [["mat_a", "2.50", null, "material:project/package/mat_a"], ["mat_a", null, "32110", "material:project/package/mat_a"]]);
  assert.deepEqual(host.records, preexisting, "事务预览无业务写入");
  shell.reject();
  assert.equal(shell.dirty, true);
  assert.equal(shell.$("estimates").querySelectorAll("tbody tr").length, 2);
  await shell.click("budget-save");
  assert.deepEqual(shell.pending, first);
  await shell.apply();
  for (const entity of ["package_materials", "obligations", "materials", "delivery_documents", "delivery_lines", "delivery_sources"])
    assert.deepEqual(host.records[entity], preexisting[entity]);
  const reopened = await mount(host);
  t.after(() => reopened.dom.window.close());
  await reopened.change("template", "T06");
  await reopened.change("budget-profile", host.records.budget_profiles[0].id);
  await reopened.click("preview");
  assert.match(reopened.$("preview-content").textContent, /321\.10/);
  assert.match(reopened.$("preview-content").textContent, /37\.50/);
  await reopened.click("budget-revise");
  assert.equal(reopened.$("budget-revision").value, "2");
  assert.doesNotMatch(reopened.$("estimates").textContent, /失效/);
  host.records.delivery_series = [];
  host.records.delivery_plan_versions = [];
  host.records.delivery_plan_logical_items = [];
  host.records.delivery_plan_items = [];
  host.records.delivery_documents = [];
  host.records.delivery_lines = [];
  host.records.delivery_sources = [];
  await reopened.click("preview");
  assert.match(reopened.$("preview-content").textContent, /321\.10/);
  assert.doesNotMatch(reopened.$("preview-content").textContent, /37\.50/);
});

test("T06 选中确认依据后读失败保留输入，独立草稿仍可办理；缺义务绑定不阻断无关模板和项目预计", async t => {
  const data = budgetFixture();
  data.materials[0].values.unit = "件";
  data.package_materials = [];
  data.obligations = [directBudgetSource(data)];
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await budgetDraft(shell, "manualEstimate");
  await chooseBudgetPackage(shell);
  for (const [field, value] of [["material", "mat_a"], ["amount", "32110"], ["basis", "原物料范围"]])
    await shell.change("estimate-" + field, value);
  host.options.mismatch.add("obligations");
  await shell.click("estimate-add");
  assert.equal(shell.$("estimate-material").value, "mat_a");
  assert.equal(shell.$("estimate-add").disabled, true);
  assert.equal(shell.$("estimates").querySelectorAll("tbody tr").length, 0);
  assert.equal(shell.$("estimate-amount").value, "32110");
  assert.equal(shell.$("estimate-basis").value, "原物料范围");
  assert.match(shell.$("estimate-warning").textContent, /确认义务暂不可用.*刷新/);
  host.records.package_materials = [row("new_draft", { package: "package", material: "mat_a" })];
  await shell.click("refresh");
  assert.match(budgetMaterials(shell)[0].textContent, /包件物料草稿/);
  assert.doesNotMatch(budgetMaterials(shell)[0].textContent, /确认义务/);
  assert.equal(shell.$("estimate-add").disabled, false);
  await shell.click("estimate-add");
  host.reads.length = 0;
  await shell.click("budget-save");
  assert.deepEqual(host.reads, ["budget_profiles", "budget_estimates", "projects", "packages", "materials", "package_materials"]);
  assert.equal(shell.pending.operations[1].values.material, "mat_a");
  shell.reject();
  await shell.change("budget-profile", "");
  delete shell.authority.model.bindings.obligations;
  await shell.change("template", "T01");
  host.reads.length = 0;
  await shell.click("refresh");
  assert.equal(shell.$("preview").disabled, false);
  assert.equal(host.reads.includes("obligations"), false);
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "periodSales", "32110");
  host.reads.length = 0;
  await shell.click("budget-save");
  assert.deepEqual(host.reads, ["budget_profiles", "budget_estimates", "projects", "packages"]);
  assert.equal(shell.pending.operations[1].values.material, null);
});

test("T06 保存前复读确认、当前物料和包件项目，已加入的销售预计及修订保持原范围", async t => {
  const data = budgetFixture();
  data.materials[0].values.unit = "件";
  data.package_materials = [];
  data.obligations = [directBudgetSource(data)];
  data.projects.push(row("other_project", { code: "其他项目" }));
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await budgetDraft(shell, "manualEstimate");
  await chooseBudgetPackage(shell);
  for (const [field, value] of [["material", "mat_a"], ["amount", "32110"], ["basis", "保留原范围"]])
    await shell.change("estimate-" + field, value);
  await shell.click("estimate-add");
  const originalRows = shell.authority.rows.bind(shell.authority);
  shell.authority.rows = async (name, version) => name === "obligations" ? (await originalRows(name, version)).slice(0, 0) : originalRows(name, version);
  await shell.click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.match(shell.$("feedback").textContent, /查询结果不完整/);
  assert.match(shell.$("estimates").textContent, /32110.*保留原范围/);
  shell.authority.rows = originalRows;
  const material = host.records.materials[0];
  host.records.materials[0] = row("wrong_id", material.values);
  await shell.click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.match(shell.$("estimates").textContent, /所选物料已失效/);
  host.records.materials[0] = material;
  host.records.packages[0].values.project = "other_project";
  await shell.click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.match(shell.$("estimates").textContent, /所选包件不属于该项目/);
  host.records.packages[0].values.project = "project";
  const source = host.records.obligations.pop();
  await shell.click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.match(shell.$("estimates").textContent, /物料或包件物料依据已失效/);
  host.records.obligations.push(source);
  await shell.click("budget-save");
  await shell.apply();
  const savedId = shell.$("budget-profile").value;
  host.records.obligations = [];
  await shell.click("budget-revise");
  assert.match(shell.$("estimates").textContent, /依据已失效/);
  shell.$("estimates").querySelector("tbody button").click();
  await shell.change("estimate-kind", "periodCost");
  await shell.change("estimate-kind", "periodSales");
  assert.equal(shell.$("estimate-material").value, "mat_a");
  assert.equal(shell.$("estimate-amount").value, "32110");
  assert.equal(shell.$("estimate-add").disabled, true);
  await shell.click("estimate-add");
  await shell.click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.equal(host.records.budget_estimates.find(row => row.values.profile === savedId).values.material, "mat_a");
});

for (const lateFailure of [false, true]) test("T06 慢读切换包件时丢弃过时的" + (lateFailure ? "失败" : "候选"), async t => {
  const data = budgetFixture();
  data.materials[0].values.unit = "件";
  data.package_materials = [];
  data.packages.push(row("other_pkg", { project: "project", code: "第二包件" }));
  data.obligations = [directBudgetSource(data)];
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await budgetDraft(shell, "manualEstimate");
  await chooseBudgetPackage(shell);
  await shell.change("estimate-material", "mat_a");
  await shell.change("estimate-amount", "32110");
  await shell.change("estimate-basis", "保留加载期间的输入");
  const original = shell.authority.rows.bind(shell.authority);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const waiting = new Promise(resolve => { release = resolve; });
  let hold = true;
  shell.authority.rows = async (name, version) => {
    const result = await original(name, version);
    if (hold && name === "obligations") {
      hold = false;
      entered();
      await waiting;
      if (lateFailure) throw new Error("已切走包件的迟到失败");
    }
    return result;
  };
  const slow = shell.change("estimate-package", "package");
  await started;
  try {
    assert.match(shell.$("estimate-warning").textContent, /正在读取/);
    assert.deepEqual(budgetMaterials(shell), []);
    assert.equal(shell.$("estimate-material").value, "mat_a");
    assert.equal(shell.$("estimate-add").disabled, true);
    await shell.change("estimate-package", "other_pkg");
    assert.deepEqual(budgetMaterials(shell), []);
  } finally { release(); await slow; }
  assert.equal(shell.$("estimate-package").value, "other_pkg");
  assert.equal(shell.$("estimate-material").value, "mat_a");
  assert.equal(shell.$("estimate-add").disabled, true);
  assert.equal(shell.$("estimate-amount").value, "32110");
  assert.equal(shell.$("estimate-basis").value, "保留加载期间的输入");
  assert.doesNotMatch(shell.$("estimate-warning").textContent, /迟到失败/);
  assert.deepEqual(budgetMaterials(shell), []);
  await shell.change("estimate-package", "package");
  assert.deepEqual(budgetMaterials(shell).map(option => option.value), ["mat_a"]);
});

test("T06 期间小单位金额保留原口径，切换到成本单价前须重新录入", async t => {
  const data = budgetFixture();
  data.materials[0].values.unit = "件";
  data.package_materials = [];
  data.obligations = [row("obl_o", directBudgetSource(data).values)];
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  await budgetDraft(shell, "manualEstimate");
  await chooseBudgetPackage(shell);
  await change("estimate-material", "mat_a");
  await change("estimate-amount", "2500");
  await change("estimate-basis", "合成销售原依据");
  assert.match($("estimate-amount-label").textContent, /期间预计.*CNY.*最小单位/);
  await change("estimate-kind", "unitCost");
  assert.match($("estimate-amount-label").textContent, /成本单价.*CNY.*主单位/);
  assert.match($("estimate-warning").textContent, /原数值.*CNY.*最小单位.*重新输入/);
  assert.equal($("estimate-amount").value, "2500");
  assert.equal($("estimate-basis").value, "合成销售原依据");
  assert.equal($("estimate-cancel").hidden, false);
  assert.equal($("estimate-add").disabled, true);
  await click("estimate-add");
  assert.equal($("estimates").hidden, true);
  await change("budget-unit", "minor");
  assert.equal($("estimate-add").disabled, true);
  await change("budget-unit", "major");
  await change("estimate-kind", "periodSales");
  assert.equal($("estimate-add").disabled, false);
  await click("estimate-add");
  await click("preview");
  assert.match($("preview-content").textContent, /25\.00/);
  assert.doesNotMatch($("preview-content").textContent, /37500\.00/);

  $("estimates").querySelector("tbody button").click();
  await change("estimate-kind", "unitCost");
  assert.equal($("estimate-add").disabled, true);
  assert.match($("estimates").textContent, /期间销售预计.*2500.*合成销售原依据/);
  await change("estimate-amount", "2.5001");
  assert.equal($("estimate-add").disabled, false);
  await click("estimate-add");
  await click("preview");
  assert.match($("preview-content").textContent, /37\.50/);
  await click("budget-save");
  const saved = shell.pending.operations[1].values;
  assert.deepEqual([saved.kind, saved.currency, saved.unit_cost, saved.period_minor], ["unitCost", "CNY", "2.5001", null]);
});

test("T06 改币种后原金额和被拒绝的预计可恢复或取消，重填才使用新币种", async t => {
  const host = store(budgetFixture()), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  await budgetDraft(shell, "manualEstimate");
  await addEstimate(shell, "periodSales", "2500");
  await click("budget-save");
  const original = shell.pending;
  assert.equal(original.operations[1].values.period_minor, "2500");
  assert.equal(original.operations[1].values.currency, "CNY");
  shell.reject();

  $("estimates").querySelector("tbody button").click();
  await change("budget-currency", "JPY");
  assert.match($("estimate-amount-label").textContent, /期间预计.*JPY.*最小单位/);
  assert.match($("estimate-warning").textContent, /原数值.*CNY.*重新输入/);
  assert.equal($("estimate-amount").value, "2500");
  assert.equal($("estimate-add").disabled, true);
  await change("estimate-amount", "2500");
  assert.equal($("estimate-add").disabled, true, "没有实际改动的输入事件不能改变数值的归属");
  await click("estimate-add");
  assert.match($("estimates").textContent, /期间销售预计.*CNY.*2500/);
  await change("budget-currency", "CNY");
  assert.equal($("estimate-add").disabled, false);
  await change("budget-currency", "JPY");
  assert.equal($("estimate-cancel").hidden, false);
  await click("estimate-cancel");
  assert.match($("estimates").textContent, /期间销售预计.*CNY.*2500/);
  await click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.match($("feedback").textContent, /各条预计须与本次预算月份和币种一致/);

  $("estimates").querySelector("tbody button").click();
  assert.equal($("estimate-add").disabled, true);
  await change("estimate-amount", "");
  await change("estimate-amount", "2500");
  await click("estimate-add");
  await click("budget-save");
  assert.equal(shell.pending.operations[1].values.period_minor, "2500");
  assert.equal(shell.pending.operations[1].values.currency, "JPY");
  assert.deepEqual(host.records.budget_estimates, undefined);
});

function rolloverBudget(facts, id, month, revision, inputs) {
  (facts.budget_profiles ??= []).push(row(id, {
    state: "frozen", version_key: "budget-" + month + "-r" + revision, label: "合成预算 " + id,
    revision, basis: "manualEstimate", tax_basis: "exclusive", currency: "CNY", display_unit: "minor",
    estimates: inputs.map((_, i) => id + "-line-" + i),
    month, cutoff: month + "-23",
  }));
  (facts.budget_estimates ??= []).push(...inputs.map((input, index) => row(id + "-line-" + index, {
    profile: id, month, currency: "CNY", basis: "旧月现场核对", ...input,
  })));
}

const rolloverPeriod = (project, kind, amount, pkg = null) => ({
  kind, scope_key: pkg ? "package:" + project + "/" + pkg : "project:" + project,
  project, package: pkg, material: null, period_minor: amount, unit_cost: null,
});

async function openRollover(shell, source) {
  await shell.change("template", "T06");
  await shell.change("budget-profile", source);
  await shell.click("budget-next-month");
}

async function confirmRollover(shell, cutoff, basis = "当月排程逐项核对") {
  await shell.change("budget-label", "合成次月版本");
  await shell.change("budget-cutoff", cutoff);
  await shell.change("budget-rollover-basis", basis);
  await shell.click("budget-rollover-confirm");
}

test("所选跨年预算的 24 条准确起草，先核对再改删增和一次保存，冷开保留原版及目标月版本", async t => {
  const facts = fixture();
  const projects = Array.from({ length: 12 }, (_, i) => row("project_" + i, { code: "预算项目 " + i }));
  facts.projects = projects;
  facts.packages = [];
  const oldInputs = projects.flatMap(({ id }) => [rolloverPeriod(id, "periodCost", "205"), rolloverPeriod(id, "periodSales", "500")]);
  rolloverBudget(facts, "chosen", "2026-12", 4, oldInputs);
  rolloverBudget(facts, "unselected", "2026-12", 6, [rolloverPeriod("project_0", "periodCost", "911")]);
  rolloverBudget(facts, "target-first", "2027-01", 1, []);
  rolloverBudget(facts, "target-third", "2027-01", 3, []);
  const host = store(facts), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  const originals = structuredClone(host.records.budget_profiles);
  const originalEstimates = structuredClone(host.records.budget_estimates);

  await change("template", "T06");
  await change("budget-profile", "chosen");
  await click("budget-revise");
  await change("budget-month", "2027-01");
  await change("budget-cutoff", "2027-01-04");
  await click("budget-save");
  assert.match($("feedback").textContent, /各条预计须与本次预算月份和币种一致/);
  assert.equal(shell.pending, undefined);

  await openRollover(shell, "chosen");
  assert.equal($("budget-profile").value, "");
  assert.equal($("budget-month").value, "2027-01");
  assert.equal($("budget-revision").value, "4");
  assert.equal($("budget-cutoff").value, "");
  assert.deepEqual([$("period-start").value, $("period-end").value], ["2027-01-01", "2027-01-31"]);
  assert.match($("budget-rollover-summary").textContent, /budget-2026-12-r4.*2027-01.*24/s);
  assert.match($("budget-rollover-source").textContent, /期间销售预计.*无税.*CNY.*最小单位.*2026-12-23/s);
  assert.equal($("budget-rollover-source").querySelectorAll("tbody tr").length, 24);
  assert.match($("budget-rollover-source").textContent, /预算项目 0.*205.*旧月现场核对/s);
  assert.doesNotMatch($("estimates").textContent, /2026-12|旧月现场核对|911/);
  assert.equal($("estimates").querySelectorAll("tbody tr").length, 24);
  assert.match($("estimates").textContent, /2027-01.*CNY.*205/);
  assert.equal($("budget-month").readOnly, true);
  await change("budget-month", "2027-02");
  await confirmRollover(shell, "2027-01-04");
  await click("budget-save");
  assert.match($("feedback").textContent, /下月草稿须保留目标月/);
  assert.equal(shell.pending, undefined);
  await change("budget-month", "2027-01");

  await confirmRollover(shell, "2027-01-04", "");
  await click("budget-save");
  assert.match($("feedback").textContent, /新依据/);
  assert.equal(shell.pending, undefined);
  await change("budget-rollover-basis", "当月排程逐项核对");
  assert.equal($("budget-rollover-confirm").checked, false);
  await click("budget-save");
  assert.match($("feedback").textContent, /请.*核对/);
  assert.equal(shell.pending, undefined);

  const firstRow = $("estimates").querySelector("tbody tr");
  firstRow.querySelector("button").click();
  assert.equal($("estimate-basis").value, "");
  await change("estimate-amount", "0");
  await change("estimate-basis", "本月确认费用为零");
  await click("estimate-add");
  $("estimates").querySelectorAll("tbody tr")[1].querySelectorAll("button")[1].click();
  await change("estimate-kind", "periodSales");
  await change("estimate-project", "project_0");
  await change("estimate-amount", "501");
  await change("estimate-basis", "本月交付调整");
  await click("estimate-add");

  await click("budget-rollover-confirm");
  await click("budget-save");
  const operations = shell.pending.operations;
  assert.equal(operations.length, 25);
  assert(operations.every(operation => operation.kind === "create"));
  assert.deepEqual(operations[0].values, {
    state: "frozen", version_key: "budget-2027-01-r4", label: "合成次月版本", revision: 4, basis: "manualEstimate", tax_basis: "exclusive",
    currency: "CNY", display_unit: "minor", month: "2027-01", cutoff: "2027-01-04",
  });
  const estimates = operations.slice(1).map(operation => operation.values);
  assert(estimates.every(item => item.month === "2027-01" && item.currency === "CNY" && item.profile.tempId === "profile"));
  assert.deepEqual(estimates.map(item => [item.period_minor, item.basis]).slice(0, 2), [["0", "本月确认费用为零"], ["205", "当月排程逐项核对"]]);
  assert.deepEqual(estimates.map(item => [item.project, item.period_minor, item.basis]).at(-1), ["project_0", "501", "本月交付调整"]);
  await shell.apply();
  const newId = $("budget-profile").value;
  assert.deepEqual(host.records.budget_profiles.slice(0, originals.length), originals);
  assert.deepEqual(host.records.budget_estimates.slice(0, originalEstimates.length), originalEstimates);

  const cold = await mount(host);
  t.after(() => cold.dom.window.close());
  await cold.change("template", "T06");
  await cold.change("budget-profile", newId);
  assert.equal(cold.$("budget-revision").value, "4");
  assert.match(cold.$("estimates").textContent, /本月确认费用为零.*本月交付调整/s);
  await cold.click("preview");
  assert.match(cold.$("preview-content").textContent, /合成次月版本/);
  await cold.change("budget-profile", "chosen");
  assert.equal(cold.$("budget-month").value, "2026-12");
  assert.match(cold.$("estimates").textContent, /205.*旧月现场核对/);
  assert.doesNotMatch(cold.$("estimates").textContent, /本月确认费用为零/);
});

test("闰年次月精确单价、零额和取消恢复，刷新或切换模板保留未加入的编辑", async t => {
  const facts = fixture();
  facts.materials[0].values.unit = "件";
  rolloverBudget(facts, "january", "2028-01", 2, [
    { kind: "unitCost", scope_key: "material:project/package/mat_a", project: "project", package: "package", material: "mat_a",
      period_minor: null, unit_cost: "2.50010000" },
    rolloverPeriod("project", "periodSales", "0"),
  ]);
  const host = store(facts);
  let confirmation;
  const shell = await mount(host, { confirm: action => { confirmation = action; } });
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  await openRollover(shell, "january");
  assert.deepEqual([$("period-start").value, $("period-end").value], ["2028-02-01", "2028-02-29"]);
  assert.match($("budget-rollover-source").textContent, /件.*主单位.*2\.50010000/);
  assert.match($("estimates").textContent, /件.*主单位.*2\.50010000/);
  await confirmRollover(shell, "2028-02-29");
  $("estimates").querySelector("tbody button").click();
  await change("estimate-amount", "2.5002");
  await change("estimate-basis", "尚未加入的新月例外");
  await click("refresh");
  await change("template", "T02");
  await change("template", "T06");
  assert.deepEqual([$("estimate-amount").value, $("estimate-basis").value], ["2.5002", "尚未加入的新月例外"]);
  await click("budget-save");
  assert.match($("feedback").textContent, /未加入的编辑/);
  assert.equal(shell.pending, undefined);
  await click("estimate-cancel");
  await click("budget-rollover-confirm");
  await click("budget-save");
  assert.equal(shell.pending.operations[1].values.unit_cost, "2.50010000");
  assert.equal(shell.pending.operations[2].values.period_minor, "0");
  assert.equal($("budget-rollover-cancel").disabled, true);
  shell.reject();
  await click("budget-rollover-cancel");
  assert.match(shell.notices.at(-1).notice.text, /草稿/);
  assert.equal($("budget-rollover-basis").value, "当月排程逐项核对");
  await confirmation();
  assert.equal($("budget-profile").value, "january");
  assert.equal($("budget-month").value, "2028-01");
  assert.equal($("budget-rollover-basis").value, "");
  assert.equal(shell.pending, undefined);
  assert.equal(host.records.budget_profiles.length, 1);
});

test("来源预计缺行、读取失败、变化或删除时保留状态且不搬运部分行", async t => {
  const facts = fixture();
  rolloverBudget(facts, "source", "2026-12", 1, [
    rolloverPeriod("project", "periodCost", "205"), rolloverPeriod("project", "periodSales", "500"),
  ]);
  const host = store(facts), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  await change("template", "T06");
  await change("budget-profile", "source");
  const missing = host.records.budget_estimates.pop();
  await click("budget-next-month");
  assert.equal($("budget-profile").value, "source");
  assert.equal($("budget-rollover").hidden, true);
  assert.match($("feedback").textContent, /来源预算的预计不完整/);
  assert.equal(shell.pending, undefined);
  host.records.budget_estimates.push(missing);

  const read = shell.authority.rows;
  shell.authority.rows = async (name, ...args) => {
    if (name === "budget_estimates") throw new Error("合成读取明细授权已撤销");
    return read(name, ...args);
  };
  await click("budget-next-month");
  assert.match($("feedback").textContent, /读取明细授权已撤销/);
  assert.equal($("budget-rollover").hidden, true);
  shell.authority.rows = read;

  missing.values.period_minor = "501";
  await click("budget-next-month");
  assert.match($("feedback").textContent, /来源预算已变更/);
  assert.equal($("budget-profile").value, "source");
  await click("refresh");
  await click("budget-next-month");
  assert.match($("estimates").textContent, /501/);
  await confirmRollover(shell, "2027-01-04");
  const original = host.records.budget_profiles[0];
  original.values.cutoff = "2026-12-24";
  await click("budget-save");
  assert.match($("feedback").textContent, /来源预算已变更/);
  assert.equal(shell.pending, undefined);
  host.records.budget_profiles.length = 0;
  await click("budget-save");
  assert.match($("feedback").textContent, /来源预算已无法读取/);
  assert.equal(shell.pending, undefined);
  await click("refresh");
  assert.equal($("budget-rollover-source").hidden, true);
  assert.equal($("budget-rollover-basis").value, "当月排程逐项核对");
  assert.equal($("estimates").querySelectorAll("tbody tr").length, 2);
  assert.equal($("budget-rollover-confirm").checked, false);
});

test("重读逐条原范围，已移除的源预计也须完整，目标序号竞争须刷新和重新核对", async t => {
  const facts = fixture();
  facts.projects.push(row("other-project", { code: "合成其他项目" }));
  rolloverBudget(facts, "source", "2026-12", 1, [
    { kind: "unitCost", scope_key: "material:project/package/mat_a", project: "project", package: "package", material: "mat_a",
      period_minor: null, unit_cost: "2.5001" },
    rolloverPeriod("project", "periodSales", "500", "package"),
  ]);
  rolloverBudget(facts, "target-first", "2027-01", 1, []);
  const host = store(facts), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;

  host.records.packages[0].values.project = "other-project";
  await openRollover(shell, "source");
  assert.match($("feedback").textContent, /来源预算的范围.*包件不属于该项目/);
  assert.equal($("budget-rollover").hidden, true);
  host.records.packages[0].values.project = "project";
  await click("budget-next-month");
  assert.equal($("budget-revision").value, "2");
  $("estimates").querySelector("tbody tr").querySelectorAll("button")[1].click();
  await confirmRollover(shell, "2027-01-04");

  const material = host.records.package_materials.pop();
  await click("budget-save");
  assert.match($("feedback").textContent, /来源预算的范围.*物料或包件物料依据已失效/);
  assert.equal(shell.pending, undefined);
  assert.equal($("estimates").querySelectorAll("tbody tr").length, 1);
  host.records.package_materials.push(material);
  host.records.packages[0].values.project = "other-project";
  await click("budget-save");
  assert.match($("feedback").textContent, /来源预算的范围.*包件不属于该项目/);
  assert.equal(shell.pending, undefined);
  host.records.packages[0].values.project = "project";

  rolloverBudget(host.records, "competing", "2027-01", 2, []);
  await click("budget-save");
  assert.match($("feedback").textContent, /目标月已有新版本/);
  assert.equal(shell.pending, undefined);
  assert.equal($("budget-revision").value, "2");
  await click("refresh");
  assert.equal($("budget-revision").value, "3");
  assert.equal($("budget-rollover-confirm").checked, false);
  assert.deepEqual([$("budget-label").value, $("budget-cutoff").value, $("budget-rollover-basis").value],
    ["合成次月版本", "2027-01-04", "当月排程逐项核对"]);
  await click("budget-save");
  assert.match($("feedback").textContent, /请先核对/);
  await click("budget-rollover-confirm");
  await click("budget-save");
  assert.equal(shell.pending.operations.length, 2);
  assert.equal(shell.pending.operations[0].values.version_key, "budget-2027-01-r3");
  assert.equal(shell.pending.operations[1].values.package, "package");
  assert.equal(shell.pending.operations[1].values.material, null);
  assert.deepEqual(host.records.budget_profiles.map(item => item.id), ["source", "target-first", "competing"]);
  shell.reject();

  const read = shell.authority.rows;
  shell.authority.rows = async (name, ...args) => {
    if (name === "budget_profiles") throw new Error("合成来源预算授权已撤销");
    return read(name, ...args);
  };
  await click("budget-rollover-cancel");
  assert.match($("feedback").textContent, /已取消下月草稿，来源预算暂不可读取/);
  assert.equal($("budget-rollover").hidden, true);
  assert.equal($("budget-profile").disabled, true);
  assert.deepEqual([...$("budget-profile").options].map(option => option.value), [""]);
  assert.equal(shell.pending, undefined);
  shell.authority.rows = read;
  await click("refresh");
  assert.equal($("budget-profile").disabled, false);
  assert.deepEqual([...$("budget-profile").options].map(option => option.value), ["", "source", "target-first", "competing"]);
});


function unitRolloverFacts() {
  const facts = fixture();
  facts.materials[0].values.unit = "件";
  rolloverBudget(facts, "source", "2028-01", 1, [{
    kind: "unitCost", scope_key: "material:project/package/mat_a", project: "project", package: "package", material: "mat_a",
    period_minor: null, unit_cost: "2.5001",
  }]);
  return facts;
}

test("起草时用本次读取的项目、包件、物料和当前单位绘制两张核对表", async t => {
  const host = store(unitRolloverFacts()), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.change("template", "T06");
  await shell.change("budget-profile", "source");
  host.records.projects[0].values.code = "更新项目";
  host.records.packages[0].values.code = "更新包件";
  Object.assign(host.records.materials[0], { digest: "updated-material" });
  Object.assign(host.records.materials[0].values, { code: "更新物料", unit: "箱" });
  await shell.click("budget-next-month");
  for (const id of ["budget-rollover-source-rows", "estimates"]) {
    const contents = shell.$(id).textContent;
    assert.match(contents, /更新项目.*更新包件.*更新物料.*物料当前单位 箱.*2\.5001/);
    assert.doesNotMatch(contents, /物料当前单位 件/);
  }
});

test("新增物料例外与原行的核对资料变化清除旧确认，取消编辑和刷新保留已加入输入", async t => {
  const facts = unitRolloverFacts();
  facts.materials.push(row("mat_b", { code: "合成例外物料", unit: "套" }));
  facts.package_materials.push(row("package-material-b", { package: "package", material: "mat_b" }));
  const host = store(facts), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, change, click } = shell;
  await openRollover(shell, "source");
  await chooseBudgetPackage(shell, "unitCost");
  await change("estimate-material", "mat_b");
  await change("estimate-amount", "3.1400");
  await change("estimate-basis", "例外依据");
  await click("estimate-add");
  await confirmRollover(shell, "2028-02-03");
  await click("preview");
  assert.equal($("preview-panel").hidden, false);
  host.records.materials[0].values.unit = "箱";
  host.records.materials[1].values.unit = "组";
  await click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.equal($("budget-rollover-confirm").checked, false);
  assert.match($("feedback").textContent, /范围资料.*重新核对/);
  assert.match($("budget-rollover-source-rows").textContent, /物料当前单位 箱/);
  assert.match($("estimates").textContent, /物料当前单位 箱.*物料当前单位 组.*3\.1400.*例外依据/);
  assert.equal($("preview-panel").hidden, true);
  assert.equal($("generate").disabled, true);
  await click("budget-rollover-confirm");
  host.records.materials[1].values.unit = "台";
  await click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.equal($("budget-rollover-confirm").checked, false);
  assert.match($("estimates").textContent, /物料当前单位 台.*3\.1400.*例外依据/);
  $("estimates").querySelector("tbody button").click();
  await change("estimate-amount", "9");
  host.records.materials[0].values.unit = "托";
  await click("refresh");
  assert.equal($("estimate-amount").value, "9");
  assert.equal($("budget-rollover-basis").value, "当月排程逐项核对");
  await click("estimate-cancel");
  assert.match($("budget-rollover-source-rows").textContent, /物料当前单位 托/);
  assert.match($("estimates").textContent, /物料当前单位 托.*2\.5001/);

  await click("budget-rollover-confirm");
  host.records.materials.push(row("unused", { code: "无关物料", unit: "件" }));
  host.records.materials[0].digest = "only-unrelated-field-changed";
  host.records.materials[0].values.spec = "不参与核对的规格字段";
  await click("refresh");
  assert.equal($("budget-rollover-confirm").checked, true);
  await click("budget-save");
  assert.deepEqual(shell.pending.operations.slice(1).map(operation => [operation.values.material, operation.values.unit_cost, operation.values.basis]),
    [["mat_a", "2.5001", "当月排程逐项核对"], ["mat_b", "3.1400", "例外依据"]]);
});

test("保存前无法重读核对资料时撤销确认并保留输入，恢复后才可重新核对保存", async t => {
  const host = store(unitRolloverFacts()), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const { $, click } = shell;
  await openRollover(shell, "source");
  await confirmRollover(shell, "2028-02-03");
  const read = shell.authority.rows;
  shell.authority.rows = async (name, ...args) => {
    if (name === "materials") throw new Error("合成物料重新读取失败");
    return read(name, ...args);
  };
  await click("budget-save");
  assert.equal(shell.pending, undefined);
  assert.equal($("budget-rollover-confirm").checked, false);
  assert.match($("feedback").textContent, /合成物料重新读取失败/);
  for (const id of ["budget-rollover-source-rows", "estimates"]) {
    assert.doesNotMatch($(id).textContent, /物料当前单位 件/);
    assert.match($(id).textContent, /2\.5001/);
  }
  assert.equal($("budget-rollover-basis").value, "当月排程逐项核对");
  shell.authority.rows = read;
  await click("refresh");
  assert.match($("estimates").textContent, /物料当前单位 件/);
  assert.equal($("budget-rollover-confirm").checked, false);
  await click("budget-rollover-confirm");
  await click("budget-save");
  assert.equal(shell.pending.operations.length, 2);
});


const rolloverCatalogConflicts = [
  {
    name: "目标月抢先保存",
    apply: host => rolloverBudget(host.records, "competing", "2028-02", 1, []),
    warning: /目标月已有新版本/,
  },
  {
    name: "来源已删除",
    apply: host => host.records.budget_profiles.splice(0, 1),
    warning: /来源预算已无法读取/,
  },
  {
    name: "来源守卫变化",
    apply: host => { host.records.budget_profiles[0].digest = "changed-source-guard"; },
    warning: /来源预算已变更/,
  },
];

test("目录冲突撤销下月确认及旧预览，保留输入和已生成文件", async t => {
  for (const { name, apply, warning } of rolloverCatalogConflicts) {
    for (const action of ["budget-save", "preview"]) {
      await t.test(name + " / " + action, async sub => {
        const host = store(unitRolloverFacts()), shell = await mount(host);
        sub.after(() => shell.dom.window.close());
        const { $, click } = shell;
        const originalSource = structuredClone(host.records.budget_profiles[0]);
        await openRollover(shell, "source");
        await confirmRollover(shell, "2028-02-03");
        await click("preview");
        assert.equal($("preview-panel").hidden, false);
        await click("generate");
        const file = host.create[0];
        assert.ok(file);

        apply(host);
        await click(action);
        assert.match($("feedback").textContent, warning);
        assert.equal(shell.pending, undefined);
        assert.equal($("budget-rollover-confirm").checked, false);
        assert.equal($("preview-panel").hidden, true);
        assert.equal($("generate").disabled, true);
        assert.equal($("freeze").disabled, true);
        await click("generate");
        assert.deepEqual(host.create, [file]);
        assert.deepEqual(host.released, []);
        assert.equal($("save-file").disabled, false);
        await click("save-file");
        assert.equal(host.save.length, 1);
        assert.deepEqual([$("budget-label").value, $("budget-cutoff").value, $("budget-rollover-basis").value],
          ["合成次月版本", "2028-02-03", "当月排程逐项核对"]);
        assert.match($("estimates").textContent, /2\.5001/);

        if (name !== "目标月抢先保存") host.records.budget_profiles.splice(0, Infinity, originalSource);
        await click("refresh");
        assert.equal($("budget-revision").value, name === "目标月抢先保存" ? "2" : "1");
        assert.equal($("budget-rollover-confirm").checked, false);
        await click("budget-save");
        assert.match($("feedback").textContent, /请先核对/);
        assert.equal(shell.pending, undefined);
        await click("budget-rollover-confirm");
        await click("preview");
        assert.equal($("generate").disabled, false);
        await click("budget-save");
        assert.equal(shell.pending.operations.length, 2);
      });
    }
  }
});

test("预算目录冲突后仍可归档受保护原件", async t => {
  const { delivery_documents, delivery_lines } = noteFacts();
  const host = store({ ...unitRolloverFacts(), delivery_documents, delivery_lines });
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const originalEdition = await freezeNote(host, shell);
  const original = host.create[0];
  await openRollover(shell, "source");
  await confirmRollover(shell, "2028-02-03");
  await shell.click("preview");
  assert.equal(shell.$("generate").disabled, false);

  rolloverCatalogConflicts[0].apply(host);
  await shell.click("budget-save");
  assert.equal(shell.$("generate").disabled, true);
  await shell.click("generate");
  assert.deepEqual(host.create, [original]);
  assert.deepEqual(host.released, []);
  assert.equal(shell.notices.length, 0);
  assert.equal(shell.$("archive").disabled, false);
  await shell.click("archive");
  assert.deepEqual(host.mutation, [[originalEdition, original]]);
});


test("预算目录拒读时仍可键盘聚焦并取消下月草稿，忙态和未决保存继续锁定", async t => {
  const host = store(unitRolloverFacts());
  let approvedDiscard;
  const shell = await mount(host, { confirm: action => { approvedDiscard = action; } });
  t.after(() => shell.dom.window.close());
  const { $, click, fire, change } = shell;
  shell.dom.window.document.getElementById("reports").hidden = false;
  const cancel = $("budget-rollover-cancel");
  assert.ok(cancel.closest("[hidden]"));
  await openRollover(shell, "source");
  await confirmRollover(shell, "2028-02-03");
  const before = structuredClone(host.records);
  await click("budget-save");
  assert.ok(shell.pending);
  assert.equal(cancel.matches(":disabled"), true);
  await click("budget-rollover-cancel");
  assert.equal(shell.notices.length, 0);
  shell.reject();

  const read = shell.authority.rows;
  let releaseRead;
  host.options.hold = new Promise(resolve => { releaseRead = resolve; });
  const refresh = fire("refresh");
  assert.equal(cancel.matches(":disabled"), true);
  releaseRead();
  host.options.hold = null;
  await refresh;

  shell.authority.rows = async (name, ...args) => {
    if (name === "budget_profiles") throw new Error("合成预算目录读取拒绝");
    return read(name, ...args);
  };
  await click("refresh");
  assert.match($("budget-error").textContent, /合成预算目录读取拒绝/);
  assert.equal($("budget-editor").disabled, true);
  assert.equal($("budget-save").matches(":disabled"), true);
  assert.equal($("budget-rollover-basis").matches(":disabled"), true);
  await change("template", "T02");
  assert.ok(cancel.closest("[hidden]"));
  await change("template", "T06");
  assert.equal(cancel.closest("[hidden]"), null);
  assert.equal(cancel.matches(":disabled"), false);
  assert.equal(cancel.tabIndex, 0);
  cancel.focus();
  assert.equal(shell.dom.window.document.activeElement, cancel);
  await click("budget-rollover-cancel");
  assert.match(shell.notices.at(-1).notice.confirm, /放弃下月草稿/);
  assert.equal($("budget-rollover-basis").value, "当月排程逐项核对");
  assert.deepEqual(host.records, before);

  await approvedDiscard();
  assert.match($("feedback").textContent, /已取消下月草稿，来源预算暂不可读取/);
  assert.ok(cancel.closest("[hidden]"));
  assert.equal($("budget-rollover-basis").value, "");
  assert.equal(shell.pending, undefined);
  assert.equal(shell.dirty, false);
  assert.deepEqual(host.records, before);

  shell.authority.rows = read;
  await click("refresh");
  assert.equal($("budget-profile").disabled, false);
  assert.deepEqual([...$("budget-profile").options].map(option => option.value), ["", "source"]);
  assert.ok(cancel.closest("[hidden]"));
  assert.deepEqual(host.records, before);
});
