import { baselineManifest } from "./helpers/baselines.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MODEL_DECLARATION, TRANSACTIONS_DECLARATION, validateDeclarations, STAGE_NAMES } from "../plugin/src/domain/binding.ts";
import { percentText, sumRatios, standardRatiosReady, specialRatiosReady, stageAmountText, stageAmountProjection, warrantyProjection, stageDueProjection, saveTermsDraftPlan, confirmStandardTermsPlan, confirmSpecialTermsPlan, bindPackageAgreementPlan } from "../plugin/src/domain/terms.ts";
import {encodePrice,decodePrice} from "../plugin/src/domain/price.ts";
import { catalogPlan, catalogIssues } from "../plugin/src/catalog.ts";
import { authorityIds, canonicalPackageId, packageFromAuthority, projectFromAuthority } from "../plugin/src/domain/authority-model.ts";

const input = () => ({packageRecordId:"pkg_canonical",currency:"CNY",basisAgreementRecordId:"agr_canonical",ratios:["0.1","0.4","0.3","0.15","0.05"],bases:Array(5).fill("600"),triggers:["签订","到货","验收","审计","质保到期"],dueDays:["10",null,"30",null,"0"],bankGuarantee:[false,false,false,false,true],note:"合成依据",draft:{recordId:"draft_canonical",expectedDigest:"host-row-guard"}});

test("模型与事务声明只有一份，manifest精确一致且在真实平台预算内", () => {
  const manifest = JSON.parse(readFileSync(new URL("../plugin/manifest.json",import.meta.url),"utf8"));
  assert.deepEqual(manifest.permissions.model,MODEL_DECLARATION);
  assert.deepEqual(manifest.permissions.transactions,TRANSACTIONS_DECLARATION);
  assert.deepEqual(validateDeclarations(),[]);
  assert.ok(MODEL_DECLARATION.entities.length<=45);
  assert.ok(MODEL_DECLARATION.entities.every(entity=>entity.fields.length<=64));
  assert.ok(TRANSACTIONS_DECLARATION.rules.length<=205);
  assert.ok(TRANSACTIONS_DECLARATION.decimals.length<=67);
  assert.ok(!TRANSACTIONS_DECLARATION.decimals.some(decimal=>decimal.entity==="terms_drafts"));
});

test("条款校验按百分数比较合计与约定，缺填和明确零分开处理", () => {
  const ratios = ["0.5001", "0.5", "0", "0", "0"];
  const standard = standardRatiosReady(ratios);
  assert.equal(standard.ready, false);
  assert.equal(standard.errors[0].code, "ratio_sum");
  assert.match(standard.errors[0].message, /100%.*100\.01%/);
  const special = specialRatiosReady(ratios, "1.1");
  assert.equal(special.ready, false);
  assert.match(special.errors[0].message, /100\.01%.*110\.00%/);
  assert.equal(specialRatiosReady(ratios, "1.0001").ready, true);
  assert.equal(specialRatiosReady(Array(5).fill("1"), "5").ready, true);
  assert.equal(specialRatiosReady(Array(5).fill("1"), "5.0001").errors[0].code, "ratio_range");
  for (const missing of [null, ""]) {
    const partial = ["1", "0", missing, "0", "0"];
    for (const check of [standardRatiosReady(partial), specialRatiosReady(partial, "1")]) {
      assert.equal(check.ready, false);
      assert.equal(check.errors[0].code, "ratio_unknown");
      assert.equal(check.errors[0].stage, 2);
      assert.match(check.errors[0].message, /第 3 阶段.*0/);
    }
  }
});

