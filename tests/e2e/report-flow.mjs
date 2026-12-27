import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { assertDraftMode, checkRegistrationDraftExit, awaitPreparedRequestId, logicalRows, physicalFields } from "./delivery-flow.mjs";
import { checkBusinessPreview, verifySpecialPreview } from "./business-preview.mjs";

import { checkMaterialSelection } from "./material-selection.mjs";

const CUTOFF = "2026-12-31";
const START = "2026-12-25";
const END = "2027-01-03";
const ORIGINAL = "qa7-original.xlsx";
const REPRINT = "qa7-reprint.xlsx";
const REGENERATED = "qa7-regenerated.xlsx";

const fields = {
  projects: ["code", "customer"], parties: ["code"], agreements: ["code"], packages: ["code"],
  addresses: ["label", "party", "contact", "phone"], materials: ["code"],
  column_batches: ["label", "group_id", "package"],
  delivery_documents: ["document_no", "phase", "date"], delivery_lines: ["document"],
  delivery_sources: ["owner_line", "quantity", "instruction_source"],
  invoice_requests: ["request_no"], invoice_request_lines: ["request"], invoice_request_sources: ["request_line", "quantity"],
  actual_invoices: ["invoice_no"], standard_terms: ["package", "basis_reference"], terms_drafts: ["package", "basis_reference"],
  special_terms: ["package", "basis_reference"],
  budget_profiles: ["label", "version_key", "revision", "state", "basis", "month", "currency", "tax_basis", "display_unit", "cutoff"],
  budget_estimates: ["profile", "kind", "period_minor", "month", "currency", "project", "package", "material", "basis"],
  report_editions: ["title", "template", "template_version", "data_version", "artifact_id", "part_count"],
  report_parts: ["edition", "position", "payload"],
};

export function observeReportReceipts() {
  if (window === window.top || !window.chrome?.webview?.addEventListener || window.__pmvtReportReceipts) return;
  const replies = [];
  window.__pmvtReportReceipts = replies;
  window.chrome.webview.addEventListener("message", event => {
    let reply = event.data;
    if (typeof reply === "string") {
      try { reply = JSON.parse(reply); }
      catch { return; }
    }
    const result = reply?.result;
    if ((!result?.saveId || !result?.outputId) && (!result?.taskId || !["succeeded", "rejected"].includes(result?.status))) return;
    replies.push({ at: Date.now(), result: structuredClone(result) });
    if (replies.length > 100) replies.shift();
  });
}

const only = (items, description) => {
  assert.equal(items.length, 1, description);
  return items[0];
};
const json = async file => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));

