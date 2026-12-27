import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { startOverview } from "../plugin/src/overview-panel.ts";
import { entityProjection } from "../plugin/src/domain/projection.ts";
import { SNAPSHOT_OPEN_STAGE } from "../plugin/src/snapshot-stage.ts";
import { MODEL_DECLARATION } from "../plugin/src/domain/binding.ts";
import { FOLLOWUP_CATEGORY_LABELS, FOLLOWUP_MANUAL_CATEGORIES, FOLLOWUP_SOURCE_ENTITIES, followupReadEntities } from "../plugin/src/followup-writes.ts";
import { describeCommitFailure, describeRefreshFailure } from "../plugin/src/commit-outcome.ts";
import { OVERVIEW_COMPLETION_SECTION, OVERVIEW_DELIVERY_TREND_SECTION, OVERVIEW_INVOICE_TREND_SECTION, OVERVIEW_REQUEST_SECTION } from "../plugin/src/overview-metrics.ts";
import { deliveryFactsFromRows } from "../plugin/src/delivery-writes.ts";
import { invoiceFactsFromRows, invoiceReadEntities } from "../plugin/src/invoice-writes.ts";

import { base, quantityFixture, withInvoicePlan, withAgreementIssues, store, mount, row, line, source, document, planItem, stageRow, modelEntities } from "./helpers/overview-fixture.mjs";
import { confirmSource } from "../plugin/src/planning-writes.ts";

const issue = (shell, key) => shell.query(`#ov-issue-list li[data-case-key="${key}"]`);
const details = (shell, title) => shell.query(`#ov-sections details[data-ov-section="${title}"]`);
const caseRow = (shell, id) => shell.query(`#ov-case-list tr[data-case="${id}"]`);

test("切换指标分组、折叠筛选和日期快捷操作保留同一快照与里程碑草稿", async () => {
  const host = store(base()), shell = await mount(host);
  try {
    await shell.open();
    const snapshot = shell.snapshot(), reads = host.reads.length;
    for (const jump of shell.queryAll("#ov-jump button")) {
      await shell.click(jump);
      assert.equal(shell.doc.activeElement, shell.$(jump.getAttribute("aria-controls")));
    }
    const group = name => shell.query('#ov-metric-groups [data-group="' + name + '"]');
    const business = shell.metric("delivery.actual", "件"), progress = shell.query('#ov-metrics [data-group="completion"]');
    assert.ok(!business.hidden && !progress.hidden);
    assert.match(business.querySelector(".info-button").dataset.help, /正常净量.*销售退回/);
    await shell.click(group("completion"));
    assert.ok(business.hidden && !progress.hidden);
    assert.equal(group("completion").getAttribute("aria-pressed"), "true");
    await shell.click(group("business"));
    assert.ok(!business.hidden && progress.hidden);
    await shell.click(group("all"));
    assert.ok(!business.hidden && !progress.hidden);
    await shell.click(shell.$("ov-toggle"));
    assert.equal(shell.$("ov-filters").hidden, true);
    assert.equal(shell.$("ov-toggle").getAttribute("aria-expanded"), "false");
    await shell.click(shell.$("ov-toggle"));
    assert.equal(shell.$("ov-filters").hidden, false);

    await shell.change("ov-ms-package", "pkg1");
    await shell.change("ov-ms-kind", "audit");
    await shell.change("ov-ms-date", "2026-03-01");
    await shell.change("ov-ms-evidence", "合成验收依据");
    await shell.change("ov-project", "proj2");
    assert.equal(shell.$("ov-ms-package").value, "pkg1");
    assert.match(shell.$("ov-ms-package").selectedOptions[0].textContent, /不在当前范围/);
    await shell.submit("ov-milestone-form");
    assert.equal(shell.pending, null);
    assert.match(shell.state("ov-feedback"), /原选包件已不在当前范围/);
    await shell.change("ov-period-end", "2025-12-31");
    assert.equal(shell.$("ov-period-end").getAttribute("aria-invalid"), "true");
    const now = new Date(), month = now.getMonth(), year = now.getFullYear();
    const date = d => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
    const period = () => ["ov-period-start", "ov-period-end", "ov-as-of"].map(id => shell.$(id).value);
    await shell.click(shell.$("ov-last-month"));
    const last = date(new Date(year, month, 0));
    assert.deepEqual(period(), [date(new Date(year, month - 1, 1)), last, last]);
    assert.equal(shell.$("ov-period-end").hasAttribute("aria-invalid"), false);
    await shell.click(shell.$("ov-current-month"));
    assert.deepEqual(period(), [date(new Date(year, month, 1)), date(new Date(year, month + 1, 0)), date(now)]);
    assert.equal(shell.$("ov-project").value, "proj2");
    await shell.change("ov-search", "物料");
    await shell.click(shell.$("ov-reset"));
    for (const id of ["ov-search", "ov-project", "ov-agreement", "ov-package", "ov-material", "ov-budget"]) assert.equal(shell.$(id).value, "");
    assert.equal(shell.$("ov-ms-package").value, "pkg1");
    assert.equal(shell.$("ov-ms-evidence").value, "合成验收依据");
    assert.equal(shell.hasDraft(), true);
    assert.equal(shell.snapshot(), snapshot);
    assert.equal(host.reads.length, reads);
  } finally { shell.dom.window.close(); }
});

test("大清单分页不截断统计，同文案提醒与第二页明细准确追溯原行", async () => {
  const host = store(scaled(160)), shell = await mount(host, { period: false });
  try {
    shell.$("ov-period-start").value = "2026-01-01";
    shell.$("ov-period-end").value = "2026-03-31";
    shell.$("ov-as-of").value = "2026-03-31";
    await shell.rawOpen();
    const read = shell.snapshot();
    assert.equal(shell.metric("delivery.actual", "件").querySelector(".ov-metric-number").textContent, "1585");
    assert.equal(shell.queryAll("#ov-issue-list li").length, 150);
    assert.match(shell.state("ov-issue-pages"), /1–150 \/ 165/);
    const issueKeys = new Set(shell.queryAll("#ov-issue-list li").map(el => el.dataset.caseKey));
    const issueNext = shell.query("#ov-issue-pages button:last-child");
    await shell.click(issueNext);
    assert.equal(issueNext.disabled, true);
    assert.equal(shell.doc.activeElement, shell.query("#ov-issue-pages button:first-of-type"));
    for (const item of shell.queryAll("#ov-issue-list li")) issueKeys.add(item.dataset.caseKey);
    assert.equal(issueKeys.size, 165);
    const matching = shell.queryAll('#ov-alerts li[data-alert="unassigned"]').filter(el => el.querySelector(".ov-alert-detail").textContent.includes("未分配数量 10 件"));
    assert.ok(matching.length > 1);
    const sources = new Set();
    for (const entry of matching.slice(0, 2)) {
      await shell.click(entry.querySelector('[data-ov-action="locate"]'));
      const id = shell.located.entry.recordId;
      assert.equal(shell.located.entry.entity, "delivery_lines");
      await shell.click(entry.querySelector('[data-ov-action="trace"]'));
      assert.equal(shell.query("#ov-trace-rows tr").dataset.id, id);
      sources.add(id);
    }
    assert.equal(sources.size, 2, "同名同数量仍应打开各自的交付行");
    await shell.click(shell.query("#ov-alert-pages button:last-child"));
    assert.match(shell.state("ov-alert-pages"), /151–/);
    const byPackage = details(shell, "交付明细 · 按包件");
    byPackage.open = true;
    assert.equal(byPackage.querySelectorAll("tbody tr").length, 150);
    await shell.click(byPackage.querySelector(".page-bar button:last-child"));
    const target = byPackage.querySelector("tbody tr");
    assert.equal(target.dataset.rowIndex, "150");
    await shell.click(target.querySelector("button"));
    assert.match(shell.state("ov-trace-title"), /第 151 行/);
    const pkg = [...target.cells].map(cell => /包件(\d+)/.exec(cell.textContent)?.[1]).find(Boolean);
    assert.ok(pkg && shell.queryAll("#ov-trace-rows tr").some(row => row.dataset.id === "l_dlv" + pkg + "_1"), "追溯打开第二页当前包件的交付行");
    await shell.click(shell.metric("delivery.actual", "件").querySelector('[data-ov-action="trace"]'));
    assert.equal(shell.queryAll("#ov-trace-rows tr").length, 150);
    await shell.click(shell.query("#ov-trace-pages button:last-child"));
    assert.match(shell.state("ov-trace-pages"), /151–/);
    assert.equal(shell.snapshot(), read);
    await shell.change("ov-project", "proj1");
    assert.equal(shell.$("ov-issue-pages").hidden, true);
    assert.ok(shell.queryAll("#ov-issue-list li").length < 150);
  } finally { shell.dom.window.close(); }
});

test("空工作区只提示建档，刷新后恢复指标和明细，再次清空时隐藏旧结果", async () => {
  const host = store({});
  const shell = await mount(host);
  try {
    assert.equal(await shell.open(), true);
    for (const [revision, data] of [[1, {}], [2, base()], [3, {}]]) {
      if (revision > 1) {
        for (const key of new Set(host.reads)) {
          host.records[key] = data[key] ?? [];
          host.options.revision.set(key, revision);
        }
        await shell.click(shell.$("ov-refresh"));
      }
      const empty = revision !== 2;
      assert.equal(shell.$("ov-metrics").dataset.state, empty ? "empty" : "ready");
      for (const id of ["ov-metrics", "ov-sections", "ov-bands"]) assert.equal(shell.$(id).hidden, empty, id);
      if (empty) {
        assert.match(shell.state("ov-metrics-state"), /项目与合同.*刷新/);
        assert.match(shell.state("ov-sections-state"), /暂无明细/);
      } else assert.equal(shell.metric("delivery.actual", "件").dataset.state, "value");
    }
  } finally { shell.dom.window.close(); }
});

test("已有包件但没有明细时保留统计区，不提供指向空表的按钮", async () => {
  const { projects, packages } = base();
  const shell = await mount(store({ projects, packages }));
  try {
    assert.equal(await shell.open(), true);
    assert.equal(shell.$("ov-metrics").hidden, false);
    assert.equal(shell.$("ov-sections").hidden, true);
    assert.equal(shell.queryAll("#ov-metrics [data-ov-action='drill']:not([hidden])").length, 0);
  } finally { shell.dom.window.close(); }
});

test("两入口共用同一快照：mount 只移动根节点并切 data-view，不读取；显式刷新才读新版本并递增读取编号", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    const root = shell.$("overview");
    assert.equal(root.tagName, "SECTION"); assert.ok(root.hasAttribute("data-ov-root")); assert.equal(root.dataset.view, "overview");
    assert.equal(shell.state("ov-metrics-state"), "尚未读取"); assert.equal(shell.queryAll("#ov-metrics li").length, 0);
    assert.equal(shell.$("ov-metrics").hidden, true); assert.equal(shell.$("ov-refresh").disabled, false);
    assert.equal(shell.queryAll("#ov-metadata-list dt").length, 0);
    // open：没有快照 → act(load)
    assert.equal(await shell.open(), true);
    const readsAfterOpen = host.reads.length;
    assert.ok(readsAfterOpen >= 35, "应读取全部必须绑定的来源");
    // 冷读：先取版本（1 次 data.versions）→ 按需读全部来源 → 同事务批核对（再 1 次）；不建 dataset、不逐表 query
    assert.equal(host.versionsCalls.length, 2, "冷读 = 取版本 + 核对两次 data.versions");
    assert.equal(host.batches.length, 0); assert.equal(host.releasedDatasets.length, 0);
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 ${readsAfterOpen} 个来源，版本复用 0 个，批量核验 2 次，逐表核验 0 次。`);
    assert.ok(host.reads.includes("followup_cases") && host.reads.includes(followupReadEntities.at(-1)));
    assert.deepEqual(shell.queryAll("#ov-revision-rows tr[data-entity='projects']").map(item => [item.dataset.schema, item.dataset.revision]), [["schema-projects", "1"]]);
    const snapshot = shell.snapshot();
    assert.equal(snapshot.dataVersion, "read-1"); assert.equal(snapshot.revisions.projects.collection, "projects"); assert.equal(snapshot.revisions.projects.dataRevision, 1);
    assert.match(shell.state("ov-metrics-state"), /read-1/);
    assert.match(shell.state("ov-feedback"), /第 1 次读取/);
    // 切到仪表盘：同一根节点、同一快照，不再读取
    const deliveryMetric = shell.metric("delivery.actual", "件");
    shell.mount(shell.dashboardHost, "dashboard");
    assert.equal(shell.$("overview"), root); assert.equal(root.parentNode, shell.dashboardHost); assert.equal(root.dataset.view, "dashboard");
    assert.equal(shell.state("ov-heading"), "仪表盘"); assert.equal(shell.metric("delivery.actual", "件"), deliveryMetric);
    assert.equal(await shell.open(), true);
    assert.equal(host.reads.length, readsAfterOpen, "切换入口不得重新读取");
    assert.equal(shell.snapshot(), snapshot); assert.equal(shell.snapshot().dataVersion, "read-1");
    // 宿主版本变化 → 显式刷新才读取到新版本
    host.options.revision.set("projects", 2);
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-2"); assert.equal(shell.snapshot().revisions.projects.dataRevision, 2);
    assert.deepEqual(shell.queryAll("#ov-revision-rows tr[data-entity='projects']").map(item => [item.dataset.schema, item.dataset.revision]), [["schema-projects", "2"]]);
    assert.deepEqual(host.reads.slice(readsAfterOpen), ["projects"], "显式刷新只完整重读版本变化的来源");
    // 补读后统一核对全源（取版本 + 核对共 2 次 data.versions），不能混用前后版本；核对请求覆盖全部来源，投影与行读取同源
    assert.equal(host.versionsCalls.length, 4);
    const verified = host.versionsCalls.at(-1).sources;
    assert.deepEqual(verified.map(source => source.collection).sort(), [...new Set(host.reads)].sort(), "核对必须覆盖全部来源");
    for (const source of verified) assert.deepEqual(source.fields, host.authority.projection(source.collection).fieldIds);
    assert.equal(host.batches.length, 0); assert.equal(host.releasedDatasets.length, 0);
    assert.equal(shell.state("ov-read-details"), `read-2：完整读取 1 个来源，版本复用 ${readsAfterOpen - 1} 个，批量核验 2 次，逐表核验 0 次。`);
    shell.mount(shell.overviewHost, "overview");
    assert.equal(root.dataset.view, "overview"); assert.equal(shell.state("ov-heading"), "总览"); assert.equal(root.parentNode, shell.overviewHost);
    assert.equal(shell.snapshot().dataVersion, "read-2", "切回总览不读取");
  } finally { shell.dom.window.close(); }
});

test("仪表盘：趋势 / 完成度 / 申请剩余可见，下钻与跟进区只用 data-ov-full 标记（由宿主 CSS 隐藏，不用 hidden 属性）", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    shell.mount(shell.dashboardHost, "dashboard");
    const trend = details(shell, OVERVIEW_DELIVERY_TREND_SECTION), invoiceTrend = details(shell, OVERVIEW_INVOICE_TREND_SECTION);
    assert.ok(trend && invoiceTrend); assert.equal(trend.dataset.ovFamily, "trend"); assert.equal(trend.open, true); assert.ok(!trend.hasAttribute("data-ov-full"));
    assert.equal(details(shell, OVERVIEW_COMPLETION_SECTION).dataset.ovFamily, "completion"); assert.equal(details(shell, OVERVIEW_REQUEST_SECTION).dataset.ovFamily, "request");
    const drill = details(shell, "交付明细 · 按项目");
    assert.equal(drill.dataset.ovFamily, "drilldown"); assert.ok(drill.hasAttribute("data-ov-full")); assert.equal(drill.open, false);
    for (const id of ["ov-terms-list", "ov-issue-list", "ov-editor", "ov-milestone-form", "ov-ext-picker"]) {
      const element = shell.$(id);
      assert.ok(element.closest("[data-ov-full]"), `${id} 应位于 data-ov-full 区域内`);
      assert.equal(element.hasAttribute("hidden") && element.hidden && id !== "ov-editor" && id !== "ov-ext-picker" && id !== "ov-issue-list" ? true : false, false, `${id} 不得因仪表盘视图被加 hidden`);
    }
    assert.ok(shell.query("#ov-cases-heading").closest("[data-ov-full]"));
    const visibleTables = shell.queryAll("#ov-sections details:not([hidden]):not([data-ov-full])").length;
    assert.ok(shell.state("ov-sections-state").startsWith(`共 ${visibleTables} 张表`));
    // 趋势有内容：交付趋势默认展开且表格可横向滚动
    assert.ok(trend.querySelectorAll("tbody tr").length >= 1);
    assert.equal(trend.querySelector(".table-scroll").getAttribute("role"), "region"); assert.equal(trend.querySelector(".table-scroll").tabIndex, 0);
    // 仪表盘点“下钻”：不打开下钻表，给出提示并把焦点还给按钮
    const drillButton = shell.metric("delivery.actual", "件").querySelector("button[data-ov-action='drill']");
    assert.equal(drillButton.hidden, false);
    await shell.click(drillButton);
    assert.equal(drill.open, false); assert.match(shell.state("ov-feedback"), /总览入口显示/); assert.equal(shell.doc.activeElement, drillButton);
    shell.mount(shell.overviewHost, "overview");
    assert.equal(drillButton.hidden, false);
    await shell.click(drillButton);
    assert.equal(drill.open, true);
    assert.match(drillButton.textContent, /查看交付明细/);
  } finally { shell.dom.window.close(); }
});

test("案件进展和关闭不会借用刷新后的行版本覆盖另一窗口的修改", async t => {
  for (const action of ["progress", "close"]) {
    const host = store(withAgreementIssues()), shell = await mount(host);
    t.after(() => shell.dom.window.close());
    await shell.open();
    await shell.click(caseRow(shell, "case_r4").querySelector(`button[data-ov-action='${action}']`));
    const field = action === "progress" ? "ov-edit-title" : "ov-edit-outcome";
    await shell.change(field, "本窗口未保存的输入");
    const current = host.records.followup_cases.find(item => item.id === "case_r4");
    current.values.assignee = "合成新负责人";
    current.digest = "guard-case-r4-next";
    host.options.revision.set("followup_cases", 2);
    await shell.click(shell.$("ov-refresh"));
    assert.match(caseRow(shell, "case_r4").textContent, /合成新负责人/);
    await shell.submit("ov-editor");
    assert.equal(shell.pending, null);
    assert.equal(shell.$(field).value, "本窗口未保存的输入");
    assert.match(shell.state("ov-feedback"), /案件.*已变化.*重新打开/);
    assert.equal(shell.hasDraft(), true);
  }
});

test("里程碑编辑保留原包件版本，刷新不覆盖另一窗口登记的新依据", async t => {
  const host = store(), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  await shell.change("ov-ms-package", "pkg1");
  await shell.change("ov-ms-kind", "acceptance");
  await shell.change("ov-ms-date", "2026-03-01");
  await shell.change("ov-ms-evidence", "本窗口依据");
  const item = host.records.packages.find(row => row.id === "pkg1");
  item.values.acceptance_evidence = "另一窗口的新依据";
  item.digest = "guard-pkg1-next";
  host.options.revision.set("packages", 2);
  await shell.click(shell.$("ov-refresh"));
  await shell.change("ov-ms-date", "2026-03-02");
  await shell.submit("ov-milestone-form");
  assert.equal(shell.pending, null);
  assert.match(shell.state("ov-feedback"), /包件.*已变化.*重新选择/);
  assert.equal(shell.$("ov-ms-evidence").value, "本窗口依据");
  assert.equal(shell.hasDraft(), true);
  await shell.change("ov-ms-package", "");
  await shell.change("ov-ms-package", "pkg1");
  await shell.submit("ov-milestone-form");
  assert.equal(shell.pending.plan.operations[0].expectedDigest, "guard-pkg1-next");
});

test("来源读取失败后关闭旧追踪，切换项目不能重开旧范围的明细", async t => {
  const host = store(), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  const trace = () => shell.metric("delivery.actual", "件").querySelector('[data-ov-action="trace"]');
  await shell.click(trace());
  assert.equal(shell.$("ov-trace").hidden, false);
  host.options.versionError = "plugin_transport_failed";
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.$("ov-trace").hidden, true);
  assert.equal(shell.$("ov-trace-rows").childElementCount, 0);
  await shell.change("ov-project", "proj2");
  assert.equal(trace().disabled, true);
  await shell.click(trace());
  assert.equal(shell.$("ov-trace").hidden, true);
  host.options.versionError = null;
  await shell.change("ov-project", "");
  await shell.click(shell.$("ov-refresh"));
  assert.equal(trace().disabled, false);
});

test("来源追踪跟随统计范围，搜索候选不会清空它，更改范围后不再显示旧的来源行", async () => {
  const host = store(), shell = await mount(host);
  try {
    await shell.open();
    const reads = host.reads.length;
    await shell.click(shell.metric("delivery.actual", "件").querySelector('[data-ov-action="trace"]'));
    assert.ok(shell.$("ov-trace-rows").childElementCount > 0);
    await shell.change("ov-search", "合成");
    assert.equal(shell.$("ov-trace").hidden, false);
    await shell.change("ov-search", "");
    await shell.change("ov-project", "proj2");
    assert.equal(shell.$("ov-trace").hidden, true);
    assert.equal(shell.$("ov-trace-rows").childElementCount, 0);
    assert.equal(host.reads.length, reads);
  } finally { shell.dom.window.close(); }
});

test("指标状态区分值 / 零 / 未知 / 空；查看来源带行 digest 与读取版本（schema / data）", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    assert.equal(shell.metric("delivery.plan", "件").dataset.state, "value"); assert.equal(shell.metric("delivery.plan", "件").querySelector(".ov-metric-number").textContent, "15");
    assert.equal(shell.metric("invoice.blue", "CNY").dataset.state, "zero"); assert.equal(shell.metric("invoice.blue", "CNY").querySelector(".ov-metric-number").textContent, "0.00");
    assert.equal(shell.metric("invoice.pending", "CNY").dataset.state, "unknown"); assert.equal(shell.metric("invoice.pending", "CNY").querySelector(".ov-metric-number").textContent, "—");
    assert.equal(shell.$("ov-metrics").hidden, false);
    const states = new Set(shell.queryAll("#ov-metrics li").map(item => item.dataset.state));
    for (const expected of ["value", "zero", "unknown"]) assert.ok(states.has(expected), expected);
    // 追踪：行 digest + 读取版本来自 revisions
    host.options.revision.set("delivery_lines", 7);
    await shell.click(shell.$("ov-refresh"));
    const traceButton = shell.metric("delivery.actual", "件").querySelector("button[data-ov-action='trace']");
    assert.match(traceButton.textContent, /查看来源（\d+）/);
    await shell.click(traceButton);
    assert.equal(shell.$("ov-trace").hidden, false); assert.match(shell.state("ov-trace-title"), /交付/);
    const traced = shell.queryAll("#ov-trace tbody tr");
    assert.ok(traced.length > 1, "指标来源含单据 / 行 / 来源多类实体");
    assert.equal(traced[0].dataset.revision, "1"); assert.equal(traced[0].children[4].textContent, `${traced[0].dataset.schema} / 1`);
    const first = traced.find(item => item.dataset.id === "l_ins_1");
    assert.ok(first); assert.equal(first.dataset.entity, "delivery_lines"); assert.equal(first.dataset.digest, "guard-l_ins_1");
    assert.equal(first.dataset.schema, "schema-delivery_lines"); assert.equal(first.dataset.revision, "7");
    assert.equal(first.children[4].textContent, "schema-delivery_lines / 7");
    assert.equal(shell.doc.activeElement, shell.$("ov-trace"));
    // 无来源的指标：按钮禁用；零 ≠ 未知
    assert.equal(shell.metric("invoice.blue", "CNY").querySelector("button[data-ov-action='trace']").disabled, true);
    host.records.packages[0].values.project = "proj2";
    host.options.revision.set("packages", 2);
    await shell.click(shell.$("ov-refresh"));
    await shell.change("ov-project", "proj1");
    assert.equal(shell.$("ov-metrics").dataset.state, "ready");
    assert.equal(shell.metric("delivery.actual", "件").querySelector(".ov-metric-number").textContent, "5");
    // 空范围：项目没有任何包件 → 容器 empty（无数据），不是 0；提醒 / 案件表同样为空
    await shell.change("ov-project", "proj3");
    assert.equal(shell.$("ov-metrics").dataset.state, "empty");
    assert.ok(shell.queryAll("#ov-metrics li").length > 0 && shell.queryAll("#ov-metrics li").every(item => item.dataset.state === "empty" && item.querySelector(".ov-metric-number").textContent === "无数据"), "空范围内的指标一律标为无数据，不显示 0");
    assert.equal(shell.$("ov-metrics").hidden, true);
    assert.match(shell.state("ov-metrics-state"), /调整筛选条件.*空白不代表数值为零/);
    assert.match(shell.state("ov-issues-state"), /范围内暂无自动提醒/);
    assert.equal(shell.$("ov-case-table").hidden, true);
  } finally { shell.dom.window.close(); }
});

test("筛选级联只收窄：项目 → 合同 → 包件 → 物料；搜索只收窄下拉选项不改统计口径；物料筛选保留指标卡数量", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    const options = id => Array.from(shell.$(id).options).map(option => option.value).filter(Boolean);
    assert.deepEqual(options("ov-project"), ["proj1", "proj2", "proj3"]); assert.deepEqual(options("ov-agreement"), ["agr1"]); assert.deepEqual(options("ov-package"), ["pkg1", "pkg2"]);
    assert.deepEqual(options("ov-material"), ["mat1", "mat2"], "物料只列范围内包件绑定的物料"); assert.equal(shell.$("ov-search").value, "");
    const before = shell.metric("delivery.actual", "件").querySelector(".ov-metric-number").textContent;
    // 搜索“另一”：下拉只剩另一项目 / 其包件 / 其物料；指标值不变
    await shell.change("ov-search", "另一");
    assert.deepEqual(options("ov-project"), ["proj2"]); assert.deepEqual(options("ov-package"), ["pkg2"]); assert.deepEqual(options("ov-material"), ["mat2"]);
    assert.equal(shell.metric("delivery.actual", "件").querySelector(".ov-metric-number").textContent, before);
    assert.match(shell.state("ov-scope-state"), /搜索只收窄下拉选项/);
    await shell.change("ov-search", "");
    assert.deepEqual(options("ov-project"), ["proj1", "proj2", "proj3"]);
    // 跨包件筛选物料时，汇总和明细同步排除另一种物料。
    const deliveryRows = () => details(shell, "交付明细 · 按物料").querySelector("tbody").textContent;
    assert.match(deliveryRows(), /配件/);
    await shell.change("ov-material", "mat2");
    assert.equal(shell.metric("delivery.actual", "件"), null);
    assert.ok(shell.metric("delivery.actual", "米"));
    assert.doesNotMatch(deliveryRows(), /配件/);
    await shell.change("ov-material", "");
    assert.match(deliveryRows(), /配件/);
    // 项目 → 包件级联；统计口径随明确选择变化
    await shell.change("ov-project", "proj2");
    assert.deepEqual(options("ov-package"), ["pkg2"]); assert.deepEqual(options("ov-material"), ["mat2"]);
    assert.ok(shell.metric("delivery.actual", "米"), "另一项目只有米单位的交付事实"); assert.equal(shell.metric("delivery.actual", "件"), null, "范围外单位的指标不再出现");
    assert.ok(issue(shell, "price_missing:obligations:obl2")); assert.equal(issue(shell, "price_missing:delivery_lines:l_dlv1_1"), null, "范围外的提醒不显示");
    // 筛选物料后检查卡片数量和明细行数
    const metricCount = shell.queryAll("#ov-metrics li").length;
    await shell.change("ov-material", "mat2");
    assert.equal(shell.queryAll("#ov-metrics li").length, metricCount);
    await shell.change("ov-project", ""); await shell.change("ov-package", "pkg1");
    assert.deepEqual(options("ov-material"), ["mat1"]);
    const rowsBefore = details(shell, "交付明细 · 按物料").querySelectorAll("tbody tr").length;
    await shell.change("ov-material", "mat1");
    assert.ok(details(shell, "交付明细 · 按物料").querySelectorAll("tbody tr").length <= rowsBefore);
    // 期间 / 截至日无效：标红并聚焦，显示上一次计算结果
    await shell.change("ov-period-start", "");
    assert.equal(shell.$("ov-period-start").getAttribute("aria-invalid"), "true"); assert.equal(shell.doc.activeElement, shell.$("ov-period-start"));
    assert.match(shell.state("ov-metrics-state"), /筛选无效，显示上一次计算结果/);
    assert.equal(shell.queryAll("#ov-metrics li").some(item => item.dataset.state === "stale"), true, "指标标为陈旧");
    await shell.change("ov-period-start", "2026-01-01");
    assert.match(shell.state("ov-feedback"), /筛选已更新/);
    assert.equal(shell.queryAll("#ov-metrics li").some(item => item.dataset.state === "stale"), false);
  } finally { shell.dom.window.close(); }
});

function directMaterialSource(data, id, pkg, material, draft = "") {
  const plan = confirmSource(data, pkg, { sourceKey: id, material, draft, quantity: "20",
    currency: "CNY", price: "", note: "合成确认依据" });
  return row(id, plan.operations[0].values);
}

const materialOptions = (shell, id = "ov-material") => [...shell.$(id).options].filter(option => option.value);
const choiceIds = (shell, id) => materialOptions(shell, id).map(option => option.value);

test("直接确认物料可反查包件和合同，搜索不改变实际交付，选物料和包件才收窄", async t => {
  const data = base();
  data.packages[1].values.project = "proj1";
  data.agreements.push(row("agr2", { code: "C2", currency: "CNY" }));
  data.package_agreement_bindings[1].values.agreement = "agr2";
  Object.assign(data.materials[0].values, { code: "MAT-84-A", spec: "合成图号甲" });
  Object.assign(data.materials[1].values, { code: "MAT-84-A", spec: "合成图号乙", unit: "件" });
  data.package_materials = [];
  data.obligations = [];
  for (const [id, pkg, material] of [["obl1", "pkg1", "mat1"], ["obl2", "pkg2", "mat1"], ["obl3", "pkg2", "mat2"]])
    data.obligations.push(directMaterialSource(data, id, pkg, material));
  for (const entity of ["delivery_series", "delivery_plan_versions", "delivery_plan_logical_items", "delivery_plan_items"])
    data[entity] = [];
  data.delivery_documents = [document("dlv1", "delivery_confirmed", "合成交付一", "2026-02-10"),
    document("dlv2", "delivery_confirmed", "合成交付二", "2026-02-11")];
  data.delivery_documents[1].values.agreement = "agr2";
  data.delivery_lines = [line("dlv1", 1, "3", "3066"),
    line("dlv2", 1, "1", "1022", { package: "pkg2" }),
    line("dlv2", 2, "1", "1022", { package: "pkg2", material: "mat2" })];
  data.delivery_sources = data.delivery_lines.map((item, index) => {
    const values = item.values;
    const allocation = source(item.id, 1, values.quantity, values.net_amount);
    Object.assign(allocation.values, { obligation: data.obligations[index].id, plan_item: null });
    return allocation;
  });
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  assert.equal(await shell.open(), true);
  assert.ok(shell.snapshot(), shell.state("ov-feedback"));
  await shell.change("ov-project", "proj1");
  const readCounts = () => [host.reads.length, host.versionsCalls.length, host.batches.length, host.opens.length];
  const before = readCounts();
  const actual = () => shell.metric("delivery.actual", "件").querySelector(".ov-metric-number").textContent;
  const trace = () => shell.metric("delivery.actual", "件").querySelector('[data-ov-action="trace"]');
  const deliveryRows = () => details(shell, "交付明细 · 按物料").querySelector("tbody").textContent;
  assert.equal(actual(), "5");
  await shell.change("ov-search", "合成图号乙");
  assert.deepEqual(choiceIds(shell), ["mat2"]);
  assert.match(materialOptions(shell)[0].textContent, /A.*电缆.*合成图号乙/);
  assert.deepEqual(choiceIds(shell, "ov-package"), ["pkg2"]);
  assert.deepEqual(choiceIds(shell, "ov-agreement"), ["agr2"]);
  assert.equal(shell.$("ov-material").value, "");
  assert.equal(actual(), "5");
  await shell.change("ov-material", "mat2");
  assert.equal(actual(), "1");
  assert.match(deliveryRows(), /电缆/);
  assert.doesNotMatch(deliveryRows(), /配件/);
  await shell.click(trace());
  const traced = entity => shell.queryAll(`#ov-trace-rows tr[data-entity="${entity}"]`).map(item => item.dataset.id);
  assert.deepEqual(traced("delivery_lines"), ["l_dlv2_2"]);
  assert.deepEqual(traced("obligations"), ["obl3"]);
  await shell.change("ov-search", "配件");
  assert.equal(shell.$("ov-material").value, "mat2", "仍有效的选择即使未命中搜索也保留");
  assert.deepEqual(choiceIds(shell), ["mat1", "mat2"]);
  assert.match(shell.state("ov-scope-state"), /2 种物料.*下拉候选/);
  assert.equal(actual(), "1");
  assert.equal(shell.$("ov-trace").hidden, false);
  await shell.change("ov-search", "合成项目");
  assert.deepEqual(choiceIds(shell), ["mat1", "mat2"], "项目名称带出其直接确认物料");
  await shell.change("ov-search", "MAT-84-A");
  assert.deepEqual(materialOptions(shell).map(option => option.textContent),
    ["MAT-84-A / 配件 / 合成图号甲 / 件", "MAT-84-A / 电缆 / 合成图号乙 / 件"]);
  assert.deepEqual(choiceIds(shell), ["mat1", "mat2"], "同物料码的不同 ID 各保留一项");
  await shell.change("ov-search", "");
  await shell.change("ov-material", "mat1");
  assert.equal(actual(), "4");
  assert.equal(shell.$("ov-trace").hidden, true);
  await shell.change("ov-package", "pkg1");
  assert.deepEqual(choiceIds(shell), ["mat1"]);
  assert.equal(actual(), "3");
  shell.mount(shell.dashboardHost, "dashboard");
  assert.equal(await shell.open(), true);
  assert.equal(shell.$("ov-material").value, "mat1");
  assert.equal(actual(), "3");
  shell.mount(shell.overviewHost, "overview");
  await shell.click(shell.$("ov-reset"));
  await shell.change("ov-period-start", "2026-01-01");
  await shell.change("ov-period-end", "2026-03-31");
  await shell.change("ov-as-of", "2026-03-31");
  assert.equal(actual(), "5");
  assert.deepEqual(readCounts(), before, "筛选、搜索、入口切换与查看来源只使用已读取的快照");
  assert.equal(shell.pending, null);
  assert.deepEqual(host.records, data, "筛选过程不写业务记录");
});

