import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { measurePluginViewport } from "./visual-viewport.mjs";

export async function assertDraftMode({ at, page, owner }, kind, no, date, shot) {
  const register = kind === "register";
  assert.equal(await at("delivery-view").inputValue(), "editor");
  assert.equal(await at("delivery-mode").inputValue(), kind);
  assert.equal(await at("delivery-mode").isDisabled(), true);
  assert.equal(await at("document-no").inputValue(), no);
  assert.equal(await at("delivery-mode-hint").isVisible(), true);
  assert.match(await at("delivery-mode-hint").innerText(), /放弃编辑/);
  assert.equal(await at("delivery-confirm").textContent(), register ? "预览登记" : "预览下达");
  assert.equal(await at("actual-date").isVisible(), register);
  assert.equal(await at("document-date").isVisible(), !register);
  assert.equal(await at("issue-date").isVisible(), !register);
  assert.equal(await at(register ? "actual-date" : "document-date").inputValue(), date);
  assert.equal(await at("delivery-lines").locator("tr").count(), 1);
  assert.equal(await at("source-lines").locator("tr").count(), 1);
  assert.equal(await at("transaction-identity").textContent(), "");
  await at("delivery-mode").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(owner.runRoot, shot) });
}

/** 从列表和从查单载入同一登记草稿。手改日期后先取消放弃，再明确清空并新建指令。 */
export async function checkRegistrationDraftExit({ at, page, owner }, shot) {
  await at("document-detail").getByRole("button", { name: "载入草稿编辑", exact: true }).click();
  await assertDraftMode({ at, page, owner }, "register", "QA90-DRAFT", "2027-01-03", shot);
  assert.match(await at("delivery-registration-origin").innerText(), /QA7-INS.*1 行、1 个来源/);
  await at("actual-date").fill("2027-01-08");
  await at("delivery-reset").click();
  await at("leave-cancel").click();
  assert.equal(await at("actual-date").inputValue(), "2027-01-08");
  assert.equal(await at("delivery-mode").isDisabled(), true);
  assert.equal(await at("document-no").inputValue(), "QA90-DRAFT");
  assert.equal(await at("source-lines").locator("tr").count(), 1);
  await at("delivery-reset").click();
  await at("leave-confirm").click();
  await at("delivery-mode").selectOption("instruction");
  assert.equal(await at("delivery-mode").inputValue(), "instruction");
  assert.equal(await at("delivery-confirm").textContent(), "预览下达");
  for (const id of ["document-no", "actual-date", "document-date", "issue-date"]) assert.equal(await at(id).inputValue(), "");
  for (const id of ["delivery-lines", "source-lines"]) assert.equal(await at(id).locator("tr").count(), 0);
  assert.equal(await at("transaction-identity").textContent(), "");
}

export const deliveryEntities = ["delivery_documents", "delivery_lines", "delivery_sources"];
export function deliveryBindingsReady(bindings) {
  return deliveryEntities.every(entity => bindings[entity]?.tableId && bindings[entity]?.fields);
}
export const quantityUnits = value => {
  assert.match(String(value), /^\d+(?:\.\d{1,3})?$/);
  const [whole, fraction = ""] = String(value).split(".");
  return BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, "0"));
};
export function logicalRows(raw, physical, entity) {
  return raw.map(item => ({ id: item.id, ...Object.fromEntries(Object.entries(physical).map(([key, field]) => {
    assert.ok(Object.hasOwn(item, field), `${entity}.${key} missing from the real query`);
    return [key, item[field]];
  })) })).sort((a, b) => a.id.localeCompare(b.id));
}
export function physicalFields(schema, binding, keys, entity) {
  return Object.fromEntries(keys.map(key => {
    const id = binding.fields[key]; assert.ok(id, entity + "." + key);
    return [key, only(schema.fields.filter(field => field.identity.fieldId === id), `${entity}.${key}`).identity.physicalName];
  }));
}
export async function selectDeliveryMergeLines(lines) {
  const boxes = lines.getByLabel("选择合并行", { exact: true });
  assert.equal(await boxes.count(), 2, "Merge evidence requires two actual UI checkboxes");
  for (const box of await boxes.all()) await box.check();
}
/** 点击保存后按真实完成信号取当前预览身份：等待 #transaction-submit 可用（宿主已 prepared），
 * 再读 #transaction-identity 并断言非空。立即读取会在异步 prepare 完成前读到空串
 * （050f 真实运行 AC5 实证：拒绝后同一预览保留、身份非空，旧脚本空捕获导致假失败）。 */
