import test from "node:test";
import assert from "node:assert/strict";
import {
  validatePlanVersions, validatePlanVersion, activePlanVersions, planVersionHistory,
  buildPlanItems, splitPlanItemDates, rescheduleUnexecuted, assertPlanQuantityConserved, planTotalsByMaterial,
  obligationScope, computeScopeOccupation, closeInstruction, transferInstruction,
} from "../plugin/src/domain/plan.ts";
import { ids } from "../plugin/src/domain/ids.ts";

const pkg1 = ids.package("pkg_1");
const matA = ids.material("mat_a");
const plv = (id, kind, seriesId, version, status, packageId = pkg1) => ({ id: ids.planVersion(id), kind, seriesId, version, packageId, status });

test("AC3 定额只是建议来源：可仅安排 A2，也可直接录入 A10；不要求其他物料齐套", () => {
  const plan = plv("plv_1", "delivery", "pln_main", 1, "active");
  validatePlanVersions([plan]);
  const partial = buildPlanItems(plan.id, [{ materialId: ids.material("mat_a2"), quantity: "0.5", planDate: "2025-07-01" }], () => ids.planItem("pli_1"));
  assert.deepEqual(partial.map((i) => [i.materialId, i.quantity]), [["mat_a2", "0.5"]]); // 只选部分物料/数量
  const direct = buildPlanItems(plan.id, [{ materialId: ids.material("mat_a10"), quantity: "7", planDate: null }], () => ids.planItem("pli_2"));
  assert.deepEqual(direct.map((i) => [i.materialId, i.quantity, i.planDate]), [["mat_a10", "7", null]]); // 直接录入，无需定额/齐套
  let seq = 10;
  const both = buildPlanItems(plan.id, [
    { materialId: ids.material("mat_a2"), quantity: "0.5", planDate: "2025-07-01", columnBatchId: ids.columnBatch("col_1") },
    { materialId: ids.material("mat_a10"), quantity: "7", planDate: "2025-07-02" },
  ], () => ids.planItem(`pli_${seq++}`));
  assert.equal(both[0].columnBatchId, "col_1"); // 列批只是可选归属
  assert.equal(both[1].columnBatchId, null);
  assert.throws(() => buildPlanItems(plan.id, [{ materialId: matA, quantity: "0" }], () => ids.planItem("pli_z")), { code: "plan_item_zero" });
  assert.throws(() => buildPlanItems(plan.id, [{ materialId: matA, quantity: "1", planDate: "2025-02-30" }], () => ids.planItem("pli_z")), { code: "date_day" });
});

test("AC4 同物料 6+4 拆到两日/两月（份额精确相等）", () => {
  const plan = plv("plv_2", "delivery", "pln_split", 1, "active");
  const [origin] = buildPlanItems(plan.id, [{ materialId: matA, quantity: "10", planDate: "2025-07-01" }], () => ids.planItem("pli_o"));
  const twoDays = splitPlanItemDates(origin, [
    { quantity: "6", planDate: "2025-07-01" },
    { quantity: "4", planDate: "2025-07-02" },
  ], [ids.planItem("pli_d1"), ids.planItem("pli_d2")]);
  assert.deepEqual(twoDays.map((i) => [i.quantity, i.planDate]), [["6", "2025-07-01"], ["4", "2025-07-02"]]);
  const twoMonths = splitPlanItemDates(origin, [
    { quantity: "6", planDate: "2025-07-15" },
    { quantity: "4", planDate: "2025-08-15" },
  ], [ids.planItem("pli_m1"), ids.planItem("pli_m2")]);
  assert.equal(twoMonths[1].planDate, "2025-08-15");
  assertPlanQuantityConserved([origin], twoDays);
  assert.deepEqual(planTotalsByMaterial(twoMonths), [{ materialId: matA, quantity: "10" }]);
  assert.throws(() => splitPlanItemDates(origin, [
    { quantity: "6", planDate: "2025-07-01" }, { quantity: "5", planDate: "2025-08-01" },
  ], [ids.planItem("pli_x1"), ids.planItem("pli_x2")]), { code: "plan_split_mismatch" });
});

test("AC4 计划系列：同包件同方向多系列并行；每系列 active 唯一；历史可查；旧数据缺方向不推断", () => {
  const seriesA = plv("plv_a", "delivery", "pln_a", 1, "active");
  const seriesB = plv("plv_b", "delivery", "pln_b", 1, "active");
  const draftA = plv("plv_a2", "delivery", "pln_a", 2, "draft");
  validatePlanVersions([seriesA, seriesB, draftA]); // 两个独立同向计划并存 + 草稿不占用当前位
  assert.deepEqual(activePlanVersions([seriesA, seriesB, draftA], { kind: "delivery", packageId: pkg1 }).map((v) => v.id), ["plv_a", "plv_b"]);
  assert.throws(() => validatePlanVersions([seriesA, plv("plv_a3", "delivery", "pln_a", 2, "active")]), { code: "plan_version_active_conflict" }); // 每系列 active 唯一
  const closedA1 = { ...seriesA, status: "closed" };
  const publishedA2 = plv("plv_a4", "delivery", "pln_a", 2, "active");
  validatePlanVersions([closedA1, seriesB, publishedA2]); // 旧版关闭→新版发布；草稿发布后不再并存
  // 同系列内版本号不得重复（草稿 v2 与 active v2 并存是矛盾数据）
  assert.throws(() => validatePlanVersions([closedA1, draftA, publishedA2]), { code: "plan_version_number_duplicate" });
  // 系列历史含 closed、降序；逻辑项（seriesId）跨版本关联，行身份仍是各版本 planItemId
  assert.deepEqual(planVersionHistory([closedA1, seriesB, publishedA2], "pln_a").map((v) => [v.version, v.status]), [[2, "active"], [1, "closed"]]);
  assert.deepEqual(planVersionHistory([closedA1, draftA, seriesB], "pln_b").map((v) => v.id), ["plv_b"]);
  assert.throws(() => validatePlanVersions([seriesA, plv("plv_a5", "delivery", "pln_a", 1, "draft")]), { code: "plan_version_number_duplicate" });
  // 旧数据缺方向/系列：显式拒绝，不推断业务方向
  assert.throws(() => validatePlanVersion({ id: "plv_legacy", version: 1, packageId: pkg1, status: "active" }), { code: "plan_kind" });
  assert.throws(() => validatePlanVersion({ id: "plv_legacy", kind: "delivery", version: 1, packageId: pkg1, status: "active" }), { code: "plan_series" });
});