test("物料候选只认有效关系并在刷新后撤下失效选择和统计", async t => {
  const data = base();
  const add = (id, spec, unit = "件") => data.materials.push(row(id, { code: "A", name: "同码", spec, unit }));
  add("mat_draft", "草稿规格");
  add("mat_wrong", "无效规格");
  add("mat_orphan", "失效包件规格");
  add("mat_unread", "失效项目规格");
  data.packages.push(row("pkg_orphan", { code: "失效项目包件", project: "missing_project" }));
  data.package_materials = [row("draft", { package: "pkg1", material: "mat_draft" }),
    row("other_draft", { package: "pkg2", material: "mat_wrong" }),
    row("orphan_draft", { package: "pkg_orphan", material: "mat_unread" })];
  const valid = directMaterialSource(data, "obl1", "pkg1", "mat1");
  data.obligations.splice(0, 1, valid, directMaterialSource(data, "extra", "pkg1", "mat1"),
    row("not_confirmed", { ...valid.values, material: "mat_wrong", confirmed: "0", source_key: "OLD" }),
    row("empty_key", { ...valid.values, material: "mat_wrong", source_key: " " }),
    row("wrong_scope", { ...valid.values, material: "mat_wrong", source_key: "other_draft", draft_source: "other_draft" }),
    row("wrong_material", { ...valid.values, material: "mat_wrong", source_key: "draft", draft_source: "draft" }),
    row("wrong_key", { ...valid.values, material: "mat_wrong", source_key: "NONMATCH", draft_source: "draft" }),
    row("missing_draft", { ...valid.values, material: "mat_wrong", source_key: "absent", draft_source: "absent" }),
    row("missing_mat", { ...valid.values, material: "absent", source_key: "MAT" }),
    row("missing_pkg", { ...valid.values, package: "absent", material: "mat_orphan", source_key: "PKG" }));
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  assert.equal(await shell.open(), true);
  assert.deepEqual(choiceIds(shell), ["mat1", "mat_draft", "mat_wrong"]);
  await shell.change("ov-project", "proj1");
  await shell.change("ov-package", "pkg1");
  assert.deepEqual(choiceIds(shell), ["mat1", "mat_draft"]);
  await shell.change("ov-search", "无效规格");
  assert.deepEqual(choiceIds(shell), [], "无效关系不命中；其他包件的合法草稿不串入");
  await shell.change("ov-search", "");
  await shell.change("ov-material", "mat1");
  host.records.package_materials.push(row("new_draft", { package: "pkg1", material: "mat1" }));
  host.records.obligations.push(directMaterialSource(host.records, "from_draft", "pkg1", "mat1", "new_draft"));
  host.options.revision.set("package_materials", 2);
  host.options.revision.set("obligations", 2);
  await shell.click(shell.$("ov-refresh"));
  assert.deepEqual(choiceIds(shell), ["mat1", "mat_draft"], "直接确认、草稿及草稿确认合为一个物料选项");
  assert.equal(shell.$("ov-material").value, "mat1");
  host.records.package_materials = host.records.package_materials.filter(item => item.id !== "new_draft");
  for (const item of host.records.obligations.filter(item => ["obl1", "extra"].includes(item.id)))
    item.values.confirmed = "0";
  host.options.revision.set("package_materials", 3);
  host.options.revision.set("obligations", 3);
  await shell.click(shell.$("ov-refresh"));
  assert.deepEqual(choiceIds(shell), ["mat_draft"]);
  assert.equal(shell.$("ov-material").value, "");
  assert.match(shell.state("ov-metadata-list"), /物料全部/);
  host.records.materials = host.records.materials.filter(item => item.id !== "mat_draft");
  host.options.revision.set("materials", 2);
  await shell.click(shell.$("ov-refresh"));
  assert.deepEqual(choiceIds(shell), [], "草稿所指的物料消失后不再给出选择");
  host.records.obligations.push(directMaterialSource(host.records, "restored", "pkg1", "mat1"));
  host.options.revision.set("obligations", 4);
  await shell.click(shell.$("ov-refresh"));
  await shell.change("ov-material", "mat1");
  assert.deepEqual(choiceIds(shell), ["mat1"]);
  host.options.deny.add("obligations");
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.snapshot(), null);
  assert.deepEqual(choiceIds(shell), []);
  assert.equal(shell.$("ov-material").value, "");
  assert.equal(shell.pending, null);
});


test("搜索只筛下拉候选：已选项目 / 合同 / 包件 / 物料 / 里程碑包件不丢，指标 / 提醒 / 案件 / 条款不变；改父项清理非法子选择，来源刷新保留里程碑草稿的原包件", async () => {
  const host = store(withAgreementIssues());
  const shell = await mount(host);
  try {
    await shell.open();
    const options = id => Array.from(shell.$(id).options).map(option => option.value).filter(Boolean);
    const chosen = () => ["ov-project", "ov-agreement", "ov-package", "ov-material", "ov-ms-package"].map(id => shell.$(id).value);
    // 面板上全部业务内容：指标（值 / 状态 / 口径）、提醒、派生提醒、案件、条款、下钻表、统计带、预算版本与各状态行
    const business = () => ({
      metrics: shell.queryAll("#ov-metrics li").map(item => [item.dataset.metric, item.dataset.unit, item.dataset.state, item.querySelector(".ov-metric-number").textContent, item.querySelector(".ov-metric-scope").textContent]),
      alerts: shell.queryAll("#ov-alerts li").map(item => [item.dataset.alert, item.querySelector(".ov-alert-detail").textContent]),
      issues: shell.queryAll("#ov-issue-list li").map(item => item.dataset.caseKey),
      cases: shell.queryAll("#ov-case-list tr").map(item => [item.dataset.case, item.dataset.status]),
      terms: shell.queryAll("#ov-terms-list article").map(item => [item.dataset.ovPackage, item.querySelector(".ov-terms-note").textContent]),
      sections: shell.queryAll("#ov-sections details").map(item => [item.dataset.ovSection, item.querySelectorAll("tbody tr").length]),
      bands: shell.queryAll("#ov-band-rows tr").map(item => [item.dataset.band, item.dataset.completeness]),
      budget: Array.from(shell.$("ov-budget").options).map(option => option.value),
      states: ["ov-metrics-state", "ov-alerts-state", "ov-issues-state", "ov-cases-state", "ov-terms-state", "ov-sections-state"].map(id => shell.state(id)),
    });
    // 原场景：选 proj2（案件 case_r4 经来源合同 agr1 绑定 pkg2 进入范围；提醒 / 条款按 proj2 的包件）
    await shell.change("ov-project", "proj2");
    assert.ok(caseRow(shell, "case_r4"), "proj2 范围内含案件"); assert.ok(issue(shell, "price_missing:obligations:obl2")); assert.ok(issue(shell, "verification_pending:invoice_requests:r2"));
    assert.deepEqual(shell.queryAll("#ov-terms-list article").map(item => item.dataset.ovPackage), ["pkg2", "pkg3"]);
    const projectOnly = business();
    // 搜索“合成”：候选只剩命中项（proj1）+ 已选项（proj2）；已选项目不丢；业务内容逐项不变
    await shell.change("ov-search", "合成");
    assert.deepEqual(chosen(), ["proj2", "", "", "", ""]);
    assert.deepEqual(options("ov-project"), ["proj1", "proj2"], "候选 = 搜索命中 + 已选保留");
    for (const id of ["ov-agreement", "ov-package", "ov-material", "ov-ms-package"]) assert.deepEqual(options(id), [], `${id} 无命中候选`);
    assert.deepEqual(business(), projectOnly, "搜索不改指标 / 提醒 / 案件 / 条款 / 预算");
    assert.match(shell.state("ov-scope-state"), /搜索只收窄下拉选项/);
    // 清空搜索：候选恢复为有效范围；业务内容仍不变
    await shell.change("ov-search", "");
    assert.deepEqual(chosen(), ["proj2", "", "", "", ""]);
    assert.deepEqual(options("ov-project"), ["proj1", "proj2", "proj3"]); assert.deepEqual(options("ov-agreement"), ["agr1", "agr2"]);
    assert.deepEqual(options("ov-package"), ["pkg2", "pkg3"]); assert.deepEqual(options("ov-material"), ["mat2"]); assert.deepEqual(options("ov-ms-package"), ["pkg2", "pkg3"]);
    assert.deepEqual(business(), projectOnly);
    // 再选包件 / 物料 / 里程碑包件（里程碑为草稿）：搜索同样不丢，也不改业务内容
    await shell.change("ov-package", "pkg2"); await shell.change("ov-material", "mat2"); await shell.change("ov-ms-package", "pkg2");
    assert.equal(shell.dirty, true);
    const withPackage = business();
    await shell.change("ov-search", "合成");
    assert.deepEqual(chosen(), ["proj2", "", "pkg2", "mat2", "pkg2"], "已选包件 / 物料 / 里程碑包件全部保留");
    assert.deepEqual(options("ov-project"), ["proj1", "proj2"]); assert.deepEqual(options("ov-agreement"), []);
    assert.deepEqual(options("ov-package"), ["pkg2"]); assert.deepEqual(options("ov-material"), ["mat2"]); assert.deepEqual(options("ov-ms-package"), ["pkg2"]);
    assert.deepEqual(business(), withPackage); assert.equal(shell.dirty, true, "里程碑草稿不因搜索丢失");
    // 明确改父项（搜索中仍可选命中的 proj1）：不属于 proj1 的包件 / 物料 / 里程碑包件被清理，候选随之变为 proj1 的
    await shell.change("ov-project", "proj1");
    assert.deepEqual(chosen(), ["proj1", "", "", "", ""]);
    assert.deepEqual(options("ov-project"), ["proj1"]); assert.deepEqual(options("ov-package"), ["pkg1", "pkg4"]); assert.deepEqual(options("ov-material"), ["mat1"]); assert.deepEqual(options("ov-ms-package"), ["pkg1", "pkg4"]);
    assert.ok(shell.metric("delivery.actual", "件"), "统计口径随明确选择变化");
    // 来源刷新：pkg1 改属 proj2 后清理筛选包件，草稿保留原选包件；mat1 仍经 pkg4 在范围内。
    await shell.change("ov-search", "");
    await shell.change("ov-package", "pkg1"); await shell.change("ov-material", "mat1"); await shell.change("ov-ms-package", "pkg1");
    assert.deepEqual(chosen(), ["proj1", "", "pkg1", "mat1", "pkg1"]);
    host.records.packages[0].values.project = "proj2";
    host.options.revision.set("packages", 2);
    await shell.click(shell.$("ov-refresh"));
    assert.deepEqual(chosen(), ["proj1", "", "", "mat1", "pkg1"]);
    assert.deepEqual(options("ov-package"), ["pkg4"]); assert.deepEqual(options("ov-ms-package"), ["pkg4", "pkg1"]); assert.deepEqual(options("ov-material"), ["mat1"]);
    assert.notEqual(shell.$("ov-metrics").dataset.state, "stale", "刷新后按清理过的选择正常计算");
  } finally { shell.dom.window.close(); }
});

test("仅合同无包件：合同级派生提醒与已跟进（来源冻结）案件在所选合同内保留，合同 A / B 互不混入；项目 + 合同联合筛选看来源合同而非项目快照，解析不出合同的不凭同项目归入", async () => {
  const host = store(withAgreementIssues());
  const shell = await mount(host);
  try {
    await shell.open();
    const issueKey = id => `verification_pending:invoice_requests:${id}`;
    // agr1：r2（无项目 / 无包件）、r7（自带 proj1 快照）；agr2：r3、r6（自带 proj1 快照）、d3（无行交付草稿）；未归属：r5（三无）、r8（只有 proj1 快照、无合同）
    const AGR1 = [issueKey("r2"), issueKey("r7")], AGR2 = [issueKey("r3"), issueKey("r6"), "verification_pending:delivery_documents:d3"], UNASSIGNED = [issueKey("r5"), issueKey("r8")];
    const visible = (list, yes) => { for (const key of list) assert.equal(issue(shell, key) !== null, yes, `${key} ${yes ? "应显示" : "不应显示"}`); };
    const casesVisible = (list, yes) => { for (const id of list) assert.equal(caseRow(shell, id) !== null, yes, `${id} ${yes ? "应显示" : "不应显示"}`); };
    const PKG_AGR1 = ["evidence_missing:packages:pkg1:acceptance"], PKG_AGR1_PROJ2 = ["price_missing:obligations:obl2"];
    // 无筛选：合同级（含自带项目快照的）、未归属的提醒与冻结来源的案件全部可见；合同下拉列出两个合同（都跨两个项目）
    for (const key of [...AGR1, ...AGR2, ...UNASSIGNED]) assert.ok(issue(shell, key), key);
    casesVisible(["case_r4", "case_r6", "case_r8"], true);
    assert.deepEqual(Array.from(shell.$("ov-agreement").options).map(option => option.value), ["", "agr1", "agr2"]);
    // 仅选合同：只保留来源属于该合同的记录（提醒看派生来源、案件看冻结来源）；自带项目快照的合同来源不漏；其他合同 / 未归属不混入；绑定包件的提醒仍按包件显示
    await shell.change("ov-agreement", "agr1");
    visible(AGR1, true); visible(AGR2, false); visible(UNASSIGNED, false);
    casesVisible(["case_r4"], true); casesVisible(["case_r6", "case_r8"], false);
    visible([...PKG_AGR1, ...PKG_AGR1_PROJ2], true);
    await shell.change("ov-agreement", "agr2");
    visible(AGR2, true); visible(AGR1, false); visible(UNASSIGNED, false);
    casesVisible(["case_r6"], true); casesVisible(["case_r4", "case_r8"], false);
    visible([...PKG_AGR1, ...PKG_AGR1_PROJ2], false);
    // 仅选项目：无项目 / 无包件的按来源合同是否绑定了本项目包件判定（不把合同当成唯一项目）；项目快照 / 包件级语义不变；未归属不显示
    await shell.change("ov-agreement", ""); await shell.change("ov-project", "proj2");
    visible([issueKey("r2"), issueKey("r3"), "verification_pending:delivery_documents:d3"], true);
    visible([issueKey("r6"), issueKey("r7"), issueKey("r8"), issueKey("r5")], false);
    casesVisible(["case_r4"], true); casesVisible(["case_r6", "case_r8"], false);
    visible(PKG_AGR1_PROJ2, true); visible(PKG_AGR1, false);
    await shell.change("ov-project", "proj1");
    assert.deepEqual(Array.from(shell.$("ov-agreement").options).map(option => option.value), ["", "agr1", "agr2"]);
    visible([...AGR1, ...AGR2, issueKey("r8")], true); visible([issueKey("r5")], false);
    casesVisible(["case_r4", "case_r6", "case_r8"], true);
    visible(PKG_AGR1_PROJ2, false); visible(PKG_AGR1, true);
    // 项目 + 合同：同项目下来源明确属于另一合同的记录不混入；解析不出合同的不凭同项目归入（反例：r8 / case_r8 只有 proj1 快照）
    await shell.change("ov-agreement", "agr1");
    visible(AGR1, true); visible(AGR2, false); visible(UNASSIGNED, false);
    casesVisible(["case_r4"], true); casesVisible(["case_r6", "case_r8"], false);
    visible(PKG_AGR1, true);
    await shell.change("ov-agreement", "agr2");
    visible(AGR2, true); visible(AGR1, false); visible(UNASSIGNED, false);
    casesVisible(["case_r6"], true); casesVisible(["case_r4", "case_r8"], false);
    visible(PKG_AGR1, false);
    // 选中包件：合同级 / 项目级记录不属于单个包件，不显示
    await shell.change("ov-agreement", "agr1"); await shell.change("ov-package", "pkg1");
    visible([...AGR1, ...AGR2, ...UNASSIGNED], false); casesVisible(["case_r4", "case_r6", "case_r8"], false);
    visible(PKG_AGR1, true);
    // 在项目 + 合同下跟进合同级提醒：新案件无项目 / 无包件、来源冻结为该申请；刷新后仍在该合同内，其他合同不显示
    await shell.change("ov-package", "");
    const target = issue(shell, issueKey("r2"));
    assert.equal(target.dataset.followed, "false");
    await shell.click(target.querySelector("button[data-ov-action='followup']"));
    await shell.change("ov-edit-assignee", "合成经办乙");
    await shell.submit("ov-editor");
    const values = shell.pending.plan.operations[0].values;
    assert.equal(values.case_key, issueKey("r2")); assert.equal(values.project, null); assert.equal(values.package, null);
    assert.equal(values.source_entity, "invoice_requests"); assert.equal(values.source_id, "r2");
    await shell.apply();
    assert.equal(issue(shell, issueKey("r2")).dataset.followed, "true");
    const created = shell.query("#ov-case-list tr[data-case^='persisted-']");
    assert.ok(created, "跟进后的案件在所选合同内保留");
    assert.equal(created.dataset.status, "open"); assert.match(created.children[6].textContent, /开票申请 r2/);
    assert.equal(shell.queryAll("#ov-case-list tr").length, 2);
    await shell.change("ov-project", ""); await shell.change("ov-agreement", "agr2");
    assert.equal(shell.query("#ov-case-list tr[data-case^='persisted-']"), null); casesVisible(["case_r4", "case_r8"], false); casesVisible(["case_r6"], true);
    await shell.change("ov-agreement", "");
    assert.ok(shell.query("#ov-case-list tr[data-case^='persisted-']"), "清除筛选后恢复"); casesVisible(["case_r4", "case_r6", "case_r8"], true);
  } finally { shell.dom.window.close(); }
});

test("人工案件来源为通知行：父申请有项目 + 合同、无包件时按来源合同可筛（含有项目快照与无范围案件），只有项目快照的不凭同项目归入", async () => {
  const host = store(withAgreementIssues());
  const shell = await mount(host);
  try {
    await shell.open();
    // 真实开案：选来源通知行后按归属预填父申请的项目快照，包件留空；案件只冻结来源行，合同由父申请经外键继承
    const openManual = async (lineId, title, project) => {
      await shell.click(shell.$("ov-case-new"));
      for (const [id, value] of [["ov-edit-category", "invoice_dispute"], ["ov-edit-title", title], ["ov-edit-source-entity", "invoice_request_lines"], ["ov-edit-source", lineId], ["ov-edit-assignee", "合成经办乙"], ["ov-edit-due", "2026-05-01"]]) await shell.change(id, value);
      assert.equal(shell.$("ov-edit-project").value, "proj1", "按父申请的项目快照预填项目");
      assert.equal(shell.$("ov-edit-package").value, "", "父申请无包件：不猜包件");
      if (project !== undefined) await shell.change("ov-edit-project", project);
      await shell.submit("ov-editor");
      const values = shell.pending.plan.operations[0].values;
      assert.deepEqual([values.source_entity, values.source_id, values.project, values.package], ["invoice_request_lines", lineId, project === undefined ? "proj1" : project || null, null]);
      await shell.apply();
    };
    await openManual("rl_r7", "有合同申请行争议");
    await openManual("rl_r8", "无合同申请行争议");
    await openManual("rl_r7", "无范围申请行争议", "");
    const byTitle = title => shell.queryAll("#ov-case-list tr").find(tr => tr.children[0].textContent === title) ?? null;
    const [withAgreement, withoutAgreement, unscoped] = ["有合同申请行争议", "无合同申请行争议", "无范围申请行争议"].map(title => { const tr = byTitle(title); assert.ok(tr, `${title} 已入表`); return tr.dataset.case; });
    const visible = (ids, yes) => { for (const id of ids) assert.equal(caseRow(shell, id) !== null, yes, `${id} ${yes ? "应显示" : "不应显示"}`); };
    visible([withAgreement, withoutAgreement, unscoped], true);
    // 仅选合同：合同随父申请继承到通知行来源的案件（含有项目快照与无范围案件）；只有项目快照的来源解析不出合同，不凭同项目归入
    await shell.change("ov-agreement", "agr1");
    visible([withAgreement, unscoped], true); visible([withoutAgreement], false);
    await shell.change("ov-agreement", "agr2");
    visible([withAgreement, withoutAgreement, unscoped], false);
    // 仅选项目：带 proj1 快照的按项目；无范围的按来源合同是否绑定了本项目包件（agr1 → pkg1）判定
    await shell.change("ov-agreement", ""); await shell.change("ov-project", "proj1");
    visible([withAgreement, withoutAgreement, unscoped], true);
    // 项目 + 合同联合：看来源合同而非项目快照
    await shell.change("ov-agreement", "agr1");
    visible([withAgreement, unscoped], true); visible([withoutAgreement], false);
    // 选中包件：项目级案件不属于单个包件
    await shell.change("ov-package", "pkg1");
    visible([withAgreement, withoutAgreement, unscoped], false);
  } finally { shell.dom.window.close(); }
});