test("AC3 精确百分数缩放与普通100/101/未知/零，不用浮点求和或自动补余", () => {
  assert.equal(percentText("0.1"),"10.00");
  assert.equal(percentText("0.0001"),"0.01");
  assert.equal(percentText("1"),"100.00");
  assert.equal(percentText("0"),"0.00");
  assert.equal(sumRatios(["0.1","0.2","0.7"]),"1.0");
  assert.equal(standardRatiosReady(["0.1","0.2","0.3","0.4","0"]).ready,true);
  assert.equal(standardRatiosReady(["0.1","0.2","0.3","0.4","0.01"]).ready,false);
  assert.equal(standardRatiosReady(["1","0","0","0",null]).ready,false);
  assert.equal(standardRatiosReady(["1","0","0","0","0"]).ready,true);
  for(const ratio of ["-0.01","1.01","0.00001","1e-1"]){assert.throws(()=>percentText(ratio));assert.equal(standardRatiosReady([ratio,"0","0","0","0"]).ready,false);}
  assert.equal(standardRatiosReady(["1","0","0","0"]).ready,false);
});

test("AC3 包件600/400各取10%得到60/40，总额100；各包件独立舍入再求和", () => {
  assert.deepEqual(stageAmountProjection(["600","400"],["0.1"]),{amounts:[["60.00"],["40.00"]],stageTotals:["100.00"]});
  assert.deepEqual(stageAmountProjection(["0.05","0.05"],["0.1"]),{amounts:[["0.01"],["0.01"]],stageTotals:["0.02"]});
  assert.equal(stageAmountText("600","0"),"0.00");
  assert.throws(()=>stageAmountText("600","1.1"));
});

test("AC3 草稿原值、null与零保留；确认事务头+五阶段+结束草稿一次提交", () => {
  const draft = saveTermsDraftPlan({...input(),kind:"standard",totalRatio:null,basisKind:null,basisReference:null,ratios:["0",null,"尚未约定","0.1",""]});
  assert.equal(draft.operations[0].values.r1,"0");assert.equal(draft.operations[0].values.r2,null);assert.equal(draft.operations[0].values.r3,"尚未约定");assert.equal(draft.operations[0].values.r5,"");
  const plan=confirmStandardTermsPlan(input());
  assert.equal(plan.operations.length,7);
  const header=plan.operations[0];assert.equal(header.values.base_amount,"600.00");assert.equal(header.values.total_ratio,"100.00");assert.equal(header.values.basis_reference,"agr_canonical");
  const stages=plan.operations.slice(1,6);assert.deepEqual(stages.map(stage=>stage.values.name),STAGE_NAMES);
  assert.deepEqual(stages.map(stage=>stage.values.ratio),["10.00","40.00","30.00","15.00","5.00"]);
  assert.ok(stages.every(stage=>!Object.hasOwn(stage.values,"base_amount")),"普通基数只存在权威条款头");
  for(const stage of stages)assert.deepEqual(stage.values.guard_target,{entity:"standard_stages",tempId:stage.tempId});
  assert.deepEqual(plan.operations.at(-1),{entity:"terms_drafts",kind:"delete",recordId:"draft_canonical",expectedDigest:"host-row-guard"});
  assert.throws(()=>confirmStandardTermsPlan({...input(),bases:["600","400","600","600","600"]}),{code:"terms_base"});
});

test("特殊口径可以显式101%，必须有闭集口径和真实依据引用；历史版本不更新旧行", () => {
  const values={...input(),ratios:["0.1","0.4","0.3","0.15","0.06"],totalRatio:"1.01",basisKind:"staged_non_full"};
  assert.equal(specialRatiosReady(values.ratios,values.totalRatio).ready,true);
  const plan=confirmSpecialTermsPlan(values);assert.equal(plan.operations[0].values.total_ratio,"101.00");assert.equal(plan.operations[0].values.basis_reference,"agr_canonical");
  assert.ok(plan.operations.slice(0,-1).every(operation=>operation.kind==="create"));
  assert.throws(()=>confirmSpecialTermsPlan({...values,basisAgreementRecordId:""}),{code:"terms_basis"});
  assert.throws(()=>confirmSpecialTermsPlan({...values,basisKind:"自由占位"}),{code:"terms_basis"});
  assert.equal(specialRatiosReady(values.ratios,"1").ready,false);
});

