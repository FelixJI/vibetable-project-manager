import test from "node:test";
import assert from "node:assert/strict";
import {
  FOLLOWUP_CATEGORIES, FOLLOWUP_DERIVED_CATEGORIES, FOLLOWUP_MANUAL_CATEGORIES, FOLLOWUP_SEVERITIES, FOLLOWUP_SOURCE_ENTITIES, appliedFollowupSelection, availableTerms,
  closeCase, deliveryFact, deriveMetricIssues, followUpIssue, followupAgreement, followupBoard, followupCasesFromRows, followupReadEntities, followupScope, hasFollowupCase, issueCaseKey, openCase,
  packageFollowup, packageMilestones, percentToRatio, progressCase, recordMilestone, transaction,
} from "../plugin/src/followup-writes.ts";

const row = (id, values) => ({ id, digest: "guard-" + id, values });
const selection = { kind: "standard_terms", termsId: "t1" };
const TODAY = "2026-04-15";

/** 仅合成结构：包件 k1 已记录验收日期但缺依据、交付日期副本与真实交付单不一致；条款五阶段覆盖签订/交付/验收/审计/质保到期与保函替代。 */
function fixture() {
  return {
    followup_cases: [],
    projects: [row("p1", { code: "P1", name: "示例项目" }), row("p2", { code: "P2", name: "另一项目" })],
    agreements: [row("a1", { code: "A1", currency: "CNY", sign_date: "2026-01-01" })],
    package_agreement_bindings: [row("b1", { package: "k1", agreement: "a1" }), row("b2", { package: "k2", agreement: "a1" })],
    packages: [
      row("k1", { code: "K1", name: "包件一", project: "p1", acceptance_date: "2026-03-01", acceptance_evidence: null, audit_date: null, audit_evidence: null, explicit_start_date: null, explicit_start_evidence: null, delivery_date: "2026-02-01" }),
      row("k2", { code: "K2", name: "包件二", project: "p1", acceptance_date: null, acceptance_evidence: null, audit_date: null, audit_evidence: null, explicit_start_date: null, explicit_start_evidence: null, delivery_date: null }),
    ],
    standard_terms: [
      row("t1", { package: "k1", currency: "CNY", base_amount: "600.00", total_ratio: "100.00", warranty_duration_value: "12", warranty_duration_unit: "month", warranty_start_rule: "acceptance", basis_reference: "a1" }),
      row("t1b", { package: "k1", currency: "CNY", base_amount: "600.00", total_ratio: "100.00", warranty_duration_value: "6", warranty_duration_unit: "month", warranty_start_rule: "delivery", basis_reference: "a1" }),
      row("t2", { package: "k2", currency: "CNY", base_amount: "400.00", total_ratio: "100.00", warranty_duration_value: null, warranty_duration_unit: null, warranty_start_rule: null, basis_reference: "a1" }),
    ],
    standard_stages: [
      row("s1", { terms: "t1", name: "prepayment", ratio: "10.00", trigger: "signing", due_days: "30", bank_guarantee: false }),
      row("s2", { terms: "t1", name: "onDelivery", ratio: "30.00", trigger: "delivery", due_days: "30", bank_guarantee: false }),
      row("s3", { terms: "t1", name: "acceptance", ratio: "40.00", trigger: "acceptance", due_days: "60", bank_guarantee: false }),
      row("s4", { terms: "t1", name: "audit", ratio: "10.00", trigger: "audit", due_days: "90", bank_guarantee: false }),
      row("s5", { terms: "t1", name: "warranty", ratio: "10.00", trigger: "warranty_end", due_days: "0", bank_guarantee: true }),
      row("s1b", { terms: "t1b", name: "prepayment", ratio: "10.00", trigger: "signing", due_days: "30", bank_guarantee: false }),
      row("s2b", { terms: "t1b", name: "onDelivery", ratio: "30.00", trigger: "delivery", due_days: "30", bank_guarantee: false }),
      row("s3b", { terms: "t1b", name: "acceptance", ratio: "40.00", trigger: "acceptance", due_days: "60", bank_guarantee: false }),
      row("s4b", { terms: "t1b", name: "audit", ratio: "10.00", trigger: "audit", due_days: "90", bank_guarantee: false }),
      row("s5b", { terms: "t1b", name: "warranty", ratio: "10.00", trigger: "warranty_end", due_days: "0", bank_guarantee: true }),
      row("s1c", { terms: "t2", name: "prepayment", ratio: "10.00", trigger: "signing", due_days: "30", bank_guarantee: false }),
      row("s2c", { terms: "t2", name: "onDelivery", ratio: "30.00", trigger: "delivery", due_days: "30", bank_guarantee: false }),
      row("s3c", { terms: "t2", name: "acceptance", ratio: "40.00", trigger: "acceptance", due_days: "60", bank_guarantee: false }),
      row("s4c", { terms: "t2", name: "audit", ratio: "10.00", trigger: "audit", due_days: "90", bank_guarantee: false }),
      row("s5c", { terms: "t2", name: "warranty", ratio: "10.00", trigger: "warranty_end", due_days: "0", bank_guarantee: false }),
    ],
    special_terms: [], special_stages: [],
    delivery_documents: [
      row("d1", { document_no: "D1", phase: "delivery_confirmed", date: "2026-02-10" }),
      row("d2", { document_no: "D2", phase: "delivery_draft", date: "2026-03-01" }),
      row("d3", { document_no: "D3", phase: "instruction_open", date: "2026-01-20" }),
    ],
    delivery_lines: [row("l1", { document: "d1", package: "k1", purpose: "normal" }), row("l2", { document: "d2", package: "k1", purpose: "normal" }), row("l3", { document: "d3", package: "k2", purpose: "normal" })],
  };
}

/** 共享指标口径的合成事实：缺价义务、草稿申请/交付单、红票未分类、票面行与归属未分配、交付行缺价与残余未分配。 */
function metricFixture() {
  const data = fixture();
  data.materials = [row("m1", { internal_code: "C-01", name: "电缆" })];
  data.obligations = [
    row("o1", { package: "k1", material: "m1", price_version: null, unpriced_currency: "CNY" }),
    row("o2", { package: "k1", material: "m1", price_version: "pv1", unpriced_currency: "CNY" }),
    row("o3", { package: "k2", material: null, price_version: null, unpriced_currency: null }),
  ];
  data.invoice_requests = [row("r1", { request_no: "R1", status: "draft", project: "p1", package: "k1" }), row("r2", { request_no: "R2", status: "confirmed", project: "p1", package: "k2" })];
  // 票据真实字段：票头 direction/sign_convention/date/currency；票面行 order 为原生 number、net/tax/gross 为最小单位整数串；归属行票头字段是 invoice（不是 actual_invoice）
  data.actual_invoices = [
    row("iv1", { invoice_no: "INV-1", direction: "blue", sign_convention: "signed", date: "2026-03-01", currency: "CNY", package: "k1" }),
    row("iv2", { invoice_no: "INV-2", direction: "red", sign_convention: "signed", date: "2026-03-10", currency: "CNY", package: "k2" }),
  ];
  data.actual_invoice_lines = [
    row("il1", { invoice: "iv1", order: 1, quantity: "10", net_amount: "90000", tax_amount: "10000", gross_amount: "100000", red_kind: null }),
    row("il2", { invoice: "iv2", order: 1, quantity: "-2", net_amount: "-18000", tax_amount: "-2000", gross_amount: "-20000", red_kind: null }),
    row("il3", { invoice: "iv2", order: 2, quantity: "0", net_amount: "-4500", tax_amount: "-500", gross_amount: "-5000", red_kind: "priceDiscount" }),
  ];
  data.invoice_allocations = [
    row("al1", { actual_line: "il1", invoice: "iv1", project: "p1", package: "k1", quantity: "10", net_amount: "90000", tax_amount: "10000", gross_amount: "100000", original_blue_allocation: null }),
    row("al2", { actual_line: null, invoice: "iv2", project: null, package: null, quantity: "-2", net_amount: "-18000", tax_amount: "-2000", gross_amount: "-20000", original_blue_allocation: null }),
    row("al3", { actual_line: "il3", invoice: "iv2", project: null, package: null, quantity: "0", net_amount: "0", tax_amount: "0", gross_amount: "0", original_blue_allocation: null }),
  ];
  data.delivery_lines = [
    row("l1", { document: "d1", package: "k1", purpose: "normal", order: 1, quantity: "10", unit_price: "100" }),
    row("l5", { document: "d1", package: "k2", purpose: "normal", order: 2, quantity: "5", unit_price: null }),
    row("l6", { document: "d1", package: "k1", purpose: "normal", order: 3, quantity: "0.300", unit_price: "1" }),
  ];
  data.delivery_sources = [row("src1", { owner_line: "l1", quantity: "4" }), row("src2", { owner_line: "l6", quantity: "0.1" }), row("src3", { owner_line: "l6", quantity: "0.200" })];
  return data;
}

/** 红冲/改期回链的合成事实：跨项目/跨包件的纠偏记录、合同级与交付单级结果、无法核验的链。 */
function scopeFixture() {
  const data = fixture();
  data.packages.push(row("k3", { code: "K3", name: "包件三", project: "p2" }));
  data.agreements.push(row("a2", { code: "A2", currency: "CNY", sign_date: "2026-02-01" }));
  data.package_agreement_bindings.push(row("b3", { package: "k3", agreement: "a2" }));
  data.invoice_requests = [row("r1", { request_no: "R1", status: "confirmed", project: "p1", package: "k1" }), row("r9", { request_no: "R9", status: "confirmed", project: "p2", package: "k3" })];
  data.actual_invoices = [row("iv2", { invoice_no: "INV-2", direction: "red", package: "k2" })];
  data.invoice_adjustments = [row("adj1", { request: "r9" }), row("adj2", { request: "r1" }), row("adj3", { request: null, actual_invoice: "iv2" })];
  data.delivery_series = [row("ds1", { package: "k1" }), row("ds2", { package: "k2" })];
  data.delivery_plan_versions = [row("v1", { series: "ds1" }), row("v2", { series: "ds2" })];
  data.invoice_plan_versions = [row("iv9", { series: "is9" })];
  data.delivery_documents.push(row("d5", { document_no: "D5", phase: "delivery_confirmed", date: "2026-03-01" }));
  data.delivery_lines.push(row("l5", { document: "d5", package: "k3", purpose: "normal" }));
  return data;
}

/** 仅检验计划序列化往返；不是宿主/原生规则实现或验收替身。 */
function apply(data, write) {
  const next = structuredClone(data), newIds = {};
  let n = Object.values(data).flat().length;
  for (const op of write.plan.operations) if (op.kind === "create") (newIds[op.entity] ??= {})[op.tempId] = "record_" + (++n);
  const decode = value => value && typeof value === "object" && !Array.isArray(value) && "tempId" in value ? newIds[value.entity][value.tempId] : value;
  for (const op of write.plan.operations) {
    if (op.kind === "create") next[op.entity].push(row(newIds[op.entity][op.tempId], Object.fromEntries(Object.entries(op.values).map(([k, v]) => [k, decode(v)]))));
    if (op.kind === "update") { const item = next[op.entity].find(r => r.id === op.recordId); assert.equal(op.expectedDigest, item.digest); Object.assign(item.values, Object.fromEntries(Object.entries(op.values).map(([k, v]) => [k, decode(v)]))); }
    if (op.kind === "delete") next[op.entity] = next[op.entity].filter(r => r.id !== op.recordId);
  }
  return { data: next, receipt: { status: "applied", newIds } };
}
const onlyCases = write => { assert.deepEqual(write.plan.operations.map(op => op.entity), ["followup_cases"]); return write.plan.operations[0]; };
const nonCases = data => Object.fromEntries(Object.entries(data).filter(([key]) => key !== "followup_cases"));