test("派生提醒只跟进一次：跟进后按钮消失、案件入表；刷新复用节点并保持展开状态与焦点", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    const keys = shell.queryAll("#ov-issue-list li").map(item => item.dataset.caseKey);
    assert.equal(keys[0], "price_missing:obligations:obl2");
    const severities = shell.queryAll("#ov-issue-list li").map(item => item.dataset.severity);
    assert.deepEqual(severities, [...severities].sort((a, b) => ["blocking", "warning", "info"].indexOf(a) - ["blocking", "warning", "info"].indexOf(b)), "阻断 > 警告 > 提示");
    assert.ok(keys.includes("price_missing:delivery_lines:l_dlv1_1"));
    assert.equal(issue(shell, "verification_pending:invoice_requests:r1").dataset.followed, "false");
    assert.match(shell.state("ov-issues-state"), /条自动提醒/);
    // 展开一张下钻表并记录节点身份
    const byPackage = details(shell, "交付明细 · 按包件"); byPackage.open = true;
    const target = issue(shell, "verification_pending:invoice_requests:r1");
    const follow = target.querySelector("button[data-ov-action='followup']");
    await shell.click(follow);
    const editor = shell.$("ov-editor");
    assert.equal(editor.hidden, false); assert.equal(editor.dataset.mode, "followup"); assert.match(shell.state("ov-editor-title"), /跟进提醒/);
    assert.deepEqual(shell.queryAll("#ov-editor label[data-ov-field]").filter(label => !label.hidden).map(label => label.dataset.ovField), ["assignee", "due", "opened"]);
    assert.equal(shell.doc.activeElement, shell.$("ov-edit-assignee"));
    await shell.change("ov-edit-assignee", "合成经办甲");
    assert.equal(shell.hasDraft(), true); assert.equal(shell.dirty, true);
    await shell.submit("ov-editor");
    const plan = shell.pending.plan;
    assert.deepEqual(plan.operations.map(operation => [operation.entity, operation.kind]), [["followup_cases", "create"]]);
    const values = plan.operations[0].values;
    assert.equal(values.case_key, "verification_pending:invoice_requests:r1"); assert.equal(values.category, "verification_pending"); assert.equal(values.status, "open");
    assert.equal(values.source_entity, "invoice_requests"); assert.equal(values.source_id, "r1"); assert.equal(values.assignee, "合成经办甲");
    assert.match(shell.state("ov-feedback"), /事务预览已就绪/); assert.equal(shell.hasDraft(), true, "预览后输入保留");
    assert.equal(shell.$("ov-refresh").disabled, true, "待核验事务期间禁用读取");
    await shell.apply();
    assert.equal(shell.hasDraft(), false); assert.equal(editor.hidden, true); assert.match(shell.state("ov-feedback"), /案件已保存/);
    assert.equal(issue(shell, "verification_pending:invoice_requests:r1").dataset.followed, "true");
    assert.equal(issue(shell, "verification_pending:invoice_requests:r1"), target, "刷新复用原节点");
    const followAfter = target.querySelector("button[data-ov-action='followup']");
    assert.equal(followAfter.hidden, true); assert.equal(followAfter.disabled, true);
    assert.equal(byPackage.open, true, "刷新后展开状态保持");
    assert.equal(shell.queryAll("#ov-case-list tr").length, 1);
    const created = shell.query("#ov-case-list tr");
    assert.equal(created.dataset.status, "open"); assert.match(created.children[6].textContent, /开票申请 r1/);
    // 同一提醒再次跟进：领域拒绝重复开案（按钮已隐藏；直接构造也不行）
    assert.equal(host.records.followup_cases.length, 1);
    // 再刷新：仍是同一节点
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.query("#ov-case-list tr"), created); assert.equal(issue(shell, "verification_pending:invoice_requests:r1"), target);
  } finally { shell.dom.window.close(); }
});

test("人工异常：真实分类 + 来源实体/记录 + 责任人 + 期限必填，首个错误聚焦；选来源后按归属预填项目/包件；进度与关闭带纠偏结果", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    await shell.click(shell.$("ov-case-new"));
    const editor = shell.$("ov-editor");
    assert.equal(editor.dataset.mode, "manual");
    assert.deepEqual(shell.queryAll("#ov-editor label[data-ov-field]").filter(label => !label.hidden).map(label => label.dataset.ovField), ["title", "category", "severity", "source-entity", "source", "project", "package", "assignee", "due", "opened"]);
    assert.deepEqual(Array.from(shell.$("ov-edit-category").options).map(option => option.value), ["", ...FOLLOWUP_MANUAL_CATEGORIES]);
    assert.deepEqual(Array.from(shell.$("ov-edit-source-entity").options).map(option => option.value).filter(Boolean), FOLLOWUP_SOURCE_ENTITIES.filter(entity => (host.records[entity] ?? []).length > 0));
    assert.equal(shell.doc.activeElement, shell.$("ov-edit-title"));
    // 空提交：分类 → 来源实体 → 来源记录 → 责任人 → 期限，依次聚焦首个错误
    const expectInvalid = async id => { await shell.submit("ov-editor"); assert.equal(shell.$(id).getAttribute("aria-invalid"), "true", id); assert.equal(shell.doc.activeElement, shell.$(id), id); assert.match(shell.state("ov-feedback"), /输入已保留/); assert.equal(shell.pending, null); };
    await expectInvalid("ov-edit-category");
    await shell.change("ov-edit-category", "defect"); await shell.change("ov-edit-title", "到货破损");
    await expectInvalid("ov-edit-source-entity");
    await shell.change("ov-edit-source-entity", "delivery_lines");
    assert.deepEqual(Array.from(shell.$("ov-edit-source").options).map(option => option.value), ["", "l_ins_1", "l_d2_1", "l_dlv1_1"]);
    await expectInvalid("ov-edit-source");
    await shell.change("ov-edit-source", "l_dlv1_1");
    assert.equal(shell.$("ov-edit-project").value, "proj1"); assert.equal(shell.$("ov-edit-package").value, "pkg1"); assert.match(shell.state("ov-feedback"), /预填项目 \/ 包件/);
    await expectInvalid("ov-edit-assignee");
    await shell.change("ov-edit-assignee", "合成经办乙");
    await expectInvalid("ov-edit-due");
    await shell.change("ov-edit-due", "2026-05-01");
    await shell.submit("ov-editor");
    const values = shell.pending.plan.operations[0].values;
    assert.equal(values.category, "defect"); assert.equal(values.source_entity, "delivery_lines"); assert.equal(values.source_id, "l_dlv1_1");
    assert.equal(values.assignee, "合成经办乙"); assert.equal(values.due_date, "2026-05-01"); assert.equal(values.project, "proj1"); assert.equal(values.package, "pkg1"); assert.match(values.case_key, /^manual:[0-9a-f-]{36}$/);
    await shell.apply();
    const created = shell.query(`#ov-case-list tr[data-status="open"]`);
    assert.ok(created); assert.match(created.children[0].textContent, /到货破损/); assert.equal(created.children[1].textContent, FOLLOWUP_CATEGORY_LABELS.defect);
    // 更新进度：编辑器没有状态输入（progressCase 不接受 status），只展示真实转换 待跟进 → 跟进中
    await shell.click(created.querySelector("button[data-ov-action='progress']"));
    assert.equal(editor.dataset.mode, "progress"); assert.equal(shell.$("ov-edit-title").value, "到货破损");
    assert.equal(shell.$("ov-edit-status"), null);
    assert.deepEqual(shell.queryAll("#ov-editor label[data-ov-field]").filter(label => !label.hidden).map(label => label.dataset.ovField), ["title", "severity", "status", "assignee", "due"]);
    assert.equal(shell.$("ov-edit-transition").tagName, "OUTPUT"); assert.match(shell.$("ov-edit-transition").textContent, /^待跟进 → 跟进中/);
    await shell.submit("ov-editor");
    const progress = shell.pending.plan.operations[0];
    assert.equal(progress.entity, "followup_cases"); assert.equal(progress.kind, "update"); assert.equal(progress.recordId, created.dataset.case); assert.equal(progress.expectedDigest, "guard-" + created.dataset.case);
    assert.equal(progress.values.status, "in_progress");
    await shell.apply();
    assert.equal(shell.query(`#ov-case-list tr[data-case="${created.dataset.case}"]`).dataset.status, "in_progress");
    assert.equal(shell.query(`#ov-case-list tr[data-case="${created.dataset.case}"]`), created);
    // 已是跟进中：转换说明为 跟进中 → 跟进中；改责任人时不再写 status
    await shell.click(created.querySelector("button[data-ov-action='progress']"));
    assert.match(shell.$("ov-edit-transition").textContent, /^跟进中 → 跟进中/);
    await shell.change("ov-edit-assignee", "合成经办乙（复核）"); await shell.submit("ov-editor");
    const again = shell.pending.plan.operations[0];
    assert.equal(again.values.assignee, "合成经办乙（复核）"); assert.equal("status" in again.values, false);
    await shell.apply();
    assert.equal(created.dataset.status, "in_progress");
    // 关闭：处理结果必填，纠偏结果可选（真实记录）
    await shell.click(created.querySelector("button[data-ov-action='close']"));
    assert.equal(editor.dataset.mode, "close");
    await expectInvalid("ov-edit-outcome");
    await shell.change("ov-edit-outcome", "补发并核对"); await shell.change("ov-edit-result-entity", "packages");
    await expectInvalid("ov-edit-result");
    await shell.change("ov-edit-result", "pkg1"); await shell.submit("ov-editor");
    const close = shell.pending.plan.operations[0].values;
    assert.equal(close.outcome, "补发并核对"); assert.equal(close.result_entity, "packages"); assert.equal(close.result_id, "pkg1"); assert.equal(close.status, "closed");
    await shell.apply();
    assert.equal(created.dataset.status, "closed"); assert.match(created.children[7].textContent, /补发并核对.*纠偏结果 包件 pkg1/);
    assert.equal(created.querySelector("button[data-ov-action='progress']").hidden, true); assert.equal(created.querySelector("button[data-ov-action='close']").hidden, true);
  } finally { shell.dom.window.close(); }
});

test("冲突 / 拒绝 / 未知一律保留输入并给出下一步；confirmDiscard 与 discard 契约", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    await shell.click(shell.$("ov-case-new"));
    for (const [id, value] of [["ov-edit-category", "quality"], ["ov-edit-title", "表面划伤"], ["ov-edit-source-entity", "delivery_lines"], ["ov-edit-source", "l_dlv1_1"], ["ov-edit-assignee", "合成经办丙"], ["ov-edit-due", "2026-05-01"]]) await shell.change(id, value);
    host.options.prepareError = Object.assign(new Error("宿主版本冲突"), { code: "plugin_write_conflict" });
    await shell.submit("ov-editor");
    assert.equal(shell.$("ov-feedback").getAttribute("role"), "alert"); assert.match(shell.state("ov-feedback"), /输入已保留，请刷新数据并核对来源后重新预览/);
    assert.equal(shell.$("ov-edit-title").value, "表面划伤"); assert.equal(shell.hasDraft(), true);
    host.options.prepareError = new Error("宿主拒绝");
    await shell.submit("ov-editor");
    assert.match(shell.state("ov-feedback"), /输入已保留；请核对后重新预览/); assert.equal(shell.$("ov-edit-assignee").value, "合成经办丙");
    // open：有草稿 → 直接显示，不读取
    const reads = host.reads.length;
    assert.equal(await shell.open(), true); assert.equal(host.reads.length, reads);
    // 再次点“新增人工异常”：有草稿 → 走 confirmDiscard，确认后重开
    await shell.click(shell.$("ov-case-new"));
    assert.equal(shell.confirmations.length, 1); assert.equal(shell.confirmations[0][1], shell.$("ov-case-new"));
    assert.equal(shell.hasDraft(), false); assert.equal(shell.$("ov-editor").dataset.mode, "manual"); assert.equal(shell.$("ov-edit-title").value, "");
    await shell.change("ov-edit-title", "草稿");
    assert.equal(shell.hasDraft(), true);
    shell.discard();
    assert.equal(shell.hasDraft(), false); assert.equal(shell.$("ov-editor").hidden, true); assert.equal(shell.dirty, false);
    assert.equal(host.reads.length, reads, "discard 不读取");
    shell.unmount();
    assert.equal(shell.$("overview"), null);
  } finally { shell.dom.window.close(); }
});

test("总览：设置里提交 / 重新核验被宿主以 mutation.digest_conflict 明确拒绝后，编辑器说明与状态区给出同一可操作提示；输入保留，放弃后只读刷新且不产生新预览", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    await shell.click(shell.$("ov-case-new"));
    for (const [id, value] of [["ov-edit-category", "quality"], ["ov-edit-title", "表面划伤"], ["ov-edit-source-entity", "delivery_lines"], ["ov-edit-source", "l_dlv1_1"], ["ov-edit-assignee", "合成经办丙"], ["ov-edit-due", "2026-05-01"]]) await shell.change(id, value);
    await shell.submit("ov-editor");
    assert.match(shell.state("ov-feedback"), /事务预览已就绪/);
    // 设置区确认保存 → 固定宿主目录码 + 通用说明（SDK PluginCapabilityError 形状）；真实 Authority 记录的提示形状如下（submit 阶段：已证明未写入）
    const hostError = Object.assign(new Error("插件请求未完成。"), { code: "mutation.digest_conflict" });
    shell.authority.notice = { stage: "submit", code: "mutation.digest_conflict", detail: "插件请求未完成。", message: describeCommitFailure(hostError, "submit", "submitted").message };
    assert.ok(shell.authority.notice, "目录内的码必须被记录为明确拒绝");
    shell.availability(false);
    assert.match(shell.state("ov-editor-note"), /mutation\.digest_conflict：插件请求未完成。/); assert.match(shell.state("ov-editor-note"), /未写入业务数据/); assert.match(shell.state("ov-editor-note"), /「放弃预览」/);
    assert.doesNotMatch(shell.state("ov-editor-note"), /结果未知/);
    assert.equal(shell.$("ov-edit-title").value, "表面划伤"); assert.equal(shell.hasDraft(), true);
    assert.equal(shell.$("ov-editor-fields").disabled, true); assert.equal(shell.$("ov-case-new").disabled, true);
    // 从设置回到总览：mount 把同一拒绝作为告警显示在状态区（不再只有“插件请求未完成。”）
    shell.mount(shell.$("overview-host"), "overview");
    assert.equal(shell.$("ov-feedback").getAttribute("role"), "alert"); assert.match(shell.state("ov-feedback"), /mutation\.digest_conflict：插件请求未完成。/); assert.match(shell.state("ov-feedback"), /「放弃预览」，再返回业务页刷新数据，核对最新来源后重新预览并确认。( 编辑器输入已保留。)?$/);
    // 重新核验（refresh 阶段）被拒绝：提示改为重新核验语境（以宿主状态 prepared 为依据，不套用 commit 的“未写入”翻译），仍保留输入
    shell.authority.notice = { stage: "refresh", code: "mutation.digest_conflict", detail: "插件请求未完成。", message: describeRefreshFailure(hostError) };
    shell.mount(shell.$("overview-host"), "overview");
    assert.match(shell.state("ov-feedback"), /重新核验预览未完成（mutation\.digest_conflict：插件请求未完成。）：预览所依据的来源记录或表结构已被修改；宿主查询原请求状态为 prepared（尚未提交）。/);
    assert.doesNotMatch(shell.state("ov-feedback"), /未写入业务数据|明确拒绝提交/);
    // 目录外的码（宿主固定版本会改报 plugin_commit_unknown）：不是明确拒绝，仍是未知 → 只保留原有待核验提示，不能说“未写入”
    assert.match(describeCommitFailure(Object.assign(new Error("插件请求未完成。"), { code: "plugin_commit_unknown" }), "submit", "submitted").message, /^提交结果未知，尚不能确认是否已写入（plugin_commit_unknown：插件请求未完成。）/);
    // 设置区显式放弃（真实 Authority 清除 pending / notice）：草稿保留、编辑器解锁、只读刷新可用，不产生新的预览 / 提交
    shell.authority.notice = null; shell.authority.pending = null;
    const prepared = shell.pending;
    shell.availability(false);
    assert.doesNotMatch(shell.state("ov-editor-note"), /digest_conflict|待核验|结果未知/, "放弃后编辑器说明回到普通填写指引");assert.equal(shell.$("ov-editor-fields").disabled, false); assert.equal(shell.$("ov-edit-title").value, "表面划伤"); assert.equal(shell.hasDraft(), true);
    // 任何一层读取（dataset / versions / snapshot / 逐表 query）都算只读刷新
    const totalReads = () => host.reads.length + host.batches.length + host.versionsCalls.length + host.opens.length;
    const reads = totalReads();
    await shell.load(); assert.ok(totalReads() > reads, "放弃后只读刷新可用");
    assert.equal(shell.pending, prepared, "只读刷新不会产生新的预览或提交");assert.equal(shell.authority.pending, null);
    assert.doesNotMatch(shell.state("ov-feedback"), /结果未知|digest_conflict/);
  } finally { shell.dom.window.close(); }
});

test("总览：冷重开的 prepared 记录未核验前提示先核验（不说输入已保留）；没有编辑器草稿时拒绝提示也不说输入已保留", async () => {
  const shell = await mount(store());
  try {
    await shell.open();
    // 编辑器已打开但没有任何草稿改动（drafts 为空）
    await shell.click(shell.$("ov-case-new")); assert.equal(shell.hasDraft(), false);
    // 冷重开：只有 requestId / phase，没有原表单，也没有本会话的宿主状态证据（真实 Authority.confirmed=false → canDiscard=false）
    shell.authority.pending = { requestId: "reopened", phase: "prepared" }; shell.authority.canDiscard = false;
    shell.authority.ready = false;
    shell.availability(false);
    assert.match(shell.state("ov-editor-note"), /「核验保存结果」.*先.*「确认保存校验」.*「刷新预览」/);
    shell.authority.ready = true;
    shell.availability(false);
    assert.match(shell.state("ov-editor-note"), /存在重开的待核验事务：请先到设置「核验保存结果」或「刷新预览」确认宿主状态，再放弃或确认；核验前不能继续编辑。$/);
    assert.doesNotMatch(shell.state("ov-editor-note"), /输入已保留|确认保存或放弃，再继续编辑/);
    // 宿主明确拒绝的提示：本会话没有编辑器草稿，不得追加“编辑器输入已保留”
    shell.authority.notice = { stage: "submit", code: "mutation.digest_conflict", detail: "插件请求未完成。", message: describeCommitFailure(Object.assign(new Error("插件请求未完成。"), { code: "mutation.digest_conflict" }), "submit", "submitted").message };
    shell.availability(false);
    assert.match(shell.state("ov-editor-note"), /「放弃预览」/); assert.doesNotMatch(shell.state("ov-editor-note"), /编辑器输入已保留|表单输入已保留/);
  } finally { shell.dom.window.close(); }
});

test("总览：编辑器草稿仍在时拒绝提示才追加“编辑器输入已保留”；已应用但恢复标识未清除时提示只能核验，不说待核验 / 未写入", async () => {
  const shell = await mount(store());
  try {
    await shell.open();
    await shell.click(shell.$("ov-case-new")); await shell.change("ov-edit-title", "表面划伤");
    assert.equal(shell.hasDraft(), true);
    shell.authority.pending = { requestId: "reopened", phase: "prepared" };
    shell.authority.notice = { stage: "submit", code: "mutation.digest_conflict", detail: "插件请求未完成。", message: describeCommitFailure(Object.assign(new Error("插件请求未完成。"), { code: "mutation.digest_conflict" }), "submit", "submitted").message };
    shell.availability(false);
    assert.match(shell.state("ov-editor-note"), /「放弃预览」.*编辑器输入已保留。$/);
    shell.authority.pending = { requestId: "reopened", phase: "submitted" };
    shell.availability(false);
    assert.match(shell.state("ov-editor-note"), /宿主已明确拒绝.*未写入业务数据.*「核验保存结果」/);
    assert.match(shell.state("ov-editor-note"), /mutation\.digest_conflict：插件请求未完成。/);
    assert.doesNotMatch(shell.state("ov-editor-note"), /可能已写入|结果未知|「放弃预览」|「刷新预览」/);
    assert.equal(shell.$("ov-editor-fields").disabled, true);
    assert.equal(shell.$("ov-edit-title").value, "表面划伤");
    // 已应用但恢复标识清除失败（Authority.applied 保留回执、pending 仍为 submitted）：只能查询原请求，不能继续编辑保存
    shell.authority.notice = null; shell.authority.pending = { requestId: "reopened", phase: "submitted" }; shell.authority.applied = { requestId: "reopened", status: "applied" };
    shell.availability(false);
    assert.match(shell.state("ov-editor-note"), /已保存（宿主回执已确认），但本地恢复标识尚未清除：请先到设置「核验保存结果」重试清理；清理前不能继续编辑保存。$/);
    assert.doesNotMatch(shell.state("ov-editor-note"), /待核验|未写入|输入已保留/);
    assert.equal(shell.$("ov-editor-fields").disabled, true); assert.equal(shell.$("ov-edit-title").value, "表面划伤");
  } finally { shell.dom.window.close(); }
});

test("里程碑：日期 + 依据成对写入（带包件 digest）；条款版本必须明确选择后才推算阶段到期", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    const pkg1 = shell.query("#ov-terms-list [data-ov-package='pkg1']");
    assert.ok(pkg1); assert.equal(pkg1.querySelector("select").value, ""); assert.match(pkg1.querySelector(".ov-terms-note").textContent, /没有默认最新版本/);
    assert.match(pkg1.querySelector(".ov-stage-table tbody").textContent, /请先明确选择条款版本/);
    assert.match(pkg1.querySelector("dl").textContent, /验收2026-03-01（缺依据）/);
    assert.ok(issue(shell, "evidence_missing:packages:pkg1:acceptance"));
    const termsSelect = pkg1.querySelector("select");
    assert.equal(termsSelect.dataset.ovTerms, "pkg1");
    assert.match(termsSelect.options[1].textContent, /标准条款 t1/);
    termsSelect.value = "standard_terms:t1"; termsSelect.dispatchEvent(new shell.dom.window.Event("change", { bubbles: true })); await shell.tick();
    assert.equal(termsSelect.value, "standard_terms:t1");
    assert.equal(pkg1.querySelectorAll(".ov-stage-table tbody tr").length, 5);
    assert.ok([...pkg1.querySelectorAll(".ov-stage-table tbody tr")].some(item => item.dataset.state !== ""), "阶段行带状态");
    assert.match(pkg1.querySelector("dl").textContent, /质保到期待确认/);
    // 记录验收依据
    assert.equal(shell.$("ov-milestone-fields").disabled, false);
    await shell.change("ov-ms-package", "pkg1"); await shell.change("ov-ms-kind", "acceptance"); await shell.change("ov-ms-date", "2026-03-01"); await shell.change("ov-ms-evidence", "验收单 AX-1");
    assert.equal(shell.hasDraft(), true);
    assert.equal(shell.$("ov-ms-save").type, "button");
    await shell.click(shell.$("ov-ms-save"));
    const operation = shell.pending.plan.operations[0];
    assert.equal(operation.entity, "packages"); assert.equal(operation.kind, "update"); assert.equal(operation.recordId, "pkg1"); assert.equal(operation.expectedDigest, "guard-pkg1");
    assert.equal(operation.values.acceptance_date, "2026-03-01"); assert.equal(operation.values.acceptance_evidence, "验收单 AX-1");
    await shell.apply();
    assert.equal(issue(shell, "evidence_missing:packages:pkg1:acceptance"), null, "补依据后提醒消失");
    assert.match(pkg1.querySelector("dl").textContent, /验收2026-03-01 · 验收单 AX-1/);
    assert.match(pkg1.querySelector("dl").textContent, /质保到期20\d\d-\d\d-\d\d/);
    assert.equal(shell.$("ov-ms-evidence").value, ""); assert.equal(shell.hasDraft(), false);
    // 清除错误日期：同时清依据
    await shell.change("ov-ms-package", "pkg1"); await shell.change("ov-ms-kind", "acceptance"); await shell.change("ov-ms-action", "clear");
    assert.equal(shell.$("ov-ms-date").disabled, true); assert.equal(shell.$("ov-ms-evidence").disabled, true);
    await shell.submit("ov-milestone-form");
    const clear = shell.pending.plan.operations[0].values;
    assert.equal(clear.acceptance_date, null); assert.equal(clear.acceptance_evidence, null);
    // 缺依据：首个错误聚焦
    await shell.apply();
    await shell.change("ov-ms-package", "pkg1"); await shell.change("ov-ms-kind", "audit"); await shell.change("ov-ms-date", "2026-04-01");
    const enter = new shell.dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    assert.equal(shell.$("ov-ms-date").dispatchEvent(enter), false);
    await shell.tick();
    assert.equal(shell.$("ov-ms-evidence").getAttribute("aria-invalid"), "true"); assert.equal(shell.doc.activeElement, shell.$("ov-ms-evidence"));
  } finally { shell.dom.window.close(); }
});