test("AC2 后补合同只新增独立绑定事实，包件身份与物料不改写", () => {
  const first=bindPackageAgreementPlan({packageRecordId:"pkg_one",agreementRecordId:"agr_one",boundDate:"2026-11-04"});
  const second=bindPackageAgreementPlan({packageRecordId:"pkg_two",agreementRecordId:"agr_one",boundDate:"2026-11-04"});
  assert.equal(first.operations.length,1);assert.equal(second.operations[0].values.agreement,"agr_one");assert.equal(first.operations[0].values.package,"pkg_one");
  const rules=TRANSACTIONS_DECLARATION.rules;
  assert.ok(rules.some(rule=>rule.entity==="package_agreement_bindings"&&rule.kind==="unique"&&rule.fields.join()==="package"));
  assert.ok(rules.some(rule=>rule.id==="binding_frozen"&&rule.frozenStates.includes("bound")&&rule.fields.includes("agreement")));
  assert.ok(!MODEL_DECLARATION.entities.find(entity=>entity.key==="packages").fields.some(field=>field.key==="agreement"));
});

test("AC4 未验收时质保起止待确认；保函约定保留5%且没有到账/票据写入", () => {
  const pending=warrantyProjection({warrantyStartRule:"acceptance",acceptanceDate:null,deliveryDate:"2026-01-01",explicitStartDate:null,warrantyDurationValue:"12",warrantyDurationUnit:"month"});
  assert.equal(pending.startDate,null);assert.equal(pending.dueDate,null);assert.match(pending.pendingReason,/验收事实缺失/);
  const actual=warrantyProjection({warrantyStartRule:"acceptance",acceptanceDate:"2024-02-29",deliveryDate:null,explicitStartDate:null,warrantyDurationValue:"1",warrantyDurationUnit:"year"});assert.equal(actual.dueDate,"2025-02-28");
  const plan=confirmStandardTermsPlan(input());assert.equal(plan.operations[5].values.ratio,"5.00");assert.equal(plan.operations[5].values.bank_guarantee,true);assert.ok(plan.operations.every(operation=>!/(invoice|receipt|cash)/.test(operation.entity)));
});

test("AC6 缺价格物料可保存草稿，没有编码替代或金额补零；编辑只接受核心字段与查询守卫", () => {
  const values={package:"pkg_one",material:"mat_one",quantity:null,price_version:null,note:null};
  const plan=catalogPlan("package_materials",values);assert.equal(plan.operations[0].values.price_version,null);assert.equal(plan.operations[0].entity,"package_materials");assert.ok(!Object.hasOwn(plan.operations[0].values,"state"));assert.ok(!Object.hasOwn(plan.operations[0].values,"amount_minor"));
  assert.ok(catalogIssues("customer_material_codes",{party:"party_one",material:"mat_one",code:null}).some(issue=>issue.field==="code"));
  const update=catalogPlan("materials",{code:"M-01",name:"合成物料",spec:"内部规格",unit:"件"},{id:"mat_one",digest:"opaque-current-query-guard",values:{}});
  assert.equal(update.operations[0].expectedDigest,"opaque-current-query-guard");
  assert.throws(()=>catalogPlan("materials",{code:"M-01",user_private_cost:"1"}));
  assert.throws(()=>catalogPlan("price_versions",{},{id:"price_one",digest:"guard",values:{}}));
});

test("canonical身份可逆派生品牌；后补合同保留原包件ID，两个绑定时拒绝猜测",()=>{
  const row={id:"canonical_package",digest:"host-guard",values:{code:"SYN-PKG",project:"canonical_project"}};
  const unbound=packageFromAuthority(row,[]);assert.equal(unbound.agreementId,null);assert.equal(canonicalPackageId(unbound.id),row.id);
  const fact={id:"canonical_binding",digest:"binding-guard",values:{package:row.id,agreement:"canonical_agreement",state:"bound"}};
  const bound=packageFromAuthority(row,[fact]);assert.equal(bound.id,unbound.id);assert.equal(bound.projectId,authorityIds.project("canonical_project"));assert.equal(bound.agreementId,authorityIds.agreement("canonical_agreement"));
  assert.throws(()=>packageFromAuthority(row,[fact,{...fact,id:"duplicate"}]),{code:"package_multiple_agreements"});
  const project=projectFromAuthority({id:"canonical_project",digest:"host-guard",values:{code:"SYN-P",name:"合成项目",customer:null,category:null,owner:null}});assert.equal(project.customerId,null);assert.equal(project.id,unbound.projectId);
});

