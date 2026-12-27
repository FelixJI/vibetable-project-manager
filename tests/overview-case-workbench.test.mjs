import assert from "node:assert/strict";
import test from "node:test";
import { closeCase, followupBoard, followUpIssue, openCase, progressCase } from "../plugin/src/followup-writes.ts";
import { base, mount, row, store } from "./helpers/overview-fixture.mjs";

const today = "2026-12-24";
const trackedKey = "delivery_mismatch:packages:pkg1";
const caseIds = shell => shell.queryAll("#ov-case-list tr").map(item => item.dataset.case);
const caseRow = (shell, id) => shell.query(`#ov-case-list [data-case="${id}"]`);
const issueRow = shell => shell.query(`#ov-issue-list [data-case-key="${trackedKey}"]`);
const action = (element, name) => element.querySelector(`button[data-ov-action="${name}"]`);

function apply(data, id, write) {
  const operation = write.plan.operations[0];
  if (operation.kind === "create") data.followup_cases.push(row(id, operation.values));
  else Object.assign(data.followup_cases.find(item => item.id === id).values, operation.values);
}

function caseData(trackedDue = "2026-12-17") {
  const data = base();
  const add = (id, title, dueDate, { projectId = "proj1", packageId = "pkg1", severity = "info", assignee = "交付岗" } = {}) =>
    apply(data, id, openCase(data, { caseKey: "manual:" + id, category: "manual", severity, assignee, openedDate: "2026-12-01",
      dueDate, title, projectId, packageId, source: { entity: "packages", id: packageId } }));
  for (let index = 0; index < 150; index += 1) add("routine" + index, "例行交接 " + index, "2027-01-31");
  add("due", "交接复核", today, { assignee: "财务岗" });
  add("urgent", "急件签收证明", "2026-12-23", { severity: "blocking" });
  apply(data, "urgent", progressCase(data, "urgent", { assignee: "交付岗" }));
  add("closed", "急件签收证明", "2026-12-18");
  apply(data, "closed", closeCase(data, "closed", { outcome: "已回执", closedDate: "2026-12-19", result: null }));
  add("other-project", "急件签收证明", "2026-12-12", { projectId: "proj2", packageId: "pkg2" });
  const issue = followupBoard(data, today).issues.find(item => item.caseKey === trackedKey);
  apply(data, "tracked", followUpIssue(data, issue, { assignee: "交接岗", openedDate: "2026-12-15", dueDate: trackedDue }));
  apply(data, "tracked", closeCase(data, "tracked", { outcome: "根据实际交接单完成复核",
    closedDate: "2026-12-18", result: { entity: "delivery_documents", id: "dlv1" } }));
  data.followup_cases.reverse();
  return data;
}

async function setScope(shell, project = "proj1") {
  await shell.open();
  for (const [id, value] of [["ov-project", project], ["ov-period-end", "2026-12-31"], ["ov-period-start", "2026-12-01"], ["ov-as-of", today]])
    await shell.change(id, value);
}

test("案件责任人筛选在撤权清空快照后不保留旧姓名", async () => {
  const host = store(caseData());
  const shell = await mount(host);
  try {
    await setScope(shell);
    const assignee = shell.$("ov-case-assignee");
    await shell.change("ov-case-assignee", "person:交付岗");
    assert.equal(assignee.value, "person:交付岗");
    host.options.deny.add("projects");
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.snapshot(), null);
    assert.equal(assignee.value, "");
    assert.doesNotMatch(assignee.textContent, /交付岗/);
  } finally { shell.dom.window.close(); }
});

test("项目全量计数、风险优先和真实当前状态随参考日正确显示", async () => {
  const shell = await mount(store(caseData()));
  try {
    await setScope(shell);
    assert.match(shell.state("ov-cases-state"), /未结 152.*逾期 1.*当天到期 1.*待补期限 0.*已关闭 2/);
    assert.deepEqual(caseIds(shell).slice(0, 2), ["urgent", "due"]);
    assert.equal(caseIds(shell).length, 150);
    assert.match(caseRow(shell, "urgent").textContent, /阻断.*跟进中.*交付岗.*2026-12-23.*逾期/);
    await shell.click(action(caseRow(shell, "urgent"), "case"));
    assert.equal(shell.doc.activeElement.id, "ov-case-detail");
    assert.match(shell.state("ov-case-detail"), /急件签收证明.*跟进中.*交付岗/s);
    await shell.click(shell.$("ov-case-detail-back"));
    assert.equal(shell.doc.activeElement, action(caseRow(shell, "urgent"), "case"));
    await shell.change("ov-as-of", "2026-12-23");
    assert.match(shell.state("ov-cases-state"), /未结 152.*逾期 0.*当天到期 1/);
    assert.match(caseRow(shell, "urgent").textContent, /跟进中.*2026-12-23.*当天到期/);
    await shell.change("ov-as-of", today);
    assert.match(shell.state("ov-cases-state"), /逾期 1.*当天到期 1/);
    assert.match(shell.state("ov-case-scope"), /A.*2026-12-24.*当前.*读取/);
  } finally { shell.dom.window.close(); }
});