test("保函替代阶段始终标明“名义，不产生回款”（兼容已逾期 / 缺日期 / 约定无效）；跟进看板按已验证的筛选截至日判定，无效截至日保留上一次结果", async () => {
  const documented = base(); documented.packages[0].values.acceptance_evidence = "合成验收凭证";
  const shell = await mount(store(documented));
  try {
    await shell.open();
    const stageRow = (packageId, id) => shell.query(`#ov-terms-list [data-ov-package="${packageId}"] tr[data-stage="${id}"]`);
    const termsSelect = packageId => shell.query(`#ov-terms-list [data-ov-package="${packageId}"] select[data-ov-terms="${packageId}"]`);
    assert.equal(stageRow("pkg1", "s5"), null, "未选条款前不推算阶段");
    await shell.change(termsSelect("pkg1"), "standard_terms:t1");
    const nominal = /名义（保函替代，不产生回款）/;
    assert.equal(stageRow("pkg1", "s5").dataset.nominal, "true"); assert.equal(stageRow("pkg1", "s5").dataset.state, "名义（保函替代，不产生回款）");
    assert.match(stageRow("pkg1", "s5").textContent, /（名义，不计回款）/);
    assert.equal(stageRow("pkg1", "s3").dataset.nominal, "false"); assert.equal(stageRow("pkg1", "s3").dataset.state, "正常");
    // 看板用筛选截至日（2026-03-31）：验收阶段 2026-04-30 到期，尚未逾期
    assert.match(shell.state("ov-issues-state"), /截至日 2026-03-31/); assert.equal(issue(shell, "stage_due:standard_stages:s3"), null);
    await shell.change("ov-as-of", "2026-05-01");
    assert.equal(stageRow("pkg1", "s3").dataset.state, "已逾期"); assert.ok(issue(shell, "stage_due:standard_stages:s3"), "截至日越过到期日 → 阶段逾期提醒出现");
    assert.match(shell.state("ov-issues-state"), /截至日 2026-05-01/);
    assert.equal(stageRow("pkg1", "s5").dataset.state, "名义（保函替代，不产生回款）", "保函阶段未到期：仍只标名义");
    // 已逾期 + 名义：两者同时标明
    await shell.change("ov-as-of", "2027-04-29");
    assert.equal(stageRow("pkg1", "s5").dataset.nominal, "true"); assert.equal(stageRow("pkg1", "s5").dataset.state, "已逾期；名义（保函替代，不产生回款）");
    assert.match(stageRow("pkg1", "s5").textContent, /（名义，不计回款）/); assert.ok(issue(shell, "stage_due:standard_stages:s5"));
    // 无效截至日：标红聚焦，看板与阶段保留上一次计算结果
    await shell.change("ov-as-of", "");
    assert.equal(shell.$("ov-as-of").getAttribute("aria-invalid"), "true"); assert.equal(shell.doc.activeElement, shell.$("ov-as-of"));
    assert.equal(stageRow("pkg1", "s5").dataset.state, "已逾期；名义（保函替代，不产生回款）"); assert.ok(issue(shell, "stage_due:standard_stages:s5"));
    assert.match(shell.state("ov-metrics-state"), /筛选无效，显示上一次计算结果/);
  } finally { shell.dom.window.close(); }
  // 缺日期 + 名义：验收事实缺失 → 质保起算待确认，保函阶段仍标名义
  const pending = base(); pending.packages[0].values.acceptance_date = null;
  const missing = await mount(store(pending));
  try {
    await missing.open();
    await missing.change(missing.query("#ov-terms-list [data-ov-package='pkg1'] select[data-ov-terms='pkg1']"), "standard_terms:t1");
    const row = missing.query("#ov-terms-list [data-ov-package='pkg1'] tr[data-stage='s5']");
    assert.equal(row.dataset.nominal, "true"); assert.match(row.dataset.state, /^待确认：.+；名义（保函替代，不产生回款）$/); assert.doesNotMatch(row.dataset.state, /已逾期/);
    assert.match(row.textContent, /（名义，不计回款）/);
  } finally { missing.dom.window.close(); }
  // 约定无效 + 名义：pkg2 的条款质保起算规则非法（存储约定本身无效，未推算到期）
  const broken = base(); broken.standard_terms[1].values.warranty_start_rule = "bogus";
  const invalid = await mount(store(broken));
  try {
    await invalid.open();
    await invalid.change(invalid.query("#ov-terms-list [data-ov-package='pkg2'] select[data-ov-terms='pkg2']"), "standard_terms:t2");
    const row = invalid.query("#ov-terms-list [data-ov-package='pkg2'] tr[data-stage='c5']");
    assert.equal(row.dataset.nominal, "true"); assert.match(row.dataset.state, /^约定无效：质保起算规则非法；名义（保函替代，不产生回款）$/); assert.match(row.textContent, /（名义，不计回款）/);
  } finally { invalid.dom.window.close(); }
});

test("AC3 业务入口：提醒 / 指标提醒按来源实体映射到可办理页面并发出 locate；未接入回调时给出手动切换提示", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    const locateButton = (element) => { const button = element.querySelector("button[data-ov-action='locate']"); assert.ok(button, "缺少去办理按钮"); return button; };
    await shell.click(locateButton(issue(shell, "price_missing:delivery_lines:l_dlv1_1")));
    assert.deepEqual({ ...shell.located.entry }, { section: "delivery", reason: "已确认交付单 DLV-1 第 1 行单价未知（缺价）", entity: "delivery_lines", recordId: "l_dlv1_1", projectId: "proj1", packageId: "pkg1" });
    assert.equal(shell.located.origin, locateButton(issue(shell, "price_missing:delivery_lines:l_dlv1_1")));
    await shell.click(locateButton(issue(shell, "verification_pending:invoice_requests:r1")));
    assert.equal(shell.located.entry.section, "invoicing"); assert.equal(shell.located.entry.entity, "invoice_requests");
    await shell.click(locateButton(issue(shell, "evidence_missing:packages:pkg1:acceptance")));
    assert.equal(shell.located.entry.section, "projects"); assert.equal(shell.located.entry.recordId, "pkg1");
    // 计划页实体（商业义务 / 例外 / 列批次 / 额度 / 开票计划…）→ 物料计划，不再按分类回退到交付 / 开票
    await shell.click(locateButton(issue(shell, "price_missing:obligations:obl2")));
    assert.deepEqual({ section: shell.located.entry.section, entity: shell.located.entry.entity, recordId: shell.located.entry.recordId, projectId: shell.located.entry.projectId }, { section: "planning", entity: "obligations", recordId: "obl2", projectId: "proj2" });
    assert.match(shell.state("ov-feedback"), /已请求定位到「物料计划」/);
    // 指标提醒：按第一条来源记录定位；同类提醒按来源逐条列出（交付草稿 → 交付；开票申请草稿 → 开票）
    const unconfirmed = shell.queryAll("#ov-alerts li[data-alert='unconfirmed']");
    assert.equal(unconfirmed.length, 2);
    assert.equal(locateButton(unconfirmed[0]).dataset.ovSection, "delivery");
    await shell.click(locateButton(unconfirmed[0]));
    assert.equal(shell.located.entry.section, "delivery"); assert.equal(shell.located.entry.entity, "delivery_documents"); assert.equal(shell.located.entry.recordId, "d2");
    assert.match(shell.state("ov-feedback"), /已请求定位到「交付」/);
    await shell.click(locateButton(unconfirmed[1]));
    assert.equal(shell.located.entry.section, "invoicing"); assert.equal(shell.located.entry.recordId, "r1");
    await shell.click(unconfirmed[0].querySelector("button[data-ov-action='trace']"));
    assert.deepEqual(shell.queryAll("#ov-trace tbody tr").map(item => [item.dataset.entity, item.dataset.id, item.dataset.revision]), [["delivery_documents", "d2", "1"]]);
  } finally { shell.dom.window.close(); }
  // 开票计划（计划页编制）作为案件来源 → 物料计划入口
  const planned = await mount(store(withInvoicePlan()));
  try {
    await planned.open();
    await planned.click(planned.$("ov-case-new"));
    for (const [id, value] of [["ov-edit-category", "defect"], ["ov-edit-title", "开票计划待核对"], ["ov-edit-source-entity", "invoice_plan_items"], ["ov-edit-source", "ipl_1"], ["ov-edit-assignee", "合成经办丁"], ["ov-edit-due", "2026-05-01"]]) await planned.change(id, value);
    assert.equal(planned.$("ov-edit-project").value, "proj1"); assert.equal(planned.$("ov-edit-package").value, "pkg1");
    await planned.submit("ov-editor"); await planned.apply();
    const created = planned.query("#ov-case-list tr[data-status='open']");
    assert.ok(created, "案件已入表");
    await planned.click(created.querySelector("button[data-ov-action='locate']"));
    assert.deepEqual({ section: planned.located.entry.section, entity: planned.located.entry.entity, recordId: planned.located.entry.recordId, projectId: planned.located.entry.projectId }, { section: "planning", entity: "invoice_plan_items", recordId: "ipl_1", projectId: "proj1" });
  } finally { planned.dom.window.close(); }
  const bare = await mount(store(), { locate: false });
  try {
    await bare.open();
    const button = bare.query("#ov-issue-list button[data-ov-action='locate']");
    assert.equal(button.dataset.ovSection, "planning");
    await bare.click(button);
    assert.match(bare.state("ov-feedback"), /未接入页面定位回调（locate）：请手动切换到「物料计划」处理/);
  } finally { bare.dom.window.close(); }
});

test("扩展字段在全部授权结果中筛选，翻页不重读，换字段时清除上次分页", async () => {
  const host = store(), shell = await mount(host);
  try {
    await shell.open();
    const table = { collection: "projects", displayName: "合成项目" };
    host.options.describe = async request => request.collection
      ? { ...table, contract: "vibetable.plugin-data.v2", schemaRevision: "s1", fields: ["code", "name"].map(fieldId => ({ fieldId, displayName: fieldId, resultType: "text", readonly: true })) }
      : { contract: "vibetable.plugin-data.v2", tables: [table] };
    const samples = Array.from({ length: 171 }, (_, i) => ({ id: "p" + i, code: i === 170 ? "末行" : "其他" }));
    let calls = 0;
    host.options.pages = async cursor => {
      calls++;
      return { schemaRevision: "s1", dataRevision: 1, complete: true, nextCursor: cursor ? null : "next",
        totalRows: 171, filteredRows: 171, items: cursor ? samples.slice(100) : samples.slice(0, 100) };
    };
    await shell.click(shell.$("ov-ext-describe"));
    await shell.change("ov-ext-table", "projects");
    await shell.change("ov-ext-field", "code");
    await shell.click(shell.$("ov-ext-read"));
    assert.equal(shell.$("ov-ext-rows").childElementCount, 150);
    await shell.click(shell.query("#ov-ext-pages button:last-child"));
    assert.equal(shell.$("ov-ext-rows").childElementCount, 21);
    assert.equal(calls, 2, "只翻页不会再查询宿主");
    await shell.change("ov-ext-filter", JSON.stringify("末行"));
    assert.equal(calls, 4, "筛选时先按当前副本展示，随后核对来源版本");
    assert.equal(shell.$("ov-ext-pages").hidden, true);
    assert.deepEqual(shell.queryAll("#ov-ext-rows tr").map(row => row.dataset.id), ["p170"]);
    await shell.change("ov-ext-filter", "");
    assert.equal(calls, 6, "清空筛选也会刷新两页来源");
    assert.equal(shell.$("ov-ext-pages").hidden, false);
    await shell.change("ov-ext-field", "name");
    assert.equal(shell.$("ov-ext-pages").childElementCount, 0);
    assert.equal(shell.$("ov-ext-rows").childElementCount, 0);
    assert.equal(calls, 6, "新字段未经点击读取不会取值");
  } finally { shell.dom.window.close(); }
});

test("扩展字段：只列已绑定到模型的授权表；pages 游标释放；跨页版本须一致；未授权 / 不一致给出明确提示", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    const mappedTables = ["projects", "packages"].map(key => ({ collection: key, displayName: key }));
    host.options.describe = async request => request.collection
      ? { contract: "vibetable.plugin-data.v2", collection: request.collection, displayName: request.collection, schemaRevision: "schema-A", fields: [{ fieldId: "code", displayName: "编码", resultType: "text", readonly: false }, { fieldId: "note", displayName: "备注", resultType: "text", readonly: true }] }
      : { contract: "vibetable.plugin-data.v2", tables: [...mappedTables, { collection: "unbound_table", displayName: "未绑定表" }] };
    // options.pages(cursor) 返回单页；跨页由 SDK 式循环拼接
    host.options.pages = async (cursor, request) => cursor ? { items: [{ id: "proj3", [request.fields[1]]: "Z" }], nextCursor: null, filteredRows: 3, totalRows: 3, schemaRevision: "schema-A", dataRevision: 3, complete: true }
      : { items: [{ id: "proj1", [request.fields[1]]: "A" }, { id: "proj2", [request.fields[1]]: null }], nextCursor: "c1", filteredRows: 3, totalRows: 3, schemaRevision: "schema-A", dataRevision: 3, complete: true };
    await shell.click(shell.$("ov-ext-describe"));
    assert.deepEqual(Array.from(shell.$("ov-ext-table").options).map(option => option.value), ["", "projects", "packages"], "未绑定的授权表不在列表中");
    assert.equal(shell.$("ov-ext-picker").hidden, false); assert.match(shell.state("ov-ext-state"), /工作区可用表共 3 张，其中 2 张已绑定/);
    await shell.change("ov-ext-table", "projects");
    assert.deepEqual(host.described.at(-1), { accepts: ["vibetable.plugin-data.v2"], collection: "projects" });
    assert.deepEqual(Array.from(shell.$("ov-ext-field").options).map(option => option.value), ["", "code", "note"]);
    assert.equal(shell.$("ov-ext-field").dataset.schema, "schema-A");
    await shell.change("ov-ext-field", "code");
    await shell.click(shell.$("ov-ext-read"));
    assert.deepEqual(host.released, [], "完整读完（nextCursor=null）无需释放");
    assert.deepEqual(shell.queryAll("#ov-ext-rows tr").map(item => [item.dataset.id, item.children[1].textContent, item.children[1].dataset.state]), [["proj1", "A", "value"], ["proj2", "空值", "unknown"], ["proj3", "Z", "value"]]);
    assert.deepEqual(Array.from(shell.$("ov-ext-filter").options).map(option => option.value), ["", JSON.stringify("A"), JSON.stringify("Z"), JSON.stringify(null)]);
    assert.match(shell.state("ov-ext-caption"), /projects\.code：3 条（schema schema-A \/ data 3）/);
    const kept = shell.query("#ov-ext-rows tr");
    await shell.change("ov-ext-filter", JSON.stringify("A"));
    assert.equal(shell.queryAll("#ov-ext-rows tr").length, 1); assert.equal(shell.query("#ov-ext-rows tr"), kept, "收窄范围复用节点");
    // 跨页 data 版本变化 → 中止读取并释放未消费完的游标；complete=false → 提示刷新宿主数据
    host.options.pages = async (cursor, request) => cursor ? { items: [], nextCursor: null, filteredRows: 0, totalRows: 0, schemaRevision: "schema-A", dataRevision: 4, complete: true }
      : { items: [], nextCursor: "c1", filteredRows: 0, totalRows: 0, schemaRevision: "schema-A", dataRevision: 3, complete: true };
    await shell.click(shell.$("ov-ext-read"));
    assert.match(shell.state("ov-ext-state"), /读取期间来源已变化，请重新读取/); assert.deepEqual(host.released, [], "第二页已取回（nextCursor=null），没有未消费的游标");
    host.options.pages = async () => ({ items: [], nextCursor: "c9", filteredRows: 0, totalRows: 0, schemaRevision: "schema-A", dataRevision: 3, complete: false });
    await shell.click(shell.$("ov-ext-read"));
    assert.match(shell.state("ov-ext-state"), /complete=false/); assert.deepEqual(host.released, ["c9"], "中途停止读取时释放未消费完的游标");
    assert.equal(shell.$("ov-ext-wrap").hidden, false);
    await shell.click(shell.$("ov-case-new"));
    await shell.change("ov-edit-title", "尚未提交的跟进说明");
    const previousDescribe = host.options.describe;
    host.options.describe = async request => {
      const catalog = await previousDescribe(request);
      if (!catalog.fields) return catalog;
      return { ...catalog, schemaRevision: "schema-B", fields: catalog.fields.map(field =>
        field.fieldId === "note" ? { ...field, displayName: "客户备注" } : field) };
    };
    await shell.click(shell.$("ov-ext-describe"));
    await shell.change("ov-ext-table", "projects");
    assert.equal(shell.$("ov-ext-field").dataset.schema, "schema-B");
    assert.match(shell.query('#ov-ext-field option[value="note"]').textContent, /客户备注/);
    assert.equal(shell.$("ov-edit-title").value, "尚未提交的跟进说明");
    assert.equal(shell.hasDraft(), true);
  } finally { shell.dom.window.close(); }
});

async function extensionPicker(t) {
  const host = store();
  const shell = await mount(host);
  t.after(() => shell.dom.window.close());
  const fields = (collection, revision = collection) => ({
    collection, schemaRevision: revision,
    fields: ["code", "note"].map(fieldId => ({ fieldId, displayName: fieldId, resultType: "text", readonly: true })),
  });
  host.options.describe = async ({ collection }) => collection ? fields(collection)
    : { tables: ["projects", "packages"].map(table => ({ collection: table, displayName: table })) };
  await shell.click(shell.$("ov-ext-describe"));
  return { host, shell, fields };
}

test("扩展字段的空值和实际文字有独立选项与计数，零和 false 仍可读", async t => {
  const { host, shell } = await extensionPicker(t);
  const items = [
    { id: "blank", note: null }, { id: "literal", note: "（空）" }, { id: "literal2", note: "（空）" },
    { id: "marker", note: "空值" }, { id: "null-text", note: "null" }, { id: "zero", note: 0 }, { id: "false", note: false },
  ];
  host.options.pages = async () => ({ items, schemaRevision: "projects", dataRevision: 1, complete: true, nextCursor: null });
  await shell.change("ov-ext-table", "projects");
  await shell.change("ov-ext-field", "note");
  assert.match(shell.$("ov-ext-field").selectedOptions[0].textContent, /只读/);
  await shell.click(shell.$("ov-ext-read"));
  const option = label => [...shell.$("ov-ext-filter").options].find(item => item.textContent === label);
  const blank = option("空值（1）"), literal = option("「（空）」（2）");
  assert.ok(blank && literal, "空值和原始文字均有单独的计数");
  assert.notEqual(blank.value, literal.value);
  assert.notEqual(blank.value, option("「null」（1）").value);
  const cell = id => shell.query('#ov-ext-rows [data-id="' + id + '"] td:nth-child(2)');
  assert.equal(cell("blank").textContent, "空值");
  assert.equal(cell("blank").firstElementChild?.tagName, "EM");
  assert.equal(cell("marker").textContent, "空值");
  assert.equal(cell("marker").firstElementChild, null);
  assert.equal(cell("literal").textContent, "（空）");
  assert.equal(cell("zero").textContent, "0");
  assert.equal(cell("false").textContent, "false");
  const shown = () => shell.queryAll("#ov-ext-rows tr").map(row => row.dataset.id);
  await shell.change("ov-ext-filter", blank.value);
  assert.deepEqual(shown(), ["blank"]);
  await shell.change("ov-ext-filter", literal.value);
  assert.deepEqual(shown(), ["literal", "literal2"]);
  await shell.change("ov-ext-filter", "");
  assert.deepEqual(shown(), items.map(row => row.id));
});

test("扩展字段切表后再回到同一表，迟到的字段目录和错误均不覆盖最新选择", async t => {
  const { host, shell, fields } = await extensionPicker(t);
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const responses = [first.promise, second.promise, fields("projects", "current")];
  host.options.describe = () => responses.shift();
  for (const table of ["projects", "packages", "projects"]) await shell.change("ov-ext-table", table);
  await shell.change("ov-ext-field", "note");
  const state = shell.state("ov-ext-state");
  second.reject(new Error("旧表描述失败"));
  await shell.tick();
  assert.equal(shell.state("ov-ext-state"), state);
  first.resolve(fields("projects", "outdated"));
  await shell.tick();
  assert.equal(shell.$("ov-ext-field").dataset.schema, "current");
  assert.equal(shell.$("ov-ext-field").value, "note");
  assert.equal(shell.state("ov-ext-state"), state);
});

test("扩展字段切换后终止旧分页并释放其游标，同字段重复读取仅接受最后一次回应", async t => {
  const { host, shell } = await extensionPicker(t);
  const old = Promise.withResolvers(), retry = Promise.withResolvers();
  const page = (id, cursor = null) => ({
    schemaRevision: "projects", dataRevision: 1, complete: true, nextCursor: cursor,
    items: [{ id, code: id, note: id }],
  });
  const responses = [page("initial"), old.promise, retry.promise, page("current")];
  const requests = [];
  host.options.pages = async (cursor, request) => {
    requests.push([request.fields[1], cursor]);
    return cursor ? page("obsolete-next") : responses.shift();
  };
  await shell.change("ov-ext-table", "projects");
  await shell.change("ov-ext-field", "code");
  await shell.click(shell.$("ov-ext-read"));
  await shell.click(shell.$("ov-ext-read"));
  await shell.change("ov-ext-field", "note");
  assert.equal(shell.$("ov-ext-wrap").hidden, true);
  await shell.click(shell.$("ov-ext-read"));
  await shell.click(shell.$("ov-ext-read"));
  const state = shell.state("ov-ext-state");
  retry.reject(new Error("旧读取失败"));
  old.resolve(page("obsolete", "obsolete-cursor"));
  await shell.tick();
  assert.deepEqual(host.released, ["obsolete-cursor"]);
  assert.deepEqual(requests, [["code", null], ["code", null], ["note", null], ["note", null]]);
  assert.deepEqual(shell.queryAll("#ov-ext-rows tr").map(row => row.dataset.id), ["current"]);
  assert.equal(shell.state("ov-ext-state"), state);
});

test("扩展字段未选定时的读取不会打断字段目录，模型更换后旧目录不能恢复", async t => {
  const { host, shell, fields } = await extensionPicker(t);
  const description = Promise.withResolvers();
  host.options.describe = () => description.promise;
  await shell.change("ov-ext-table", "projects");
  await shell.click(shell.$("ov-ext-read"));
  description.resolve(fields("projects"));
  await shell.tick();
  assert.equal(shell.$("ov-ext-field").dataset.schema, "projects");

  const oldCatalog = Promise.withResolvers();
  host.options.describe = () => oldCatalog.promise;
  await shell.click(shell.$("ov-ext-describe"));
  shell.authority.model = { status: "pending", bindings: {} };
  shell.availability();
  oldCatalog.resolve({ tables: [{ collection: "projects", displayName: "旧项目" }] });
  await shell.tick();
  assert.equal(shell.$("ov-ext-picker").hidden, true);
  assert.equal(shell.$("ov-ext-field").dataset.schema, undefined);
  assert.equal(shell.state("ov-ext-state"), "");
});

test("扩展字段筛选在刷新失败时仍与选值一致，字段版本失效后必须重选表", async t => {
  const { host, shell } = await extensionPicker(t);
  const page = { schemaRevision: "projects", dataRevision: 1, complete: true, nextCursor: null,
    items: [{ id: "a", code: "A" }, { id: "z", code: "Z" }] };
  host.options.pages = async () => page;
  await shell.change("ov-ext-table", "projects");
  await shell.change("ov-ext-field", "code");
  await shell.click(shell.$("ov-ext-read"));
  await shell.change("ov-ext-filter", JSON.stringify("A"));
  const refresh = Promise.withResolvers();
  host.options.pages = () => refresh.promise;
  await shell.change("ov-ext-filter", JSON.stringify("Z"));
  const shown = () => shell.queryAll("#ov-ext-rows tr").map(row => row.dataset.id);
  assert.deepEqual(shown(), ["z"]);
  refresh.reject(new Error("当前读取失败"));
  await shell.tick();
  assert.deepEqual(shown(), ["z"]);
  assert.match(shell.state("ov-ext-state"), /当前读取失败/);

  host.options.pages = async () => ({ ...page, schemaRevision: "new-schema" });
  await shell.click(shell.$("ov-ext-read"));
  assert.match(shell.state("ov-ext-state"), /重新选择表/);
  assert.equal(shell.$("ov-ext-table").value, "");
  assert.equal(shell.$("ov-ext-field").dataset.schema, undefined);
  assert.equal(shell.$("ov-ext-filter-label").hidden, true);
  assert.deepEqual(shown(), []);
});

test("绑定已更换但界面尚未更新时，旧字段页直接退出并归还游标", async t => {
  const { host, shell } = await extensionPicker(t);
  const pending = Promise.withResolvers();
  const page = { schemaRevision: "projects", dataRevision: 1, complete: true, items: [{ id: "old", code: "old" }] };
  const cursors = [];
  host.options.pages = async cursor => {
    cursors.push(cursor);
    return cursor ? { ...page, nextCursor: null } : pending.promise;
  };
  await shell.change("ov-ext-table", "projects");
  await shell.change("ov-ext-field", "code");
  await shell.click(shell.$("ov-ext-read"));
  shell.authority.model = { ...shell.authority.model };
  pending.resolve({ ...page, nextCursor: "old-cursor" });
  await shell.tick();
  assert.deepEqual(cursors, [null]);
  assert.deepEqual(host.released, ["old-cursor"]);
  assert.equal(shell.$("ov-ext-wrap").hidden, true);
});

test("宿主直接拒绝失效游标时重新核对字段目录，只在同一版本保留旧结果", async t => {
  const { host, shell, fields } = await extensionPicker(t);
  const page = { schemaRevision: "projects", dataRevision: 1, complete: true,
    items: [{ id: "old", code: "A" }], nextCursor: null };
  host.options.pages = async () => page;
  await shell.change("ov-ext-table", "projects");
  await shell.change("ov-ext-field", "code");
  await shell.click(shell.$("ov-ext-read"));
  host.options.pages = async cursor => {
    if (cursor) throw Object.assign(new Error("游标版本已失效"), { code: "query.cursor_stale" });
    return { ...page, nextCursor: "cursor" };
  };
  let schema = "projects";
  host.options.describe = async () => fields("projects", schema);
  await shell.click(shell.$("ov-ext-read"));
  assert.match(shell.state("ov-ext-state"), /来源已变化.*重新读取/);
  assert.equal(shell.$("ov-ext-field").value, "code");
  assert.equal(shell.query("#ov-ext-rows tr").dataset.id, "old");

  schema = "updated";
  const recheck = Promise.withResolvers();
  host.options.describe = () => recheck.promise;
  const before = host.described.length;
  await shell.click(shell.$("ov-ext-read"));
  assert.equal(host.described.length, before + 1);
  shell.availability();
  assert.equal(shell.$("ov-ext-field").disabled, true);
  assert.equal(shell.$("ov-ext-filter").disabled, true);
  assert.equal(shell.$("ov-ext-read").disabled, true);
  assert.equal(shell.$("ov-ext-table").disabled, false);
  await shell.click(shell.$("ov-ext-read"));
  assert.equal(host.described.length, before + 1);
  recheck.resolve(fields("projects", schema));
  await shell.tick();
  assert.equal(shell.$("ov-ext-field").disabled, false);
  assert.match(shell.state("ov-ext-state"), /重新选择字段/);
  assert.equal(shell.$("ov-ext-field").dataset.schema, "updated");
  assert.equal(shell.$("ov-ext-field").value, "");
  assert.equal(shell.$("ov-ext-wrap").hidden, true);
  assert.equal(shell.query("#ov-ext-rows tr"), null);
});