const amounts = (net, tax) => ({ netAmount: String(net), taxAmount: String(tax), grossAmount: String(net + tax) });
const share = (lineId, quantity, documentId = "ins_1") => ({ source: { kind: "instructionLine", documentId, lineId }, quantity });
const fact = (scope, lineId, quantity, shares, amounts) => ({ scope, lineId, documentId: scope.direction === "delivery" ? "dlv_a" : "inv_a", quantity, shares, amounts });

function scenario(withAmounts = false, direction = "delivery") {
  const obligation = { id: "obl_1", packageId: pkg1, materialId: matA, unit: "件", currency: "CNY",
    quantity: "10", priceVersionId: null, basisNote: null };
  const scope = obligationScope(obligation, direction, withAmounts);
  const total = withAmounts ? amounts(10000, 1300) : undefined;
  const plans = [plv("plv_1", direction, "principal", 1, "active")];
  const [item] = buildPlanItems("plv_1", [{ materialId: matA, quantity: "10", planDate: "2025-07-31", columnBatchId: "col_1" }], () => "pli_1");
  const planLines = [{ ...item, scope, amounts: total }];
  const undertakings = [{ scope, lineId: "ln_u", documentId: direction === "delivery" ? "ins_1" : "app_1", instructionStatus: "open",
    planVersionId: "plv_1", planItemId: "pli_1", quantity: "10", amounts: total }];
  const source = direction === "delivery" ? share("ln_u", "4") : { source: { kind: "application", documentId: "app_1", lineId: "ln_u" }, quantity: "4" };
  const executions = [fact(scope, "ln_e", "4", [source], withAmounts ? amounts(4000, 520) : undefined)];
  return { scope, confirmed: { obligation, amounts: total }, plans, planLines, undertakings, executions };
}

const balances = (input) => {
  const r = computeScopeOccupation(input);
  return [r.executedQuantity, r.openCommittedQuantity, r.activeUnacceptedQuantity, r.availableQuantity];
};

test("AC4 部分执行再改期、再执行、再改期：计划/指令/实际来源身份及原日期均保留", () => {
  const original = scenario(true);
  const revised = rescheduleUnexecuted(original, "pli_1", "2025-08-15");
  assert.equal(revised.undertakings, original.undertakings);
  assert.equal(revised.executions, original.executions);
  assert.deepEqual(revised.planLines.map(({ id, quantity, planDate, columnBatchId }) => [id, quantity, planDate, columnBatchId]),
    [["pli_1", "10", "2025-07-31", "col_1"]]);
  const first = computeScopeOccupation(revised);
  assert.deepEqual(first.schedule[0].parts, [
    { quantity: "4", planDate: "2025-07-31" }, { quantity: "6", planDate: "2025-08-15" }]);
  assert.deepEqual(balances(revised), ["4", "6", "0", "0"]);
  assert.deepEqual(first.amounts, computeScopeOccupation(original).amounts);
  assert.deepEqual(computeScopeOccupation(original).schedule[0].parts, [{ quantity: "10", planDate: "2025-07-31" }]);

  const next = rescheduleUnexecuted({ ...revised, executions: [...revised.executions,
    fact(revised.scope, "ln_e2", "2", [share("ln_u", "2")], amounts(2000, 260))] }, "pli_1", "2025-09-01");
  assert.deepEqual(computeScopeOccupation(next).schedule[0].parts, [
    { quantity: "4", planDate: "2025-07-31" }, { quantity: "2", planDate: "2025-08-15" }, { quantity: "4", planDate: "2025-09-01" }]);
  const closed = closeInstruction(next, "ins_1", "2025-09-02");
  assert.deepEqual(balances(closed.state), ["6", "0", "4", "0"]);
  assert.deepEqual(closed.released[0].amounts, amounts(4000, 520));
  assert.deepEqual(computeScopeOccupation(closed.state).schedule, computeScopeOccupation(next).schedule);

  const unstarted = rescheduleUnexecuted({ ...original, executions: [] }, "pli_1", null);
  assert.deepEqual(computeScopeOccupation(unstarted).schedule[0].parts, [{ quantity: "10", planDate: null }]);
  const full = { ...revised, executions: [fact(revised.scope, "ln_full", "10", [share("ln_u", "10")], amounts(10000, 1300))] };
  assert.equal(rescheduleUnexecuted(full, "pli_1", "2025-12-31"), full);
  assert.throws(() => rescheduleUnexecuted({ ...original, undertakings: undefined }, "pli_1", null), { code: "occupation_facts_missing" });
  assert.throws(() => rescheduleUnexecuted({ ...original, executions: undefined }, "pli_1", null), { code: "occupation_facts_missing" });
  assert.throws(() => rescheduleUnexecuted(original, "pli_missing", null), { code: "plan_execution_unknown" });
});