export async function awaitPreparedRequestId(frame) {
  await frame.locator("#transaction-submit:not([disabled])").waitFor({ state: "attached" });
  const requestId = await frame.locator("#transaction-identity").textContent();
  assert.ok(requestId, "Prepared preview must expose a non-empty request identity");
  return requestId;
}
const json = async file => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const only = (items, label) => { assert.equal(items.length, 1, label); return items[0]; };
const fields = {
  projects: ["code", "name"], packages: ["code", "project"], materials: ["code", "unit"],
  obligations: ["source_key", "package", "material", "unit", "quantity", "unpriced_currency", "price_version", "draft_source", "basis_note", "confirmed"],
  delivery_series: ["code", "package", "current_version"], delivery_plan_versions: ["series", "version", "expected_items", "confirmed"],
  delivery_plan_logical_items: ["series", "obligation", "column_batch", "quota_use", "quota_item", "exception", "confirmed"],
  delivery_plan_items: ["plan_version", "logical_item", "share", "obligation", "quantity", "plan_date", "confirmed"],
  delivery_documents: ["document_no", "phase", "date", "agreement", "note", "closed_date", "closed_reason", "source_revision", "transferred_to"],
  delivery_lines: ["document", "order", "package", "project", "material", "unit", "purpose", "quantity", "price_version", "price_note", "unit_price", "currency", "tax_basis", "tax_rate", "net_amount", "tax_amount", "gross_amount", "original_line"],
  delivery_sources: ["owner_line", "order", "obligation", "plan_item", "column_batch", "instruction_source", "transferred_from", "quantity", "net_amount", "tax_amount", "gross_amount"],
};
const dateText = value => { assert.match(value, /^\d{4}-\d\d-\d\d(?: 00:00:00\.000Z)?$/); return value.slice(0, 10); };

// Playwright 在插件文档中执行此函数。定位前后分别保留证据，尺寸与表格位置同步取样。
export async function measureDeliveryLayout(el) {
  const doc = el.ownerDocument, view = doc.defaultView, root = doc.documentElement;
  const rect = node => {
    const { top, bottom, left, right, width, height } = node.getBoundingClientRect();
    return { top, bottom, left, right, width, height };
  };
  const before = el === root ? null : rect(el);
  const scrollYBefore = view.scrollY, scrollTopBefore = doc.scrollingElement.scrollTop;
  if (before) view.scrollTo(0, Math.max(0, Math.round(scrollYBefore + before.top - 12)));
  await new Promise(resolve => view.requestAnimationFrame(resolve));

  const layout = {
    theme: root.dataset.theme, width: root.clientWidth, height: root.clientHeight,
    scrollWidth: doc.body.scrollWidth,
  };
  if (!before) return layout;
  const viewport = {
    clientWidth: layout.width, clientHeight: layout.height,
    innerWidth: view.innerWidth, innerHeight: view.innerHeight, dpr: view.devicePixelRatio,
    scrollY: view.scrollY, scrollTop: doc.scrollingElement.scrollTop,
  };
  const ancestors = [];
  for (let node = el.parentElement; node; node = node.parentElement) {
    const css = view.getComputedStyle(node);
    ancestors.push({
      tag: node.tagName, id: node.id, className: node.className, ...rect(node),
      clientWidth: node.clientWidth, clientHeight: node.clientHeight,
      scrollWidth: node.scrollWidth, scrollHeight: node.scrollHeight, scrollTop: node.scrollTop,
      overflowX: css.overflowX, overflowY: css.overflowY, clipPath: css.clipPath, contain: css.contain,
    });
  }
  const fonts = [root, doc.body, el, el.querySelector("td")].map(node => {
    const { fontFamily, fontSize, lineHeight } = view.getComputedStyle(node);
    return { tag: node.tagName, fontFamily, fontSize, lineHeight };
  });
  return { ...layout, geometry: {
    viewport, before, after: rect(el), ancestors, fonts, scrollYBefore, scrollTopBefore,
    scrollYAfter: viewport.scrollY, scrollTopAfter: viewport.scrollTop,
  } };
}

/** Real WPF/WebView2 only. Every seed is saved through the formal UI; bridge use is read-only.
 * Hot leaves one real applied receipt unconsumed and closes its owned Host. Cold only reads and
 * recovers that original request; it never recreates the synthetic business events. */