test("读取前置条件：模型未完成 / 来源未完整绑定 / 读取期间版本变化 → 明确提示且不显示旧数据；来源数据无法计算 → 标记并保留上一次结果", async () => {
  const unbound = store();
  delete unbound.bindings.followup_cases;
  const first = await mount(unbound);
  try {
    assert.equal(await first.open(), true);
    assert.equal(first.$("ov-feedback").getAttribute("role"), "alert"); assert.match(first.state("ov-feedback"), /总览来源尚未完整绑定（异常跟进）/);
    assert.equal(first.snapshot(), null); assert.equal(first.$("ov-metrics").hidden, true); assert.equal(first.$("ov-refresh").disabled, false);
    first.authority.model.status = "pending";
    await first.click(first.$("ov-refresh"));
    assert.match(first.state("ov-feedback"), /请在设置完成模型配置后打开总览/);
    assert.equal(first.$("ov-refresh").disabled, true);
  } finally { first.dom.window.close(); }
  const host = store();
  const shell = await mount(host);
  try {
    host.options.mismatch.add("packages");
    await shell.open();
    assert.equal(shell.$("ov-feedback").getAttribute("role"), "alert"); assert.match(shell.state("ov-feedback"), /读取期间来源已变化/);
    assert.equal(shell.snapshot(), null); assert.equal(shell.state("ov-metrics-state"), "尚未读取");
    host.options.mismatch.clear();
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-1", "失败不计入读取编号");
    // 来源数据自身无法计算（开票事实枚举无效）：保留上一次结果并标明原因
    const before = shell.metric("delivery.plan", "件").querySelector(".ov-metric-number").textContent;
    host.records.invoice_requests[0].values.status = "bogus";
    host.options.revision.set("invoice_requests", 2);
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-1");
    assert.equal(shell.$("ov-milestone-fields").disabled, true);
    assert.match(shell.state("ov-metrics-state"), /来源数据无法计算：开票事实枚举无效：status/);
    assert.equal(shell.metric("delivery.plan", "件").querySelector(".ov-metric-number").textContent, before);
    assert.equal(shell.queryAll("#ov-metrics li").every(item => item.dataset.state === "stale"), true);
  } finally { shell.dom.window.close(); }
});

test("布局语义：只有 .table-scroll 可横向滚动（tabindex=0 / region / aria-label）；无内联样式、无 textarea；表格标题列 scope=col；默认期间 = 本月、截至日 = 今天", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    assert.equal(await shell.rawOpen(), true);
    const root = shell.$("overview");
    const regions = shell.queryAll("#overview [role='region']");
    assert.ok(regions.length >= 10);
    for (const region of regions) { assert.ok(region.classList.contains("table-scroll")); assert.equal(region.tabIndex, 0); assert.ok(region.getAttribute("aria-label")); }
    assert.equal(shell.queryAll("#overview [style]").length, 0, "不得有内联样式");
    assert.equal(shell.queryAll("#overview textarea").length, 0, "宿主样式只覆盖 button / input / select");
    assert.equal(shell.queryAll("#overview table thead th").filter(th => th.getAttribute("scope") !== "col").length, 0);
    assert.equal(shell.queryAll("#overview table").filter(table => !table.querySelector("caption")).length, 0, "每张表都有 caption");
    assert.equal(shell.queryAll("#overview details[data-ov-section]").length, 13);
    assert.equal(shell.query("#ov-sections").tagName, "DIV"); assert.equal(shell.$("ov-metrics").tagName, "UL"); assert.equal(shell.$("ov-alerts").tagName, "UL"); assert.equal(shell.$("ov-issue-list").tagName, "UL");
    assert.equal(shell.queryAll("#overview-band-rows, #overview-trace-rows").length, 0, "id 不得重复");
    // 默认期间 = 本月；截至日 = 今天
    const now = new Date(), pad = value => String(value).padStart(2, "0");
    assert.equal(shell.$("ov-as-of").value, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
    assert.equal(shell.$("ov-period-start").value, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`);
  } finally { shell.dom.window.close(); }
});


test("提交应用立即反馈，刷新失败保留旧快照和另一份草稿，重试只读取权威数据", async () => {
  const host = store();
  const shell = await mount(host);
  let resume;
  try {
    await shell.open();
    const before = shell.snapshot();
    await shell.change("ov-ms-package", "pkg1");
    await shell.change("ov-ms-evidence", "合成未提交依据");
    await shell.click(issue(shell, "verification_pending:invoice_requests:r1").querySelector("[data-ov-action='followup']"));
    await shell.change("ov-edit-assignee", "合成责任人");
    await shell.submit("ov-editor");
    const reads = host.reads.length;
    assert.equal(shell.appliedStatuses.length, 0, "预览不得提示已应用");
    const gate = Promise.withResolvers();
    resume = gate.resolve;
    // 先取版本：刷新的第一步就是 data.versions，它被中断时还没有读任何行
    host.options.beforeVersions = async () => { await gate.promise; throw new Error("合成版本读取中断"); };
    const apply = shell.apply();
    await shell.tick();
    assert.match(shell.state("ov-feedback"), /案件已保存。 正在刷新总览/);
    assert.equal(shell.appliedStatuses.at(-1)[1], "loading");
    assert.equal(shell.$("ov-editor").hidden, true);
    assert.equal(shell.hasDraft(), true);
    assert.equal(shell.$("ov-ms-package").value, "pkg1");
    assert.equal(shell.$("ov-ms-evidence").value, "合成未提交依据");
    assert.equal(shell.$("ov-case-new").disabled, true);
    assert.equal(shell.$("ov-ms-save").matches(":disabled"), true);
    assert.deepEqual(host.reads.slice(reads), [], "取版本被中断时尚未读行");
    assert.equal(shell.snapshot(), before);
    resume();
    await apply;
    assert.match(shell.state("ov-feedback"), /案件已保存。 总览刷新失败.*合成版本读取中断.*请重新读取/);
    assert.equal(shell.appliedStatuses.at(-1)[1], "error");
    assert.equal(shell.$("ov-metrics").dataset.state, "stale");
    assert.equal(shell.$("ov-case-new").disabled, true);
    assert.equal(shell.$("ov-refresh").disabled, false);
    assert.equal(shell.snapshot(), before);

    host.options.beforeVersions = null;
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.appliedStatuses.at(-1)[1], "info");
    assert.match(shell.state("ov-feedback"), /案件已保存。 总览已刷新/);
    assert.equal(shell.snapshot().revisions.followup_cases.dataRevision, 2);
    assert.equal(shell.$("ov-case-new").disabled, false);
    assert.equal(issue(shell, "verification_pending:invoice_requests:r1").dataset.followed, "true");
    assert.equal(host.records.followup_cases.length, 1);
    assert.equal(shell.hasDraft(), true);
    assert.equal(shell.$("ov-ms-package").value, "pkg1");
    assert.equal(shell.$("ov-ms-evidence").value, "合成未提交依据");
    // 重试只完整重读受本次保存影响的 followup_cases，其余来源版本未变只复用
    assert.deepEqual(host.reads.slice(reads), ["followup_cases"]);
    assert.match(shell.state("ov-read-details"), /read-2：完整读取 1 个来源，版本复用 \d+ 个，批量核验 2 次，逐表核验 0 次。/);
  } finally { resume?.(); shell.dom.window.close(); }
});

test("旧宿主 dataset 版本批次被通配权限拒绝时逐表核验（不降级为复用），读取期间其他来源变化拒绝混合快照", async () => {
  const host = store();
  host.options.legacy = true;
  const shell = await mount(host);
  try {
    host.options.beforeDataset = async tables => {
      if (tables.includes("projects")) throw Object.assign(new Error("通配权限"), { code: "plugin_read_denied" });
    };
    await shell.open();
    const before = shell.snapshot();
    assert.ok(before);
    assert.ok(host.probed.includes("projects"), "被拒批次退回逐表 query 核验");
    assert.equal(host.releasedDatasets.length, host.batches.length - 1);
    assert.match(shell.state("ov-read-details"), /版本复用 0 个，批量核验 \d+ 次，逐表核验 3 次。/);
    const beforeReads = host.reads.length, sources = Object.keys(before.revisions).length;
    host.options.revision.set("packages", 2);
    host.options.beforeDataset = async () => {
      if (host.reads.length > beforeReads) host.options.revision.set("projects", 2);
    };
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot(), before);
    // 旧宿主只有 id 探针，证明不了投影授权：一律完整合法读取；读取期间 projects 变化 → 拒绝混合快照
    assert.deepEqual(host.reads.slice(beforeReads).slice().sort(), [...new Set(host.reads)].sort());
    assert.equal(host.reads.length, beforeReads + sources);
    assert.match(shell.state("ov-feedback"), /读取期间来源已变化/);
    assert.equal(shell.$("ov-case-new").disabled, true);
  } finally { shell.dom.window.close(); }
});


const computedRevision = watermark => ({ definition: 3, watermark, ready: true, status: "ready" });

test("新宿主无变化刷新：恰好 1 次 data.versions，0 次读行、0 次 dataset、0 次逐表 query；统计为 0 完整读取 / 全部复用 / 1 批核验", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    assert.equal(await shell.open(), true);
    const reads = host.reads.length, calls = host.versionsCalls.length, sources = Object.keys(shell.snapshot().revisions).length;
    const before = shell.snapshot();
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-2", "无变化刷新也发布新的读取编号");
    assert.deepEqual(shell.snapshot().revisions, before.revisions);
    assert.equal(host.reads.length, reads, "0 次完整读取");
    assert.equal(host.versionsCalls.length, calls + 1, "恰好 1 次 data.versions");
    assert.equal(host.batches.length, 0, "0 次 dataset"); assert.equal(host.releasedDatasets.length, 0);
    assert.equal(host.probed.length, 0, "0 次逐表 query");
    assert.equal(shell.state("ov-read-details"), `read-2：完整读取 0 个来源，版本复用 ${sources} 个，批量核验 1 次，逐表核验 0 次。`);
    assert.deepEqual(shell.queryAll("#ov-revision-rows tr[data-entity='projects']").map(item => [item.dataset.schema, item.dataset.revision]), [["schema-projects", "1"]]);
    assert.match(shell.state("ov-feedback"), /第 2 次读取/);
  } finally { shell.dom.window.close(); }
});

// 固定放大场景：在基础夹具上追加 count 个包件（各带物料 / 义务 / 交付行 / 交付单据），只增加规模、不改业务形态。
function scaled(count) {
  const initial = base();
  for (let i = 3; i <= count; i++) {
    const project = i % 2 ? "proj1" : "proj2";
    initial.packages.push(row("pkg" + i, { code: "P" + i, name: "包件" + i, project, acceptance_date: null, acceptance_evidence: null, audit_date: null, audit_evidence: null, explicit_start_date: null, explicit_start_evidence: null, delivery_date: null }));
    initial.materials.push(row("mat" + i, { code: "M" + i, name: "物料" + i, unit: "件" }));
    initial.package_materials.push(row("pm" + i, { package: "pkg" + i, material: "mat" + i }));
    initial.obligations.push(row("obl" + i, { package: "pkg" + i, material: "mat" + i, quantity: "15", unit: "件", source_key: "S" + i }));
    initial.delivery_lines.push(line("dlv" + i, 1, "10", "10222", { package: "pkg" + i, project, material: "mat" + i }));
    initial.delivery_documents.push(row("dlv" + i, { phase: "delivery_confirmed", document_no: "DLV-" + i, date: "2026-02-10", agreement: "agr1", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: 0 }));
  }
  return initial;
}
// 总览根节点下的 DOM 变更记录（子树 / childList / characterData / attributes）：确定性信号，不用时间断言。
const observeOverview = shell => {
  const records = [];
  const observer = new shell.dom.window.MutationObserver(list => records.push(...list));
  observer.observe(shell.overviewHost, { subtree: true, childList: true, characterData: true, attributes: true });
  return { records, stop: () => observer.disconnect() };
};
// 变更记录涉及的最近带 id 的祖先；act 包装的忙碌态切换（按钮 / 表单的 disabled）是权限门禁本身的工作，不计入重算 / 重建比较。
const touchedIds = records => [...new Set(records.filter(record => !(record.type === "attributes" && record.attributeName === "disabled"))
  .map(record => (record.target.nodeType === 1 ? record.target.closest("[id]") : record.target.parentElement.closest("[id]"))?.id))].sort();

test("无变化快路径：来源行 / 版本逐实体同一引用且计算输入一致时不重算、不重建指标 / 提醒 / 案件 / 条款 / 分区节点；读取序号 / 时间 / 详情 / 版本文字推进；来源追踪与完整路径同一语义（刷新即失效）", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    assert.equal(await shell.open(), true);
    const before = shell.snapshot();
    const reads = host.reads.length, calls = host.versionsCalls.length;
    // 打开来源追踪、展开一张下钻表并聚焦其标题：刷新后展开态与焦点保持；追踪按完整路径语义失效（旧追踪对应旧读取序号）
    await shell.click(shell.metric("delivery.actual", "件").querySelector("button[data-ov-action='trace']"));
    assert.equal(shell.$("ov-trace").hidden, false); assert.ok(shell.queryAll("#ov-trace-rows tr").length > 0);
    const section = details(shell, "交付明细 · 按包件"); section.open = true; const heading = section.querySelector("summary"); heading.focus();
    const nodes = () => ({ metric: shell.metric("delivery.actual", "件"), band: shell.query("#ov-band-rows tr"), alert: shell.query("#ov-alerts li"), issue: issue(shell, "price_missing:obligations:obl2"),
      caseTable: shell.$("ov-case-table"), section, table: section.querySelector("table"), revision: shell.query("#ov-revision-rows tr"),
      metrics: shell.$("ov-metrics"), bands: shell.$("ov-band-rows"), alerts: shell.$("ov-alerts"), issues: shell.$("ov-issue-list"), sections: shell.$("ov-sections"), cases: shell.$("ov-case-list"), terms: shell.$("ov-terms-list"), revisions: shell.$("ov-revision-rows") });
    const prior = nodes();
    const observed = observeOverview(shell);
    await shell.click(shell.$("ov-refresh"));
    observed.stop();
    // 只改读取详情 / 版本文字 / 状态 / 元数据与追踪失效：指标、提醒、案件、条款、分区、版本证据表没有任何变更记录
    assert.deepEqual(touchedIds(observed.records), ["ov-feedback", "ov-metadata-list", "ov-metrics-state", "ov-read-details", "ov-trace", "ov-trace-rows", "ov-trace-title"]);
    assert.equal(host.reads.length, reads, "0 次完整读取"); assert.equal(host.versionsCalls.length, calls + 1, "恰好 1 次 data.versions");
    assert.equal(shell.snapshot().dataVersion, "read-2", "读取序号推进"); assert.ok(shell.snapshot().readAt > before.readAt, "读取时间推进");
    assert.deepEqual(shell.snapshot().revisions, before.revisions, "版本证据逐实体不变");
    assert.equal(shell.state("ov-read-details"), `read-2：完整读取 0 个来源，版本复用 ${Object.keys(before.revisions).length} 个，批量核验 1 次，逐表核验 0 次。`);
    assert.match(shell.state("ov-feedback"), /第 2 次读取/); assert.equal(shell.$("ov-feedback").getAttribute("role"), "status");
    assert.match(shell.state("ov-metrics-state"), /^读取 read-2（/); assert.match(shell.state("ov-metadata-list"), /read-2/);
    // 来源追踪：与完整路径同一语义——刷新成功即失效，不保留旧读取序号下的追踪
    assert.equal(shell.$("ov-trace").hidden, true); assert.equal(shell.state("ov-trace-title"), ""); assert.equal(shell.queryAll("#ov-trace-rows tr").length, 0);
    // 关键节点原地复用；展开态与焦点保持；按钮恢复；没有产生草稿 / 脏状态
    for (const [name, node] of Object.entries(prior)) assert.equal(nodes()[name], node, name + " 原地复用");
    assert.equal(section.open, true); assert.equal(shell.doc.activeElement, heading);
    assert.equal(shell.$("ov-refresh").disabled, false); assert.equal(shell.hasDraft(), false); assert.equal(shell.dirty, false);
    assert.match(shell.state("ov-scope-state"), /^范围内 \d+ 个项目/);
    // 切回总览再进入（已加载时 open 仍读取一次）：同样走快路径，序号继续推进
    const again = observeOverview(shell);
    await shell.click(shell.$("ov-refresh"));
    again.stop();
    assert.deepEqual(touchedIds(again.records), ["ov-feedback", "ov-metadata-list", "ov-metrics-state", "ov-read-details", "ov-trace"]);
    assert.equal(shell.snapshot().dataVersion, "read-3"); assert.equal(host.versionsCalls.length, calls + 2);
    for (const [name, node] of Object.entries(prior)) assert.equal(nodes()[name], node, name + " 再次原地复用");
  } finally { shell.dom.window.close(); }
});

test("切换项目和刷新绑定后，物料反查合同与包件使用当前范围，保留未变化的提醒文字", async () => {
  const host = store(scaled(60));
  const shell = await mount(host);
  try {
    await shell.open();
    const options = id => Array.from(shell.$(id).options, option => option.value).filter(Boolean);
    const key = "price_missing:obligations:obl2";
    assert.ok(issue(shell, "price_missing:delivery_lines:l_dlv1_1"));
    const title = issue(shell, key).querySelector("strong").firstChild;
    await shell.change("ov-project", "proj2");
    assert.equal(issue(shell, key).querySelector("strong").firstChild, title);
    assert.equal(issue(shell, "price_missing:delivery_lines:l_dlv1_1"), null);
    await shell.change("ov-search", "电缆");
    assert.deepEqual(options("ov-agreement"), ["agr1"]);
    assert.deepEqual(options("ov-package"), ["pkg2"]);
    host.records.package_agreement_bindings = host.records.package_agreement_bindings.filter(row => row.id !== "b2");
    host.options.revision.set("package_agreement_bindings", 2);
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().revisions.package_agreement_bindings.dataRevision, 2);
    assert.deepEqual(options("ov-agreement"), []);
    assert.deepEqual(options("ov-package"), ["pkg2"]);
    await shell.change("ov-search", "");
    await shell.change("ov-project", "");
    assert.ok(issue(shell, "price_missing:delivery_lines:l_dlv1_1"));
    assert.equal(shell.queryAll("#ov-issue-list li[data-case-key='price_missing:obligations:obl2']").length, 1);
  } finally { shell.dom.window.close(); }
});

test("固定场景直接开销对比（60 包件）：无变化刷新的 DOM 变更只有读取详情 / 版本文字 / 状态 / 元数据与追踪失效，版本变化的完整重算高两个数量级以上（计数断言；jsdom 计时仅作诊断，不代表宿主输入延迟）", async t => {
  const host = store(scaled(60));
  const shell = await mount(host);
  try {
    assert.equal(await shell.open(), true);
    assert.ok(shell.queryAll("#ov-alerts li").length > 100 && shell.queryAll("#ov-issue-list li").length > 50, "放大场景：提醒 / 提醒条数上百");
    const measure = async () => {
      const observed = observeOverview(shell);
      const started = performance.now(); await shell.load(); const elapsed = performance.now() - started;
      observed.stop();
      return { count: observed.records.length, elapsed, touched: touchedIds(observed.records) };
    };
    const fast = await measure();
    assert.ok(fast.count <= 8, `无变化刷新变更记录 ${fast.count} 条`);
    assert.deepEqual(fast.touched, ["ov-feedback", "ov-metadata-list", "ov-metrics-state", "ov-read-details", "ov-trace"]);
    assert.equal(shell.snapshot().dataVersion, "read-2");
    // 版本变、内容不变：必须重读该来源并完整重算（同一场景下直接开销的对照）
    host.options.revision.set("packages", 2);
    const slow = await measure();
    assert.ok(slow.count > fast.count * 100, `完整重算 ${slow.count} 条 vs 快路径 ${fast.count} 条`);
    assert.equal(shell.snapshot().dataVersion, "read-3"); assert.equal(shell.snapshot().revisions.packages.dataRevision, 2);
    assert.equal(shell.query("#ov-revision-rows tr[data-entity='packages']").dataset.revision, "2");
    assert.match(shell.state("ov-read-details"), /^read-3：完整读取 1 个来源，版本复用 \d+ 个/);
    // 稳定后回到快路径
    const settled = await measure();
    assert.equal(settled.count, fast.count); assert.equal(shell.snapshot().dataVersion, "read-4");
    t.diagnostic(`jsdom（非宿主，不代表输入延迟）：60 包件无变化刷新 ${fast.count} 条 DOM 变更 / ${fast.elapsed.toFixed(1)} ms；版本变化完整重算 ${slow.count} 条 / ${slow.elapsed.toFixed(1)} ms`);
  } finally { shell.dom.window.close(); }
});

test("上轮显示无效时不走快路径：读取失败后仍显示旧结果，重试成功即使来源未变也完整重算并恢复状态；筛选无效同样完整重算", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    assert.equal(await shell.open(), true);
    host.options.versionError = "plugin_transport_failed";
    await shell.click(shell.$("ov-refresh"));
    assert.match(shell.state("ov-feedback"), /合成版本读取失败 plugin_transport_failed/); assert.match(shell.state("ov-metrics-state"), /来源数据无法计算.*显示上一次计算结果/);
    assert.equal(shell.snapshot().dataVersion, "read-1", "失败不发布新快照");
    host.options.versionError = null;
    let observed = observeOverview(shell);
    await shell.click(shell.$("ov-refresh"));
    observed.stop();
    assert.ok(observed.records.length > 100, `来源未变但上轮显示无效：完整重算（${observed.records.length} 条）`);
    assert.equal(shell.snapshot().dataVersion, "read-2"); assert.match(shell.state("ov-metrics-state"), /^读取 read-2（/); assert.equal(shell.$("ov-refresh").disabled, false);
    // 筛选无效：上轮不是有效展示，刷新仍完整重算并提示修正，不拿旧结果冒充新版本
    await shell.change("ov-as-of", "2027-01-01");
    await shell.change("ov-as-of", "");
    assert.equal(shell.$("ov-as-of").getAttribute("aria-invalid"), "true");
    observed = observeOverview(shell);
    await shell.click(shell.$("ov-refresh"));
    observed.stop();
    assert.ok(observed.records.length > 100, `筛选无效：完整重算（${observed.records.length} 条）`);
    assert.match(shell.state("ov-metrics-state"), /筛选无效，显示上一次计算结果/); assert.equal(shell.snapshot().dataVersion, "read-3");
    await shell.change("ov-as-of", "2026-03-31");
    assert.match(shell.state("ov-metrics-state"), /^读取 read-3（/);
  } finally { shell.dom.window.close(); }
});

test("缓存绑定投影：字段换列映射（字段集合不变）、换绑定表、时钟周期或计算字段变化都重新读取，即使 schema / data 版本不变；稳定后恢复复用", async () => {
  const scenarios = [
    ["两列互换映射", host => { const { fields } = host.bindings.projects; [fields.name, fields.code] = [fields.code, fields.name]; }],
    ["换绑定表", host => { host.bindings.projects.tableId = "projects_v2"; }],
    ["时钟周期变化", host => host.options.vector.set("projects", { clockPeriod: "day:Asia/Shanghai:2026-04-01" })],
    ["计算字段水位变化", host => host.options.vector.set("projects", { computed: { "field-name": computedRevision("w2") } })],
  ];
  for (const [title, mutate] of scenarios) {
    const host = store();
    const shell = await mount(host);
    try {
      assert.equal(await shell.open(), true);
      const reads = host.reads.length, sources = Object.keys(shell.snapshot().revisions).length;
      mutate(host);
      await shell.click(shell.$("ov-refresh"));
      assert.deepEqual(host.reads.slice(reads), ["projects"], title + "：必须完整重读 projects");
      assert.equal(shell.snapshot().dataVersion, "read-2");
      assert.equal(shell.state("ov-read-details"), `read-2：完整读取 1 个来源，版本复用 ${sources - 1} 个，批量核验 2 次，逐表核验 0 次。`, title);
      assert.deepEqual(host.versionsCalls.at(-1).sources.find(source => source.collection === host.bindings.projects.tableId).fields,
        host.authority.projection("projects").fieldIds, title + "：核对请求携带新投影");
      await shell.click(shell.$("ov-refresh"));
      assert.equal(host.reads.length, reads + 1, title + "：投影稳定后不再重读");
      assert.equal(shell.snapshot().dataVersion, "read-3");
      assert.equal(shell.state("ov-read-details"), `read-3：完整读取 0 个来源，版本复用 ${sources} 个，批量核验 1 次，逐表核验 0 次。`, title);
    } finally { shell.dom.window.close(); }
  }
});

test("新读行与补读行都要求读行前、后完整向量一致：只有计算字段变化（schema / data 不变）也拒绝，不把旧行贴上新向量", async () => {
  // 1) 冷读期间计算字段水位变化（取版本 w1 → 读行 → 核对 w2）：读取失败，不发布快照
  const host = store();
  const shell = await mount(host);
  try {
    host.options.vector.set("projects", { computed: { "field-name": computedRevision("w1") } });
    host.options.beforeVersions = call => { if (call === 2) host.options.vector.set("projects", { computed: { "field-name": computedRevision("w2") } }); };
    await shell.open();
    assert.match(shell.state("ov-feedback"), /读取期间来源已变化/);
    assert.equal(shell.snapshot(), null);
    assert.ok(host.reads.length >= 35, "读行完成后才核对");
    assert.equal(host.versionsCalls.length, 2);
  } finally { shell.dom.window.close(); }
  // 2) 复用行在核对时发现计算字段变化 → 补读；补读期间再变化 → 拒绝混合快照；不再变化 → 发布带新向量的快照
  for (const [title, third] of [["补读期间不再变化", false], ["补读期间再次变化", true]]) {
    const host = store();
    const shell = await mount(host);
    try {
      host.options.vector.set("projects", { computed: { "field-name": computedRevision("w1") } });
      assert.equal(await shell.open(), true);
      const before = shell.snapshot(), reads = host.reads.length, sources = Object.keys(before.revisions).length;
      host.options.revision.set("packages", 2);
      // 第 3 次 = 取版本（packages 变化）；第 4 次 = 读 packages 后核对（projects 计算字段变化 → 补读）；第 5 次 = 补读后核对
      host.options.beforeVersions = call => {
        if (call === 4) host.options.vector.set("projects", { computed: { "field-name": computedRevision("w2") } });
        if (call === 5 && third) host.options.vector.set("projects", { computed: { "field-name": computedRevision("w3") } });
      };
      await shell.click(shell.$("ov-refresh"));
      assert.deepEqual(host.reads.slice(reads), ["packages", "projects"], title);
      assert.equal(host.versionsCalls.length, 5, title);
      if (!third) {
        assert.equal(shell.snapshot().dataVersion, "read-2");
        assert.equal(shell.snapshot().revisions.packages.dataRevision, 2);
        assert.equal(shell.state("ov-read-details"), `read-2：完整读取 2 个来源，版本复用 ${sources - 2} 个，批量核验 3 次，逐表核验 0 次。`);
      } else {
        assert.equal(shell.snapshot(), before, title + "：保留上一次快照");
        assert.match(shell.state("ov-feedback"), /读取期间来源已变化/);
        assert.equal(shell.$("ov-metrics").dataset.state, "stale");
      }
    } finally { shell.dom.window.close(); }
  }
});

test("data.versions 撤权 / 回复不完整 / 其它失败：不降级到 dataset 或逐表 query；撤权清空快照，其它失败不发布新快照并标明失败", async () => {
  const denied = store();
  const shell = await mount(denied);
  try {
    assert.equal(await shell.open(), true);
    const reads = denied.reads.length;
    denied.options.deny.add("projects");
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot(), null, "撤权后不发布旧快照");
    assert.equal(shell.state("ov-read-details"), ""); assert.match(shell.state("ov-metrics-state"), /^尚未读取/);
    assert.equal(denied.reads.length, reads, "不读行");
    assert.equal(denied.batches.length, 0, "不降级到 dataset"); assert.equal(denied.probed.length, 0, "不降级到逐表 query");
    assert.match(shell.state("ov-feedback"), /合成撤权/);
  } finally { shell.dom.window.close(); }
  for (const [title, mutate, pattern] of [
    ["回复缺少来源", host => host.options.omitVersions.add("projects"), /宿主未返回完整的来源版本：projects/],
    ["传输失败", host => { host.options.versionError = "plugin_transport_failed"; }, /合成版本读取失败 plugin_transport_failed/],
  ]) {
    const host = store();
    const shell = await mount(host);
    try {
      assert.equal(await shell.open(), true);
      const before = shell.snapshot(), reads = host.reads.length, calls = host.versionsCalls.length;
      mutate(host);
      await shell.click(shell.$("ov-refresh"));
      assert.equal(shell.snapshot(), before, title + "：不发布新快照");
      assert.match(shell.state("ov-feedback"), pattern);
      assert.equal(shell.$("ov-metrics").dataset.state, "stale");
      assert.equal(host.reads.length, reads, title + "：失败不读行");
      assert.equal(host.versionsCalls.length, calls + 1);
      assert.equal(host.batches.length, 0, title + "：不降级到 dataset"); assert.equal(host.probed.length, 0, title + "：不降级到逐表 query");
    } finally { shell.dom.window.close(); }
  }
});

test("#590 快照宿主：首开 1 次 snapshot.open（不先问版本、不逐表读、不建 dataset）续读到完并释放；无变化刷新恰好 1 次 data.versions、0 次快照；保存后刷新只快照受影响来源再核对", async () => {
  const host = store(); host.options.snapshot = true;
  const shell = await mount(host);
  try {
    assert.equal(await shell.open(), true);
    const sources = Object.keys(shell.snapshot().revisions).length, rows = Object.values(host.records).reduce((sum, items) => sum + items.length, 0);
    assert.ok(sources >= 35);
    assert.equal(host.opens.length, 1, "首开只打开一个快照");
    assert.equal(host.versionsCalls.length, 0, "首开不问 data.versions");
    assert.equal(host.reads.length, 0, "不走逐表 rows()"); assert.equal(host.probed.length, 0); assert.equal(host.batches.length, 0); assert.equal(host.releasedDatasets.length, 0);
    assert.equal(host.snapshotReads.length, 1, "一次快照读完全部来源"); assert.equal(host.snapshotReads[0].length, sources, "同一实体只读一次");
    assert.deepEqual(host.opens[0].sources.map(source => source.query.collection).sort(), [...new Set(host.snapshotReads[0])].sort());
    for (const source of host.opens[0].sources) assert.deepEqual(source.query.fields, host.authority.projection(source.query.collection).fieldIds, "投影与行读取同源");
    assert.ok(host.snapshotBatches.length >= Math.ceil(rows / 200), "按 200 行 / 批续读到完");
    assert.equal(host.snapshotBatches.reduce((sum, batch) => sum + batch.rows, 0), rows, "续读覆盖全部行");
    assert.equal(host.snapshotBatches[0].next, null, "首批从头开始");
    assert.equal(host.snapshotBatches.at(-1).next, null, "最后一批续读位置为 null");
    for (const batch of host.snapshotBatches.slice(1)) assert.equal(batch.snapshotId, host.snapshotBatches[0].snapshotId, "续读同一快照");
    assert.deepEqual(host.releases, [host.snapshotBatches[0].snapshotId], "读完释放句柄");
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 ${sources} 个来源，版本复用 0 个，批量核验 1 次，逐表核验 0 次。`);
    assert.deepEqual(shell.queryAll("#ov-revision-rows tr[data-entity='projects']").map(item => [item.dataset.schema, item.dataset.revision]), [["schema-projects", "1"]]);
    assert.equal(shell.snapshot().revisions.projects.dataRevision, 1);
    // 无变化刷新：恰好 1 次 data.versions，0 次快照、0 次读行
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-2");
    assert.equal(host.versionsCalls.length, 1); assert.equal(host.opens.length, 1); assert.equal(host.reads.length, 0);
    assert.equal(shell.state("ov-read-details"), `read-2：完整读取 0 个来源，版本复用 ${sources} 个，批量核验 1 次，逐表核验 0 次。`);
    // 保存后刷新：探针 → 快照只读受影响来源 → 释放 → 核对（探针 + 打开 + 核对 = 3 次）
    host.options.revision.set("projects", 2);
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-3"); assert.equal(shell.snapshot().revisions.projects.dataRevision, 2);
    assert.deepEqual(shell.queryAll("#ov-revision-rows tr[data-entity='projects']").map(item => [item.dataset.schema, item.dataset.revision]), [["schema-projects", "2"]]);
    assert.equal(host.opens.length, 2); assert.deepEqual(host.opens[1].sources.map(source => source.query.collection), ["projects"], "只快照受影响来源");
    assert.deepEqual(host.snapshotReads.at(-1), ["projects"]);
    assert.equal(host.versionsCalls.length, 3, "探针 + 核对两次 data.versions");
    assert.deepEqual(host.versionsCalls.at(-1).sources.map(source => source.collection).sort(), [...new Set(host.snapshotReads[0])].sort(), "核对覆盖全部来源");
    assert.equal(host.releases.length, 2, "每个快照都释放");
    assert.equal(host.reads.length, 0); assert.equal(host.probed.length, 0); assert.equal(host.batches.length, 0);
    assert.equal(shell.state("ov-read-details"), `read-3：完整读取 1 个来源，版本复用 ${sources - 1} 个，批量核验 3 次，逐表核验 0 次。`);
  } finally { shell.dom.window.close(); }
});