test("里程碑日期与依据成对写入，带包件行 digest，交付日期拒绝复制", () => {
  let data = fixture();
  const write = recordMilestone(data, { kind: "acceptance", packageId: "k1", date: "2026-03-01", evidence: "  验收单 ACC-001 " });
  assert.deepEqual(write.plan.operations, [{ entity: "packages", kind: "update", recordId: "k1", expectedDigest: "guard-k1", values: { acceptance_date: "2026-03-01", acceptance_evidence: "验收单 ACC-001" } }]);
  assert.deepEqual(write.selection, { entity: "packages", recordId: "k1", tempId: null });
  assert.equal(appliedFollowupSelection(write, { status: "applied", newIds: {} }), "k1");
  data = apply(data, write).data;
  assert.equal(packageMilestones(data, "k1").acceptance.missingEvidence, false);
  assert.equal(packageFollowup(data, "k1", selection, TODAY).stages.find(s => s.name === "acceptance").missingEvidence.length, 0);

  const audit = recordMilestone(data, { kind: "audit", packageId: "k1", date: "2026-04-01", evidence: "审计报告" });
  assert.equal(audit.plan.operations.length, 1);
  assert.deepEqual(Object.keys(audit.plan.operations[0].values).sort(), ["audit_date", "audit_evidence"]);
  data = apply(data, audit).data;
  const projection = packageFollowup(data, "k1", selection, TODAY);
  assert.equal(projection.stages.find(s => s.name === "audit").dueDate, "2026-06-30");
  assert.equal(projection.summary.pending, 0);

  data = apply(data, recordMilestone(data, { kind: "explicit_start", packageId: "k1", date: "2026-05-05", evidence: "补充协议" })).data;
  assert.deepEqual([data.packages[0].values.explicit_start_date, data.packages[0].values.explicit_start_evidence], ["2026-05-05", "补充协议"]);
  assert.equal(data.packages[0].values.delivery_date, "2026-02-01", "里程碑写入不触碰交付日期副本");
});

test("里程碑缺依据、无变更、非法日期与交付类别均被拒绝；清除日期同时清除依据", () => {
  const data = fixture();
  assert.throws(() => recordMilestone(data, { kind: "acceptance", packageId: "k1", date: "2026-03-01", evidence: "   " }), { code: "milestone_evidence" });
  assert.throws(() => recordMilestone(data, { kind: "acceptance", packageId: "k1", date: "2026-03-01", evidence: null }), { code: "milestone_evidence" });
  assert.throws(() => recordMilestone(data, { kind: "delivery", packageId: "k1", date: "2026-02-10", evidence: "交付单 D1" }), { code: "milestone_readonly" });
  assert.throws(() => recordMilestone(data, { kind: "audit", packageId: "k1", date: "2026-02-30", evidence: "x" }), { code: "date_day" });
  assert.throws(() => recordMilestone(data, { kind: "audit", packageId: "k9", date: "2026-04-01", evidence: "x" }), { code: "followup_ref_missing" });
  const recorded = apply(data, recordMilestone(data, { kind: "acceptance", packageId: "k1", date: "2026-03-01", evidence: "验收单" })).data;
  assert.throws(() => recordMilestone(recorded, { kind: "acceptance", packageId: "k1", date: "2026-03-01", evidence: "验收单" }), { code: "milestone_unchanged" });
  const cleared = recordMilestone(recorded, { kind: "acceptance", packageId: "k1", date: null, evidence: null });
  assert.deepEqual(cleared.plan.operations[0].values, { acceptance_date: null, acceptance_evidence: null });
  assert.equal(cleared.plan.operations[0].expectedDigest, "guard-k1");
});

test("五阶段到期与名义参考复用 warrantyProjection/stageDueProjection，缺依据按实际报告", () => {
  const projection = packageFollowup(fixture(), "k1", selection, TODAY);
  assert.deepEqual(projection.stages.map(s => [s.name, s.trigger, s.dueDate, s.overdue, s.amount, s.nominal]), [
    ["prepayment", "signing", "2026-01-31", true, "60.00", false],
    ["onDelivery", "delivery", "2026-03-12", true, "180.00", false],
    ["acceptance", "acceptance", null, null, "240.00", false],
    ["audit", "audit", null, null, "60.00", false],
    ["warranty", "warranty_end", null, null, "60.00", true],
  ]);
  assert.equal(projection.stages[3].pendingReason, "审计事实缺失，期限待确认");
  assert.deepEqual(projection.stages[2].missingEvidence, ["acceptance"], "验收日期已记录但依据缺失");
  assert.deepEqual(projection.stages[1].missingEvidence, ["delivery"], "交付副本与真实交付单不一致");
  assert.deepEqual(projection.milestones.missingEvidence, ["acceptance", "delivery"]);
  assert.equal(projection.warranty.dueDate, null);
  assert.match(projection.warranty.pendingReason, /验收/);
  const evidenced = apply(fixture(), recordMilestone(fixture(), {kind:"acceptance",packageId:"k1",date:"2026-03-01",evidence:"合成验收单"})).data;
  assert.equal(packageFollowup(evidenced, "k1", selection, TODAY).warranty.dueDate, "2027-03-01");
  assert.deepEqual(projection.summary, { duePassed: 2, pending: 3, nominal: 1, missingEvidence: ["acceptance", "delivery"] });
  assert.deepEqual([projection.projectId, projection.agreementId, projection.terms], ["p1", "a1", selection]);

  // 质保按交付起算的版本必须明确选择；缺交付事实/时长/起算规则时保持待确认而非猜测。
  const byDelivery = packageFollowup(fixture(), "k1", { kind: "standard_terms", termsId: "t1b" }, TODAY);
  assert.equal(byDelivery.warranty.dueDate, "2026-08-10");
  assert.equal(byDelivery.stages[4].dueDate, "2026-08-10");
  const unknown = packageFollowup(fixture(), "k2", { kind: "standard_terms", termsId: "t2" }, TODAY);
  assert.equal(unknown.warranty.dueDate, null);
  assert.equal(unknown.warranty.pendingReason, "起算规则未约定");
  assert.equal(unknown.stages[0].dueDate, "2026-01-31");
  assert.throws(() => packageFollowup(fixture(), "k1", selection, "2026-13-01"), { code: "date_month" });
});

test("有效条款由用户明确选择：不默认最新，不属于本包件的版本被拒绝", () => {
  const data = fixture();
  assert.deepEqual(availableTerms(data, "k1").map(t => [t.kind, t.id, t.stageCount, t.totalRatio]), [["standard_terms", "t1", 5, "100.00"], ["standard_terms", "t1b", 5, "100.00"]]);
  assert.deepEqual(availableTerms(data, "k2").map(t => t.id), ["t2"]);
  const unselected = packageFollowup(data, "k1", null, TODAY);
  assert.equal(unselected.terms, null);
  assert.match(unselected.termsPendingReason, /没有默认最新版本/);
  assert.equal(unselected.stages.length, 0);
  assert.throws(() => packageFollowup(data, "k2", selection, TODAY), { code: "terms_package" });
  assert.throws(() => packageFollowup(data, "k2", { kind: "special_terms", termsId: "t1" }, TODAY), { code: "followup_ref_missing" });
  const broken = structuredClone(data);
  broken.standard_stages = broken.standard_stages.filter(s => s.values.terms !== "t1" || s.id !== "s4");
  assert.throws(() => packageFollowup(broken, "k1", selection, TODAY), { code: "terms_incomplete" });
});

test("存储约定无效时保留原值并标注，不推测到期", () => {
  const data = fixture();
  data.standard_terms[0].values.warranty_duration_unit = "fortnight";
  const projection = packageFollowup(data, "k1", selection, TODAY);
  assert.match(projection.warrantyInvalid, /质保单位非法/);
  assert.equal(projection.warranty, null);
  assert.equal(projection.stages[4].dueDate, null);
  assert.match(projection.stages[4].invalid, /质保单位非法/);
  data.standard_stages[2].values.due_days = "1.5";
  assert.match(packageFollowup(data, "k1", selection, TODAY).stages[2].invalid, /小数位超过/);
});

test("看板按包件归集跨包件交付，同单多来源去重，归属变更和截至日不会沿用旧结果", () => {
  const data = fixture();
  data.delivery_lines.push(row("combined", { document: "d1", package: null, purpose: "normal" }));
  data.obligations = [row("one", { package: "k1" }), row("two", { package: "k2" })];
  data.delivery_sources = [
    row("s1", { owner_line: "combined", obligation: "one" }),
    row("s2", { owner_line: "combined", obligation: "two" }),
    row("s3", { owner_line: "combined", obligation: "two" }),
  ];
  const facts = date => followupBoard(data, date).packages.map(pkg => pkg.milestones.delivery);
  const before = facts("2026-01-31");
  assert.ok(before.every(fact => fact.date === null && /晚于截至日/.test(fact.pendingReason)));
  const current = facts("2026-02-10");
  assert.deepEqual(current.map(fact => fact.documents.map(doc => doc.id)), [["d1"], ["d1"]]);
  data.delivery_lines.at(-1).values.purpose = "gift";
  assert.match(facts("2026-02-10")[1].pendingReason, /没有正常用途/);
  data.obligations[1].values.package = "k1";
  assert.match(facts("2026-02-10")[1].pendingReason, /真实交付单缺失/);
  assert.equal(current[1].date, "2026-02-10");
  data.package_agreement_bindings.push(row("b3", { package: "k1", agreement: "a1" }));
  assert.throws(() => facts("2026-02-10"), { code: "package_multiple_agreements" });
});

test("真实交付日期取交付单原事实：草稿与指令不计，副本不一致只作诊断", () => {
  const data = fixture();
  const fact = deliveryFact(data, "k1");
  assert.deepEqual([fact.date, fact.firstDate, fact.recordedDate, fact.mismatch, fact.pendingReason], ["2026-02-10", "2026-02-10", "2026-02-01", true, null]);
  assert.deepEqual(fact.documents.map(d => d.id), ["d1"]);
  data.packages[0].values.delivery_date = "2026-02-10";
  assert.equal(deliveryFact(data, "k1").mismatch, false);
  assert.equal(packageMilestones(data, "k1").missingEvidence.includes("delivery"), false);
  data.packages[1].values.delivery_date = "2026-02-01";
  const none = deliveryFact(data, "k2");
  assert.deepEqual([none.date, none.mismatch, none.pendingReason], [null, true, "真实交付单缺失（不以包件记录的交付日期代替）"]);
  data.packages[1].values.delivery_date = null;
  assert.equal(deliveryFact(data, "k2").mismatch, false);
  data.delivery_documents.push(row("d4", { document_no: "D4", phase: "delivery_confirmed", date: null }));
  data.delivery_lines.push(row("l4", { document: "d4", package: "k2", purpose: "normal" }));
  const undated = deliveryFact(data, "k2");
  assert.deepEqual([undated.date, undated.pendingReason], [null, "已确认交付单缺少业务日期"]);
});