export async function runDeliveryFlow({ page, frame, owner, bindings, hostRead, observeTable, check,
  saveRecord, confirmTransaction, interruptApplied, presentationFrame, verifyRegistration, cold = false, visual = false }) {
  assert.match(owner.runId, /^[a-f0-9]{32}$/);
  assert.equal(path.resolve(owner.runRoot), path.resolve(import.meta.dirname, "../../.ai-flow/runtime/e2e", owner.runId));
  assert.equal(path.resolve(owner.dataRoot), path.resolve(owner.runRoot, "local-data"));
  assert.ok(deliveryBindingsReady(bindings), "Delivery model is not bound; this phase is blocked");
  const registry = await json(path.join(owner.dataRoot, "shell/workspace-registry-v2.json"));
  const workspace = only(registry.workspaces, "One owned synthetic workspace");
  assert.ok(path.resolve(workspace.selectedRoot).startsWith(path.resolve(owner.dataRoot) + path.sep));
  assert.equal((await json(path.join(workspace.selectedRoot, ".vibetable/workspace.json"))).workspaceId, workspace.workspaceId);
  const checkpoint = path.join(owner.runRoot, "delivery-flow-seed.json");
  const at = id => frame.locator("#" + id), shapes = {}, seen = {}, receipts = [], presentations = [], measurements = [];
  const photoLabel = visual ? "visual" : cold ? "cold" : "hot";
  const tracked = [...deliveryEntities, "obligations", "delivery_series", "delivery_plan_versions", "delivery_plan_logical_items", "delivery_plan_items"];
  async function rows(entity) {
    const binding = bindings[entity]; assert.ok(binding, entity);
    observeTable(binding.tableId);
    if (!shapes[entity]) {
      const schema = await hostRead("schema.getTable", { tableId: binding.tableId });
      shapes[entity] = physicalFields(schema, binding, fields[entity], entity);
    }
    const reply = await hostRead("query.page", { tableId: binding.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } });
    assert.ok(reply.rows.length < 100, "Refusing truncated synthetic evidence: " + entity);
    return logicalRows(reply.rows, shapes[entity], entity);
  }
  const find = async (entity, predicate) => only((await rows(entity)).filter(predicate), entity);
  async function snapshot() { const data = {}; for (const entity of tracked) data[entity] = await rows(entity); return data; }
  async function section(name) {
    await frame.locator(`[data-section="${name}"]`).click();
    const fields = name === "delivery" ? "delivery-fields" : "planning-fields";
    await frame.locator(`#${fields}:not([disabled])`).waitFor({ state: "attached", timeout: 120000 });
  }
  async function editor(mode, no, date) {
    await section("delivery");
    if (await at("delivery-reset").isVisible()) {
      await at("delivery-reset").click();
      if (await at("leave").isVisible()) await at("leave-confirm").click();
    }
    await at("delivery-view").selectOption("editor"); await at("delivery-mode").selectOption(mode);
    await at("delivery-package").selectOption(seen.pkg);
    await at("document-no").fill(no);
    await at(mode === "register" ? "actual-date" : "document-date").fill(date);
  }
  async function addLine(q, { price = "10.2215", purpose = "normal", original = "" } = {}) {
    await at("line-material").selectOption(seen.material); await at("line-purpose").selectOption(purpose);
    assert.equal(await at("line-original").isVisible(), purpose === "salesReturn", "Original delivery selector is visible only for sales returns");
    await at("line-quantity").fill(q); await at("line-price").fill(price); await at("line-rate").fill(price === "" ? "" : "0");
    await at("line-currency").selectOption("CNY");
    assert.equal(await at("line-currency").inputValue(), "CNY", "币种选择不得落回空值占位（否则保存被未知币种拒绝）");
    await at("line-tax").selectOption("exclusive");
    if (purpose === "salesReturn") await at("line-original").selectOption(original);
    await at("line-add").click();
  }
  async function addSource(q, { obligation = seen.source, plan = "", instruction = "" } = {}) {
    await at("source-obligation-filter").selectOption(obligation);
    await at("source-plan-filter").selectOption(plan);
    await at("source-instruction-filter").selectOption(instruction ? "dls_" + instruction : "");
    await at("source-quantity-filter").fill(q); await at("source-add").click();
  }
  async function commit(button) {
    await at(button).click();
    const requestId = await awaitPreparedRequestId(frame);
    assert.ok(!receipts.some(receipt => receipt.requestId === requestId));
    await confirmTransaction(false);
    const applied = await frame.locator("body").evaluate((_, id) => window.__pmvtModelEvidence
      ?.map(item => item.reply?.result).filter(reply => reply?.requestId === id && reply.status === "applied").at(-1), requestId);
    assert.equal(applied?.workspaceId, workspace.workspaceId);
    assert.equal(applied.receipt.status, "applied"); assert.ok(applied.receipt.changeSetId && applied.receipt.rows.length);
    receipts.push({ requestId, changeSetId: applied.receipt.changeSetId });
    return applied.newIds;
  }
  async function conserved(no, quantities, amounts) {
    const doc = await find("delivery_documents", row => row.document_no === no);
    const own = (await rows("delivery_lines")).filter(row => row.document === doc.id).sort((a, b) => a.order - b.order);
    assert.deepEqual(own.map(row => quantityUnits(row.quantity).toString()), quantities.map(q => quantityUnits(q).toString()));
    assert.deepEqual(own.map(row => row.net_amount === null ? null : BigInt(row.net_amount).toString()), amounts);
    const allSources = await rows("delivery_sources");
    for (const line of own) {
      const sources = allSources.filter(source => source.owner_line === line.id);
      assert.equal(sources.reduce((sum, source) => sum + quantityUnits(source.quantity), 0n), quantityUnits(line.quantity));
      for (const key of ["net_amount", "tax_amount", "gross_amount"])
        assert.equal(sources.reduce((sum, source) => sum + BigInt(source[key]), 0n), BigInt(line[key]));
    }
    return { doc, lines: own };
  }
  async function instruction(no, quantity, plan = "") {
    await editor("instruction", no, "2026-01-05"); await addLine(quantity); await addSource(quantity, { plan });
    await commit("delivery-save-draft");
    const draft = await find("delivery_documents", row => row.document_no === no);
    assert.equal(draft.phase, "instruction_draft");
    const draftLine = await find("delivery_lines", row => row.document === draft.id);
    const draftSource = await find("delivery_sources", row => row.owner_line === draftLine.id);
    await section("delivery"); await at("issue-date").fill("2026-01-06"); await commit("delivery-confirm");
    const line = (await conserved(no, [quantity], [quantity === "10" ? "10222" : "4089"])).lines[0];
    assert.equal(line.id, draftLine.id, "Issuing an edited draft retains its canonical line");
    assert.equal((await find("delivery_documents", row => row.id === draft.id)).phase, "instruction_open");
    const source = await find("delivery_sources", row => row.owner_line === line.id);
    assert.equal(source.id, draftSource.id, "Issuing an edited draft retains its canonical source");
    return source.id;
  }
  async function instructionDetail(no) {
    await section("delivery");
    await at("delivery-view").selectOption("documents");
    await at("document-list").locator("tr").filter({ has: frame.getByRole("cell", { name: no, exact: true }) })
      .getByRole("button", { name: "查看", exact: true }).press("Enter");
    await at("instruction-registration").waitFor();
    return at("instruction-registration").locator("input[data-instruction-source]");
  }
  async function takeIntoEditor(no, date, quantity) {
    await at("instruction-start-registration").press("Enter");
    assert.equal(await at("delivery-mode").inputValue(), "register");
    assert.equal(await at("document-no").inputValue(), "");
    assert.equal(await at("actual-date").inputValue(), "");
    assert.equal(await at("transaction-identity").textContent(), "");
    assert.equal(quantityUnits(await at("delivery-lines").getByLabel("行数量", { exact: true }).inputValue()), quantityUnits(quantity));
    await at("document-no").fill(no);
    await at("actual-date").fill(date);
  }
  async function photo(name, target, theme) {
    const table = name === "documents" ? at("document-detail").locator("table") : null;
    const size = { width: target, height: visual ? 596 : undefined };
    const { geometry, ...presentation } = await measurePluginViewport(page, frame, size,
      () => (table ?? frame.locator("html")).evaluate(measureDeliveryLayout));
    if (visual) assert.equal(presentation.height, 596, "Visual regression must use the original iframe height");
    assert.equal(presentation.width, target, "Screenshot requires the actual iframe viewport");
    assert.equal(presentation.theme, theme, "Delivery evidence requires the selected host theme");
    assert.ok(presentation.scrollWidth <= target + 1, "Page-level horizontal overflow");
    if (table) {
      const host = await page.evaluate(() => {
        const fonts = [document.documentElement, document.body, document.querySelector("button")].map(el => {
          const css = getComputedStyle(el); return { tag: el.tagName, fontFamily: css.fontFamily, fontSize: css.fontSize, lineHeight: css.lineHeight };
        });
        const ancestors = [];
        for (let el = document.querySelector("iframe"); el; el = el.parentElement) {
          const css = getComputedStyle(el), r = el.getBoundingClientRect();
          ancestors.push({ tag: el.tagName, className: el.className, top: r.top, bottom: r.bottom, height: r.height,
            clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, scrollTop: el.scrollTop,
            overflowX: css.overflowX, overflowY: css.overflowY, clipPath: css.clipPath, contain: css.contain });
        }
        return { fonts, ancestors };
      });
      measurements.push({ run: photoLabel, theme: presentation.theme, width: target, topViewport: page.viewportSize(), hostFonts: host.fonts, hostAncestors: host.ancestors, ...geometry });
      await fs.writeFile(path.join(owner.runRoot, "delivery-" + photoLabel + "-measurements.json"), JSON.stringify(measurements, null, 2));
      assert.ok(geometry.after.top >= 0 && geometry.after.bottom <= geometry.viewport.clientHeight,
        `The saved line and both source rows must fit in the actual iframe screenshot: ${JSON.stringify(geometry)}`);
      const values = await table.locator("tbody tr").first().locator("td:nth-child(4), td:nth-child(5), td:nth-child(6)").evaluateAll(cells => cells.map(cell => {
        const range = cell.ownerDocument.createRange(); range.selectNodeContents(cell);
        return { text: cell.textContent, lines: new Set([...range.getClientRects()].map(rect => rect.top)).size };
      }));
      assert.ok(values.length === 3 && values.every(value => value.lines === 1),
        `Quantity, price and amount must remain whole on screen: ${JSON.stringify(values)}`);
    }
    const filename = `delivery-${photoLabel}-${name}-${presentation.theme}-${target}.png`;
    await page.screenshot({ path: path.join(owner.runRoot, filename), fullPage: true });
    presentations.push({ filename, ...presentation });
  }
  async function photographs() {
    for (const [label, theme] of [["浅色", "light"], ["深色", "dark"]]) {
      if (await frame.locator("html").getAttribute("data-theme") !== theme) frame = await presentationFrame(label);
      await section("delivery"); await at("delivery-view").selectOption("documents");
      await at("document-list").locator("tr").filter({ has: frame.getByRole("cell", { name: "QA5-MERGE", exact: true }) }).getByRole("button", { name: "查看", exact: true }).click();
      assert.equal(await at("document-detail").locator("tbody tr").count(), 3, "Visual evidence includes one saved line and both allocations");
      assert.match(await at("document-detail").locator("tbody tr").first().locator("td").nth(6).textContent(), /合成交付项目/, "Project column shows the saved project's name");
      for (const width of [1120, 692]) {
        await photo("documents", width, theme);
        await at("delivery-view").selectOption("editor");
        await photo("editor", width, theme);
        assert.equal(await at("line-purpose").inputValue(), "normal");
        assert.equal(await at("line-original-label").evaluate(el => getComputedStyle(el).display), "none");
        await at("delivery-view").selectOption("documents");
      }
    }
  }
  async function verifyBusiness() {
    const first = await conserved("QA5-DEL-8", ["8"], ["8177"]), second = await conserved("QA5-DEL-2", ["2"], ["2044"]);
    assert.equal(dateText(first.doc.date), "2026-01-10"); assert.equal(dateText(second.doc.date), "2026-02-01");
    await conserved("QA5-INS-10", ["10"], ["10222"]);
    await conserved("QA5-MERGE", ["10"], ["10222"]); await conserved("QA5-SPLIT", ["2", "8"], ["2044", "8177"]);
    const docs = await rows("delivery_documents"), lines = await rows("delivery_lines"), sources = await rows("delivery_sources");
    const original = sources.find(source => source.id === seen.instruction);
    assert.equal(quantityUnits(original.quantity), 10000n);
    assert.equal(sources.filter(source => source.instruction_source === original.id).reduce((sum, source) => sum + quantityUnits(source.quantity), 0n), 10000n, "Returns cannot reopen an executed instruction");
    if (verifyRegistration) {
      const result = await conserved("QA51-ACTUAL", ["8"], ["8177"]);
      assert.equal(result.doc.phase, "delivery_confirmed");
      assert.equal(dateText(result.doc.date), "2026-02-09");
      const portions = sources.filter(row => row.owner_line === result.lines[0].id).sort((a, b) => a.order - b.order);
      assert.deepEqual(portions.map(row => [row.instruction_source, row.obligation, quantityUnits(row.quantity), BigInt(row.net_amount)]), [
        [seen.firstShare, seen.source, 3000n, 3066n], [seen.secondShare, seen.source2, 5000n, 5111n],
      ], "Swapping two equal-capacity sources keeps the total but changes the outstanding obligation");
      const remainder = only(sources.filter(row => row.owner_line === second.lines[0].id), "Remaining 2");
      assert.deepEqual([remainder.instruction_source, remainder.plan_item], [seen.instruction, seen.plan]);
    }
    const transferred = docs.find(doc => doc.document_no === "QA5-TRANSFER");
    const replacement = docs.find(doc => doc.document_no === "QA5-TRANSFER-NEW");
    assert.deepEqual([transferred.phase, transferred.transferred_to, replacement.phase, replacement.closed_reason], ["instruction_transferred", replacement.id, "instruction_closed", "合成余量关闭"]);
    const replacementLine = only(lines.filter(line => line.document === replacement.id), "Transferred remainder line");
    assert.equal(quantityUnits(replacementLine.quantity), 6000n);
    const inherited = only(sources.filter(source => source.owner_line === replacementLine.id), "Transferred remainder source");
    assert.equal(inherited.transferred_from, seen.transferSource); assert.equal(quantityUnits(inherited.quantity), 6000n);
    const mixed = docs.find(doc => doc.document_no === "QA5-PURPOSES");
    const mixedLines = lines.filter(line => line.document === mixed.id);
    assert.deepEqual(mixedLines.map(line => line.purpose).sort(), ["normal", "gift", "afterSales", "repairRecycle", "salesReturn"].sort());
    assert.equal(mixedLines.find(line => line.purpose === "normal").unit_price, null);
    assert.equal(mixedLines.find(line => line.purpose === "normal").net_amount, null);
    assert.equal(BigInt(mixedLines.find(line => line.purpose === "gift").net_amount), 0n);
    assert.equal(mixedLines.find(line => line.purpose === "salesReturn").original_line, first.lines[0].id);
    const over = docs.find(doc => doc.document_no === "QA5-OVER");
    const overLine = only(lines.filter(line => line.document === over.id), "Complete actual overdelivery");
    assert.equal(quantityUnits(overLine.quantity), 5000n);
    assert.equal(sources.filter(source => source.owner_line === overLine.id).reduce((sum, source) => sum + quantityUnits(source.quantity), 0n), 2000n);
    for (const entity of deliveryEntities) for (const row of await rows(entity)) assert.match(row.id, /^[a-z0-9]{15}$/);
  }
  if (cold) {
    const seed = await json(checkpoint), proof = await json(path.join(owner.runRoot, "delivery-interrupted-receipt.json"));
    assert.equal(seed.workspaceId, workspace.workspaceId); assert.equal(seed.runId, owner.runId);
    assert.notEqual(seed.startedAtUtc, owner.startedAtUtc, "Cold evidence requires a different Host process");
    assert.deepEqual(bindings, seed.bindings); Object.assign(seen, seed.seen);
    await check("AC5 冷进程核原request已应用，旧canonical/计划/日期/金额与null保持", async () => {
      const actual = await snapshot();
      for (const entity of tracked) {
        const newIds = new Set(Object.values(proof.newIds[entity] ?? {}));
        assert.deepEqual(actual[entity].filter(row => !newIds.has(row.id)), seed.snapshot[entity], entity + " changed during cold recovery");
      }
      const recovered = await find("delivery_documents", doc => doc.document_no === "QA5-UNKNOWN");
      assert.equal(recovered.id, proof.newIds.delivery_documents.document);
      assert.equal(recovered.phase, "delivery_confirmed");
      const line = await find("delivery_lines", row => row.document === recovered.id);
      assert.equal(quantityUnits(line.quantity), 1000n); assert.equal(line.net_amount, null);
      assert.equal(proof.requestId, seed.pendingRequestId);
      assert.equal(await at("transaction-identity").textContent(), "");
      await verifyBusiness();
    });
    await section("delivery"); await at("delivery-view").selectOption("documents"); await photographs();
    return { status: "passed-delivery-cold", workspaceId: workspace.workspaceId, recoveredRequestId: proof.requestId, presentations,
      notRun: ["真实Host双业务窗口UI竞争（宿主当前无第二应用入口）；正式manifest的Go双preview竞争单独验证写边界", "applied后查询刷新失败只在插件UI行为回归覆盖，未注入真实Host查询故障"] };
  }
  if (visual) {
    assert.equal(await at("transaction-identity").textContent(), "", "Visual reopen cannot consume a pending request; run delivery-cold first");
    await check("视觉只读重开：业务快照前后不变，明暗 1120/692、项目名与条件字段", async () => {
      const before = await snapshot();
      assert.ok(before.delivery_documents.some(doc => doc.document_no === "QA5-MERGE"), "Visual reopen requires the saved target document");
      await photographs();
      assert.deepEqual(await snapshot(), before, "Visual phase must not change any tracked business facts");
    });
    return { status: "passed-delivery-visual", workspaceId: workspace.workspaceId, presentations, measurements,
      notRun: ["视觉阶段只核对现有目标行及快照不变，不认证 hot/cold 业务通过，也不消费未决请求"] };
  }
  await assert.rejects(fs.stat(checkpoint), { code: "ENOENT" }, "A completed hot seed must be reopened cold");
  assert.ok(!(await rows("delivery_documents")).some(doc => doc.document_no?.startsWith("QA5-")), "Hot seed already exists");
  await check("正式UI保存独立项目、包件、物料、两份义务与计划10", async () => {
    await frame.locator('[data-section="projects"]').click();
    await saveRecord("projects", { code: "QA5-P", name: "合成交付项目" });
    const project = (await find("projects", row => row.code === "QA5-P")).id;
    await saveRecord("packages", { code: "QA5-PKG", name: "合成交付包件", project });
    seen.pkg = (await find("packages", row => row.code === "QA5-PKG")).id;
    await saveRecord("materials", { code: "QA5-A", name: "合成交付配件", unit: "件" });
    seen.material = (await find("materials", row => row.code === "QA5-A")).id;
    for (const key of ["source", "source2"]) {
      await section("planning"); await at("planning-view").selectOption("source"); await at("planning-package").selectOption(seen.pkg);
      await at("source-draft").selectOption(""); await at("source-material").selectOption(seen.material);
      await at("source-code").fill("QA5-" + key); await at("source-quantity").fill("60");
      await at("source-currency").selectOption("CNY"); await at("source-note").fill("合成独立确认来源");
      seen[key] = (await commit("source-confirm")).obligations.obligation;
    }
    await section("planning"); await at("planning-view").selectOption("delivery"); await at("planning-package").selectOption(seen.pkg);
    await at("schedule-code").fill("QA5-PLAN"); await at("schedule-obligation").selectOption(seen.source);
    await at("schedule-quantity").fill("10"); await at("schedule-date").fill("2026-01-09"); await at("schedule-add").click();
    seen.plan = (await commit("schedule-publish")).delivery_plan_items.item_0;
  });
  await check("AC1 指令10不改小，草稿10在确认时改8，另一日期确认2", async () => {
    seen.instruction = await instruction("QA5-INS-10", "10", seen.plan);
    await editor("register", "QA5-DEL-8", "2026-01-09"); await addLine("10"); await addSource("10", { instruction: seen.instruction });
    await commit("delivery-save-draft");
    const draft = await find("delivery_documents", row => row.document_no === "QA5-DEL-8");
    const draftLine = await find("delivery_lines", row => row.document === draft.id);
    const draftSource = await find("delivery_sources", row => row.owner_line === draftLine.id);
    await section("delivery"); await at("actual-date").fill("2026-01-10");
    await at("delivery-lines").getByLabel("行数量", { exact: true }).fill("8");
    await at("source-lines").getByLabel("来源数量", { exact: true }).fill("8");
    await commit("delivery-confirm");
    assert.equal((await find("delivery_lines", row => row.document === draft.id)).id, draftLine.id, "Quantity edit and confirmation preserve the saved line");
    assert.equal((await find("delivery_sources", row => row.owner_line === draftLine.id)).id, draftSource.id, "Quantity edit and confirmation preserve the saved source");
    if (verifyRegistration) {
      const inputs = await instructionDetail("QA5-INS-10");
      assert.equal(await inputs.getAttribute("data-instruction-source"), "dls_" + seen.instruction);
      await at("instruction-fill-remaining").press("Enter");
      assert.equal(quantityUnits(await inputs.inputValue()), 2000n);
      await takeIntoEditor("QA5-DEL-2", "2026-02-01", "2");
      const before = await find("delivery_documents", row => row.document_no === "QA5-INS-10");
      await commit("delivery-save-draft");
      const saved = await conserved("QA5-DEL-2", ["2"], ["2044"]);
      assert.equal(saved.doc.phase, "delivery_draft");
      const share = await find("delivery_sources", row => row.owner_line === saved.lines[0].id);
      assert.deepEqual([share.instruction_source, share.plan_item], [seen.instruction, seen.plan]);
      assert.equal((await find("delivery_documents", row => row.id === before.id)).source_revision, before.source_revision);
      await section("delivery");
      await at("delivery-reset").click();
      if (await at("leave").isVisible()) await at("leave-confirm").click();
      await at("delivery-view").selectOption("documents");
      await at("document-list").locator("tr").filter({ has: frame.getByRole("cell", { name: "QA5-DEL-2", exact: true }) })
        .getByRole("button", { name: "编辑草稿", exact: true }).press("Enter");
      await at("document-detail").getByRole("button", { name: "载入草稿编辑", exact: true }).press("Enter");
      assert.match(await at("delivery-registration-origin").innerText(), /QA5-INS-10.*1 行、1 个来源/);
      assert.equal(await at("actual-date").inputValue(), "2026-02-01");
      assert.equal(quantityUnits(await at("source-lines").getByLabel("来源数量", { exact: true }).inputValue()), 2000n);
    } else {
      await editor("register", "QA5-DEL-2", "2026-02-01"); await addLine("2"); await addSource("2", { instruction: seen.instruction });
    }
    await commit("delivery-confirm"); await conserved("QA5-DEL-8", ["8"], ["8177"]); await conserved("QA5-DEL-2", ["2"], ["2044"]);
  });
  await check("AC2 显式多源A2+A8合A10得102.22；单源10拆2+8得102.21", async () => {
    await editor("register", "QA5-MERGE", "2026-02-02"); await addLine("2"); await addSource("2");
    await addLine("8"); await addSource("8", { obligation: seen.source2 });
    await selectDeliveryMergeLines(at("delivery-lines"));
    await at("delivery-merge").click(); assert.equal(await at("delivery-lines").locator("tr").count(), 1);
    await commit("delivery-confirm"); await conserved("QA5-MERGE", ["10"], ["10222"]);
    await editor("register", "QA5-SPLIT", "2026-02-03"); await addLine("10"); await addSource("10", { obligation: seen.source2 });
    await at("delivery-lines").getByRole("button", { name: "拆分", exact: true }).click();
    await at("delivery-lines").getByLabel("保留数量", { exact: true }).fill("2");
    await at("delivery-lines").getByLabel("拆出数量", { exact: true }).fill("8");
    await at("delivery-lines").getByLabel("来源1随拆出行数量", { exact: true }).fill("8");
    await at("delivery-lines").getByRole("button", { name: "确定拆行", exact: true }).click();
    await commit("delivery-confirm"); await conserved("QA5-SPLIT", ["2", "8"], ["2044", "8177"]);
  });
  await check("AC4 实际4后转移剩余6并关闭，原义务保持60", async () => {
    seen.transferSource = await instruction("QA5-TRANSFER", "10");
    await editor("register", "QA5-TRANSFER-ACTUAL", "2026-02-04"); await addLine("4"); await addSource("4", { instruction: seen.transferSource }); await commit("delivery-confirm");
    await section("delivery"); await at("delivery-view").selectOption("documents");
    await at("document-list").locator("tr").filter({ hasText: "QA5-TRANSFER" }).filter({ has: frame.getByRole("button", { name: "转移余量", exact: true }) }).getByRole("button", { name: "转移余量", exact: true }).click();
    await at("transfer-no").fill("QA5-TRANSFER-NEW"); await at("transfer-date").fill("2026-02-05");
    // Dynamic buttons use the same formal transaction path and exact native confirmation.
    await frame.getByRole("button", { name: "预览转移余量", exact: true }).click(); await confirmTransaction(false);
    await section("delivery"); await at("delivery-view").selectOption("documents");
    await at("document-list").locator("tr").filter({ hasText: "QA5-TRANSFER-NEW" }).getByRole("button", { name: "关闭指令", exact: true }).click();
    await at("close-date").fill("2026-02-06"); await at("close-reason").fill("合成余量关闭");
    await frame.getByRole("button", { name: "预览关闭指令", exact: true }).click(); await confirmTransaction(false);
    assert.equal(quantityUnits((await find("obligations", row => row.id === seen.source)).quantity), 60000n);
  });
  await check("AC3 同单五用途、关联销售退回、未知价与免费0分别保存", async () => {
    const original = (await conserved("QA5-DEL-8", ["8"], ["8177"])).lines[0].id;
    await editor("register", "QA5-PURPOSES", "2026-02-07");
    await addLine("1", { price: "" }); await addLine("1", { purpose: "gift", price: "0" });
    await addLine("1", { purpose: "afterSales", price: "0" }); await addLine("1", { purpose: "repairRecycle", price: "" });
    await addLine("1", { purpose: "salesReturn", original: "ln_" + original }); await commit("delivery-confirm");
  });
  await check("AC5 原生拒绝保留输入，改日期再保存；超发5明确只分配2且不截断", async () => {
    await editor("register", "QA5-OVER", "2026-02-08"); await addLine("5"); await addSource("2");
    // 固定宿主只对含删除的事务弹窗。先保存额外的草稿行，实际移除后才能验证原生拒绝。
    await addLine("1");
    await commit("delivery-save-draft");
    const before = await snapshot();
    await section("delivery");
    await at("delivery-lines").getByRole("button", { name: "移除", exact: true }).nth(1).click();
    const kept = at("delivery-lines").getByLabel("行数量", { exact: true });
    assert.equal(quantityUnits(await kept.inputValue()), quantityUnits("5"));
    await kept.fill("5"); // 明确编辑宿主定点回读的 5.000，原生拒绝后仍应为用户输入的 5。
    assert.match(await at("delivery-unallocated").textContent(), /未分配 3/);
    await at("actual-date").fill(""); await at("delivery-confirm").click();
    assert.match(await at("delivery-feedback").textContent(), /实际交付日期/);
    assert.equal(await at("document-no").inputValue(), "QA5-OVER");
    await at("actual-date").fill("2026-02-08"); await at("delivery-confirm").click();
    const requestId = await awaitPreparedRequestId(frame);
    await confirmTransaction(true, { evidence: "delivery-rejected-effects" });
    assert.equal(await at("transaction-identity").textContent(), requestId);
    assert.equal(await at("document-no").inputValue(), "QA5-OVER");
    assert.equal(await at("delivery-lines").getByLabel("行数量", { exact: true }).inputValue(), "5");
    assert.deepEqual(await snapshot(), before, "Native rejection cannot create business facts");
    await at("transaction-discard").click();
    // Return to the preserved dirty delivery form without discarding it.
    await frame.locator('[data-section="delivery"]').click();
    assert.equal(await at("leave").isVisible(), false, "Returning to the owned delivery draft preserves its input");
    await commit("delivery-confirm");
    await section("delivery"); await at("delivery-view").selectOption("editor");
    assert.equal(await at("delivery-lines").locator("tr").count(), 0, "Applied clears the resubmittable payload");
    const after = await snapshot(); await at("delivery-confirm").click();
    assert.deepEqual(await snapshot(), after, "Duplicate click must not create another actual");
  });
  if (verifyRegistration) await check("按指令分次登记：等量双来源实发 3 和 5，带入不写入，保留单行与来源身份", async () => {
    await editor("instruction", "QA51-INS", "2026-02-08");
    await addLine("10"); await addSource("5"); await addSource("5", { obligation: seen.source2 });
    await commit("delivery-save-draft");
    await section("delivery"); await at("issue-date").fill("2026-02-08"); await commit("delivery-confirm");
    const original = await conserved("QA51-INS", ["10"], ["10222"]);
    assert.equal(original.doc.phase, "instruction_open");
    const before = await snapshot();
    const shares = before.delivery_sources.filter(row => row.owner_line === original.lines[0].id).sort((a, b) => a.order - b.order);
    assert.deepEqual(shares.map(row => [row.obligation, quantityUnits(row.quantity)]), [[seen.source, 5000n], [seen.source2, 5000n]]);
    [seen.firstShare, seen.secondShare] = shares.map(row => row.id);
    await section("delivery");
    await at("delivery-view").selectOption("documents");
    const picker = frame.locator('[data-editor="documents"] summary').filter({ hasText: "开放指令余量" });
    if (!await at("delivery-open").isVisible()) await picker.click();
    await at("delivery-open").selectOption("dls_" + seen.secondShare);
    const viewSelected = at("delivery-open-action").getByRole("button", { name: "查看所选指令", exact: true });
    await viewSelected.press("Enter");
    const inputs = at("instruction-registration").locator("input[data-instruction-source]");
    assert.equal(await inputs.nth(1).evaluate(el => el === el.ownerDocument.activeElement), true);
    assert.deepEqual(await inputs.evaluateAll(nodes => nodes.map(el => el.dataset.instructionSource)), shares.map(row => "dls_" + row.id));
    // 确认框执行期间 workspace 为 inert。取消要保留数量，成功后应直接继续录入新选中的来源。
    await inputs.nth(1).fill("3");
    await at("delivery-open").selectOption("dls_" + seen.firstShare);
    await viewSelected.press("Enter");
    assert.equal(await at("leave-cancel").evaluate(el => el === el.ownerDocument.activeElement), true);
    await at("leave-cancel").press("Enter");
    assert.equal(await viewSelected.evaluate(el => el === el.ownerDocument.activeElement), true);
    assert.equal(await inputs.nth(1).inputValue(), "3");
    assert.equal(await at("transaction-identity").textContent(), "");
    await viewSelected.press("Enter");
    await at("leave-confirm").press("Enter");
    await frame.locator("#workspace:not([inert])").waitFor({ state: "attached" });
    assert.equal(await at("leave").isVisible(), false);
    assert.equal(await inputs.nth(0).evaluate(el => el === el.ownerDocument.activeElement), true);
    assert.equal(await inputs.nth(0).getAttribute("data-instruction-source"), "dls_" + seen.firstShare);
    assert.deepEqual(await inputs.evaluateAll(nodes => nodes.map(el => el.value)), ["", ""]);
    assert.equal(await at("transaction-identity").textContent(), "");
    await inputs.nth(0).fill("3"); await inputs.nth(1).fill("5");
    await at("instruction-registration").evaluate(el => el.scrollIntoView({ block: "center" }));
    await photo("registration", 692, "light");
    await takeIntoEditor("QA51-ACTUAL", "2026-02-09", "8");
    assert.deepEqual(await snapshot(), before, "起草只带入本地编辑器，宿主业务记录应保持原样");
    await commit("delivery-confirm");
  });
  await verifyBusiness(); await section("delivery"); await at("delivery-view").selectOption("documents"); await photographs();
  await check("AC5 真实applied回执消费前中断，冷进程必须只核验原请求", async () => {
    await editor("register", "QA5-UNKNOWN", "2026-02-09"); await addLine("1", { price: "" });
    await at("delivery-confirm").click();
    const pendingRequestId = await awaitPreparedRequestId(frame);
    await fs.writeFile(checkpoint, JSON.stringify({ runId: owner.runId, workspaceId: workspace.workspaceId,
      startedAtUtc: owner.startedAtUtc, bindings, seen, receipts, presentations, pendingRequestId, snapshot: await snapshot() }, null, 2));
    assert.equal(typeof interruptApplied, "function", "A real owned Host receipt interruption driver is required");
    await interruptApplied(pendingRequestId);
  });
  return { status: "passed-delivery-hot-awaiting-cold-recovery", workspaceId: workspace.workspaceId, receipts, presentations,
    notRun: ["原请求冷进程恢复由delivery-cold验收", "真实Host双业务窗口UI竞争（宿主当前无第二应用入口）；正式manifest的Go双preview竞争单独验证写边界", "applied后查询刷新失败只在插件UI行为回归覆盖，未注入真实Host查询故障"] };
}