test("快照撤权 / 超限 / 续读或释放阶段失败 / 回复缺来源版本：不降级到 data.versions、dataset 或逐表 query（续读 / 释放阶段的 plugin_api_unsupported 也不降级）；撤权清空快照，其它失败保留旧快照并标明失败，句柄已释放", async () => {
  const denied = store(); denied.options.snapshot = true; denied.options.snapshotError = "plugin_read_denied";
  const shell = await mount(denied);
  try {
    assert.equal(await shell.open(), true);
    assert.equal(shell.snapshot(), null, "撤权后不发布快照");
    assert.equal(shell.state("ov-read-details"), ""); assert.match(shell.state("ov-metrics-state"), /^尚未读取/);
    assert.equal(denied.opens.length, 1); assert.equal(denied.versionsCalls.length, 0, "不退回 data.versions");
    assert.equal(denied.reads.length, 0, "不读行"); assert.equal(denied.batches.length, 0); assert.equal(denied.probed.length, 0);
    assert.match(shell.state("ov-feedback"), /合成快照打开失败 plugin_read_denied/);
  } finally { shell.dom.window.close(); }
  for (const [title, mutate, pattern, releases] of [
    ["超过快照上限", host => { host.options.snapshotError = "plugin_snapshot_limit"; }, /plugin_snapshot_limit/, 1],
    ["传输失败", host => { host.options.snapshotError = "plugin_transport_failed"; }, /plugin_transport_failed/, 1],
    ["续读失败", host => { host.options.batchError = "plugin_snapshot_stale"; }, /plugin_snapshot_stale/, 2],
    ["续读阶段明确不支持", host => { host.options.batchError = "plugin_api_unsupported"; }, /合成快照续读失败 plugin_api_unsupported/, 2],
    ["释放阶段明确不支持", host => { host.options.releaseError = "plugin_api_unsupported"; }, /合成快照释放失败 plugin_api_unsupported/, 2],
    ["回复缺少来源版本", host => { host.options.omitSnapshotVersions.add("projects"); }, /宿主未返回完整的来源版本：projects/, 2],
  ]) {
    const host = store(); host.options.snapshot = true;
    const shell = await mount(host);
    try {
      assert.equal(await shell.open(), true);
      const before = shell.snapshot();
      assert.equal(host.releases.length, 1);
      host.options.revision.set("projects", 2); mutate(host);
      await shell.click(shell.$("ov-refresh"));
      assert.equal(shell.snapshot(), before, title + "：不发布新快照");
      assert.match(shell.state("ov-feedback"), pattern);
      assert.equal(shell.$("ov-metrics").dataset.state, "stale");
      assert.equal(host.versionsCalls.length, 1, title + "：只问到探针，不退回 data.versions 核对");
      assert.equal(host.opens.length, 2, title + "：失败不重试快照");
      assert.equal(host.releases.length, releases, title + "：打开的句柄都已释放");
      assert.equal(host.reads.length, 0, title + "：不读行");
      assert.equal(host.batches.length, 0, title + "：不降级到 dataset"); assert.equal(host.probed.length, 0, title + "：不降级到逐表 query");
    } finally { shell.dom.window.close(); }
  }
});

test("快照宿主对 snapshot.open 明确回 plugin_api_unsupported：该次读取改为逐表读取并核对版本（data.versions 探针 → 逐表读 → data.versions 批核对），结果一致", async () => {
  const host = store(); host.options.snapshot = true; host.options.snapshotError = "plugin_api_unsupported";
  const shell = await mount(host);
  try {
    assert.equal(await shell.open(), true);
    const reads = host.reads.length, sources = Object.keys(shell.snapshot().revisions).length;
    assert.ok(reads >= 35, "退回后逐表完整读取");
    assert.equal(host.opens.length, 1, "只尝试一次快照"); assert.equal(host.releases.length, 0);
    assert.equal(host.versionsCalls.length, 2, "退回后：取版本 + 核对");
    assert.equal(host.batches.length, 0, "有 data.versions 就不建 dataset");
    assert.equal(shell.state("ov-read-details"), `read-1：完整读取 ${sources} 个来源，版本复用 0 个，批量核验 3 次，逐表核验 0 次。`);
    assert.deepEqual(shell.queryAll("#ov-revision-rows tr[data-entity='projects']").map(item => [item.dataset.schema, item.dataset.revision]), [["schema-projects", "1"]]);
    // 同一 Authority 会话记住“明确不支持”：之后的刷新不再尝试快照（即使合成宿主此后不再拒绝），改为逐表读取并核对版本
    assert.equal(host.authority.snapshotSupported, false);
    host.options.snapshotError = null;
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-2");
    assert.equal(host.opens.length, 1, "无变化刷新不再尝试快照"); assert.equal(host.versionsCalls.length, 3); assert.equal(host.reads.length, reads);
    assert.equal(shell.state("ov-read-details"), `read-2：完整读取 0 个来源，版本复用 ${sources} 个，批量核验 1 次，逐表核验 0 次。`);
    host.options.revision.set("projects", 2);
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot().dataVersion, "read-3"); assert.equal(shell.snapshot().revisions.projects.dataRevision, 2);
    assert.equal(host.opens.length, 1, "保存后刷新也不再尝试快照");
    assert.equal(host.versionsCalls.length, 5, "取版本 + 核对两次 data.versions");
    assert.deepEqual(host.reads.slice(reads), ["projects"], "只逐表重读受影响来源");
    assert.equal(shell.state("ov-read-details"), `read-3：完整读取 1 个来源，版本复用 ${sources - 1} 个，批量核验 2 次，逐表核验 0 次。`);
  } finally { shell.dom.window.close(); }
});

test("旧宿主 / 旧 SDK：只在 plugin_api_unsupported 或没有 data.versions 时走既有读法——完整合法读取、不复用、dataset 逐批核对且全部释放", async () => {
  for (const [title, setup] of [["plugin_api_unsupported", host => { host.options.unsupported = true; }], ["旧 SDK 没有 data.versions", host => { host.options.legacy = true; }]]) {
    const host = store(); setup(host);
    const shell = await mount(host);
    try {
      assert.equal(await shell.open(), true);
      const reads = host.reads.length, sources = Object.keys(shell.snapshot().revisions).length;
      assert.ok(reads >= 35);
      const batches = Math.ceil(sources / 3);
      assert.equal(host.batches.length, batches, title);
      assert.deepEqual(host.releasedDatasets, host.batches, title + "：每个 dataset 都释放");
      assert.equal(shell.state("ov-read-details"), `read-1：完整读取 ${sources} 个来源，版本复用 0 个，批量核验 ${batches} 次，逐表核验 0 次。`);
      await shell.click(shell.$("ov-refresh"));
      assert.equal(shell.snapshot().dataVersion, "read-2");
      assert.equal(host.reads.length, reads * 2, title + "：旧宿主证明不了投影授权，不复用，完整合法读取");
      assert.equal(host.batches.length, batches * 2);
      assert.equal(shell.state("ov-read-details"), `read-2：完整读取 ${sources} 个来源，版本复用 0 个，批量核验 ${batches} 次，逐表核验 0 次。`);
      assert.equal(host.versionsCalls.length, host.options.legacy ? 0 : 2, title + "：每次读取先问一次 data.versions，明确被拒后才退回 dataset，该次读取内不再重复问");
    } finally { shell.dom.window.close(); }
  }
});

test("entityProjection（Authority.projection / rows 共用的唯一来源）：同一授权表、同一逻辑字段 → 字段 ID 映射（含 id、跳过文件字段）；缺绑定报同一错误", () => {
  const model = { status: "completed", bindings: Object.fromEntries(modelEntities.map(item =>
    [item.key, { tableId: item.key, fields: Object.fromEntries(item.fields.map(field => [field.key, "field-" + field.key])) }])) };
  const declared = MODEL_DECLARATION.entities.find(entity => entity.key === "projects").fields.map(field => field.key);
  const projection = entityProjection(model, "projects");
  assert.equal(projection.collection, "projects");
  assert.deepEqual(projection.fieldIds, ["id", ...declared.map(key => "field-" + key)], "请求字段 = id + 非文件字段 ID");
  assert.deepEqual(projection.fields, Object.fromEntries([["id", "id"], ...declared.map(key => [key, "field-" + key])]), "逻辑字段 → canonical 映射");
  assert.ok(Object.isFrozen(projection) && Object.isFrozen(projection.fields) && Object.isFrozen(projection.fieldIds));
  // 唯一的文件字段不进入投影；每个实体都满足 data.versions 单来源至多 64 个字段
  for (const entity of modelEntities) assert.ok(entityProjection(model, entity.key).fieldIds.length <= 64, entity.key);
  assert.ok(!entityProjection(model, "report_editions").fieldIds.includes("field-archive_file"));
  delete model.bindings.projects.fields.name;
  assert.throws(() => entityProjection(model, "projects"), /缺少字段绑定：projects\.name/);
  assert.throws(() => entityProjection(model, "nope"), /缺少实体绑定：nope/);
  model.status = "pending";
  assert.throws(() => entityProjection(model, "projects"), /模型未完整绑定/);
});

test("无效筛选下接收新快照，旧投影暂停追溯和下钻，修复后只展示新版本的来源", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    const metric = shell.metric("delivery.actual", "件");
    const metricTrace = metric.querySelector("[data-ov-action='trace']");
    const drill = metric.querySelector("[data-ov-action='drill']");
    const drilldown = details(shell, "交付明细 · 按包件");
    const followup = issue(shell, "price_missing:delivery_lines:l_dlv1_1");
    const issueTrace = followup.querySelector("[data-ov-action='source']");
    const issueLocate = followup.querySelector("[data-ov-action='locate']");
    const drillTrace = () => drilldown.querySelector("[data-ov-action='trace-row']");
    const guard = () => shell.query("#ov-trace-rows tr[data-id='l_ins_1']")?.dataset;
    await shell.click(metricTrace);
    assert.deepEqual([guard().digest, guard().revision], ["guard-l_ins_1", "1"]);
    await shell.change("ov-as-of", "");
    host.records.delivery_lines.find(row => row.id === "l_ins_1").digest = "host-guard-revision-2";
    host.options.revision.set("delivery_lines", 2);
    await shell.click(shell.$("ov-refresh"));

    assert.equal(shell.snapshot().revisions.delivery_lines.dataRevision, 2);
    assert.equal(shell.$("ov-as-of").value, "");
    assert.equal(metric.dataset.state, "stale");
    assert.equal(shell.$("ov-trace").hidden, true);
    assert.equal(shell.$("ov-trace-rows").children.length, 0);
    assert.equal(shell.$("ov-revision-rows").children.length, 0);
    assert.equal(shell.doc.activeElement, shell.$("ov-as-of"));
    for (const action of [metricTrace, drill, drillTrace(), issueTrace, issueLocate]) {
      assert.equal(action.disabled, true);
      await shell.click(action);
    }
    assert.equal(shell.$("ov-trace").hidden, true);
    assert.equal(drilldown.open, false);
    assert.equal(shell.located, null);

    await shell.change("ov-as-of", "2026-03-31");
    for (const action of [metricTrace, drill, drillTrace(), issueTrace, issueLocate]) assert.equal(action.disabled, false);
    assert.equal(shell.query("#ov-revision-rows tr[data-entity='delivery_lines']").dataset.revision, "2");
    await shell.click(metricTrace);
    assert.deepEqual([guard().digest, guard().revision], ["host-guard-revision-2", "2"]);
  } finally { shell.dom.window.close(); }
});

test("保存案件后失效里程碑包件仍随草稿保留，缺案件映射同步通知设置", async () => {
  const host = store();
  const shell = await mount(host);
  try {
    await shell.open();
    await shell.change("ov-project", "proj1");
    for (const [id, value] of [["ov-ms-package", "pkg1"], ["ov-ms-kind", "acceptance"], ["ov-ms-date", "2026-03-15"], ["ov-ms-evidence", "合成验收草稿"]]) await shell.change(id, value);
    await shell.click(issue(shell, "price_missing:delivery_lines:l_dlv1_1").querySelector("[data-ov-action='followup']"));
    await shell.change("ov-edit-assignee", "合成责任人");
    await shell.submit("ov-editor");
    host.options.omitNewIds = true;
    host.options.beforeVersions = async () => {
      host.options.beforeVersions = null;
      host.records.packages[0].values.project = "proj2";
      host.options.revision.set("packages", 2);
    };
    await shell.apply();
    assert.match(shell.appliedStatuses.at(-1)[0], /保存已应用.*回执缺少新记录映射/);
    assert.equal(shell.appliedStatuses.at(-1)[1], "error");
    assert.match(shell.state("ov-feedback"), /回执缺少新记录映射/);
    const milestone = shell.$("ov-ms-package");
    assert.equal(milestone.value, "pkg1");
    assert.match(milestone.selectedOptions[0].textContent, /不在当前范围/);

    await shell.click(shell.$("ov-refresh"));
    assert.equal(milestone.value, "pkg1");
    assert.equal(shell.$("ov-ms-date").value, "2026-03-15");
    assert.equal(shell.$("ov-ms-evidence").value, "合成验收草稿");
    assert.equal(shell.hasDraft(), true);
    await shell.submit("ov-milestone-form");
    assert.equal(shell.pending, null);
    assert.match(shell.state("ov-feedback"), /原选包件已不在当前范围，请重新选择/);
    assert.equal(milestone.getAttribute("aria-invalid"), "true");
  } finally { shell.dom.window.close(); }
});

test("预算选中后撤权或切回全部，不保留旧选项和详情", async t => {
  const data = base();
  data.budget_profiles = [row("bp1", { state: "frozen", version_key: "k1", label: "合成旧预算", revision: 1,
    basis: "deliveryForecast", tax_basis: "exclusive", currency: "CNY", display_unit: "major", month: "2026-01", cutoff: "2026-01-31" })];
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  await shell.change("ov-budget", "bp1");
  assert.match(shell.state("ov-budget-detail"), /合成旧预算/);
  host.options.deny.add("projects");
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.$("ov-metrics").childElementCount, 0);
  assert.equal(shell.$("ov-budget").value, "");
  assert.doesNotMatch(shell.state("ov-budget"), /合成旧预算/);
  assert.equal(shell.state("ov-budget-detail"), "");
  host.records.budget_profiles[0].values.label = "合成新预算";
  host.options.deny.clear();
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.$("ov-budget").value, "");
  await shell.change("ov-budget", "bp1");
  assert.match(shell.state("ov-budget-detail"), /合成新预算/);
  await shell.change("ov-budget", "");
  assert.equal(shell.state("ov-budget-detail"), "");
  await shell.change("ov-budget", "bp1");
  const previous = shell.state("ov-metrics");
  await shell.change("ov-period-start", "");
  await shell.change("ov-budget", "");
  assert.equal(shell.state("ov-budget-detail"), "");
  assert.equal(shell.$("ov-budget-detail").hidden, true);
  assert.match(shell.state("ov-feedback"), /开始日期.*当前显示上一次计算结果/);
  assert.equal(shell.state("ov-metrics"), previous);
  assert.equal(shell.pending, null);
});

test("里程碑撤权保留输入，旧追踪与迟到读取不能在重新授权后复活", async t => {
  const host = store(), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  const trace = shell.query('#ov-metrics [data-metric="delivery.actual"] button[data-ov-action="trace"]:enabled');
  assert.ok(trace);
  await shell.change("ov-ms-package", "pkg1");
  await shell.change("ov-ms-kind", "audit");
  await shell.change("ov-ms-date", "2026-02-01");
  await shell.change("ov-ms-evidence", "合成里程碑凭据");
  const wait = Promise.withResolvers(), started = Promise.withResolvers();
  host.options.beforeVersions = () => { started.resolve(); return wait.promise; };
  const delayed = shell.load();
  await started.promise;
  host.options.beforeVersions = null;
  host.options.deny.add("projects");
  await shell.load();
  host.options.deny.clear();
  wait.resolve(); await delayed;
  assert.equal(shell.snapshot(), null);
  assert.equal(shell.$("ov-ms-package").value, "");
  assert.equal(shell.$("ov-ms-package").options.length, 1);
  assert.equal(shell.$("ov-ms-evidence").value, "合成里程碑凭据");
  await shell.load();
  trace.click();
  assert.equal(shell.$("ov-trace").hidden, true);
  await shell.submit("ov-milestone-form");
  assert.equal(shell.pending, null);
  assert.equal(shell.dirty, true);
  assert.equal(shell.$("ov-ms-date").value, "2026-02-01");
});

for (const kind of ["里程碑", "手工案件"]) {
  test(`过期确认不能放弃总览${kind}输入，重读后须重新确认`, async t => {
    const host = store(), shell = await mount(host, { deferConfirmation: true });
    t.after(() => shell.dom.window.close());
    await shell.open();
    const milestone = kind === "里程碑";
    const discard = shell.$(milestone ? "ov-ms-discard" : "ov-edit-discard");
    const field = milestone ? "ov-ms-evidence" : "ov-edit-title";
    if (milestone) {
      await shell.change("ov-ms-package", "pkg1");
      await shell.change("ov-ms-kind", "audit");
      await shell.change("ov-ms-date", "2026-02-01");
    } else await shell.click(shell.$("ov-case-new"));
    await shell.change(field, "手工验收依据");
    await shell.click(discard);
    const [old] = shell.confirmations[0];
    host.options.deny.add("projects");
    await shell.load();
    assert.equal(shell.snapshot(), null);
    host.options.deny.clear();
    await shell.load();
    assert.ok(shell.snapshot());
    assert.equal(await old(), false);
    assert.equal(shell.$(field).value, "手工验收依据");
    if (milestone) assert.equal(shell.$("ov-ms-date").value, "2026-02-01");
    assert.equal(shell.dirty, true);
    await shell.click(discard);
    assert.equal(await shell.confirmations[1][0](), true);
    assert.equal(shell.$(field).value, "");
    assert.equal(shell.dirty, false);
    assert.equal(shell.pending, null);
  });
}

test("回填选项案件严重度只保留手选值，重新授权不恢复旧案件依据", async t => {
  for (const manual of [true, false]) {
    const data = withAgreementIssues();
    data.followup_cases.find(item => item.id === "case_r4").values.severity = "blocking";
    const host = store(data), shell = await mount(host);
    t.after(() => shell.dom.window.close());
    await shell.open();
    await shell.click(caseRow(shell, "case_r4").querySelector('button[data-ov-action="progress"]'));
    const severity = shell.$("ov-edit-severity");
    assert.equal(severity.value, "blocking");
    if (manual) await shell.change("ov-edit-severity", "info");
    await shell.change("ov-edit-title", "手工跟进记录");
    host.options.deny.add("projects");
    await shell.load();
    assert.equal(severity.value, manual ? "info" : "");
    host.options.deny.clear(); await shell.load();
    assert.equal(severity.value, manual ? "info" : "");
    assert.equal(shell.$("ov-edit-title").value, "手工跟进记录");
    assert.equal(shell.$("ov-edit-save").disabled, true);
    assert.equal(shell.pending, null);
  }
});