test("AC5 草稿、同向并行系列、历史版本和新计划扣减同一确认来源", () => {
  const base = scenario();
  const source = base.planLines[0];
  const confirmed = { obligation: { ...base.confirmed.obligation, quantity: "20" } };
  const draft = plv("plv_2", "delivery", "principal", 2, "draft");
  const line2 = { ...source, id: "pli_2", quantity: "10", planVersionId: draft.id };
  const state = { ...base, confirmed, plans: [...base.plans, draft], planLines: [source, line2] };
  assert.deepEqual(balances(state), ["4", "6", "0", "10"]);
  const current = { ...draft, seriesId: "parallel", status: "active" };
  assert.deepEqual(balances({ ...state, plans: [base.plans[0], current] }), ["4", "6", "10", "0"]);
  assert.throws(() => computeScopeOccupation({ ...state, plans: [base.plans[0], { ...current, seriesId: "principal" }] }), { code: "plan_version_active_conflict" });
  assert.throws(() => computeScopeOccupation({ ...state, confirmed: base.confirmed, plans: [base.plans[0], current] }), { code: "occupation_overcommitted" });
  const closed = { ...base.plans[0], status: "closed" };
  const published = { ...draft, status: "active" };
  const historical = { ...state, plans: [closed, published] };
  assert.deepEqual(balances(historical), ["4", "6", "10", "0"]);
  assert.deepEqual(balances(closeInstruction(historical, "ins_1", null).state), ["4", "0", "10", "6"]);
  assert.throws(() => rescheduleUnexecuted(historical, "pli_1", null), { code: "plan_not_active" });
  assert.throws(() => computeScopeOccupation({ ...state, undertakings: [{ ...base.undertakings[0], planItemId: "pli_2", planVersionId: "plv_2" }] }), { code: "undertaking_draft_plan" });
  for (const direction of ["delivery", "invoice"]) {
    const scoped = scenario(false, direction);
    assert.deepEqual(balances({ ...scoped, executions: [], undertakings: [], planLines: [{ ...scoped.planLines[0], quantity: "6" }] }), ["0", "0", "6", "4"]);
  }
});

test("AC5 关闭/转移与重算共用完整来源校验；余量新行继续承接，实际金额守恒", () => {
  const base = scenario(true);
  const { state, moved } = transferInstruction(base, "ins_1", "ins_2", () => "ln_new");
  assert.equal(moved.length, 1);
  assert.deepEqual([moved[0].lineId, moved[0].planItemId, moved[0].documentId, moved[0].quantity, moved[0].amounts],
    ["ln_new", "pli_1", "ins_2", "6", amounts(6000, 780)]);
  assert.equal(state.executions, base.executions);
  assert.deepEqual(balances(state), balances(base));
  assert.deepEqual(computeScopeOccupation(state).amounts, computeScopeOccupation(base).amounts);
  const closed = closeInstruction(state, "ins_2", "2025-08-23");
  assert.deepEqual(balances(closed.state), ["4", "0", "6", "0"]);
  assert.deepEqual(computeScopeOccupation(closed.state).amounts.activeUnaccepted, amounts(6000, 780));
  assert.throws(() => closeInstruction(closed.state, "ins_2", null), { code: "instruction_not_open" });
  assert.throws(() => closeInstruction(base, "ins_missing", null), { code: "instruction_not_found" });
  assert.throws(() => transferInstruction(state, "ins_2", "ins_1", () => "ln_x"), { code: "instruction_transfer_target_closed" });
  assert.throws(() => transferInstruction(base, "ins_1", "ins_1", () => "ln_x"), { code: "instruction_transfer_self" });
  for (const id of ["ln_u", "ln_e"])
    assert.throws(() => transferInstruction(base, "ins_1", "ins_2", () => id), { code: "undertaking_line_duplicate" });
});

function allReject(input, code) {
  for (const run of [() => computeScopeOccupation(input), () => closeInstruction(input, "ins_1", null),
    () => transferInstruction(input, "ins_1", "ins_new", () => "ln_new")])
    assert.throws(run, { code });
}

