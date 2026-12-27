import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

const fields = {
  projects: ["code"], packages: ["code", "project"], materials: ["code", "unit"],
  parties: ["code"], agreements: ["code", "customer", "currency"], price_versions: ["code", "agreement", "currency", "version"],
  package_materials: ["package", "material", "quantity", "note"],
  quota_schemes: ["code", "name", "version", "expected_items", "status"],
  quota_items: ["scheme", "material", "unit_quantity", "confirmed"],
  column_batches: ["package", "label", "group_id"], batch_quota_uses: ["batch", "quota_scheme", "seq"],
  obligations: ["source_key", "package", "material", "unit", "quantity", "unpriced_currency", "price_version", "draft_source", "basis_note"],
  obligation_exceptions: ["package", "material", "column_batch", "obligation", "unit_quantity", "reason"],
};
for (const dir of ["delivery", "invoice"]) {
  fields[dir + "_series"] = ["code", "package", "current_version"];
  fields[dir + "_plan_versions"] = ["series", "version", "expected_items", "confirmed"];
  fields[dir + "_plan_logical_items"] = ["series", "obligation", "column_batch", "quota_use", "quota_item", "exception", "confirmed"];
  fields[dir + "_plan_items"] = ["plan_version", "logical_item", "share", "obligation", "quantity", "plan_date", "confirmed"];
}
const planningTables = Object.keys(fields).filter(k => !["projects", "packages", "materials", "package_materials", "parties", "agreements", "price_versions"].includes(k));
const dateText = value => {
  assert.match(value, /^\d{4}-\d\d-\d\d(?: 00:00:00\.000Z)?$/);
  return value.slice(0, 10);
};

// The host stores scale-3 quantities; the UI may display their exact integer equivalent.
const displayQuantity = value => value.replace(/\.0{1,3}$/, "");
const json = async file => JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
function only(matches, label) { assert.equal(matches.length, 1, label); return matches[0]; }

/** Caller owns the verified WPF process and installed app, calls installModelObserver before opening it,
 * obtains completed bindings from formal model.read, and registers rules natively in this session.
 * Use the same owned run in a separate Host process for cold=true. No grants, installation or desktop launch here. */