test("刷新只派生问题清单；点击跟进一次只建一条案件，稳定 case_key 防重复", () => {
  let data = fixture();
  const board = followupBoard(data, TODAY, { k1: selection });
  assert.deepEqual(board.packageIssues.map(i => i.caseKey), [
    "evidence_missing:packages:k1:acceptance", "delivery_mismatch:packages:k1", "stage_due:standard_stages:s1", "stage_due:standard_stages:s2", "stage_pending:standard_stages:s3", "stage_pending:standard_stages:s4", "stage_pending:standard_stages:s5",
  ]);
  assert.deepEqual(board.packageIssues.map(i => i.severity), ["warning", "warning", "blocking", "blocking", "warning", "warning", "warning"], "严重度对齐 ExceptionRecord：info/warning/blocking");
  assert.deepEqual(board.metricIssues.map(i => [i.caseKey, i.severity, i.projectId, i.packageId]), [["verification_pending:delivery_documents:d2", "warning", "p1", "k1"]], "交付草稿属于共享指标的未核对提醒");
  assert.equal(board.issues.length, 8);
  assert.equal(board.packageIssues[0].title, "验收日期已记录（2026-03-01）但缺少依据");
  assert.match(board.packageIssues[1].detail, /已确认交付单日期为 2026-02-10/);
  assert.equal(data.followup_cases.length, 0, "派生问题不持久化");
  const unselected = followupBoard(data, TODAY);
  assert.equal(unselected.packages.find(p => p.packageId === "k1").terms, null);
  assert.deepEqual(unselected.packageIssues.map(i => i.category), ["evidence_missing", "delivery_mismatch"], "未选定条款时不派生阶段问题，但依据缺失照常报告");
  assert.equal(unselected.metricIssues.length, 1, "共享指标提醒与条款选择无关");

  const issue = board.packageIssues[0];
  const write = followUpIssue(data, issue, { assignee: "合成经办甲", dueDate: "2026-04-20", openedDate: TODAY });
  const op = onlyCases(write);
  assert.equal(op.kind, "create");
  assert.deepEqual(op.values, {
    case_key: "evidence_missing:packages:k1:acceptance", category: "evidence_missing", severity: "warning", status: "open", project: "p1", package: "k1",
    title: issue.title, assignee: "合成经办甲", due_date: "2026-04-20", source_entity: "packages", source_id: "k1", opened_date: TODAY,
    outcome: null, result_entity: null, result_id: null, closed_date: null,
  });
  const applied = apply(data, write);
  assert.equal(appliedFollowupSelection(write, applied.receipt), applied.data.followup_cases[0].id);
  assert.throws(() => appliedFollowupSelection(write, { status: "applied", newIds: {} }), /不要重提/);
  data = applied.data;
  const before = structuredClone(data);
  assert.throws(() => followUpIssue(data, issue, { assignee: null, dueDate: null, openedDate: TODAY }), { code: "followup_case_exists" });
  assert.deepEqual(data, before);
  assert.throws(() => followUpIssue(data, { ...issue, caseKey: "stage_due:packages:k1:acceptance" }, { assignee: null, dueDate: null, openedDate: TODAY }), { code: "followup_case_key" });
  const again = followupBoard(data, TODAY, { k1: selection });
  assert.equal(again.issues.length, 8, "已开案的问题仍按事实派生，只是能对上案件");
  assert.equal(again.issuesWithoutCase.length, 7);
  assert.equal(again.caseByKey.get(issue.caseKey).values.status, "open");
  assert.equal(again.caseByKey.get(issue.caseKey).values.source.id, "k1");
  assert.equal(hasFollowupCase(data, issue.caseKey), true);
});

test("共享指标提醒（缺价/未核对/未分配）按事实派生，稳定键，公开 openCase 支持同类别且只跟进一次", () => {
  let data = metricFixture();
  const issues = followupBoard(data, TODAY).metricIssues;
  assert.deepEqual(issues.map(i => [i.caseKey, i.severity, i.projectId, i.packageId]), [
    ["price_missing:obligations:o1", "blocking", "p1", "k1"],
    ["allocation_pending:delivery_lines:l1", "warning", "p1", "k1"],
    ["price_missing:delivery_lines:l5", "warning", "p1", "k2"],
    ["allocation_pending:delivery_lines:l5", "warning", "p1", "k2"],
    ["verification_pending:invoice_requests:r1", "warning", "p1", "k1"],
    ["verification_pending:delivery_documents:d2", "warning", null, null],
    ["verification_pending:actual_invoice_lines:il2", "warning", "p1", "k2"],
    ["allocation_pending:actual_invoice_lines:il2", "warning", "p1", "k2"],
    ["allocation_pending:actual_invoice_lines:il3", "warning", "p1", "k2"],
    ["allocation_pending:invoice_allocations:al2", "warning", null, null],
  ]);
  const byKey = Object.fromEntries(issues.map(i => [i.caseKey, i]));
  assert.equal(byKey["price_missing:obligations:o1"].title, "义务 电缆 缺价：币种 CNY 已知但未选定价格版本");
  assert.equal(byKey["allocation_pending:delivery_lines:l1"].title, "交付单 D1 第 1 行数量 10 部分未分配来源（残余 6）");
  assert.equal(byKey["allocation_pending:delivery_lines:l5"].title, "交付单 D1 第 2 行数量 5 未分配来源");
  assert.match(byKey["verification_pending:actual_invoice_lines:il2"].title, /红票 票据 INV-2 第 1 行未分类/);
  assert.equal(byKey["allocation_pending:actual_invoice_lines:il2"].title, "票据 INV-2 第 1 行票面金额未分配归属（残余 净 -180.00 CNY / 税 -20.00 CNY / 总 -200.00 CNY / 数量 -2）");
  assert.equal(byKey["allocation_pending:actual_invoice_lines:il3"].title, "票据 INV-2 第 2 行票面部分未分配归属（残余 净 -45.00 CNY / 税 -5.00 CNY / 总 -50.00 CNY）", "折让行数量效果恒 0，不显示数量；全部归属为 0 仍是部分未分配");
  assert.match(byKey["allocation_pending:invoice_allocations:al2"].title, /票据归属 INV-2 仅登记，未归属项目/, "归属行票头字段是 invoice，标题能带出真实票号");
  assert.deepEqual(byKey["price_missing:obligations:o1"].source, { entity: "obligations", id: "o1" });
  assert.equal(byKey["price_missing:delivery_lines:l6"], undefined, "残余按 BigInt 精确计算为 0.000 时不提醒");
  assert.equal(byKey["price_missing:obligations:o2"], undefined, "已有价格版本的义务不提醒");
  assert.equal(followupBoard(data, TODAY).metricIssues.length, 10);

  const unpriced = byKey["price_missing:obligations:o1"];
  const write = followUpIssue(data, unpriced, { assignee: "合成经办甲", dueDate: null, openedDate: TODAY });
  const op = onlyCases(write);
  assert.deepEqual([op.values.category, op.values.severity, op.values.project, op.values.package, op.values.source_entity, op.values.source_id, op.values.due_date], ["price_missing", "blocking", "p1", "k1", "obligations", "o1", null]);
  data = apply(data, write).data;
  // 共享指标模块走公开 openCase：同一事实同一类别只有一条案件
  assert.throws(() => openCase(data, { caseKey: issueCaseKey("price_missing", "obligations", "o1"), category: "price_missing", severity: "blocking", title: "缺价", assignee: null, dueDate: null, projectId: "p1", packageId: "k1", source: { entity: "obligations", id: "o1" }, openedDate: TODAY }), { code: "followup_case_exists" });
  assert.throws(() => openCase(data, { caseKey: "allocation_pending:obligations:o9", category: "allocation_pending", severity: "warning", title: "t", assignee: null, dueDate: null, projectId: null, packageId: null, source: null, openedDate: TODAY }), { code: "followup_source" });
  assert.throws(() => followUpIssue(data, { ...unpriced, caseKey: "verification_pending:obligations:o1" }, { assignee: null, dueDate: null, openedDate: TODAY }), { code: "followup_case_key" });
  // 未归属的提醒可以开案：归属保持为空，不算其他项目的纠偏
  const unassigned = onlyCases(followUpIssue(data, byKey["allocation_pending:invoice_allocations:al2"], { assignee: null, dueDate: null, openedDate: TODAY }));
  assert.deepEqual([unassigned.values.project, unassigned.values.package, unassigned.values.source_entity, unassigned.values.source_id], [null, null, "invoice_allocations", "al2"]);
  assert.equal(followupBoard(data, TODAY).issuesWithoutCase.filter(i => i.category === "price_missing").length, 1, "o1 已开案，l5 缺价仍待跟进");
});

test("纠偏结果须属于案件范围：不能关联其他项目/包件的红冲、改期或新版本；未分配结果与同项目结果允许", () => {
  let rows = scopeFixture();
  const open = (overrides, projectId = "p1", packageId = "k1") => {
    rows = apply(rows, openCase(rows, {
      caseKey: "invoice_dispute:k1:1", category: "invoice_dispute", severity: "blocking", title: "红票争议", assignee: "合成经办甲", dueDate: "2026-05-01",
      projectId, packageId, source: { entity: "invoice_requests", id: "r1" }, openedDate: TODAY, ...overrides,
    })).data;
    return rows.followup_cases.at(-1).id;
  };
  const close = (caseId, result) => closeCase(rows, caseId, { outcome: "已红冲重开", result, closedDate: "2026-04-20" });
  const caseId = open({});
  assert.throws(() => close(caseId, { entity: "invoice_adjustments", id: "adj1" }), { code: "followup_scope", message: "纠偏结果不属于案件范围：记录属于包件 k3，案件包件为 k1" });
  assert.throws(() => close(caseId, { entity: "delivery_plan_versions", id: "v2" }), { code: "followup_scope", message: "纠偏结果不属于案件范围：记录属于包件 k2，案件包件为 k1" });
  assert.throws(() => close(caseId, { entity: "agreements", id: "a2" }), { code: "followup_scope", message: "纠偏结果不属于案件范围：合同 a2 未绑定案件包件 k1" });
  assert.throws(() => close(caseId, { entity: "delivery_documents", id: "d5" }), { code: "followup_scope", message: "纠偏结果不属于案件范围：交付单 d5 的行不属于案件包件/项目" });
  assert.throws(() => close(caseId, { entity: "actual_invoices", id: "iv2" }), { code: "followup_scope" });
  assert.throws(() => close(caseId, { entity: "invoice_plan_versions", id: "iv9" }), { code: "followup_scope_unverified" });
  assert.throws(() => close(caseId, { entity: "price_versions", id: "pv1" }), { code: "followup_ref_unverified" });
  assert.deepEqual(followupScope(rows, { entity: "invoice_adjustments", id: "adj1" }), { kind: "row", projectId: "p2", packageId: "k3" });
  assert.deepEqual(followupScope(rows, { entity: "invoice_adjustments", id: "adj3" }), { kind: "row", projectId: "p1", packageId: "k2" });
  assert.equal(followupScope(rows, { entity: "invoice_plan_versions", id: "iv9" }).kind, "unverifiable");
  for (const [entity, id] of [["invoice_adjustments", "adj2"], ["delivery_plan_versions", "v1"], ["agreements", "a1"], ["delivery_documents", "d1"], ["delivery_documents", "d3"]]) {
    const op = onlyCases(close(caseId, { entity, id }));
    assert.deepEqual([op.values.result_entity, op.values.result_id, op.values.status], [entity, id, "closed"], id === "d3" ? "交付单按行归属，同项目其他包件的行允许" : undefined);
  }
  // 项目级案件：同项目其他包件的结果允许，其他项目拒绝
  const projectScoped = open({ caseKey: "invoice_dispute:p1:1" }, "p1", null);
  assert.equal(onlyCases(close(projectScoped, { entity: "invoice_adjustments", id: "adj3" })).values.result_id, "adj3");
  assert.throws(() => close(projectScoped, { entity: "invoice_adjustments", id: "adj1" }), { code: "followup_scope", message: "纠偏结果不属于案件范围：记录属于项目 p2，案件项目为 p1" });
  assert.throws(() => close(projectScoped, { entity: "agreements", id: "a2" }), { code: "followup_scope", message: "纠偏结果不属于案件范围：合同 a2 未绑定项目 p1 的包件" });
  // 无范围案件与未分配结果不受限（未分配不是其他项目的纠偏）
  const free = open({ caseKey: "manual:free" }, null, null);
  assert.equal(onlyCases(close(free, { entity: "invoice_adjustments", id: "adj1" })).values.result_id, "adj1");
  rows.invoice_allocations = [row("al2", { actual_line: null, invoice: "iv2", project: null, package: null, gross_amount: "-200" })];
  const withUnassigned = open({ caseKey: "manual:unassigned" });
  assert.equal(onlyCases(close(withUnassigned, { entity: "invoice_allocations", id: "al2" })).values.result_entity, "invoice_allocations");

  // 已落库的案件同样按范围核验并报告，不改源
  rows.followup_cases = [row("c9", { case_key: "invoice_dispute:k1:1", category: "invoice_dispute", severity: "blocking", status: "closed", project: "p1", package: "k1", title: "红票争议", assignee: null, due_date: "2026-05-01", source_entity: "invoice_requests", source_id: "r1", opened_date: TODAY, outcome: "已红冲", result_entity: "invoice_adjustments", result_id: "adj1", closed_date: "2026-04-20" })];
  const [stored] = followupCasesFromRows(rows);
  assert.deepEqual([stored.resultReachable, stored.issues], [true, ["纠偏结果不属于案件范围：记录属于包件 k3，案件包件为 k1"]]);
});