test("AC5 金额范围必须完整；逐分量检查净/税/总；普通执行拒绝零量非零金额", () => {
  const base = scenario(true);
  const line = base.undertakings[0];
  const plan = base.planLines[0];
  const actual = base.executions[0];
  const replay = (overrides) => ({ ...base, executions: [{ ...actual, ...overrides }] });
  const closedPlan = { ...base.plans[0], status: "closed" };
  const closedFull = { ...base, plans: [closedPlan], undertakings: [{ ...line, instructionStatus: "closed" }],
    executions: [fact(base.scope, "ln_e", "10", [share("ln_u", "10")], amounts(10000, 1300))] };
  assert.deepEqual(computeScopeOccupation(closedFull).amounts.available, amounts(0, 0));
  allReject({ ...closedFull, undertakings: [{ ...closedFull.undertakings[0], amounts: undefined }] }, "occupation_amounts_partial");
  allReject({ ...closedFull, executions: [{ ...closedFull.executions[0], amounts: undefined }] }, "occupation_amounts_partial");
  allReject({ ...base, confirmed: { ...base.confirmed, amounts: undefined } }, "occupation_amounts_partial");
  allReject({ ...base, planLines: [{ ...plan, amounts: undefined }] }, "occupation_amounts_partial");
  allReject(replay({ quantity: "0", shares: [], amounts: amounts(20000, 2600) }), "execution_zero");
  allReject({ ...base, executions: [], undertakings: [{ ...line, executedQuantity: "0", executedAmounts: amounts(20000, 2600) }] }, "execution_source");
  allReject({ ...closedFull, undertakings: [{ ...closedFull.undertakings[0], amounts: amounts(11000, 0) }] }, "undertaking_exceeds_plan");
  allReject(replay({ amounts: amounts(11000, 0) }), "undertaking_overexecuted");
  allReject(replay({ amounts: amounts(0, 1301) }), "undertaking_overexecuted");
  allReject(replay({ amounts: amounts(-1, 10) }), "occupation_amount_negative");
  allReject(replay({ amounts: { netAmount: "1", taxAmount: "1", grossAmount: "1" } }), "amount_inconsistent");
  for (const excess of [amounts(11000, 0), amounts(9000, 1400)])
    allReject({ ...base, executions: [], undertakings: [{ ...line, amounts: excess }] }, "undertaking_exceeds_plan");
  allReject({ ...base, executions: [], undertakings: [], planLines: [{ ...plan, amounts: amounts(11000, 0) }] }, "occupation_overcommitted");
  allReject({ ...base, executions: [], scope: { ...base.scope, currency: null } }, "occupation_currency_missing");
  allReject({ ...base, confirmed: { ...base.confirmed, obligation: { ...base.confirmed.obligation, currency: "XXX" } } }, "currency_unknown");
});

test("AC5 正常入口拒绝混入其他来源、包件、物料、方向、单位、币种，以及错误版本归属", () => {
  const base = scenario(true);
  for (const wrong of [{ obligationId: "obl_other" }, { packageId: "pkg_other" }, { materialId: "mat_b" },
    { direction: "invoice" }, { unit: "箱" }, { currency: "USD" }]) {
    const scope = { ...base.scope, ...wrong };
    for (const key of ["planLines", "undertakings", "executions"])
      allReject({ ...base, [key]: [{ ...base[key][0], scope }] }, "occupation_scope_mismatch");
  }
  const invoices = scenario(true, "invoice");
  assert.deepEqual(balances(invoices), ["4", "6", "0", "0"]);
  assert.deepEqual(balances(transferInstruction(invoices, "app_1", "app_2", () => "ln_invoice2").state), balances(invoices));
  assert.throws(() => computeScopeOccupation({ ...invoices, executions: [{ ...invoices.executions[0], documentId: "dlv_a" }] }), { code: "id_format" });
  assert.throws(() => computeScopeOccupation({ ...invoices, executions: [{ ...invoices.executions[0], shares: [share("ln_u", "4")] }] }), { code: "execution_source" });
  allReject({ ...base, confirmed: { ...base.confirmed, obligation: { ...base.confirmed.obligation, id: "obl_other" } } }, "occupation_scope_mismatch");
  allReject({ ...base, plans: [{ ...base.plans[0], kind: "invoice" }] }, "occupation_scope_mismatch");
  allReject({ ...base, plans: [{ ...base.plans[0], packageId: "pkg_other" }] }, "occupation_scope_mismatch");
  allReject({ ...base, planLines: [{ ...base.planLines[0], materialId: "mat_b" }] }, "occupation_scope_mismatch");
  allReject({ ...base, undertakings: [{ ...base.undertakings[0], planVersionId: "plv_other" }] }, "undertaking_plan_missing");
  allReject({ ...base, undertakings: [{ ...base.undertakings[0], planItemId: "pli_unknown" }] }, "undertaking_plan_missing");
});

test("AC5 合并的真实行分两份承接只计一次；重复真实行与来源单据错配不产生占用", () => {
  const base = scenario(true);
  const ln1 = { ...base.undertakings[0], quantity: "6", amounts: amounts(6000, 780) };
  const ln2 = { ...ln1, lineId: "ln_u2", documentId: "ins_2", quantity: "4", amounts: amounts(4000, 520) };
  const actual = fact(base.scope, "ln_combined", "4", [share("ln_u", "2"), share("ln_u2", "2", "ins_2")], amounts(3999, 519));
  const input = { ...base, undertakings: [ln1, ln2], executions: [actual] };
  assert.deepEqual(balances(input), ["4", "6", "0", "0"]);
  assert.deepEqual(computeScopeOccupation(input).amounts.executed, amounts(3999, 519));
  const oneClosed = closeInstruction(input, "ins_1", null);
  assert.deepEqual(oneClosed.released[0].amounts, amounts(4000, 520));
  assert.deepEqual(balances(oneClosed.state), ["4", "2", "4", "0"]);
  allReject({ ...input, executions: [actual, actual] }, "plan_execution_duplicate");
  allReject({ ...input, executions: [{ ...actual, lineId: "ln_u" }] }, "plan_execution_duplicate");
  allReject({ ...input, undertakings: [ln1, ln1] }, "undertaking_line_duplicate");
  allReject({ ...input, planLines: [...input.planLines, input.planLines[0]] }, "planned_line_duplicate");
  allReject({ ...input, executions: [{ ...actual, shares: [share("ln_u", "2"), share("ln_u", "2")] }] }, "execution_source_duplicate");
  allReject({ ...input, executions: [{ ...actual, shares: [share("ln_u2", "4", "ins_1")] }] }, "execution_source");
  allReject({ ...input, executions: [{ ...actual, shares: [share("ln_u", "3")] }] }, "execution_unallocated");
  allReject({ ...input, executions: [{ ...actual, quantity: "7", shares: [share("ln_u", "7")] }] }, "undertaking_overexecuted");
});
function timedScenario(withAmounts = false, direction = "delivery") {
  const state = scenario(withAmounts, direction);
  return { ...state, undertakings: state.undertakings.map(line => ({ ...line, openedAt: 1 })) };
}