export async function runPlanningFlow({ page, frame, owner, bindings, hostRead, observeTable, check, saveRecord, confirmTransaction, cold = false }) {
  assert.match(owner.runId, /^[a-f0-9]{32}$/);
  assert.equal(path.resolve(owner.runRoot), path.resolve(import.meta.dirname, "../../.ai-flow/runtime/e2e", owner.runId));
  assert.equal(path.resolve(owner.dataRoot), path.resolve(owner.runRoot, "local-data"));
  assert.ok(Number.isInteger(owner.pid) && owner.pid > 0 && Number.isFinite(Date.parse(owner.startedAtUtc)));
  const registry = await json(path.join(owner.dataRoot, "shell/workspace-registry-v2.json"));
  const workspace = only(registry.workspaces, "exactly one owned isolated workspace");
  assert.ok(path.resolve(workspace.selectedRoot).startsWith(path.resolve(owner.dataRoot) + path.sep));
  const identity = await json(path.join(workspace.selectedRoot, ".vibetable/workspace.json"));
  assert.equal(identity.workspaceId, workspace.workspaceId);
  const checkpoint = path.join(owner.runRoot, "planning-flow-seed.json");
  const seen = {}, receipts = [], presentations = [], shapes = {};
  const at = id => frame.locator("#" + id);
  async function rows(entity) {
    const binding = bindings[entity]; assert.ok(binding, entity);
    if (!shapes[entity]) {
      observeTable(binding.tableId);
      const schema = await hostRead("schema.getTable", { tableId: binding.tableId });
      shapes[entity] = Object.fromEntries(fields[entity].map(key => [key, only(schema.fields.filter(f =>
        f.identity.fieldId === binding.fields[key]), entity + "." + key).identity.physicalName]));
    }
    const reply = await hostRead("query.page", { tableId: binding.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } });
    assert.ok(reply.rows.length < 100, "Expected small synthetic fixture; refusing a truncated read: " + entity);
    return reply.rows.map(raw => {
      const row = { id: raw.id };
      for (const [key, physical] of Object.entries(shapes[entity])) {
        assert.ok(Object.hasOwn(raw, physical), entity + "." + key + " missing from real query");
        row[key] = raw[physical];
      }
      return row;
    }).sort((a, b) => a.id.localeCompare(b.id));
  }
  const find = async (entity, predicate) => only((await rows(entity)).filter(predicate), entity);
  async function snapshot() {
    const result = {};
    for (const entity of Object.keys(fields)) result[entity] = await rows(entity);
    return result;
  }
  async function planning(view) {
    await frame.locator('[data-section="planning"]').click();
    await frame.locator("#planning-fields:not([disabled])").waitFor({ state: "attached", timeout: 120000 });
    await at("planning-view").selectOption(view);
    if (!["quota", "simulation"].includes(view)) await at("planning-package").selectOption(seen.pkg);
  }
  async function commit(button, duringPreview) {
    await at(button).click();
    await frame.locator("#transaction-submit:not([disabled])").waitFor({ state: "attached" });
    const requestId = await at("transaction-identity").textContent(); assert.ok(requestId);
    assert.ok(!receipts.some(r => r.requestId === requestId), "Original request reused by another save");
    if (duringPreview) await duringPreview();
    await confirmTransaction(false);
    const applied = await frame.locator("body").evaluate((_, id) =>
      window.__pmvtModelEvidence?.map(e => e.reply?.result).filter(r => r?.requestId === id && r.status === "applied").at(-1), requestId);
    assert.equal(applied?.workspaceId, workspace.workspaceId, "Missing real SDK receipt for " + requestId);
    assert.equal(applied.receipt.status, "applied");
    assert.ok(applied.receipt.changeSetId && applied.receipt.rows.length);
    receipts.push({ requestId, changeSetId: applied.receipt.changeSetId });
    return applied.newIds;
  }
  async function photo(name) {
    const presentation = await frame.locator("html").evaluate(el => ({
      theme: el.dataset.theme ?? null, density: el.dataset.density ?? null,
      width: el.clientWidth, height: el.clientHeight, bodyScrollWidth: el.ownerDocument.body.scrollWidth,
    }));
    assert.ok(presentation.width > 0 && presentation.height > 0);
    if (cold) {
      assert.ok(presentation.width <= 760, "Narrow evidence requires the actual iframe viewport to fit");
      assert.ok(presentation.bodyScrollWidth <= presentation.width + 1, "The planning page must fit without horizontal page scrolling");
    }
    const theme = ["light", "dark"].includes(presentation.theme) ? presentation.theme : "host";
    const filename = "planning-" + (cold ? "cold-" : "") + name + "-" + theme + "-" + presentation.width + ".png";
    await page.screenshot({ path: path.join(owner.runRoot, filename) });
    presentations.push({ filename, ...presentation });
  }
  async function details(id) {
    const element = at(id);
    if (!(await element.evaluate(el => el.open))) await element.locator("summary").click();
  }
  const directionCode = d => "QA4-" + d.toUpperCase();
  async function history(dir, withScreenshot) {
    await planning(dir); await at("schedule-series").selectOption(seen[dir].series);
    await details("schedule-history");
    for (const [version, date] of [[seen[dir].oldVersion, "2026-02-02"], [seen[dir].newVersion, "2026-03-02"]]) {
      await at("history-version").selectOption(version);
      const cells = await at("history-lines").locator("tr").evaluateAll(rs => rs.map(r => [...r.cells].map(c => c.textContent)));
      const a2 = cells.filter(c => c[0].includes("QA4-A2")).map(c => [displayQuantity(c[2]), c[3]]).sort();
      assert.deepEqual(a2, [["4", date], ["6", "2026-01-31"]]);
      if (dir === "delivery") assert.ok(cells.filter(c => c[0].includes("QA4-A2")).every(c => c[1].includes("v1")));
      if (dir === "invoice") assert.ok(cells.some(c => c[0].includes("QA4-A10") && c[0].includes("QA4-USD") && c[0].includes("USD") && displayQuantity(c[2]) === "10" && c[1] === "直接安排"));
    }
    const series = await find(dir + "_series", r => r.id === seen[dir].series);
    assert.equal(series.current_version, seen[dir].newVersion);
    const versions = (await rows(dir + "_plan_versions")).filter(r => r.series === series.id);
    assert.deepEqual(versions.map(v => v.version).sort(), [1, 2]);
    const logical = (await rows(dir + "_plan_logical_items")).filter(l => l.series === series.id && l.obligation === seen.a2Source);
    const source = only(logical, "One A2 logical origin across both versions and split dates");
    assert.equal(source.column_batch || null, dir === "delivery" ? seen.firstBatch : null);
    assert.equal(source.quota_use || null, dir === "delivery" ? seen.firstUse : null);
    const quotaItem = dir === "delivery" ? (await find("quota_items", i => i.scheme === seen.q && i.material === seen.A2)).id : null;
    assert.equal(source.quota_item, quotaItem);
    assert.equal(source.exception, null);
    const items = (await rows(dir + "_plan_items")).filter(i => i.logical_item === source.id);
    for (const [version, movedDate] of [[seen[dir].oldVersion, "2026-02-02"], [seen[dir].newVersion, "2026-03-02"]]) {
      assert.deepEqual(items.filter(i => i.plan_version === version).sort((a, b) => a.share - b.share)
        .map(i => [i.share, i.quantity, dateText(i.plan_date), i.obligation]), [[1, "6.000", "2026-01-31", seen.a2Source], [2, "4.000", movedDate, seen.a2Source]]);
    }
    if (cold && dir === "invoice") {
      const direct = at("schedule-lines").getByRole("cell", { name: "直接安排", exact: true }).first();
      assert.equal(await direct.evaluate(cell => {
        const text = document.createRange();
        text.selectNodeContents(cell);
        return text.getClientRects().length;
      }), 1, "直接安排在窄屏计划表中应完整显示为一行");
    }
    if (withScreenshot) await photo(dir + "-history");
  }
  async function exceptionHistory() {
    await planning("delivery"); await at("schedule-series").selectOption(seen.exceptionSeries);
    await details("schedule-history"); await at("history-version").selectOption(seen.exceptionVersion);
    const line = only(await at("history-lines").locator("tr").allTextContents(), "one exception plan line");
    assert.ok(line.includes("已确认例外 · QA4单列确认"));
    const logical = await find("delivery_plan_logical_items", l => l.series === seen.exceptionSeries);
    assert.deepEqual([logical.exception, logical.quota_use, logical.quota_item, logical.column_batch, logical.obligation],
      [seen.exception, null, null, seen.a03, seen.a2Source]);
    const item = await find("delivery_plan_items", i => i.logical_item === logical.id);
    assert.deepEqual([item.plan_version, item.quantity, dateText(item.plan_date)], [seen.exceptionVersion, "2.000", "2026-03-03"]);
  }
  if (cold) {
    const before = await json(checkpoint);
    assert.equal(before.runId, owner.runId); assert.equal(before.workspaceId, workspace.workspaceId);
    assert.notEqual(before.startedAtUtc, owner.startedAtUtc, "Cold phase requires a new Host process");
    assert.deepEqual(bindings, before.bindings);
    Object.assign(seen, before.seen);
    await check("AC1–5 冷重开保留本工作区的行 ID、原来源、数量、定额选用、两方向版本及日期", async () => {
      assert.deepEqual(await snapshot(), before.snapshot);
      for (const direction of ["delivery", "invoice"]) await history(direction, true);
      await exceptionHistory();
    });
    return { status: "passed-planning-cold", workspaceId: workspace.workspaceId, presentations };
  }
  await assert.rejects(fs.stat(checkpoint), { code: "ENOENT" }, "A completed hot run must be reopened cold");
  for (const entity of planningTables) assert.equal((await rows(entity)).length, 0, "Hot phase requires empty planning tables: " + entity);
  assert.ok(!(await rows("projects")).some(r => r.code === "QA4-P"), "Planning flow seed already exists");
  await check("AC3 通过正式建档保存包件、三个物料及未知数量草稿，再明确确认两个独立来源", async () => {
    await frame.locator('[data-section="projects"]').click();
    await saveRecord("projects", { code: "QA4-P", name: "合成物料计划项目" });
    const project = (await find("projects", r => r.code === "QA4-P")).id;
    await saveRecord("packages", { code: "QA4-PKG", name: "合成计划包件", project });
    seen.pkg = (await find("packages", r => r.code === "QA4-PKG" && r.project === project)).id;
    await saveRecord("parties", { code: "QA4-C", name: "合成计划客户", kind: "customer" });
    const customer = (await find("parties", r => r.code === "QA4-C")).id;
    await saveRecord("agreements", { code: "QA4-AGR", name: "合成计划合同", kind: "contract", currency: "USD", customer });
    const agreement = (await find("agreements", r => r.code === "QA4-AGR")).id;
    await saveRecord("package_agreement_bindings", { package: seen.pkg, agreement, bound_date: "2026-01-01" });
    await saveRecord("price_versions", { code: "QA4-USD", agreement, version: "1", price: "2.50", currency: "USD" });
    seen.price = (await find("price_versions", r => r.code === "QA4-USD" && r.agreement === agreement)).id;
    for (const material of ["A2", "A10", "B"]) {
      await saveRecord("materials", { code: "QA4-" + material, name: "合成物料" + material, unit: "件" });
      seen[material] = (await find("materials", r => r.code === "QA4-" + material)).id;
    }
    await saveRecord("package_materials", { package: seen.pkg, material: seen.A2, quantity: "", note: "QA4空数量草稿" });
    const draft = await find("package_materials", r => r.note === "QA4空数量草稿"); assert.equal(draft.quantity, null);
    await planning("source"); await at("source-draft").selectOption(draft.id);
    assert.equal(await at("source-quantity").inputValue(), "");
    await at("source-quantity").fill("12"); await at("source-currency").selectOption("CNY");
    seen.a2Source = (await commit("source-confirm")).obligations.obligation;
    const source = await find("obligations", r => r.id === seen.a2Source);
    assert.deepEqual([source.draft_source, source.source_key, source.quantity, source.material], [draft.id, draft.id, "12.000", seen.A2]);
    assert.deepEqual([source.unpriced_currency, source.price_version], ["CNY", null]);
    assert.equal((await find("package_materials", r => r.id === draft.id)).quantity, null);
    await planning("source"); await at("source-material").selectOption(seen.A10);
    await at("source-code").fill("QA4-A10-依据"); await at("source-quantity").fill("10"); await at("source-currency").selectOption("USD");
    await at("source-price").selectOption(seen.price);
    await at("source-note").fill("合成直接录入来源"); seen.a10Source = (await commit("source-confirm")).obligations.obligation;
    const priced = await find("obligations", r => r.id === seen.a10Source);
    assert.deepEqual([priced.price_version, priced.unpriced_currency], [seen.price, null]);
  });
  async function quota(code, name, a2, other) {
    await planning("quota"); await at("quota-existing").selectOption("");
    await at("quota-code").fill(code); await at("quota-name").fill(name);
    for (const [id, amount] of [[seen.A2, a2], [seen.B, other]]) {
      await at("quota-material").selectOption(id); await at("quota-quantity").fill(amount); await at("quota-add").click();
    }
    return (await commit("quota-publish")).quota_schemes.scheme;
  }
  async function batches(range, group, scheme) {
    await planning("batch"); await at("batch-edit").selectOption("");
    await at("batch-range").fill(range); await at("batch-group").fill(group);
    if (scheme) await at("batch-quota").selectOption(scheme);
    return commit("batch-create");
  }
  await check("AC1–2 自定义范围与编组；重叠、反向和重号阻断；相同编组可选不同方案", async () => {
    seen.q = await quota("QA4-Q", "合成方案甲", "12", "1");
    seen.alt = await quota("QA4-ALT", "合成方案乙", "5", "0");
    await planning("batch");
    for (const [range, diagnostic] of [["3–1", "小于起号"], ["1–3、3–5", "重叠"], ["A01、A01", "重复"], ["A1-A03,A03", "补零格式不同"]]) {
      await at("batch-range").fill(range); assert.ok(await at("batch-create").isDisabled());
      assert.ok((await at("batch-preview").textContent()).includes(diagnostic));
    }
    await at("planning-reset").click(); await at("leave-confirm").click();
    const first = await batches("第1–2、5列", "4", seen.q);
    seen.firstBatch = first.column_batches.batch_1; seen.firstUse = first.batch_quota_uses.use_1;
    await batches("101–102", "4", seen.alt);
    await batches("01", "2", ""); await batches("A01、A03", "5", "");
    for (const group of ["6", "8", "16"]) await batches("T" + group, group, "");
    const all = await rows("column_batches");
    assert.deepEqual(all.map(b => b.label).sort(), ["1", "2", "5", "101", "102", "01", "A01", "A03", "T6", "T8", "T16"].sort());
    assert.deepEqual([...new Set(all.map(b => b.group_id))].sort(), ["2", "4", "5", "6", "8", "16"].sort());
    const uses = await rows("batch_quota_uses");
    for (const b of all) {
      assert.equal(b.package, seen.pkg);
      const u = uses.filter(r => r.batch === b.id);
      if (["1", "2", "5", "101", "102"].includes(b.label))
        assert.deepEqual(u.map(r => [r.seq, r.quota_scheme]), [[1, b.label.startsWith("10") ? seen.alt : seen.q]]);
      else assert.equal(u.length, 0);
    }
    seen.a03 = only(all.filter(b => b.label === "A03"), "A03").id;
    await planning("batch"); await at("batch-range").fill("01");
    assert.ok(await at("batch-create").isDisabled()); assert.match(await at("batch-preview").textContent(), /已有列批/);
    await photo("range-conflict"); await at("planning-reset").click(); await at("leave-confirm").click();
  });
  await check("AC2–3 明确例外优先、缺方案与零定额分开；建议按列批固定版本与物料展示", async () => {
    await planning("exception"); await at("exception-batch").selectOption(seen.a03); await at("exception-material").selectOption(seen.A2);
    await at("exception-source").selectOption(seen.a2Source); await at("exception-quantity").fill("3"); await at("exception-reason").fill("QA4单列确认");
    seen.exception = (await commit("exception-confirm")).obligation_exceptions.exception;
    const saved = await find("obligation_exceptions", r => r.id === seen.exception);
    assert.deepEqual([saved.column_batch, saved.obligation, saved.unit_quantity, saved.reason], [seen.a03, seen.a2Source, "3.000", "QA4单列确认"]);
    await planning("delivery"); await details("schedule-suggestions");
    assert.deepEqual((await at("suggestion-batches").locator("label").allTextContents()).map(label => label.trim()),
      ["1", "01", "2", "5", "101", "102", "A01", "A03", "T6", "T8", "T16"]);
    for (const label of ["1", "101", "A01", "A03"]) await at("suggestion-batches").getByLabel(label, { exact: true }).check();
    const cells = await at("suggestion-lines").locator("tr").evaluateAll(rs => rs.map(r => [...r.cells].slice(0, 4).map(c => c.textContent)));
    const suggestion = (batch, code) => only(cells.filter(r => r[0] === batch && r[1].includes(code)), batch + "/" + code);
    assert.equal(displayQuantity(suggestion("1", "QA4-A2")[2]), "12");
    assert.equal(displayQuantity(suggestion("101", "QA4-A2")[2]), "5"); assert.equal(displayQuantity(suggestion("101", "QA4-B")[2]), "0");
    assert.equal(suggestion("A03", "QA4-A2")[3], "已确认例外 · QA4单列确认"); assert.equal(displayQuantity(suggestion("A03", "QA4-A2")[2]), "3");
    assert.equal(suggestion("A01", "—")[2], "—"); await photo("quota-suggestions");
  });
  async function addDirect(source, amount, date) {
    await at("schedule-obligation").selectOption(source); await at("schedule-quantity").fill(amount);
    await at("schedule-date").fill(date); await at("schedule-add").click();
  }
  for (const dir of ["delivery", "invoice"]) {
    await check("AC3–4 " + dir + "：只选所需物料或直接录入，跨月6+4、原子切版与历史核对", async () => {
      await planning(dir); await at("schedule-code").fill(directionCode(dir));
      if (dir === "delivery") {
        await details("schedule-suggestions"); await at("suggestion-batches").getByLabel("1", { exact: true }).check();
        const candidates = at("suggestion-lines").locator("tr");
        const matches = await candidates.evaluateAll(rs => rs.flatMap((r, idx) =>
          r.cells[0].textContent === "1" && r.cells[1].textContent.includes("QA4-A2") ? [idx] : []));
        await candidates.nth(only(matches, "selected A2 suggestion")).getByRole("button", { name: "采用" }).click();
        assert.equal(displayQuantity(await at("schedule-quantity").inputValue()), "12");
      }
      await addDirect(seen.a2Source, "10", "2026-01-31");
      const tr = at("schedule-lines").locator("tr").filter({ hasText: "QA4-A2" });
      await tr.getByRole("button", { name: "拆分", exact: true }).click();
      await tr.getByLabel("移出数量").fill("4"); await tr.getByLabel("移至日期").fill("2026-02-02");
      await tr.getByRole("button", { name: "确定拆分" }).click();
      if (dir === "invoice") await addDirect(seen.a10Source, "10", "2026-02-03");
      assert.equal(await at("schedule-lines").locator("tr").count(), dir === "invoice" ? 3 : 2);
      assert.equal(await at("schedule-lines").locator("tr").filter({ hasText: "QA4-B" }).count(), 0);
      const created = await commit("schedule-publish", async () => {
        assert.equal((await rows(dir + "_plan_versions")).length, 0, "Preview must not publish");
        assert.equal((await rows(dir + "_plan_items")).length, 0);
      });
      const series = created[dir + "_series"].series, oldVersion = created[dir + "_plan_versions"].version;
      await planning(dir); await at("schedule-series").selectOption(series);
      // Find the share by its editable date, independently of PocketBase's record order.
      const dateFields = at("schedule-lines").getByLabel("计划行日期");
      let changed = 0;
      for (const input of await dateFields.all()) {
        if ((await input.inputValue()) === "2026-02-02") { await input.fill("2026-03-02"); changed++; }
      }
      assert.equal(changed, 1);
      const updated = await commit("schedule-publish", async () => {
        assert.equal((await find(dir + "_series", r => r.id === series)).current_version, oldVersion);
        assert.equal((await rows(dir + "_plan_versions")).length, 1);
      });
      seen[dir] = { series, oldVersion, newVersion: updated[dir + "_plan_versions"].version };
      await history(dir, true);
    });
  }
  await check("AC2–5 新发布定额不改旧选用；显式改选保留历史；其他当前系列的安排扣除后拒绝超额", async () => {
    const q2 = await quota("QA4-Q", "合成方案甲修订", "9", "2");
    const version = await find("quota_schemes", r => r.id === q2); assert.equal(version.version, 2);
    const oldUse = await find("batch_quota_uses", r => r.id === seen.firstUse);
    assert.equal(oldUse.quota_scheme, seen.q);
    await planning("batch"); await at("batch-edit").selectOption(seen.firstBatch);
    assert.equal(await at("batch-quota").inputValue(), seen.q);
    await at("batch-quota").selectOption(q2); await commit("batch-create");
    const selections = (await rows("batch_quota_uses")).filter(r => r.batch === seen.firstBatch).sort((a, b) => a.seq - b.seq);
    assert.deepEqual(selections.map(u => [u.seq, u.quota_scheme]), [[1, seen.q], [2, q2]]);
    await planning("batch"); await at("batch-edit").selectOption(seen.firstBatch); await details("batch-history");
    assert.equal(await at("batch-use-history").locator("tr").count(), 2); await photo("selection-history");
    await history("delivery", false);
    await planning("delivery"); await at("schedule-series").selectOption(""); await at("schedule-code").fill("QA4-超额");
    await at("schedule-obligation").selectOption(seen.a2Source);
    assert.match(await at("schedule-capacity").textContent(), /其他生效系列 10.*未安排 2/);
    await addDirect(seen.a2Source, "3", "2026-03-03"); await at("schedule-publish").click();
    assert.match(await at("planning-feedback").textContent(), /超过确认来源/);
    assert.equal(await at("transaction-identity").textContent(), "");
    assert.equal((await rows("delivery_series")).length, 1);
    await at("planning-reset").click(); await at("leave-confirm").click();
  });
  await check("AC2–4 采用已确认例外后保留永久来源，只发布剩余两件", async () => {
    await planning("delivery"); await at("schedule-series").selectOption(""); await at("schedule-code").fill("QA4-例外");
    await details("schedule-suggestions"); await at("suggestion-batches").getByLabel("A03", { exact: true }).check();
    const row = at("suggestion-lines").locator("tr").filter({ hasText: "QA4单列确认" });
    await row.getByRole("button", { name: "采用" }).click();
    assert.equal(displayQuantity(await at("schedule-quantity").inputValue()), "3");
    await addDirect(seen.a2Source, "2", "2026-03-03");
    const created = await commit("schedule-publish");
    seen.exceptionSeries = created.delivery_series.series;
    seen.exceptionVersion = created.delivery_plan_versions.version;
    await exceptionHistory();
  });
  await check("AC4–5 显式合成试算：已执行日期固定，继续、关闭和转移守恒，全部业务行保持原值", async () => {
    const before = await snapshot();
    await planning("simulation");
    for (const dir of ["delivery", "invoice"]) {
      await at("sim-direction").selectOption(dir);
      for (const [action, open, free] of [["open", 4, 2], ["close", 0, 6], ["transfer", 4, 2]]) {
        await at("sim-action").selectOption(action); await at("sim-run").click();
        const result = await at("sim-result").textContent();
        assert.match(result, new RegExp("已执行 4.*有效承接余量 " + open + ".*本计划未承接 " + free + ".*全局未安排 2"));
        assert.match(result, /2026-01-30 × 4.*2026-02-01 × 6/);
      }
    }
    assert.equal(await at("transaction-identity").textContent(), "");
    assert.deepEqual(await snapshot(), before);
    await photo("synthetic-occupation");
  });
  const saved = { runId: owner.runId, workspaceId: workspace.workspaceId, startedAtUtc: owner.startedAtUtc,
    pid: owner.pid, bindings, seen, receipts, presentations, snapshot: await snapshot() };
  await fs.writeFile(checkpoint, JSON.stringify(saved, null, 2), { flag: "wx" });
  return { status: "passed-planning-hot", workspaceId: saved.workspaceId, receipts, presentations, coldCheckpoint: path.basename(checkpoint),
    notRun: ["独立 Host 冷重开由 cold 阶段核对。", "截图仅记录真实 iframe 的主题和宽度。真实指令/申请/票据事务由后继任务验证。"] };
}
