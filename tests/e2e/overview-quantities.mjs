import assert from "node:assert/strict";
import path from "node:path";
import { readOverviewUi } from "./overview-perf.mjs";

// 从已授权的真实表独立核对样例，不把申请、交付来源或实票分配再当一笔实绩。
async function readQuantityEvidence({ capture, bindings, report }) {
  const keys = ["delivery_documents", "delivery_lines", "delivery_sources", "invoice_request_lines",
    "invoice_request_sources", "actual_invoices", "actual_invoice_lines", "invoice_allocations"];
  const tables = await capture(Object.fromEntries(keys.map(key => [key, bindings[key]])));
  const get = (key, row, field) => {
    const column = tables[key].fields.find(f => f.identity.fieldId === bindings[key].fields[field])?.identity.physicalName;
    assert.ok(column && row.cells[column].present, key + "." + field);
    return row.cells[column].value;
  };
  const one = (entity, field, value) => {
    const rows = tables[entity].rows.filter(row => get(entity, row, field) === value);
    assert.equal(rows.length, 1, entity + " · " + value);
    return { id: rows[0].id, value: name => get(entity, rows[0], name) };
  };
  const { pkg, material, project, obligation, actual, request } = report.ids;
  const delivery = one("delivery_documents", "document_no", "QA7-ACTUAL");
  const line = one("delivery_lines", "document", delivery.id);
  const share = one("delivery_sources", "owner_line", line.id);
  assert.equal(delivery.id, actual);
  assert.equal(delivery.value("phase"), "delivery_confirmed");
  assert.equal(delivery.value("date").slice(0, 10), "2026-12-31");
  assert.deepEqual(["project","package","material","purpose","unit","currency","quantity"].map(line.value),
    [project,pkg,material,"normal","件","CNY","3.000"]);
  assert.deepEqual(["obligation","quantity"].map(share.value), [obligation,"3.000"]);
  const requested = one("invoice_request_lines", "request", request);
  const source = one("invoice_request_sources", "request_line", requested.id);
  assert.deepEqual(["material","material_unit","quantity"].map(requested.value), [material,"件","1.000"]);
  assert.deepEqual(["project","package","obligation","quantity"].map(source.value), [project,pkg,obligation,"1.000"]);
  const invoice = one("actual_invoices", "invoice_no", "QA7-INVOICE");
  const face = one("actual_invoice_lines", "invoice", invoice.id);
  const allocation = one("invoice_allocations", "actual_line", face.id);
  assert.deepEqual(["direction","currency"].map(invoice.value), ["blue","CNY"]);
  assert.equal(invoice.value("date").slice(0,10), "2026-12-31");
  assert.deepEqual(["material","face_unit","quantity"].map(face.value), [material,"件","1.000"]);
  assert.deepEqual(["owner_kind","application_source","invoice","project","package","obligation","quantity"].map(allocation.value),
    ["requestSource", source.id, invoice.id, project, pkg, obligation, "1.000"]);
  return { delivery:delivery.id, line:line.id, share:share.id, invoice:invoice.id, face:face.id, allocation:allocation.id };
}