test("待补期限和到期筛选与汇总一致，已关案件和未知状态不产生待办", async () => {
  const data = caseData(null);
  const original = data.followup_cases.find(item => item.id === "urgent").values;
  data.followup_cases.push(row("unverified", { ...original, case_key: "manual:legacy", status: "legacy" }));
  const shell = await mount(store(data));
  try {
    await setScope(shell);
    assert.match(shell.state("ov-cases-state"), /未结 152.*逾期 1.*当天到期 1.*待补期限 0.*已关闭 2.*状态待核验 1/);
    await shell.change("ov-case-due", "missing");
    assert.deepEqual(caseIds(shell), []);
    await shell.change("ov-case-due", "overdue");
    assert.deepEqual(caseIds(shell), ["urgent"]);
    await shell.change("ov-as-of", "2026-12-23");
    await shell.change("ov-case-due", "today");
    assert.deepEqual(caseIds(shell), ["urgent"]);
    await shell.click(shell.$("ov-case-reset"));
    await shell.change("ov-case-status", "unknown");
    assert.deepEqual(caseIds(shell), ["unverified"]);
    assert.match(caseRow(shell, "unverified").textContent, /状态待核验.*2026-12-23/);
    assert.doesNotMatch(caseRow(shell, "unverified").textContent, /当天到期|逾期/);
    await shell.change("ov-case-status", "closed");
    assert.match(caseRow(shell, "tracked").textContent, /已关闭.*未填.*根据实际交接单/);
  } finally { shell.dom.window.close(); }
});

test("局部筛选先于分页，保留跨月和异常输入，可组合并清除", async () => {
  const data = caseData();
  const anomaly = { ...data.followup_cases.find(item => item.id === "urgent").values };
  data.followup_cases.push(row("missing", { ...anomaly, case_key: "manual:missing", due_date: null, assignee: null }));
  data.followup_cases.push(row("invalid", { ...anomaly, case_key: "manual:invalid", due_date: "2026-11-31", status: "unknown" }));
  const shell = await mount(store(data));
  try {
    await setScope(shell);
    await shell.change("ov-agreement", "agr1");
    await shell.change("ov-package", "pkg1");
    await shell.change("ov-case-assignee", "person:财务岗");
    await shell.change("ov-case-due", "today");
    await shell.change("ov-case-status", "open");
    assert.deepEqual(caseIds(shell), ["due"]);
    assert.match(shell.state("ov-cases-state"), /未结 153.*待补期限 1.*期限无效 1.*状态待核验 1/);
    await shell.click(shell.$("ov-case-reset"));
    await shell.change("ov-case-due", "future");
    assert.equal(caseIds(shell).length, 150);
    assert.match(caseRow(shell, "routine0").textContent, /2027-01-31/);
    await shell.change("ov-case-assignee", "unassigned");
    await shell.change("ov-case-due", "missing");
    await shell.change("ov-case-status", "in_progress");
    assert.deepEqual(caseIds(shell), ["missing"]);
    assert.match(caseRow(shell, "missing").textContent, /未分配.*待补期限/);
    await shell.click(shell.$("ov-case-reset"));
    await shell.change("ov-case-due", "invalid");
    await shell.change("ov-case-status", "unknown");
    assert.deepEqual(caseIds(shell), ["invalid"]);
    assert.match(caseRow(shell, "invalid").textContent, /状态待核验.*2026-11-31.*期限无效/);
    assert.equal(shell.$("ov-package").value, "pkg1");
  } finally { shell.dom.window.close(); }
});