test("人工案件：开案/跟进/关闭只写 followup_cases 一行，来源与结果在授权范围内核验", () => {
  let data = fixture();
  const base = { caseKey: "manual:pm-001", category: "manual", severity: "info", title: "  核对客户联系人 ", assignee: "合成经办人", dueDate: "2026-04-30", projectId: "p1", packageId: null, source: {entity:"projects",id:"p1"}, openedDate: TODAY };
  assert.throws(() => openCase(data, { ...base, dueDate: null }), { code: "followup_due_required" }, "一般问题也必须记录办理责任期限");
  const general = openCase(data, base);
  const created = onlyCases(general);
  assert.deepEqual([created.kind, created.tempId, created.values.status, created.values.title, created.values.assignee, created.values.source_entity, created.values.package, created.values.due_date], ["create", "case", "open", "核对客户联系人", "合成经办人", "projects", null, "2026-04-30"]);
  data = apply(data, general).data;
  const caseId = data.followup_cases[0].id;
  const others = structuredClone(nonCases(data));

  assert.throws(() => openCase(data, { ...base, caseKey: "x", title: "t" }), { code: "followup_case_key" });
  assert.throws(() => openCase(data, { ...base, caseKey: "manual:bad key", title: "t" }), { code: "followup_case_key" });
  assert.throws(() => openCase(data, { ...base, caseKey: "stage_due:standard_stages:s1", category: "stage_due", severity: "blocking", title: "t", packageId: "k1", source: null }), { code: "followup_source" });
  assert.throws(() => openCase(data, { ...base, caseKey: "stage_due:standard_stages:s1", category: "stage_due", severity: "urgent", title: "t", packageId: "k1", source: { entity: "standard_stages", id: "s1" } }), { code: "followup_enum" });
  assert.throws(() => openCase(data, { ...base, caseKey: "stage_due:standard_stages:s9", category: "stage_due", severity: "blocking", title: "t", packageId: "k1", source: { entity: "standard_stages", id: "s9" } }), { code: "followup_ref_missing" });
  assert.throws(() => openCase(data, { ...base, caseKey: "manual:scope", title: "t", projectId: "p2", packageId: "k1" }), { code: "followup_scope" });
  assert.throws(() => openCase(data, { ...base, caseKey: "manual:other-package", title: "t", packageId: "k1", source: { entity: "standard_stages", id: "s1c" } }), { code: "followup_scope", message: "来源不属于案件范围：记录属于包件 k2，案件包件为 k1" });
  const unloaded = { ...data, delivery_documents: undefined };
  assert.throws(() => openCase(unloaded, { ...base, caseKey: "manual:doc", title: "t", projectId: null, source: { entity: "delivery_documents", id: "d1" } }), { code: "followup_ref_unverified" });
  assert.throws(() => openCase(data, { ...base, caseKey: "manual:host-task", title: "t", projectId: null, source: { entity: "host_tasks", id: "x" } }), { code: "followup_enum" });
  assert.throws(() => openCase(data, { ...base, caseKey: "manual:partial", title: "t", projectId: null, source: { entity: "packages" } }), { code: "followup_source" });
  assert.throws(() => openCase({ ...data, packages: undefined }, { ...base, caseKey: "manual:nopk", title: "t", packageId: "k1" }), { code: "followup_ref_unverified" });

  const progress = progressCase(data, caseId, { assignee: "合成经办乙", dueDate: "2026-04-30" });
  const progressed = onlyCases(progress);
  assert.equal(progressed.kind, "update");
  assert.equal(progressed.expectedDigest, "guard-" + caseId);
  assert.deepEqual(progressed.values, { status: "in_progress", assignee: "合成经办乙" }, "只写有变更的字段");
  data = apply(data, progress).data;
  assert.throws(() => progressCase(data, caseId, {}), { code: "followup_case_unchanged" });
  assert.throws(() => progressCase(data, caseId, { dueDate: null }), { code: "followup_due_required" });
  assert.throws(() => progressCase(data, caseId, { severity: "medium" }), { code: "followup_enum" });
  assert.throws(() => progressCase(data, "case_missing", {}), { code: "followup_ref_missing" });
  const retitled = progressCase(data, caseId, { severity: "warning", title: "核对客户联系人（已联系）" });
  assert.deepEqual(onlyCases(retitled).values, { severity: "warning", title: "核对客户联系人（已联系）" }, "已是跟进中时不重写状态");
  data = apply(data, retitled).data;

  assert.throws(() => closeCase(data, caseId, { outcome: " ", result: null, closedDate: TODAY }), { code: "followup_outcome" });
  assert.throws(() => closeCase(data, caseId, { outcome: "已处理", result: null, closedDate: "2026-04-01" }), { code: "followup_close_date" });
  assert.throws(() => closeCase(data, caseId, { outcome: "已处理", result: { entity: "packages", id: "k9" }, closedDate: TODAY }), { code: "followup_ref_missing" });
  assert.throws(() => closeCase(data, caseId, { outcome: "已处理", result: { entity: "packages" }, closedDate: TODAY }), { code: "followup_source" });
  const close = closeCase(data, caseId, { outcome: "已补写验收依据", result: { entity: "packages", id: "k1" }, closedDate: "2026-04-16" });
  assert.deepEqual(onlyCases(close).values, { status: "closed", outcome: "已补写验收依据", result_entity: "packages", result_id: "k1", closed_date: "2026-04-16" });
  data = apply(data, close).data;
  assert.throws(() => progressCase(data, caseId, { assignee: "合成经办丙" }), { code: "followup_case_closed" });
  assert.throws(() => closeCase(data, caseId, { outcome: "再次关闭", result: null, closedDate: TODAY }), { code: "followup_case_closed" });

  assert.deepEqual(nonCases(data), others, "开案、跟进、关闭都不改变来源行与任何余额");
  const [stored] = followupCasesFromRows(data);
  assert.deepEqual([stored.values.status, stored.sourceReachable, stored.resultReachable, stored.issues], ["closed", true, true, []]);
  assert.deepEqual([stored.values.result, stored.values.severityLabel, stored.values.categoryLabel, stored.values.statusLabel], [{ entity: "packages", id: "k1" }, "警告", "人工问题", "已关闭"]);
});

test("案件完整性在权限范围内校验：目标缺失、归属不一致、关闭缺结果均报告而不清洗", () => {
  const data = fixture();
  data.followup_cases = [
    row("c1", { case_key: "stage_due:standard_stages:s1", category: "stage_due", severity: "blocking", status: "open", project: "p1", package: "k1", title: "t", assignee: null, due_date: null, source_entity: "standard_stages", source_id: "s404", opened_date: TODAY, outcome: null, result_entity: null, result_id: null, closed_date: null }),
    row("c2", { case_key: "manual:mismatch", category: "manual", severity: "low", status: "closed", project: "p2", package: "k1", title: "t", assignee: null, due_date: null, source_entity: null, source_id: null, opened_date: "2026-04-10", outcome: null, result_entity: "delivery_documents", result_id: null, closed_date: "2026-04-01" }),
    row("c3", { case_key: "manual:unloaded", category: "manual", severity: "warning", status: "open", project: null, package: null, title: "t", assignee: null, due_date: TODAY, source_entity: "host_tasks", source_id: "x", opened_date: TODAY, outcome: null, result_entity: null, result_id: null, closed_date: null }),
    row("c4", { case_key: "BAD KEY", category: "other", severity: "urgent", status: "done", project: null, package: "k9", title: null, assignee: null, due_date: null, source_entity: null, source_id: "s1", opened_date: null, outcome: null, result_entity: null, result_id: null, closed_date: "2026-04-20" }),
  ];
  const cases = followupCasesFromRows(data);
  assert.deepEqual(cases[0].issues, ["来源记录 standard_stages/s404 不存在"]);
  assert.equal(cases[0].sourceReachable, false);
  assert.deepEqual(cases[1].issues, [
    "案件严重度无效：low（须为 info/warning/blocking）", "案件项目与包件归属不一致", "关闭日期早于开案日期", "纠偏结果实体与记录身份必须成对出现", "人工异常分类缺少办理责任期限", "已关闭但缺少处理结果",
  ]);
  assert.equal(cases[1].resultReachable, false);
  assert.deepEqual(cases[2].issues, ["来源实体不在允许范围：host_tasks"]);
  assert.equal(cases[2].sourceReachable, null);
  assert.deepEqual(cases[3].issues, [
    "案件键格式无效", "案件类别无效：other", "案件严重度无效：urgent（须为 info/warning/blocking）", "案件状态无效：done", "包件 k9 不存在", "缺少开案日期", "来源实体与记录身份必须成对出现", "未关闭却已有纠偏结果或关闭日期",
  ]);
  const partial = followupCasesFromRows({ followup_cases: data.followup_cases, packages: data.packages });
  assert.equal(partial[0].sourceReachable, null, "实体未读取时不能核验，报告 null 而非假装存在");
  assert.equal(partial[0].issues.length, 0);
  assert.equal(partial[1].issues.includes("已关闭但缺少处理结果"), true);
});

test("特殊条款按阶段基数投影，问题来源指向 special_stages；案件写入事务范围受仓内限制", () => {
  const data = fixture();
  data.special_terms.push(row("t3", { package: "k2", currency: "USD", total_ratio: "101.00", warranty_duration_value: null, warranty_duration_unit: null, warranty_start_rule: null, basis_reference: "a1" }));
  data.special_stages = [
    row("p1", { terms: "t3", name: "prepayment", ratio: "20.00", base_amount: "100.00", trigger: "signing", due_days: "0", bank_guarantee: false }),
    row("p2", { terms: "t3", name: "onDelivery", ratio: "30.00", base_amount: "200.00", trigger: "delivery", due_days: "0", bank_guarantee: true }),
    row("p3", { terms: "t3", name: "acceptance", ratio: "30.00", base_amount: "200.00", trigger: "pending", due_days: null, bank_guarantee: false }),
    row("p4", { terms: "t3", name: "audit", ratio: "10.00", base_amount: "0.00", trigger: "audit", due_days: "0", bank_guarantee: false }),
    row("p5", { terms: "t3", name: "warranty", ratio: "11.00", base_amount: "300.00", trigger: "explicit", due_days: "10", bank_guarantee: false }),
  ];
  const projection = packageFollowup(data, "k2", { kind: "special_terms", termsId: "t3" }, TODAY);
  assert.deepEqual(projection.stages.map(s => [s.amount, s.currency, s.dueDate]), [["20.00", "USD", "2026-01-01"], ["60.00", "USD", null], ["60.00", "USD", null], ["0.00", "USD", null], ["33.00", "USD", null]]);
  assert.equal(projection.stages[1].pendingReason, "交付事实缺失，期限待确认");
  assert.equal(projection.stages[2].pendingReason, "触发规则未约定");
  assert.equal(projection.stages[4].pendingReason, "约定日期事实缺失，期限待确认");
  const board = followupBoard(data, TODAY, { k1: selection, k2: { kind: "special_terms", termsId: "t3" } });
  assert.deepEqual(board.packageIssues.filter(i => i.packageId === "k2").map(i => i.caseKey), ["stage_due:special_stages:p1", "stage_pending:special_stages:p2", "stage_pending:special_stages:p3", "stage_pending:special_stages:p4", "stage_pending:special_stages:p5"]);
  assert.deepEqual(board.packageIssues.find(i => i.caseKey === "stage_pending:special_stages:p3").source, { entity: "special_stages", id: "p3" });
  assert.equal(board.packageIssues.filter(i => i.packageId === "k1").length, 7);

  assert.throws(() => transaction([]), /1 至 1000/);
  assert.throws(() => transaction(Array.from({ length: 1001 }, () => ({ entity: "followup_cases", kind: "create", tempId: "x", values: {} }))), /1 至 1000/);
  assert.deepEqual([...followupReadEntities].slice(0, 1), ["followup_cases"]);
  assert.ok(FOLLOWUP_SOURCE_ENTITIES.every(entity => followupReadEntities.includes(entity)), "案件可引用的实体都在授权读取清单内");
});