test("质保日期保留月末和公历校验，未知触发不猜日期",()=>{
  const base={warrantyStartRule:"explicit",acceptanceDate:null,deliveryDate:null,explicitStartDate:"2024-01-31",warrantyDurationValue:"1",warrantyDurationUnit:"month"};
  assert.equal(warrantyProjection(base).dueDate,"2024-02-29");
  assert.equal(warrantyProjection({...base,explicitStartDate:"0096-02-29",warrantyDurationUnit:"year",warrantyDurationValue:"4"}).dueDate,"0100-02-28");
  assert.throws(()=>warrantyProjection({...base,explicitStartDate:"2024-02-30"}),{code:"date_day"});
  assert.throws(()=>warrantyProjection({...base,explicitStartDate:"9999-12-31",warrantyDurationUnit:"day"}),{code:"warranty_duration"});
  assert.equal(warrantyProjection({...base,explicitStartDate:null}).dueDate,null);
});

test("AC4 验收/审计事件缺失保持期限待确认，0天不会被当缺失",()=>{
  const facts={signing:"2026-01-01",delivery:"2026-02-01",acceptance:null,audit:null,warranty_end:null,explicit:null};
  assert.equal(stageDueProjection("acceptance","30",facts).dueDate,null);
  assert.match(stageDueProjection("audit","30",facts).pendingReason,/审计事实缺失/);
  assert.equal(stageDueProjection("audit","0",{...facts,audit:"2026-03-01"}).dueDate,"2026-03-01");
  assert.equal(stageDueProjection("acceptance","30",{...facts,acceptance:"2026-03-01"}).dueDate,"2026-03-31");
  assert.equal(stageDueProjection("delivery",null,facts).dueDate,null);
  assert.equal(stageDueProjection("pending","0",facts).dueDate,null);
  assert.throws(()=>stageDueProjection("未知触发","0",facts),{code:"stage_trigger"});
});

test("定标系数精度覆盖12位有效数字单价，金额基数遵循既有最小单位限额",()=>{
  const plan=catalogPlan("price_versions",{code:"SYN-PRICE",version:1,agreement:"agreement-synthetic",currency:"CNY",price:"123456789012",effective_date:null});
  assert.equal(plan.operations[0].values.price_coefficient,"123456789012");assert.equal(plan.operations[0].values.price_scale,"0");assert.ok(!Object.hasOwn(plan.operations[0].values,"price"));
  const declaration=TRANSACTIONS_DECLARATION.decimals.find(decimal=>decimal.entity==="price_versions"&&decimal.field==="price_coefficient");assert.equal(declaration.scale,0);assert.equal(declaration.digits,12);
  assert.throws(()=>catalogPlan("price_versions",{code:"SYN-PRICE",version:1,agreement:"agreement-synthetic",currency:"CNY",price:"1234567890123",effective_date:null}));
  assert.equal(stageAmountText("10000000000000","1"),"10000000000000.00");
  assert.deepEqual(stageAmountProjection(["10000000000000","10000000000000"],["1"]).stageTotals,["20000000000000.00"]);
  assert.throws(()=>stageAmountText("10000000000000.01","1"),{code:"amount_range"});
});