test("原提醒跨局部筛选和分页精确打开原案，来源和纠偏验证分开，过期点击失效", async () => {
  const host = store(caseData());
  const shell = await mount(host);
  try {
    await setScope(shell);
    assert.equal(caseRow(shell, "tracked"), null);
    await shell.change("ov-case-status", "open");
    const original = action(issueRow(shell), "case");
    await shell.click(original);
    assert.equal(shell.$("ov-case-status").value, "");
    assert.match(shell.state("ov-case-jump"), /已清除.*已定位/);
    assert.match(shell.state("ov-case-pages"), /151–154/);
    assert.equal(shell.doc.activeElement.id, "ov-case-detail");
    assert.match(shell.state("ov-case-detail"), /根据实际交接单完成复核/);
    const tracked = caseRow(shell, "tracked");
    assert.equal(action(tracked, "close").hidden, true);
    assert.equal(action(issueRow(shell), "followup").hidden, true);
    await shell.click(action(tracked, "source"));
    assert.ok(shell.query("#ov-trace-rows [data-entity=packages][data-id=pkg1]"));
    await shell.click(action(tracked, "result-record"));
    assert.ok(shell.query("#ov-trace-rows [data-entity=delivery_documents][data-id=dlv1]"));
    assert.equal(shell.located, null);
    await shell.change("ov-case-status", "open");
    tracked.querySelector("[data-ov-action=result]").click();
    assert.ok(!tracked.isConnected);
    assert.equal(shell.located, null);
    await shell.change("ov-case-status", "closed");
    await shell.click(action(caseRow(shell, "tracked"), "result"));
    assert.deepEqual([shell.located.entry.section, shell.located.entry.entity, shell.located.entry.recordId], ["delivery", "delivery_documents", "dlv1"]);
    assert.deepEqual(shell.located.entry.expectedResult, host.records.delivery_documents.find(item => item.id === "dlv1"));
    await shell.click(action(caseRow(shell, "tracked"), "locate"));
    assert.deepEqual([shell.located.entry.entity, shell.located.entry.recordId], ["packages", "pkg1"]);
    assert.equal(shell.located.entry.expectedResult, undefined);
    await shell.change("ov-case-status", "closed");
    host.records.delivery_documents.push(row("same-title", { ...host.records.delivery_documents.find(item => item.id === "dlv1").values }));
    host.records.delivery_documents = host.records.delivery_documents.filter(item => item.id !== "dlv1");
    host.records.delivery_lines.find(item => item.values.document === "dlv1").values.document = "same-title";
    host.options.revision.set("delivery_documents", 2);
    host.options.revision.set("delivery_lines", 2);
    await shell.click(shell.$("ov-refresh"));
    assert.equal(action(caseRow(shell, "tracked"), "result").hidden, true);
    assert.match(caseRow(shell, "tracked").textContent, /纠偏结果.*dlv1.*不存在/);
    assert.equal(action(issueRow(shell), "followup").hidden, true);
  } finally { shell.dom.window.close(); }
});

test("包件改挂和重复键只提示待核验，原项目可见，当前项目没有错误跟进", async () => {
  const data = caseData();
  data.packages[0].values.project = "proj2";
  const host = store(data);
  const shell = await mount(host);
  try {
    await setScope(shell);
    assert.match(shell.state("ov-cases-state"), /未结 152.*归属待核验 154/);
    assert.match(caseRow(shell, "urgent").textContent, /原项目 A.*包件当前项目 B.*归属冲突/);
    assert.equal(action(caseRow(shell, "urgent"), "locate").hidden, true);
    await shell.change("ov-project", "proj2");
    assert.deepEqual(caseIds(shell), ["other-project"]);
    await shell.change("ov-agreement", "agr1");
    assert.deepEqual(caseIds(shell), ["other-project"], "合同按包件现有绑定筛选时也不能把原案当成 B 的案件");
    const reminder = issueRow(shell);
    assert.match(reminder.querySelector(".ov-issue-meta").textContent, /归属.*待核验/);
    for (const name of ["case", "followup", "locate"]) assert.equal(action(reminder, name).hidden, true);
    await shell.change("ov-package", "pkg1");
    assert.match(shell.state("ov-cases-state"), /未结 152.*归属待核验 154/);
    assert.equal(caseIds(shell).includes("other-project"), false);
    host.records.packages[0].values.project = "proj1";
    host.records.followup_cases.push(row("duplicate-tracked", { ...host.records.followup_cases.find(item => item.id === "tracked").values }));
    host.options.revision.set("packages", 2);
    host.options.revision.set("followup_cases", 2);
    await shell.click(shell.$("ov-refresh"));
    await shell.change("ov-project", "proj1");
    assert.match(issueRow(shell).querySelector(".ov-issue-meta").textContent, /案件键重复.*待核验/);
    assert.equal(action(issueRow(shell), "case").hidden, true);
    assert.equal(action(issueRow(shell), "followup").hidden, true);
    await shell.change("ov-case-status", "closed");
    assert.equal(action(caseRow(shell, "tracked"), "result").hidden, true);
    assert.equal(action(caseRow(shell, "duplicate-tracked"), "result").hidden, true);
  } finally { shell.dom.window.close(); }
});