export async function verifyQuantityComparison({ page, frame, owner, report, bindings, capture, ready, other, stage }) {
  const at = id => frame.locator("#" + id);
  const { pkg, project, material } = report.ids;
  const anchored = await readQuantityEvidence({ report, capture, bindings });
  const sources = async () => (await readOverviewUi(frame, report, "candidate", 180000)).sources;
  const filters = ["ov-project", "ov-agreement", "ov-package", "ov-material", "ov-period-start", "ov-period-end", "ov-as-of"];
  const current = () => Promise.all(filters.map(key => at(key).inputValue()));
  await ready();
  const original = await current();
  const before = await sources();
  const evidence = { stage, runId:owner.runId, ...anchored };
  assert.equal(original[0], project);
  assert.equal(original[2], pkg);
  assert.equal(original[3], "");
  await at("ov-material").selectOption(material);
  await at("ov-as-of").fill("2026-12-31");
  const remaining = at("ov-sections").locator('details[data-ov-section="开票申请剩余"] table tbody tr').filter({hasText:"QA7-REQUEST"});
  assert.equal(await remaining.count(), 1);
  assert.match((await remaining.locator("td").nth(12).textContent()).trim(), /^0(?:\.0+)?$/);
  const group = at("ov-quantity");
  const summary = group.locator(":scope > summary");
  const search = at("ov-quantity-search");
  const open = () => group.evaluate(node => node.open);
  const wasOpen = await open();
  if (!wasOpen) await summary.press("Enter");
  await search.waitFor();
  const quantities = [];
  const matched = (pack, key) => at("ov-quantity-rows").locator('tr[data-package="' + pack + '"][data-material="' + key + '"]');
  async function checkQuantities(pack, key, expected) {
    await ready();
    const row = matched(pack, key);
    await row.waitFor();
    assert.equal(await row.count(), 1);
    const column = name => row.locator('[data-quantity="' + name + '"]').innerText();
    assert.equal((await column("unit")).trim(), "件");
    const cells = await Promise.all(["delivery", "invoice", "difference"].map(column));
    const direction = (await column("direction")).trim();
    for (const [i, raw] of cells.entries()) {
      const value = raw.trim().replace(/^\+/, "").replace(/\.0+$/, "");
      assert.equal(value, String(expected[i]));
    }
    assert.equal(direction, expected[2] > 0 ? "交付多" : "相等");
    quantities.push({pack, key, cells, direction, cutoff:await at("ov-as-of").inputValue()});
    await row.scrollIntoViewIfNeeded();
    return row;
  }
  async function originalButton(kind, no, id) {
    const entity = kind === "delivery" ? "delivery_documents" : "actual_invoices";
    const sourceId = kind === "delivery" ? anchored.line : anchored.face;
    const item = at("ov-quantity-lines").locator('tr[data-side="' + kind + '"][data-id="' + sourceId + '"]');
    const detail = at("ov-quantity-detail");
    if (!await item.isVisible()) await matched(pkg, material).getByRole("button").press("Enter");
    await detail.waitFor();
    await item.waitFor();
    assert.equal(await item.count(), 1);
    const text = await item.innerText();
    assert.ok(text.includes(no) && text.includes(id) && text.includes(sourceId));
    assert.ok(text.includes(kind === "delivery" ? anchored.share : anchored.allocation));
    assert.match(text, /已计入/);
    const jump = item.locator('button[data-document-entity="' + entity + '"][data-document-id="' + id + '"]');
    await jump.waitFor();
    assert.equal(await jump.count(), 1);
    return jump;
  }
  assert.equal(await search.inputValue(), "");
  if (stage !== "after") {
    await at("ov-as-of").fill("2026-12-30");
    await checkQuantities(pkg, material, [0,0,0]);
    await at("ov-as-of").fill("2026-12-31");
  }
  await checkQuantities(pkg, material, [3,1,2]);
  await at("ov-period-end").fill("2027-01-03");
  await at("ov-as-of").fill("2027-01-03");
  await at("ov-period-start").fill("2027-01-01");
  await checkQuantities(pkg, material, [3,1,2]);
  const selected = await current();
  await page.screenshot({ path:path.join(owner.runRoot, "comparison-" + stage + ".png") });
  if (stage !== "after") {
    for (const [kind, no, section] of [["delivery","QA7-ACTUAL","delivery"],["invoice","QA7-INVOICE","invoicing"]]) {
      await search.fill(no.toLowerCase());
      assert.equal(await matched(pkg, material).count(), 1);
      const jump = await originalButton(kind, no, anchored[kind]);
      await jump.press("Enter");
      const heading = frame.locator(kind === "delivery" ? "#document-detail h3" : "#invoice-detail .invoice-document-heading");
      await heading.filter({hasText:no}).waitFor();
      await ready();
      assert.equal((await heading.innerText()).split(" · ")[0], no);
      assert.equal(await frame.locator('[data-section="' + section + '"]').getAttribute("aria-pressed"), "true");
      if (kind === "invoice") assert.equal(await at("invoice-view").inputValue(), "actual");
      assert.equal(await at("transaction-identity").textContent(), "");
      await page.screenshot({ path:path.join(owner.runRoot, "comparison-" + stage + "-" + kind + ".png") });
      await at("document-lookup-return").press("Enter");
      await search.waitFor();
      await ready();
      assert.deepEqual(await current(), selected);
      assert.equal(await frame.locator('[data-section="overview"]').getAttribute("aria-pressed"), "true");
      assert.equal(await jump.evaluate(element => element === document.activeElement), true);
      assert.equal(await search.inputValue(), no.toLowerCase());
      await checkQuantities(pkg, material, [3,1,2]);
      await search.fill("");
    }
  }
  if (other) {
    await at("ov-package").selectOption(other.pkg2);
    await at("ov-material").selectOption(material);
    await checkQuantities(other.pkg2, material, [1,0,1]);
    await at("ov-material").selectOption(other.materialB);
    await checkQuantities(other.pkg2, other.materialB, [1,0,1]);
    await at("ov-package").selectOption(pkg);
    await at("ov-material").selectOption(material);
    await checkQuantities(pkg, material, [3,1,2]);
  }
  if (!wasOpen) await summary.press("Enter");
  assert.equal(await open(), wasOpen);
  await at("ov-material").selectOption(original[3]);
  await at("ov-period-start").fill(original[4]);
  await at("ov-period-end").fill(original[5]);
  await at("ov-as-of").fill(original[6]);
  assert.deepEqual(await current(), original);
  assert.equal(await at("transaction-identity").textContent(), "");
  assert.deepEqual(await sources(), before);
  assert.deepEqual(await readQuantityEvidence({ report, capture, bindings }), anchored);
  return { ...evidence, quantities, unchangedSources:before.length };
}