test("客户通用与合同范围各自唯一，不把同客户不同合同的编码误当重复",()=>{
  const global=TRANSACTIONS_DECLARATION.rules.find(rule=>rule.id==="global_customer_code_unique");const scoped=TRANSACTIONS_DECLARATION.rules.find(rule=>rule.id==="customer_code_unique");
  assert.deepEqual(global.fields,["party","material"]);assert.deepEqual(scoped.fields,["party","agreement","material"]);
  const one=catalogPlan("customer_material_codes",{party:"party-synthetic",material:"material-synthetic",agreement:"agreement-one",code:"CODE-ONE"});
  const two=catalogPlan("customer_material_codes",{party:"party-synthetic",material:"material-synthetic",agreement:"agreement-two",code:"CODE-TWO"});
  const common=catalogPlan("customer_global_codes",{party:"party-synthetic",material:"material-synthetic",code:"CODE-GLOBAL"});
  assert.equal(one.operations[0].values.agreement,"agreement-one");assert.equal(two.operations[0].values.agreement,"agreement-two");assert.ok(!Object.hasOwn(common.operations[0].values,"agreement"));
  assert.throws(()=>catalogPlan("customer_material_codes",{party:"party-synthetic",material:"material-synthetic",agreement:null,code:"CODE-UNKNOWN"}));
});

test("单价唯一系数/标度存储精确往返，所有合法表示保留v1十二位有效数字边界",()=>{
  assert.deepEqual(encodePrice("10.2215"),{coefficient:"102215",scale:"4"});
  assert.deepEqual(encodePrice("123456789012.0000"),{coefficient:"123456789012",scale:"0"});
  assert.equal(decodePrice("999999999999","4"),"99999999.9999");
  for(const scale of ["0","1","2","3","4"])assert.deepEqual(encodePrice(decodePrice("999999999999",scale)),{coefficient:"999999999999",scale});
  assert.deepEqual(encodePrice("0.0000"),{coefficient:"0",scale:"0"});
  for(const [coefficient,scale] of [["-1","0"],["9999999999999","4"],["1","5"],["01","1"],[null,"1"]])assert.throws(()=>decodePrice(coefficient,scale));
  assert.throws(()=>encodePrice("999999999999.9999"),{code:"decimal_precision"});
});

test("Task5正式升级保留原30表字段、128规则与正数数量契约，新护栏使用计划桶", async () => {
  const previous = baselineManifest("0.3.0");
  const formal5 = baselineManifest("0.4.0");
  const next = JSON.parse(readFileSync(new URL("../plugin/manifest.json", import.meta.url), "utf8"));
  for (const old of previous.permissions.model.entities) for (const field of old.fields)
    assert.deepEqual(next.permissions.model.entities.find(entity => entity.key === old.key).fields.find(item => item.key === field.key), field);
  for (const old of previous.permissions.transactions.rules) assert.deepEqual(next.permissions.transactions.rules.find(rule => rule.id === old.id), old);
  for (const old of previous.permissions.transactions.decimals) assert.deepEqual(next.permissions.transactions.decimals.find(decimal => decimal.entity === old.entity && decimal.field === old.field), old);
  const reservation = next.permissions.transactions.rules.find(rule => rule.kind === "reservationBalance");
  assert.equal(reservation.reservation.plans.logicalItem.target, "delivery_plan_logical_items");
  assert.equal(reservation.reservation.planItem, "plan_item");
  assert.deepEqual(reservation.reservation.purpose.path, [{ field: "owner_line", target: "delivery_lines" }]);
  const legacyFreezeIds = new Set(formal5.permissions.transactions.rules.filter(rule => rule.kind === "parentFreeze").map(rule => rule.id));
  assert.ok(next.permissions.transactions.rules.filter(rule => legacyFreezeIds.has(rule.id)).every(rule => rule.frozenStates.includes("instruction_open") && rule.frozenStates.includes("delivery_confirmed")));
});

