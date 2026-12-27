import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { measurePluginViewport } from "./visual-viewport.mjs";
import { awaitPreparedRequestId, logicalRows, physicalFields, quantityUnits } from "./delivery-flow.mjs";

export const invoiceEntities = ["invoice_requests", "invoice_request_lines", "invoice_request_sources", "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments"];
export const invoicePhases = ["invoice-hot", "invoice-cold", "invoice-allocation-hot", "invoice-allocation-cold", "invoice-correction-hot", "invoice-correction-cold"];
const only = (items, label) => { assert.equal(items.length, 1, label); return items[0]; };
/** 票面行身份只认持久 order（canonical lineIds 同序），不信任记录迭代序。 */
export function orderedFaceLines(lines) { return [...lines].sort((a, b) => a.order - b.order); }
export function faceLineByOrder(lines, order) { return only(lines.filter(line => line.order === order), "One face line with persistent order " + order); }
const json = async file => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const signedQuantity = value => String(value).startsWith("-") ? -quantityUnits(String(value).slice(1)) : quantityUnits(value);
const fields = {
  projects: ["code", "name"], parties: ["code"], agreements: ["code", "currency"], packages: ["code", "project"], materials: ["code", "unit"],
  obligations: ["source_key", "package", "material", "quantity"],
  invoice_requests: ["request_no", "direction", "date", "status", "currency", "package", "agreement", "customer_code"],
  invoice_request_lines: ["request", "order", "basis", "quantity", "net_amount", "tax_amount", "gross_amount", "material", "material_name", "material_unit", "customer_material_code", "unit_price", "inclusive_unit_price", "tax_rate", "tax_basis"],
  invoice_request_sources: ["request_line", "source_kind", "obligation", "quantity", "net_amount", "tax_amount", "gross_amount", "project", "package", "agreement", "original_blue_allocation"],
  actual_invoices: ["invoice_no", "invoice_code", "direction", "date", "currency", "sign_convention", "original_invoice", "package", "agreement", "latest_evidence"],
  actual_invoice_lines: ["invoice", "order", "face_name", "face_spec", "face_unit", "material", "red_kind", "quantity", "unit_price", "tax_rate", "net_amount", "tax_amount", "gross_amount"],
  invoice_allocations: ["invoice", "actual_line", "owner_kind", "application_source", "original_blue_allocation", "quantity", "net_amount", "tax_amount", "gross_amount", "project", "package", "agreement", "obligation", "plan_item", "plan_version", "column_batch"],
  invoice_adjustments: ["type", "evidence", "date", "request", "request_source", "actual_invoice", "actual_allocation", "close_remaining", "quantity", "net_amount", "tax_amount", "gross_amount"],
};

export function assertInvoiceConservation(line, allocations, direction = "blue", convention = "signed") {
  const sign = direction === "red" && convention === "magnitude" ? -1n : 1n;
  for (const field of ["net_amount", "tax_amount", "gross_amount"]) {
    assert.equal(allocations.reduce((sum, item) => sum + BigInt(item[field]), 0n), sign * BigInt(line[field]), field + " must be allocated from the saved face, never repriced");
  }
  assert.equal(BigInt(line.net_amount) + BigInt(line.tax_amount), BigInt(line.gross_amount));
  const quantity = line.red_kind === "priceDiscount" ? 0n : sign * signedQuantity(line.quantity);
  assert.equal(allocations.reduce((sum, item) => sum + signedQuantity(item.quantity), 0n), quantity);
}
const effectKey = row => JSON.stringify([row.tableId, row.recordId, row.operation]);
const logicalEffect = (row, bindings) => ({ tableId: bindings[row.entity].tableId, recordId: row.id, operation: row.operation });
function assertIntentRow(actual, expected) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), "Recovery must inspect every expected logical field");
  for (const [key, value] of Object.entries(expected)) {
    if (value !== null && ["quantity", "unit_price", "tax_rate"].includes(key)) {
      const scale = key === "quantity" ? 3 : key === "unit_price" ? 4 : 6;
      const units = item => { assert.equal(typeof item,"string"); assert.match(item,/^-?\d+(?:\.\d+)?$/); const [whole,fraction=""]=item.replace(/^-/ ,"").split("."); assert.ok(fraction.length<=scale); return (item.startsWith("-")?-1n:1n)*(BigInt(whole)*10n**BigInt(scale)+BigInt(fraction.padEnd(scale,"0"))); };
      assert.equal(units(actual[key]),units(value),"Unexpected recovery value: "+key);
    } else if (value !== null && ["net_amount", "tax_amount", "gross_amount"].includes(key)) { assert.equal(typeof actual[key],"string");assert.match(actual[key],/^-?\d+$/);assert.equal(BigInt(actual[key]),BigInt(value),"Unexpected recovery value: "+key); }
    else if (value !== null && key === "date") { assert.match(actual[key],/^\d{4}-\d\d-\d\d(?: 00:00:00\.000Z)?$/); assert.equal(actual[key].slice(0,10),value.slice(0,10)); }
    else assert.deepEqual(actual[key],value,"Unexpected recovery value: "+key);
  }
}
export function invoiceRecoveryIntent(phase, snapshot, seen, preview, bindings) {
  const created = entity => only(Object.values(preview.newIds[entity] ?? {}),"One intended new "+entity);
  const rows = [], related = [];
  if (phase === "invoice-hot") {
    const invoice=created("actual_invoices"),line=created("actual_invoice_lines");
    rows.push({entity:"actual_invoices",id:invoice,operation:"insert",values:{id:invoice,invoice_no:"QA6-UNKNOWN",invoice_code:"",direction:"blue",date:"2026-03-01",currency:"CNY",sign_convention:"magnitude",original_invoice:null,package:null,agreement:seen.agreement,latest_evidence:null}});
    rows.push({entity:"actual_invoice_lines",id:line,operation:"insert",values:{id:line,invoice,order:1,face_name:"合成开票配件长名称（仅用于换行与票面保全）",face_spec:"QA6-原票规格",face_unit:"件",material:null,red_kind:null,quantity:"1",unit_price:"10",tax_rate:"0",net_amount:"1000",tax_amount:"0",gross_amount:"1000"}});
    related.push({entity:"agreements",id:seen.agreement,operation:"update"});
  } else {
    const invoice=only(snapshot.actual_invoices.filter(row=>row.id===seen.unknown),"Registered original invoice"),line=only(snapshot.actual_invoice_lines.filter(row=>row.invoice===invoice.id),"Registered original line");
    if (phase === "invoice-allocation-hot") {
      const id=created("invoice_allocations");
      rows.push({entity:"invoice_allocations",id,operation:"insert",values:{id,invoice:invoice.id,actual_line:line.id,owner_kind:"project",application_source:null,original_blue_allocation:null,quantity:"1",net_amount:"1000",tax_amount:"0",gross_amount:"1000",project:seen.project,package:null,agreement:null,obligation:null,plan_item:null,plan_version:null,column_batch:null}});
      for(const [entity,id] of [["actual_invoices",invoice.id],["actual_invoice_lines",line.id],["projects",seen.project]])related.push({entity,id,operation:"update"});
    } else {
      assert.equal(phase,"invoice-correction-hot");const id=created("invoice_adjustments");
      rows.push({entity:"actual_invoices",id:invoice.id,operation:"update",values:{...invoice,date:"2026-03-02",latest_evidence:id}});
      rows.push({entity:"invoice_adjustments",id,operation:"insert",values:{id,type:"correctInvoice",evidence:"QA6-更正依据保留原票身份",date:null,request:null,request_source:null,actual_invoice:invoice.id,actual_allocation:null,close_remaining:false,quantity:"0",net_amount:"0",tax_amount:"0",gross_amount:"0"}});
    }
  }
  for(const row of rows)assert.equal((snapshot[row.entity]??[]).filter(item=>item.id===row.id).length,row.operation==="insert"?0:1,"Intended insert/update identity conflicts with the hot snapshot");
  const effects=preview.effects.map(({tableId,recordId,operation})=>({tableId,recordId,operation}));
  const allowed=new Set([...rows,...related].map(row=>effectKey(logicalEffect(row,bindings))));
  assert.equal(new Set(effects.map(effectKey)).size,effects.length,"Duplicate prepared effect");
  for(const effect of effects)assert.ok(allowed.has(effectKey(effect)),"Prepared effect exceeds the explicit business intention: "+effectKey(effect));
  for(const row of rows)assert.ok(effects.some(effect=>effectKey(effect)===effectKey(logicalEffect(row,bindings))),"Prepared request omitted an intended mutation");
  return {rows,effects};
}
export function assertQualificationPreserved(before, actual) {
  assert.deepEqual(Object.keys(actual).sort(),Object.keys(before).sort(),"Every original table must be inspected");
  for(const [entity,original] of Object.entries(before)) {
    assert.deepEqual(actual[entity].fields,original.fields,entity+" original canonical schema or user extension changed");
    for(const row of original.rows)assert.deepEqual(only(actual[entity].rows.filter(item=>item.id===row.id),entity+" original row missing/duplicated"),row,entity+" original fields, null/text or user extension changed");
  }
}
export function assertQualificationRecovery(before,actual,proof,bindings) {
  assertQualificationPreserved(before,actual);
  for(const [entity,original] of Object.entries(before)) {
    const known=new Set(original.rows.map(row=>row.id));
    for(const row of actual[entity].rows.filter(row=>!known.has(row.id)))assert.ok(proof.receipt.rows.some(effect=>effect.tableId===bindings[entity].tableId&&effect.recordId===row.id&&effect.operation==="insert"),entity+" gained a row outside the recovered receipt");
  }
}
export function assertInvoiceRecovery(seed, proof, actual, bindings, owner, workspaceId) {
  assert.equal(seed.runId, owner.runId); assert.equal(seed.workspaceId, workspaceId);
  assert.notEqual(seed.startedAtUtc, owner.startedAtUtc, "Recovery must use another real Host process");
  assert.deepEqual(seed.bindings, bindings);
  assert.equal(proof.requestId, seed.pendingRequestId); assert.equal(proof.workspaceId, workspaceId);
  assert.equal(proof.status, "applied"); assert.equal(proof.receipt.status, "applied");
  assert.ok(proof.receipt.changeSetId && proof.receipt.rows.length);
  assert.ok(seed.intent?.rows.length,"Recovery requires a saved explicit business intention");
  assert.deepEqual(proof.receipt.rows.map(effectKey).sort(),seed.intent.effects.map(effectKey).sort(),"Receipt must match the exact prepared table/id/operation boundary");
  for (const entity of Object.keys(seed.snapshot)) {
    const intended=seed.intent.rows.filter(row=>row.entity===entity),changed=new Set(intended.map(row=>row.id));
    assert.deepEqual(actual[entity].filter(row=>!changed.has(row.id)),seed.snapshot[entity].filter(row=>!changed.has(row.id)),entity+" unrelated facts changed during recovery");
    for(const row of intended)assertIntentRow(only(actual[entity].filter(item=>item.id===row.id),entity+" intended row must exist exactly once"),row.values);
  }
}