test("跨版沿用逻辑项与份额：承接10已执行4，改期后原4与待执行6各算一次", () => {
  const base = timedScenario(true);
  const first = { ...base.planLines[0], logicalItemId: "logical-a", share: 1 };
  const revised = { ...first, id: "pli_new", planVersionId: "plv_new", planDate: "2025-09-01" };
  const input = { ...base, plans: [{ ...base.plans[0], status: "closed", effectiveAt: 1 }, { ...base.plans[0], id: "plv_new", version: 2, effectiveAt: 3 }], planLines: [first, revised], executions: [atPlan(base.executions[0], 2, [placement(first, "4")])] };
  const report = computeScopeOccupation(input);
  assert.deepEqual(balances(input), ["4", "6", "0", "0"]);
  assert.deepEqual(report.schedule.find(r => r.planItemId === revised.id).parts, [
    { quantity: "4", planDate: "2025-07-31" }, { quantity: "6", planDate: "2025-09-01" },
  ]);
  assert.deepEqual(report.amounts, computeScopeOccupation(base).amounts);
  assert.deepEqual(report.perPlan.find(p => p.planVersionId === "plv_new"), {
    planVersionId: "plv_new", seriesId: "principal", status: "active", planned: "10", openAccepted: "10", legacyExecuted: "0", unaccepted: "0",
  });
});

test("两方向合成试算通过实际换版重算，承接与执行仍引用旧版", async () => {
  const { simulatePlanning } = await import("../plugin/src/planning-simulation.ts");
  for (const direction of ["delivery", "invoice"]) {
    const report = simulatePlanning(direction, "12", "10", "8", "4", "2025-07-31", "2025-09-01", "open");
    assert.deepEqual(report.perPlan.map(p => [p.status, p.unaccepted]), [["closed", "2"], ["active", "2"]]);
    assert.deepEqual(report.schedule.map(r => r.parts), [[{ quantity: "4", planDate: "2025-07-31" }, { quantity: "6", planDate: "2025-09-01" }]]);
  }
});

test("逻辑项拆分与再改期：旧执行明细保留日期和独立金额，未执行承接可覆盖拆出的份额", () => {
  const base = timedScenario(true, "invoice");
  const old = { ...base.planLines[0], logicalItemId: "A", share: 1 };
  const first = { ...old, id: "pli_first", planVersionId: "plv_2", quantity: "5", planDate: "2025-09-01", amounts: amounts(4200, 600) };
  const second = { ...first, id: "pli_second", share: 2, amounts: amounts(5800, 700), planDate: "2025-10-01" };
  const input = { ...base, plans: [{ ...base.plans[0], status: "closed", effectiveAt: 1, effectiveUntil: 3 }, { ...base.plans[0], id: "plv_2", version: 2, effectiveAt: 3 }],
    executions: [atPlan(base.executions[0], 2, [placement(old, "4")])], planLines: [old, first, second], undertakings: [{ ...base.undertakings[0], quantity: "8", amounts: amounts(8700, 990) }] };
  const renamed = rescheduleUnexecuted(input, first.id, "2025-11-01", 4);
  const report = computeScopeOccupation(renamed);
  assert.deepEqual(balances(renamed), ["4", "4", "2", "0"]);
  assert.deepEqual(report.amounts.openCommitted, amounts(4700, 470));
  assert.deepEqual(report.amounts.activeUnaccepted, amounts(1300, 310));
  assert.deepEqual(report.schedule.find(r => r.planItemId === first.id).parts, [{ quantity: "4", planDate: "2025-07-31" }, { quantity: "1", planDate: "2025-11-01" }]);
  const closed = closeInstruction(renamed, "app_1", null, 5).state;
  assert.deepEqual(balances(closed), ["4", "0", "6", "0"]);
  assert.deepEqual(computeScopeOccupation(closed).amounts.activeUnaccepted, amounts(6000, 780));
  assert.throws(() => computeScopeOccupation({ ...input, planLines: [old, { ...first, share: 3 }, second] }), { code: "plan_executed_share_missing" });
  assert.throws(() => computeScopeOccupation({ ...input, planLines: [old, { ...first, amounts: amounts(3999, 600) }, { ...second, amounts: amounts(6001, 700) }] }), { code: "undertaking_exceeds_plan" });
  assert.throws(() => computeScopeOccupation({ ...input, planLines: [old, first, { ...second, share: 1 }] }), { code: "plan_share_duplicate" });
  const different = { ...input, planLines: [old, { ...first, logicalItemId: "B" }, { ...second, logicalItemId: "B" }] };
  assert.throws(() => computeScopeOccupation(different), { code: "occupation_overcommitted" });
  assert.throws(() => computeScopeOccupation({ ...input, plans: [input.plans[0], { ...input.plans[1], seriesId: "parallel" }] }), { code: "occupation_overcommitted" });
});