test("Task6正式0.5.0/model4声明真实40实体/465字段/192规则/65 decimal，保留旧版交付模型", async () => {
  const previous = baselineManifest("0.4.0");
  const next = baselineManifest("0.5.0");
  assert.equal(previous.version, "0.4.0"); assert.equal(previous.permissions.model.version, 3);
  assert.equal(previous.permissions.model.entities.length, 33);
  assert.equal(previous.permissions.transactions.rules.length, 155);
  assert.equal(previous.permissions.transactions.decimals.length, 40);
  for (const old of previous.permissions.model.entities) {
    const entity = next.permissions.model.entities.find(item => item.key === old.key);
    assert.ok(entity, `缺少旧实体 ${old.key}`);
    for (const field of old.fields) assert.deepEqual(entity.fields.find(item => item.key === field.key), field);
  }
  for (const old of previous.permissions.transactions.rules) assert.deepEqual(next.permissions.transactions.rules.find(rule => rule.id === old.id), old);
  for (const old of previous.permissions.transactions.decimals) assert.deepEqual(next.permissions.transactions.decimals.find(decimal => decimal.entity === old.entity && decimal.field === old.field), old);
  assert.equal(next.version, "0.5.0"); assert.equal(next.permissions.model.version, 4);
  assert.equal(next.permissions.model.entities.length, 40);
  assert.equal(next.permissions.model.entities.reduce((sum, entity) => sum + entity.fields.length, 0), 465);
  assert.equal(next.permissions.transactions.version, 6);
  assert.equal(next.permissions.transactions.rules.length, 192);
  const scopedRules = next.permissions.transactions.rules.filter(rule => rule.settlement?.scopeDimensions);
  assert.deepEqual(scopedRules.map(rule => rule.id), ["iv_red_settlement"]);
  assert.deepEqual(scopedRules[0].settlement.scopeDimensions, [
    {capacity: "project", request: "project", actual: "project", target: "projects"},
    {capacity: "package", request: "package", actual: "package", target: "packages"},
    {capacity: "obligation", request: "obligation", actual: "obligation", target: "obligations"},
  ]);
  const redCoverage = next.permissions.transactions.rules.find(rule => rule.id === "iv_red_request_complete");
  assert.deepEqual(redCoverage.allocation.requireCompleteWhen, [
    { ref: { path: [{ field: "request", target: "invoice_requests" }], field: "direction" }, equals: "red" },
    { ref: { path: [{ field: "request", target: "invoice_requests" }], field: "status" }, equals: "confirmed" },
  ]);
  const originalAllocation = next.permissions.transactions.rules.find(rule => rule.id === "iv_request_allocation");
  assert.deepEqual({ ...redCoverage, id: originalAllocation.id, allocation: Object.fromEntries(Object.entries(redCoverage.allocation).filter(([key]) => key !== "requireCompleteWhen")) }, originalAllocation);
  assert.equal(next.permissions.transactions.decimals.length, 65);
  for (const kind of ["allocationBalance", "settlementBalance", "changeEvidence", "groupSameTarget"])
    assert.ok(next.permissions.transactions.rules.some(rule => rule.kind === kind), `缺少正式 ${kind} 守卫`);
});

test("退回规则登记完整原行/父状态/严格快照声明，数量不增加派生余额", async () => {
  const formal5 = baselineManifest("0.4.0");
  assert.equal(formal5.permissions.transactions.rules.length, 155);
  assert.equal(formal5.permissions.transactions.decimals.length, 40);
  assert.equal(TRANSACTIONS_DECLARATION.rules.length, 205);
  assert.equal(TRANSACTIONS_DECLARATION.decimals.length, 67);
  assert.deepEqual(TRANSACTIONS_DECLARATION.rules.find(rule => rule.id === "delivery_return_capacity"), {
    id: "delivery_return_capacity", kind: "reversalBalance", entity: "delivery_lines", reversal: {
      original: "original_line", quantity: "quantity", purpose: "purpose", reversalPurpose: "salesReturn", originalPurpose: "normal",
      ownerPath: [{ field: "document", target: "delivery_documents" }], ownerStateField: "phase",
      requiredStates: ["instruction_open", "instruction_closed", "instruction_transferred", "delivery_confirmed"], confirmedState: "delivery_confirmed",
      sameFields: ["material", "project", "package", "unit", "currency"], sameOwnerFields: ["agreement"],
    },
  });
  const spec = TRANSACTIONS_DECLARATION.rules.find(rule => rule.kind === "reversalBalance").reversal;
  const original = spec.original;
  try { spec.original = "missing_original"; assert.ok(validateDeclarations().some(message => /原行/.test(message))); }
  finally { spec.original = original; }
  assert.deepEqual(validateDeclarations(), []);
});