test("人工异常分类（缺陷/错发/质量/客户变更/票据争议/一般）必须记录办理责任期限；严重度采用 ExceptionRecord 现有取值", () => {
  const data = fixture();
  const base = { caseKey: "manual:x", category: "manual", severity: "warning", title: "到货铜排长度不足", assignee: "合成经办乙", dueDate: null, projectId: "p1", packageId: "k1", source: { entity: "packages", id: "k1" }, openedDate: TODAY };
  for (const category of FOLLOWUP_MANUAL_CATEGORIES) {
    assert.throws(() => openCase(data, { ...base, caseKey: `${category}:1`, category }), { code: "followup_due_required" }, category);
    const op = onlyCases(openCase(data, { ...base, caseKey: `${category}:1`, category, dueDate: "2026-05-01" }));
    assert.deepEqual([op.values.category, op.values.severity, op.values.due_date, op.values.source_entity], [category, "warning", "2026-05-01", "packages"]);
  }
  assert.deepEqual(FOLLOWUP_SEVERITIES, ["info", "warning", "blocking"]);
  assert.deepEqual(FOLLOWUP_CATEGORIES, [...FOLLOWUP_DERIVED_CATEGORIES, ...FOLLOWUP_MANUAL_CATEGORIES]);
  assert.throws(() => openCase(data, { ...base, caseKey: "manual:sev", severity: "medium" }), { code: "followup_enum" });
  for (const entity of ["actual_invoices", "invoice_adjustments", "delivery_plan_versions", "invoice_plan_versions", "delivery_lines", "invoice_requests", "invoice_allocations", "obligations"])
    assert.ok(FOLLOWUP_SOURCE_ENTITIES.includes(entity), `红冲/改期回链需要真实实体 ${entity}`);
  assert.throws(() => openCase(data, { ...base, dueDate: TODAY, source: null }), {code:"followup_source"});
  assert.throws(() => openCase(data, { ...base, dueDate: TODAY, assignee: "" }), {code:"followup_assignee"});
});

test("真实交付日期：跨包件合行按来源义务归属，只计正常用途正向行，按截至日截取；副本一致性对照全部已确认单据", () => {
  const data = fixture();
  data.obligations = [row("o1", { package: "k1" }), row("o2", { package: "k2" })];
  data.delivery_documents.push(row("d6", { document_no: "D6", phase: "delivery_confirmed", date: "2026-03-05" }), row("d7", { document_no: "D7", phase: "delivery_confirmed", date: "2026-06-01" }));
  // 合行（package=null）经 delivery_sources.owner_line → obligations.package 归属：l6 同时交付 k1/k2；l7 退回不是交付事实；l8 无来源归属不猜；l9 单包件行
  data.delivery_lines.push(
    row("l6", { document: "d6", package: null, purpose: "normal" }),
    row("l7", { document: "d6", package: null, purpose: "salesReturn" }),
    row("l8", { document: "d6", package: null, purpose: "normal" }),
    row("l9", { document: "d7", package: "k1", purpose: "normal" }),
  );
  data.delivery_sources = [row("s6", { owner_line: "l6", obligation: "o1" }), row("s7", { owner_line: "l6", obligation: "o2" }), row("s8", { owner_line: "l7", obligation: "o2" }), row("s9", { owner_line: "l8", obligation: null })];
  const docs = (id, asOf) => deliveryFact(data, id, asOf).documents.map(d => [d.id, d.date]);
  assert.deepEqual(docs("k1"), [["d1", "2026-02-10"], ["d6", "2026-03-05"], ["d7", "2026-06-01"]]);
  assert.deepEqual(docs("k2"), [["d6", "2026-03-05"]], "合行经来源义务把 D6 交付事实带给 k2；退回行 l7 不计；无来源的 l8 不归属任何包件");
  assert.deepEqual([deliveryFact(data, "k1").date, deliveryFact(data, "k1").firstDate, deliveryFact(data, "k1").pendingReason], ["2026-06-01", "2026-02-10", null]);
  // 截至日 2026-04-15：D7（6 月）尚未发生，不计入；副本一致性仍对照全部已确认单据
  const asOf = deliveryFact(data, "k1", TODAY);
  assert.deepEqual([asOf.date, asOf.firstDate, asOf.documents.map(d => d.id), asOf.pendingReason], ["2026-03-05", "2026-02-10", ["d1", "d6"], null]);
  data.packages[0].values.delivery_date = "2026-06-01";
  assert.equal(deliveryFact(data, "k1", TODAY).mismatch, false, "副本与某张已确认单据一致即可，不因截至日排除而误报");
  data.packages[0].values.delivery_date = "2026-02-01";
  assert.equal(deliveryFact(data, "k1", TODAY).mismatch, true);
  // 包件跟进把 today 作为截至日：交付里程碑只看截至日内事实，到期日由 2026-03-05 起算
  const followup = packageFollowup(data, "k1", selection, TODAY);
  assert.deepEqual([followup.milestones.delivery.date, followup.stages.find(s => s.name === "onDelivery").dueDate], ["2026-03-05", "2026-04-04"]);
  // 只有晚于截至日的单据：日期为空并说明原因，而不是拿未来单据或副本顶替；不给截至日则照常计入
  const deferred = structuredClone(data);
  deferred.delivery_lines = deferred.delivery_lines.filter(l => l.values.document === "d7");
  assert.deepEqual([deliveryFact(deferred, "k1", TODAY).date, deliveryFact(deferred, "k1", TODAY).documents.length, deliveryFact(deferred, "k1", TODAY).pendingReason], [null, 0, "已确认交付单 D7 日期晚于截至日 2026-04-15，尚未计入"]);
  assert.equal(deliveryFact(deferred, "k1").date, "2026-06-01");
  assert.throws(() => deliveryFact(deferred, "k1", "2026-13-01"), "非法截至日必须拒绝");
  // 只有退回行：不是交付事实
  const returnsOnly = structuredClone(data);
  returnsOnly.delivery_lines = returnsOnly.delivery_lines.filter(l => l.values.document === "d6");
  returnsOnly.delivery_lines.find(l => l.id === "l6").values.purpose = "salesReturn";
  assert.equal(deliveryFact(returnsOnly, "k1").pendingReason, "已确认交付单中没有正常用途（normal）的正向交付行");
  const orphan = structuredClone(data);
  orphan.delivery_lines = orphan.delivery_lines.filter(l => l.id === "l8");
  assert.equal(deliveryFact(orphan, "k1").pendingReason, "真实交付单缺失（不以包件记录的交付日期代替）");
});

test("有 owner_line 的 delivery_sources 按真实义务取得包件并保留行项目快照：其他包件来源的开案与关案被拒绝", () => {
  const data = fixture();
  data.obligations = [row("o1", { package: "k1" }), row("o2", { package: "k2" })];
  data.delivery_documents.push(row("d6", { document_no: "D6", phase: "delivery_confirmed", date: "2026-03-05" }));
  // 合行 l6：package=null、保留项目快照 p1；来源 s6→o1(k1)、s7→o2(k2)、s10 无义务、s11 义务不存在。l1 是 k1 单包件行，s1 的义务缺失。
  data.delivery_lines.push(row("l6", { document: "d6", package: null, project: "p1", purpose: "normal" }));
  data.delivery_sources = [
    row("s1", { owner_line: "l1", obligation: "o9" }),
    row("s6", { owner_line: "l6", obligation: "o1" }),
    row("s7", { owner_line: "l6", obligation: "o2" }),
    row("s10", { owner_line: "l6", obligation: null }),
    row("s11", { owner_line: "l6", obligation: "o9" }),
  ];
  // 归属：来源的包件来自真实义务而不是合行；项目保留行快照
  assert.deepEqual(followupScope(data, { entity: "delivery_sources", id: "s6" }), { kind: "row", projectId: "p1", packageId: "k1" });
  assert.deepEqual(followupScope(data, { entity: "delivery_sources", id: "s7" }), { kind: "row", projectId: "p1", packageId: "k2" }, "合行上的来源各自归属自己义务的包件，不再混成行级 p1/无包件");
  assert.deepEqual(followupScope(data, { entity: "delivery_sources", id: "s1" }), { kind: "row", projectId: "p1", packageId: "k1" }, "单包件行的来源义务缺失：仍按行包件");
  assert.deepEqual(followupScope(data, { entity: "delivery_sources", id: "s10" }), { kind: "row", projectId: "p1", packageId: null }, "无义务：保留行项目快照，不猜包件");
  assert.equal(followupScope(data, { entity: "delivery_sources", id: "s11" }).kind, "unverifiable", "合行上义务不存在：包件不可核验，不回落成行级归属");
  const moved = structuredClone(data);
  moved.packages.find(p => p.id === "k2").values.project = null;
  assert.deepEqual(followupScope(moved, { entity: "delivery_sources", id: "s7" }), { kind: "row", projectId: "p1", packageId: "k2" }, "项目取行项目快照，不随包件项目缺失而丢失");
  // 开案：k1 案件不能引用 k2 的来源；同包件与同项目允许
  const base = { caseKey: "manual:merged-source", category: "manual", severity: "info", title: "合行来源", assignee: "经办人", dueDate: "2026-04-30", openedDate: TODAY };
  moved.packages.find(pkg => pkg.id === "k2").values.project = "p2";
  for (const entity of ["delivery_lines", "invoice_requests", "actual_invoices", "invoice_allocations"]) {
    (moved[entity] ??= []).push(row("historical", { project: "p1", package: "k2" }));
    assert.deepEqual(followupScope(moved, { entity, id: "historical" }), { kind: "row", projectId: "p1", packageId: "k2" });
  }
  const historical = { ...base, packageId: null, source: { entity: "delivery_sources", id: "s7" } };
  assert.equal(onlyCases(openCase(moved, { ...historical, projectId: "p1" })).kind, "create");
  assert.throws(() => openCase(moved, { ...historical, projectId: "p2" }), { code: "followup_scope" });
  assert.throws(() => openCase(data, { ...base, projectId: "p1", packageId: "k1", source: { entity: "delivery_sources", id: "s7" } }), { code: "followup_scope", message: "来源不属于案件范围：记录属于包件 k2，案件包件为 k1" });
  assert.throws(() => openCase(data, { ...base, projectId: "p1", packageId: "k1", source: { entity: "delivery_sources", id: "s11" } }), { code: "followup_scope_unverified", message: "来源归属无法核验：obligations 记录 o9 不存在" });
  const opened = openCase(data, { ...base, projectId: "p1", packageId: "k1", source: { entity: "delivery_sources", id: "s6" } });
  assert.deepEqual([onlyCases(opened).kind, onlyCases(opened).values.package, onlyCases(opened).values.source_entity, onlyCases(opened).values.source_id], ["create", "k1", "delivery_sources", "s6"]);
  assert.equal(onlyCases(openCase(data, { ...base, caseKey: "manual:project-only", projectId: "p1", packageId: null, source: { entity: "delivery_sources", id: "s7" } })).kind, "create", "项目级案件允许同项目的其他包件来源");
  // 关案：k1 案件不能把 k2 的来源记为纠偏结果
  const rows = apply(data, opened).data, caseId = rows.followup_cases[0].id, close = { outcome: "已核对来源", closedDate: "2026-04-20" };
  assert.throws(() => closeCase(rows, caseId, { ...close, result: { entity: "delivery_sources", id: "s7" } }), { code: "followup_scope", message: "纠偏结果不属于案件范围：记录属于包件 k2，案件包件为 k1" });
  assert.throws(() => closeCase(rows, caseId, { ...close, result: { entity: "delivery_sources", id: "s11" } }), { code: "followup_scope_unverified" });
  assert.deepEqual(onlyCases(closeCase(rows, caseId, { ...close, result: { entity: "delivery_sources", id: "s6" } })).values, { status: "closed", outcome: "已核对来源", result_entity: "delivery_sources", result_id: "s6", closed_date: "2026-04-20" });
  // 已存案件引用了其他包件来源：完整性校验报告而不清洗
  const stored = structuredClone(rows);
  Object.assign(stored.followup_cases[0].values, { status: "closed", outcome: "已核对来源", result_entity: "delivery_sources", result_id: "s7", closed_date: "2026-04-20" });
  const [reported] = followupCasesFromRows(stored);
  assert.deepEqual([reported.issues, reported.resultReachable, stored.followup_cases[0].values.result_id], [["纠偏结果不属于案件范围：记录属于包件 k2，案件包件为 k1"], true, "s7"]);
});