test("创建和拆分计划项保留逻辑项与显式份额，缺少新分项身份时拒绝", () => {
  const [item] = buildPlanItems("plv_a", [{ logicalItemId: "A", share: 3, materialId: matA, quantity: "10" }], () => "pli_a");
  assert.equal(item.logicalItemId, "A");
  assert.equal(item.share, 3);
  const parts = [{ share: 3, quantity: "4", planDate: "2025-07-01" }, { share: 9, quantity: "6", planDate: "2025-07-02" }];
  assert.deepEqual(splitPlanItemDates(item, parts, ["pli_b", "pli_c"]).map(i => [i.logicalItemId, i.share]), [["A", 3], ["A", 9]]);
  assert.throws(() => splitPlanItemDates(item, [{ ...parts[0], share: 1 }, parts[1]], ["pli_b", "pli_c"]), { code: "plan_share_identity" });
  assert.throws(() => buildPlanItems("plv_a", [{ materialId: matA, quantity: "1", share: 2 }], () => "pli_b"), { code: "plan_share_identity" });
});


test("三版沿用份额：每版的实际来源仍指向原行，历史与当前日程保留各次执行原日期", () => {
  const base = timedScenario();
  const v1 = { ...base.plans[0], status: "closed", effectiveAt: 1 };
  const v2 = { ...v1, id: "plv_2", version: 2, status: "active", effectiveAt: 3 };
  const v3 = { ...v2, id: "plv_3", version: 3, effectiveAt: 6 };
  const first = { ...base.planLines[0], logicalItemId: "A", share: 1 };
  const second = { ...first, id: "pli_2", planVersionId: v2.id, planDate: "2025-08-01" };
  const u1 = { ...base.undertakings[0], quantity: "4" };
  const u2 = { ...u1, lineId: "ln_u2", documentId: "ins_2", planItemId: second.id, planVersionId: v2.id, quantity: "2", openedAt: 3 };
  const step = rescheduleUnexecuted({ ...base, plans: [v1, v2], planLines: [first, second], undertakings: [u1, u2],
    executions: [atPlan(base.executions[0], 2, [placement(first, "4")]), atPlan(fact(base.scope, "ln_e2", "2", [share(u2.lineId, "2", u2.documentId)]), 4, [placement(second, "2")])] }, second.id, "2025-09-01", 5);
  const prior = computeScopeOccupation(step).schedule.find(r => r.planItemId === second.id).parts;
  assert.deepEqual(prior, [{ quantity: "4", planDate: "2025-07-31" }, { quantity: "2", planDate: "2025-08-01" }, { quantity: "4", planDate: "2025-09-01" }]);
  const third = { ...first, id: "pli_3", planVersionId: v3.id, planDate: "2025-10-01" };
  const next = { ...step, plans: [v3, { ...v2, status: "closed" }, v1], planLines: [third, ...step.planLines] };
  const v2Totals = input => computeScopeOccupation(input).perPlan.find(v => v.planVersionId === v2.id);
  assert.deepEqual([v2Totals(next).openAccepted, v2Totals(next).unaccepted], [v2Totals(step).openAccepted, v2Totals(step).unaccepted]);
  const u3 = { ...u2, lineId: "ln_u3", documentId: "ins_3", planItemId: third.id, planVersionId: v3.id, quantity: "1", openedAt: 6 };
  const latest = { ...next, undertakings: [...next.undertakings, u3], executions: [...next.executions,
    atPlan(fact(base.scope, "ln_e3", "1", [share(u3.lineId, "1", u3.documentId)]), 7, [placement(third, "1")])] };
  assert.deepEqual(v2Totals(latest), v2Totals(next));
  assert.deepEqual(balances(latest), ["7", "0", "3", "0"]);
  const history = computeScopeOccupation(next).schedule;
  assert.deepEqual(history.find(r => r.planItemId === second.id).parts, prior);
  assert.deepEqual(history.find(r => r.planItemId === third.id).parts, [...prior.slice(0, 2), { quantity: "4", planDate: "2025-10-01" }]);
  assert.deepEqual(balances(next), ["6", "0", "4", "0"]);
});

const placement = (row, quantity) => ({ planVersionId: row.planVersionId, planItemId: row.id, quantity });
const atPlan = (real, at, ...placements) => ({ ...real, at,
  shares: real.shares.map((s, i) => ({ ...s, placements: placements[i] })) });