export async function verifyNarrowComparison({ page, frame, owner, report }) {
  const group = frame.locator("#ov-quantity");
  const summary = group.locator(":scope > summary");
  const wasOpen = await group.evaluate(node => node.open);
  if (!wasOpen) await summary.press("Enter");
  await summary.press("Tab");
  const search = group.locator("#ov-quantity-search");
  assert.ok(await search.evaluate(node => node === document.activeElement));
  await search.fill("qa7-invoice");
  const row = group.locator('#ov-quantity-rows tr[data-package="' + report.ids.pkg + '"][data-material="' + report.ids.material + '"]');
  await row.waitFor();
  const open = row.locator("button[data-group]");
  await open.press("Enter");
  const layout = await group.evaluate(node => ({
    width:node.clientWidth, content:node.scrollWidth, viewport:node.ownerDocument.documentElement.clientWidth,
    lines:[...node.querySelectorAll("#ov-quantity-lines tr[data-side]")].map(tr => tr.dataset.side).sort(),
    focused:node.ownerDocument.activeElement?.id,
    named:[...node.querySelectorAll("tbody td[data-quantity]")].every(td => td.dataset.label),
  }));
  assert.deepEqual(layout.lines, ["delivery", "invoice"]);
  assert.equal(layout.focused, "ov-quantity-title");
  assert.ok(layout.width > 0 && layout.content <= layout.width + 1 && layout.width <= layout.viewport);
  assert.ok(layout.named);
  await page.screenshot({ path:path.join(owner.runRoot, "comparison-narrow.png") });
  await group.locator("#ov-quantity-back").press("Enter");
  assert.ok(await open.evaluate(el => el === document.activeElement));
  await search.fill("");
  if (!wasOpen) await summary.press("Enter");
  return layout;
}