test("条款复盘在截至日和包件往返时保留原始日期、所选版本、案件和里程碑草稿", async () => {
  const data = base();
  data.agreements[0].values.sign_date = "2026-12-01";
  data.package_agreement_bindings[0].values.bound_date = "2027-01-15";
  Object.assign(data.packages[0].values, { acceptance_date: "2027-02-02", acceptance_evidence: "合成验收单" });
  for (const stage of data.standard_stages.filter(row => row.values.terms === "t1")) stage.values.due_days = "5";
  data.followup_cases.push(row("case1", {
    case_key: "stage_due:standard_stages:s1", category: "stage_due", severity: "blocking", status: "in_progress",
    project: "proj1", package: "pkg1", title: "已登记合成预付款案件", assignee: "合成经办人",
    due_date: "2027-01-22", source_entity: "standard_stages", source_id: "s1", opened_date: "2027-01-15",
  }));
  const host = store(data), shell = await mount(host);
  try {
    await shell.open();
    const article = () => shell.query("[data-ov-package='pkg1']");
    const choose = () => article().querySelector("select[data-ov-terms='pkg1']");
    const stage = id => article().querySelector("tr[data-stage='" + id + "']");
    const dueDate = id => stage(id).cells[4].textContent;
    const fact = label => [...article().querySelectorAll("dt")].find(node => node.textContent === label)?.nextElementSibling.textContent;
    const before = () => {
      assert.equal(choose().value, "standard_terms:t1");
      assert.match(stage("s1").dataset.state, /绑定日期 2027-01-15 晚于截至日/);
      assert.match(stage("s3").dataset.state, /验收日期 2027-02-02 晚于截至日/);
      assert.match(fact("签订"), /2026-12-01.*绑定日期 2027-01-15 晚于截至日/);
      assert.match(fact("验收"), /2027-02-02.*晚于截至日.*合成验收单/);
      assert.equal(fact("质保起算"), "—");
      assert.match(fact("质保到期"), /待确认.*验收日期.*晚于截至日/);
      assert.doesNotMatch(fact("质保到期"), /2028-02-02/);
      assert.equal(issue(shell, "stage_due:standard_stages:s1"), null);
      assert.match(issue(shell, "stage_pending:standard_stages:s5").textContent, /验收日期.*晚于截至日/);
      assert.equal(caseRow(shell, "case1").dataset.status, "in_progress");
    };
    await shell.change("ov-as-of", "2026-12-20");
    await shell.change("ov-package", "pkg1");
    await shell.change(choose(), "standard_terms:t1");
    before();

    await shell.change("ov-ms-package", "pkg1");
    await shell.change("ov-ms-kind", "audit");
    await shell.change("ov-ms-date", "2027-02-03");
    await shell.change("ov-ms-evidence", "未提交合成审计依据");
    assert.equal(shell.dirty, true);
    const snapshot = shell.snapshot(), reads = host.reads.length;

    await shell.change("ov-as-of", "2027-01-15");
    assert.equal(dueDate("s1"), "2026-12-06");
    assert.equal(issue(shell, "stage_due:standard_stages:s1").dataset.followed, "true");
    assert.equal(issue(shell, "stage_due:standard_stages:s1").querySelector("[data-ov-action='followup']").disabled, true);
    assert.match(stage("s3").dataset.state, /晚于截至日/);
    await shell.change("ov-as-of", "2027-02-02");
    assert.equal(dueDate("s3"), "2027-02-07");
    assert.equal(fact("质保起算"), "2027-02-02");
    assert.equal(fact("质保到期"), "2028-02-02");
    assert.equal(dueDate("s5"), "2028-02-07");
    assert.match(stage("s5").dataset.state, /名义（保函替代，不产生回款）/);
    assert.equal(issue(shell, "stage_pending:standard_stages:s5"), null);
    assert.equal(issue(shell, "stage_due:standard_stages:s3"), null);

    await shell.change("ov-package", "pkg2");
    assert.equal(article(), null);
    await shell.change("ov-as-of", "2026-12-20");
    await shell.change("ov-package", "pkg1");
    before();
    assert.equal(shell.$("ov-ms-date").value, "2027-02-03");
    assert.equal(shell.$("ov-ms-evidence").value, "未提交合成审计依据");
    assert.equal(shell.dirty, true);
    assert.equal(shell.pending, null);
    assert.equal(shell.snapshot(), snapshot);
    assert.equal(host.reads.length, reads);
    assert.deepEqual(host.records.followup_cases, data.followup_cases);
    assert.deepEqual(host.records.packages, data.packages);
    assert.deepEqual(host.records.standard_terms, data.standard_terms);
  } finally { shell.dom.window.close(); }
});

test("交付截至日复盘中交付事实、两阶段、质保和提醒同步往返", async () => {
  const data = base();
  Object.assign(data.standard_terms[0].values, { warranty_start_rule: "delivery", warranty_duration_value: "6" });
  const host = store(data), shell = await mount(host);
  try {
    await shell.open();
    await shell.change("ov-package", "pkg1");
    const article = shell.query("[data-ov-package='pkg1']");
    await shell.change(article.querySelector("select[data-ov-terms]"), "standard_terms:t1");
    const stage = id => article.querySelector("tr[data-stage='" + id + "']");
    const fact = label => [...article.querySelectorAll("dt")].find(node => node.textContent === label).nextElementSibling.textContent;
    const pending = id => issue(shell, "stage_pending:standard_stages:" + id);
    const reason = /已确认交付单 DLV-1 日期晚于截至日 2026-02-09/;
    const before = () => {
      assert.match(fact("真实交付"), reason);
      assert.match(fact("质保到期"), reason);
      for (const id of ["s2", "s5"]) {
        assert.match(stage(id).dataset.state, reason);
        assert.equal(stage(id).cells[4].textContent, "—");
        assert.match(pending(id).textContent, reason);
      }
    };

    await shell.change("ov-as-of", "2026-02-09");
    before();
    await shell.change("ov-as-of", "2026-02-10");
    assert.match(fact("真实交付"), /^2026-02-10/);
    assert.equal(fact("质保起算"), "2026-02-10");
    assert.equal(fact("质保到期"), "2026-08-10");
    assert.equal(stage("s2").cells[4].textContent, "2026-03-12");
    assert.equal(stage("s5").cells[4].textContent, "2026-08-10");
    for (const id of ["s2", "s5"]) assert.equal(pending(id), null);
    await shell.change("ov-as-of", "2026-02-09");
    before();
    assert.equal(shell.pending, null);
  } finally { shell.dom.window.close(); }
});

test("条款依据合同冲突时总览保留选择、原始日期和案件，往返无跨合同逾期", async () => {
  const data = base();
  data.agreements[0].values.sign_date = "2026-12-01";
  data.agreements.push(row("agr2", { code: "D", sign_date: "2027-02-02", currency: "CNY" }));
  data.package_agreement_bindings[0].values.bound_date = "2027-01-15";
  data.standard_terms[0].values.basis_reference = "agr2";
  data.standard_stages[0].values.due_days = "5";
  data.followup_cases.push(row("case1", {
    case_key: "stage_due:standard_stages:s1", category: "stage_due", severity: "blocking", status: "in_progress",
    project: "proj1", package: "pkg1", title: "原有合成跟进案件", assignee: "合成经办人",
    due_date: "2027-01-22", source_entity: "standard_stages", source_id: "s1", opened_date: "2027-01-15",
  }));
  const host = store(data), shell = await mount(host);
  try {
    await shell.open();
    await shell.change("ov-as-of", "2026-12-20");
    await shell.change("ov-package", "pkg1");
    const article = () => shell.query("[data-ov-package='pkg1']");
    const choice = () => article().querySelector("select[data-ov-terms]");
    const stage = () => article().querySelector("tr[data-stage='s1']");
    const signing = () => [...article().querySelectorAll("dt")].find(node => node.textContent === "签订").nextElementSibling.textContent;
    const pending = () => issue(shell, "stage_pending:standard_stages:s1");
    await shell.change(choice(), "standard_terms:t1");
    assert.match(stage().dataset.state, /绑定日期.*晚于截至日/);
    const snapshot = shell.snapshot(), reads = host.reads.length;
    const conflict = /依据合同 D 与包件绑定合同 C 不一致/;
    for (const date of ["2027-01-15", "2027-02-02"]) {
      await shell.change("ov-as-of", date);
      assert.match(stage().dataset.state, conflict);
      assert.match(stage().dataset.state, /依据合同原签订日期 2027-02-02/);
      assert.equal(stage().cells[4].textContent, "—");
      assert.match(stage().cells[5].textContent, /60\.00/);
      assert.match(signing(), /2026-12-01/);
      assert.match(pending().textContent, conflict);
      assert.equal(issue(shell, "stage_due:standard_stages:s1"), null);
      assert.equal(caseRow(shell, "case1").dataset.status, "in_progress");
    }
    await shell.change("ov-package", "pkg2");
    await shell.change("ov-as-of", "2026-12-20");
    await shell.change("ov-package", "pkg1");
    assert.equal(choice().value, "standard_terms:t1");
    assert.match(stage().dataset.state, /绑定日期.*晚于截至日/);
    assert.match(signing(), /2026-12-01/);
    assert.equal(issue(shell, "stage_due:standard_stages:s1"), null);
    assert.equal(shell.pending, null);
    assert.equal(shell.snapshot(), snapshot);
    assert.equal(host.reads.length, reads);
    assert.deepEqual(host.records.followup_cases, data.followup_cases);
    assert.deepEqual(host.records.standard_terms, data.standard_terms);
  } finally { shell.dom.window.close(); }
});

test("待确认提醒可开案：总览显示完整未来交付单号并为两阶段各保存一案", async () => {
  const data = base();
  Object.assign(data.standard_terms[0].values, { warranty_start_rule: "delivery", warranty_duration_value: "6" });
  const numbers = Array.from({ length: 10 }, (_, i) => "DLV-20260210-" + String(i + 1).padStart(4, "0"));
  data.delivery_documents = data.delivery_documents.filter(item => item.id !== "dlv1");
  data.delivery_lines = data.delivery_lines.filter(item => item.values.document !== "dlv1");
  data.delivery_documents.push(...numbers.map((number, i) => document("future" + i, "delivery_confirmed", number, "2026-02-10")));
  data.delivery_lines.push(...numbers.map((_, i) => line("future" + i, 1, "1", null)));
  const host = store(data), shell = await mount(host);
  try {
    await shell.open();
    await shell.change("ov-as-of", "2026-02-09");
    await shell.change("ov-package", "pkg1");
    await shell.change(shell.query("[data-ov-package='pkg1'] select[data-ov-terms]"), "standard_terms:t1");
    const keys = ["s2", "s5"].map(id => "stage_pending:standard_stages:" + id);
    for (const key of keys) {
      const item = issue(shell, key);
      assert.match(item.querySelector("strong").textContent, /日期晚于截至日 2026-02-09/);
      await shell.click(item.querySelector("[data-ov-action='followup']"));
      await shell.change("ov-edit-assignee", "合成经办人");
      await shell.submit("ov-editor");
      assert.ok(shell.pending, "派生标题须能通过正式跟进预览校验");
      const [operation] = shell.pending.plan.operations;
      assert.equal(operation.values.case_key, key);
      assert.equal(operation.values.title, item.querySelector("strong").textContent);
      const detail = item.querySelector(".ov-issue-detail").textContent;
      for (const number of numbers) assert.ok(detail.includes(number));
      await shell.apply();
      assert.equal(issue(shell, key).dataset.followed, "true");
      assert.ok(issue(shell, key).querySelector("[data-ov-action='followup']").disabled);
    }
    assert.deepEqual(host.records.followup_cases.map(item => item.values.case_key), keys);
  } finally { shell.dom.window.close(); }
});

test("直接确认物料的双向追溯、日期切换与撤权均使用同一份授权快照", async t => {
  const host = store(quantityFixture()), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  assert.equal(shell.snapshot()?.dataVersion, "read-1", shell.state("ov-feedback"));
  const reads = host.reads.length;
  await shell.change("ov-package", "pkg1");
  await shell.change("ov-material", "mat1");
  await shell.change("ov-period-start", "2026-03-01");
  assert.equal(shell.metric("invoice.pendingQuantity", "件").querySelector(".ov-metric-number").textContent, "0");
  await shell.click(shell.query("#ov-quantity > summary"));
  const tr = () => shell.query('#ov-quantity-rows tr[data-package="pkg1"][data-material="mat1"]');
  const values = () => ["delivery", "invoice", "difference", "direction", "unit"].map(key => tr().querySelector('[data-quantity="' + key + '"]').textContent);
  assert.deepEqual(values(), ["3", "1", "2", "交付多", "件"]);
  await shell.change("ov-as-of", "2026-02-09");
  assert.deepEqual(values(), ["0", "0", "0", "相等", "件"]);
  await shell.change("ov-as-of", "2026-02-10");
  await shell.change("ov-quantity-search", "dlv-1");
  assert.deepEqual(values(), ["3", "1", "2", "交付多", "件"]);
  await shell.click(tr().querySelector("button"));
  const buttons = shell.queryAll("#ov-quantity-lines [data-document-id]");
  assert.deepEqual(buttons.map(button => button.dataset.documentId), ["dlv1", "bill"]);
  for (const button of buttons) {
    await shell.click(button);
    assert.equal(shell.located.entry.document.id, button.dataset.documentId);
    assert.equal(shell.canLocateDocument(shell.located.entry.document, button), true);
  }
  await shell.click(shell.query('#ov-quantity-lines [data-side="invoice"] [data-ov-action="source"]'));
  for (const id of ["share", "rs", "face", "bill", "rl1", "r1"]) assert.equal(shell.query('#ov-trace-rows [data-id="' + id + '"]').dataset.revision, "1");
  assert.equal(host.reads.length, reads);
  host.options.deny.add("invoice_allocations");
  await shell.click(shell.$("ov-refresh"));
  for (const id of ["ov-quantity-rows", "ov-quantity-lines", "ov-trace-rows"]) assert.equal(shell.state(id), "");
  assert.equal(shell.canLocateDocument(shell.located.entry.document, buttons[1]), false);
  assert.equal(shell.pending, null);
});

test("其他统计因业务日期缺失拒绝时，只读核对保留本次授权的来源与已知小计", async t => {
  const host = store(quantityFixture()), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  const original = shell.snapshot();
  await shell.click(shell.query("#ov-quantity > summary"));
  host.records.actual_invoices[0].values.date = null;
  host.records.delivery_lines[2].values.quantity = "4";
  host.records.delivery_sources[1].values.quantity = "4";
  for (const entity of ["actual_invoices", "delivery_lines", "delivery_sources"]) host.options.revision.set(entity, 2);
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.snapshot(), original);
  assert.match(shell.state("ov-metrics-state"), /来源数据无法计算/);
  assert.match(shell.state("ov-quantity-state"), /其他统计未通过校验/);
  const value = key => shell.query('#ov-quantity-rows [data-quantity="' + key + '"]').textContent;
  assert.deepEqual(["delivery", "invoice", "difference", "direction"].map(value), ["4", "未知", "未知", "待核对"]);
  assert.match(shell.state("ov-quantity-rows"), /日期缺失/);
  await shell.click(shell.query("#ov-quantity-rows button"));
  const trace = () => shell.query('#ov-quantity-lines [data-side="invoice"] [data-ov-action="source"]');
  await shell.click(trace());
  assert.equal(shell.query('#ov-trace-rows [data-id="bill"]').dataset.revision, "2");
  const old = trace();
  host.options.deny.add("actual_invoices");
  await shell.click(shell.$("ov-refresh"));
  await shell.click(old);
  assert.equal(shell.state("ov-quantity-rows"), "");
  assert.equal(shell.state("ov-quantity-lines"), "");
  assert.equal(shell.state("ov-trace-rows"), "");
  assert.equal(shell.snapshot(), null);
});

test("组与来源独立分页，查询可达末页，窄屏标签与键盘回焦保留原行", async t => {
  const data = scaled(156);
  for (let n = 2; n <= 153; n++) {
    const id = "another" + n;
    data.delivery_documents.push(document(id, "delivery_confirmed", "SPLIT-" + n, "2026-02-10"));
    data.delivery_lines.push(line(id, 1, "0.001", null));
  }
  const host = store(data), shell = await mount(host, { period: false });
  t.after(() => shell.dom.window.close());
  shell.$("ov-as-of").value = "2026-03-01";
  await shell.open();
  const reads = host.reads.length;
  await shell.click(shell.query("#ov-quantity > summary"));
  const page = shell.$("ov-quantity-pages");
  assert.match(page.textContent, /1–150/);
  await shell.click(page.querySelector("button:last-child"));
  assert.match(page.textContent, /151–/);
  assert.equal(shell.doc.activeElement, page.querySelector("button"));
  await shell.change("ov-quantity-search", "物料156");
  assert.equal(shell.queryAll("#ov-quantity-rows tr").length, 1);
  assert.equal(shell.query("#ov-quantity-rows tr").dataset.package, "pkg156");
  await shell.change("ov-quantity-search", "split-153");
  const entry = shell.query("#ov-quantity-rows button");
  assert.equal(shell.query('#ov-quantity-rows [data-quantity="delivery"]').textContent, "5.152");
  await shell.click(entry);
  assert.equal(shell.doc.activeElement, shell.$("ov-quantity-title"));
  assert.match(shell.state("ov-quantity-line-pages"), /151–153/);
  const last = shell.query('#ov-quantity-lines button[data-document-id="another153"]');
  for (const region of shell.queryAll("#ov-quantity .table-scroll")) {
    assert.equal(region.tabIndex, 0);
    const headers = Array.from(region.querySelectorAll("th"), th => th.textContent);
    assert.deepEqual(Array.from(region.querySelectorAll("tbody tr:first-child td"), td => td.dataset.label), headers);
  }
  await shell.click(last);
  assert.equal(shell.located.entry.document.id, "another153");
  await shell.click(shell.query("#ov-quantity-line-pages button"));
  assert.equal(shell.canLocateDocument(shell.located.entry.document, last), false);
  await shell.click(shell.$("ov-quantity-back"));
  assert.equal(shell.doc.activeElement, entry);
  assert.equal(host.reads.length, reads);
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.query("#ov-quantity-rows button"), entry);
  assert.equal(shell.pending, null);
});

test("首审 F1 F3 首次拒算仍按本次快照筛选包件与物料，追溯孤立交付行，撤权清空候选", async t => {
  const data = quantityFixture();
  data.delivery_lines[2].values.document = "missing";
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  assert.equal(shell.snapshot(), null);
  assert.ok(shell.$("ov-milestone-fields").disabled);
  await shell.change("ov-as-of", "2026-03-31");
  const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
  await shell.click(shell.query("#ov-quantity > summary"));
  await expanded;
  assert.match(shell.state("ov-quantity-state"), /其他统计未通过校验/);
  const reads = host.reads.length;
  await shell.change("ov-search", "配件");
  assert.deepEqual(Array.from(shell.$("ov-package").options, option => option.value), ["", "pkg1"]);
  await shell.change("ov-search", "");
  for (const [id, value] of [["project", "proj1"], ["agreement", "agr1"], ["package", "pkg1"], ["material", "mat1"]])
    await shell.change("ov-" + id, value);
  const values = key => shell.queryAll('#ov-quantity-rows [data-quantity="' + key + '"]').map(cell => cell.textContent);
  assert.ok(values("invoice").includes("1"));
  assert.ok(values("difference").every(text => text === "未知"));
  const orphan = shell.queryAll("#ov-quantity-rows tr").find(row => row.textContent.includes("原单"));
  assert.ok(orphan);
  await shell.click(orphan.querySelector("button"));
  const line = shell.query('#ov-quantity-lines [data-id="l_dlv1_1"]');
  assert.ok(line);
  assert.equal(line.querySelector("[data-document-id]"), null);
  const trace = line.querySelector('[data-ov-action="source"]');
  await shell.click(trace);
  assert.equal(shell.query('#ov-trace-rows [data-id="l_dlv1_1"]').dataset.revision, "1");
  assert.ok(shell.query('#ov-trace-rows [data-id="ds"]'));
  assert.equal(host.reads.length, reads);
  host.options.deny.add("delivery_lines");
  await shell.click(shell.$("ov-refresh"));
  await shell.click(trace);
  assert.equal(shell.state("ov-trace-rows"), "");
  assert.equal(shell.state("ov-quantity-rows"), "");
  assert.equal(shell.$("ov-package").options.length, 1);
  assert.equal(shell.$("ov-material").options.length, 1);
  assert.equal(shell.pending, null);
});

test("首审 F3 冷读拒算后再读中断，清除本次核对候选和追踪，不显示旧原行", async t => {
  const data = quantityFixture();
  data.invoice_request_sources[0].values.obligation = null;
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  await shell.change("ov-as-of", "2026-03-31");
  await shell.change("ov-package", "pkg1");
  const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
  await shell.click(shell.query("#ov-quantity > summary"));
  await expanded;
  await shell.click(shell.query("#ov-quantity-rows button"));
  const trace = shell.query('#ov-quantity-lines [data-side="invoice"] [data-ov-action="source"]');
  await shell.click(trace);
  assert.ok(shell.query('#ov-trace-rows [data-id="rs"]'));
  host.options.versionError = "plugin_transport_failed";
  await shell.click(shell.$("ov-refresh"));
  await shell.click(trace);
  assert.match(shell.state("ov-feedback"), /plugin_transport_failed/);
  assert.equal(shell.$("ov-package").options.length, 1);
  assert.equal(shell.state("ov-trace-rows"), "");
  assert.equal(shell.state("ov-quantity-rows"), "");
  assert.equal(shell.snapshot(), null);
});

test("首审 F2 F3 归属缺依据的最新读入独立于上次统计，修复后恢复", async t => {
  const host = store(quantityFixture()), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  await shell.click(shell.query("#ov-quantity > summary"));
  const original = shell.snapshot();
  host.records.packages[0].values.name = "新版包件";
  host.records.invoice_request_sources[0].values.obligation = null;
  host.options.revision.set("packages", 2);
  host.options.revision.set("invoice_request_sources", 2);
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.snapshot(), original);
  assert.match(shell.state("ov-package"), /新版包件/);
  await shell.change("ov-package", "pkg1");
  await shell.change("ov-material", "mat1");
  assert.match(shell.state("ov-quantity-rows"), /待核对.*义务/);
  await shell.click(shell.query("#ov-quantity-rows button"));
  await shell.click(shell.query('#ov-quantity-lines [data-side="invoice"] [data-ov-action="source"]'));
  assert.equal(shell.query('#ov-trace-rows [data-id="rs"]').dataset.revision, "2");
  assert.equal(shell.query('#ov-trace-rows [data-id="pkg1"]').dataset.revision, "2");
  host.records.invoice_request_sources[0].values.obligation = "obl1";
  host.options.revision.set("invoice_request_sources", 3);
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.$("ov-package").value, "pkg1");
  assert.equal(shell.query('#ov-quantity-rows [data-quantity="difference"]').textContent, "2");
  assert.equal(shell.state("ov-trace-rows"), "");
  assert.equal(shell.pending, null);
});

for (const [problem, change, code, reason] of [
  ["金额型来源承接数量", data => {
    Object.assign(data.invoice_request_lines[0].values, { basis: "amount", quantity: "0" });
    data.invoice_request_sources[0].values.quantity = "0";
  }, "share_quantity_zero_required", /金额型申请/],
  ["申请方向与蓝票冲突", data => { data.invoice_requests[0].values.direction = "red"; }, "red_request_source", /申请方向/],
]) {
  test("F4 首开拒算时保留原行和交付小计，冲突实票不参与相减 · " + problem, async t => {
    const data = quantityFixture();
    change(data);
    assert.throws(() => invoiceFactsFromRows(data), { code });
    if (code === "share_quantity_zero_required") assert.doesNotThrow(() => invoiceFactsFromRows({ ...data, invoice_allocations: [] }));
    const host = store(data), shell = await mount(host);
    t.after(() => shell.dom.window.close());
    await shell.open();
    assert.equal(shell.snapshot(), null);
    await shell.change("ov-as-of", "2026-03-31");
    await shell.change("ov-package", "pkg1");
    const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
    await shell.click(shell.query("#ov-quantity > summary"));
    await expanded;
    const cell = key => shell.query('#ov-quantity-rows [data-quantity="' + key + '"]').textContent;
    assert.deepEqual(["delivery", "invoice", "difference", "direction"].map(cell), ["3", "未知", "未知", "待核对"]);
    assert.match(shell.state("ov-quantity-rows"), reason);
    await shell.click(shell.query("#ov-quantity-rows button"));
    const invoice = shell.query('#ov-quantity-lines [data-side="invoice"]');
    assert.match(invoice.textContent, /蓝票.*1\.000 件.*share.*未计入/);
    assert.match(invoice.textContent, reason);
    await shell.click(invoice.querySelector('[data-ov-action="source"]'));
    for (const id of ["bill", "face", "share", "rs", "rl1", "r1"]) assert.ok(shell.query('#ov-trace-rows [data-id="' + id + '"]'), id);
    assert.equal(shell.pending, null);
  });
}

for (const [name, code, reason] of [
  ["同一来源两份超限", "allocation_exceeds_source", /累计.*超过/],
  ["两张实票共用一个来源超限", "allocation_exceeds_source", /累计.*超过/],
  ["同一票面申请物料矛盾", "allocation_material_mismatch", /物料/],
  ["草稿缺金额", "request_amount_missing", /草稿|未确认/],
]) {
  test("F5 聚合拒算后可见已知小计和冲突明细 · " + name, async t => {
    const data = quantityFixture();
    const copy = (table, id, extra) => table.push(row(id, { ...table[0].values, ...extra }));
    if (name === "草稿缺金额") {
      data.invoice_requests[0].values.status = "draft";
      Object.assign(data.invoice_request_lines[0].values, { net_amount: null, tax_amount: null, gross_amount: null });
    } else if (name.startsWith("两张")) {
      copy(data.actual_invoices, "bill2", { invoice_no: "DLV-2" });
      copy(data.actual_invoice_lines, "face2", { invoice: "bill2" });
      copy(data.invoice_allocations, "share2", { invoice: "bill2", actual_line: "face2" });
    } else {
      Object.assign(data.actual_invoice_lines[0].values, { material: null, quantity: "2", net_amount: "2000", gross_amount: "2000" });
      if (code === "allocation_material_mismatch") {
        data.materials[1].values.unit = "件";
        copy(data.obligations, "other", { material: "mat2", source_key: "other" });
        copy(data.invoice_request_lines, "rl2", { order: 2, material: "mat2" });
        copy(data.invoice_request_sources, "rs2", { request_line: "rl2", obligation: "other" });
        copy(data.invoice_allocations, "share2", { application_source: "rs2", obligation: "other" });
      } else copy(data.invoice_allocations, "share2", {});
    }
    assert.throws(() => invoiceFactsFromRows(data), { code });
    const host = store(data), shell = await mount(host);
    t.after(() => shell.dom.window.close());
    await shell.open();
    assert.equal(shell.snapshot(), null);
    await shell.change("ov-as-of", "2026-03-31");
    await shell.change("ov-package", "pkg1");
    const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
    await shell.click(shell.query("#ov-quantity > summary"));
    await expanded;
    const reads = host.reads.length;
    const groups = shell.queryAll("#ov-quantity-rows tr");
    assert.equal(groups.length, code === "allocation_material_mismatch" ? 2 : 1);
    for (const group of groups) {
      const cell = key => group.querySelector('[data-quantity="' + key + '"]').textContent;
      if (group.dataset.material === "mat1") assert.equal(cell("delivery"), "3");
      assert.deepEqual(["invoice", "difference", "direction"].map(cell), ["未知", "未知", "待核对"]);
      assert.match(group.textContent, reason);
    }
    await shell.change("ov-material", "mat1");
    assert.equal(shell.query('#ov-quantity-rows [data-quantity="difference"]').textContent, "未知");
    await shell.click(shell.query("#ov-quantity-rows button"));
    const invoices = shell.queryAll('#ov-quantity-lines [data-side="invoice"]');
    assert.equal(invoices.length, code === "allocation_exceeds_source" ? 2 : 1);
    for (const part of invoices) {
      assert.match(part.textContent, /未计入/);
      assert.match(part.textContent, reason);
      await shell.click(part.querySelector('[data-ov-action="source"]'));
      assert.ok(shell.query('#ov-trace-rows [data-id="rs"]'));
      assert.ok(shell.query('#ov-trace-rows [data-id="' + part.dataset.id + '"]'));
    }
    assert.equal(host.reads.length, reads);
    assert.equal(shell.pending, null);
  });
}