test("旧承接改期后再执行：以执行时物理份额留存日期，同笔跨份额且跨版不重算来源金额", () => {
  const base = timedScenario(true);
  const v1 = { ...base.plans[0], status: "closed", effectiveAt: 1 };
  const v2 = { ...v1, id: "plv_2", version: 2, status: "active", effectiveAt: 3 };
  const a = { ...base.planLines[0], logicalItemId: "A", share: 1 };
  const b = { ...a, planVersionId: v2.id, id: "pli_b", planDate: "2025-09-01" };
  const initial = atPlan(base.executions[0], 2, [placement(a, "4")]);
  const state = { ...base, plans: [v1, v2], planLines: [a, b], executions: [initial] };
  const moved = rescheduleUnexecuted(state, b.id, "2025-10-01", 4);
  const later = fact(base.scope, "ln_later", "2", [share("ln_u", "2")], amounts(2001, 259));
  const applied = { ...moved, executions: [initial, atPlan(later, 5, [placement(b, "2")])] };
  const toNovember = rescheduleUnexecuted(applied, b.id, "2025-11-01", 6);
  assert.deepEqual(computeScopeOccupation(toNovember).schedule[1].parts, [
    { quantity: "4", planDate: "2025-07-31" }, { quantity: "2", planDate: "2025-10-01" }, { quantity: "4", planDate: "2025-11-01" }]);
  assert.deepEqual(balances(applied), ["6", "4", "0", "0"]);

  const kept = { ...b, quantity: "4", amounts: amounts(4000, 520) };
  const s2 = { ...b, id: "pli_c", share: 2, quantity: "3", amounts: amounts(3000, 390) };
  const s3 = { ...s2, id: "pli_d", share: 3, planDate: "2025-10-01" };
  const split = { ...state, planLines: [a, kept, s2, s3], executions: [initial, atPlan(later, 5, [placement(s2, "1"), placement(s3, "1")])] };
  const v3 = { ...v2, id: "plv_3", version: 3, effectiveAt: 6 };
  const next = [kept, s2, s3].map(r => ({ ...r, id: r.id + "3", planVersionId: v3.id, planDate: "2025-12-01" }));
  const final = { ...split, plans: [v1, { ...v2, status: "closed" }, v3], planLines: [...split.planLines, ...next] };
  const rep = computeScopeOccupation(final);
  assert.deepEqual(rep.schedule.slice(-3).map(s => s.parts), [
    [{ quantity: "4", planDate: "2025-07-31" }],
    [{ quantity: "1", planDate: "2025-09-01" }, { quantity: "2", planDate: "2025-12-01" }],
    [{ quantity: "1", planDate: "2025-10-01" }, { quantity: "2", planDate: "2025-12-01" }]]);
  assert.deepEqual(rep.amounts.executed, amounts(6001, 779));
  assert.deepEqual(rep.amounts.openCommitted, amounts(3999, 521));
  for (const [invalid, code] of [
    [later, "plan_event_order"], [{ ...later, at: 5 }, "execution_placement"],
    [atPlan(later, 2, [placement(s2, "2")]), "plan_event_order"], [atPlan(later, 5, [placement(a, "2")]), "plan_event_order"],
    [atPlan(later, 5, [placement(kept, "2")]), "undertaking_exceeds_plan"], [atPlan(later, 5, [placement(s2, "1")]), "execution_placement"],
    [atPlan(later, 5, [placement(s2, "1"), placement(s2, "1")]), "execution_placement"],
  ]) assert.throws(() => computeScopeOccupation({ ...split, executions: [initial, invalid] }), { code });
  const fullChange = { ...kept, dateChanges: [{ afterExecuted: "0", effectiveAt: 4, planDate: "2026-01-01" }] };
  assert.throws(() => computeScopeOccupation({ ...split, planLines: [a, fullChange, s2, s3] }), { code: "plan_reschedule_boundary" });
  const forged = { ...moved.planLines[1], dateChanges: [{ afterExecuted: "2", effectiveAt: 4, planDate: "2025-10-01" }] };
  assert.throws(() => computeScopeOccupation({ ...applied, planLines: [a, forged] }), { code: "plan_event_order" });
});

test("合并开票跨两个来源和两个计划份额：来源分得的净税尾分逐分保留，错逻辑、系列和版本拒绝", () => {
  const base = timedScenario(true, "invoice");
  const total = amounts(5, 3);
  const old = { ...base.planLines[0], logicalItemId: "A", share: 1, amounts: total };
  const v1 = { ...base.plans[0], status: "closed", effectiveAt: 1 };
  const v2 = { ...v1, id: "plv_2", version: 2, status: "active", effectiveAt: 3 };
  const first = { ...old, id: "pli_a", planVersionId: v2.id, quantity: "8", amounts: amounts(5, 2) };
  const second = { ...first, id: "pli_b", share: 2, quantity: "2", amounts: amounts(0, 1) };
  const u1 = { ...base.undertakings[0], quantity: "6", amounts: amounts(3, 2) };
  const u2 = { ...u1, documentId: "app_2", lineId: "ln_u2", quantity: "4", amounts: amounts(2, 1) };
  const assigned = (u, quantity) => ({ source: { kind: "application", documentId: u.documentId, lineId: u.lineId }, quantity });
  const invoice = fact(base.scope, "ln_inv", "3", [assigned(u1, "2"), assigned(u2, "1")], amounts(1, 2));
  const execute = (b) => atPlan(invoice, 4, [placement(first, "1"), placement(b, "1")], [placement(b, "1")]);
  const state = { ...base, plans: [v1, v2], planLines: [old, first, second], confirmed: { ...base.confirmed, amounts: total },
    undertakings: [u1, u2], executions: [execute(second)] };
  const report = computeScopeOccupation(state);
  assert.deepEqual(report.amounts.executed, amounts(1, 2));
  assert.deepEqual(closeInstruction(state, "app_1", null, 5).released[0].amounts, amounts(2, 1));
  assert.deepEqual(closeInstruction(state, "app_2", null, 5).released[0].amounts, amounts(2, 0));
  const bad = { ...second, logicalItemId: "different" };
  assert.throws(() => computeScopeOccupation({ ...state, planLines: [old, first, bad] }), { code: "execution_placement" });
  const other = { ...v2, id: "plv_other", seriesId: "parallel" };
  const x = { ...second, planVersionId: other.id };
  assert.throws(() => computeScopeOccupation({ ...state, plans: [...state.plans, other], planLines: [old, first, x], executions: [execute(x)] }), { code: "execution_placement" });
  assert.throws(() => computeScopeOccupation({ ...state, executions: [execute({ ...second, planVersionId: v1.id })] }), { code: "execution_placement" });
  assert.throws(() => computeScopeOccupation({ ...state, planLines: [old, first, { ...second, amounts: amounts(1, 0) }] }), { code: "undertaking_exceeds_plan" });
});

