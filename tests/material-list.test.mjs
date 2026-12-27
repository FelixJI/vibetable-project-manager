import test from "node:test";
import assert from "node:assert/strict";
import { MODEL_DECLARATION } from "../plugin/src/domain/binding.ts";
import { catalogPlan } from "../plugin/src/catalog.ts";
import { checkMaterialList, materialListPlan, materialPlanRows, isMaterialListPlan } from "../plugin/src/material-list.ts";
import { checkMaterialCapacity } from "../plugin/src/material-capacity.ts";
import { checkFreezeCapacity } from "../plugin/src/reports/freeze-capacity.ts";

const header = "物料编号\t物料名称\t规格图号\t计量单位";
const line = i => ["QA-" + String(i).padStart(6, "0"), "样件" + i, i % 3 ? "图号 " + i : "", i % 2 ? "件" : "米"].join("\t");
const plan = count => materialListPlan(checkMaterialList(Array.from({length: count}, (_, i) => line(i)).join("\n")));
const history = count => Object.fromEntries(MODEL_DECLARATION.entities.map(({key}) => [key, key === "materials"
  ? Array.from({length: count}, (_, i) => ({id: String(i).padStart(15,"a"), values:{code:"OLD-" + i}})) : []]));

test("表头、空行和 CRLF 保留输入行序，一笔计划可反读每个原值", () => {
  const data = Array.from({length:30}, (_, i) => line(i));
  data[6] = "0007\t部件 A\t\t件";
  data[29] = "7\t部件 B\tST-07\t米";
  const check = checkMaterialList([header, "", ...data, ""].join("\r\n"));
  assert.deepEqual(check.issues, []);
  assert.equal(check.headerLine, 1);
  assert.equal(check.blankLines, 2);
  assert.equal(check.rows.length, 30);
  assert.deepEqual(check.rows[6], {line:9, values:{code:"0007", name:"部件 A",spec:null,unit:"件"}});
  const batch = materialListPlan(check);
  assert.equal(batch.operations.length, 30);
  assert.equal(new Set(batch.operations.map(o => o.tempId)).size, 30);
  assert.ok(batch.operations.every(o => o.kind === "create" && o.entity === "materials"));
  assert.deepEqual(materialPlanRows(JSON.parse(JSON.stringify(batch))), check.rows);
  assert.equal(isMaterialListPlan(plan(1)), true);
  assert.equal(isMaterialListPlan(catalogPlan("materials", check.rows[6].values)), false);
});

test("不隐式改写编号或求值，定位错列、边界空白、必填及两种重号", () => {
  const valid = checkMaterialList("a  B\t=SUM(1,2)\t\t件\nA  B\t零件\t1\t米\na B\t零件\t2\t米");
  assert.deepEqual(materialListPlan(valid).operations.map(o => o.values.code), ["a  B","A  B","a B"]);
  assert.equal(valid.rows[0].values.name, "=SUM(1,2)");
  assert.equal(materialListPlan(checkMaterialList("0007\t名称\t规格\t件")).operations.length, 1);
  const checked = checkMaterialList(["",header, "0007\t部件\t\t件", "0007\t零件\t\t米", "7\t部件\t\t件",
    "7 \t零件\t\t米", "ABC\t缺列\t件", "ABC2\t多列\t\t件\t", "\t\t\t", "A1\t\"多行", "内容\"\t\t件",
    "物料名称\t物料编号\t规格图号\t计量单位"].join("\r\n"), [{values:{code:"7"}}]);
  assert.equal(checked.headerLine, 2);
  const issue = line => checked.issues.filter(i => i.line === line).map(i => i.message).join(" ");
  for (const n of [3,4]) assert.match(issue(n), /批内/);
  assert.match(issue(5), /已建/);
  assert.match(issue(6), /物料编号.*空白/);
  assert.match(issue(7), /4 列/);
  assert.match(issue(8), /4 列/);
  assert.match(issue(9), /物料编号.*物料名称.*计量单位/);
  assert.match(issue(10), /多行|4 列/);
  assert.match(issue(11), /多行|4 列/);
  assert.match(issue(12), /表头/);
  assert.throws(() => materialListPlan(checked));
  for (const text of ["", header, header + "\n" + header, "X\t\"疑似跨行\t\t件", "X\t文\u0000本\t\t件", "A\u200b1\t混淆编号\t\t件"])
    assert.throws(() => materialListPlan(checkMaterialList(text)));
});

test("1000 条是单计划边界，超量或完整消息超限拒绝并限制结果规模", () => {
  assert.equal(plan(1000).operations.length, 1000);
  assert.throws(() => plan(1001), /1000/);
  const large = checkMaterialList("列错位\n".repeat(50000));
  assert.match(large.problem, /1000/);
  assert.ok(large.issues.length <= 1000);
  assert.throws(() => materialListPlan(checkMaterialList("0\t" + "名".repeat(360000) + "\t\t件")), /1 MiB/);
  assert.throws(() => materialListPlan(checkMaterialList("0\t" + "a".repeat(1048500) + "\t\t件")), /1 MiB/);
});

test("恢复出的清单不接受混入单条、重号、缺列、调序和额外字段", () => {
  for (const change of [
    ops => ops[0].tempId = "record",
    ops => ops[1].values.code = ops[0].values.code,
    ops => delete ops[1].values.spec,
    ops => ops.reverse(),
    ops => ops[0].values.other = "越界",
    ops => ops[1].values.name = " ",
  ]) {
    const batch = plan(2);
    change(batch.operations);
    assert.ok(isMaterialListPlan(batch));
    assert.throws(() => materialPlanRows(batch));
  }
});

test("写后两份镜像按实际物料字段核对混合历史，签发保留原门禁", () => {
  const rows = history(4500);
  assert.doesNotThrow(() => checkMaterialCapacity(rows, plan(30)));
  assert.throws(() => checkFreezeCapacity(rows, {operations:[]}), /签发后/);
  assert.throws(() => checkMaterialCapacity(rows, plan(600)), /10200 行/);
  const near = history(4998);
  assert.doesNotThrow(() => checkMaterialCapacity(near, plan(1)));
  near.projects.push({id:"synthetic", values:{code:"合成"}});
  assert.throws(() => checkMaterialCapacity(near, plan(1)), /10000 行/);
  delete rows.projects;
  assert.throws(() => checkMaterialCapacity(rows, plan(30)), /缺少|不完整/);
});

test("现有与新增物料编号共用字节口径，计入中文、JSON 转义和其它来源", () => {
  const rows = history(1);
  rows.materials[0].values.code = "中".repeat(90000);
  const batch = materialListPlan(checkMaterialList("<&>".repeat(15000) + "\t部件\t\t件"));
  assert.doesNotThrow(() => checkMaterialCapacity(history(0), batch));
  assert.throws(() => checkMaterialCapacity(rows, batch), /1024 KiB/);
  rows.materials[0].values = { code:"A", name:"名".repeat(180000) };
  assert.doesNotThrow(() => checkMaterialCapacity(rows, batch));
  rows.projects.push({id:"another", values:{code:"\u2028".repeat(50000)}});
  assert.throws(() => checkMaterialCapacity(rows, batch), /1024 KiB/);
});