/** Seeds only through the released 0.4 UI; no new invoice model is involved. */
export async function seedInvoicePredecessor({ frame, confirmTransaction }) {
  const at = id => frame.locator("#" + id);
  await frame.locator('[data-section="projects"]').click();
  const pkgForTerms=await at("terms-package option").filter({hasText:"QA4-PKG"}).getAttribute("value");
  const agreement=await at("terms-basis option").filter({hasText:/^QA4-AGR ·/}).getAttribute("value");
  assert.ok(pkgForTerms&&agreement);
  const priorDrafts=new Set(await at("terms-draft option").evaluateAll(options=>options.map(option=>option.value)));
  await at("terms-draft").selectOption("");await at("terms-package").selectOption(pkgForTerms);await at("terms-basis").selectOption(agreement);await at("terms-kind").selectOption("standard");await at("terms-common-base").fill("100");
  await at("terms-warranty-duration").fill("12");await at("terms-warranty-unit").selectOption("month");await at("terms-warranty-start").selectOption("acceptance");
  for(const [index,ratio] of ["0.1","0.4","0.3","0.15","0.05"].entries())await at("terms-r"+(index+1)).fill(ratio);
  await at("terms-g5").setChecked(true);await at("terms-e5").selectOption("warranty_end");await at("terms-d5").fill("0");
  await at("terms-save").click();await awaitPreparedRequestId(frame);await confirmTransaction(false);
  const draft=only((await at("terms-draft option").evaluateAll(options=>options.map(option=>({id:option.value,label:option.textContent})))).filter(option=>option.label.includes("QA4-PKG")&&!priorDrafts.has(option.id)),"One formal old terms draft");
  await at("terms-draft").selectOption(draft.id);await at("terms-confirm:not([disabled])").click();await awaitPreparedRequestId(frame);await confirmTransaction(false);
  await frame.locator('[data-section="delivery"]').click();
  await frame.locator("#delivery-fields:not([disabled])").waitFor({ state: "attached" });
  await at("delivery-view").selectOption("editor"); await at("delivery-mode").selectOption("register");
  const pkg = await at("delivery-package option").filter({ hasText: "QA-QUAL-PACKAGE" }).getAttribute("value");
  assert.ok(pkg); await at("delivery-package").selectOption(pkg);
  await at("document-no").fill("QA6-OLD-ACTUAL"); await at("actual-date").fill("2026-01-10");
  const material = await at("line-material option").filter({ hasText: "QA-QUAL-MATERIAL" }).getAttribute("value");
  assert.ok(material); await at("line-material").selectOption(material);
  for (const price of ["", "0"]) {
    await at("line-purpose").selectOption(price === "" ? "normal" : "gift");
    await at("line-quantity").fill("1"); await at("line-price").fill(price); await at("line-rate").fill(price === "" ? "" : "0");
    await at("line-currency").selectOption("CNY"); await at("line-tax").selectOption("exclusive"); await at("line-add").click();
  }
  await at("delivery-confirm").click(); await awaitPreparedRequestId(frame); await confirmTransaction(false);
}