export async function runReportFlow({
  page, frame, owner, workspace, bindings, hostRead, observeTable, check, saveRecord, confirmTransaction,
  native, expectation, settle, observed, captureBusiness, verifyInvoiceRounding = false, verifyOriginalRetention = false, verifyDeliveryDraft = false, verifyCatalogReferences = false, verifyBudgetRollover = false,
  verifyMaterialSearch = false,
}) {
  assert.match(owner.runId, /^[a-f0-9]{32}$/);
  assert.equal(path.resolve(owner.runRoot), path.resolve(import.meta.dirname, "../../.ai-flow/runtime/e2e", owner.runId));
  assert.equal(path.resolve(owner.controls), path.resolve(owner.runRoot, "controls"));
  assert.ok(path.resolve(workspace.root).startsWith(path.resolve(owner.dataRoot) + path.sep));
  const hot = owner.phase === "qualification-reports-hot";
  assert.ok(hot || owner.phase === "qualification-reports-cold");
  const checkpoint = path.join(owner.runRoot, "reports-seed.json");
  const at = id => frame.locator("#" + id), shapes = {}, ids = {}, generated = [], saveReceipts = [];

  const materialSearch = checkMaterialSelection({page, frame, owner, expectation, settle, ids});
  const pick = (id, stage) => verifyMaterialSearch ? materialSearch.pick(id, stage) : at(id).selectOption(ids.material);

  async function rows(entity) {
    const binding = bindings[entity];
    assert.ok(binding, "Complete report model binding: " + entity);
    observeTable(binding.tableId);
    shapes[entity] ??= physicalFields(await hostRead("schema.getTable", { tableId: binding.tableId }), binding, fields[entity], entity);
    const reply = await hostRead("query.page", { tableId: binding.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } });
    assert.ok(reply.rows.length < 100, "Refusing truncated report evidence: " + entity);
    return logicalRows(reply.rows, shapes[entity], entity);
  }
  const find = async (entity, match) => only((await rows(entity)).filter(match), "One authoritative " + entity);
  const watch = (locator, match) => locator.filter({ hasText: match }).waitFor({ timeout: 60000 });
  const text = id => at(id).innerText();
  const caption = name => at("report-preview-content").getByRole("table", { name, exact: true });
  const assertOnly = (expected, actual) => assert.deepEqual([...actual].sort(), [...expected].sort());

  async function section(name, ready) {
    await frame.locator('[data-section="' + name + '"]').click();
    await at(ready + ":not([disabled])").waitFor({ state: "visible", timeout: 120000 });
  }

  async function refreshLinkedPreview(requestId, entity, recordId, name) {
    const prepared = reply => reply.result?.requestId === requestId && reply.result.status === "prepared";
    const original = await observed(prepared);
    const link = only(original.effects.filter(effect => effect.tableId === bindings[entity].tableId
      && effect.recordId === recordId), "应有且仅有一条反向关联更新");
    assert.equal(link.operation, "update");
    assert.ok(link.expectedDigest);
    await frame.locator('[data-section="settings"]').click();
    await at("transaction-refresh").click();
    const refreshed = await observed(reply => prepared(reply) && reply.result.previewRevision > original.previewRevision);
    assert.equal(await awaitPreparedRequestId(frame), requestId);
    assert.deepEqual(refreshed.plan, original.plan);
    assert.equal(refreshed.effects.length, original.effects.length);
    for (const old of original.effects) {
      const next = only(refreshed.effects.filter(effect => effect.tableId === old.tableId
        && effect.recordId === old.recordId), "刷新后同一条受影响记录");
      assert.deepEqual(next, old);
    }
    await expectation("catalog-effect-" + name, {
      requestId, entity, recordId, operation: link.operation, original: original.previewRevision,
      refreshed: refreshed.previewRevision, samePlan: true, sameEffects: true, guarded: true,
    });
  }

  const inspect = (preview, step) => checkBusinessPreview({ page, frame, owner, expectation }, preview, step);
  const reviewFor = step => verifyCatalogReferences && step ? async requestId => {
    const preview = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "prepared");
    await inspect(preview, step);
  } : undefined;

  async function commit(button, returnToProjects = true) {
    await at(button).click();
    const requestId = await awaitPreparedRequestId(frame);
    if (verifyCatalogReferences && button === "terms-save")
      await refreshLinkedPreview(requestId, "packages", ids.pkg, "draft");
    const marker = Date.now();
    const review = reviewFor(({ "terms-save": "standard-draft", "terms-confirm": "standard-confirm" })[button]);
    await confirmTransaction(false, { returnToProjects, review });
    const applied = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "applied", marker);
    assert.equal(applied.workspaceId, workspace.workspaceId);
    assert.equal(applied.receipt.status, "applied");
    assert.ok(applied.receipt.changeSetId);
    return applied;
  }

  async function after(id, values) {
    for (const [field, value] of Object.entries(values)) await at(id + field).fill(value);
  }

  async function newMaster(entity, key, values) {
    const review = reviewFor(({ "QA7-P": "project", "QA7-PKG": "package" })[values.code]);
    await saveRecord(entity, values, { review });
    return (await find(entity, item => item[key] === values[key])).id;
  }

  async function planning(view) {
    await section("planning", "planning-fields");
    await at("planning-view").selectOption(view);
    await at("planning-package").selectOption(ids.pkg);
  }

  async function deliveryEditor(kind, no, date) {
    await section("delivery", "delivery-fields");
    await at("delivery-view").selectOption("editor");
    await at("delivery-mode").selectOption(kind);
    await at("delivery-package").selectOption(ids.pkg);
    if (verifyDeliveryDraft) assert.equal(await at("delivery-mode").isEnabled(), true, "只选包件时可直接切换编辑模式");
    await at("document-no").fill(no);
    await at(kind === "register" ? "actual-date" : "document-date").fill(date);
  }

  async function deliveryLine(quantity, stage) {
    await pick("line-material", stage);
    await at("line-purpose").selectOption("normal");
    await at("line-currency").selectOption("CNY");
    await at("line-tax").selectOption("exclusive");
    await after("line-", { quantity, price: "10", rate: "0" });
    await at("line-add").click();
  }

  async function invoiceHead(view, number) {
    await section("invoicing", "invoice-refresh");
    await at("invoice-view").selectOption(view);
    await at("invoice-new").click();
    await after("invoice-", { number, date: CUTOFF });
    await at("invoice-agreement").selectOption(ids.agreement);
    await at("invoice-package").selectOption(ids.pkg);
    await at("invoice-currency").selectOption("CNY");
    await at("invoice-direction").selectOption("blue");
  }

  async function checkMergedCustomerCode() {
    const before = await rows("invoice_requests");
    await invoiceHead("requests", "QA91-NO-SAVE");
    await at("invoice-line-material").selectOption(ids.material);
    await at("invoice-line-basis").selectOption("quantity");
    const code = "QA7-MAPPED";
    assert.equal(await at("invoice-line-customer").inputValue(), code);
    await after("invoice-line-", { quantity: "2", price: "10", rate: "0" });
    await at("invoice-line-add").click();
    await at("invoice-line-customer").fill("");
    await at("invoice-line-customer").fill(code);
    await at("invoice-line-quantity").fill("3");
    await at("invoice-line-add").click();
    const lines = at("invoice-edit-lines").locator("tr");
    assert.equal(await lines.count(), 2);
    await lines.first().getByRole("button", { name: "编辑行" }).press("Enter");
    for (let i = 0; i < 2; i++) await lines.nth(i).locator(".invoice-merge-pick").check();
    await at("invoice-lines-merge").click();
    assert.equal(await lines.count(), 1);
    for (const agreement of ["", ids.agreement]) {
      await at("invoice-agreement").selectOption(agreement);
      assert.equal(await at("invoice-agreement").inputValue(), agreement);
      assert.match(await text("invoice-feedback"), /手填.*请确认/);
      assert.match(await lines.innerText(), /QA7-MAPPED/);
      assert.match(await lines.innerText(), /5\.000 件/);
      assert.equal(await at("invoice-line-quantity").inputValue(), "5.000");
      assert.equal(await at("invoice-line-customer").inputValue(), code);
      assert.equal(await at("transaction-identity").textContent(), "");
      if (!agreement) {
        await at("invoice-edit-lines").scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(owner.runRoot, "invoice-merged-code.png") });
      }
    }
    await at("invoice-discard").click();
    await at("leave-confirm").click();
    await at("leave").waitFor({ state: "hidden" });
    await settle();
    assert.equal(await lines.count(), 0);
    assert.equal(await at("transaction-identity").textContent(), "");
    assert.deepEqual(await rows("invoice_requests"), before);
    await expectation("invoice-merged-code", {
      material: ids.material, agreement: ids.agreement, code, quantity: "5.000",
      droppedAgreement: true, restoredAgreement: true, discarded: true, unchangedRequests: before.length,
    });
  }

  async function previewAndDiscardEmpty(button, entity, id, field) {
    await at(button).click();
    const requestId = await awaitPreparedRequestId(frame);
    const preview = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "prepared");
    const op = only(preview.plan.operations, "清空 " + field + " 只能预览一次更新");
    assert.equal(op.entity, entity);
    assert.equal(op.kind, "update");
    assert.equal(op.recordId, id);
    assert.ok(op.expectedDigest);
    assert.equal(op.values[field], null);
    if (field === "customer") await refreshLinkedPreview(requestId, "parties", ids.customer, "customer");
    else await frame.locator('[data-section="settings"]').click();
    await reviewFor(field === "customer" ? "empty-customer" : "empty-basis")?.(requestId);
    await at("transaction-discard").click();
    await settle();
    await frame.locator('[data-section="projects"]').click();
    assert.equal(await at("transaction-identity").textContent(), "");
    return { requestId, op };
  }

  async function previewOptionalCustomer() {
    const row = at("record-list").locator('button[data-record="' + ids.project + '"]');
    await row.press("Enter");
    await settle();
    assert.equal(await at("field-customer").inputValue(), ids.customer);
    await at("field-customer").selectOption("");
    const { requestId, op } = await previewAndDiscardEmpty("record-save", "projects", ids.project, "customer");
    assert.equal(await at("field-customer").inputValue(), "");
    await at("records-refresh").click();
    await at("leave-confirm").click();
    await at("leave").waitFor({ state: "hidden" });
    await settle();
    await row.press("Enter");
    await settle();
    assert.equal(await at("field-customer").inputValue(), ids.customer);
    assert.equal(await at("transaction-identity").textContent(), "");
    const original = await find("projects", item => item.id === ids.project);
    assert.equal(original.customer, ids.customer);
    await expectation("catalog-optional-customer", { requestId, op, original });
  }

  async function previewEmptyBasis(draft) {
    await settle();
    assert.equal(await at("terms-draft").inputValue(), draft);
    assert.equal(await at("terms-basis").inputValue(), ids.agreement);
    await at("terms-basis").selectOption("");
    assert.equal(await at("terms-confirm").isDisabled(), true);
    const { requestId, op } = await previewAndDiscardEmpty("terms-save", "terms_drafts", draft, "basis_reference");
    assert.equal(op.values.package, ids.pkg);
    assert.equal(await at("terms-draft").inputValue(), draft);
    assert.equal(await at("terms-basis").inputValue(), "");
    assert.equal(await at("terms-confirm").isDisabled(), true);
    const original = await find("terms_drafts", row => row.id === draft);
    assert.equal(original.package, ids.pkg);
    assert.equal(original.basis_reference, ids.agreement);
    await at("terms-basis").selectOption(ids.agreement);
    await at("terms-confirm:not([disabled])").waitFor();
    await expectation("catalog-optional-basis", { requestId, op, original });
  }

  async function seedBusiness() {
    await frame.locator('[data-section="projects"]').click();
    ids.customer = await newMaster("parties", "code", { code: "QA7-C", name: "合成报表客户", kind: "customer" });
    ids.project = await newMaster("projects", "code", { code: "QA7-P", name: "合成报表项目", customer: ids.customer, category: "合成销售" });
    if (verifyCatalogReferences) await previewOptionalCustomer();
    ids.agreement = await newMaster("agreements", "code", { code: "QA7-AGR", name: "合成报表合同", kind: "contract", currency: "CNY", customer: ids.customer });
    ids.pkg = await newMaster("packages", "code", { code: "QA7-PKG", name: "合成报表包件", project: ids.project });
    await saveRecord("package_agreement_bindings", { package: ids.pkg, agreement: ids.agreement, bound_date: "2026-01-01" });
    ids.address = await newMaster("addresses", "label", { party: ids.customer, label: "QA7-ADDR", region: "合成区",
      detail: "合成地址", contact: "合成收货人", phone: "000-0000" });
    ids.material = await newMaster("materials", "code", { code: "QA7-A", name: "合成配件", spec: "合成图号", unit: "件" });
    if (verifyMaterialSearch) await materialSearch.catalog("catalog-hot");
    await saveRecord("customer_material_codes", { party: ids.customer, agreement: ids.agreement, material: ids.material, code: "QA7-MAPPED" });

    await planning("source");
    await pick("source-material", "planning");
    await at("source-currency").selectOption("CNY");
    await after("source-", { code: "QA7-OBL", quantity: "20", note: "合成义务" });
    ids.obligation = (await commit("source-confirm")).newIds.obligations.obligation;
    const batches = [];
    for (const [name, group] of [["A01", "5"], ["101", "16"]]) {
      await planning("batch");
      await at("batch-edit").selectOption("");
      await after("batch-", { range: name, group });
      await commit("batch-create");
      const batch = await find("column_batches", row => row.label === name && row.package === ids.pkg);
      assert.equal(batch.group_id, group);
      batches.push(batch.id);
    }
    await planning("delivery");
    await at("schedule-code").fill("QA7-PLAN");
    for (const [index, batch] of batches.entries()) {
      await at("schedule-batch").selectOption(batch);
      await at("schedule-obligation").selectOption(ids.obligation);
      await after("schedule-", { quantity: index === 0 ? "10" : "2", date: "2027-01-0" + (index + 1) });
      await at("schedule-add").click();
    }
    const plan = (await commit("schedule-publish")).newIds;
    ids.version = plan.delivery_plan_versions.version;
    ids.plan = plan.delivery_plan_items.item_0;

    await deliveryEditor("instruction", "QA7-INS", "2026-12-30");
    await deliveryLine("6", "instruction");
    await at("source-obligation-filter").selectOption(ids.obligation);
    await at("source-plan-filter").selectOption(ids.plan);
    await at("source-quantity-filter").fill("6");
    await at("source-add").click();
    // 下一行只填入编辑区，首行草稿应用并重读后仍可继续核对原量价。
    await at("line-currency").selectOption("USD");
    await at("line-tax").selectOption("inclusive");
    await after("line-", { quantity: "5.4", price: "15.01", rate: "0.013" });
    await at("source-quantity-filter").fill("0.77");
    await at("issue-date").fill("2026-12-31");
    const saved = await commit("delivery-save-draft");
    await section("delivery", "delivery-fields");
    const draftId = saved.newIds.delivery_documents.document;
    const savedDocument = await find("delivery_documents", row => row.id === draftId);
    assert.equal(savedDocument.phase, "instruction_draft");
    assert.match(savedDocument.date, /^2026-12-30(?: 00:00:00\.000Z)?$/);
    const savedLine = await find("delivery_lines", row => row.document === draftId);
    const savedSource = await find("delivery_sources", row => row.owner_line === savedLine.id);
    assert.equal(savedSource.quantity, "6.000");
    assert.equal(await at("document-no").inputValue(), "QA7-INS");
    const checkNextLine = async () => {
      assert.equal(await at("line-currency").inputValue(), "USD");
      assert.equal(await at("line-tax").inputValue(), "inclusive");
      assert.equal(await at("line-quantity").inputValue(), "5.4");
      assert.equal(await at("line-price").inputValue(), "15.01");
      assert.equal(await at("line-rate").inputValue(), "0.013");
      assert.equal(await at("source-quantity-filter").inputValue(), "0.77");
    };
    await checkNextLine();
    assert.equal(await at("issue-date").inputValue(), "2026-12-31");
    await at("line-price").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, "delivery-next-line.png") });
    // 保存的草稿允许重读，手填下达日与待用行却还没送进事务，退出插件前必须核实。
    const cancelBack = async (capture = false) => {
      await at("back").click();
      await at("leave-cancel").waitFor({ state: "visible" });
      assert.match(await text("leave-text"), /未保存|未提交|未加入/);
      if (capture) await page.screenshot({ path: path.join(owner.runRoot, "delivery-exit.png") });
      await at("leave-cancel").click();
      assert.equal(await at("leave").isHidden(), true);
      assert.equal(await at("transaction-identity").textContent(), "");
    };
    await cancelBack(true);
    await checkNextLine();
    assert.equal(await at("issue-date").inputValue(), "2026-12-31");
    assert.equal(await at("document-no").inputValue(), "QA7-INS");
    if (verifyDeliveryDraft) {
      await assertDraftMode({ at, page, owner }, "instruction", "QA7-INS", "2026-12-30", "instruction-mode.png");
      // 在原草稿只改单据日期，再用不同的下达日确认，逐步核对宿主的原记录。
      await at("document-date").fill("2026-12-29");
      const revised = await commit("delivery-save-draft");
      assert.notEqual(revised.requestId, saved.requestId);
      await section("delivery", "delivery-fields");
      const updated = await find("delivery_documents", row => row.document_no === "QA7-INS");
      assert.equal(updated.id, draftId);
      assert.equal(updated.phase, "instruction_draft");
      assert.match(updated.date, /^2026-12-29(?: 00:00:00\.000Z)?$/);
      assert.equal(await at("delivery-mode").isDisabled(), true);
      assert.equal(await at("document-date").inputValue(), "2026-12-29");
      assert.equal(await at("issue-date").inputValue(), "2026-12-31");
      await checkNextLine();
    }
    // 改用实际下达日。确认只处理已加入的 6 件，待用量价要等用户单独放弃。
    await at("issue-date").fill("2026-12-30");
    await commit("delivery-confirm", false);
    await cancelBack();
    await frame.locator('[data-section="delivery"]').click();
    await at("delivery-reset:not([disabled])").waitFor({ state: "visible" });
    assert.equal(await at("document-no").inputValue(), "");
    assert.equal(await at("issue-date").inputValue(), "");
    assert.equal(await at("delivery-lines").locator("tr").count(), 0);
    assert.equal(await at("source-lines").locator("tr").count(), 0);
    assert.equal(await at("transaction-identity").textContent(), "");
    await checkNextLine();
    await at("line-price").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, "delivery-after-confirm.png") });
    await at("delivery-reset").click();
    await at("leave-cancel").click();
    await checkNextLine();
    await at("delivery-reset").click();
    await at("leave-confirm").click();
    await at("delivery-fields:not([disabled])").waitFor({ state: "visible" });
    for (const id of ["line-quantity", "line-price", "line-rate", "source-quantity-filter"])
      assert.equal(await at(id).inputValue(), "", id);
    ids.instruction = (await find("delivery_documents", row => row.document_no === "QA7-INS" && row.phase === "instruction_open")).id;
    const line = await find("delivery_lines", row => row.document === ids.instruction);
    const source = await find("delivery_sources", row => row.owner_line === line.id);
    assert.equal(ids.instruction, draftId);
    assert.equal(source.quantity, "6.000");

    if (verifyDeliveryDraft) {
      const issued = await find("delivery_documents", row => row.id === draftId);
      assert.match(issued.date, /^2026-12-30(?: 00:00:00\.000Z)?$/);
    }
    await deliveryEditor("register", "QA7-ACTUAL", CUTOFF);
    await deliveryLine("3", "delivery");
    await at("source-obligation-filter").selectOption(ids.obligation);
    await at("source-instruction-filter").selectOption("dls_" + source.id);
    await at("source-quantity-filter").fill("3");
    await at("source-add").click();
    await commit("delivery-confirm");
    ids.actual = (await find("delivery_documents", row => row.document_no === "QA7-ACTUAL" && row.phase === "delivery_confirmed")).id;

    if (verifyDeliveryDraft) {
      // 指令剩 3 件。按余量带入 1 件登记草稿，单独保存不增加实际交付。
      await section("delivery", "delivery-fields");
      await at("delivery-view").selectOption("documents");
      await at("document-list").getByRole("row").filter({ hasText: "QA7-INS" })
        .getByRole("button", { name: "查看", exact: true }).press("Enter");
      const available = at("instruction-registration").locator("input[data-instruction-source]");
      assert.equal(await available.getAttribute("data-instruction-source"), "dls_" + source.id);
      await at("instruction-fill-remaining").press("Enter");
      assert.match(await available.inputValue(), /^3(?:\.0+)?$/);
      await available.fill("1");
      await at("instruction-start-registration").press("Enter");
      assert.equal(await at("delivery-mode").inputValue(), "register");
      assert.equal(await at("delivery-mode").isDisabled(), true);
      assert.equal(await at("actual-date").inputValue(), "");
      assert.equal(await at("document-no").inputValue(), "");
      await at("document-no").fill("QA90-DRAFT");
      await at("actual-date").fill("2027-01-02");
      const created = await commit("delivery-save-draft");
      ids.deliveryDraft = created.newIds.delivery_documents.document;
      await section("delivery", "delivery-fields");
      await assertDraftMode({ at, page, owner }, "register", "QA90-DRAFT", "2027-01-02", "register-mode.png");
      await at("actual-date").fill("2027-01-03");
      const edited = await commit("delivery-save-draft");
      assert.notEqual(created.requestId, edited.requestId);
      const same = await find("delivery_documents", row => row.document_no === "QA90-DRAFT");
      assert.equal(same.id, ids.deliveryDraft);
      assert.equal(same.phase, "delivery_draft");
      const updatedLine = await find("delivery_lines", row => row.document === same.id);
      const updatedSource = await find("delivery_sources", row => row.owner_line === updatedLine.id);
      assert.equal(updatedSource.quantity, "1.000");
      assert.equal(updatedSource.instruction_source, source.id);
      assert.match(same.date, /^2027-01-03(?: 00:00:00\.000Z)?$/);
    }

    if (verifyCatalogReferences) await checkMergedCustomerCode();
    await invoiceHead("requests", "QA7-REQUEST");
    await at("invoice-customer").fill("QA7-CLIENT");
    await pick("invoice-line-material", "request");
    await at("invoice-line-basis").selectOption("quantity");
    await after("invoice-line-", { name: "合成通知明细", unit: "件", quantity: "1", price: "10", rate: "0" });
    assert.equal(await at("invoice-line-customer").inputValue(), "QA7-MAPPED");
    await at("invoice-line-tax").selectOption("exclusive");
    await at("invoice-line-add").click();
    await at("invoice-source-kind").selectOption("obligation");
    await at("invoice-source-target").selectOption(ids.obligation);
    const incompleteSource = async value => {
      await at("invoice-source-quantity").fill(value);
      await at("invoice-save").click();
      await at("invoice-feedback").filter({ hasText: /加入来源/ }).waitFor({ state: "visible" });
      assert.equal(await at("invoice-source-quantity").inputValue(), value);
      assert.equal(await at("invoice-source-quantity").evaluate(input => input === document.activeElement), true);
      assert.equal(await at("transaction-identity").textContent(), "");
    };
    await incompleteSource("1");
    await at("invoice-source-add").click();
    assert.equal(await at("invoice-edit-sources").locator("li").count(), 1);
    await incompleteSource("0.15");
    await page.screenshot({ path: path.join(owner.runRoot, "invoice-unadded-source.png") });
    await at("invoice-source-quantity").fill("");
    assert.equal(await at("invoice-edit-sources").locator("li").count(), 1);
    await commit("invoice-save", false);
    ids.request = (await find("invoice_requests", row => row.request_no === "QA7-REQUEST")).id;
    const invoiceLine = await find("invoice_request_lines", row => row.request === ids.request);
    const requestSource = await find("invoice_request_sources", row => row.request_line === invoiceLine.id);
    assert.equal(requestSource.quantity, "1.000");

    await invoiceHead("actual", "QA7-INVOICE");
    await at("invoice-convention").selectOption("magnitude");
    await after("invoice-line-", { name: "合成票面", unit: "件", spec: "合成票面规格", quantity: "1", price: "10", rate: "0", net: "10", "tax-amount": "0", gross: "10" });
    await pick("invoice-line-material", "invoice");
    await at("invoice-line-add").click();
    await commit("invoice-save", false);
    assert.ok((await find("actual_invoices", row => row.invoice_no === "QA7-INVOICE")).id);
    await at("invoice-list").getByRole("row").filter({ has: frame.getByRole("cell", { name: "QA7-INVOICE", exact: true }) })
      .getByRole("button", { name: "查看", exact: true }).click();
    await at("invoice-detail").getByRole("button", { name: "分配此行", exact: true }).click();
    await at("invoice-owner-kind").selectOption("requestSource");
    await at("invoice-owner-target").selectOption("rs_" + requestSource.id);
    await at("invoice-covered-quantity").fill("1");
    await commit("invoice-allocate", false);

    await frame.locator('[data-section="projects"]').click();
    await at("terms-package").selectOption(ids.pkg);
    await at("terms-kind").selectOption("standard");
    await at("terms-basis").selectOption(ids.agreement);
    await at("terms-base-kind").selectOption("package_net");
    await at("terms-common-base").fill("100");
    await at("terms-note").fill("QA7质保依据");
    await at("terms-warranty-duration").fill("12");
    await at("terms-warranty-unit").selectOption("month");
    await at("terms-warranty-start").selectOption("acceptance");
    for (const [index, value] of ["0.1", "0.4", "0.3", "0.1", "0.1"].entries()) await at("terms-r" + (index + 1)).fill(value);
    await at("terms-e5").selectOption("warranty_end");
    await at("terms-d5").fill("0");
    await at("terms-g5").setChecked(true);
    const termsDraft = await commit("terms-save");
    await at("terms-draft").selectOption(termsDraft.newIds.terms_drafts.draft);
    if (verifyCatalogReferences) {
      const draft = termsDraft.newIds.terms_drafts.draft;
      await previewEmptyBasis(draft);
      await verifySpecialPreview({ frame, draft, ids, observed, settle, expectation, rows, inspect });
    }
    await commit("terms-confirm");
    const terms = await find("standard_terms", row => row.package === ids.pkg);
    assert.equal(terms.basis_reference, ids.agreement);
    ids.terms = terms.id;
  }

  async function reports(code) {
    await section("reports", "report-filters");
    await at("report-template").selectOption(code);
  }

  async function reportScope(code) {
    await reports(code);
    await at("report-project").selectOption(ids.project);
    await at("report-agreement").selectOption(code === "T06" ? "" : ids.agreement);
    await at("report-package").selectOption(code === "T06" ? "" : ids.pkg);
    if (code !== "T06") await after("report-", { "period-start": START, "period-end": END, "as-of": CUTOFF });
    if (code === "T03" || code === "T04") await at("report-plan").selectOption(ids.version);
  }

  async function preview(pattern) {
    await at("report-preview").click();
    // A preview reads several independently paged tables and checks their revisions.
    // Host calls retain their own deadlines. Capture a real error as soon as the UI reports it.
    const feedback = at("report-feedback");
    await feedback.filter({ hasText: /预览已更新/ }).or(frame.locator('#report-feedback[role="alert"]'))
      .waitFor({ state: "visible", timeout: 180000 });
    assert.equal(await feedback.getAttribute("role"), "status", await feedback.textContent());
    await at("report-preview-content").getByRole("heading", { name: pattern }).waitFor();
  }

  async function generate(code) {
    const marker = Date.now();
    await at("report-generate").click();
    await watch(at("report-file-state"), /已生成 XLSX/);
    const output = await observed(reply => reply.result?.contract === "vibetable.plugin-output.v1"
      && reply.result.outputId && reply.result.source, marker);
    assert.ok(output.sizeBytes > 100);
    assert.ok(!generated.some(previous => previous.outputId === output.outputId), "Each file generation must use a new native handle");
    generated.push({ template: code, ...output });
    return output;
  }


  async function budgetInput(kind, amount) {
    await at("report-estimate-kind").selectOption(kind);
    await at("report-estimate-project").selectOption(ids.project);
    await after("report-estimate-", { amount, basis: "QA7独立合成期间预计" });
    await at("report-estimate-add").click();
    await settle();
  }

  async function seedBudget() {
    await reportScope("T06");
    await preview(/月度销售预算.*缺项草稿/);
    assert.equal(await at("report-freeze").isDisabled(), true);
    await after("report-budget-", { label: "QA7预算甲", revision: "1", month: "2026-12", cutoff: CUTOFF });
    for (const [key, value] of [["basis", "manualEstimate"], ["tax", "exclusive"], ["currency", "CNY"], ["unit", "major"]])
      await at("report-budget-" + key).selectOption(value);
    await budgetInput("periodCost", "5000");
    await budgetInput("periodSales", "9000");
    const first = await commit("report-budget-save", false);
    ids.firstProfile = first.newIds.budget_profiles.profile;
    await reports("T06");
    assert.equal(await at("report-budget-profile").inputValue(), ids.firstProfile);
    assert.notEqual(await at("report-budget-editor").getAttribute("disabled"), null);
    assert.equal(await at("report-budget-label").isDisabled(), true);
    assert.equal(await at("report-budget-revise").isEnabled(), true);
    assert.equal((await rows("budget_estimates")).filter(row => row.profile === ids.firstProfile).length, 2);
    await at("report-budget-revise").click();
    await settle();
    assert.equal(await at("report-budget-revision").inputValue(), "2");
    await at("report-budget-label").fill("QA7预算乙");
    await at("report-estimates").getByRole("button", { name: /编辑 .*期间销售预计/ }).click();
    await at("report-estimate-amount").fill("10000");
    await at("report-estimate-add").click();
    await settle();
    const second = await commit("report-budget-save", false);
    ids.nextProfile = second.newIds.budget_profiles.profile;
    assert.notEqual(ids.nextProfile, ids.firstProfile);
    assert.deepEqual((await rows("budget_profiles")).filter(row => [ids.firstProfile, ids.nextProfile].includes(row.id)).map(row => row.revision).sort(), [1, 2]);
    assert.equal((await rows("budget_estimates")).filter(row => row.profile === ids.nextProfile).length, 2);
  }

  async function checkNewMonth() {
    const profiles = await rows("budget_profiles");
    const estimates = await rows("budget_estimates");
    assert.equal(profiles.length, 3);
    assert.equal(estimates.length, 6);
    for (const [profileId, month, revision, sales] of [
      [ids.firstProfile, "2026-12", 1, "9000"],
      [ids.nextProfile, "2026-12", 2, "10000"],
      [ids.january, "2027-01", 1, "10345"],
    ]) {
      const profile = only(profiles.filter(row => row.id === profileId), month + " r" + revision);
      const jan = month === "2027-01";
      assert.equal(profile.version_key, "budget-" + month + "-r" + revision);
      assert.equal(profile.month, month);
      assert.equal(profile.revision, revision);
      assert.equal(profile.state, "frozen");
      assert.deepEqual([profile.basis, profile.currency, profile.tax_basis, profile.display_unit],
        ["manualEstimate", "CNY", "exclusive", "major"]);
      assert.equal(profile.cutoff.slice(0,10), jan ? "2027-01-04" : CUTOFF);
      const lines = estimates.filter(row => row.profile === profileId);
      assert.equal(lines.length, 2);
      for (const [kind, amount] of [["periodCost","5000"],["periodSales",sales]]) {
        const item = only(lines.filter(row => row.kind === kind), kind);
        assert.deepEqual([item.month,item.project,item.package,item.material,item.currency,item.period_minor],
          [month,ids.project,null,null,"CNY",amount]);
        const basis = kind === "periodSales" ? "QA83销售例外" : "QA83一月复核";
        assert.equal(item.basis, jan ? basis : "QA7独立合成期间预计");
      }
    }
  }

  async function checkJanuaryPreview() {
    await reportScope("T06");
    await at("report-budget-profile").selectOption(ids.january);
    await settle();
    assert.equal(await at("report-budget-month").inputValue(), "2027-01");
    assert.equal(await at("report-budget-cutoff").inputValue(), "2027-01-04");
    assert.equal(await at("report-budget-label").inputValue(), "QA83一月");
    assert.equal(await at("report-budget-label").isDisabled(), true);
    await preview(/月度销售预算/);
    const cells = await at("report-preview-content tbody td").allTextContents();
    assert.deepEqual(cells.slice(4, 6), ["103.45", "50.00"]);
    await at("report-preview-content").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, hot ? "budget-january.png" : "budget-january-cold.png") });
    await checkNewMonth();
    assert.equal(await at("transaction-identity").textContent(), "");
  }

  async function rollBudget() {
    const before = await captureBusiness();
    await reportScope("T06");
    await at("report-budget-profile").selectOption(ids.nextProfile);
    await at("report-budget-next-month").click();
    await settle();
    const cancel = at("report-budget-rollover-cancel");
    await at("report-budget-label").fill("QA83待放弃");
    await cancel.press("Enter");
    const dialog = frame.getByRole("dialog", { name: "取消下月草稿", exact: true });
    await dialog.waitFor();
    const keep = dialog.getByRole("button", { name: "保留下月草稿", exact: true });
    assert.equal(await keep.evaluate(node => node === node.ownerDocument.activeElement), true);
    await keep.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await cancel.evaluate(node => node === node.ownerDocument.activeElement), true);
    assert.equal(await at("report-budget-label").inputValue(), "QA83待放弃");
    await cancel.press("Enter");
    await dialog.getByRole("button", { name: "放弃下月草稿", exact: true }).press("Enter");
    await settle();
    assert.equal(await cancel.isVisible(), false);
    assert.equal(await at("report-budget-profile").inputValue(), ids.nextProfile);
    assert.equal(await at("report-budget-label").inputValue(), "QA7预算乙");
    assert.equal(await at("transaction-identity").textContent(), "");
    await at("report-budget-next-month").press("Enter");
    await settle();
    const summary = await text("report-budget-rollover-summary");
    for (const part of ["QA7预算乙", "budget-2026-12-r2", "2027-01", "来源 2 条", "草稿 2 条"]) assert.ok(summary.includes(part), summary);
    assert.equal(await at("report-budget-month").inputValue(), "2027-01");
    assert.equal(await at("report-budget-revision").inputValue(), "1");
    assert.equal(await at("report-budget-label").inputValue(), "");
    assert.equal(await at("report-budget-cutoff").inputValue(), "");
    assert.equal(await at("report-budget-rollover-basis").inputValue(), "");
    assert.equal(await at("report-budget-rollover-confirm").isChecked(), false);
    const original = at("report-budget-rollover-source");
    if (!await original.evaluate(element => element.open)) await original.locator("summary").click();
    const source = original.locator("tbody tr");
    assert.equal(await source.count(), 2);
    for (const entry of await source.allInnerTexts()) assert.match(entry, /QA7独立合成期间预计/);
    await original.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, "budget-source.png") });
    await after("report-budget-", { label: "QA83一月", cutoff: "2027-01-04", "rollover-basis": "QA83一月复核" });
    await at("report-estimates").getByRole("button", { name: /编辑 .*期间销售预计/ }).click();
    assert.equal(await at("report-estimate-amount").inputValue(), "10000");
    await after("report-estimate-", { amount: "10345", basis: "QA83销售例外" });
    await at("report-estimate-add").click();
    await settle();
    assert.equal(await at("report-budget-rollover-confirm").isChecked(), false);
    await at("report-budget-rollover-confirm").check();
    assert.equal(await at("transaction-identity").textContent(), "");
    assert.deepEqual(await captureBusiness(), before, "起草和复核不得写入旧预算或新月份");
    const saved = await commit("report-budget-save", false);
    ids.january = saved.newIds.budget_profiles.profile;
    assert.ok(ids.january && ![ids.firstProfile,ids.nextProfile].includes(ids.january));
    const inserted = saved.receipt.rows.filter(row => row.operation === "insert");
    assert.deepEqual(inserted.map(row => row.tableId).sort(), [
      bindings.budget_profiles.tableId, bindings.budget_estimates.tableId, bindings.budget_estimates.tableId,
    ].sort());
    const actual = await captureBusiness();
    for (const [entity, source] of Object.entries(before)) {
      if (entity !== "budget_profiles" && entity !== "budget_estimates") continue;
      const prior = new Set(source.rows.map(row => row.id));
      assert.deepEqual(actual[entity].rows.filter(row => prior.has(row.id)), source.rows);
    }
    await expectation("budget-next-month", { requestId: saved.requestId, old:ids.nextProfile,
      added:ids.january, estimates: Object.values(saved.newIds.budget_estimates), changeSetId: saved.receipt.changeSetId });
    await checkJanuaryPreview();
  }

  async function receipt(after, expected) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const replies = await frame.locator("body").evaluate(() => window.__pmvtReportReceipts ?? []);
      const matches = replies.filter(item => item.at >= after && Object.entries(expected).every(([key, value]) => item.result[key] === value));
      if (matches.length) return matches.at(-1).result;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("Real report receipt missing for " + JSON.stringify(expected));
  }

  async function saveNative(name, output, cancel = false, title = "月度销售预算") {
    const target = path.join(owner.controls, name);
    await assert.rejects(fs.stat(target), { code: "ENOENT" }, "Native save must not overwrite previous evidence");
    const marker = Date.now();
    await at("report-save-file").click({ noWaitAfter: true });
    const decision = native(cancel ? "report-cancel" : "report-save", await expectation("reports-picker-" + name, { kind: "report-file", name }));
    assert.deepEqual(JSON.parse(decision.trim()), { invoked: true });
    await watch(at("report-file-state"), cancel ? /宿主已取消/ : /已保存/);
    const response = await receipt(marker, { outputId: output.outputId, state: cancel ? "cancelled" : "succeeded" });
    assert.ok(response.saveId && !saveReceipts.some(item => item.saveId === response.saveId));
    assert.equal(response.committed, !cancel);
    assert.deepEqual(response.source, output.source);
    assert.equal(response.bytes, cancel ? 0 : output.sizeBytes);
    saveReceipts.push(response);
    if (cancel) {
      await assert.rejects(fs.stat(target), { code: "ENOENT" }, "Native cancellation must not create a file");
      return null;
    }
    const content = await fs.readFile(target);
    assert.equal(content.length, response.bytes);
    assert.deepEqual([...content.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
    assert.ok(content.includes(Buffer.from("xl/workbook.xml")) && content.includes(Buffer.from(title)), "Saved XLSX must contain " + title);
    return content;
  }

  async function readEditionFacts(id) {
    const row = await find("report_editions", row => row.id === id);
    const parts = (await rows("report_parts")).filter(item => item.edition === id).sort((a, b) => a.position - b.position);
    assert.equal(parts.length, row.part_count);
    assert.deepEqual(parts.map(item => item.position), parts.map((_, index) => index + 1));
    const payload = parts.map(item => item.payload).join("");
    let json = payload;
    if (payload.startsWith("pmvt-report:")) {
      const [key, version, size, encoded, ...extra] = payload.split(":");
      assert.equal(key, "pmvt-report");
      assert.equal(version, "gzip-v1");
      assert.deepEqual(extra, []);
      assert.match(size, /^[1-9][0-9]{0,7}$/);
      assert.ok(Number(size) <= 32 * 1024 * 1024);
      const bytes = Buffer.from(encoded, "base64");
      assert.equal(bytes.toString("base64"), encoded);
      const decoded = gunzipSync(bytes, { maxOutputLength: Number(size) });
      assert.equal(decoded.length, Number(size));
      json = new TextDecoder("utf-8", { fatal: true }).decode(decoded);
    }
    const frozen = JSON.parse(json);
    assert.equal(frozen.dataset.dataVersion, row.data_version);
    assert.equal(frozen.dataset.templateVersion, row.template_version);
    assert.equal(frozen.dataset.template, row.template);
    assert.equal(frozen.selection.dataVersion, row.data_version);
    assert.ok(Object.keys(frozen.revisions).length > 4);
    return { row, frozen };
  }

  async function freeze(output) {
    const applied = await commit("report-freeze", false);
    const id = applied.newIds.report_editions.edition;
    assert.ok(id);
    await reports("T06");
    const { row, frozen } = await readEditionFacts(id);
    assert.equal(row.artifact_id, output.outputId);
    assert.equal(row.data_version, output.source.dataVersion);
    assert.deepEqual(frozen.dataset.issues, []);
    assert.equal(await at("report-edition").inputValue(), id);
    return id;
  }

  async function archive(id, approve) {
    const target = bindings.report_editions;
    const marker = Date.now();
    await at("report-archive").click({ noWaitAfter: true });
    const fresh = await observed(reply => reply.result?.contract === "vibetable.plugin-query-page.v2" && reply.result.rowGuards?.[id], marker);
    const proof = { kind: "report-archive", tableId: target.tableId, fieldId: target.fields.archive_file, recordId: id, digest: fresh.rowGuards[id] };
    const decision = native(approve ? "report-archive-approve" : "report-archive-reject", await expectation("reports-archive-" + String(approve), proof));
    assert.deepEqual(JSON.parse(decision.trim()), { invoked: true });
    await watch(at("report-file-state"), approve ? /原文件已归档/ : /宿主未确认归档/);
    const response = await receipt(marker, { status: approve ? "succeeded" : "rejected" });
    assert.ok(response.taskId);
  }

  async function compareFrozen() {
    await at("report-edition").selectOption(ids.nextEdition);
    await at("report-compare-with").selectOption(ids.firstEdition);
    await at("report-compare").click();
    await at("report-comparison").waitFor();
    const cells = await at("report-comparison").locator("tbody td").allTextContents();
    assert.match(cells[0], /QA7-P/);
    assert.deepEqual(cells.slice(1, 3), ["90.00", "100.00"]);
    assert.equal(Number(cells[3]), 10);
    assert.deepEqual(cells.slice(4, 6), ["50.00", "50.00"]);
    assert.equal(Number(cells[6]), 0);
  }

  async function attemptRegeneration(discard) {
    const trigger = at("report-regenerate");
    await trigger.click();
    const dialog = frame.getByRole("dialog", { name: "放弃未归档原件" });
    await dialog.waitFor();
    const keep = dialog.getByRole("button", { name: "保留原件", exact: true });
    assert.equal(await keep.evaluate(node => node === node.ownerDocument.activeElement), true);
    if (discard) {
      const marker = Date.now();
      await dialog.getByRole("button", { name: "放弃原件并继续", exact: true }).click();
      await watch(at("report-file-state"), /已从冻结数据重新生成文件/);
      return observed(reply => reply.result?.contract === "vibetable.plugin-output.v1" && reply.result.source, marker);
    }
    await keep.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await trigger.evaluate(node => node === node.ownerDocument.activeElement), true);
    assert.equal(await at("report-archive").isEnabled(), true);
  }

  if (!hot) {
    const seed = await json(checkpoint);
    assert.equal(seed.runId, owner.runId);
    assert.equal(seed.workspaceId, workspace.workspaceId);
    assert.notEqual(seed.startedAtUtc, owner.startedAtUtc, "Report reopen requires another real Host");
    assert.deepEqual(seed.bindings, bindings);
    Object.assign(ids, seed.ids);
    if (verifyMaterialSearch) await check("冷开按图号找回同一条物料，筛选未写入", async () => {
      await materialSearch.catalog("catalog-cold");
      assert.deepEqual(await captureBusiness(), seed.business);
    });
    if (verifyDeliveryDraft) await check("冷重开按真实交付草稿类型继续编辑，取消保留手填日期，放弃可新建指令", async () => {
      const before = await captureBusiness();
      const draft = await find("delivery_documents", row => row.id === ids.deliveryDraft);
      assert.equal(draft.phase, "delivery_draft");
      assert.equal(draft.document_no, "QA90-DRAFT");
      await section("delivery", "delivery-fields");
      await at("delivery-view").selectOption("documents");
      await at("document-list").getByRole("row").filter({ hasText: "QA90-DRAFT" })
        .getByRole("button", { name: "编辑草稿" }).click();
      await checkRegistrationDraftExit({ at, page, owner }, "register-cold.png");
      assert.deepEqual(await captureBusiness(), before);
    });
    if (verifyBudgetRollover) await check("冷重开查看新月预算、原版预计与 T06", async () => {
      await checkJanuaryPreview();
      assert.deepEqual(await captureBusiness(), seed.business);
    });
    await check("冷重开使用封存数据、版本比较，原件确实由宿主取回", async () => {
      assert.deepEqual(await captureBusiness(), seed.business);
      const first = await readEditionFacts(ids.firstEdition), next = await readEditionFacts(ids.nextEdition);
      assert.deepEqual(first.frozen, seed.first.frozen);
      assert.deepEqual(next.frozen, seed.next.frozen);
      await reports("T06");
      await compareFrozen();
      await at("report-edition").selectOption(ids.firstEdition);
      await at("report-view-edition").click();
      await at("report-preview-content").getByRole("heading", { name: /月度销售预算.*冻结数据/ }).waitFor();
      assert.equal(await at("report-generate").isDisabled(), true);
      const marker = Date.now();
      await at("report-reopen-original").click();
      await watch(at("report-file-state"), /已打开归档原件/);
      const opened = await observed(reply => reply.result?.contract === "vibetable.plugin-output.v1" && reply.result.source, marker);
      assert.notEqual(opened.outputId, first.row.artifact_id, "The opened surface handle is distinct from the archived artifact ID");
      assert.equal(opened.source.dataVersion, first.row.data_version);
      const reprint = await saveNative(REPRINT, opened);
      assert.deepEqual(reprint, await fs.readFile(path.join(owner.controls, ORIGINAL)), "Original and cold reprint must have identical bytes");

      const nextMarker = Date.now();
      await at("report-regenerate").click();
      await watch(at("report-file-state"), /已从冻结数据重新生成文件/);
      const rebuilt = await observed(reply => reply.result?.contract === "vibetable.plugin-output.v1" && reply.result.source, nextMarker);
      assert.notEqual(rebuilt.outputId, opened.outputId);
      assert.equal(rebuilt.source.dataVersion, first.row.data_version);
      assert.equal(await at("report-archive").isDisabled(), true);
      await saveNative(REGENERATED, rebuilt);
      assert.deepEqual(await readEditionFacts(ids.firstEdition), first, "Reopen and regeneration cannot change the frozen edition");
      assert.deepEqual(await captureBusiness(), seed.business);
    });
    await page.screenshot({ path: path.join(owner.runRoot, "reports-cold.png"), fullPage: true });
    return { status: "passed-reports-cold", workspaceId: workspace.workspaceId, saveReceipts, frozen: [ids.firstEdition, ids.nextEdition] };
  }

  await assert.rejects(fs.stat(checkpoint), { code: "ENOENT" }, "A completed reports hot seed must be reopened cold");
  await check("原生确认合成目录、列批、计划、部分交付、开票和质保条款", seedBusiness);
  await check("预算草稿待确认、两条预计原子保存、独立修订", seedBudget);
  if (verifyBudgetRollover) await check("已存预算整批起草次月，逐行例外、原子保存和三版复核", rollBudget);
  const business = await captureBusiness();

  await check("六类模板从同一已授权工作区显示真实来源和字段，生成六份 XLSX", async () => {
    await reportScope("T01");
    await at("report-request").selectOption(ids.request);
    await preview(/开票通知单/);
    assert.match(await text("report-preview-content"), /QA7-MAPPED/);
    assert.match(await text("report-preview-content"), /人民币大写/);
    await generate("T01");

    await reportScope("T02");
    await at("report-delivery-kind").selectOption("instruction");
    await at("report-delivery-documents").selectOption(ids.instruction);
    await preview(/发货单.*待确认/);
    assert.match(await text("report-preview-content"), /2026-12-30/);
    await at("report-delivery-kind").selectOption("actual");
    await at("report-delivery-documents").selectOption(ids.actual);
    await preview(/发货单.*已确认实际/);
    assert.match(await text("report-preview-content"), /QA7-MAPPED/);
    assert.match(await text("report-preview-content"), /2026-12-31/);
    assert.equal(await at("report-preview-content").getByRole("columnheader", { name: /金额|价格/ }).count(), 0);
    await generate("T02");

    await reportScope("T03");
    await preview(/交付计划日历/);
    const daily = at("report-preview-content");
    assert.equal(await daily.getByRole("columnheader", { name: "2026-12-31 周四" }).count(), 1);
    assert.equal(await daily.getByRole("columnheader", { name: "2027-01-01 周五" }).count(), 1);
    const dayColumn = (await daily.getByRole("columnheader").allTextContents()).indexOf("2027-01-01 周五");
    assert.ok(dayColumn > 0);
    const columns = await daily.getByRole("columnheader").allTextContents();
    const batchColumn = columns.indexOf("列/批"), groupColumn = columns.indexOf("编组");
    assert.ok(batchColumn >= 0 && groupColumn >= 0);
    const batchRows = label => daily.locator(`tbody tr:has(td:nth-child(${batchColumn + 1}):text-is("${label}"))`);
    const groupA = batchRows("A01");
    assert.equal(Number(await groupA.filter({ hasText: "计划未承接" }).locator("td").nth(dayColumn).textContent()), 4);
    assert.equal(Number(await groupA.filter({ hasText: "指令未执行" }).locator("td").nth(dayColumn).textContent()), 3);
    assert.equal(await batchRows("101").locator("td").nth(groupColumn).innerText(), "16");
    assert.equal(await batchRows("101").count(), 1);
    await generate("T03");

    await reportScope("T04");
    await preview(/计划发货清单.*缺项草稿/);
    assert.match(await text("report-preview-content"), /收货资料待补/);
    await at("report-address").selectOption(ids.address);
    await preview(/计划发货清单/);
    const notes = await at("report-preview-content tbody tr").filter({ hasText: "2027-01-01" }).allTextContents();
    assert.equal(notes.length, 2);
    assert.ok(notes.some(value => /计划未承接.*4 件/.test(value)));
    assert.ok(notes.some(value => /指令未执行.*3 件/.test(value)));
    assert.ok(notes.every(value => value.includes("合成收货人") && value.includes("合成地址")));
    await generate("T04");

    await reportScope("T05");
    const warranty = at("report-warranty-" + ids.pkg);
    await at("report-warranty").locator("xpath=..").locator("summary").click();
    await warranty.selectOption("standard/" + ids.terms);
    await preview(/包件开票记录汇总/);
    assert.match(await caption("原票与归属明细").innerText(), /QA7-INVOICE/);
    assert.match(await caption("名义质保约定").innerText(), /10\.00|10\.000/);
    await generate("T05");

    await reportScope("T06");
    await at("report-budget-profile").selectOption(ids.firstProfile);
    await preview(/月度销售预算/);
    const budget = await at("report-preview-content tbody td").allTextContents();
    assert.deepEqual(budget.slice(4, 6), ["90.00", "50.00"]);
    const firstOutput = await generate("T06");
    assertOnly(["T01", "T02", "T03", "T04", "T05", "T06"], generated.map(item => item.template));
    await saveNative(ORIGINAL, firstOutput, true);
    await saveNative(ORIGINAL, firstOutput);
  });

  const firstOutput = generated.find(item => item.template === "T06");
  await check("冻结首份预算，并在宿主原生窗口拒绝第一次归档", async () => {
    ids.firstEdition = await freeze(firstOutput);
    await archive(ids.firstEdition, false);
  });
  if (verifyOriginalRetention) await check("重新生成时默认聚焦保留原件，Escape 恢复来源按钮和归档入口", () => attemptRegeneration(false));
  await check("原生归档首版，并从下一份预算生成不同原件", async () => {
    await archive(ids.firstEdition, true);
    assert.equal(await at("report-archive").isDisabled(), true);

    await at("report-budget-profile").selectOption(ids.nextProfile);
    await preview(/月度销售预算/);
    const nextOutput = await generate("T06");
    assert.notEqual(nextOutput.source.dataVersion, firstOutput.source.dataVersion);
    ids.nextEdition = await freeze(nextOutput);
  });
  if (verifyOriginalRetention) await check("明确放弃第二版原件后产生新句柄，冻结记录仍指向签发时的原件", async () => {
    const next = (await readEditionFacts(ids.nextEdition)).row;
    const rebuilt = await attemptRegeneration(true);
    assert.notEqual(rebuilt.outputId, next.artifact_id);
    assert.equal(rebuilt.source.dataVersion, next.data_version);
    assert.equal(await at("report-archive").isDisabled(), true);
    assert.equal((await readEditionFacts(ids.nextEdition)).row.artifact_id, next.artifact_id);
  });
  await check("两份冻结预算能比较同范围变化", compareFrozen);
  if (verifyInvoiceRounding) await check("GAC4 同一工作区的两份合成开票通知按原始行舍入并分别输出可打印文件", async () => {
    await reports("T01");
    await at("report-project").selectOption((await find("projects", row => row.code === "QA6-P")).id);
    await at("report-agreement").selectOption((await find("agreements", row => row.code === "QA6-AGR")).id);
    await at("report-package").selectOption((await find("packages", row => row.code === "QA6-PKG1")).id);
    await after("report-", {"period-start":"2026-01-01", "period-end":"2026-12-31", "as-of":CUTOFF});
    const cases = [
      ["QA6-R10", ["102.22"], "102.22", "qa8-one-line.xlsx"],
      ["QA6-R28", ["20.44", "81.77"], "102.21", "qa8-two-lines.xlsx"],
    ];
    for (const [no, amounts, total, filename] of cases) {
      const request = await find("invoice_requests", row => row.request_no === no);
      await at("report-request").selectOption(request.id);
      await preview(/开票通知单/);
      const table = caption("通知明细");
      assert.deepEqual(await table.locator("tbody tr td:nth-child(7)").allTextContents(), amounts);
      assert.equal(await table.locator("tfoot tr td").nth(6).textContent(), total);
      await saveNative(filename, await generate("T01"), false, "开票通知单");
    }
  });
  await check("所有六类导出及两次冻结只增报表产物，原业务和预算依据完全保全", async () => {
    const first = await readEditionFacts(ids.firstEdition), next = await readEditionFacts(ids.nextEdition);
    assert.equal((await rows("report_editions")).length, 2);
    assert.deepEqual(await captureBusiness(), business);
    await fs.writeFile(checkpoint, JSON.stringify({ runId: owner.runId, workspaceId: workspace.workspaceId,
      startedAtUtc: owner.startedAtUtc, bindings, business, ids, first, next }, null, 2), { flag: "wx" });
  });
  await page.screenshot({ path: path.join(owner.runRoot, "reports-hot.png"), fullPage: true });
  return { status: "passed-reports-hot", workspaceId: workspace.workspaceId, generated, saveReceipts, frozen: [ids.firstEdition, ids.nextEdition] };
}
