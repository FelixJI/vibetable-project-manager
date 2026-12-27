import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { awaitPreparedRequestId, logicalRows, physicalFields } from "./delivery-flow.mjs";

import { checkDashboardView, dashboardViewport, openDashboardLookup, verifyDashboard } from "./dashboard-view.mjs";
import { verifyOverviewGac } from "./overview-gac.mjs";
import { verifyProjectPackages } from "./project-packages.mjs";
import { verifyNarrowComparison, verifyQuantityComparison } from "./overview-quantities.mjs";

export async function runOverviewFlow({ page, frame, owner, workspace, bindings, hostRead, observeTable, saveRecord, check, confirmTransaction, observed, capture, extension, openForProject }) {
  page.setDefaultTimeout(120000);
  const ready = () => frame.locator('#workspace[aria-busy="false"]').waitFor({state:"attached",timeout:180000});
  const hot = owner.phase === "qualification-overview-hot";
  assert.ok(hot || owner.phase === "qualification-overview-cold");
  assert.match(owner.runId, /^[a-f0-9]{32}$/);
  assert.equal(path.resolve(owner.runRoot), path.resolve(import.meta.dirname, "../../.ai-flow/runtime/e2e", owner.runId));
  const report = JSON.parse(await fs.readFile(path.join(owner.runRoot, "reports-seed.json"), "utf8"));
  assert.equal(report.runId, owner.runId);
  assert.equal(report.workspaceId, workspace.workspaceId);
  assert.deepEqual(report.bindings, bindings);
  const checkpoint = path.join(owner.runRoot, "overview-seed.json");
  const at = id => frame.locator("#" + id);
  const nav = section => frame.locator('[data-section="' + section + '"]');
  const facts = () => capture(Object.fromEntries(["actual_invoices","invoice_allocations","delivery_lines","report_editions","report_parts"].map(key => [key,bindings[key]])));
  const cases = () => capture({followup_cases: bindings.followup_cases});
  async function commit(id) {
    await at(id).click();
    const requestId = await awaitPreparedRequestId(frame);
    const started = Date.now();
    await confirmTransaction(false, {returnToProjects: false, overviewRefresh: true});
    const result = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "applied", started);
    assert.equal(result.workspaceId, workspace.workspaceId);
    assert.ok(result.receipt.changeSetId);
    await nav("overview").click(); await ready();
    return result;
  }
  await nav("overview").click(); await ready();
  await check("首次切入仪表盘，核实当前范围、实际交付与查单待办入口", () => verifyDashboard(page, frame, owner, hot));
  await at("ov-project").selectOption(report.ids.project);
  await at("ov-package").selectOption(report.ids.pkg);
  await at("ov-period-start").fill("2026-12-25");
  await at("ov-period-end").fill("2027-01-03");
  await at("ov-as-of").fill("2026-12-31");
  await check("同一工作区、期间、项目及包件下两入口共享指标和来源", async () => {
    await at("ov-metrics").locator("[data-metric]").first().waitFor();
    const cards = await at("ov-metrics").innerText();
    assert.ok(cards.trim());
    await nav("dashboard").click();
    assert.ok(await at("ov-metrics").isVisible());
    assert.equal(await frame.locator('[data-ov-root] [data-ov-full]:visible').count(), 0);
    assert.equal(await at("ov-package").inputValue(),report.ids.pkg);
    assert.equal(await at("ov-metrics").innerText(),cards);
    await nav("overview").click();
    assert.ok(await frame.locator('[data-ov-root] [data-ov-full]:visible').count() > 0);
    const drill = at("ov-metrics").locator('button[data-ov-action="trace"]:enabled:visible').first();
    await drill.click();
    assert.ok(await at("ov-trace-rows").locator("tr").count() > 0);
  });
  await check("直接确认的包件物料可筛选、下钻并返回，无须另建物料草稿", async () => {
    const ids = report.ids;
    const links = () => capture({ obligations: bindings.obligations, package_materials: bindings.package_materials });
    const before = await links();
    const cell = (key, row, name) => {
      const field = before[key].fields.find(f => f.identity.fieldId === bindings[key].fields[name]);
      assert.ok(field, key + "." + name);
      return row.cells[field.identity.physicalName].value;
    };
    const source = before.obligations.rows.find(row => row.id === ids.obligation);
    assert.ok(source);
    const value = name => cell("obligations", source, name);
    assert.equal(value("material"), ids.material);
    assert.equal(value("package"), ids.pkg);
    assert.equal(value("confirmed"), "1");
    assert.equal(value("source_key"), "QA7-OBL");
    assert.equal(value("draft_source"), null);
    assert.equal(value("quantity"), "20.000");
    assert.equal(before.package_materials.rows.some(row => cell("package_materials", row, "package") === ids.pkg), false);
    const materials = () => at("ov-material").locator("option").evaluateAll(options => options.map(o => o.value).filter(Boolean).sort());
    const actual = at("ov-metrics").locator('[data-metric="delivery.actual"][data-unit="件"]');
    const quantity = () => actual.locator(".ov-metric-number").innerText();
    assert.deepEqual(await materials(), [ids.material]);
    assert.equal(await quantity(), "3");
    await at("ov-search").fill("qa7-a");
    assert.equal(await at("ov-material").inputValue(), "");
    assert.deepEqual(await materials(), [ids.material]);
    assert.equal(await quantity(), "3");
    await at("ov-material").selectOption(ids.material);
    await at("ov-search").fill("");
    await nav("dashboard").click(); await ready();
    assert.equal(await at("ov-material").inputValue(), ids.material);
    assert.equal(await quantity(), "3");
    const picked = await dashboardViewport(page, frame, owner, hot ? "dashboard-selected-light" : "dashboard-selected-dark");
    checkDashboardView(picked, true);
    await at("ov-toggle").press("Enter");
    await at("ov-scope-state").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(owner.runRoot, hot ? "direct-material-light.png" : "direct-material-dark.png") });
    await at("ov-toggle").press("Enter");
    assert.equal(await at("ov-effective-scope").innerText(), picked.scope.text);
    assert.equal(await quantity(), "3");
    await nav("overview").click(); await ready();
    await actual.locator('button[data-ov-action="trace"]').click();
    for (const [entity, id] of [["materials", ids.material], ["obligations", ids.obligation], ["delivery_documents", ids.actual]]) {
      const trace = at("ov-trace-rows").locator(`tr[data-entity="${entity}"][data-id="${id}"]`);
      assert.equal(await trace.count(), 1, entity);
    }
    await at("ov-material").selectOption("");
    assert.equal(await quantity(), "3");
    if (!hot) {
      const prior = JSON.parse(await fs.readFile(path.join(owner.runRoot, "overview-gac.json"), "utf8"));
      assert.equal(prior.status, "passed-overview-gac");
      const other = prior.evidence.ac2Seed;
      await at("ov-package").selectOption(other.pkg2);
      assert.deepEqual(await materials(), [ids.material, other.materialB].sort());
      await at("ov-material").selectOption(other.materialB);
      assert.equal(await quantity(), "1");
      await at("ov-package").selectOption(ids.pkg);
      assert.deepEqual(await materials(), [ids.material]);
      assert.equal(await at("ov-material").inputValue(), "");
      assert.equal(await quantity(), "3");
    }
    assert.equal(await at("transaction-identity").textContent(), "");
    assert.deepEqual(await links(), before);
  });
  async function compare(stage, other) {
    const result = await verifyQuantityComparison({ page, frame, owner, report, bindings, capture, ready, other, stage });
    await fs.writeFile(path.join(owner.runRoot, "comparison-" + stage + ".json"), JSON.stringify(result), {flag:"wx"});
  }
  await check("从同一包件跨月回看净交付与实票，分别打开原单并返回原范围", async () => {
    const other = hot ? undefined : JSON.parse(await fs.readFile(path.join(owner.runRoot, "overview-gac.json"), "utf8")).evidence.ac2Seed;
    await compare(hot ? "hot" : "cold", other);
  });
  await check("AC3 定位可办理业务入口：按单号跨业务查找，核对原单并带着原统计范围返回", async () => {
    const search = at("ov-document-search");
    const matches = at("ov-document-results").locator("button[data-document-entity][data-document-id]");
    const origin = hot ? "overview" : "dashboard";
    if (!hot) await nav(origin).click();
    await ready();
    if (!hot) await openDashboardLookup(frame);
    assert.equal(await search.inputValue(), "", "查单词不写入工作区，冷开不恢复");
    const entities = ["delivery_documents", "invoice_requests", "actual_invoices"];
    const readDocuments = () => capture(Object.fromEntries(entities.map(key => [key, bindings[key]])));
    const before = await readDocuments();
    const numberField = before.actual_invoices.fields.find(field =>
      field.identity.fieldId === bindings.actual_invoices.fields.invoice_no)?.identity.physicalName;
    assert.ok(numberField);
    const bills = before.actual_invoices.rows.filter(row => row.cells[numberField]?.value === "QA7-INVOICE");
    assert.equal(bills.length, 1);
    const documents = [
      ["delivery_documents", report.ids.instruction, "QA7-INS", "delivery"],
      ["delivery_documents", report.ids.actual, "QA7-ACTUAL", "delivery"],
      ["invoice_requests", report.ids.request, "QA7-REQUEST", "requests"],
      ["actual_invoices", bills[0].id, "QA7-INVOICE", "actual"],
    ];
    const filters = ["ov-project", "ov-package", "ov-period-start", "ov-period-end", "ov-as-of"];
    const selection = () => Promise.all(filters.map(id => at(id).inputValue()));
    const original = await selection();
    const range = await at("ov-effective-scope").textContent();
    const cards = await at("ov-metrics").innerText();
    await search.fill("qa7-");
    assert.equal(await matches.count(), 4);
    await page.screenshot({path: path.join(owner.runRoot, hot ? "lookup-light.png" : "lookup-dark.png")});
    for (const [entity, id, no, view] of documents) {
      const match = at("ov-document-results").locator(`button[data-document-entity="${entity}"][data-document-id="${id}"]`);
      assert.equal(await match.count(), 1, no);
      if (!hot && view !== "actual") continue;
      await match.press("Enter");
      const delivery = view === "delivery";
      const heading = frame.locator(delivery ? "#document-detail h3" : "#invoice-detail .invoice-document-heading");
      await heading.filter({hasText: no}).waitFor();
      await ready();
      assert.equal(await nav(delivery ? "delivery" : "invoicing").getAttribute("aria-pressed"), "true");
      assert.equal((await heading.innerText()).split(" · ")[0], no);
      if (!delivery) assert.equal(await at("invoice-view").inputValue(), view);
      assert.equal(await at("transaction-identity").textContent(), "");
      await at("document-lookup-return").press("Enter");
      await search.waitFor();
      await ready();
      assert.equal(await nav(origin).getAttribute("aria-pressed"), "true");
      assert.equal(await search.inputValue(), "qa7-");
      assert.equal(await match.evaluate(button => button === document.activeElement), true, "返回应聚焦原匹配项");
      assert.deepEqual(await selection(), original);
      assert.equal(await at("ov-effective-scope").textContent(), range);
      assert.equal(await at("ov-metrics").innerText(), cards);
    }
    await at("ov-document-clear").press("Enter");
    assert.equal(await search.inputValue(), "");
    assert.equal(await matches.count(), 0);
    assert.deepEqual(await readDocuments(), before, "查单及往返不改变源单据");
    if (!hot) { await nav("overview").click(); await ready(); }
  });
  await check("AC3 定位可办理业务入口：期前逾期与本期待发分开，指令和计划各回原单", async () => {
    // QA7-PLAN 第一份额 10 件中 6 件下达、3 件已交。1 月 2 日切期后，1 日剩余的 4 + 3 件均在期前。
    const theme = hot ? "light" : "dark";
    assert.equal(await frame.locator("html").getAttribute("data-theme"), theme);
    const pending = at("ov-metrics").locator('[data-metric="delivery.pending"][data-unit="件"]');
    assert.equal(await pending.locator(".ov-metric-number").innerText(), "9");
    await at("ov-period-start").fill("2027-01-02");
    await at("ov-as-of").fill("2027-01-02");
    assert.equal(await pending.locator(".ov-metric-number").innerText(), "2");
    const overdue = at("ov-alerts").locator('[data-alert="overdue"]');
    assert.equal(await overdue.count(), 2, "截至日当天的 2 件尚未逾期");
    const instruction = overdue.filter({ hasText: "QA7-INS" });
    assert.equal(await instruction.count(), 1);
    await instruction.locator('[data-ov-action="trace"]').click();
    for (const [entity, id] of [["delivery_documents", report.ids.instruction], ["delivery_documents", report.ids.actual], ["delivery_plan_items", report.ids.plan]]) {
      assert.equal(await at("ov-trace-rows").locator(`tr[data-entity="${entity}"][data-id="${id}"]`).count(), 1);
    }
    const inspect = pending.locator('[data-ov-action="remainder"]');
    assert.match(await inspect.innerText(), /本期 2 件，期前逾期 7 件/);
    await inspect.press("Enter");
    const rows = at("ov-remainder-rows").locator("tr");
    assert.equal(await rows.count(), 3);
    const cells = await rows.evaluateAll(items => items.map(row => [row.dataset.bucket, row.cells[6].textContent, row.cells[8].textContent]));
    assert.deepEqual(cells.sort(), [
      ["current", "计划未承接", "2"], ["prior", "计划未承接", "4"], ["prior", "指令未执行", "3"],
    ].sort());
    assert.match(await at("ov-remainder-note").innerText(), /截至 2027-01-02.*2027-01-02 至 2027-01-03/);
    const remaining = rows.filter({hasText: "QA7-INS"});
    assert.match(await remaining.innerText(), /QA7-ACTUAL/);
    assert.equal(await remaining.locator("td").nth(5).textContent(), "A01");
    assert.equal(await rows.filter({hasText:"2027-01-02"}).locator("td").nth(5).textContent(), "101");
    await page.screenshot({path:path.join(owner.runRoot, "remainder-" + theme + ".png")});
    await instruction.locator('[data-ov-action="locate"]').press("Enter");
    await ready();
    assert.equal(await nav("delivery").getAttribute("aria-pressed"), "true");
    assert.match(await at("document-detail").innerText(), /QA7-INS/);
    assert.equal(await at("transaction-identity").textContent(), "");
    await nav("overview").click();
    await ready();
    assert.equal(await at("ov-package").inputValue(), report.ids.pkg);
    assert.equal(await pending.locator(".ov-metric-number").innerText(), "2");
    await inspect.click();
    await at("ov-remainder-rows").locator('tr[data-bucket="prior"]').filter({hasText:"计划未承接"}).locator('[data-ov-action="locate"]').click();
    await ready();
    assert.equal(await nav("planning").getAttribute("aria-pressed"), "true");
    assert.equal(await at("planning-package").inputValue(), report.ids.pkg);
    assert.equal(await at("history-version").inputValue(), report.ids.version);
    assert.equal(await at("transaction-identity").textContent(), "");
    await nav("overview").click();
    await ready();
    await at("ov-period-start").fill("2026-12-25");
    await at("ov-as-of").fill("2026-12-31");
    assert.equal(await overdue.count(), 0);
    assert.equal(await pending.locator(".ov-metric-number").innerText(), "9");
  });
  if (hot) {
    await check("AC3 定位可办理业务入口：从缺价提醒进入计划页并定位原义务", async () => {
      const binding = bindings.obligations;
      observeTable(binding.tableId);
      const physical = physicalFields(await hostRead("schema.getTable", { tableId: binding.tableId }), binding,
        ["source_key", "material", "package", "price_version"], "obligations");
      const reply = await hostRead("query.page", { tableId: binding.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } });
      const matching = logicalRows(reply.rows, physical, "obligations").filter(row => row.source_key === "QA7-OBL");
      assert.equal(matching.length, 1);
      const obligation = matching[0];
      assert.equal(obligation.id, report.ids.obligation);
      assert.equal(obligation.material, report.ids.material);
      assert.equal(obligation.package, report.ids.pkg);
      assert.ok(obligation.price_version == null || obligation.price_version === "");
      const issue = at("ov-issue-list").locator('[data-case-key="price_missing:obligations:' + obligation.id + '"]');
      const locate = issue.locator('[data-ov-action="locate"]');
      assert.equal(await locate.getAttribute("data-ov-section"), "planning");
      const readNo = async () => { const text = await at("ov-metrics-state").textContent(); const match = /\bread-(\d+)\b/.exec(text ?? ""); assert.ok(match, "指标应标明实际读取版本：" + text); return Number(match[1]); };
      const filterIds = ["ov-project", "ov-agreement", "ov-package", "ov-material", "ov-search", "ov-period-start", "ov-period-end", "ov-as-of", "ov-budget"];
      const snapshot = async () => ({ reads: await readNo(), filters: await Promise.all(filterIds.map(id => at(id).inputValue())), metrics: await at("ov-metrics").innerText(),
        issues: await at("ov-issue-list").locator("[data-case-key]").evaluateAll(nodes => nodes.map(node => node.dataset.caseKey)) });
      const before = await snapshot();
      await locate.click(); await ready();
      assert.equal(await nav("planning").getAttribute("aria-pressed"), "true");
      assert.ok(await frame.locator('[data-panel="planning"]').isVisible());
      assert.equal(await at("planning-view").inputValue(), "source");
      assert.equal(await at("planning-package").inputValue(), obligation.package);
      assert.equal(await at("source-material").inputValue(), obligation.material);
      assert.ok((await at("source-list").innerText()).includes(obligation.source_key));
      await nav("overview").click(); await ready();
      assert.equal(await nav("overview").getAttribute("aria-pressed"), "true"); assert.ok(await at("ov-metrics").isVisible());
      const after = await snapshot();
      assert.equal(after.reads, before.reads + 1, "从业务页返回总览应恰好重读一次");
      assert.deepEqual(after.filters, before.filters, "返回后筛选必须保持");
      assert.deepEqual(after.issues, before.issues); assert.equal(after.metrics, before.metrics);
    });
    const gac = await verifyOverviewGac({ page, frame, owner, workspace, bindings, hostRead, observeTable, check, saveRecord, confirmTransaction, observed, capture });
    await fs.writeFile(path.join(owner.runRoot,"overview-gac.json"), JSON.stringify(gac), {flag:"wx"});
    await nav("overview").click();
    await at("ov-project").selectOption(report.ids.project);
    await at("ov-package").selectOption(report.ids.pkg);
    await check("增加另一包件后，核对同种和不同物料的差别不相抵", async () => {
      await compare("after", gac.evidence.ac2Seed);
    });
    const before = await facts();
    await check("真实 WebView2 的 200% 缩放与键盘表单首错", async () => {
      await at("ov-ms-package").selectOption(report.ids.pkg);
      await at("ov-ms-kind").selectOption("acceptance");
      await at("ov-ms-date").fill("");
      await at("ov-ms-save").focus();
      await at("ov-ms-save").press("Enter");
      assert.equal(await frame.locator(":focus").getAttribute("id"), "ov-ms-date");
      await at("ov-ms-date").fill("2026-12-30");
      const cdp = await page.context().newCDPSession(page);
      const hostSize = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }));
      const originalFrameWidth = await frame.locator("html").evaluate(root => root.clientWidth);
      try {
        await cdp.send("Emulation.setPageScaleFactor", {pageScaleFactor: 2});
        await page.waitForFunction(() => Math.abs(window.visualViewport.scale - 2) < 0.01);
        await page.screenshot({path:path.join(owner.runRoot,"overview-200-visual.png")});
        await cdp.send("Emulation.setPageScaleFactor", {pageScaleFactor: 1});
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: Math.floor(hostSize.width / 2), height: Math.floor(hostSize.height / 2), deviceScaleFactor: hostSize.dpr * 2, mobile: false });
        await page.waitForFunction(dpr => Math.abs(devicePixelRatio - dpr) < 0.01, hostSize.dpr * 2);
        assert.equal(await at("ov-ms-date").inputValue(), "2026-12-30");
        await at("ov-document-search").fill("QA7-");
        assert.equal(await at("ov-document-results").locator("button[data-document-entity][data-document-id]").count(), 4);
        await page.screenshot({path:path.join(owner.runRoot,"lookup-narrow.png")});
        const comparison = await verifyNarrowComparison({ page, frame, owner, report });
        await fs.writeFile(path.join(owner.runRoot, "comparison-narrow.json"), JSON.stringify(comparison), {flag:"wx"});
        const layout = await frame.locator("html").evaluate(root => ({
          width: root.clientWidth, content: root.scrollWidth,
          tables: [...root.querySelectorAll("[data-ov-root] table")].filter(table => table.getBoundingClientRect().width > 0)
            .map(table => !!table.closest(".table-scroll")),
        }));
        assert.ok(layout.width <= originalFrameWidth * 0.65, "WebView2 的插件布局视口应实际收窄");
        assert.ok(layout.content <= layout.width + 1, "插件页面整体不应横向溢出");
        assert.ok(layout.tables.length && layout.tables.every(Boolean), "表格应在局部滚动区域");
        await at("ov-document-clear").press("Enter");
        assert.equal(await at("ov-ms-date").inputValue(), "2026-12-30", "窄窗查单不能清除里程碑草稿");
        await at("ov-ms-date").focus();
        await page.screenshot({path:path.join(owner.runRoot,"overview-200-percent.png")});
      } finally {
        await cdp.send("Emulation.setPageScaleFactor", {pageScaleFactor: 1});
        await cdp.send("Emulation.clearDeviceMetricsOverride");
        await cdp.detach();
      }
    });
    await check("实际验收日期及依据经过原生确认后持久化", async () => {
      await at("ov-ms-package").selectOption(report.ids.pkg);
      await at("ov-ms-kind").selectOption("acceptance");
      await at("ov-ms-date").fill("2026-12-30");
      await at("ov-ms-evidence").fill("QA8-合成验收单");
      await commit("ov-ms-save");
      const pkg = await capture({packages: bindings.packages});
      const row = pkg.packages.rows.find(item => item.id === report.ids.pkg);
      const physical = pkg.packages.fields.find(item => item.identity.fieldId === bindings.packages.fields.acceptance_evidence).identity.physicalName;
      assert.equal(row.cells[physical].value,"QA8-合成验收单");
    });
    let caseId;
    await check("同一派生提醒只跟进一次，关闭问题保留原交付、实际票与冻结版本", async () => {
      const issue = at("ov-issue-list").locator("[data-case-key]").first();
      await issue.locator('[data-ov-action="followup"]').click();
      await at("ov-edit-assignee").fill("合成经办人");
      await at("ov-edit-due").fill("2027-01-03");
      const receipt = await commit("ov-edit-save");
      const newCases = Object.values(receipt.newIds.followup_cases);
      const state = await cases();
      assert.equal(state.followup_cases.rows.length,1);
      caseId = state.followup_cases.rows[0].id;
      assert.deepEqual(newCases,[caseId]);
      const tracked = at("ov-case-list").locator('[data-case="' + caseId + '"]');
      await tracked.locator('[data-ov-action="close"]').click();
      await at("ov-edit-outcome").fill("合成核对已完成");
      await commit("ov-edit-save");
      assert.equal(await tracked.getAttribute("data-status"),"closed");
      assert.deepEqual(await facts(),before);
    });
    await fs.writeFile(checkpoint, JSON.stringify({workspaceId:workspace.workspaceId,runId:owner.runId,caseId,persisted:await cases(),before}), {flag:"wx"});
  } else {
    const saved = JSON.parse(await fs.readFile(checkpoint,"utf8"));
    await check("冷重开按最新验收日回看质保与保函阶段，无提前触发", async () => {
      const inputs = { packages: bindings.packages, standard_terms: bindings.standard_terms, actual_invoices: bindings.actual_invoices };
      const before = await capture(inputs);
      const pkg = before.packages;
      const acceptanceField = pkg.fields.find(f => f.identity.fieldId === bindings.packages.fields.acceptance_date).identity.physicalName;
      const accepted = pkg.rows.find(row => row.id === report.ids.pkg).cells[acceptanceField].value;
      assert.equal(accepted.slice(0, 10), "2026-12-30");
      const entry = at("ov-terms-list").locator('[data-ov-package="' + report.ids.pkg + '"]');
      await entry.locator("select[data-ov-terms]").selectOption("standard_terms:" + report.ids.terms);
      const warranty = entry.locator("dt").filter({ hasText: /^质保到期$/ }).locator("xpath=following-sibling::dd[1]");
      const nominal = entry.locator('.ov-stage-table tr[data-nominal="true"] td').nth(4);
      assert.equal(await warranty.innerText(), "2027-12-30");
      await at("ov-as-of").fill("2026-12-29");
      assert.match(await warranty.innerText(), /晚于截至日|截至日后|尚未发生/);
      assert.match(await entry.innerText(), /2026-12-30/);
      assert.equal(await nominal.innerText(), "—");
      await entry.locator("select[data-ov-terms]").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(owner.runRoot, "warranty-before.png") });
      await at("ov-as-of").fill("2026-12-30");
      assert.equal(await warranty.innerText(), "2027-12-30");
      assert.equal(await nominal.innerText(), "2027-12-30");
      await at("ov-as-of").fill("2026-12-31");
      assert.equal(await nominal.innerText(), "2027-12-30");
      assert.equal(await at("transaction-identity").textContent(), "");
      assert.deepEqual(await capture(inputs), before);
    });
    await check("冷重开读取同一关闭案件与完整业务历史", async () => {
      assert.equal(saved.workspaceId,workspace.workspaceId);
      assert.equal(saved.runId,owner.runId);
      assert.deepEqual(await cases(), saved.persisted);
      assert.deepEqual(await facts(), saved.before);
      assert.equal(await at("ov-case-list").locator('[data-case="' + saved.caseId + '"]').getAttribute("data-status"),"closed");
    });
  }
  if (!hot) await check("冷重开从原项目定位所属两个包件并按真实表核对", async () => {
    const prior = JSON.parse(await fs.readFile(path.join(owner.runRoot, "overview-gac.json"), "utf8"));
    assert.equal(prior.evidence.runId, owner.runId);
    assert.equal(prior.evidence.workspaceId, workspace.workspaceId);
    const pkg2 = prior.evidence.ac2Seed.pkg2;
    assert.ok(pkg2);
    await nav("projects").click();
    await verifyProjectPackages({ page, frame, owner, workspace, bindings, hostRead, observeTable }, { ...report.ids, pkg2 });
  });
  if (!hot) await check("以宿主当前项目表授权读取并筛选真实用户扩展字段", async () => {
    await openForProject();
    await nav("overview").click();
    await at("ov-ext-describe").click();
    const table = at("ov-ext-table");
    await table.selectOption(bindings.projects.tableId);
    await at("ov-ext-field").selectOption(extension.fieldId);
    await at("ov-ext-read").click();
    await at("ov-ext-rows").getByText("用户扩展原值必须保留", {exact:true}).waitFor();
    await at("ov-ext-filter").selectOption(JSON.stringify("用户扩展原值必须保留"));
    await at("ov-ext-rows").locator('tr[data-id="' + report.ids.project + '"]').waitFor({state:"detached"});
    assert.equal(await at("ov-ext-rows").locator("tr").count(),1);
    assert.equal(await at("ov-ext-rows").locator("tr").first().getAttribute("data-id"),extension.recordId);
  });
  await page.screenshot({path:path.join(owner.runRoot,owner.phase + ".png"),fullPage:true});
  return {status:hot ? "passed-overview-hot" : "passed-overview-cold",workspaceId:workspace.workspaceId};
}