for (const action of ["close", "transfer"]) test("承接事件按版本截止重建：" + action + "及V3新执行不会重写V1与V2", () => {
  const base = scenario(true);
  const v1 = { ...base.plans[0], status: "closed", effectiveAt: 10 };
  const v2 = { ...v1, id: "plv_2", version: 2, status: "active", effectiveAt: 20 };
  const first = { ...base.planLines[0], logicalItemId: "A", share: 1 };
  const second = { ...first, id: "pli_2", planVersionId: v2.id, planDate: "2026-01-01" };
  const state = { ...base, plans: [v1, v2], planLines: [first, second], undertakings: [{ ...base.undertakings[0], openedAt: 12 }],
    executions: [atPlan(base.executions[0], 14, [placement(first, "4")])] };
  const totals = input => computeScopeOccupation(input).perPlan.map(p => [p.openAccepted, p.legacyExecuted, p.unaccepted]);
  assert.deepEqual(totals(state), [["10","0","0"], ["10","0","0"]]);
  const result = action === "close" ? closeInstruction(state, "ins_1", null, 22).state
    : transferInstruction(state, "ins_1", "ins_next", () => "ln_next", 22).state;
  if (action === "close") {
    assert.throws(() => computeScopeOccupation({ ...result, planLines: [first, { ...second, quantity: "5" }] }), { code: "undertaking_exceeds_plan" });
  } else {
    const [prior, moved] = result.undertakings;
    assert.equal(moved.transferredFrom, prior.lineId);
    assert.equal(moved.openedAt, prior.endedAt);
    assert.throws(() => computeScopeOccupation({ ...result, undertakings: [prior] }), { code: "undertaking_transfer_source" });
    assert.throws(() => computeScopeOccupation({ ...result, undertakings: [prior, { ...moved, quantity: "5" }] }), { code: "undertaking_transfer_source" });
  }
  const after = action === "close" ? ["0","4","6"] : ["6","4","0"];
  assert.deepEqual(totals(result), [["10","0","0"], after]);
  const v3 = { ...v2, id: "plv_3", version: 3, effectiveAt: 30 };
  const third = { ...second, id: "pli_3", planVersionId: v3.id };
  const request = action === "close" ? { ...state.undertakings[0], lineId: "ln_new", documentId: "ins_new", planVersionId: v3.id,
    planItemId: third.id, quantity: "6", amounts: amounts(6000,780), openedAt: 31 } : result.undertakings.at(-1);
  const latest = { ...result, plans: [v1,{...v2,status:"closed"},v3], planLines: [first,second,third],
    undertakings: action === "close" ? [...result.undertakings,request] : result.undertakings,
    executions: [...result.executions,atPlan(fact(base.scope,"ln_e3","2",[share(request.lineId,"2",request.documentId)], amounts(2000,260)),32,[placement(third,"2")])] };
  assert.deepEqual(totals(latest), [["10","0","0"], after, ["6","4","0"]]);
  assert.deepEqual(balances(latest), ["6","4","0","0"]);
  assert.throws(() => closeInstruction(state,"ins_1",null,19), {code:"plan_event_order"});
  assert.throws(() => computeScopeOccupation({ ...latest, executions: [...latest.executions,
    atPlan(fact(base.scope,"ln_late","1",[share("ln_u","1")],amounts(1000,130)),33,[placement(third,"1")])] }), {code:"undertaking_event_order"});
});


test("同版拆期份额曾超占，后续关闭不能掩盖当时的数量或金额", () => {
  const base = scenario(true);
  const a = { ...base.planLines[0], logicalItemId: "A", share: 1, quantity: "5", amounts: amounts(5000,650) };
  const b = { ...a, id: "pli_b", share: 2 };
  const u1 = { ...base.undertakings[0], instructionStatus: "closed", openedAt: 2, endedAt: 6, quantity: "3", amounts: amounts(3000,390) };
  const u2 = { ...u1, lineId: "ln_other", documentId: "ins_other", openedAt: 3 };
  const input = { ...base, plans: [{ ...base.plans[0], effectiveAt: 1 }], planLines: [a,b], undertakings: [u1,u2], executions: [] };
  assert.throws(() => computeScopeOccupation(input), { code: "undertaking_exceeds_plan" });
  assert.throws(() => computeScopeOccupation({ ...input, undertakings: [u1,{ ...u2, quantity: "1", amounts: amounts(2200,1) }] }), { code: "undertaking_exceeds_plan" });
  assert.deepEqual(balances({ ...input, undertakings: [u1,{ ...u2, planItemId: b.id }] }), ["0","0","10","0"]);
});