test("来源为开票申请行 / 申请来源 / 处置的人工案件：父记录有项目 + 合同、无包件时合同随项目级归属继承、按合同可筛；无合同 / 有包件 / 不可核验不给合同", () => {
  const data = fixture();
  data.agreements.push(row("a2", { code: "A2", currency: "CNY", sign_date: "2026-02-01" }));
  // r7：项目快照 + 合同、无包件；r8：只有项目快照；r9：包件 + 项目 + 合同（有包件按包件）；r10：合同级（无项目 / 无包件）
  data.invoice_requests = [
    row("r7", { request_no: "R7", status: "draft", project: "p1", package: null, agreement: "a1" }),
    row("r8", { request_no: "R8", status: "draft", project: "p1", package: null, agreement: null }),
    row("r9", { request_no: "R9", status: "draft", project: "p1", package: "k1", agreement: "a1" }),
    row("r10", { request_no: "R10", status: "draft", project: null, package: null, agreement: "a2" }),
  ];
  data.invoice_request_lines = [row("rl7", { request: "r7" }), row("rl8", { request: "r8" }), row("rl9", { request: "r9" }), row("rl10", { request: "r10" })];
  // 申请来源：自身未归属 → 经 request_line → 申请行 → 申请；自身带项目 + 合同；自身带包件
  data.invoice_request_sources = [
    row("src7", { request_line: "rl7", project: null, package: null, agreement: null }),
    row("src7own", { request_line: "rl8", project: "p1", package: null, agreement: "a2" }),
    row("src9", { request_line: "rl9", project: "p1", package: "k1", agreement: "a1" }),
  ];
  // 处置依据：经 request / request_source 回链；票据归属项目快照 + 合同；票面行 → 票头（合同级）
  data.invoice_adjustments = [row("adj7", { request: "r7" }), row("adjSrc7", { request: null, request_source: "src7" })];
  data.invoice_allocations = [row("al7", { project: "p1", package: null, agreement: "a1" })];
  data.actual_invoices = [row("iv7", { invoice_no: "INV-7", direction: "blue", package: null, agreement: "a1" })];
  data.actual_invoice_lines = [row("il7", { invoice: "iv7" })];
  const PROJECT_A1 = { kind: "row", projectId: "p1", packageId: null, agreementId: "a1" };
  // 归属：项目级附带记录自带合同；申请行 / 申请来源（自身未归属时经申请行）/ 处置 / 票面行经真实外键继承同一归属；
  // 有包件 / 无合同的项目快照不带合同字段（包件级与无合同的深相等保持原形）；来源自带的合同优先于申请行的合同
  assert.deepEqual(followupScope(data, { entity: "invoice_requests", id: "r7" }), PROJECT_A1);
  assert.deepEqual(followupScope(data, { entity: "invoice_request_lines", id: "rl7" }), PROJECT_A1, "申请行继承父申请的项目 + 合同");
  assert.deepEqual(followupScope(data, { entity: "invoice_request_sources", id: "src7" }), PROJECT_A1, "来源自身未归属：经申请行继承");
  assert.deepEqual(followupScope(data, { entity: "invoice_adjustments", id: "adj7" }), PROJECT_A1, "处置经申请回链");
  assert.deepEqual(followupScope(data, { entity: "invoice_adjustments", id: "adjSrc7" }), PROJECT_A1, "处置经申请来源回链");
  assert.deepEqual(followupScope(data, { entity: "invoice_allocations", id: "al7" }), PROJECT_A1);
  assert.deepEqual(followupScope(data, { entity: "invoice_request_lines", id: "rl8" }), { kind: "row", projectId: "p1", packageId: null }, "只有项目快照：不带合同字段");
  assert.deepEqual(followupScope(data, { entity: "invoice_request_lines", id: "rl9" }), { kind: "row", projectId: "p1", packageId: "k1" }, "有包件按包件：不带合同字段");
  assert.deepEqual(followupScope(data, { entity: "invoice_request_sources", id: "src9" }), { kind: "row", projectId: "p1", packageId: "k1" });
  assert.deepEqual(followupScope(data, { entity: "invoice_request_sources", id: "src7own" }), { kind: "row", projectId: "p1", packageId: null, agreementId: "a2" }, "来源自带合同优先于申请行的合同");
  assert.deepEqual(followupScope(data, { entity: "invoice_request_lines", id: "rl10" }), { kind: "agreement", agreementId: "a2" }, "合同级申请：申请行继承合同级归属");
  // 看板按合同筛选：合同随归属继承（不重查记录）；有包件 / 无合同 / 记录不存在 / 父实体未读取 → null
  const agreementOf = (rows, entity, id) => followupAgreement(rows, { entity, id });
  for (const [entity, id] of [["invoice_requests", "r7"], ["invoice_request_lines", "rl7"], ["invoice_request_sources", "src7"], ["invoice_adjustments", "adj7"], ["invoice_adjustments", "adjSrc7"], ["invoice_allocations", "al7"]]) {
    assert.equal(agreementOf(data, entity, id), "a1", `${entity}/${id} 按合同可筛`);
  }
  assert.equal(agreementOf(data, "invoice_request_lines", "rl10"), "a2"); assert.equal(agreementOf(data, "actual_invoice_lines", "il7"), "a1");
  assert.equal(agreementOf(data, "invoice_request_sources", "src7own"), "a2");
  for (const [entity, id] of [["invoice_requests", "r8"], ["invoice_request_lines", "rl8"], ["invoice_requests", "r9"], ["invoice_request_lines", "rl9"], ["invoice_request_sources", "src9"], ["invoice_request_lines", "rl404"]]) {
    assert.equal(agreementOf(data, entity, id), null, `${entity}/${id} 不给合同`);
  }
  assert.equal(followupAgreement(data, null), null);
  assert.equal(followupAgreement({ ...data, invoice_requests: undefined }, { entity: "invoice_request_lines", id: "rl7" }), null, "父申请实体未读取：归属不可核验，不猜合同");
  // 真实 openCase：含合同 / 不含合同 / 有包件的项目级人工案件与无范围案件，来源冻结为申请行 / 申请来源；看板按冻结来源解析合同
  const base = { caseKey: "manual:rl", category: "invoice_dispute", severity: "warning", title: "申请行争议", assignee: "经办人", dueDate: "2026-04-30", projectId: "p1", packageId: null, openedDate: TODAY };
  let rows = apply(data, openCase(data, { ...base, caseKey: "manual:rl7", source: { entity: "invoice_request_lines", id: "rl7" } })).data;
  rows = apply(rows, openCase(rows, { ...base, caseKey: "manual:rl8", source: { entity: "invoice_request_lines", id: "rl8" } })).data;
  rows = apply(rows, openCase(rows, { ...base, caseKey: "manual:rl9", source: { entity: "invoice_request_lines", id: "rl9" } })).data;
  rows = apply(rows, openCase(rows, { ...base, caseKey: "manual:src7", projectId: null, source: { entity: "invoice_request_sources", id: "src7" } })).data;
  const cases = followupCasesFromRows(rows);
  assert.deepEqual(cases.map(item => item.issues), [[], [], [], []], "同项目的申请行来源与无范围案件都通过范围核验");
  assert.deepEqual(cases.map(item => followupAgreement(rows, item.values.source)), ["a1", null, null, "a1"], "含合同的按合同可筛（含有项目快照与无范围案件）；不含合同 / 有包件的不凭同项目归入");
});