test("交付纠偏须有本项目的行或合同佐证，同项目另一包件和无行的合同草稿仍能核对", async () => {
  const data = caseData();
  data.packages.push(row("sibling", { ...data.packages[0].values, code: "同项目其他包件" }));
  const tracked = data.followup_cases.find(item => item.id === "tracked");
  const doc = data.delivery_documents.find(item => item.id === "dlv1");
  const line = data.delivery_lines.find(item => item.values.document === "dlv1");
  const variants = [
    ["sibling-result", "agr1", "sibling", "proj1", true],
    ["header-agreement", "agr1", null, null, true],
    ["no-evidence", null, null, null, false],
    ["line-conflict", "agr1", "pkg1", "proj2", false],
  ];
  for (const [id, agreement, pkg, project] of variants) {
    data.followup_cases.push(row(id, { ...tracked.values, case_key: "manual:" + id, category: "manual", result_id: id }));
    data.delivery_documents.push(row(id, { ...doc.values, phase: "delivery_draft", document_no: id, agreement }));
    if (pkg) data.delivery_lines.push(row("line-" + id, { ...line.values, document: id, package: pkg, project }));
  }
  const shell = await mount(store(data));
  try {
    await setScope(shell);
    await shell.change("ov-case-status", "closed");
    for (const [id, , , , allowed] of variants) {
      const resultRow = caseRow(shell, id);
      assert.equal(action(resultRow, "result").hidden, !allowed, id);
      assert.equal(action(resultRow, "result-record").hidden, !allowed, id);
      assert.match(resultRow.textContent, /已关闭.*根据实际交接单/);
      if (!allowed) assert.match(resultRow.textContent, /待核验/);
    }
  } finally { shell.dom.window.close(); }
});

test("遇到陈旧、待核验和撤权时保留草稿且停止案件动作", async () => {
  const host = store(caseData());
  const shell = await mount(host);
  try {
    await setScope(shell);
    await shell.click(action(caseRow(shell, "urgent"), "progress"));
    await shell.change("ov-edit-assignee", "尚未保存的责任岗");
    const reveal = action(issueRow(shell), "case");
    await shell.click(reveal);
    assert.equal(shell.hasDraft(), true);
    assert.equal(shell.$("ov-edit-assignee").value, "尚未保存的责任岗");
    assert.equal(shell.confirmations.length, 0, "只读查看原案不丢弃编辑");
    const result = action(caseRow(shell, "tracked"), "result");
    shell.authority.pending = { phase: "prepared" };
    shell.availability();
    assert.equal(result.disabled, true);
    assert.match(shell.state("ov-case-read-state"), /先在设置核对待处理事务/);
    await shell.click(result);
    assert.equal(shell.located, null);
    shell.authority.pending = null;
    shell.availability(true);
    assert.equal(reveal.disabled, true, "忙碌态禁止打开旧原案");
    shell.availability(false);
    await shell.change("ov-as-of", "");
    assert.match(shell.state("ov-case-read-state"), /已过期/);
    await shell.click(reveal);
    assert.equal(shell.located, null);
    assert.equal(shell.hasDraft(), true);
    await shell.change("ov-as-of", today);
    host.options.deny.add("followup_cases");
    await shell.click(shell.$("ov-refresh"));
    assert.equal(shell.$("ov-case-detail").hidden, true);
    assert.equal(shell.$("ov-case-table").hidden, true);
    assert.match(shell.state("ov-feedback"), /读取权限/);
    assert.equal(shell.$("ov-edit-assignee").value, "尚未保存的责任岗");
  } finally { shell.dom.window.close(); }
});

test("纠偏引用存在但归属失配时维持关闭反馈，来源和同名结果不会串用", async () => {
  const host = store(caseData());
  host.records.delivery_lines.find(item => item.values.document === "dlv1").values.package = "pkg2";
  host.records.delivery_lines.find(item => item.values.document === "dlv1").values.project = "proj2";
  const shell = await mount(host);
  try {
    await setScope(shell);
    await shell.change("ov-case-status", "closed");
    const tracked = caseRow(shell, "tracked");
    assert.match(tracked.textContent, /已关闭.*根据实际交接单完成复核.*dlv1.*待核验/);
    assert.equal(action(tracked, "result").hidden, true);
    assert.equal(action(tracked, "result-record").hidden, true);
    await shell.click(action(tracked, "source"));
    assert.ok(shell.query("#ov-trace-rows [data-entity=packages][data-id=pkg1]"));
    assert.equal(shell.located, null);
  } finally { shell.dom.window.close(); }
});