/** Real formal UI writes; hostRead is read-only and restricted to observed canonical bindings. */
export async function runInvoiceFlow({ page, frame, owner, bindings, hostRead, observeTable, check, saveRecord, confirmTransaction, interruptApplied, presentationFrame, qualificationCapture, qualificationBaseline }) {
  assert.match(owner.runId, /^[a-f0-9]{32}$/);
  assert.equal(path.resolve(owner.runRoot), path.resolve(import.meta.dirname, "../../.ai-flow/runtime/e2e", owner.runId));
  assert.equal(path.resolve(owner.dataRoot), path.resolve(owner.runRoot, "local-data"));
  for (const entity of invoiceEntities) assert.ok(bindings[entity]?.tableId, "Formal invoice model must be completed");
  const registry = await json(path.join(owner.dataRoot, "shell/workspace-registry-v2.json"));
  const workspace = only(registry.workspaces, "One owned workspace");
  assert.ok(path.resolve(workspace.selectedRoot).startsWith(path.resolve(owner.dataRoot) + path.sep));
  assert.equal((await json(path.join(workspace.selectedRoot, ".vibetable/workspace.json"))).workspaceId, workspace.workspaceId);
  const phase = owner.phase.replace("qualification-", ""), cold = phase.endsWith("-cold"), visual = phase === "invoice-visual";
  const stateFile = path.join(owner.runRoot, "invoice-flow-state.json"), shapes = {}, receipts = [], measurements = [];
  const seen = phase === "invoice-hot" ? {} : (await json(stateFile)).seen;
  const at = id => frame.locator("#" + id);
  async function rows(entity) {
    const binding = bindings[entity]; assert.ok(binding, entity); observeTable(binding.tableId);
    if (!shapes[entity]) shapes[entity] = physicalFields(await hostRead("schema.getTable", { tableId: binding.tableId }), binding, fields[entity], entity);
    const reply = await hostRead("query.page", { tableId: binding.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } });
    assert.ok(reply.rows.length < 100, "Refusing truncated invoice evidence: " + entity);
    return logicalRows(reply.rows, shapes[entity], entity);
  }
  const find = async (entity, predicate) => only((await rows(entity)).filter(predicate), entity);
  async function snapshot() { const result = {}; for (const entity of Object.keys(fields)) result[entity] = await rows(entity); return result; }
  async function section(view) {
    await frame.locator('[data-section="invoicing"]').click(); await at("invoice-refresh:not([disabled])").waitFor({ state: "attached", timeout: 120000 });
    if (view) await at("invoice-view").selectOption(view);
  }
  async function commit(button = "invoice-save", keyboard = false) {
    if (keyboard) await at("invoice-number").press("Control+Enter");
    else await at(button).click();
    const requestId = await awaitPreparedRequestId(frame);
    const invoice = button.startsWith("invoice-");
    await confirmTransaction(false, {returnToProjects: !invoice});
    if (invoice) {
      assert.equal(await frame.locator('[data-section="invoicing"]').getAttribute("aria-pressed"), "true");
      assert.equal(await at("error").textContent(), "");
    }
    const result = await frame.locator("body").evaluate((_, id) => window.__pmvtModelEvidence?.map(item => item.reply?.result).filter(reply => reply?.requestId === id && reply.status === "applied").at(-1), requestId);
    assert.equal(result?.workspaceId, workspace.workspaceId); assert.equal(result.receipt.status, "applied");
    receipts.push({ requestId, changeSetId: result.receipt.changeSetId }); return result;
  }
  async function rejectBeforePreview(button, message) {
    const preparedIds = () => frame.locator("body").evaluate(() => window.__pmvtModelEvidence
      .filter(({ reply }) => reply?.result?.contract === "vibetable.plugin-transactions.v1" && reply.result.status === "prepared")
      .map(({ reply }) => reply.result.requestId));
    const before = await preparedIds();
    assert.equal(await at("error").textContent(), "", "A previous error must not satisfy this rejection");
    assert.equal(await at("transaction-identity").textContent(), "");
    await at(button).click();
    await at("error").filter({ hasText: message }).waitFor({ state: "visible" });
    await frame.locator('#workspace[aria-busy="false"]').waitFor({ state: "attached" });
    assert.deepEqual(await preparedIds(), before, "Local validation must not prepare a transaction");
    assert.equal(await at("transaction-identity").textContent(), "");
  }
  async function begin(view, number, { red = false, pkg = seen.pkg, original = "" } = {}) {
    await section(view); await at("invoice-new").click();
    await at("invoice-number").fill(number); await at("invoice-date").fill("2026-03-01");
    await at("invoice-currency").selectOption("CNY"); await at("invoice-agreement").selectOption(seen.agreement);
    await at("invoice-package").selectOption(pkg ?? ""); await at("invoice-direction").selectOption(red ? "red" : "blue");
    if (view === "requests") await at("invoice-customer").fill("QA6-CUSTOMER-SNAPSHOT");
    else { await at("invoice-convention").selectOption("magnitude"); await at("invoice-original").selectOption(original); }
  }
  async function line(q, { actual = false, price = "10", net = "100", tax = "0", gross = net, redKind = "", material = seen.material, customer = "QA6-CUSTOMER-A", inclusive = "", rate = "0", basis = "quantity" } = {}) {
    const face = "合成开票配件长名称（仅用于换行与票面保全）";
    if (actual) {
      // 真实票面名称/单位/数量先于内部物料映射录入：选择（material）或取消（null）映射后原件票面必须原样保留。
      await at("invoice-line-name").fill(face); await at("invoice-line-unit").fill("件"); await at("invoice-line-quantity").fill(q);
      await at("invoice-line-material").selectOption(material ?? "");
      assert.deepEqual(await Promise.all(["invoice-line-name", "invoice-line-unit", "invoice-line-quantity"].map(id => at(id).inputValue())), [face, "件", q], "Selecting or clearing the internal material mapping must keep the original invoice face");
    } else {
      await at("invoice-line-material").selectOption(material ?? ""); await at("invoice-line-name").fill(face);
      await at("invoice-line-unit").fill("件"); await at("invoice-line-basis").selectOption(basis); await at("invoice-line-quantity").fill(q);
    }
    await at("invoice-line-price").fill(price); await at("invoice-line-rate").fill(price === "" ? "" : rate);
    if (actual) {
      await at("invoice-line-spec").fill("QA6-原票规格"); await at("invoice-line-kind").selectOption(redKind);
      for (const [id, amount] of [["invoice-line-net", net], ["invoice-line-tax-amount", tax], ["invoice-line-gross", gross]]) await at(id).fill(amount);
    } else {
      if (basis === "amount") for (const [id, amount] of [["invoice-line-net", net], ["invoice-line-tax-amount", tax], ["invoice-line-gross", gross]]) await at(id).fill(amount);
      await at("invoice-line-customer").fill(customer); await at("invoice-line-inclusive").fill(inclusive); await at("invoice-line-tax").selectOption("exclusive"); }
    await at("invoice-line-add").click();
  }
  async function source(q, obligation = seen.source, anchor = "") {
    await at("invoice-source-kind").selectOption(anchor ? "originalBlue" : "obligation");
    await at("invoice-source-target").selectOption(anchor ? "ial_" + anchor : obligation); await at("invoice-source-quantity").fill(q); await at("invoice-source-add").click();
  }
  async function request(no, quantities, { pkg = seen.pkg, obligation = seen.source, price = "10", redAnchor = "", rate = "0" } = {}) {
    await begin("requests", no, { pkg, red: !!redAnchor });
    for (const q of quantities) { await line(q, { price, rate }); await source(q, obligation, redAnchor); }
    await commit(); return find("invoice_requests", row => row.request_no === no);
  }
  async function actual(no, quantities, amounts, options = {}) {
    await begin("actual", no, options);
    for (let i = 0; i < quantities.length; i++) await line(quantities[i], { actual: true, net: amounts[i], ...options });
    await commit(); return find("actual_invoices", row => row.invoice_no === no);
  }
  async function show(view, no) {
    await section(view);
    await at("invoice-list").locator("tr").filter({ has: frame.getByRole("cell", { name: no, exact: true }) }).getByRole("button", { name: "查看", exact: true }).click();
  }
  async function faceLines(no) {
    const invoice = await find("actual_invoices", row => row.invoice_no === no);
    return orderedFaceLines((await rows("actual_invoice_lines")).filter(line => line.invoice === invoice.id));
  }
  async function allocationForm(no, order, target, q, { kind = "requestSource", anchor = "", amount = "", taxAmount = "0", grossAmount = amount } = {}) {
    const lines = await faceLines(no), line = faceLineByOrder(lines, order);
    await show("actual", no);
    const detail = at("invoice-detail");
    assert.deepEqual(await detail.locator("tr[data-line-order]").evaluateAll(trs => trs.map(tr => tr.dataset.lineOrder)), lines.map(item => String(item.order)), "Detail must list face lines by the persisted order");
    const row = detail.locator(`tr[data-line-order="${order}"]`);
    const shown = /(-?\d+(?:\.\d+)?)\s/.exec(await row.locator("td").nth(1).textContent());
    assert.ok(shown && signedQuantity(shown[1]) === signedQuantity(line.quantity), "The selected detail row must show the persisted face quantity of line " + line.id);
    await row.getByRole("button", { name: "分配此行", exact: true }).click();
    await at("invoice-owner-kind").selectOption(kind); await at("invoice-owner-target").selectOption(kind === "requestSource" ? "rs_" + target : target);
    if (anchor) await at("invoice-anchor").selectOption("ial_" + anchor);
    if (amount !== "") {
      assert.equal(q, "0", "Amount-only allocation has no quantity input");
      await at("invoice-covered-net").fill(amount); await at("invoice-covered-gross").fill(grossAmount); await at("invoice-covered-tax").fill(taxAmount);
      if (kind === "requestSource") await at("invoice-fulfill-evidence").fill("QA6-归属同事务兑现明确金额");
    } else await at("invoice-covered-quantity").fill(q);
  }
  async function allocate(no, order, target, q, options) {
    const line = faceLineByOrder(await faceLines(no), order);
    const before = new Set((await rows("invoice_allocations")).filter(a => a.actual_line === line.id).map(a => a.id));
    await allocationForm(no, order, target, q, options);
    const result = await commit("invoice-allocate");
    const created = only((await rows("invoice_allocations")).filter(a => a.actual_line === line.id && !before.has(a.id)), "One new allocation attributed to the exact selected face line");
    assert.equal(created.invoice, line.invoice);
    return result;
  }
  async function requestSources(no) {
    const request = await find("invoice_requests", row => row.request_no === no);
    const lines = (await rows("invoice_request_lines")).filter(line => line.request === request.id).sort((a,b) => a.order-b.order);
    return (await rows("invoice_request_sources")).filter(source => lines.some(line => line.id === source.request_line)).sort((a,b) => lines.findIndex(line => line.id === a.request_line) - lines.findIndex(line => line.id === b.request_line));
  }
  async function conserved(no) {
    const invoice = await find("actual_invoices", row => row.invoice_no === no);
    const allocations = await rows("invoice_allocations");
    for (const line of (await rows("actual_invoice_lines")).filter(line => line.invoice === invoice.id))
      assertInvoiceConservation(line, allocations.filter(item => item.actual_line === line.id), invoice.direction, invoice.sign_convention);
  }
  async function interrupt(button) {
    await at(button).click(); const pendingRequestId = await awaitPreparedRequestId(frame);
    const before=await snapshot();
    const preview=await frame.locator("body").evaluate((_,id)=>window.__pmvtModelEvidence?.map(item=>item.reply?.result).filter(reply=>reply?.requestId===id&&reply.status==="prepared").at(-1),pendingRequestId);
    assert.ok(preview,"The real prepared request must be observed before interruption");
    const intent=invoiceRecoveryIntent(phase,before,seen,preview,bindings);
    const qualificationBefore=await qualificationCapture();assertQualificationPreserved(qualificationBaseline,qualificationBefore);
    const checkpoint = { intent, qualificationBefore, runId: owner.runId, workspaceId: workspace.workspaceId, startedAtUtc: owner.startedAtUtc, pid: owner.pid, bindings, seen, pendingRequestId, snapshot: before };
    await fs.writeFile(path.join(owner.runRoot, phase + "-seed.json"), JSON.stringify(checkpoint, null, 2), { flag: "wx" });
    await fs.writeFile(stateFile, JSON.stringify({ seen }, null, 2));
    assert.equal(typeof interruptApplied, "function"); await interruptApplied(pendingRequestId);
  }
  async function verify() {
    assert.deepEqual((await rows("invoice_request_lines")).filter(line=>seen.notices.some(saved=>saved.id===line.id)),seen.notices,"Actual invoice grouping and allocations cannot rewrite saved notices");
    for (const no of ["QA6-TWO-4", "QA6-TWO-6", "QA6-COMBINED", "QA6-CROSS", "QA6-DIFFERENCE", "QA6-PARTIAL", "QA6-RED", "QA6-DISCOUNT"]) await conserved(no);
    const sources = await requestSources("QA6-DIFF-REQUEST"), allocations = await rows("invoice_allocations");
    assert.equal(sources.reduce((sum,s) => sum + quantityUnits(s.quantity),0n), 10000n);
    assert.equal(allocations.filter(a => sources.some(s => s.id === a.application_source)).reduce((sum,a) => sum + signedQuantity(a.quantity),0n),10000n);
    await show("requests", "QA6-DIFF-REQUEST"); assert.match(await at("invoice-detail").textContent(), /剩余 0(?:\.0+)?；金额分差/); assert.match(await at("invoice-detail").textContent(), /0\.01/);
    await show("requests", "QA6-R10"); assert.match(await at("invoice-detail").textContent(), /剩余 0(?:\.0+)?；/, "Real red invoices cannot reopen the original blue request");
    const cross = await find("actual_invoices", i => i.invoice_no === "QA6-CROSS"), crossAllocations = allocations.filter(a => a.invoice === cross.id);
    assert.deepEqual([...new Set(crossAllocations.map(a => a.package))].sort(), [seen.pkg,seen.pkg2].sort()); assert.ok(crossAllocations.every(a => a.agreement === seen.agreement));
    for (const no of ["QA6-UNMAPPED", "QA6-MISSING-BLUE", "QA6-EXCESS-RED"]) {
      const invoice = await find("actual_invoices", i => i.invoice_no === no); assert.equal(allocations.filter(a => a.invoice === invoice.id).length,0);
    }
    const orphan = await find("actual_invoices", i => i.invoice_no === "QA6-MISSING-BLUE"); assert.equal(orphan.original_invoice,null);
    const anchor = only(allocations.filter(a => a.id === seen.anchor), "Original blue allocation");
    const reds = allocations.filter(a => a.original_blue_allocation === anchor.id);
    assert.ok(reds.length>=2);for(const red of reds)for(const key of ["project","package","agreement"])assert.equal(red[key],anchor[key],"Explicit original blue snapshots must carry into red attribution: "+key);
    for (const key of ["net_amount","tax_amount","gross_amount"]) assert.ok(reds.reduce((sum,a) => sum + (BigInt(a[key]) < 0n ? -BigInt(a[key]) : BigInt(a[key])),0n) <= BigInt(anchor[key]), "Mixed red reasons share " + key);
    assert.ok(reds.reduce((sum,a) => sum - signedQuantity(a.quantity),0n) <= quantityUnits(anchor.quantity));
    const discount = await find("actual_invoices", i => i.invoice_no === "QA6-DISCOUNT");
    const discountSources=await requestSources("QA6-DISCOUNT-REQUEST"), fulfilled=(await rows("invoice_adjustments")).filter(event=>event.type==="fulfillAmount"&&discountSources.some(source=>source.id===event.request_source));
    assert.equal(fulfilled.length,1);assert.equal(fulfilled[0].evidence,"QA6-归属同事务兑现明确金额");assert.ok(allocations.some(allocation=>allocation.id===fulfilled[0].actual_allocation&&allocation.invoice===discount.id));
    assert.equal(quantityUnits((await find("actual_invoice_lines", l => l.invoice === discount.id)).quantity),4000n);
    assert.ok(allocations.filter(a => a.invoice === discount.id).every(a => signedQuantity(a.quantity) === 0n));
  }
  async function photographs() {
    for (const [label, theme] of [["浅色","light"],["深色","dark"]]) {
      if (await frame.locator("html").getAttribute("data-theme") !== theme) frame = await presentationFrame(label);
      await show("actual", "QA6-COMBINED");
      for (const width of [1120,692]) {
        for (const view of ["detail","list","editor"]) {
          if(view==="editor") {
            await at("invoice-new").click(); await at("invoice-number").fill("QA6-UNSAVED-VISUAL");
            await at("invoice-currency").selectOption("CNY");
            await line("10",{actual:true,net:"99.99",tax:"13",gross:"112.99"});
            const amounts=await at("invoice-edit-lines").locator("tr td:nth-child(5)").textContent();
            for(const amount of ["99.99 CNY","13.00 CNY","112.99 CNY"]) assert.ok(amounts.includes(amount),"Editor displays major-unit amounts with currency");
          }
          const selector=view==="detail"?"#invoice-detail table":view==="list"?"#invoice-list-wrap":"#invoice-editor";
          const target = frame.locator(selector);
          const geometry = await measurePluginViewport(page, frame, { width, height: 596 }, async () => {
            await target.scrollIntoViewIfNeeded();
            if (view === "detail") {
              await target.evaluate(async el => {
                el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
                await new Promise(resolve => el.ownerDocument.defaultView.requestAnimationFrame(resolve));
              });
            }
            return target.evaluate(el => {
              const doc = el.ownerDocument, win = doc.defaultView, html = doc.documentElement;
              const box = el.getBoundingClientRect(), ancestors = [];
              for (let node = el; node; node = node.parentElement) {
                const r = node.getBoundingClientRect(), css = win.getComputedStyle(node);
                ancestors.push({
                  id: node.id, top: r.top, bottom: r.bottom, height: r.height,
                  clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
                  overflowX: css.overflowX, overflowY: css.overflowY,
                  fontFamily: css.fontFamily, fontSize: css.fontSize, lineHeight: css.lineHeight,
                });
              }
              return {
                width: html.clientWidth, height: html.clientHeight, scrollWidth: doc.body.scrollWidth,
                theme: html.dataset.theme, top: box.top, bottom: box.bottom, ancestors,
              };
            });
          });
          measurements.push({ view, ...geometry });
          assert.equal(geometry.width, width);
          assert.equal(geometry.height, 596);
          assert.equal(geometry.theme, theme);
          assert.ok(geometry.scrollWidth <= width + 1, "Only local tables may scroll horizontally");
          if(view==="detail") {
            assert.ok(geometry.top>=0&&geometry.bottom<=596, `Saved detail must fit the actual iframe: ${JSON.stringify(geometry)}`);
            const numbers=await frame.locator("#invoice-detail td").evaluateAll(cells=>cells.filter(cell=>/^\d+(?:\.\d+)?(?: (?:CNY|件))?$/.test(cell.textContent.trim())).map(cell=>{const range=cell.ownerDocument.createRange();range.selectNodeContents(cell);return{text:cell.textContent,lines:new Set([...range.getClientRects()].map(rect=>rect.top)).size};}));
            assert.ok(numbers.length>=3&&numbers.every(cell=>cell.lines===1),"Quantities and money must not break across lines: "+JSON.stringify(numbers));
          }
          if(view==="list") {
            const dates=await at("invoice-list").locator("td").evaluateAll(cells=>cells.filter(cell=>/^\d{4}-\d\d-\d\d$/.test(cell.textContent.trim())).map(cell=>{const range=cell.ownerDocument.createRange();range.selectNodeContents(cell);return new Set([...range.getClientRects()].map(rect=>rect.top)).size;}));
            assert.ok(dates.length&&dates.every(lines=>lines===1),"Saved dates must not break across lines");
          }
          const file=`${phase}-${view}-${theme}-${width}.png`; await page.screenshot({path:path.join(owner.runRoot,file),fullPage:true});
          if(view==="editor") { await at("invoice-discard").click(); await at("leave").waitFor(); await at("leave-cancel").press("Escape"); assert.equal(await at("leave").isVisible(),false); assert.equal(await at("invoice-number").inputValue(),"QA6-UNSAVED-VISUAL"); await at("invoice-discard").click(); await at("leave-confirm").click(); }
        }
      }
    }
    await fs.writeFile(path.join(owner.runRoot,phase+"-measurements.json"),JSON.stringify(measurements,null,2));
  }
  if (cold) {
    const hot=phase.replace(/-cold$/,"-hot"), seed=await json(path.join(owner.runRoot,hot+"-seed.json")), proof=await json(path.join(owner.runRoot,hot+"-interrupted-receipt.json"));
    await check("同工作区冷进程核验原请求一次应用、完整canonical与无关事实保全",async()=>{
      assertInvoiceRecovery(seed,proof,await snapshot(),bindings,owner,workspace.workspaceId);
      const oldTables=await qualificationCapture();assertQualificationPreserved(qualificationBaseline,oldTables);assertQualificationRecovery(seed.qualificationBefore,oldTables,proof,bindings);
      if(phase==="invoice-cold") {const invoice=await find("actual_invoices",i=>i.invoice_no==="QA6-UNKNOWN");seen.unknown=invoice.id;assert.equal((await rows("actual_invoice_lines")).filter(l=>l.invoice===invoice.id).length,1);}
      if(phase==="invoice-allocation-cold") await conserved("QA6-UNKNOWN");
      if(phase==="invoice-correction-cold") {const invoice=await find("actual_invoices",i=>i.invoice_no==="QA6-UNKNOWN");assert.equal(invoice.id,seen.unknown);const event=await find("invoice_adjustments",e=>e.id===invoice.latest_evidence);assert.equal(event.type,"correctInvoice");assert.equal(event.evidence,"QA6-更正依据保留原票身份");assert.equal(event.actual_invoice,invoice.id);assert.match(invoice.date,/^2026-03-02/);await conserved("QA6-UNKNOWN");}
      await verify(); await fs.writeFile(stateFile,JSON.stringify({seen},null,2));
    });
    const before=await snapshot(); await photographs(); assert.deepEqual(await snapshot(),before,"Cold visual inspection cannot change saved facts");
  } else if (visual) {
    assertQualificationPreserved(qualificationBaseline,await qualificationCapture());
    assert.equal(await at("transaction-identity").textContent(),""); const before=await snapshot(); await verify(); await photographs(); assert.deepEqual(await snapshot(),before);
  } else if (phase === "invoice-allocation-hot") {
    await allocationForm("QA6-UNKNOWN",1,seen.project,"1",{kind:"project"}); await interrupt("invoice-allocate");
  } else if (phase === "invoice-correction-hot") {
    const before=await snapshot();
    await show("actual","QA6-UNKNOWN"); await at("invoice-detail").getByRole("button",{name:"有依据更正",exact:true}).click();
    await at("invoice-date").fill("2026-03-02"); await at("invoice-evidence").fill(""); await at("invoice-save").click();
    assert.equal(await at("invoice-date").inputValue(),"2026-03-02"); assert.equal(await at("invoice-evidence").getAttribute("aria-invalid"),"true");
    assert.equal(await at("invoice-evidence").evaluate(el=>el===el.ownerDocument.activeElement),true,"First invalid input receives focus");
    assert.equal(await at("transaction-identity").textContent(),"");assert.deepEqual(await snapshot(),before,"Missing evidence cannot alter the registered face");
    await at("invoice-evidence").fill("QA6-更正依据保留原票身份"); await interrupt("invoice-save");
  } else {
    assert.equal(phase,"invoice-hot"); await assert.rejects(fs.stat(stateFile),{code:"ENOENT"});
    await check("正式UI保存合同、两包件与确认来源",async()=>{
      await frame.locator('[data-section="projects"]').click();
      await saveRecord("projects",{code:"QA6-P",name:"合成开票项目"}); seen.project=(await find("projects",r=>r.code==="QA6-P")).id;
      await saveRecord("parties",{code:"QA6-C",name:"合成开票客户",kind:"customer"}); const customer=(await find("parties",r=>r.code==="QA6-C")).id;
      await saveRecord("agreements",{code:"QA6-AGR",name:"合成开票合同",kind:"contract",currency:"CNY",customer}); seen.agreement=(await find("agreements",r=>r.code==="QA6-AGR")).id;
      for(const [key,code] of [["pkg","QA6-PKG1"],["pkg2","QA6-PKG2"]]) {await saveRecord("packages",{code,name:code,project:seen.project});seen[key]=(await find("packages",r=>r.code===code)).id;await saveRecord("package_agreement_bindings",{package:seen[key],agreement:seen.agreement,bound_date:"2026-01-01"});}
      await saveRecord("materials",{code:"QA6-A",name:"合成开票配件",unit:"件"});seen.material=(await find("materials",r=>r.code==="QA6-A")).id;
      await saveRecord("customer_material_codes",{party:customer,agreement:seen.agreement,material:seen.material,code:"QA6-MAPPED-A"});
      for(const [key,pkg] of [["source",seen.pkg],["source2",seen.pkg2]]) {await frame.locator('[data-section="planning"]').click();await frame.locator("#planning-fields:not([disabled])").waitFor({state:"attached", timeout:120000});await at("planning-view").selectOption("source");await at("planning-package").selectOption(pkg);await at("source-draft").selectOption("");await at("source-material").selectOption(seen.material);await at("source-code").fill("QA6-"+key);await at("source-quantity").fill("100");await at("source-currency").selectOption("CNY");await at("source-note").fill("合成开票确认来源");await commit("source-confirm");seen[key]=(await find("obligations",r=>r.source_key==="QA6-"+key)).id;}
    });
    await check("AC1/2 A10、A2+A8保存，各自真实组合及一申请两票",async()=>{
      const r10=await request("QA6-R10",["10"],{price:"10.2215"}),r28=await request("QA6-R28",["2","8"],{price:"10.2215"});
      seen.notices=(await rows("invoice_request_lines")).filter(line=>[r10.id,r28.id].includes(line.request));
      assert.deepEqual(seen.notices.filter(line=>line.request===r10.id).map(line=>BigInt(line.net_amount).toString()),["10222"]);
      assert.deepEqual(seen.notices.filter(line=>line.request===r28.id).sort((a,b)=>a.order-b.order).map(line=>BigInt(line.net_amount).toString()),["2044","8177"]);
      const a=await requestSources("QA6-R10");
      await actual("QA6-TWO-4",["4"],["40"],{tax:"5.20",gross:"45.20",rate:"0.13"});await allocate("QA6-TWO-4",1,a[0].id,"4");
      await actual("QA6-TWO-6",["2","4"],["20","40"]);await allocate("QA6-TWO-6",1,a[0].id,"2");await allocate("QA6-TWO-6",2,a[0].id,"4");
    });
    await check("通知行显式合并与拆分，已分配来源不被暗改",async()=>{
      await begin("requests","QA6-MERGE-SPLIT");await line("2");await line("8");
      for(const checkbox of await at("invoice-edit-lines").getByRole("checkbox").all())await checkbox.check();await at("invoice-lines-merge").click();assert.equal(await at("invoice-edit-lines").locator("tr").count(),1);
      await at("invoice-edit-lines").getByRole("button",{name:"编辑行",exact:true}).click();await at("invoice-line-quantity").fill("2");await at("invoice-line-split").click();assert.equal(await at("invoice-edit-lines").locator("tr").count(),2);
      for(const row of await at("invoice-edit-lines").locator("tr").all()){await row.getByRole("button",{name:"编辑行",exact:true}).click();await source(await at("invoice-line-quantity").inputValue());}
      const before=await at("invoice-edit-sources").textContent();
      const appliedQuantity=await at("invoice-line-quantity").inputValue();
      await at("invoice-line-quantity").fill("1");await at("invoice-line-split").click();
      await at("invoice-feedback").filter({hasText:/来源|分配/}).waitFor();
      assert.equal(await at("invoice-edit-sources").textContent(),before);
      await at("invoice-save").click();
      await at("invoice-feedback").filter({hasText:/未应用.*更新选中行/}).waitFor();
      assert.equal(await at("transaction-identity").textContent(),"");
      assert.equal(await at("invoice-line-quantity").inputValue(),"1");
      await at("invoice-line-quantity").fill(appliedQuantity);
      await commit();
    });
    const first=await find("actual_invoices",i=>i.invoice_no==="QA6-TWO-4");seen.anchor=only((await rows("invoice_allocations")).filter(a=>a.invoice===first.id),"Blue anchor").id;
    await actual("QA6-COMBINED",["10"],["100"]); const combined=await requestSources("QA6-R28"); await allocate("QA6-COMBINED",1,combined[0].id,"2");await allocate("QA6-COMBINED",1,combined[1].id,"8");
    await check("AC2 同合同跨包件，票面净税总额分配守恒",async()=>{
      await request("QA6-CROSS1",["2"]);await request("QA6-CROSS2",["2"],{pkg:seen.pkg2,obligation:seen.source2});await actual("QA6-CROSS",["4"],["40"],{tax:"5.20",gross:"45.20",rate:"0.13"});
      for(const no of ["QA6-CROSS1","QA6-CROSS2"])await allocate("QA6-CROSS",1,(await requestSources(no))[0].id,"2");await conserved("QA6-CROSS");
    });
    await check("AC3 10/100对10/99.99只列分差，部分实际剩余可明确关闭",async()=>{
      await request("QA6-DIFF-REQUEST",["10"]);await actual("QA6-DIFFERENCE",["10"],["99.99"]);await allocate("QA6-DIFFERENCE",1,(await requestSources("QA6-DIFF-REQUEST"))[0].id,"10");
      await request("QA6-PARTIAL-REQUEST",["10"]);await actual("QA6-PARTIAL",["4"],["40"]);await allocate("QA6-PARTIAL",1,(await requestSources("QA6-PARTIAL-REQUEST"))[0].id,"4");
      await show("requests","QA6-PARTIAL-REQUEST");assert.match(await at("invoice-detail").textContent(),/剩余 6(?:\.0+)?；/);await at("invoice-action").selectOption("closeRemaining");await at("invoice-action-source").selectOption("rs_"+(await requestSources("QA6-PARTIAL-REQUEST"))[0].id);await at("invoice-action-date").fill("2026-03-02");await at("invoice-action-evidence").fill("QA6-明确关闭未执行六件");await commit("invoice-action-save");
    });
    await check("AC5 红申请逐行追溯原蓝，草稿及蓝申请保留可用入口", async () => {
      const redNo = "QA6-RED-SOURCE-COVERAGE";
      const missing = order => new RegExp(`^红字申请 ${redNo} 第 ${order} 行缺少原蓝归属`);
      await begin("requests", redNo, {red:true});
      await line("1");
      await line("1");
      await rejectBeforePreview("invoice-save", missing(1));
      assert.equal(await at("invoice-number").inputValue(), redNo);
      assert.equal(await at("invoice-edit-lines").locator("tr").count(), 2);
      assert.equal((await rows("invoice_requests")).some(row => row.request_no === redNo), false);

      await commit("invoice-save-draft");
      const draft = await find("invoice_requests", row => row.request_no === redNo);
      assert.equal(draft.status, "draft");
      const draftLines = (await rows("invoice_request_lines")).filter(row => row.request === draft.id).sort((a,b) => a.order-b.order);
      assert.equal(draftLines.length, 2);
      assert.ok(draftLines.every(row => row.net_amount === null));
      assert.deepEqual(await requestSources(redNo), []);

      await show("requests", redNo);
      await at("invoice-detail").getByRole("button", {name:"继续编辑", exact:true}).click();
      await at("invoice-evidence").fill("QA6-原蓝归属确认依据");
      const draftEditors = at("invoice-edit-lines").getByRole("button", {name:"编辑行", exact:true});
      await draftEditors.nth(0).click();
      await source("1", seen.source, seen.anchor);
      await rejectBeforePreview("invoice-save", missing(2));
      assert.equal(await at("invoice-number").inputValue(), redNo);
      assert.equal(await at("invoice-evidence").inputValue(), "QA6-原蓝归属确认依据");
      assert.equal((await find("invoice_requests", row => row.request_no === redNo)).status, "draft");
      assert.deepEqual(await requestSources(redNo), []);

      await draftEditors.nth(1).click();
      await source("1", seen.source, seen.anchor);
      const applied = await commit();
      const confirmed = await find("invoice_requests", row => row.request_no === redNo);
      assert.equal(confirmed.id, draft.id);
      assert.equal(confirmed.status, "confirmed");
      const sources = await requestSources(redNo);
      assert.deepEqual(sources.map(row => [row.request_line, row.original_blue_allocation, quantityUnits(row.quantity)]),
        draftLines.map(row => [row.id, seen.anchor, 1000n]));
      for (const row of sources)
        assert.ok(applied.receipt.rows.some(change => change.tableId === bindings.invoice_request_sources.tableId && change.recordId === row.id));

      await begin("requests", "QA6-BLUE-NO-SOURCE");
      await line("1");
      await commit();
      assert.equal((await find("invoice_requests", row => row.request_no === "QA6-BLUE-NO-SOURCE")).status, "confirmed");
      assert.deepEqual(await requestSources("QA6-BLUE-NO-SOURCE"), []);
    });
    await check("AC4/5 无申请、未映射、缺原蓝与超限真实红票均唯一保全",async()=>{
      await actual("QA6-UNMAPPED",["3"],["30"],{material:null,pkg:null});await actual("QA6-MISSING-BLUE",["2"],["20"],{red:true,material:null,pkg:null});await actual("QA6-EXCESS-RED",["99"],["9999"],{red:true,original:"inv_"+first.id,redKind:"physicalReturn"});
      const before=await snapshot();await allocationForm("QA6-EXCESS-RED",1,seen.source,"99",{kind:"obligation",anchor:seen.anchor});await rejectBeforePreview("invoice-allocate", /^原蓝归属 \S+ 红冲共桶超限（数量：/);assert.equal(await at("invoice-covered-quantity").inputValue(),"99");assert.deepEqual(await snapshot(),before);await at("invoice-discard").click();await at("leave-confirm").click();
      await request("QA6-RED-REQUEST",["1"],{redAnchor:seen.anchor,rate:"0.13"});
      await actual("QA6-RED",["1"],["10"],{red:true,original:"inv_"+first.id,redKind:"physicalReturn",tax:"1.30",gross:"11.30",rate:"0.13"});await allocate("QA6-RED",1,(await requestSources("QA6-RED-REQUEST"))[0].id,"1");
      await begin("requests","QA6-DISCOUNT-REQUEST",{red:true});await line("0",{basis:"amount",net:"2",tax:"0.26",gross:"2.26"});await source("1",seen.source,seen.anchor);await commit();
      await actual("QA6-DISCOUNT",["4"],["1"],{red:true,original:"inv_"+first.id,redKind:"priceDiscount",tax:"0.13",gross:"1.13",rate:"0.13"});const applied=await allocate("QA6-DISCOUNT",1,(await requestSources("QA6-DISCOUNT-REQUEST"))[0].id,"0",{amount:"1",taxAmount:"0.13",grossAmount:"1.13"});
      for(const entity of ["invoice_allocations","invoice_adjustments"])assert.ok(applied.receipt.rows.some(row=>row.tableId===bindings[entity].tableId),"Allocation and fulfillment must share one real changeSet");
      const discountSource = only(await requestSources("QA6-DISCOUNT-REQUEST"), "Discount source");
      for (const action of ["closeRemaining", "closeRequest"]) {
        await show("requests", "QA6-DISCOUNT-REQUEST");
        await at("invoice-action").selectOption(action);
        if (action === "closeRemaining") await at("invoice-action-source").selectOption("rs_" + discountSource.id);
        await at("invoice-action-date").fill("2026-03-02");
        await at("invoice-action-evidence").fill("QA6-关闭本次折让余量");
        await commit("invoice-action-save");
      }
      await show("requests", "QA6-DISCOUNT-REQUEST");
      const disposition=await at("invoice-detail").textContent();
      assert.match(disposition,/按来源兑现 1\.13 CNY/);
      assert.match(disposition,/来源关闭金额 1\.13 CNY/);
      assert.match(disposition,/当前可办金额 0\.00 CNY/);
    });
    await check("AC6 缺转换依据不确认，草稿未知与免费0分开保存",async()=>{
      const noticeRejection = /^通知快照缺少客户码、价格或税率依据，请保存草稿或补齐后确认$/;
      await begin("requests","QA6-DRAFT");
      await at("invoice-line-material").selectOption(seen.material);
      assert.equal(await at("invoice-line-customer").inputValue(),"QA6-MAPPED-A");
      await at("invoice-line-material").selectOption("");
      assert.equal(await at("invoice-line-customer").inputValue(),"");
      await line("1",{material:null,price:"",customer:""});
      await rejectBeforePreview("invoice-save", noticeRejection);
      assert.equal(await at("invoice-number").inputValue(), "QA6-DRAFT");
      assert.equal((await rows("invoice_requests")).some(r => r.request_no === "QA6-DRAFT"), false);
      // 新增票面是普通提交。用移除已保存申请草稿行验证宿主真正的原生拒绝。
      await line("2", { material: null, price: "", customer: "" });
      await commit("invoice-save-draft");
      await show("requests", "QA6-DRAFT");
      await at("invoice-detail").getByRole("button", { name: "继续编辑", exact: true }).click();
      const beforeDelete = await snapshot();
      await at("invoice-edit-lines").getByRole("button", { name: "移除", exact: true }).nth(1).click();
      await at("invoice-save-draft").click();
      const original = await awaitPreparedRequestId(frame);
      await confirmTransaction(true, { evidence: "invoice-native-reject-effects" });
      assert.equal(await at("transaction-identity").textContent(), original);
      assert.equal(await at("invoice-number").inputValue(), "QA6-DRAFT");
      assert.equal(await at("invoice-edit-lines").locator("tr").count(), 1);
      assert.deepEqual(await snapshot(), beforeDelete);
      await at("transaction-discard").click();
      await section();
      assert.equal(await at("leave").isVisible(), false);
      await commit("invoice-save-draft");
      const draft=await find("invoice_requests",r=>r.request_no==="QA6-DRAFT");assert.equal(draft.status,"draft");assert.equal((await find("invoice_request_lines",l=>l.request===draft.id)).net_amount,null);
      await request("QA6-ZERO",["1"],{price:"0"});const zero=await find("invoice_requests",r=>r.request_no==="QA6-ZERO");assert.equal(BigInt((await find("invoice_request_lines",l=>l.request===zero.id)).net_amount),0n);
      const facesBefore=await rows("actual_invoice_lines");
      await begin("requests","QA6-NONZERO-PRICE");await line("10",{price:"10.2215",rate:"0.13"});
      assert.match(await at("invoice-notice").textContent(), /含税单价缺少依据/);
      await rejectBeforePreview("invoice-save", noticeRejection);
      assert.equal(await at("invoice-number").inputValue(), "QA6-NONZERO-PRICE");
      assert.equal((await rows("invoice_requests")).some(r => r.request_no === "QA6-NONZERO-PRICE"), false);
      await at("invoice-edit-lines").getByRole("button",{name:"编辑行",exact:true}).click();await at("invoice-line-inclusive").fill("11.551");await at("invoice-line-update").click();await source("10");await commit();
      const savedRequest=await find("invoice_requests",r=>r.request_no==="QA6-NONZERO-PRICE"),saved=await find("invoice_request_lines",l=>l.request===savedRequest.id);assert.equal(saved.customer_material_code,"QA6-CUSTOMER-A");assert.equal(saved.inclusive_unit_price,"11.5510");assert.equal(saved.unit_price,"10.2215");assert.deepEqual(await rows("actual_invoice_lines"),facesBefore,"Notice formatting cannot rewrite actual faces");
    });
    await check("实际票面放弃普通新增预览后保留输入且零落库，随后新预览正常保存",async()=>{
      const before=await snapshot();await begin("actual","QA6-NATIVE-REJECT",{pkg:null});await line("1",{actual:true,net:"10"});await at("invoice-save").click();
      const original=await awaitPreparedRequestId(frame);await frame.locator('[data-section="settings"]').click();
      assert.doesNotMatch(await at("transaction-effects").textContent(), /^delete · /m);
      assert.equal(await at("transaction-identity").textContent(),original);assert.equal(await at("invoice-number").inputValue(),"QA6-NATIVE-REJECT");assert.equal(await at("invoice-line-quantity").inputValue(),"1");assert.deepEqual(await snapshot(),before);
      await at("transaction-discard").click();await section();assert.equal(await at("leave").isVisible(),false);
      assert.equal(await at("invoice-line-quantity").inputValue(),"1");
      assert.deepEqual(await snapshot(),before);
      await commit("invoice-save",true);
      assert.equal((await rows("actual_invoices")).filter(i=>i.invoice_no==="QA6-NATIVE-REJECT").length,1);
    });
    await check("有余额的红申请阻断原蓝跨项目更正，关闭后保留原申请范围", async () => {
      const no = "QA6-NATIVE-REJECT", redNo = "QA6-RED-SCOPE", evidence = "QA6-原蓝项目更正依据";
      await frame.locator('[data-section="projects"]').click();
      await saveRecord("projects", {code: "QA6-SCOPE-OTHER", name: "合成更正项目"});
      const other = await find("projects", row => row.code === "QA6-SCOPE-OTHER");
      await allocate(no, 1, seen.project, "1", {kind: "project"});
      const face = faceLineByOrder(await faceLines(no), 1);
      const anchor = await find("invoice_allocations", row => row.actual_line === face.id);
      await request(redNo, ["1"], {pkg: null, redAnchor: anchor.id});
      const [sourceBefore] = await requestSources(redNo);
      assert.equal(sourceBefore.project, seen.project);

      async function changeProject() {
        await show("actual", no);
        await at("invoice-detail").getByRole("button", {name: "更正归属", exact: true}).click();
        await at("invoice-owner-target").selectOption(other.id);
        await at("invoice-allocation-evidence").fill(evidence);
      }
      const before = await snapshot();
      await changeProject();
      await rejectBeforePreview("invoice-allocate", /^红字申请 QA6-RED-SCOPE 第 1 行的来源仍有余额.*关闭.*项目/);
      assert.equal(await at("invoice-owner-target").inputValue(), other.id);
      assert.equal(await at("invoice-allocation-evidence").inputValue(), evidence);
      assert.deepEqual(await snapshot(), before);
      await at("invoice-discard").click();
      await at("leave-confirm").click();

      await show("requests", redNo);
      await at("invoice-action").selectOption("closeRemaining");
      await at("invoice-action-source").selectOption("rs_" + sourceBefore.id);
      await at("invoice-action-evidence").fill("QA6-关闭原项目剩余范围");
      await commit("invoice-action-save");
      const closed = await find("invoice_adjustments", row => row.request_source === sourceBefore.id && row.type === "closeRemaining");
      await changeProject();
      await commit("invoice-allocate");
      assert.equal((await find("invoice_allocations", row => row.id === anchor.id)).project, other.id);
      assert.deepEqual(await requestSources(redNo), [sourceBefore]);
      assert.deepEqual(await find("invoice_adjustments", row => row.id === closed.id), closed);
    });
    await verify();await photographs();
    await begin("actual","QA6-UNKNOWN",{pkg:null});await line("1",{actual:true,net:"10",material:null});await interrupt("invoice-save");
  }
  return {status:"passed-"+phase,workspaceId:workspace.workspaceId,receipts,measurements,notRun:["真实双业务窗口不存在；正式manifest PB并发与原生history/restore守卫由独立权威探针验证",...(cold||visual?[]:["本阶段applied回执消费前关闭；必须继续对应cold核验原请求，当前结果不代表恢复通过"])]};
}