test("票面归属残余按 domain actualLineEffects 最小真实载体减逐行真实归属份额（不构造域对象）：部分分配/超过票面/幅值约定/更正后最新票面/截至日/不可核验字段，不再只看是否有归属", () => {
  const allocationKeys = (data, asOf = TODAY) => deriveMetricIssues(data, asOf).filter(i => /^allocation_pending:(actual_invoice_lines|invoice_allocations):/.test(i.caseKey)).map(i => i.caseKey);
  const titles = (data, asOf = TODAY) => Object.fromEntries(deriveMetricIssues(data, asOf).map(i => [i.caseKey, i.title]));
  let data = metricFixture();
  assert.deepEqual(allocationKeys(data), ["allocation_pending:actual_invoice_lines:il2", "allocation_pending:actual_invoice_lines:il3", "allocation_pending:invoice_allocations:al2"], "全额归属的 il1 不提醒");
  // 部分分配：600/1000 → 残余 400 与票面效果同号
  Object.assign(data.invoice_allocations[0].values, { quantity: "6", net_amount: "54000", tax_amount: "6000", gross_amount: "60000" });
  assert.equal(titles(data)["allocation_pending:actual_invoice_lines:il1"], "票据 INV-1 第 1 行票面部分未分配归属（残余 净 360.00 CNY / 税 40.00 CNY / 总 400.00 CNY / 数量 4）");
  // 归属超过票面：1500/1000 → 残余与票面效果反号
  Object.assign(data.invoice_allocations[0].values, { quantity: "15", net_amount: "135000", tax_amount: "15000", gross_amount: "150000" });
  assert.equal(titles(data)["allocation_pending:actual_invoice_lines:il1"], "票据 INV-1 第 1 行票面归属超过票面（残余 净 -450.00 CNY / 税 -50.00 CNY / 总 -500.00 CNY / 数量 -5）");
  // 更正（域内 correctInvoice 就地改写票面行与归属，票头 latest_evidence 指向）：票面改为 800 后原 1000 归属变成超过票面 → 残余跟随最新有效票面
  Object.assign(data.invoice_allocations[0].values, { quantity: "10", net_amount: "90000", tax_amount: "10000", gross_amount: "100000" });
  data.invoice_adjustments = [row("adjC", { type: "correctInvoice", actual_invoice: "iv1", evidence: "E-1", date: "2026-04-01" })];
  data.actual_invoices[0].values.latest_evidence = "adjC";
  Object.assign(data.actual_invoice_lines[0].values, { quantity: "8", net_amount: "72000", tax_amount: "8000", gross_amount: "80000" });
  assert.equal(titles(data)["allocation_pending:actual_invoice_lines:il1"], "票据 INV-1 第 1 行票面归属超过票面（残余 净 -180.00 CNY / 税 -20.00 CNY / 总 -200.00 CNY / 数量 -2）");
  // 幅值约定：红票载体存正幅值、效果取负一次；归属保存效果（红为负）→ 按效果算残余
  data = metricFixture();
  data.actual_invoices[1].values.sign_convention = "magnitude";
  Object.assign(data.actual_invoice_lines[1].values, { quantity: "2", net_amount: "18000", tax_amount: "2000", gross_amount: "20000", red_kind: "physicalReturn" });
  Object.assign(data.actual_invoice_lines[2].values, { net_amount: "4500", tax_amount: "500", gross_amount: "5000" });
  data.invoice_allocations.push(row("al4", { actual_line: "il2", invoice: "iv2", project: "p1", package: "k2", quantity: "-1", net_amount: "-9000", tax_amount: "-1000", gross_amount: "-10000", original_blue_allocation: null }));
  assert.equal(titles(data)["allocation_pending:actual_invoice_lines:il2"], "票据 INV-2 第 1 行票面部分未分配归属（残余 净 -90.00 CNY / 税 -10.00 CNY / 总 -100.00 CNY / 数量 -1）");
  assert.equal(titles(data)["allocation_pending:actual_invoice_lines:il3"], "票据 INV-2 第 2 行票面部分未分配归属（残余 净 -45.00 CNY / 税 -5.00 CNY / 总 -50.00 CNY）");
  // 截至日：票据业务日期晚于截至日 → 尚未发生，不开案；不传截至日则照常
  data = metricFixture();
  data.actual_invoices[1].values.date = "2026-05-01";
  assert.deepEqual(allocationKeys(data), [], "iv2 晚于截至日：il2/il3/al2 都不提前开案");
  assert.deepEqual(allocationKeys(data, null), ["allocation_pending:actual_invoice_lines:il2", "allocation_pending:actual_invoice_lines:il3", "allocation_pending:invoice_allocations:al2"]);
  assert.ok(!followupBoard(data, TODAY).metricIssues.some(i => /:(il2|il3|al2)$/.test(i.caseKey)));
  // 交付单/开票申请业务日期晚于截至日同样不提前开案
  data = metricFixture();
  data.delivery_documents[0].values.date = "2026-06-01";
  data.delivery_documents[1].values.date = "2026-06-01";
  data.invoice_requests[0].values.date = "2026-06-01";
  assert.ok(!followupBoard(data, TODAY).metricIssues.some(i => /:(l1|l5|l6|r1|d2)$/.test(i.caseKey)), "D1 行、草稿申请 R1、草稿交付单 D2 日期晚于截至日");
  assert.deepEqual(deriveMetricIssues(data).map(i => i.caseKey).filter(key => /:(l1|l5|r1|d2)$/.test(key)), ["allocation_pending:delivery_lines:l1", "price_missing:delivery_lines:l5", "allocation_pending:delivery_lines:l5", "verification_pending:invoice_requests:r1", "verification_pending:delivery_documents:d2"]);
  // 字段非法/不可解析：不猜符号与金额；无归属且票面非零仍可判定未分配，其余标为无法核验；归属指向的行仅是不可核验（存在）时不误报悬空
  const dirty = metricFixture();
  dirty.actual_invoices[0].values.sign_convention = null;
  dirty.invoice_allocations[0].values.actual_line = null;
  dirty.actual_invoice_lines[2].values.gross_amount = "abc"; // il3 有归属 al3 指向：金额不可解析 → 无法核验（而不是假报未分配）
  const dirtyTitles = titles(dirty);
  assert.equal(dirtyTitles["allocation_pending:actual_invoice_lines:il1"], "票据 INV-1 第 1 行票面金额未分配归属", "没有归属记录且票面非零：即使票头非法也能确定未分配");
  assert.match(deriveMetricIssues(dirty, TODAY).find(i => i.caseKey === "allocation_pending:actual_invoice_lines:il1").detail, /direction\/sign_convention 缺失或非法/);
  assert.equal(dirtyTitles["allocation_pending:actual_invoice_lines:il3"], "票据 INV-2 第 2 行票面归属残余无法核验（票面行 gross_amount 不可解析：gross_amount 必须是整数最小单位字符串：\"abc\"）");
  assert.equal(dirtyTitles["allocation_pending:invoice_allocations:al1"], undefined);
  assert.equal(dirtyTitles["verification_pending:actual_invoice_lines:il2"], "红票 票据 INV-2 第 1 行未分类（折让/退货）", "红票未分类与残余口径独立");
  dirty.invoice_allocations.push(row("al9", { actual_line: "il404", invoice: "iv2", project: "p1", package: "k2", quantity: "1", net_amount: "1", tax_amount: "0", gross_amount: "1" }));
  assert.equal(titles(dirty)["allocation_pending:invoice_allocations:al9"], "票据归属 al9 指向的票面行不存在（待核对）");
  // 原生 order 为 number：序号直接显示，不再因 authority_field 阻断整个总览；非法值显示 ? 而不猜
  const numbered = metricFixture();
  numbered.actual_invoice_lines[1].values.order = 7;
  numbered.delivery_lines[0].values.order = 3;
  numbered.delivery_lines[1].values.order = "x";
  const numberedTitles = titles(numbered);
  assert.equal(numberedTitles["allocation_pending:actual_invoice_lines:il2"], "票据 INV-2 第 7 行票面金额未分配归属（残余 净 -180.00 CNY / 税 -20.00 CNY / 总 -200.00 CNY / 数量 -2）");
  assert.equal(numberedTitles["allocation_pending:delivery_lines:l1"], "交付单 D1 第 3 行数量 10 部分未分配来源（残余 6）");
  assert.equal(numberedTitles["price_missing:delivery_lines:l5"], "已确认交付单 D1 第 ? 行单价未知（缺价）");
});

test("五阶段名称须完整、唯一且正确命名：重名/未知名称/多余行都是脏历史，真实阻断而不按位置猜顺序", () => {
  const message = "所选条款版本阶段不完整或命名不合法，不能用于跟进投影：";
  const renamed = fixture();
  renamed.standard_stages.find(s => s.id === "s5").values.name = "audit"; // 5 行但 audit 重复、缺 warranty
  assert.throws(() => packageFollowup(renamed, "k1", selection, TODAY), { code: "terms_incomplete", message: message + "缺少 warranty；重复 audit" });
  const unknown = fixture();
  unknown.standard_stages.find(s => s.id === "s2").values.name = "on_delivery"; // 大小写/别名都不接受
  assert.throws(() => packageFollowup(unknown, "k1", selection, TODAY), { code: "terms_incomplete", message: message + "缺少 onDelivery；未知名称 on_delivery" });
  const extra = fixture();
  extra.standard_stages.push(row("s5x", { terms: "t1", name: "warranty", ratio: "0.00", trigger: "warranty_end", due_days: "0", bank_guarantee: false }));
  assert.throws(() => packageFollowup(extra, "k1", selection, TODAY), { code: "terms_incomplete", message: message + "重复 warranty" });
  const shuffled = fixture();
  shuffled.standard_stages = [...shuffled.standard_stages].reverse();
  assert.deepEqual(packageFollowup(shuffled, "k1", selection, TODAY).stages.map(s => [s.name, s.stageId]), [["prepayment", "s1"], ["onDelivery", "s2"], ["acceptance", "s3"], ["audit", "s4"], ["warranty", "s5"]], "名称齐全唯一时按名称排序，不按行位置");
  const special = fixture();
  special.special_terms.push(row("t3", { package: "k2", currency: "USD", total_ratio: "100.00", warranty_duration_value: null, warranty_duration_unit: null, warranty_start_rule: null, basis_reference: "a1" }));
  special.special_stages = ["prepayment", "onDelivery", "acceptance", "audit", "audit"].map((name, i) => row(`p${i + 1}`, { terms: "t3", name, base_amount: "100.00", ratio: "20.00", trigger: "signing", due_days: "0", bank_guarantee: false }));
  assert.throws(() => packageFollowup(special, "k2", { kind: "special_terms", termsId: "t3" }, TODAY), { code: "terms_incomplete", message: message + "缺少 warranty；重复 audit" }, "特殊条款同样校验");
});

test("百分数文本精确转领域比例，不走浮点", () => {
  assert.equal(percentToRatio("10.00"), "0.10");
  assert.equal(percentToRatio("33.33"), "0.3333");
  assert.equal(percentToRatio("0.00"), "0.00");
  assert.equal(percentToRatio("100.00"), "1.00");
  assert.throws(() => percentToRatio("1.234"), { code: "decimal_scale" });
  assert.throws(() => percentToRatio("-1.00"), { code: "decimal_negative" });
});

test("条款复盘按绑定日和原始事件日推算，到期日在将来仍可展示", () => {
  const data = metricFixture();
  data.agreements[0].values.sign_date = "2026-12-01";
  Object.assign(data.package_agreement_bindings[0].values, { state: "bound", bound_date: "2027-01-15" });
  Object.assign(data.packages[0].values, {
    acceptance_date: "2027-02-02", acceptance_evidence: "合成验收单",
    audit_date: "2027-02-05", audit_evidence: "合成审计单",
  });
  for (const stage of data.standard_stages.filter(row => row.values.terms === "t1")) stage.values.due_days = "5";
  const original = structuredClone(data);
  const boardAt = date => followupBoard(data, date, { k1: selection });
  const before = boardAt("2026-12-20");
  const [pkg] = before.packages;
  assert.deepEqual(pkg.terms, selection);
  assert.deepEqual(pkg.stages.map(stage => stage.dueDate), [null, "2026-02-15", null, null, null]);
  assert.match(pkg.stages[0].pendingReason, /绑定日期 2027-01-15 晚于截至日 2026-12-20/);
  assert.match(pkg.stages[2].pendingReason, /验收日期 2027-02-02 晚于截至日 2026-12-20/);
  assert.deepEqual([pkg.milestones.signing.date, pkg.milestones.acceptance.date, pkg.milestones.acceptance.evidence], ["2026-12-01", "2027-02-02", "合成验收单"]);
  assert.deepEqual([pkg.warranty.startDate, pkg.warranty.dueDate], [null, null]);
  assert.match(pkg.warranty.pendingReason, /验收日期 2027-02-02 晚于截至日/);
  assert.ok(!before.packageIssues.some(issue => issue.caseKey === "stage_due:standard_stages:s1"));
  assert.match(before.packageIssues.find(issue => issue.caseKey === "stage_pending:standard_stages:s5").title, /验收日期 2027-02-02 晚于截至日/);

  const bindingDay = boardAt("2027-01-15").packages[0];
  assert.deepEqual([bindingDay.stages[0].dueDate, bindingDay.stages[0].overdue], ["2026-12-06", true]);
  assert.equal(boardAt("2027-02-01").packages[0].stages[2].dueDate, null);
  const acceptanceDay = boardAt("2027-02-02").packages[0];
  assert.deepEqual([acceptanceDay.warranty.startDate, acceptanceDay.warranty.dueDate], ["2027-02-02", "2028-02-02"]);
  assert.deepEqual(acceptanceDay.stages.slice(2).map(stage => [stage.dueDate, stage.overdue, stage.nominal]), [
    ["2027-02-07", false, false], [null, null, false], ["2028-02-07", false, true],
  ]);
  assert.equal(boardAt("2027-02-05").packages[0].stages[3].dueDate, "2027-02-10");
  assert.equal(boardAt("2027-02-07").packages[0].stages[2].overdue, false);
  assert.equal(boardAt("2027-02-08").packages[0].stages[2].overdue, true);
  assert.deepEqual(boardAt("2026-12-20"), before, "往返复盘结果一致");
  assert.deepEqual(data, original, "复盘不会改写当前事实和条款版本");
});