for (const [name, code, reason] of [
  ["票据代码与号码重复", "invoice_duplicate_identity", /票据身份重复/],
  ["同一交付行累计退回超额", "delivery_return_excess", /退回.*超过/],
  ["已分配实票缺票面", "invoice_lines_empty", /票面行缺失/],
]) {
  test("F6 F7 首开核对保留已知小计及冲突来源 · " + name, async t => {
    const data = quantityFixture();
    if (code === "invoice_duplicate_identity") {
      data.actual_invoices.push(row("bill2", { ...data.actual_invoices[0].values }));
      data.actual_invoice_lines.push(row("face2", { ...data.actual_invoice_lines[0].values, invoice: "bill2" }));
      data.invoice_allocations.push(row("share2", { ...data.invoice_allocations[0].values, invoice: "bill2", actual_line: "face2",
        owner_kind: "obligation", application_source: null }));
    } else if (code === "delivery_return_excess") {
      for (const id of ["11", "12"]) {
        data.delivery_documents.push(document(id, "delivery_confirmed", "RETURN-" + id, "2026-02-" + id));
        data.delivery_lines.push(line(id, 1, "2", null, { purpose: "salesReturn", original_line: "l_dlv1_1" }));
        data.delivery_sources.push(row("ds" + id, { owner_line: "l_" + id + "_1", order: 1, obligation: "obl1", quantity: "2" }));
      }
    } else data.actual_invoice_lines.length = 0;
    if (code === "delivery_return_excess") assert.throws(() => deliveryFactsFromRows(data), { code });
    else assert.throws(() => invoiceFactsFromRows(data), { code });
    const host = store(data), shell = await mount(host);
    t.after(() => shell.dom.window.close());
    await shell.open();
    assert.equal(shell.snapshot(), null);
    await shell.change("ov-as-of", "2026-03-31");
    await shell.change("ov-package", "pkg1");
    await shell.change("ov-material", "mat1");
    const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
    await shell.click(shell.query("#ov-quantity > summary"));
    await expanded;
    const groups = shell.queryAll("#ov-quantity-rows tr");
    assert.ok(groups.some(group => group.querySelector('[data-quantity="delivery"]').textContent === "3"));
    assert.ok(groups.every(group => group.querySelector('[data-quantity="difference"]').textContent === "未知"));
    assert.match(shell.state("ov-quantity-rows"), reason);
    const ids = [];
    for (const group of groups) {
      await shell.click(group.querySelector("button"));
      for (const part of shell.queryAll("#ov-quantity-lines tr").filter(tr => reason.test(tr.textContent))) {
        ids.push(part.dataset.id);
        assert.match(part.textContent, /未计入/);
        await shell.click(part.querySelector('[data-ov-action="source"]'));
        const refs = shell.queryAll("#ov-trace-rows tr").map(tr => tr.dataset.id);
        if (code === "delivery_return_excess") {
          assert.ok(refs.includes("l_dlv1_1"));
          assert.ok(refs.includes(part.dataset.id));
        } else {
          assert.ok(refs.includes(part.dataset.id === "face2" ? "share2" : "share"));
          assert.ok(refs.includes(part.dataset.id === "face2" ? "bill2" : "bill"));
        }
      }
    }
    assert.deepEqual(ids.sort(), code === "delivery_return_excess" ? ["l_11_1", "l_12_1"]
      : code === "invoice_duplicate_identity" ? ["face", "face2"] : ["face"]);
    assert.equal(shell.pending, null);
  });
}

for (const missingAgreement of [true, false]) {
  test("F8 F9 首开及筛选合同保留待核对来源 · " + (missingAgreement ? "实票未分配且缺合同" : "实际来源自指为指令"), async t => {
    const data = quantityFixture();
    if (missingAgreement) {
      data.invoice_allocations.length = 0;
      data.actual_invoices[0].values.agreement = null;
      assert.doesNotThrow(() => deliveryFactsFromRows(data));
      assert.doesNotThrow(() => invoiceFactsFromRows(data));
    } else {
      data.delivery_sources[1].values.instruction_source = "ds";
      assert.throws(() => deliveryFactsFromRows(data), { code: "delivery_source_role" });
    }
    const shell = await mount(store(data));
    t.after(() => shell.dom.window.close());
    await shell.open();
    await shell.change("ov-as-of", "2026-03-31");
    await shell.change("ov-project", "proj1");
    await shell.change("ov-package", "pkg1");
    await shell.change("ov-material", "mat1");
    const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
    await shell.click(shell.query("#ov-quantity > summary"));
    await expanded;
    for (const contract of ["", "agr1"]) {
      if (contract) await shell.change("ov-agreement", contract);
      const groups = shell.queryAll("#ov-quantity-rows tr");
      assert.equal(groups.length, missingAgreement ? 2 : 1);
      const cell = (group, key) => group.querySelector('[data-quantity="' + key + '"]').textContent;
      assert.ok(groups.every(group => cell(group, "difference") === "未知"));
      assert.ok(groups.some(group => missingAgreement ? cell(group, "delivery") === "3" : cell(group, "invoice") === "1"));
      const issue = groups.find(group => group.textContent.includes(missingAgreement ? "未分配" : "指令"));
      await shell.click(issue.querySelector("button"));
      const part = shell.query('#ov-quantity-lines tr[data-id="' + (missingAgreement ? "face" : "l_dlv1_1") + '"]');
      assert.match(part.textContent, /未计入/);
      await shell.click(part.querySelector('[data-ov-action="source"]'));
      const refs = shell.queryAll("#ov-trace-rows tr").map(tr => tr.dataset.id);
      assert.ok(refs.includes(missingAgreement ? "bill" : "ds"));
    }
  });
}

for (const field of ["project", "material", "package"]) {
  test("F10 和缺包件项目票在筛选后保留原行及已知小计 · " + field, async t => {
    const data = quantityFixture(), ticket = field === "package";
    if (ticket) {
      data.actual_invoices[0].values.package = null;
      Object.assign(data.invoice_allocations[0].values, { owner_kind: "project", application_source: null, obligation: null, package: null });
      assert.doesNotThrow(() => invoiceFactsFromRows(data));
    } else {
      data.delivery_lines[2].values[field] = null;
      assert.throws(() => deliveryFactsFromRows(data), { code: field === "project" ? "delivery_project_snapshot" : "id_format" });
    }
    const host = store(data), shell = await mount(host);
    t.after(() => shell.dom.window.close());
    await shell.open();
    await shell.change("ov-as-of", "2026-03-31");
    const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
    await shell.click(shell.query("#ov-quantity > summary"));
    await expanded;
    const reads = host.reads.length;
    for (const filtered of [false, true]) {
      if (filtered) for (const [key, id] of [["project", "proj1"], ["agreement", "agr1"], ["package", "pkg1"], ["material", "mat1"]])
        await shell.change("ov-" + key, id);
      const groups = shell.queryAll("#ov-quantity-rows tr").filter(tr => tr.dataset.package !== "pkg2");
      const cell = (group, key) => group.querySelector('[data-quantity="' + key + '"]').textContent;
      assert.ok(groups.some(group => ticket ? cell(group, "delivery") === "3" : cell(group, "invoice") === "1"));
      assert.ok(groups.every(group => cell(group, "difference") === "未知"));
      const problem = groups.find(group => group.textContent.includes(ticket ? "未归属包件" : field === "project" ? "交付原行缺少项目快照" : "交付原行物料"));
      await shell.click(problem.querySelector("button"));
      const part = shell.query('#ov-quantity-lines tr[data-id="' + (ticket ? "face" : "l_dlv1_1") + '"]');
      assert.match(part.textContent, /未计入/);
      await shell.click(part.querySelector('[data-ov-action="source"]'));
      const ids = shell.queryAll("#ov-trace-rows tr").map(tr => tr.dataset.id);
      for (const id of ticket ? ["bill", "share", "face"] : ["dlv1", "ds", "l_dlv1_1"]) assert.ok(ids.includes(id));
    }
    assert.equal(host.reads.length, reads);
  });
}

test("F11 仅有合同的实际票面在合同及项目包件物料筛选后仍可独立追溯", async t => {
  const data = quantityFixture();
  data.invoice_allocations.length = 0;
  data.actual_invoices[0].values.package = null;
  assert.doesNotThrow(() => deliveryFactsFromRows(data));
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  await shell.change("ov-as-of", "2026-03-31");
  await shell.change("ov-agreement", "agr1");
  const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
  await shell.click(shell.query("#ov-quantity > summary"));
  await expanded;
  const reads = host.reads.length;
  for (const filtered of [false, true]) {
    if (filtered) for (const [key, id] of [["project", "proj1"], ["package", "pkg1"], ["material", "mat1"]])
      await shell.change("ov-" + key, id);
    const groups = shell.queryAll("#ov-quantity-rows tr");
    const known = groups.find(group => group.dataset.package === "pkg1");
    assert.deepEqual(["delivery", "invoice", "difference", "direction"].map(key =>
      known.querySelector('[data-quantity="' + key + '"]').textContent), ["3", "未知", "未知", "待核对"]);
    const unassigned = groups.filter(group => !group.dataset.package);
    assert.equal(unassigned.length, 1);
    await shell.click(unassigned[0].querySelector("button"));
    const part = shell.query('#ov-quantity-lines tr[data-id="face"]');
    assert.match(part.textContent, /1\.000 件.*未计入.*未分配/);
    assert.equal(part.querySelector("[data-document-id]").dataset.documentId, "bill");
    await shell.click(part.querySelector('[data-ov-action="source"]'));
    const refs = shell.queryAll("#ov-trace-rows tr").map(tr => tr.dataset.id);
    for (const id of ["bill", "face", "agr1"]) assert.ok(refs.includes(id));
    assert.ok(!refs.includes("pkg1") && !refs.includes("proj1"));
  }
  assert.equal(host.reads.length, reads);
});

for (const contractOnly of [false, true]) {
  test("F12 聚合拒算时可查仅存的票头和原始版本 · " + (contractOnly ? "仅合同" : "合同和包件"), async t => {
    const data = quantityFixture();
    data.invoice_allocations = [];
    data.actual_invoice_lines = [];
    if (contractOnly) data.actual_invoices[0].values.package = null;
    assert.throws(() => invoiceFactsFromRows(data), { code: "invoice_lines_empty" });
    const host = store(data), shell = await mount(host);
    t.after(() => shell.dom.window.close());
    await shell.open();
    assert.equal(shell.snapshot(), null);
    await shell.change("ov-as-of", "2026-03-31");
    const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
    await shell.click(shell.query("#ov-quantity > summary"));
    await expanded;
    const reads = host.reads.length;
    for (const filtered of [false, true]) {
      if (filtered) for (const [key, value] of [["project", "proj1"], ["agreement", "agr1"], ["package", "pkg1"], ["material", "mat1"]])
        await shell.change("ov-" + key, value);
      const known = shell.query('#ov-quantity-rows tr[data-package="pkg1"][data-material="mat1"]');
      assert.deepEqual(["delivery", "invoice", "difference", "direction"].map(key =>
        known.querySelector('[data-quantity="' + key + '"]').textContent), ["3", "未知", "未知", "待核对"]);
      assert.match(known.textContent, /票面行缺失/);
      const pending = shell.queryAll('#ov-quantity-rows tr[data-material=""]');
      assert.equal(pending.length, 1);
      assert.equal(pending[0].dataset.package, contractOnly ? "" : "pkg1");
      await shell.click(pending[0].querySelector("button"));
      const part = shell.query('#ov-quantity-lines tr[data-side="invoice"]');
      assert.match(part.textContent, /蓝票.*票头.*DLV-1.*2026-02-10.*bill.*票面行缺失.*未计入/);
      assert.doesNotMatch(part.textContent, /第 .*行 ·/);
      assert.ok(!part.dataset.id);
      const open = part.querySelector('[data-document-id="bill"]');
      await shell.click(open);
      assert.equal(shell.located.entry.document.id, "bill");
      assert.equal(shell.located.entry.document.entity, "actual_invoices");
      assert.equal(shell.canLocateDocument(shell.located.entry.document, open), true);
      await shell.click(part.querySelector('[data-ov-action="source"]'));
      assert.equal(shell.query('#ov-trace-rows [data-id="bill"]').dataset.revision, "1");
      const ids = shell.queryAll("#ov-trace-rows tr").map(tr => tr.dataset.id);
      assert.ok(ids.includes("agr1") && ids.includes("pkg1") === !contractOnly);
      assert.ok(!ids.some(id => ["mat1", "face", "share", "rs"].includes(id)));
    }
    await shell.change("ov-quantity-search", "bill");
    assert.equal(shell.queryAll("#ov-quantity-rows tr").length, 1);
    assert.equal(host.reads.length, reads);
  });
}

test("F13 仅凭原蓝关联的红票头在筛选前后独立追溯，原蓝已计入小计", async t => {
  const data = quantityFixture();
  data.actual_invoices.push(row("red2", { ...data.actual_invoices[0].values, invoice_no: "R-2", date: "2026-02-12",
    direction: "red", original_invoice: "bill", package: null, agreement: null }));
  assert.throws(() => invoiceFactsFromRows(data), { code: "invoice_lines_empty" });
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  await shell.change("ov-as-of", "2026-03-31");
  const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
  await shell.click(shell.query("#ov-quantity > summary"));
  await expanded;
  const reads = host.reads.length;
  for (const filtered of [false, true]) {
    if (filtered) for (const [key, value] of [["project", "proj1"], ["agreement", "agr1"], ["package", "pkg1"], ["material", "mat1"]])
      await shell.change("ov-" + key, value);
    const known = shell.query('#ov-quantity-rows tr[data-package="pkg1"][data-material="mat1"]');
    assert.deepEqual(["delivery", "invoice", "difference", "direction"].map(key =>
      known.querySelector('[data-quantity="' + key + '"]').textContent), ["3", "1", "未知", "待核对"]);
    assert.match(known.textContent, /红票.*票面行缺失/);
    const pending = shell.query('#ov-quantity-rows tr[data-package=""][data-material=""]');
    assert.match(pending.textContent, /项目 未明确.*合同 未明确.*包件 未明确/);
    await shell.click(pending.querySelector("button"));
    const part = shell.query('#ov-quantity-lines tr[data-side="invoice"]');
    assert.match(part.textContent, /红票.*仅票头.*R-2.*票面行缺失.*未计入/);
    assert.equal(part.querySelector("[data-document-id]").dataset.documentId, "red2");
    await shell.click(part.querySelector('[data-ov-action="source"]'));
    assert.deepEqual(shell.queryAll("#ov-trace-rows tr").map(tr => [tr.dataset.id, tr.dataset.revision]).sort(), [["bill", "1"], ["red2", "1"]]);
  }
  await shell.change("ov-quantity-search", "R-2");
  assert.equal(shell.queryAll("#ov-quantity-rows tr").length, 1);
  assert.equal(host.reads.length, reads);
});

test("F14 红票已有未分配数量票面，筛选前后保留原蓝小计、独立原行和真实来源", t => verifyPendingRedFace(t, "physicalReturn"));
test("F15 未分类红票在筛选前后均保留登记原行、未知效果和直接原蓝", t => verifyPendingRedFace(t, null));

async function verifyPendingRedFace(t, redKind) {
  const data = quantityFixture();
  Object.assign(data.actual_invoices[0].values, { package: null, agreement: null });
  data.actual_invoices.push(row("red", { ...data.actual_invoices[0].values, invoice_no: "R-3", date: "2026-02-12",
    direction: "red", original_invoice: "bill" }));
  data.actual_invoice_lines.push(row("return_face", { ...data.actual_invoice_lines[0].values, invoice: "red",
    red_kind: redKind, quantity: "0.500", net_amount: "500", gross_amount: "500" }));
  assert.doesNotThrow(() => invoiceFactsFromRows(data));
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  await shell.change("ov-as-of", "2026-03-31");
  const expanded = new Promise(resolve => shell.$("ov-quantity").addEventListener("toggle", resolve, { once: true }));
  await shell.click(shell.query("#ov-quantity > summary"));
  await expanded;
  const reads = host.reads.length;
  for (const filtered of [false, true]) {
    if (filtered) for (const [key, value] of [["project", "proj1"], ["agreement", "agr1"], ["package", "pkg1"], ["material", "mat1"]])
      await shell.change("ov-" + key, value);
    const known = shell.query('#ov-quantity-rows tr[data-package="pkg1"][data-material="mat1"]');
    assert.deepEqual(["delivery", "invoice", "difference", "direction"].map(key =>
      known.querySelector('[data-quantity="' + key + '"]').textContent), ["3", "1", "未知", "待核对"]);
    assert.match(known.textContent, redKind ? /红票.*未分配/ : /红票.*未分类/);
    assert.doesNotMatch(known.textContent, /票面行缺失/);
    const pending = shell.query('#ov-quantity-rows tr[data-package=""][data-material="mat1"]');
    await shell.click(pending.querySelector("button"));
    const part = shell.query('#ov-quantity-lines tr[data-id="return_face"]');
    if (!redKind) {
      assert.match(part.textContent, /红票未分类.*R-3.*0\.500 件.*未知.*无分配.*未知.*未计入.*未分类/);
      assert.doesNotMatch(known.textContent + part.textContent, /数量红冲|折让/);
    } else assert.match(part.textContent, /数量红冲.*R-3.*0\.500 件.*-0\.5.*无分配.*-0\.5.*未计入.*未分配/);
    assert.doesNotMatch(part.textContent, /票面行缺失/);
    await shell.click(part.querySelector('[data-document-id="red"]'));
    assert.equal(shell.located.entry.document.id, "red");
    await shell.click(part.querySelector('[data-ov-action="source"]'));
    assert.deepEqual(shell.queryAll("#ov-trace-rows tr").map(tr => tr.dataset.id).sort(), ["bill", "mat1", "red", "return_face"]);
  }
  assert.equal(host.reads.length, reads);
}

test("仪表盘首屏先交代有效范围和履约实数，筛选和查单可独立展开", async t => {
  const host = store(base()), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  const snapshot = shell.snapshot();
  const calls = () => [host.reads.length, host.versionsCalls.length, host.batches.length, host.opens.length];
  const before = calls();
  const filters = shell.$("ov-filters"), lookup = shell.$("ov-document-lookup");
  assert.equal(filters.hidden, false, "详细项目总览默认展开筛选");
  assert.equal(lookup.hidden, false, "详细项目总览默认展开查单");
  shell.mount(shell.dashboardHost, "dashboard");
  assert.equal(filters.hidden, true, "仪表盘首次打开默认收起整张筛选表");
  assert.equal(lookup.hidden, true, "仪表盘首次打开默认收起查单表");
  assert.equal(shell.$("ov-toggle").getAttribute("aria-expanded"), "false");
  const lookupToggle = shell.$("ov-lookup-toggle"), summary = shell.$("ov-effective-scope");
  assert.equal(lookupToggle.getAttribute("aria-controls"), lookup.id);
  assert.equal(lookupToggle.getAttribute("aria-expanded"), "false");
  assert.equal(summary.hidden, false);
  assert.match(summary.textContent, /统计范围.*项目.*全部.*合同.*全部.*包件.*全部.*物料.*全部.*预算版本.*未选择.*期间.*2026-01-01 至 2026-03-31.*截至日.*2026-03-31/s);
  assert.ok(summary.compareDocumentPosition(shell.$("ov-metrics")) & shell.dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  const delivered = shell.metric("delivery.actual", "件");
  assert.equal(delivered.querySelector(".ov-metric-label").textContent, "实际交付净量");
  assert.equal(delivered.querySelector(".ov-metric-number").textContent, "5");
  assert.equal(delivered.querySelector(".ov-metric-unit").textContent, "件");
  assert.ok(shell.metric("delivery.actual", "米"), "多单位的交付指标单独保留");
  await shell.click(lookupToggle);
  assert.equal(lookup.hidden, false);
  assert.equal(lookupToggle.getAttribute("aria-expanded"), "true");
  assert.equal(shell.doc.activeElement, shell.$("ov-document-search"));
  await shell.change("ov-document-search", "DLV-1");
  assert.match(shell.state("ov-document-results"), /DLV-1/);
  assert.equal(filters.hidden, true);
  await shell.click(lookupToggle);
  assert.equal(lookup.hidden, true);
  assert.equal(shell.doc.activeElement, lookupToggle);
  const alerts = shell.query('#ov-jump [aria-controls="ov-alerts-heading"]');
  await shell.click(alerts);
  assert.equal(shell.doc.activeElement, shell.$("ov-alerts-heading"));
  shell.mount(shell.overviewHost, "overview");
  assert.equal(filters.hidden, false);
  assert.equal(lookup.hidden, false);
  assert.equal(shell.$("ov-document-search").value, "DLV-1");
  shell.mount(shell.dashboardHost, "dashboard");
  assert.equal(filters.hidden, true);
  assert.equal(lookup.hidden, true);
  assert.equal(shell.metric("delivery.actual", "件"), delivered);
  assert.equal(shell.snapshot(), snapshot);
  assert.deepEqual(calls(), before);
  assert.equal(shell.pending, null);
});

test("仪表盘有效范围随实际统计核对，搜索、输入失效、来源失效与撤权各有边界", async t => {
  const data = base();
  const longName = "甲支线车间接口、交货节点与联调服务".repeat(7);
  Object.assign(data.projects[0].values, { code: "A", name: longName });
  Object.assign(data.projects[1].values, { code: "A", name: longName });
  data.budget_profiles = [row("bp1", { state: "frozen", version_key: "k1", label: "合成预算版本", revision: 1,
    basis: "deliveryForecast", tax_basis: "exclusive", currency: "CNY", display_unit: "major", month: "2026-01", cutoff: "2026-01-31" })];
  data.materials.push(row("mat_draft", { code: "D", name: "仅关联的合成物料", unit: "件" }));
  data.package_materials = [
    ...data.package_materials.filter(item => item.id !== "pm1"),
    row("pm_draft", { package: "pkg1", material: "mat_draft" }),
  ];
  data.obligations[0] = directMaterialSource(data, "obl1", "pkg1", "mat1");
  Object.assign(data.delivery_lines.find(item => item.id === "l_dlv1_1").values, { quantity: "3" });
  const actualSource = source("l_dlv1_1", 1, "3", null);
  Object.assign(actualSource.values, { plan_item: null, tax_amount: null });
  data.delivery_sources.push(actualSource);
  const host = store(data), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  await shell.open();
  shell.mount(shell.dashboardHost, "dashboard");
  await shell.click(shell.$("ov-toggle"));
  for (const [id, value] of [["ov-project", "proj1"], ["ov-agreement", "agr1"], ["ov-package", "pkg1"], ["ov-material", "mat1"], ["ov-budget", "bp1"]])
    await shell.change(id, value);
  await shell.change("ov-as-of", "2026-03-25");
  const summary = () => shell.state("ov-effective-scope");
  const actual = () => shell.metric("delivery.actual", "件").querySelector(".ov-metric-number").textContent;
  const checked = summary();
  assert.ok(checked.includes(longName), "完整名称可核对");
  assert.match(checked, /统计范围.*项目.*记录 ID proj1.*合同.*C.*包件.*包件一.*物料.*配件.*预算版本.*合成预算版本.*期间.*2026-01-01 至 2026-03-31.*截至日.*2026-03-25/s);
  assert.match(shell.$("ov-project").options[2].textContent, /记录 ID proj2/);
  assert.equal(actual(), "3");
  const trace = shell.metric("delivery.actual", "件").querySelector('[data-ov-action="trace"]');
  await shell.click(trace);
  assert.ok(shell.query('#ov-trace-rows tr[data-entity="delivery_lines"][data-id="l_dlv1_1"]'));
  assert.ok(shell.query('#ov-trace-rows tr[data-entity="obligations"][data-id="obl1"]'));
  const before = [host.reads.length, host.versionsCalls.length];
  await shell.change("ov-search", "找不到的候选");
  assert.match(shell.state("ov-scope-state"), /搜索后候选/);
  await shell.click(shell.$("ov-toggle"));
  assert.equal(summary(), checked);
  assert.equal(actual(), "3");
  assert.deepEqual([host.reads.length, host.versionsCalls.length], before);
  await shell.click(shell.$("ov-toggle"));
  await shell.change("ov-search", "");
  await shell.change("ov-as-of", "");
  await shell.change("ov-project", "proj2");
  assert.equal(shell.doc.activeElement, shell.$("ov-as-of"));
  assert.match(summary(), /上次计算范围.*记录 ID proj1/s);
  assert.doesNotMatch(summary(), /proj2/);
  assert.equal(shell.metric("delivery.actual", "件").dataset.state, "stale");
  await shell.change("ov-as-of", "2026-03-25");
  assert.match(summary(), /统计范围.*记录 ID proj2.*包件.*全部.*物料.*全部/s);
  assert.doesNotMatch(summary(), /proj1/);

  await shell.change("ov-search", "");
  await shell.change("ov-project", "proj1");
  await shell.change("ov-package", "pkg1");
  await shell.change("ov-material", "mat_draft");
  await shell.click(shell.$("ov-toggle"));
  host.records.package_materials = host.records.package_materials.filter(item => item.id !== "pm_draft");
  host.options.revision.set("package_materials", 2);
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.$("ov-material").value, "");
  assert.match(summary(), /统计范围.*物料.*全部/s);
  assert.doesNotMatch(summary(), /仅关联的合成物料/);
  assert.equal(actual(), "3");
  host.options.deny.add("projects");
  await shell.click(shell.$("ov-refresh"));
  assert.equal(shell.$("ov-effective-scope").hidden, true);
  assert.equal(shell.$("ov-effective-scope-title").textContent, "");
  assert.equal(shell.$("ov-effective-scope-list").childElementCount, 0);
  assert.equal(shell.$("ov-metrics").childElementCount, 0);
  assert.match(shell.state("ov-feedback"), /合成撤权/);
  host.options.deny.clear();
  await shell.click(shell.$("ov-refresh"));
  assert.match(summary(), /统计范围.*项目.*全部.*合同.*全部.*包件.*全部.*物料.*全部.*预算版本.*未选择/s);
  assert.doesNotMatch(summary(), /proj1|合成预算版本/);
  await shell.click(shell.$("ov-toggle"));
  await shell.change("ov-project", "proj1");
  await shell.change("ov-search", "找不到的候选");
  await shell.click(shell.$("ov-reset"));
  assert.equal(shell.$("ov-search").value, "");
  const [start, end, asOf] = ["ov-period-start", "ov-period-end", "ov-as-of"].map(id => shell.$(id).value);
  const scopeFields = [...shell.$("ov-effective-scope-list").querySelectorAll("dd")].map(entry => entry.textContent);
  assert.deepEqual(scopeFields, ["全部", "全部", "全部", "全部", "未选择", `${start} 至 ${end}`, asOf]);
  assert.equal(shell.pending, null);
});

test("空工作区的仪表盘提供到现有建档页的入口", async t => {
  const empty = Object.fromEntries(Object.keys(base()).map(entity => [entity, []]));
  const host = store(empty), shell = await mount(host);
  t.after(() => shell.dom.window.close());
  shell.mount(shell.dashboardHost, "dashboard");
  await shell.open();
  assert.equal(shell.$("ov-metrics").hidden, true);
  assert.match(shell.state("ov-metrics-state"), /暂无可统计的数据/);
  const emptyAction = shell.$("ov-empty-projects");
  assert.equal(emptyAction.hidden, false);
  assert.equal(emptyAction.disabled, false);
  const nav = shell.query('#nav [data-section="projects"]');
  let navigated = 0;
  nav.disabled = false;
  nav.addEventListener("click", () => navigated += 1);
  await shell.click(emptyAction);
  assert.equal(navigated, 1);
});