test("条款复盘保留无日期旧绑定口径，未来签订和无效绑定不能推出到期", () => {
  const data = fixture();
  data.agreements[0].values.sign_date = "2026-12-31";
  const signingStage = date => packageFollowup(data, "k1", selection, date).stages[0];
  assert.equal(signingStage("2026-12-30").dueDate, null);
  assert.match(signingStage("2026-12-30").pendingReason, /签订日期 2026-12-31 晚于截至日/);
  assert.equal(signingStage("2026-12-31").dueDate, "2027-01-30", "无日期旧绑定沿用原口径");
  const binding = data.package_agreement_bindings[0].values;
  binding.state = "draft";
  assert.equal(signingStage("2026-12-31").dueDate, null);
  assert.match(signingStage("2026-12-31").pendingReason, /绑定未生效/);
  binding.state = "bound";
  binding.bound_date = "2026-02-30";
  assert.equal(signingStage("2026-12-31").dueDate, null);
  assert.match(signingStage("2026-12-31").pendingReason, /绑定日期.*无效/);
  binding.bound_date = "2026-12-30";
  binding.agreement = "missing-agreement";
  assert.equal(signingStage("2026-12-31").dueDate, null);
  assert.match(signingStage("2026-12-31").pendingReason, /找不到所绑定的合同/);
  data.package_agreement_bindings.shift();
  assert.equal(signingStage("2026-12-31").dueDate, null);
  assert.match(signingStage("2026-12-31").pendingReason, /未记录合同绑定/);
  assert.equal(packageFollowup(data, "k2", { kind: "standard_terms", termsId: "t2" }, "2026-12-31").stages[0].dueDate, "2027-01-30");
});

test("条款复盘区分未记录、晚于截至日、缺依据和无效约定", () => {
  const data = fixture();
  data.standard_terms[0].values.warranty_start_rule = "explicit";
  const stage = data.standard_stages[1];
  stage.values.trigger = "explicit";
  const at = date => packageFollowup(data, "k1", selection, date);
  assert.match(at("2026-12-30").stages[1].pendingReason, /约定日期事实缺失/);

  data.packages[0].values.explicit_start_date = "2026-12-31";
  const before = at("2026-12-30");
  assert.match(before.stages[1].pendingReason, /约定起算日期 2026-12-31 晚于截至日/);
  assert.deepEqual(before.stages[1].missingEvidence, []);
  assert.ok(!followupBoard(data, "2026-12-30").packageIssues.some(issue => issue.caseKey === "evidence_missing:packages:k1:explicit_start"));
  const sameDay = at("2026-12-31");
  assert.match(sameDay.stages[1].pendingReason, /约定起算日期 2026-12-31.*缺少依据/);
  assert.deepEqual(sameDay.stages[1].missingEvidence, ["explicit_start"]);
  assert.match(sameDay.warranty.pendingReason, /缺少依据/);
  assert.ok(followupBoard(data, "2026-12-31").packageIssues.some(issue => issue.caseKey === "evidence_missing:packages:k1:explicit_start"));

  data.packages[0].values.explicit_start_evidence = "   ";
  assert.equal(at("2026-12-31").stages[1].dueDate, null, "全空白依据不能触发");

  data.packages[0].values.explicit_start_evidence = "合成约定凭证";
  const evidenced = at("2026-12-31");
  assert.deepEqual([evidenced.stages[1].dueDate, evidenced.warranty.startDate, evidenced.warranty.dueDate], ["2027-01-30", "2026-12-31", "2027-12-31"]);
  assert.equal(at("2026-12-30").stages[1].dueDate, null);

  stage.values.due_days = "-1";
  data.standard_terms[0].values.warranty_duration_unit = "bogus";
  const invalid = at("2026-12-30");
  assert.match(invalid.stages[1].pendingReason, /^约定无效/);
  assert.match(invalid.stages[4].pendingReason, /^约定无效/);
  assert.match(invalid.warrantyInvalid, /质保单位非法/);
});

test("交付截至日复盘区分已确认但晚于截至日、日期缺失、确实缺单和无效约定", () => {
  const data = fixture();
  Object.assign(data.standard_terms[0].values, { warranty_start_rule: "delivery", warranty_duration_value: "6" });
  const at = date => followupBoard(data, date, { k1: selection });
  const beforeDate = "2026-02-09";
  const before = at(beforeDate);
  const [pkg] = before.packages;
  const reason = "已确认交付单 D1 日期晚于截至日 2026-02-09，尚未计入";
  const projected = board => {
    const [item] = board.packages;
    return [item.stages[1].pendingReason, item.warranty.pendingReason, item.stages[4].pendingReason];
  };
  assert.equal(pkg.milestones.delivery.pendingReason, reason);
  assert.deepEqual(projected(before), [reason, reason, reason]);
  assert.deepEqual([pkg.stages[1].dueDate, pkg.warranty.startDate, pkg.warranty.dueDate, pkg.stages[4].dueDate], [null, null, null, null]);
  const pending = (board, id) => board.packageIssues.find(issue => issue.caseKey === "stage_pending:standard_stages:" + id);
  for (const id of ["s2", "s5"]) assert.ok(pending(before, id).title.includes(reason));

  const onDay = at("2026-02-10"), [active] = onDay.packages;
  assert.deepEqual([active.stages[1].dueDate, active.warranty.startDate, active.warranty.dueDate, active.stages[4].dueDate],
    ["2026-03-12", "2026-02-10", "2026-08-10", "2026-08-10"]);
  for (const id of ["s2", "s5"]) assert.equal(pending(onDay, id), undefined);
  assert.deepEqual(at(beforeDate), before);

  data.standard_stages[1].values.due_days = "-1";
  data.standard_terms[0].values.warranty_duration_unit = "bogus";
  const [invalid] = at(beforeDate).packages;
  assert.match(invalid.stages[1].pendingReason, /^约定无效/);
  assert.match(invalid.warrantyInvalid, /质保单位非法/);
  assert.match(invalid.stages[4].pendingReason, /^约定无效/);
  data.standard_stages[1].values.due_days = "30";
  data.standard_terms[0].values.warranty_duration_unit = "month";

  data.delivery_documents[0].values.date = null;
  const undated = "已确认交付单缺少业务日期";
  assert.deepEqual(projected(at(beforeDate)), [undated, undated, undated]);
  data.delivery_documents.shift();
  const missing = at(beforeDate);
  assert.match(missing.packages[0].milestones.delivery.pendingReason, /真实交付单缺失/);
  assert.deepEqual(projected(missing), ["交付事实缺失，期限待确认", "交付事实缺失，起止/到期待确认", "交付事实缺失，起止/到期待确认"]);
});

test("条款依据合同仅在与生效绑定一致时可用于标准和特殊条款的签订触发", () => {
  for (const kind of ["standard_terms", "special_terms"]) {
    const data = fixture();
    data.agreements[0].values.sign_date = "2026-12-01";
    data.agreements.push(row("a2", { code: "A2", sign_date: "2027-02-02" }));
    const head = { ...data.standard_terms[0].values, basis_reference: "a2" };
    const stageEntity = kind === "standard_terms" ? "standard_stages" : "special_stages";
    const stages = data.standard_stages.filter(stage => stage.values.terms === "t1");
    data[kind][0] = row("t1", head);
    data[stageEntity] = stages.map(stage => row(stage.id, { ...stage.values, ...(kind === "special_terms" ? { base_amount: "600.00" } : {}) }));
    data[stageEntity][0].values.due_days = "5";
    const binding = data.package_agreement_bindings[0].values;
    Object.assign(binding, { state: "bound", bound_date: "2027-01-15" });
    const chosen = { kind, termsId: "t1" };
    const boardAt = date => followupBoard(data, date, { k1: chosen });
    const stageAt = date => boardAt(date).packages[0].stages[0];
    assert.match(stageAt("2026-12-20").pendingReason, /绑定日期 2027-01-15 晚于截至日/);

    for (const date of ["2027-01-15", "2027-02-02"]) {
      const board = boardAt(date), [pkg] = board.packages;
      assert.deepEqual(pkg.terms, chosen);
      assert.equal(pkg.milestones.signing.date, "2026-12-01");
      assert.deepEqual([pkg.stages[0].dueDate, pkg.stages[0].overdue, pkg.stages[0].amount], [null, null, "60.00"]);
      assert.match(pkg.stages[0].pendingReason, /依据合同 A2 与包件绑定合同 A1 不一致/);
      assert.ok(!board.packageIssues.some(issue => issue.caseKey === "stage_due:" + stageEntity + ":s1"));
      assert.match(board.packageIssues.find(issue => issue.caseKey === "stage_pending:" + stageEntity + ":s1").title, /依据合同 A2 与包件绑定合同 A1 不一致/);
      assert.equal(pkg.stages[1].dueDate, "2026-03-12");
    }

    data.agreements[0].values.sign_date = "2027-04-01";
    assert.match(stageAt("2027-01-15").pendingReason, /依据合同 A2 与包件绑定合同 A1 不一致/);
    data.agreements[0].values.sign_date = "2026-12-01";

    head.basis_reference = "missing-agreement";
    assert.match(stageAt("2027-02-02").pendingReason, /找不到.*依据合同/);
    delete head.basis_reference;
    assert.equal(stageAt("2027-02-02").dueDate, null);
    assert.match(stageAt("2027-02-02").pendingReason, /缺少依据合同/);
    head.basis_reference = "a1";
    assert.equal(stageAt("2027-01-15").dueDate, "2026-12-06");

    delete binding.state;
    assert.match(stageAt("2027-01-15").pendingReason, /绑定未生效/);
    delete binding.bound_date;
    assert.equal(stageAt("2027-01-15").dueDate, "2026-12-06");
    data.agreements[0].values.sign_date = "2027-02-02";
    assert.match(stageAt("2027-02-01").pendingReason, /签订日期 2027-02-02 晚于截至日/);
    assert.equal(stageAt("2027-02-02").dueDate, "2027-02-07");

    data.package_agreement_bindings.shift();
    assert.match(stageAt("2027-02-02").pendingReason, /未记录合同绑定/);
    assert.equal(stageAt("2027-02-02").dueDate, null);
  }
});

test("待确认提醒可开案：长交付单号完整保留在明细，两阶段各只跟进一次", () => {
  const original = fixture();
  Object.assign(original.standard_terms[0].values, { warranty_start_rule: "delivery", warranty_duration_value: "6" });
  const asOf = "2026-02-09", keys = ["s2", "s5"].map(id => "stage_pending:standard_stages:" + id);
  const at = data => followupBoard(data, asOf, { k1: selection });
  const pending = data => at(data).packageIssues.filter(issue => keys.includes(issue.caseKey));
  const options = { assignee: "合成经办人", dueDate: null, openedDate: asOf };
  const short = pending(original);
  assert.equal(short.length, 2);
  for (const issue of short) {
    assert.match(issue.title, /已确认交付单 D1 日期晚于截至日 2026-02-09/);
    assert.equal(onlyCases(followUpIssue(original, issue, options)).values.title, issue.title);
  }

  for (const numbers of [
    Array.from({ length: 10 }, (_, i) => "DLV-20260210-" + String(i + 1).padStart(4, "0")),
    ["合成长单号" + "甲".repeat(240)],
  ]) {
    let data = structuredClone(original);
    data.delivery_documents = numbers.map((number, i) => row("d" + i, { document_no: number, phase: "delivery_confirmed", date: "2026-02-10" }));
    data.delivery_lines = numbers.map((_, i) => row("l" + i, { document: "d" + i, package: "k1", purpose: "normal" }));
    const target = pending(data);
    assert.equal(target.length, 2);
    for (const issue of target) {
      const write = followUpIssue(data, issue, options);
      assert.equal(onlyCases(write).values.title, issue.title);
      assert.match(issue.title, /已确认交付单.*日期晚于截至日 2026-02-09/);
      assert.match(issue.detail, /触发.*期限.*未推算到期/);
      for (const number of numbers) assert.ok(issue.detail.includes(number));
      data = apply(data, write).data;
      assert.throws(() => followUpIssue(data, issue, options), { code: "followup_case_exists" });
    }
    assert.deepEqual(data.followup_cases.map(item => item.values.case_key), keys);
    assert.ok(at(data).issuesWithoutCase.every(issue => !keys.includes(issue.caseKey)));
  }
});
