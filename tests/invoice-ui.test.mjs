import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { startInvoicing } from "../plugin/src/invoicing.ts";
import { readFileSync } from "node:fs";
import { store } from "./helpers/overview-fixture.mjs";
import { invoiceFactsFromRows, invoiceReadEntities } from "../plugin/src/invoice-writes.ts";
import { actualLineEffects, invoiceRequestRemainder } from "../plugin/src/domain/invoice.ts";

const record=(id,values)=>({id,digest:"guard-"+id,values});
function savedRequest(s,{amount=false,unknown=true}={}){
  s.data.invoice_requests=[record("r1",{request_no:"REQ",direction:amount?"red":"blue",date:"2026-01-01",currency:"CNY",status:"draft"})];
  s.data.invoice_request_lines=["a","b"].map((id,index)=>record(id,{request:"r1",order:index+1,basis:amount?"amount":"quantity",quantity:amount?"0":"10",net_amount:unknown?null:String((index+1)*10000),tax_amount:unknown?null:"0",gross_amount:unknown?null:String((index+1)*10000),currency:"CNY",material_name:id,material_unit:"件",customer_material_code:"C-A",tax_basis:"exclusive",unit_price:amount?null:"10",tax_rate:amount?null:"0",user_note:"用户扩展-"+id}));
}
function twoLineInvoice(s,{firstQuantity="6",firstAmount="6000",secondQuantity="10",secondAmount="10000",secondAllocation=false}={}){
  s.data.projects=[record("p1",{code:"P1"})];
  s.data.actual_invoices=[record("i1",{direction:"blue",invoice_no:"TWO",invoice_code:"",date:"2026-01-01",currency:"CNY",sign_convention:"signed"})];
  s.data.actual_invoice_lines=[record("l1",{invoice:"i1",order:1,face_name:"A",face_unit:"件",quantity:"10",net_amount:"10000",tax_amount:"0",gross_amount:"10000"}),record("l2",{invoice:"i1",order:2,face_name:"B",face_unit:"件",quantity:secondQuantity,net_amount:secondAmount,tax_amount:"0",gross_amount:secondAmount})];
  s.data.invoice_allocations=firstQuantity===null?[]:[record("a1",{invoice:"i1",actual_line:"l1",owner_kind:"project",project:"p1",quantity:firstQuantity,net_amount:firstAmount,tax_amount:"0",gross_amount:firstAmount})];
  if(secondAllocation)s.data.invoice_allocations.push(record("a2",{invoice:"i1",actual_line:"l2",owner_kind:"project",project:"p1",quantity:secondQuantity,net_amount:secondAmount,tax_amount:"0",gross_amount:secondAmount}));
}
// 权威记录倒序返回（recordId 迭代序与持久 order 相反），复现 QA6-TWO-6 票面行序缺陷。
function reversedInvoice(s){
  s.data.projects=[record("p1",{code:"P1"})];
  s.data.actual_invoices=[record("i1",{direction:"blue",invoice_no:"REV-TWO",invoice_code:"",date:"2026-01-01",currency:"CNY",sign_convention:"signed"})];
  s.data.actual_invoice_lines=[record("l4",{invoice:"i1",order:2,face_name:"四件行",face_unit:"件",quantity:"4",net_amount:"4000",tax_amount:"0",gross_amount:"4000"}),record("l2",{invoice:"i1",order:1,face_name:"两件行",face_unit:"件",quantity:"2",net_amount:"2000",tax_amount:"0",gross_amount:"2000"})];
}
function reversedRequest(s){
  s.data.invoice_requests=[record("r1",{request_no:"REV-REQ",direction:"blue",date:"2026-01-01",currency:"CNY",status:"draft"})];
  s.data.invoice_request_lines=[record("b",{request:"r1",order:2,basis:"quantity",quantity:"8",net_amount:null,tax_amount:null,gross_amount:null,currency:"CNY",material_name:"B行",material_unit:"件",customer_material_code:"C-B",tax_basis:"exclusive",unit_price:"10",tax_rate:"0"}),record("a",{request:"r1",order:1,basis:"quantity",quantity:"2",net_amount:null,tax_amount:null,gross_amount:null,currency:"CNY",material_name:"A行",material_unit:"件",customer_material_code:"C-A",tax_basis:"exclusive",unit_price:"10",tax_rate:"0"})];
}
const plainQuantity=quantity=>quantity.includes(".")?quantity.replace(/0+$/,"").replace(/\.$/,""):quantity;

// 插件侧 DOM/计划行为单测；不代替正式 PocketBase 或 WPF/WebView2 验收。
function mount({bound=true,readFailure=false}={}){
  const dom = new JSDOM('<section id="invoicing"></section>');
  const style = dom.window.document.createElement("style");
  style.textContent = readFileSync(new URL("../plugin/ui/style.css", import.meta.url), "utf8");
  dom.window.document.head.append(style);
  const data=Object.fromEntries(invoiceReadEntities.map(e=>[e,[]]));let dirty=false,after=null,flight=null,discard=null;
  const plans = [], errors = [];
  const host = store({}, entity => {
    if (readFailure) throw Error("读取失败");
    return data[entity];
  });
  const { authority } = host;
  if (!bound) authority.model.bindings = {};
  const ui=startInvoicing(dom.window.document.querySelector("section"),authority,action=>{flight=action().then(()=>true).catch(error=>{errors.push(error.message);return false;});return flight;},async(plan,callback)=>{plans.push(JSON.parse(JSON.stringify(plan)));after=callback;authority.pending={requestId:"original_request",phase:"prepared"};},value=>{dirty=value;},(action,origin)=>{discard={action,origin};});
  const doc=dom.window.document,$=id=>doc.getElementById(id);const set=(id,value,event="input")=>{$(id).value=value;$(id).dispatchEvent(new dom.window.Event(event,{bubbles:true}));};
  return{dom,doc,$,set,ui,authority,host,plans,errors,data,get dirty(){return dirty;},get after(){return after;},get flight(){return flight;},get discard(){return discard;},failReads(){readFailure=true;}};
}
test("开票列表刷新先确认未存编辑，读取失败仍保留票面，明确重试成功后才清空", async () => {
  const s = mount();
  try {
    await s.ui.load();
    s.set("invoice-view", "actual", "change");
    s.$("invoice-new").click();
    s.set("invoice-number", "SYN-KEEP");
    s.set("invoice-line-name", "临时明细");
    s.$("invoice-refresh").click();
    assert.equal(s.discard.origin, s.$("invoice-refresh"));
    assert.equal(s.$("invoice-number").value, "SYN-KEEP");
    s.host.options.beforeVersions = () => { throw new Error("合成版本读取中断"); };
    assert.equal(await s.discard.action(), false);
    assert.equal(s.dirty, true);
    assert.equal(s.$("invoice-number").value, "SYN-KEEP");
    assert.equal(s.$("invoice-line-name").value, "临时明细");
    assert.equal(s.$("invoice-save").disabled, true);
    assert.match(s.$("invoice-feedback").textContent, /合成版本读取中断/);
    s.host.options.beforeVersions = undefined;
    assert.equal(await s.discard.action(), true);
    assert.equal(s.dirty, false);
    assert.equal(s.$("invoice-number").value, "");
    assert.equal(s.$("invoice-line-name").value, "");
    assert.equal(s.$("invoice-editor").hidden, true);
    assert.equal(s.$("invoice-new").disabled, false);
    assert.equal(s.plans.length, 0);
  } finally { s.dom.window.close(); }
});

test("申请来源按实际交付和发货指令分开列出，使用中文单据说明，预览保留原始行关系", async () => {
  const s = mount();
  try {
    s.data.materials = [record("mat01", { code: "M1", name: "配件" })];
    s.data.delivery_documents = [record("d1", { phase: "delivery_confirmed", document_no: "D-01" }),
      record("i1", { phase: "instruction_open", document_no: "I-01" }),
      record("d2", { phase: "delivery_draft", document_no: "D-02" }),
      record("i2", { phase: "instruction_draft", document_no: "I-02" })];
    s.data.delivery_lines = ["d1", "i1", "d2", "i2"].map((document, index) => record("line" + index, { document, quantity: "2", material: "mat01" }));
    s.data.obligations = [record("a", { source_key: "定额 A" }), record("b", { source_key: "定额 B" })];
    await s.ui.load();
    s.$("invoice-new").click();
    for (const [field, value] of Object.entries({ number: "REQ-01", date: "2026-01-01", "line-name": "配件", "line-quantity": "2",
      "line-unit": "件", "line-price": "10", "line-rate": "0", "line-customer": "C-A" })) s.set("invoice-" + field, value);
    s.$("invoice-line-add").click();
    s.set("invoice-source-target", "a", "change");
    s.set("invoice-source-obligation", "b", "change");
    s.set("invoice-source-quantity", "1");
    s.$("invoice-source-add").click();
    assert.match(s.$("invoice-feedback").textContent, /义务与所选来源不一致/);
    assert.equal(s.$("invoice-edit-sources").childElementCount, 0);
    s.set("invoice-source-obligation", "", "change");
    for (const [kind, id, label] of [["delivery", "line0", /实际交付行.*D-01.*配件.*数量 1/], ["instructionLine", "line1", /发货指令行.*I-01.*配件.*数量 1/]]) {
      s.set("invoice-source-kind", kind, "change");
      assert.deepEqual([...s.$("invoice-source-target").options].map(o => o.value), ["", id]);
      s.set("invoice-source-target", id, "change");
      s.$("invoice-source-add").click();
      assert.match(s.$("invoice-edit-sources").lastElementChild.textContent, label);
    }
    s.$("invoice-save").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    assert.equal(s.plans.length, 1);
    const sources = s.plans[0].operations.filter(op => op.entity === "invoice_request_sources");
    assert.deepEqual(sources.map(op => [op.values.source_kind, op.values.delivery_line, op.values.quantity]),
      [["delivery", "line0", "1"], ["instructionLine", "line1", "1"]]);
  } finally { s.dom.window.close(); }
});

test("开票能区分空列表和失败，跨页定位后刷新删除的目标不再展示旧详情", async () => {
  const s = mount();
  try {
    await s.ui.load();
    assert.equal(s.$("invoice-empty").hidden, false);
    assert.match(s.$("invoice-empty").textContent, /新增申请/);
    s.set("invoice-view", "actual", "change");
    assert.match(s.$("invoice-empty").textContent, /登记真实票据/);
    savedRequest(s);
    const request = s.data.invoice_requests[0], line = s.data.invoice_request_lines[0];
    for (let index = 0; index < 150; index++) {
      const id = "sample" + index;
      s.data.invoice_requests.unshift(record(id, { ...request.values, request_no: "S-" + index }));
      s.data.invoice_request_lines.unshift(record("l" + index, { ...line.values, request: id }));
    }
    await s.ui.load();
    s.ui.locate("invoice_request_lines", "a");
    assert.equal(s.$("invoice-empty").hidden, true);
    assert.match(s.$("invoice-pages").textContent, /151–151 \/ 151/);
    assert.equal(s.$("invoice-list").children.length, 1);
    assert.match(s.$("invoice-detail").textContent, /REQ/);
    s.$("invoice-pages").querySelector("button").click();
    assert.equal(s.$("invoice-list").children.length, 150);
    s.data.invoice_requests = [];
    s.data.invoice_request_lines = [];
    await s.ui.load();
    assert.equal(s.$("invoice-detail").textContent, "");
    assert.equal(s.$("invoice-pages").hidden, true);
    assert.equal(s.$("invoice-empty").hidden, false);
    assert.throws(() => s.ui.locate("invoice_requests", "r1"), /找不到来源/);
    s.failReads();
    await assert.rejects(s.ui.load(), /读取失败/);
    assert.equal(s.$("invoice-empty").hidden, true);
    assert.equal(s.$("invoice-view").disabled, true);
    assert.equal(s.$("invoice-refresh").disabled, false);
    assert.match(s.$("invoice-feedback").textContent, /读取失败/);
  } finally { s.dom.window.close(); }
});

function actualLine(s){s.set("invoice-view","actual","change");s.$("invoice-new").click();s.set("invoice-number","SYN-RAW");s.set("invoice-date","2026-01-02");s.set("invoice-line-name","未映射票面");s.set("invoice-line-quantity","10");s.set("invoice-line-net","99.99");s.set("invoice-line-tax-amount","0");s.set("invoice-line-gross","99.99");s.$("invoice-line-add").click();}

test("新红申请缺原蓝归属时预览拒绝并保留输入，仍可存草稿", async () => {
  const s = mount();
  try {
    await s.ui.load();
    s.$("invoice-new").click();
    s.set("invoice-direction", "red", "change");
    for (const [field, value] of [
      ["number", "RED-REQUEST"], ["date", "2026-01-02"], ["line-name", "合成红申请行"], ["line-unit", "件"],
      ["line-quantity", "10"], ["line-price", "10"], ["line-rate", "0"], ["line-customer", "C-A"],
    ]) s.set("invoice-" + field, value);
    s.$("invoice-line-add").click();
    s.$("invoice-save").click();
    await s.flight;
    assert.match(s.errors.at(-1), /红字申请 RED-REQUEST 第 1 行缺少原蓝归属/);
    assert.equal(s.plans.length, 0);
    assert.equal(s.authority.pending, null);
    assert.equal(s.dirty, true);
    assert.equal(s.$("invoice-number").value, "RED-REQUEST");
    assert.match(s.$("invoice-edit-lines").textContent, /合成红申请行/);
    s.$("invoice-save-draft").click();
    await s.flight;
    assert.equal(s.plans.length, 1);
    assert.equal(s.plans[0].operations.find(op => op.entity === "invoice_requests").values.status, "draft");
    assert.equal(s.plans[0].operations.find(op => op.entity === "invoice_request_lines").values.net_amount, null);
    assert.equal(s.plans[0].operations.some(op => op.entity === "invoice_request_sources"), false);
  } finally { s.dom.window.close(); }
});

test("0357 R1 金额申请跨行仅改名称保留各行三金额，未知金额清空且可留草稿",async()=>{for(const unknown of [false,true]){const s=mount();try{
  if(unknown)savedRequest(s,{amount:true});await s.ui.load();
  if(unknown){s.doc.querySelector("#invoice-list button").click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="继续编辑").click();}
  else{s.$("invoice-new").click();s.set("invoice-number","AMOUNT");s.set("invoice-date","2026-01-01");s.set("invoice-line-basis","amount","change");s.set("invoice-line-unit","件");s.set("invoice-line-quantity","0");for(const [name,amount]of [["a","100"],["b","200"]]){s.set("invoice-line-name",name);s.set("invoice-line-net",amount);s.set("invoice-line-tax-amount","0");s.set("invoice-line-gross",amount);s.$("invoice-line-add").click();}}
  const controls=()=>[...s.$("invoice-line-fields").querySelectorAll("input, select")];const applied=controls().map(control=>control.value);
  s.set("invoice-line-net","999");s.set("invoice-line-tax-amount","9");s.set("invoice-line-gross","1008");
  const edit=index=>s.doc.querySelectorAll("#invoice-edit-lines tr")[index].querySelector("button").click();
  // 未加入申请的行内容不能被切换行默默覆盖：先明确提醒，还原后才切换。
  edit(1);assert.match(s.$("invoice-feedback").textContent,unknown?/未添加的内容/:/未应用的修改/);assert.equal(s.$("invoice-line-net").value,"999");assert.equal(s.doc.activeElement,s.$(unknown?"invoice-line-add":"invoice-line-update"));
  for(const [index,control] of controls().entries())control.value=applied[index];
  edit(1);assert.equal(s.$("invoice-feedback").textContent,"");assert.equal(s.$("invoice-line-net").value,unknown?"":"200.00");edit(0);assert.equal(s.$("invoice-line-net").value,unknown?"":"100.00");assert.equal(s.$("invoice-line-tax-amount").value,unknown?"":"0.00");assert.equal(s.$("invoice-line-gross").value,unknown?"":"100.00");
  s.set("invoice-line-name","A改名");s.$("invoice-line-update").click();s.$(unknown?"invoice-save-draft":"invoice-save").click();await s.flight;assert.deepEqual(s.errors,[]);const ops=s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines");if(unknown){assert.equal(ops.find(op=>op.recordId==="a").values.net_amount,null);assert.equal(ops.some(op=>op.recordId==="b"),false);}else assert.deepEqual(ops.map(op=>op.values.net_amount),["10000","20000"]);
}finally{s.dom.window.close();}}});

test("0357 R2 已保存草稿拆合保留canonical与扩展，普通改名更新原行",async()=>{const s=mount();try{
  savedRequest(s);await s.ui.load();s.doc.querySelector("#invoice-list button").click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="继续编辑").click();
  s.doc.querySelector("#invoice-edit-lines button").click();s.set("invoice-line-quantity","2");s.$("invoice-line-split").click();assert.match(s.$("invoice-feedback").textContent,/已保存.*拆/);assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length,2);
  for(const pick of s.doc.querySelectorAll(".invoice-merge-pick"))pick.checked=true;s.$("invoice-lines-merge").click();assert.match(s.$("invoice-feedback").textContent,/已保存.*合/);assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length,2);
  // 拆分被拒后所填数量 2 仍是未应用改动：再次点击编辑行先被提醒，不会带着 2 默默改名保存。
  s.doc.querySelector("#invoice-edit-lines button").click();assert.match(s.$("invoice-feedback").textContent,/未应用的修改/);assert.equal(s.$("invoice-line-quantity").value,"2");
  s.set("invoice-line-quantity","10");s.doc.querySelector("#invoice-edit-lines button").click();assert.equal(s.$("invoice-feedback").textContent,"");s.set("invoice-line-name","只改名称");s.$("invoice-line-update").click();s.$("invoice-save-draft").click();await s.flight;assert.deepEqual(s.errors,[]);const ops=s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines");assert.equal(ops.length,1);assert.equal(ops[0].kind,"update");assert.equal(ops[0].recordId,"a");assert.equal(plainQuantity(ops[0].values.quantity),"10");assert.equal(s.data.invoice_request_lines[0].values.user_note,"用户扩展-a");assert.equal(Object.hasOwn(ops[0].values,"user_note"),false);
}finally{s.dom.window.close();}});

test("数量合并不吞掉金额型申请；拒绝后原两行仍可确认", async () => {
  for (const firstBasis of ["quantity", "amount"]) {
    const s = mount();
    try {
      await s.ui.load();
      s.$("invoice-new").click();
      s.set("invoice-number", "MIXED-BASIS");
      s.set("invoice-date", "2026-01-01");
      s.set("invoice-line-unit", "件");
      s.set("invoice-line-customer", "C-A");
      s.set("invoice-line-price", "10");
      s.set("invoice-line-rate", "0");
      for (const [name, basis, net] of [["A", firstBasis, "100"], ["B", "amount", "100"]]) {
        s.set("invoice-line-basis", basis, "change");
        s.set("invoice-line-name", name);
        s.set("invoice-line-quantity", basis === "quantity" ? "10" : "0");
        s.set("invoice-line-net", net);
        s.set("invoice-line-tax-amount", "0");
        s.set("invoice-line-gross", net);
        s.$("invoice-line-add").click();
      }
      for (const pick of s.doc.querySelectorAll(".invoice-merge-pick")) pick.checked = true;
      s.$("invoice-lines-merge").click();
      assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length, 2, firstBasis);
      assert.match(s.$("invoice-feedback").textContent, /数量型/);
      assert.equal(s.plans.length, 0);
      s.$("invoice-save").click();
      await s.flight;
      assert.deepEqual(s.errors, []);
      const rows = s.plans[0].operations.filter(op => op.entity === "invoice_request_lines");
      assert.deepEqual(rows.map(({ values }) => [values.basis, values.net_amount, values.tax_amount, values.gross_amount]),
        [[firstBasis, "10000", "0", "10000"], ["amount", "10000", "0", "10000"]]);
    } finally { s.dom.window.close(); }
  }
});

test("0357 R3 更换归属目标先确认，取消保留更正输入，确认清旧目标全部输入",async()=>{const s=mount();try{
  twoLineInvoice(s);await s.ui.load();s.set("invoice-view","actual","change");s.doc.querySelector("#invoice-list button").click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="更正归属").click();s.set("invoice-covered-quantity","5");s.set("invoice-covered-net","50");s.set("invoice-fulfill-evidence","旧兑现依据");s.set("invoice-allocation-evidence","更正A依据");
  const next=[...s.doc.querySelectorAll("#invoice-detail button")].filter(b=>b.textContent==="分配此行")[1];next.click();assert.ok(s.discard);assert.equal(s.discard.origin,next);assert.equal(s.$("invoice-covered-quantity").value,"5");assert.equal(s.$("invoice-covered-net").value,"50");assert.equal(s.$("invoice-allocation-evidence").value,"更正A依据");assert.equal(s.$("invoice-remove").hidden,false);
  await s.discard.action();for(const id of ["invoice-covered-quantity","invoice-covered-net","invoice-covered-tax","invoice-covered-gross","invoice-anchor","invoice-fulfill-evidence","invoice-allocation-evidence"])assert.equal(s.$(id).value,"",id);assert.equal(s.$("invoice-remove").hidden,true);
  s.set("invoice-owner-kind","project","change");s.set("invoice-owner-target","p1","change");s.set("invoice-covered-quantity","2");s.$("invoice-allocate").click();await s.flight;assert.deepEqual(s.errors,[]);const op=s.plans[0].operations.find(op=>op.entity==="invoice_allocations");assert.equal(op.kind,"create");assert.equal(op.values.actual_line,"l2");assert.equal(op.recordId,undefined);
}finally{s.dom.window.close();}});

test("0357 R4 归属状态按逐行四维余量区分，跨行正负不得抵消",async()=>{for(const [options,status] of [[{firstQuantity:null},"待核对 · 未归属"],[{},"部分归属"],[{firstQuantity:"10",firstAmount:"10000",secondAllocation:true},"已全部归属"],[{secondQuantity:"-4",secondAmount:"-4000"},"部分归属"],[{firstQuantity:"10",firstAmount:"9999",secondAllocation:true},"部分归属"]]){const s=mount();try{twoLineInvoice(s,options);await s.ui.load();s.set("invoice-view","actual","change");assert.equal(s.doc.querySelector("#invoice-list tr td:nth-child(4)").textContent,status);}finally{s.dom.window.close();}}const s=mount();try{twoLineInvoice(s,{firstQuantity:null});s.data.actual_invoices[0].values.direction="red";s.data.actual_invoice_lines.forEach(l=>{l.values.red_kind="physicalReturn";});await s.ui.load();s.set("invoice-view","actual","change");assert.match(s.doc.querySelector("#invoice-list tr td:nth-child(4)").textContent,/待核对/);}finally{s.dom.window.close();}});

test("票面详情分别显示未分摊金额和未归项目金额，保留红字符号及零", async () => {
  for (const scenario of [
    { direction: "blue", basis: "amount", face: "10000", covered: "10000", remainder: "0.00", unassigned: "100.00" },
    { direction: "blue", basis: "quantity", face: "10000", covered: "2000", remainder: "40.00", unassigned: "60.00", project: true },
    { direction: "red", basis: "amount", face: "-10000", covered: "10000", remainder: "0.00", unassigned: "-100.00" },
    { direction: "red", basis: "amount", face: "-10000", covered: "10000", remainder: "0.00", unassigned: "0.00", anchorProject: true },
    { direction: "blue", basis: "quantity", face: "0", covered: "0", remainder: "0.00", unassigned: "0.00" },
  ]) {
    const s = mount();
    try {
      const { direction, basis, face, covered, remainder, unassigned, project, anchorProject } = scenario;
      const red = direction === "red", amount = basis === "amount";
      const quantity = amount ? "0" : "10", sourceQuantity = project ? "2" : quantity;
      s.data.projects = [record("p1", { code: "P1" })];
      s.data.packages = [record("k1", { code: "K1", project: "p1" })];
      s.data.obligations = [record("o1", { source_key: "O1", package: "k1" })];
      s.data.column_batches = [record("c1", { package: "k1" })];
      s.data.invoice_requests = [record("rq", { request_no: "SYN-REQ", direction, date: "2026-01-01", currency: "CNY", status: "confirmed" })];
      s.data.invoice_request_lines = [record("rl", {
        request: "rq", order: 1, basis, quantity: sourceQuantity, net_amount: covered, tax_amount: "0", gross_amount: covered,
        currency: "CNY", material_name: "通知行", material_unit: "件", tax_basis: "exclusive", unit_price: amount ? null : "10", tax_rate: amount ? null : "0",
      })];
      s.data.invoice_request_sources = [record("rs", {
        request_line: "rl", source_kind: red ? "originalBlue" : "columnBatch", column_batch: red ? null : "c1", original_blue_allocation: red ? "blue_share" : null,
        quantity: sourceQuantity, net_amount: covered, tax_amount: "0", gross_amount: covered,
      })];
      s.data.actual_invoices = [record("iv", { invoice_no: "SYN-FACE", direction, date: "2026-01-02", currency: "CNY", sign_convention: "signed", original_invoice: red ? "blue" : null })];
      s.data.actual_invoice_lines = [record("il", { invoice: "iv", order: 1, face_name: "票面", face_unit: "件", quantity, net_amount: face, tax_amount: "0", gross_amount: face, red_kind: red ? "priceDiscount" : null })];
      s.data.invoice_allocations = [record("source_share", {
        invoice: "iv", actual_line: "il", owner_kind: "requestSource", application_source: "rs", original_blue_allocation: red ? "blue_share" : null,
        quantity: sourceQuantity, net_amount: red ? face : covered, tax_amount: "0", gross_amount: red ? face : covered,
      })];
      if (project)
        s.data.invoice_allocations.push(record("project_share", { invoice: "iv", actual_line: "il", owner_kind: "project", project: "p1", quantity: "4", net_amount: "4000", tax_amount: "0", gross_amount: "4000" }));
      if (amount)
        s.data.invoice_adjustments = [record("done", { type: "fulfillAmount", request_source: "rs", actual_allocation: "source_share", quantity: "0", net_amount: covered, tax_amount: "0", gross_amount: covered, evidence: "按实票兑现" })];
      if (red) {
        s.data.actual_invoices.push(record("blue", { invoice_no: "SYN-BLUE", direction: "blue", date: "2026-01-01", currency: "CNY", sign_convention: "signed" }));
        s.data.actual_invoice_lines.push(record("blue_line", { invoice: "blue", order: 1, face_name: "原蓝", face_unit: "件", quantity: "10", net_amount: "10000", tax_amount: "0", gross_amount: "10000" }));
        s.data.invoice_allocations.push(record("blue_share", {
          invoice: "blue", actual_line: "blue_line", owner_kind: "columnBatch", column_batch: "c1", quantity: "10",
          net_amount: "10000", tax_amount: "0", gross_amount: "10000",
          project: anchorProject ? "p1" : null, package: anchorProject ? "k1" : null, obligation: anchorProject ? "o1" : null,
        }));
      }
      await s.ui.load();
      s.set("invoice-view", "actual", "change");
      const item = s.doc.querySelector("#invoice-list tr");
      assert.equal(item.cells[3].textContent, project ? "部分归属" : anchorProject ? "已全部归属" : "待核对 · 未归属项目");
      item.querySelector("button").click();
      assert.equal(s.doc.querySelector("#invoice-detail tr[data-line-order] td:nth-child(6)").textContent,
        `未分摊 ${remainder} CNY · 未归属项目 ${unassigned} CNY`);
      if (anchorProject) {
        assert.equal(s.doc.querySelector("#invoice-detail tr:nth-child(2) td:nth-child(6)").textContent, "P1 · K1 · O1");
        [...s.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "更正归属").click();
        assert.equal(s.$("invoice-allocation-scope").textContent, "当前归属 P1 · K1 · O1");
        assert.equal(s.$("invoice-anchor").value, "ial_blue_share");
        s.set("invoice-allocation-evidence", "复核已保存归属");
        s.$("invoice-allocate").click();
        await s.flight;
        assert.deepEqual(s.errors, []);
        assert.equal(s.plans[0].operations.some(op => op.entity === "invoice_allocations"), false);
      }
    } finally { s.dom.window.close(); }
  }
});

test("缺7实体绑定明确依赖阻断，正常表单不会用旧Host假保存",async()=>{const s=mount({bound:false});try{await assert.rejects(s.ui.load(),/升级开票模型/);assert.equal(s.$("invoice-new").disabled,true);assert.equal(s.$("invoice-save").disabled,true);assert.equal(s.plans.length,0);}finally{s.dom.window.close();}});
test("真实票独立登记，unknown保留输入/原请求且不重提，applied刷新失败清掉旧payload",async()=>{const s=mount();try{await s.ui.load();actualLine(s);s.$("invoice-save").click();await s.flight;assert.equal(s.plans.length,1);assert.equal(s.plans[0].operations.some(op=>op.entity==="invoice_requests"),false);assert.equal(s.plans[0].operations.find(op=>op.entity==="actual_invoice_lines").values.net_amount,"9999");assert.equal(s.$("invoice-number").value,"SYN-RAW");assert.equal(s.dirty,true);s.authority.pending.phase="submitted";s.ui.availability(false);s.$("invoice-save").click();await s.flight;assert.equal(s.plans.length,1);assert.equal(s.authority.pending.requestId,"original_request");const head=s.plans[0].operations.find(op=>op.entity==="actual_invoices");s.authority.pending=null;s.failReads();await assert.rejects(s.after({status:"applied",newIds:{actual_invoices:{[head.tempId]:"saved_invoice"}}}),/读取失败/);assert.equal(s.dirty,false);assert.equal(s.$("invoice-editor").hidden,true);assert.equal(s.$("invoice-save").disabled,true);s.$("invoice-save").click();assert.equal(s.plans.length,1);}finally{s.dom.window.close();}});
test("数量申请A10可显式拆A2+A8并逐行舍入，缺客户码可保存草稿，替换需确认",async()=>{const s=mount();try{await s.ui.load();s.$("invoice-new").click();s.set("invoice-number","SYN-REQ");s.set("invoice-date","2026-01-01");s.set("invoice-line-name","A");s.set("invoice-line-unit","件");s.set("invoice-line-quantity","10");s.set("invoice-line-price","10.2215");s.set("invoice-line-rate","0");s.$("invoice-line-add").click();s.doc.querySelector("#invoice-edit-lines button").click();s.set("invoice-line-quantity","2");s.$("invoice-line-split").click();assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length,2);s.$("invoice-save-draft").click();await s.flight;assert.equal(s.plans.length,1);const lines=s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines");assert.deepEqual(lines.map(op=>op.values.quantity),["2.000","8.000"]);assert.deepEqual(lines.map(op=>op.values.net_amount),[null,null]);s.authority.pending=null;s.ui.availability(false);s.$("invoice-new").click();assert.ok(s.discard);assert.equal(s.$("invoice-number").value,"SYN-REQ");assert.equal(s.dirty,true);}finally{s.dom.window.close();}});
test("键盘保存沿同一入口且首个必填焦点保留，没有form submit依赖",async()=>{const s=mount();try{await s.ui.load();actualLine(s);s.set("invoice-number","");s.$("invoice-line-name").dispatchEvent(new s.dom.window.KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true,cancelable:true}));await s.flight;assert.equal(s.plans.length,0);assert.equal(s.doc.activeElement,s.$("invoice-number"));assert.equal(s.$("invoice-number").getAttribute("aria-invalid"),"true");assert.equal(s.$("invoice-line-name").value,"未映射票面");}finally{s.dom.window.close();}});

test("登记和更正原票的按钮、Ctrl+Enter、Meta+Enter 都要求先应用票面行修改", async () => {
  for (const correction of [false, true]) {
    const s = mount();
    try {
      if (correction) twoLineInvoice(s, { firstQuantity: null, secondAmount: "9999" });
      await s.ui.load();
      if (correction) {
        s.set("invoice-view", "actual", "change");
        s.doc.querySelector("#invoice-list button").click();
        [...s.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "有依据更正").click();
        s.set("invoice-line-gross", "98");
        s.$("invoice-save").click();
        await s.flight;
        assert.equal(s.plans.length, 0);
        assert.match(s.$("invoice-feedback").textContent, /添加行/);
        s.set("invoice-line-gross", "");
        s.doc.querySelector("#invoice-edit-lines tr:nth-child(2) button").click();
        s.set("invoice-evidence", "核对原票");
      } else {
        actualLine(s);
      }
      assert.equal(s.$("invoice-line-gross").value, "99.99");
      s.set("invoice-line-net", "98");
      s.set("invoice-line-gross", "98");
      const preview = () => s.$("invoice-save").click();
      const keyPreview = key => s.$("invoice-line-gross").dispatchEvent(new s.dom.window.KeyboardEvent("keydown", {
        key: "Enter", [key]: true, bubbles: true, cancelable: true,
      }));
      for (const save of [preview, () => keyPreview("ctrlKey"), () => keyPreview("metaKey")]) {
        save();
        await s.flight;
        assert.equal(s.plans.length, 0);
        assert.match(s.$("invoice-feedback").textContent, /更新选中行/);
        assert.equal(s.doc.activeElement, s.$("invoice-line-update"));
        assert.equal(s.$("invoice-line-gross").value, "98");
      }
      if (correction) {
        s.doc.querySelector("#invoice-edit-lines tr:nth-child(1) button").click();
        assert.equal(s.$("invoice-line-gross").value, "98");
      }
      s.$("invoice-line-update").click();
      keyPreview("ctrlKey");
      await s.flight;
      assert.deepEqual(s.errors, []);
      const ops = s.plans[0].operations.filter(op => op.entity === "actual_invoice_lines");
      assert.equal(ops.length, 1);
      assert.equal(ops[0].kind, correction ? "update" : "create");
      if (correction) assert.equal(ops[0].recordId, "l2");
      assert.equal(ops[0].values.net_amount, "9800");
      assert.equal(ops[0].values.gross_amount, "9800");
    } finally { s.dom.window.close(); }
  }
});

test("登记票面按最终方向保存三行原因，切换方向保留每行已选原因", async () => {
  for (const [initial, ...changes] of [["blue", "red"], ["red", "blue"], ["red", "blue", "red"]]) {
    const s = mount();
    try {
      await s.ui.load();
      s.set("invoice-view", "actual", "change");
      s.$("invoice-new").click();
      s.set("invoice-direction", initial, "change");
      s.set("invoice-convention", "magnitude", "change");
      s.set("invoice-number", "SYN-DIRECTION");
      s.set("invoice-date", "2026-01-02");
      s.set("invoice-line-quantity", "2");
      s.set("invoice-line-net", "20");
      s.set("invoice-line-tax-amount", "0");
      s.set("invoice-line-gross", "20");
      for (const [name, reason] of [["退回行", "physicalReturn"], ["折让行", "priceDiscount"], ["待核对行", ""]]) {
        s.set("invoice-line-name", name);
        s.set("invoice-line-kind", reason, "change");
        s.$("invoice-line-add").click();
      }

      for (const direction of changes) {
        s.set("invoice-direction", direction, "change");
        if (initial === "blue") continue;
        const controls = s.doc.querySelectorAll("#invoice-edit-lines tr td:last-child button:first-child");
        for (const [index, reason] of ["physicalReturn", "priceDiscount", ""].entries()) {
          controls[index].click();
          assert.equal(s.$("invoice-line-kind").value, reason);
        }
      }
      const direction = changes.at(-1);
      s.$("invoice-save").click();
      await s.flight;
      assert.deepEqual(s.errors, []);
      const operations = s.plans[0].operations;
      assert.equal(operations.find(op => op.entity === "actual_invoices").values.direction, direction);
      assert.deepEqual(operations.filter(op => op.entity === "actual_invoice_lines").map(({ values }) => [
        values.order, values.face_name, values.red_kind, values.quantity, values.gross_amount,
      ]), [
        [1, "退回行", direction === "red" ? "physicalReturn" : null, "2", "2000"],
        [2, "折让行", direction === "red" ? "priceDiscount" : null, "2", "2000"],
        [3, "待核对行", null, "2", "2000"],
      ]);
    } finally { s.dom.window.close(); }
  }
});

test("更正以已保存票头方向解释明细，保留未更正行和原行标识", async () => {
  for (const direction of ["blue", "red"]) {
    const s = mount();
    try {
      twoLineInvoice(s, { firstQuantity: null });
      Object.assign(s.data.actual_invoices[0].values, { direction, sign_convention: "magnitude" });
      if (direction === "red") {
        s.data.actual_invoice_lines[0].values.red_kind = "physicalReturn";
        s.data.actual_invoice_lines[1].values.red_kind = "priceDiscount";
      }
      await s.ui.load();
      s.set("invoice-view", "actual", "change");
      s.doc.querySelector("#invoice-list button").click();
      [...s.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "有依据更正").click();
      assert.equal(s.$("invoice-direction").value, direction);
      assert.equal(s.$("invoice-direction").disabled, true);
      s.doc.querySelector("#invoice-edit-lines tr:first-child button").click();
      assert.equal(s.$("invoice-line-kind").value, direction === "red" ? "physicalReturn" : "");
      if (direction === "blue") s.set("invoice-line-kind", "physicalReturn", "change");
      s.set("invoice-line-name", "票面名称复核");
      s.$("invoice-line-update").click();
      s.set("invoice-evidence", "核对原票");
      s.$("invoice-save").click();
      await s.flight;
      assert.deepEqual(s.errors, []);
      const lineOps = s.plans[0].operations.filter(op => op.entity === "actual_invoice_lines");
      assert.deepEqual(lineOps.map(op => [op.kind, op.recordId, op.values.face_name, op.values.red_kind]), [
        ["update", "l1", "票面名称复核", direction === "red" ? "physicalReturn" : null],
      ]);
    } finally { s.dom.window.close(); }
  }
});

// 真实票据（登记/更正）选择或取消内部物料映射只改映射，原票面名称/单位/数量始终保留；申请通知行仍按物料自动带入。
const mappedMaterials = s => { s.data.materials = [record("m1", { code: "M1", name: "物料甲", unit: "箱" }), record("m2", { code: "M2", name: "物料乙", unit: "托" })]; };
const faceInputs = s => ["invoice-line-name", "invoice-line-unit", "invoice-line-quantity"].map(id => s.$(id).value);
const faceRows = s => [...s.doc.querySelectorAll("#invoice-edit-lines tr")].map(row => [row.cells[1].textContent, row.cells[2].textContent]);

test("登记真实票据：选择或取消内部物料映射不改写原票面名称、单位、数量，提交按原件保存", async () => {
  const s = mount();
  try {
    mappedMaterials(s);
    await s.ui.load();
    s.set("invoice-view", "actual", "change");
    s.$("invoice-new").click();
    s.set("invoice-number", "SYN-FACE-MAP");
    s.set("invoice-date", "2026-01-02");
    // 票面为空时选物料也不自动带入：真实票面名称、单位只能来自原件，不得借用内部物料名称。
    s.set("invoice-line-material", "m1", "change");
    assert.deepEqual(faceInputs(s), ["", "", ""], "真实票面不得由内部物料自动带入");
    s.set("invoice-line-name", "原票*甲（客户叫法）"); s.set("invoice-line-unit", "托盘"); s.set("invoice-line-quantity", "3");
    s.set("invoice-line-net", "30"); s.set("invoice-line-tax-amount", "0"); s.set("invoice-line-gross", "30");
    const first = ["原票*甲（客户叫法）", "托盘", "3"];
    s.set("invoice-line-material", "m2", "change");
    assert.deepEqual(faceInputs(s), first, "改选内部物料不得改写原票面名称、单位、数量");
    s.set("invoice-line-material", "", "change");
    assert.deepEqual(faceInputs(s), first, "取消内部物料不得改写原票面名称、单位、数量");
    s.set("invoice-line-material", "m1", "change");
    assert.deepEqual(faceInputs(s), first, "重新选择内部物料仍不得改写原票面");
    s.$("invoice-line-add").click();
    // 第二行先选映射再取消：原件票面同样原样保留。
    s.set("invoice-line-name", "原票乙行"); s.set("invoice-line-unit", "卷"); s.set("invoice-line-quantity", "2");
    s.set("invoice-line-net", "20"); s.set("invoice-line-tax-amount", "0"); s.set("invoice-line-gross", "20");
    s.set("invoice-line-material", "m2", "change");
    s.set("invoice-line-material", "", "change");
    assert.deepEqual(faceInputs(s), ["原票乙行", "卷", "2"]);
    s.$("invoice-line-add").click();
    assert.deepEqual(faceRows(s), [["原票*甲（客户叫法）", "3 托盘"], ["原票乙行", "2 卷"]]);
    s.$("invoice-save").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    const ops = s.plans[0].operations.filter(op => op.entity === "actual_invoice_lines");
    assert.deepEqual(ops.map(op => [op.kind, op.values.order, op.values.face_name, op.values.face_unit, op.values.face_spec, op.values.quantity, op.values.material, op.values.gross_amount]), [
      ["create", 1, "原票*甲（客户叫法）", "托盘", null, "3", "m1", "3000"],
      ["create", 2, "原票乙行", "卷", null, "2", null, "2000"],
    ], "提交的是原件票面，内部物料只是映射");
    assert.equal(s.plans[0].operations.some(op => op.entity === "invoice_request_lines"), false);
  } finally { s.dom.window.close(); }
});

test("更正真实票据：改选或取消内部物料映射保留原票面名称、单位、数量，仅映射变化写入且须先应用", async () => {
  const s = mount();
  try {
    mappedMaterials(s);
    s.data.actual_invoices = [record("i1", { direction: "blue", invoice_no: "SYN-CORR-MAP", invoice_code: "", date: "2026-01-01", currency: "CNY", sign_convention: "signed" })];
    const line = (id, order, face_name, face_unit, quantity, net, material) => record(id, { invoice: "i1", order, face_name, face_unit, material, red_kind: null, quantity, unit_price: null, tax_rate: null, net_amount: net, tax_amount: "0", gross_amount: net });
    s.data.actual_invoice_lines = [
      line("l1", 1, "原票*甲（客户叫法）", "托盘", "3", "3000", "m1"),
      line("l2", 2, "原票乙行", "卷", "2", "2000", null),
      line("l3", 3, "原票丙行", "箱", "5", "5000", "m2"),
    ];
    await s.ui.load();
    s.set("invoice-view", "actual", "change");
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr => tr.textContent.includes("SYN-CORR-MAP")).querySelector("button").click();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "有依据更正").click();
    const editRow = index => s.doc.querySelectorAll("#invoice-edit-lines tr")[index].querySelector("button").click();
    // l1 取消映射：票面不动；映射变更属于未应用修改，不点「更新选中行」不能提交。
    editRow(0);
    assert.equal(s.$("invoice-line-material").value, "m1");
    s.set("invoice-line-material", "", "change");
    assert.deepEqual(faceInputs(s), ["原票*甲（客户叫法）", "托盘", "3"], "取消内部物料不得改写原票面名称、单位、数量");
    s.set("invoice-evidence", "复核原件映射");
    s.$("invoice-save").click();
    await s.flight;
    assert.equal(s.plans.length, 0);
    assert.match(s.$("invoice-feedback").textContent, /票面行有未应用的修改，请先点击「更新选中行」/);
    assert.equal(s.doc.activeElement, s.$("invoice-line-update"));
    s.$("invoice-line-update").click();
    // l2 新选映射：票面不动；l3 不动。
    editRow(1);
    assert.equal(s.$("invoice-line-material").value, "");
    s.set("invoice-line-material", "m2", "change");
    assert.deepEqual(faceInputs(s), ["原票乙行", "卷", "2"], "选择内部物料不得改写原票面名称、单位、数量");
    s.$("invoice-line-update").click();
    assert.deepEqual(faceRows(s), [["原票*甲（客户叫法）", "3 托盘"], ["原票乙行", "2 卷"], ["原票丙行", "5 箱"]]);
    s.$("invoice-save").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    const ops = s.plans[0].operations;
    assert.deepEqual(ops.filter(op => op.entity === "actual_invoice_lines").map(op => [op.kind, op.recordId, op.values.order, op.values.face_name, op.values.face_unit, op.values.quantity, op.values.material, op.values.gross_amount]), [
      ["update", "l1", 1, "原票*甲（客户叫法）", "托盘", "3", null, "3000"],
      ["update", "l2", 2, "原票乙行", "卷", "2", "m2", "2000"],
    ], "只有映射变化的行生成更新且票面字段原样，未动的 l3 不改写");
    assert.deepEqual(ops.filter(op => op.entity === "invoice_adjustments").map(op => [op.kind, op.values.type, op.values.actual_invoice, op.values.evidence]), [["create", "correctInvoice", "i1", "复核原件映射"]]);
  } finally { s.dom.window.close(); }
});

test("已保存归属通过明确依据更正或移除，沿用canonical不改真实票面",async()=>{const s=mount();try{
  const row=(id,values)=>({id,digest:"guard-"+id,values});
  s.data.projects=[row("p1",{code:"P1"})];s.data.actual_invoices=[row("i1",{direction:"blue",invoice_no:"B1",invoice_code:"",date:"2026-01-01",currency:"CNY",sign_convention:"signed"})];
  s.data.actual_invoice_lines=[row("l1",{invoice:"i1",order:1,face_name:"A",face_unit:"件",quantity:"10",net_amount:"10000",tax_amount:"0",gross_amount:"10000"})];
  s.data.invoice_allocations=[row("a1",{invoice:"i1",actual_line:"l1",owner_kind:"project",project:"p1",quantity:"6",net_amount:"6000",tax_amount:"0",gross_amount:"6000"})];
  await s.ui.load();s.set("invoice-view","actual","change");s.doc.querySelector("#invoice-list button").click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="更正归属").click();s.set("invoice-covered-quantity","5");s.set("invoice-allocation-evidence","归属数量复核");s.$("invoice-allocate").click();await s.flight;
  assert.equal(s.errors.length,0);const plan=s.plans[0];assert.equal(plan.operations.find(op=>op.entity==="invoice_allocations").recordId,"a1");assert.equal(plan.operations.find(op=>op.entity==="invoice_allocations").values.quantity,"5");assert.equal(plan.operations.some(op=>op.entity==="actual_invoice_lines"),false);assert.equal(plan.operations.find(op=>op.entity==="invoice_adjustments").values.evidence,"归属数量复核");
  s.authority.pending=null;s.ui.availability(false);s.set("invoice-allocation-evidence","误分配明确移除");s.$("invoice-remove").click();await s.flight;assert.equal(s.plans[1].operations.find(op=>op.entity==="invoice_allocations").kind,"delete");
}finally{s.dom.window.close();}});

test("已确认未分配通知从补充来源入口只创建来源，头行不被偷偷改写",async()=>{const s=mount();try{
  const row=(id,values)=>({id,digest:"guard-"+id,values});s.data.projects=[row("p1",{code:"P"})];s.data.packages=[row("k1",{project:"p1"})];s.data.obligations=[row("o1",{package:"k1",quantity:"10"})];
  s.data.invoice_requests=[row("r1",{request_no:"REQ",direction:"blue",date:"2026-01-01",currency:"CNY",status:"confirmed"})];s.data.invoice_request_lines=[row("rl1",{request:"r1",order:1,basis:"quantity",quantity:"10",net_amount:"10000",tax_amount:"0",gross_amount:"10000",currency:"CNY",material_name:"A",material_unit:"件",customer_material_code:"C-A",tax_basis:"exclusive",unit_price:"10",tax_rate:"0"})];
  await s.ui.load();s.doc.querySelector("#invoice-list button").click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="补充来源").click();s.doc.querySelector("#invoice-edit-lines button").click();s.set("invoice-source-target","o1","change");s.set("invoice-source-quantity","10");s.$("invoice-source-add").click();s.$("invoice-save").click();await s.flight;
  assert.equal(s.errors.length,0);assert.deepEqual(s.plans[0].operations.filter(op=>op.entity.startsWith("invoice_")).map(op=>op.entity),["invoice_request_sources"]);assert.equal(s.$("invoice-head-fields").hidden,true);
}finally{s.dom.window.close();}});

test("生产CSS仅名称列可换行，列表日期与详情数量不按统一列号碎行",async()=>{const s=mount();try{
  s.data.actual_invoices=[{id:"i1",digest:"g1",values:{direction:"blue",invoice_no:"B1",invoice_code:"",date:"2026-01-01",currency:"CNY",sign_convention:"signed"}}];s.data.actual_invoice_lines=[{id:"l1",digest:"g2",values:{invoice:"i1",order:1,face_name:"长物料名称",face_unit:"件",quantity:"10",net_amount:"10000",tax_amount:"0",gross_amount:"10000"}}];
  await s.ui.load();s.set("invoice-view","actual","change");s.doc.querySelector("#invoice-list button").click();const computed=node=>s.dom.window.getComputedStyle(node);assert.equal(computed(s.doc.querySelector("#invoice-list tr td:nth-child(2)")).whiteSpace,"nowrap");assert.equal(computed(s.doc.querySelector("#invoice-detail tbody td:nth-child(2)")).whiteSpace,"nowrap");assert.equal(computed(s.doc.querySelector("#invoice-detail tbody td:first-child")).whiteSpace,"normal");actualLine(s);assert.equal(computed(s.doc.querySelector("#invoice-edit-lines td:nth-child(2)")).whiteSpace,"normal");
}finally{s.dom.window.close();}});

test("编辑行金额按所属币种渲染，null保留未知，同名行aria带名称仍可区分",async()=>{const s=mount();try{
  await s.ui.load();s.$("invoice-new").click();s.set("invoice-number","SYN-REQ");s.set("invoice-date","2026-01-01");s.set("invoice-line-name","A");s.set("invoice-line-unit","件");s.set("invoice-line-quantity","10");s.set("invoice-line-price","10");s.set("invoice-line-rate","0");s.$("invoice-line-add").click();
  s.set("invoice-line-quantity","5");s.set("invoice-line-price","");s.set("invoice-line-rate","");s.$("invoice-line-add").click();
  assert.deepEqual([...s.doc.querySelectorAll("#invoice-edit-lines tr")].map(tr=>tr.cells[4].textContent),["100.00 CNY/0.00 CNY/100.00 CNY","未知/未知/未知"]);
  assert.deepEqual([...s.doc.querySelectorAll(".invoice-merge-pick")].map(input=>input.getAttribute("aria-label")),["合并第1行 A","合并第2行 A"]);
  assert.deepEqual([...s.$("invoice-edit-lines").closest("table").querySelectorAll("thead th")].map(th=>th.getAttribute("scope")),["col","col","col","col","col","col"]);
}finally{s.dom.window.close();}});

test("真实票编辑行金额按票头币种显示，JPY零位与真实负数带币种",async()=>{const s=mount();try{
  await s.ui.load();s.set("invoice-view","actual","change");s.$("invoice-new").click();s.set("invoice-number","SYN-JPY");s.set("invoice-date","2026-01-02");s.set("invoice-currency","JPY","change");s.set("invoice-direction","red","change");s.set("invoice-line-name","退货");s.set("invoice-line-kind","physicalReturn","change");s.set("invoice-line-quantity","2");s.set("invoice-line-net","-99");s.set("invoice-line-tax-amount","0");s.set("invoice-line-gross","-99");s.$("invoice-line-add").click();
  assert.equal(s.doc.querySelector("#invoice-edit-lines tr").cells[4].textContent,"-99 JPY/0 JPY/-99 JPY");
  assert.equal(s.doc.querySelector("#invoice-edit-lines .invoice-merge-pick").getAttribute("aria-label"),"合并第1行 退货");
}finally{s.dom.window.close();}});

test("原蓝锚点与原蓝来源选项金额用原蓝票币种，不随当前编辑币种",async()=>{const s=mount();try{
  const row=(id,values)=>({id,digest:"guard-"+id,values});s.data.projects=[row("p1",{code:"P1"})];
  s.data.actual_invoices=[row("i1",{direction:"blue",invoice_no:"BLUE-USD",invoice_code:"",date:"2026-01-01",currency:"USD",sign_convention:"signed"}),row("i2",{direction:"red",invoice_no:"RED-CNY",invoice_code:"",date:"2026-01-02",currency:"CNY",sign_convention:"signed"})];
  s.data.actual_invoice_lines=[row("l1",{invoice:"i1",order:1,face_name:"A",face_unit:"件",quantity:"10",net_amount:"10000",tax_amount:"0",gross_amount:"10000"}),row("l2",{invoice:"i2",order:1,face_name:"R",face_unit:"件",quantity:"-2",net_amount:"-20000",tax_amount:"0",gross_amount:"-20000"})];
  s.data.invoice_allocations=[row("a1",{invoice:"i1",actual_line:"l1",owner_kind:"project",project:"p1",quantity:"10",net_amount:"10000",tax_amount:"0",gross_amount:"10000"})];
  s.data.invoice_requests=[row("r1",{request_no:"REQ-RED",direction:"red",date:"2026-01-03",currency:"CNY",status:"confirmed"})];
  s.data.invoice_request_lines=[row("rl1",{request:"r1",order:1,basis:"quantity",quantity:"2",net_amount:"20000",tax_amount:"0",gross_amount:"20000",currency:"CNY",material_name:"A",material_unit:"件",customer_material_code:"C-A",tax_basis:"exclusive",unit_price:null,tax_rate:null})];
  await s.ui.load();
  s.set("invoice-view","actual","change");[...s.doc.querySelectorAll("#invoice-list button")][1].click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="分配此行").click();
  assert.equal(s.$("invoice-currency").value,"CNY");assert.deepEqual([...s.$("invoice-anchor").options].map(o=>o.textContent),["请选择原蓝归属","BLUE-USD · 100.00 USD"]);
  s.set("invoice-view","requests","change");s.doc.querySelector("#invoice-list button").click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="补充来源").click();
  assert.equal(s.$("invoice-source-kind").value,"originalBlue");assert.equal(s.$("invoice-currency").value,"CNY");assert.deepEqual([...s.$("invoice-source-target").options].map(o=>o.textContent),["请选择","BLUE-USD · 100.00 USD"]);
}finally{s.dom.window.close();}});

test("票面详情按持久order展示，点击的分配行落到正确lineId",async()=>{const s=mount();try{
  reversedInvoice(s);await s.ui.load();s.set("invoice-view","actual","change");s.doc.querySelector("#invoice-list button").click();
  const faceRows=[...s.doc.querySelectorAll("#invoice-detail tr[data-line-order]")];
  assert.equal(faceRows.length,2);
  assert.deepEqual(faceRows.map(row=>row.dataset.lineOrder),["1","2"],"票面详情必须按持久 order 展示，不按记录迭代序");
  assert.deepEqual(faceRows.map(row=>row.cells[0].textContent),["两件行","四件行"]);
  assert.deepEqual(faceRows.map(row=>row.cells[1].textContent),["2 件","4 件"]);
  // 点击 order 1 的两件行：归属必须落在该行自身（l2），而不是记录顺序首条 l4
  faceRows[0].querySelector("button").click();
  s.set("invoice-owner-kind","project","change");s.set("invoice-owner-target","p1","change");s.set("invoice-covered-quantity","2");
  s.$("invoice-allocate").click();await s.flight;
  assert.deepEqual(s.errors,[]);
  const op=s.plans[0].operations.find(op=>op.entity==="invoice_allocations");
  assert.equal(op.kind,"create");assert.equal(op.values.actual_line,"l2");assert.equal(op.values.quantity,"2");
}finally{s.dom.window.close();}});

test("申请详情与草稿编辑按持久order保留原顺序与行身份",async()=>{const s=mount();try{
  reversedRequest(s);await s.ui.load();
  s.doc.querySelector("#invoice-list button").click();
  assert.deepEqual([...s.doc.querySelectorAll("#invoice-detail tbody tr")].map(row=>row.cells[0].textContent),["A行","B行"],"申请详情必须按持久 order 展示");
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="继续编辑").click();
  assert.deepEqual([...s.doc.querySelectorAll("#invoice-edit-lines tr")].map(row=>row.cells[1].textContent),["A行","B行"],"草稿编辑保留持久顺序与身份");
  // 编辑展示首行（order 1 的 a 行）改数量：更新必须落在 a，order 仍为 1
  s.doc.querySelectorAll("#invoice-edit-lines tr")[0].querySelector("button").click();
  s.set("invoice-line-quantity","3");s.$("invoice-line-update").click();
  s.$("invoice-save-draft").click();await s.flight;
  assert.deepEqual(s.errors,[]);
  const ops=s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines");
  assert.equal(ops.length,1);assert.equal(ops[0].kind,"update");
  assert.equal(ops[0].recordId,"a");assert.equal(ops[0].values.order,1);assert.equal(plainQuantity(ops[0].values.quantity),"3");
}finally{s.dom.window.close();}});

test("更正重开按canonical lineIds初始化，提交不改写原票行序",async()=>{const s=mount();try{
  reversedInvoice(s);await s.ui.load();s.set("invoice-view","actual","change");s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="有依据更正").click();
  assert.deepEqual([...s.doc.querySelectorAll("#invoice-edit-lines tr")].map(row=>row.cells[1].textContent),["两件行","四件行"],"更正编辑必须按持久 order 初始化");
  s.set("invoice-date","2026-01-02");s.set("invoice-evidence","更正依据不改行序");
  s.$("invoice-save").click();await s.flight;
  assert.deepEqual(s.errors,[]);
  const ops=s.plans[0].operations;
  assert.equal(ops.some(op=>op.entity==="actual_invoice_lines"),false,"仅重开更正不得改写票面行的 order/金额/数量");
  assert.equal(ops.find(op=>op.entity==="actual_invoices").values.date,"2026-01-02");
  assert.equal(ops.find(op=>op.entity==="invoice_adjustments").values.evidence,"更正依据不改行序");
  s.authority.pending=null;s.ui.availability(false);
  // 再更正并改首行票面名称：更新必须落在 order 1 的 l2，order 仍为 1，另一行不被触碰
  s.doc.querySelectorAll("#invoice-edit-lines tr")[0].querySelector("button").click();
  s.set("invoice-line-name","两件行复核");s.$("invoice-line-update").click();
  s.set("invoice-date","2026-01-02");s.set("invoice-evidence","票面名称复核依据");
  s.$("invoice-save").click();await s.flight;
  assert.deepEqual(s.errors,[]);
  const lineOps=s.plans[1].operations.filter(op=>op.entity==="actual_invoice_lines");
  assert.equal(lineOps.length,1);assert.equal(lineOps[0].kind,"update");
  assert.equal(lineOps[0].recordId,"l2");assert.equal(lineOps[0].values.order,1);assert.equal(lineOps[0].values.face_name,"两件行复核");
  assert.equal(lineOps[0].values.quantity,"2");assert.equal(lineOps[0].values.net_amount,"2000");assert.equal(lineOps[0].values.gross_amount,"2000");
}finally{s.dom.window.close();}});

test("未知身份新行按名称守卫合并：客户码相同仍保留不同名称，同名未知行可合并", async () => {
  for (const [sameName, customerCode] of [[false, ""], [false, "C-SAME"], [true, ""]]) {
    const s = mount();
    try {
      await s.ui.load();
      s.$("invoice-new").click();
      s.set("invoice-number", "MERGE-UNMAPPED");
      s.set("invoice-date", "2026-01-01");
      s.set("invoice-line-customer", customerCode);
      for (const name of sameName ? ["螺栓", "螺栓"] : ["螺栓", "螺母"]) {
        s.set("invoice-line-name", name);
        s.set("invoice-line-unit", "件");
        s.set("invoice-line-quantity", "2");
        s.$("invoice-line-add").click();
      }
      for (const pick of s.doc.querySelectorAll(".invoice-merge-pick")) pick.checked = true;
      s.$("invoice-lines-merge").click();
      const rows = () => [...s.doc.querySelectorAll("#invoice-edit-lines tr")];
      if (sameName) {
        assert.equal(s.$("invoice-feedback").textContent, "");
        assert.equal(rows().length, 1);
        assert.equal(rows()[0].cells[1].textContent, "螺栓");
        assert.equal(rows()[0].cells[2].textContent, "4.000 件");
        s.$("invoice-save-draft").click();
        await s.flight;
        assert.deepEqual(s.errors, []);
        assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_request_lines").map(op => [op.values.material_name, op.values.quantity]), [["螺栓", "4.000"]]);
      } else {
        assert.match(s.$("invoice-feedback").textContent, /名称/);
        assert.equal(rows().length, 2, "拒绝合并必须保留全部草稿行");
        assert.deepEqual(rows().map(row => row.cells[1].textContent), ["螺栓", "螺母"]);
        assert.deepEqual(rows().map(row => row.cells[2].textContent), ["2 件", "2 件"]);
        assert.equal(s.$("invoice-number").value, "MERGE-UNMAPPED");
        assert.equal(s.dirty, true);
        s.$("invoice-save-draft").click();
        await s.flight;
        assert.deepEqual(s.errors, []);
        assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_request_lines").map(op => [op.values.material_name, op.values.quantity]), [["螺栓", "2"], ["螺母", "2"]]);
      }
    } finally { s.dom.window.close(); }
  }
});

test("更正红票放弃后登记新票不继承原蓝关联：蓝可保存、红不串旧锚、上下文保留", async () => {
  const s = mount();
  try {
    const row = (id, values) => ({ id, digest: "guard-" + id, values });
    s.data.agreements = [row("a1", { code: "AGR-1" })];
    s.data.actual_invoices = [
      row("ib", { direction: "blue", invoice_no: "B-ORIG", invoice_code: "", date: "2026-01-01", currency: "CNY", sign_convention: "signed", agreement: "a1" }),
      row("ir", { direction: "red", invoice_no: "R-CORR", invoice_code: "", date: "2026-01-02", currency: "CNY", sign_convention: "magnitude", original_invoice: "ib", agreement: "a1" })
    ];
    s.data.actual_invoice_lines = [
      row("lb", { invoice: "ib", order: 1, face_name: "原蓝行", face_unit: "件", quantity: "10", net_amount: "50000", tax_amount: "0", gross_amount: "50000" }),
      row("lr", { invoice: "ir", order: 1, face_name: "更正行", face_unit: "件", red_kind: "priceDiscount", quantity: "0", net_amount: "1000", tax_amount: "0", gross_amount: "1000" })
    ];
    await s.ui.load();
    s.set("invoice-view", "actual", "change");
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr => tr.textContent.includes("R-CORR")).querySelector("button").click();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "有依据更正").click();
    assert.equal(s.$("invoice-direction").value, "red");
    assert.ok(s.$("invoice-original").value);
    assert.equal(s.$("invoice-original").selectedOptions[0].textContent, "B-ORIG");
    assert.equal(s.$("invoice-convention").value, "magnitude");
    assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length, 1);
    s.$("invoice-discard").click();
    await s.discard.action();
    s.$("invoice-new").click();
    assert.equal(s.$("invoice-direction").value, "blue");
    assert.equal(s.$("invoice-original").value, "", "新建票据不得继承已放弃更正的原蓝关联");
    assert.equal(s.$("invoice-convention").value, "signed", "新建票据不得继承已放弃更正的金额符号口径");
    assert.equal(s.$("invoice-agreement").value, "a1", "其他上下文保留");
    assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length, 0, "新建编辑器不残留已放弃更正的行");
    s.set("invoice-number", "NEW-BLUE");
    s.set("invoice-date", "2026-02-01");
    s.set("invoice-line-name", "新蓝行");
    s.set("invoice-line-quantity", "3");
    s.set("invoice-line-net", "30");
    s.set("invoice-line-tax-amount", "0");
    s.set("invoice-line-gross", "30");
    s.$("invoice-line-add").click();
    s.$("invoice-save").click();
    await s.flight;
    assert.deepEqual(s.errors, [], "新蓝不得因残留原蓝关联被拒绝");
    const blueHead = s.plans[0].operations.find(op => op.entity === "actual_invoices");
    assert.equal(blueHead.values.direction, "blue");
    assert.equal(blueHead.values.original_invoice, null);
    assert.equal(blueHead.values.sign_convention, "signed");
    await s.after({ status: "applied", newIds: { actual_invoices: { [blueHead.tempId]: "saved_blue" } } });
    s.authority.pending = null;
    s.ui.availability(false);
    s.$("invoice-new").click();
    s.set("invoice-direction", "red", "change");
    assert.equal(s.$("invoice-original").value, "", "新红不得静默串旧原蓝");
    s.set("invoice-number", "NEW-RED");
    s.set("invoice-date", "2026-02-02");
    s.set("invoice-line-name", "新红行");
    s.set("invoice-line-quantity", "1");
    s.set("invoice-line-net", "10");
    s.set("invoice-line-tax-amount", "0");
    s.set("invoice-line-gross", "10");
    s.$("invoice-line-add").click();
    s.$("invoice-save").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    const redHead = s.plans[1].operations.find(op => op.entity === "actual_invoices");
    assert.equal(redHead.values.direction, "red");
    assert.equal(redHead.values.original_invoice, null);
  } finally { s.dom.window.close(); }
});

test("金额型申请部分兑现按剩余金额呈现，数量型保持剩余数量与金额分差", async () => {
  const s = mount();
  try {
    const row = (id, values) => ({ id, digest: "guard-" + id, values });
    s.data.projects = [row("p1", { code: "P1" })];
    s.data.actual_invoices = [
      row("ib", { direction: "blue", invoice_no: "B-ANCHOR", invoice_code: "", date: "2026-01-01", currency: "CNY", sign_convention: "signed" }),
      row("ir", { direction: "red", invoice_no: "R-DISCOUNT", invoice_code: "", date: "2026-01-02", currency: "CNY", sign_convention: "signed", original_invoice: "ib" })
    ];
    s.data.actual_invoice_lines = [
      row("lb", { invoice: "ib", order: 1, face_name: "A", face_unit: "件", quantity: "10", net_amount: "50000", tax_amount: "0", gross_amount: "50000" }),
      row("lr", { invoice: "ir", order: 1, face_name: "折让", face_unit: "项", red_kind: "priceDiscount", quantity: "0", net_amount: "-20000", tax_amount: "0", gross_amount: "-20000" })
    ];
    s.data.invoice_allocations = [
      row("ab", { invoice: "ib", actual_line: "lb", owner_kind: "project", project: "p1", quantity: "10", net_amount: "50000", tax_amount: "0", gross_amount: "50000" }),
      row("ar", { invoice: "ir", actual_line: "lr", owner_kind: "requestSource", application_source: "rs", original_blue_allocation: "ab", quantity: "0", net_amount: "-20000", tax_amount: "0", gross_amount: "-20000" })
    ];
    s.data.invoice_requests = [
      row("r1", { request_no: "AMT-PART", direction: "red", date: "2026-01-03", currency: "CNY", status: "confirmed" }),
      row("r2", { request_no: "QTY-OPEN", direction: "blue", date: "2026-01-04", currency: "CNY", status: "confirmed" })
    ];
    s.data.invoice_request_lines = [
      row("rl", { request: "r1", order: 1, basis: "amount", quantity: "0", net_amount: "30000", tax_amount: "0", gross_amount: "30000", currency: "CNY", material_name: "折让", material_unit: "项", customer_material_code: null, tax_basis: "exclusive", unit_price: null, tax_rate: null }),
      row("ql", { request: "r2", order: 1, basis: "quantity", quantity: "10", net_amount: "100000", tax_amount: "0", gross_amount: "100000", currency: "CNY", material_name: "A", material_unit: "件", customer_material_code: "C-A", tax_basis: "exclusive", unit_price: "10", tax_rate: "0" })
    ];
    s.data.invoice_request_sources = [row("rs", { request_line: "rl", source_kind: "originalBlue", original_blue_allocation: "ab", quantity: "0", net_amount: "30000", tax_amount: "0", gross_amount: "30000" })];
    s.data.invoice_adjustments = [row("f1", { type: "fulfillAmount", request_source: "rs", actual_allocation: "ar", quantity: "0", net_amount: "20000", tax_amount: "0", gross_amount: "20000", evidence: "第一期折让兑付", date: "2026-01-05" })];
    await s.ui.load();
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr => tr.textContent.includes("AMT-PART")).querySelector("button").click();
    const amountRow = s.doc.querySelector("#invoice-detail tbody tr");
    assert.equal(amountRow.cells[0].textContent, "折让");
    assert.equal(amountRow.cells[5].textContent, "剩余金额 净 100.00 CNY / 税 0.00 CNY / 总 100.00 CNY；金额分差 0.00 CNY", "300 兑现 200 必须能看出剩余 100，而非“剩余 0”");
    assert.deepEqual(traceLinks(s).map(link => link.dataset.openAllocation), ["ial_ar"]);
    const allocation = s.doc.querySelector('[data-trace-allocation="ial_ar"]');
    assert.match(allocation.textContent, /R-DISCOUNT · 红字.*本次归属 净 -200\.00 CNY \/ 税 0\.00 CNY \/ 总 -200\.00 CNY/);
    assert.doesNotMatch(allocation.textContent, /B-ANCHOR|0 件/);
    traceLinks(s)[0].click();
    assert.match(s.doc.querySelector(".invoice-paper-identity").textContent, /红字.*原蓝票 B-ANCHOR · 蓝字/);
    assert.equal(s.doc.activeElement.dataset.allocationId, "ial_ar");
    [...s.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "返回原申请来源").click();
    assert.equal(s.doc.activeElement.dataset.openAllocation, "ial_ar");
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr => tr.textContent.includes("QTY-OPEN")).querySelector("button").click();
    const quantityRow = s.doc.querySelector("#invoice-detail tbody tr");
    assert.equal(quantityRow.cells[5].textContent, "剩余 10；金额分差 0.00 CNY", "数量型保持既有剩余数量与金额分差呈现");
  } finally { s.dom.window.close(); }
});

test("关闭的历史红申请继续显示封存项目及缺失范围，原蓝更正后不借填包件或义务", async () => {
  const s = mount();
  try {
    s.data.projects = [record("p1", {code: "旧项目"}), record("p2", {code: "更正项目"})];
    s.data.packages = [record("k1", {code: "旧包件", project: "p1"}), record("k2", {code: "更正包件", project: "p2"})];
    s.data.obligations = [record("o1", {source_key: "旧义务", package: "k1"}), record("o2", {source_key: "更正义务", package: "k2"})];
    s.data.actual_invoices = [record("ib", {invoice_no: "SYN-BLUE", direction: "blue", date: "2026-01-01", currency: "CNY", sign_convention: "signed"})];
    s.data.actual_invoice_lines = [record("lb", {invoice: "ib", order: 1, face_name: "原蓝", face_unit: "件", quantity: "1", net_amount: "1000", tax_amount: "0", gross_amount: "1000"})];
    const anchor = record("ab", {invoice: "ib", actual_line: "lb", owner_kind: "obligation", project: "p1", package: "k1", obligation: "o1", quantity: "1", net_amount: "1000", tax_amount: "0", gross_amount: "1000"});
    s.data.invoice_allocations = [anchor];
    s.data.invoice_requests = [record("r1", {request_no: "SYN-RED-REQUEST", direction: "red", date: "2026-01-02", currency: "CNY", status: "confirmed"})];
    s.data.invoice_request_lines = [record("rl", {request: "r1", order: 1, basis: "quantity", quantity: "1", net_amount: "1000", tax_amount: "0", gross_amount: "1000", currency: "CNY", material_name: "退回", material_unit: "件", customer_material_code: "C-A", tax_basis: "exclusive", unit_price: "10", tax_rate: "0"})];
    s.data.invoice_request_sources = [record("rs", {request_line: "rl", source_kind: "originalBlue", original_blue_allocation: "ab", project: "p1", quantity: "1", net_amount: "1000", tax_amount: "0", gross_amount: "1000"})];
    await s.ui.load();
    s.doc.querySelector("#invoice-list button").click();
    const scope = () => s.doc.querySelector("#invoice-detail tbody tr:nth-child(2)").cells[5].textContent;
    assert.equal(scope(), "旧项目 · 包件未知 · 商业义务未知");
    s.data.invoice_adjustments = [
      record("close", {type: "closeRemaining", request_source: "rs", quantity: "1", net_amount: "1000", tax_amount: "0", gross_amount: "1000", evidence: "明确关闭余量"}),
      record("fix", {type: "correctInvoice", actual_invoice: "ib", evidence: "原蓝归属复核"}),
    ];
    Object.assign(anchor.values, {project: "p2", package: "k2", obligation: "o2"});
    await s.ui.load();
    assert.equal(scope(), "旧项目 · 包件未知 · 商业义务未知");
  } finally { s.dom.window.close(); }
});

test("更正红票点编辑行后放弃再新建：不沿用旧行物料/规格/红票原因，数量效果不被折让归零", async () => {
  const s = mount();
  try {
    const row = (id, values) => ({ id, digest: "guard-" + id, values });
    s.data.materials = [row("mc", { code: "MC", name: "旧物料", unit: "件" })];
    s.data.actual_invoices = [
      row("ib", { direction: "blue", invoice_no: "B-ORIG", invoice_code: "", date: "2026-01-01", currency: "CNY", sign_convention: "signed" }),
      row("ir", { direction: "red", invoice_no: "R-CORR", invoice_code: "", date: "2026-01-02", currency: "CNY", sign_convention: "magnitude", original_invoice: "ib" })
    ];
    s.data.actual_invoice_lines = [
      row("lb", { invoice: "ib", order: 1, face_name: "原蓝行", face_unit: "件", quantity: "10", net_amount: "50000", tax_amount: "0", gross_amount: "50000" }),
      row("lr", { invoice: "ir", order: 1, face_name: "更正行", face_spec: "SPEC-OLD", face_unit: "件", material: "mc", red_kind: "priceDiscount", quantity: "3", net_amount: "3000", tax_amount: "0", gross_amount: "3000" })
    ];
    await s.ui.load();
    s.set("invoice-view", "actual", "change");
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr => tr.textContent.includes("R-CORR")).querySelector("button").click();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "有依据更正").click();
    s.doc.querySelector("#invoice-edit-lines button").click();
    assert.equal(s.$("invoice-line-material").value, "mc");
    assert.equal(s.$("invoice-line-spec").value, "SPEC-OLD");
    assert.equal(s.$("invoice-line-kind").value, "priceDiscount");
    s.$("invoice-discard").click();
    await s.discard.action();
    s.$("invoice-new").click();
    s.set("invoice-direction", "red", "change");
    assert.equal(s.$("invoice-original").value, "");
    assert.equal(s.$("invoice-line-material").value, "");
    assert.equal(s.$("invoice-line-spec").value, "");
    assert.equal(s.$("invoice-line-kind").value, "");
    // 复现审阅探针最小输入：只填新票号/日期/新名称/数量/金额
    s.set("invoice-number", "NEW-RED2");
    s.set("invoice-date", "2026-02-03");
    s.set("invoice-line-name", "新红行");
    s.set("invoice-line-quantity", "-3");
    s.set("invoice-line-net", "-30");
    s.set("invoice-line-tax-amount", "0");
    s.set("invoice-line-gross", "-30");
    s.$("invoice-line-add").click();
    s.$("invoice-save").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    const lineOp = s.plans[0].operations.find(op => op.entity === "actual_invoice_lines");
    assert.equal(lineOp.values.material, null, "新票行不得沿用旧票原件物料");
    assert.equal(lineOp.values.face_spec, null, "新票行不得沿用旧票原件规格");
    assert.equal(lineOp.values.red_kind, null, "新票行不得沿用旧票红票原因");
    assert.equal(lineOp.values.quantity, "-3");
    const effect = actualLineEffects({ direction: "red", signConvention: "signed" }, { redKind: lineOp.values.red_kind, quantity: lineOp.values.quantity, netAmount: lineOp.values.net_amount, taxAmount: lineOp.values.tax_amount, grossAmount: lineOp.values.gross_amount });
    assert.equal(effect.quantityEffect, "-3", "未分类新红行数量效果原样保留，不得被沿用的折让分类归零");
  } finally { s.dom.window.close(); }
});

test("合并按精确数值比较价税快照，拒绝不同值及未知与零", async () => {
  for (const [firstInclusive, secondInclusive, secondPrice, secondRate, equivalent] of [
    ["11.865", "11.86", "10.5", "0.13", false],
    ["", "0", "10.5", "0.13", false],
    ["11.865", "11.865", "10.5", "0.13", true],
    ["11.865", "11.8650", "10.5", "0.13", true],
    ["11.865", "11.865", "10.5000", "0.13", true],
    ["11.865", "11.865", "10.5", "0.1300", true],
  ]) {
    const s = mount();
    try {
      await s.ui.load();
      s.$("invoice-new").click();
      s.set("invoice-number", "MERGE-INCLUSIVE");
      s.set("invoice-date", "2026-01-01");
      for (const [inclusive, price, rate] of [[firstInclusive, "10.5", "0.13"], [secondInclusive, secondPrice, secondRate]]) {
        s.set("invoice-line-name", "螺栓");
        s.set("invoice-line-unit", "件");
        s.set("invoice-line-quantity", "2");
        s.set("invoice-line-customer", "C-A");
        s.set("invoice-line-price", price);
        s.set("invoice-line-rate", rate);
        s.set("invoice-line-inclusive", inclusive);
        s.$("invoice-line-add").click();
      }
      for (const pick of s.doc.querySelectorAll(".invoice-merge-pick")) pick.checked = true;
      s.$("invoice-lines-merge").click();
      const rows = () => [...s.doc.querySelectorAll("#invoice-edit-lines tr")];
      if (equivalent) {
        assert.equal(s.$("invoice-feedback").textContent, "");
        assert.equal(rows().length, 1);
        assert.equal(rows()[0].cells[2].textContent, "4.000 件");
        s.$("invoice-save").click();
        await s.flight;
        assert.deepEqual(s.errors, []);
        assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_request_lines").map(op => [op.values.inclusive_unit_price, op.values.quantity]), [["11.865", "4.000"]]);
      } else {
        assert.match(s.$("invoice-feedback").textContent, /价税依据/, "含税确认价差异必须拒绝合并，不得只存第一行");
        assert.equal(rows().length, 2, "拒绝合并必须保留全部草稿行");
        assert.deepEqual(rows().map(row => row.cells[1].textContent), ["螺栓", "螺栓"]);
        s.$("invoice-save-draft").click();
        await s.flight;
        assert.deepEqual(s.errors, []);
        assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_request_lines").map(op => op.values.inclusive_unit_price), [firstInclusive || null, secondInclusive], "两行原含税价分别保留");
      }
    } finally { s.dom.window.close(); }
  }
});

test("合并后更新所选行保存合计，未参与合并的编辑行保留输入", async () => {
  for (const editingRow of [0, 2]) {
    const s = mount();
    try {
      await s.ui.load();
      s.$("invoice-new").click();
      s.set("invoice-number", "MERGE-EDIT");
      s.set("invoice-date", "2026-01-01");
      for (const [name, quantity] of [["A", "2"], ["A", "8"], ["B", "3"]]) {
        s.set("invoice-line-name", name);
        s.set("invoice-line-unit", "件");
        s.set("invoice-line-quantity", quantity);
        s.set("invoice-line-price", "10");
        s.set("invoice-line-rate", "0");
        s.set("invoice-line-customer", "C-OLD");
        s.$("invoice-line-add").click();
      }
      s.doc.querySelectorAll("#invoice-edit-lines tr")[editingRow].querySelector("button").click();
      if (editingRow === 2) s.set("invoice-line-quantity", "4");
      const picks = s.doc.querySelectorAll(".invoice-merge-pick");
      picks[0].checked = picks[1].checked = true;
      s.$("invoice-lines-merge").click();
      assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr")[1].cells[2].textContent, "10.000 件");
      s.set("invoice-line-customer", "C-EDIT");
      s.$("invoice-line-update").click();
      s.$("invoice-save").click();
      await s.flight;
      assert.deepEqual(s.errors, []);
      assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_request_lines")
        .map(({ values }) => [values.material_name, values.quantity, values.net_amount, values.customer_material_code]),
      editingRow === 0
        ? [["B", "3", "3000", "C-OLD"], ["A", "10.000", "10000", "C-EDIT"]]
        : [["B", "4", "4000", "C-EDIT"], ["A", "10.000", "10000", "C-OLD"]]);
    } finally { s.dom.window.close(); }
  }
});

test("合并所选行前必须应用当前行输入，拒绝后可更新并保留实际修改", async () => {
  for (const [field, input, expected] of [
    ["customer", "INTENDED", [["2", "INTENDED", "11.865"], ["8", "OLD", "11.865"]]],
    ["quantity", "3", [["11.000", "OLD", "11.865"]]],
    ["inclusive", "11.8650", [["10.000", "OLD", "11.8650"]]],
  ]) {
    const s = mount();
    try {
      await s.ui.load();
      s.$("invoice-new").click();
      s.set("invoice-number", "MERGE-UNAPPLIED");
      s.set("invoice-date", "2026-01-01");
      for (const [id, value] of [["name", "A"], ["unit", "件"], ["price", "10.5"], ["rate", "0.13"], ["inclusive", "11.865"], ["customer", "OLD"]])
        s.set("invoice-line-" + id, value);
      for (const quantity of ["2", "8"]) {
        s.set("invoice-line-quantity", quantity);
        s.$("invoice-line-add").click();
      }
      s.doc.querySelector("#invoice-edit-lines button").click();
      s.set("invoice-line-" + field, input);
      const fields = () => [...s.$("invoice-line-fields").querySelectorAll("input, select")].map(control => control.value);
      const before = fields();
      const check = () => { for (const pick of s.doc.querySelectorAll(".invoice-merge-pick")) pick.checked = true; };
      check();
      s.$("invoice-lines-merge").click();
      assert.match(s.$("invoice-feedback").textContent, /先更新.*行/, field);
      assert.deepEqual(fields(), before);
      assert.deepEqual([...s.doc.querySelectorAll("#invoice-edit-lines tr")].map(row => row.cells[2].textContent), ["2 件", "8 件"]);
      assert.equal(s.doc.querySelectorAll(".invoice-merge-pick:checked").length, 2);
      assert.deepEqual(s.plans, []);

      s.$("invoice-line-update").click();
      check();
      s.$("invoice-lines-merge").click();
      if (field === "customer") assert.match(s.$("invoice-feedback").textContent, /客户码/);
      else assert.equal(s.$("invoice-feedback").textContent, "");
      s.$("invoice-save").click();
      await s.flight;
      assert.deepEqual(s.errors, []);
      assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_request_lines")
        .map(({ values }) => [values.quantity, values.customer_material_code, values.inclusive_unit_price]), expected);
    } finally { s.dom.window.close(); }
  }
});

test("放弃第一张票据后更正第二张，事务要求本次依据且保留历史", async () => {
  const s = mount();
  try {
    for (const [index, number] of ["FIRST", "SECOND"].entries()) {
      const id = "i" + index;
      s.data.actual_invoices.push(record(id, { direction: "blue", invoice_no: number, date: "2026-01-01", currency: "CNY", sign_convention: "signed" }));
      s.data.actual_invoice_lines.push(record("l" + index, { invoice: id, order: 1, face_name: "A", quantity: "2", net_amount: "2000", tax_amount: "0", gross_amount: "2000" }));
    }
    s.data.invoice_adjustments = [record("history", { type: "correctInvoice", actual_invoice: "i1", evidence: "SECOND-HISTORY" })];
    await s.ui.load();
    s.set("invoice-view", "actual", "change");
    const correct = number => {
      [...s.doc.querySelectorAll("#invoice-list tr")].find(row => row.cells[0].textContent === number).querySelector("button").click();
      [...s.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "有依据更正").click();
    };
    correct("FIRST");
    s.set("invoice-evidence", "FIRST-ONLY");
    s.$("invoice-discard").click();
    await s.discard.action();
    correct("SECOND");
    s.set("invoice-date", "2026-01-03");
    s.$("invoice-save").click();
    await s.flight;
    assert.deepEqual(s.plans, [], "只改日期不能使用旧依据提交 SECOND");
    assert.match(s.errors.at(-1), /依据/);
    s.set("invoice-evidence", "SECOND-CURRENT");
    s.$("invoice-save").click();
    await s.flight;
    const ops = s.plans[0].operations;
    assert.deepEqual(ops.filter(op => op.entity === "invoice_adjustments").map(op => [op.kind, op.values.actual_invoice, op.values.evidence]),
      [["create", "i1", "SECOND-CURRENT"]]);
    assert.equal(ops.find(op => op.entity === "actual_invoices").values.date, "2026-01-03");
  } finally { s.dom.window.close(); }
});

test("拆分或移除当前行后退出行编辑，移除其他行保留当前输入", async () => {
  const s = mount();
  try {
    await s.ui.load();
    s.$("invoice-new").click();
    s.set("invoice-line-name", "A");
    s.set("invoice-line-unit", "件");
    s.set("invoice-line-quantity", "10");
    s.$("invoice-line-add").click();
    const actions = index => s.doc.querySelectorAll("#invoice-edit-lines tr")[index].querySelectorAll("button");
    actions(0)[0].click();
    s.set("invoice-line-quantity", "2");
    s.$("invoice-line-split").click();
    assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length, 2);
    assert.equal(s.$("invoice-line-update").hidden, true, "拆分后应退出原行编辑");
    actions(0)[0].click();
    s.set("invoice-line-name", "未保存改名");
    actions(1)[1].click();
    assert.equal(s.$("invoice-line-update").hidden, false);
    assert.equal(s.$("invoice-line-name").value, "未保存改名");
    actions(0)[1].click();
    assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length, 0);
    assert.equal(s.$("invoice-line-update").hidden, true, "移除当前行后应退出编辑");
  } finally { s.dom.window.close(); }
});

test("添加行校验失败保留当前编辑目标，修正后更新原行", async () => {
  const s = mount();
  try {
    await s.ui.load();
    s.$("invoice-new").click();
    s.set("invoice-number", "ADD-REJECT");
    s.set("invoice-date", "2026-01-01");
    for (const name of ["A", "B"]) {
      s.set("invoice-line-name", name);
      s.set("invoice-line-unit", "件");
      s.set("invoice-line-quantity", "2");
      s.$("invoice-line-add").click();
    }
    s.doc.querySelector("#invoice-edit-lines button").click();
    s.set("invoice-line-quantity", "3");
    s.set("invoice-line-name", "");
    s.$("invoice-line-add").click();
    assert.match(s.$("invoice-feedback").textContent, /名称/);
    assert.equal(s.$("invoice-line-quantity").value, "3");
    assert.equal(s.$("invoice-line-update").hidden, false);
    s.set("invoice-line-name", "A修正");
    s.$("invoice-line-update").click();
    s.$("invoice-save-draft").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_request_lines")
      .map(({ values }) => [values.material_name, values.quantity]), [["A修正", "3"], ["B", "2"]]);
  } finally { s.dom.window.close(); }
});

test("新申请不使用放弃的待加来源，保留明确票头上下文与已保存来源", async () => {
  const s = mount();
  try {
    s.data.projects = [record("p1", { code: "P" })];
    s.data.agreements = [record("a1", { code: "AGR" })];
    s.data.packages = [record("k1", { project: "p1" })];
    s.data.obligations = [record("o1", { package: "k1", quantity: "10" })];
    s.data.invoice_requests = [record("r1", { request_no: "SAVED", direction: "blue", date: "2026-01-01", currency: "USD", status: "confirmed" })];
    s.data.invoice_request_lines = [record("rl1", { request: "r1", order: 1, basis: "quantity", quantity: "2", net_amount: "2000", tax_amount: "0", gross_amount: "2000", currency: "USD", material_name: "A", material_unit: "件", customer_material_code: "C-A", tax_basis: "exclusive", unit_price: "10", tax_rate: "0" })];
    s.data.invoice_request_sources = [record("rs1", { request_line: "rl1", source_kind: "obligation", obligation: "o1", quantity: "2", net_amount: "2000", tax_amount: "0", gross_amount: "2000" })];
    await s.ui.load();
    s.$("invoice-new").click();
    s.set("invoice-agreement", "a1", "change");
    s.set("invoice-package", "k1", "change");
    s.set("invoice-currency", "USD", "change");
    s.set("invoice-source-target", "o1", "change");
    s.set("invoice-source-obligation", "o1", "change");
    s.set("invoice-source-quantity", "2");
    s.$("invoice-discard").click();
    await s.discard.action();
    s.$("invoice-new").click();
    for (const [field, input] of [["number", "NEW"], ["date", "2026-01-02"], ["line-name", "A"], ["line-unit", "件"], ["line-quantity", "2"], ["line-price", "10"], ["line-rate", "0"], ["line-customer", "C-A"]])
      s.set("invoice-" + field, input);
    s.$("invoice-line-add").click();
    s.$("invoice-source-add").click();
    s.$("invoice-save").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    const ops = s.plans[0].operations;
    assert.deepEqual(ops.filter(op => op.entity === "invoice_request_sources"), []);
    const head = ops.find(op => op.entity === "invoice_requests").values;
    assert.deepEqual([head.agreement, head.package, head.currency], ["a1", "k1", "USD"]);
    for (const id of ["invoice-source-target", "invoice-source-obligation", "invoice-source-quantity"])
      assert.equal(s.$(id).value, "", id);
  } finally { s.dom.window.close(); }
});

test("切换余量处置的申请需要确认并填写本次依据，旧日期和数量不外带", async () => {
  const s = mount();
  try {
    savedRequest(s);
    const head = s.data.invoice_requests[0].values;
    const line = s.data.invoice_request_lines[0].values;
    s.data.invoice_requests = ["r1", "r2"].map(id => record(id, { ...head, request_no: id, status: "confirmed" }));
    s.data.invoice_request_lines = ["r1", "r2"].map(id => record("line_" + id, { ...line, request: id, net_amount: "10000", tax_amount: "0", gross_amount: "10000" }));
    await s.ui.load();
    const [first, second] = s.doc.querySelectorAll("#invoice-list button");
    first.click();
    s.set("invoice-action", "closeRequest", "change");
    s.set("invoice-action-date", "2026-02-01");
    s.set("invoice-action-quantity", "2");
    s.set("invoice-action-evidence", "FIRST-CLOSE");
    second.click();
    assert.equal(s.discard.origin, second);
    assert.equal(s.$("invoice-action-evidence").value, "FIRST-CLOSE");
    await s.discard.action();
    s.set("invoice-action", "closeRequest", "change");
    s.$("invoice-action-save").click();
    await s.flight;
    assert.deepEqual(s.plans, [], "关闭第二个申请需填写本次依据");
    assert.match(s.errors.at(-1), /依据/);
    s.set("invoice-action-evidence", "SECOND-CLOSE");
    s.$("invoice-action-save").click();
    await s.flight;
    const adjustment = s.plans[0].operations.find(op => op.entity === "invoice_adjustments").values;
    assert.deepEqual([adjustment.request, adjustment.evidence, adjustment.date], ["r2", "SECOND-CLOSE", null]);
    assert.equal(s.$("invoice-action-quantity").value, "");
  } finally { s.dom.window.close(); }
});

test("开票读取中原票版本变化时不开放预览，重新取得一致数据后恢复", async t => {
  const shell = mount();
  t.after(() => shell.dom.window.close());
  await shell.ui.load();
  shell.host.options.beforeVersions = call => {
    if (call === 4) shell.host.options.revision.set("actual_invoices", 2);
  };
  await assert.rejects(shell.ui.load(), /读取期间来源已变化/);
  assert.equal(shell.$("invoice-new").disabled, true);
  assert.equal(shell.$("invoice-save").disabled, true);
  assert.match(shell.$("invoice-feedback").textContent, /读取期间来源已变化/);
  await shell.ui.load();
  assert.equal(shell.$("invoice-new").disabled, false);
});

test("开票load串行读取全部28实体不超SDK单surface 8槽，完整成功才可写，失败仍禁写不泄漏半读数据",async()=>{const s=mount();try{
  // 延迟回包保留 SDK 的 8 请求在途边界，防止同步测试替身掩盖并发超限。
  const gate={inflight:0,peak:0,calls:[]};
  s.authority.readFixture=async entity=>{
    gate.calls.push(entity);gate.inflight++;
    if(gate.inflight>8)throw Error("Too many requests.");
    gate.peak=Math.max(gate.peak,gate.inflight);
    await new Promise(resolve=>setTimeout(resolve,2));
    gate.inflight--;return s.data[entity]??[];
  };
  await s.ui.load();
  assert.equal(gate.calls.length,invoiceReadEntities.length);
  assert.deepEqual(gate.calls,[...invoiceReadEntities]);
  assert.equal(gate.peak,1,"逐实体串行，峰值并发不得超过SDK 8槽");
  assert.equal(s.$("invoice-new").disabled,false);
  assert.equal(s.$("invoice-save").disabled,false);
  // 中途失败：原始错误继续抛出、写入口禁用、列表仍为上一次完整读取，不出现半读新数据
  s.set("invoice-view","actual","change");
  s.data.actual_invoices=[{id:"i8",digest:"g8",values:{direction:"blue",invoice_no:"OLD-COMPLETE",invoice_code:"",date:"2026-01-01",currency:"CNY",sign_convention:"signed"}}];
  s.data.actual_invoice_lines=[{id:"l8",digest:"gl8",values:{invoice:"i8",order:1,face_name:"A",face_unit:"件",quantity:"10",net_amount:"10000",tax_amount:"0",gross_amount:"10000"}}];
  s.authority.readFixture=async entity=>s.data[entity]??[];
  await s.ui.load();assert.equal(s.doc.querySelector("#invoice-list tr td").textContent,"OLD-COMPLETE");
  s.data.actual_invoices=[{id:"i9",digest:"g9",values:{direction:"blue",invoice_no:"HALF-LEAK",invoice_code:"",date:"2026-01-02",currency:"CNY",sign_convention:"signed"}}];
  s.data.actual_invoice_lines=[{id:"l9",digest:"gl9",values:{invoice:"i9",order:1,face_name:"B",face_unit:"件",quantity:"2",net_amount:"2000",tax_amount:"0",gross_amount:"2000"}}];
  const failAt=invoiceReadEntities[Math.floor(invoiceReadEntities.length/2)];
  s.authority.readFixture=async entity=>{if(entity===failAt)throw Error("读取失败");return s.data[entity]??[];};
  await assert.rejects(s.ui.load(),/读取失败/);
  assert.equal(s.$("invoice-new").disabled,true);
  assert.equal(s.$("invoice-save").disabled,true);
  assert.match(s.$("invoice-feedback").textContent,/读取失败/);
  assert.equal(s.doc.querySelector("#invoice-list tr td").textContent,"OLD-COMPLETE","半读HALF不得进入列表");
  // 读取恢复后重载成功并完整替换，无残留禁写
  s.authority.readFixture=async entity=>s.data[entity]??[];
  await s.ui.load();assert.equal(s.doc.querySelector("#invoice-list tr td").textContent,"HALF-LEAK");
  assert.equal(s.$("invoice-new").disabled,false);
}finally{s.dom.window.close();}});

function codeCatalog(s){
  s.data.materials=[record("m1",{code:"M1",name:"物料甲",unit:"件"}),record("m2",{code:"M2",name:"物料乙",unit:"件"})];
  s.data.agreements=[record("a1",{code:"AGR-A",customer:"custX"}),record("a2",{code:"AGR-B",customer:"custY"}),record("a3",{code:"AGR-C",customer:"custX"})];
  s.data.customer_material_codes=[record("sc1",{material:"m1",party:"custX",agreement:"a1",code:"A1-M1"}),record("sc2",{material:"m1",party:"custY",agreement:"a2",code:"B1-M1"})];
  s.data.customer_global_codes=[record("gl1",{material:"m1",party:"custX",code:"G-M1"}),record("gl2",{material:"m2",party:"custX",code:"G-M2"})];
}
const editRow=(s,index)=>s.doc.querySelectorAll("#invoice-edit-lines tr")[index].querySelector("button").click();
const lineCodes=s=>[...s.doc.querySelectorAll("#invoice-edit-lines tr")].map((_,index)=>{editRow(s,index);return s.$("invoice-line-customer").value;});

async function beginCodeMerge(s, quantities) {
  codeCatalog(s);
  s.data.agreements.push(record("a4", { code: "AGR-CONFLICT", customer: "custY" }));
  for (const code of ["D1-M1", "D2-M1"])
    s.data.customer_material_codes.push(record(code, { material: "m1", party: "custY", agreement: "a4", code }));
  await s.ui.load();
  s.$("invoice-new").click();
  s.set("invoice-number", "SYN-MERGE-CODE");
  s.set("invoice-date", "2026-01-01");
  s.set("invoice-agreement", "a1", "change");
  s.set("invoice-line-price", "10");
  s.set("invoice-line-rate", "0");
  for (const quantity of quantities) {
    s.set("invoice-line-material", "m1", "change");
    s.set("invoice-line-quantity", quantity);
    s.$("invoice-line-add").click();
  }
}

function mergeCodeRows(s) {
  for (const pick of s.$("invoice-edit-lines").querySelectorAll(".invoice-merge-pick"))
    pick.checked = true;
  s.$("invoice-lines-merge").click();
}

async function assertCodeMergeDraft(s, agreement, code, quantity) {
  assert.deepEqual([...s.$("invoice-edit-lines").rows].map(row => row.cells[2].textContent), [quantity + " 件"]);
  const before = s.plans.length;
  s.$("invoice-save-draft").click();
  await s.flight;
  assert.deepEqual(s.errors, []);
  assert.equal(s.plans.length, before + 1, s.$("invoice-feedback").textContent);
  const { operations } = s.plans.at(-1);
  const head = operations.find(op => op.entity === "invoice_requests");
  assert.equal(head.values.agreement, agreement || null);
  assert.equal(head.values.status, "draft");
  assert.deepEqual(operations.filter(op => op.entity === "invoice_request_lines")
    .map(({ values }) => [values.customer_material_code, values.quantity]), [[code, quantity]]);
  assert.equal(s.$("invoice-line-customer").value, code ?? "");
  const row = s.$("invoice-edit-lines").rows[0];
  assert.equal(row.cells[1].textContent, "物料甲 · 客户物料代码 " + (code ?? "待补"));
  // 关闭预览，不应用计划，继续同一编辑会话。
  s.authority.pending = null;
  s.ui.availability(false);
}

test("合并行任一行手填同值客户码，切合同、清空和切回都保留", async t => {
  for (const { label, quantities, manual, split } of [
    { label: "自动在前", quantities: ["2", "3"], manual: 1, split: false },
    { label: "手填在前", quantities: ["3", "2"], manual: 0, split: false },
    { label: "手填在中间，拆出后重新合并", quantities: ["1", "2", "2"], manual: 1, split: true },
  ]) await t.test(label, async () => {
    const s = mount();
    try {
      await beginCodeMerge(s, quantities);
      editRow(s, manual);
      assert.equal(s.$("invoice-line-customer").value, "A1-M1");
      s.set("invoice-line-customer", "A1-M1");
      mergeCodeRows(s);
      assert.match(s.$("invoice-feedback").textContent, /先更新当前编辑行/);
      assert.equal(s.$("invoice-line-customer").value, "A1-M1");
      assert.equal(s.$("invoice-edit-lines").rows.length, quantities.length);
      assert.deepEqual(s.plans, []);
      s.$("invoice-line-update").click();
      editRow(s, 0);
      mergeCodeRows(s);
      assert.equal(s.$("invoice-feedback").textContent, "");
      assert.equal(s.$("invoice-line-quantity").value, "5.000");
      if (split) {
        s.set("invoice-line-quantity", "1");
        s.$("invoice-line-split").click();
        assert.deepEqual([...s.$("invoice-edit-lines").rows].map(row => row.cells[2].textContent), ["1.000 件", "4.000 件"]);
        mergeCodeRows(s);
        assert.equal(s.$("invoice-edit-lines").rows.length, 1);
        editRow(s, 0);
        assert.equal(s.$("invoice-line-quantity").value, "5.000");
      }
      for (const agreement of ["a2", "", "a1"]) {
        s.set("invoice-agreement", agreement, "change");
        const feedback = s.$("invoice-feedback").textContent;
        await assertCodeMergeDraft(s, agreement, "A1-M1", "5.000");
        assert.match(feedback, /1 行手填.*未改动，请确认/);
        assert.doesNotMatch(feedback, /按新合同更新/);
      }
      if (manual === 1 && !split) {
        s.set("invoice-line-material", "m2", "change");
        s.set("invoice-line-material", "m1", "change");
        s.$("invoice-line-update").click();
        s.set("invoice-agreement", "a2", "change");
        assert.match(s.$("invoice-feedback").textContent, /1 处按新合同更新/);
        await assertCodeMergeDraft(s, "a2", "B1-M1", "5.000");
      }
    } finally { s.dom.window.close(); }
  });
});

test("全自动合并行继续跟随合同映射，缺失和冲突时清空", async () => {
  const s = mount();
  try {
    await beginCodeMerge(s, ["2", "3"]);
    mergeCodeRows(s);
    assert.equal(s.$("invoice-feedback").textContent, "");
    for (const [agreement, code] of [["a2", "B1-M1"], ["", null], ["a2", "B1-M1"], ["a4", null], ["a1", "A1-M1"]]) {
      s.set("invoice-agreement", agreement, "change");
      assert.match(s.$("invoice-feedback").textContent, code === null ? /缺失或冲突，已置空待补/ : /1 处按新合同更新/);
      await assertCodeMergeDraft(s, agreement, code, "5.000");
    }
  } finally { s.dom.window.close(); }
});

test("改回原自动码的手填输入在切换合同时仍需明确应用", async () => {
  const s = mount();
  try {
    codeCatalog(s);
    await s.ui.load();
    s.$("invoice-new").click();
    s.set("invoice-number", "MANUAL-SAME");
    s.set("invoice-date", "2026-01-01");
    s.set("invoice-agreement", "a1", "change");
    s.set("invoice-line-material", "m1", "change");
    s.set("invoice-line-quantity", "1");
    s.set("invoice-line-price", "10");
    s.set("invoice-line-rate", "0");
    s.$("invoice-line-add").click();
    s.set("invoice-line-customer", "temporary");
    s.set("invoice-line-customer", "A1-M1");
    s.set("invoice-agreement", "a2", "change");
    assert.equal(s.$("invoice-line-customer").value, "A1-M1");
    s.$("invoice-save").click();
    assert.match(s.$("invoice-feedback").textContent, /未应用/);
    assert.equal(s.plans.length, 0);
    s.set("invoice-agreement", "a1", "change");
    assert.equal(s.$("invoice-line-customer").value, "A1-M1");
    s.$("invoice-save-draft").click();
    assert.match(s.$("invoice-feedback").textContent, /未应用/);
    assert.equal(s.plans.length, 0, "合同切回后文字相同，手填来源仍未应用");
    s.$("invoice-line-update").click();
    s.$("invoice-save").click();
    await s.flight;
    assert.equal(s.plans[0].operations.find(op => op.entity === "invoice_request_lines").values.customer_material_code, "A1-M1");
  } finally { s.dom.window.close(); }
});

test("合同切换后重解自动客户码：合同特定优先、同客户全局兜底，手填码不动，缺码阻断确认但仍可存草稿", async () => {
  const s = mount();
  try {
    codeCatalog(s);await s.ui.load();
    s.$("invoice-new").click();s.set("invoice-number","SWITCH");s.set("invoice-date","2026-01-01");s.set("invoice-agreement","a1","change");
    s.set("invoice-line-material","m1","change");assert.equal(s.$("invoice-line-customer").value,"A1-M1","合同特定码优先");
    s.set("invoice-line-quantity","10");s.set("invoice-line-price","10");s.set("invoice-line-rate","0");s.$("invoice-line-add").click();
    s.set("invoice-line-material","m2","change");assert.equal(s.$("invoice-line-customer").value,"G-M2","同客户全局码兜底");
    s.set("invoice-line-quantity","5");s.$("invoice-line-add").click();
    s.set("invoice-line-material","m1","change");s.set("invoice-line-customer","MANUAL-1");s.set("invoice-line-quantity","1");s.$("invoice-line-add").click();
    assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length,3);
    // 票头切为合同 B：m1 自动码换成 B 的合同特定码；m2 对 B 的客户无码 → 旧自动码失效置空；手填码保持。
    s.set("invoice-agreement","a2","change");
    assert.match(s.$("invoice-feedback").textContent,/重解客户码.*置空/);
    assert.match(s.$("invoice-notice").textContent,/请补充客户物料编码/);
    assert.deepEqual(lineCodes(s),["B1-M1","","MANUAL-1"]);
    s.$("invoice-save").click();await s.flight;
    assert.equal(s.plans.length,0,"A 码不得作为 B 合同的通知确认，缺码也不得确认");
    assert.match(s.errors.at(-1),/客户码/);assert.equal(s.errors.length,1);
    assert.equal(s.$("invoice-agreement").value,"a2");assert.equal(s.$("invoice-number").value,"SWITCH");
    // 切到合同 C（与 A 同客户、无合同特定）：全局码兜底，快照完整可确认。
    s.set("invoice-agreement","a3","change");
    assert.deepEqual(lineCodes(s),["G-M1","G-M2","MANUAL-1"]);
    assert.equal(s.$("invoice-notice").textContent.endsWith("快照完整，可确认"),true,s.$("invoice-notice").textContent);
    s.$("invoice-save").click();await s.flight;
    assert.equal(s.errors.length,1,"补齐后确认不再报错");
    assert.deepEqual(s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines").map(op=>op.values.customer_material_code),["G-M1","G-M2","MANUAL-1"]);
    assert.equal(s.plans[0].operations.find(op=>op.entity==="invoice_requests").values.agreement,"a3");
  } finally { s.dom.window.close(); }
});

test("合同未知或切换时自动码置空/补齐：未加入的当前输入同步重解且不算未应用改动，草稿保留空码与手填码", async () => {
  const s = mount();
  try {
    codeCatalog(s);await s.ui.load();
    s.$("invoice-new").click();s.set("invoice-number","SWITCH-DRAFT");s.set("invoice-date","2026-01-01");s.set("invoice-agreement","a1","change");
    s.set("invoice-line-material","m1","change");s.set("invoice-line-quantity","10");s.set("invoice-line-price","10");s.set("invoice-line-rate","0");s.$("invoice-line-add").click();
    s.set("invoice-line-material","m1","change");assert.equal(s.$("invoice-line-customer").value,"A1-M1");
    s.set("invoice-agreement","a2","change");assert.equal(s.$("invoice-line-customer").value,"B1-M1","未加入的当前输入随合同重解");
    s.set("invoice-line-quantity","2");s.$("invoice-line-add").click();assert.deepEqual(lineCodes(s),["B1-M1","B1-M1"]);
    editRow(s,1);s.set("invoice-line-customer","MANUAL-2");s.$("invoice-line-update").click();
    s.set("invoice-agreement","a3","change");assert.deepEqual(lineCodes(s),["G-M1","MANUAL-2"],"手填码不随合同改写");
    s.set("invoice-agreement","a2","change");
    s.set("invoice-line-material","m2","change");assert.equal(s.$("invoice-line-customer").value,"","B 合同客户对 m2 无码");
    s.set("invoice-line-quantity","1");s.$("invoice-line-add").click();
    s.set("invoice-agreement","","change");
    assert.deepEqual(lineCodes(s),["","MANUAL-2",""]);
    assert.match(s.$("invoice-notice").textContent,/请补充客户物料编码/);
    s.$("invoice-save-draft").click();await s.flight;
    assert.deepEqual(s.errors,[]);
    const head=s.plans[0].operations.find(op=>op.entity==="invoice_requests").values;
    assert.equal(head.agreement,null);assert.equal(head.status,"draft");
    assert.deepEqual(s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines").map(op=>op.values.customer_material_code),[null,"MANUAL-2",null]);
  } finally { s.dom.window.close(); }
});

test("重新打开草稿后改变票头合同：原合同自动带入的已保存码按原范围匹配后重解，手填码保留并提示复核；仅打开、无合同变化、已确认单据保留原始快照", async () => {
  const s = mount();
  try {
    codeCatalog(s);
    const draftLine=(id,order,material,code)=>record(id,{request:"r1",order,basis:"quantity",quantity:"10",net_amount:null,tax_amount:null,gross_amount:null,currency:"CNY",material,material_name:material==="m1"?"物料甲":"物料乙",material_unit:"件",customer_material_code:code,tax_basis:"exclusive",unit_price:"10",tax_rate:"0"});
    s.data.invoice_requests=[record("r1",{request_no:"DRAFT-FACT",direction:"blue",date:"2026-01-01",currency:"CNY",status:"draft",agreement:"a1"})];
    // a：恰为原合同 a1 范围的自动码；b/c：手填码（c 虽是 a1 客户的全局码，但不是 a1 下的自动结果）；d：原合同下缺码。
    s.data.invoice_request_lines=[draftLine("a",1,"m1","A1-M1"),draftLine("b",2,"m2","MANUAL-B"),draftLine("c",3,"m1","G-M1"),draftLine("d",4,"m1",null)];
    s.data.invoice_requests.push(record("r2",{request_no:"CONFIRMED",direction:"blue",date:"2026-01-01",currency:"CNY",status:"confirmed",agreement:"a1"}));
    s.data.invoice_request_lines.push(record("c1",{request:"r2",order:1,basis:"quantity",quantity:"1",net_amount:"1000",tax_amount:"0",gross_amount:"1000",currency:"CNY",material:"m1",material_name:"物料甲",material_unit:"件",customer_material_code:"A1-M1",tax_basis:"exclusive",unit_price:"10",tax_rate:"0"}));
    await s.ui.load();
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr=>tr.textContent.includes("DRAFT-FACT")).querySelector("button").click();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="继续编辑").click();
    assert.equal(s.$("invoice-agreement").value,"a1");
    assert.equal(s.$("invoice-feedback").textContent,"","仅打开不重解、不提示");
    assert.deepEqual(lineCodes(s),["A1-M1","MANUAL-B","G-M1",""],"仅打开保留原始快照");
    s.set("invoice-agreement","a1","change");
    assert.equal(s.$("invoice-feedback").textContent,"","合同未变化不重解、不提示");
    assert.deepEqual(lineCodes(s),["A1-M1","MANUAL-B","G-M1",""]);
    // 选中 a 行后切到合同 B：a/d 重解为 B 的合同特定码；当前行输入同步为新码且不留待办；b/c 手填码保留并提示复核。
    editRow(s,0);assert.equal(s.$("invoice-line-customer").value,"A1-M1");
    s.set("invoice-agreement","a2","change");
    assert.equal(s.$("invoice-line-customer").value,"B1-M1","当前行输入同步为新合同的码");
    assert.match(s.$("invoice-feedback").textContent,/合同已切换.*重解客户码.*2 处按新合同更新.*2 行.*未改动.*确认/);
    assert.deepEqual(lineCodes(s),["B1-M1","MANUAL-B","G-M1","B1-M1"]);
    s.$("invoice-line-update").click();
    assert.deepEqual(lineCodes(s),["B1-M1","MANUAL-B","G-M1","B1-M1"],"更新选中行不会把旧合同的码写回");
    s.set("invoice-agreement","a1","change");
    assert.deepEqual(lineCodes(s),["A1-M1","MANUAL-B","G-M1","A1-M1"],"切回原合同恢复原自动码，d 在原合同下补齐");
    s.set("invoice-agreement","","change");
    assert.deepEqual(lineCodes(s),["","MANUAL-B","G-M1",""],"合同未知：自动码置空待补，手填码保留");
    assert.match(s.$("invoice-notice").textContent,/请补充客户物料编码/);
    assert.equal(s.plans.length,0);
    s.set("invoice-agreement","a2","change");
    s.$("invoice-save-draft").click();await s.flight;
    assert.deepEqual(s.errors,[]);
    const ops=s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines");
    assert.deepEqual(ops.map(op=>[op.kind,op.recordId,op.values.customer_material_code]),[["update","a","B1-M1"],["update","d","B1-M1"]],"只改写重解的行，手填行不生成改写");
    assert.equal(s.plans[0].operations.find(op=>op.entity==="invoice_requests").values.agreement,"a2");
    assert.equal(s.data.invoice_request_lines.find(l=>l.id==="a").values.customer_material_code,"A1-M1","事实快照未被直接改写");
    // 已确认申请只能补充来源：票头隐藏，合同与码都不可改（先放弃当前脏编辑）。
    s.authority.pending=null;s.ui.availability(false);
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr=>tr.textContent.includes("CONFIRMED")).querySelector("button").click();await s.discard.action();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="补充来源").click();
    assert.equal(s.$("invoice-head-fields").hidden,true);
    s.set("invoice-agreement","a2","change");
    assert.deepEqual(lineCodes(s),["A1-M1"],"已确认单据保留原始快照");
    assert.equal(s.$("invoice-feedback").textContent,"");
  } finally { s.dom.window.close(); }
});

test("草稿重开后当前行已手填的客户码输入不被合同切换改写：守卫提醒后更新为手填码，此后切换只提示复核不改写该行", async () => {
  const s = mount();
  try {
    codeCatalog(s);
    const draftLine=(id,order,material,code)=>record(id,{request:"r1",order,basis:"quantity",quantity:"10",net_amount:null,tax_amount:null,gross_amount:null,currency:"CNY",material,material_name:material==="m1"?"物料甲":"物料乙",material_unit:"件",customer_material_code:code,tax_basis:"exclusive",unit_price:"10",tax_rate:"0"});
    s.data.invoice_requests=[record("r1",{request_no:"DRAFT-TYPED",direction:"blue",date:"2026-01-01",currency:"CNY",status:"draft",agreement:"a1"})];
    s.data.invoice_request_lines=[draftLine("a",1,"m1","A1-M1"),draftLine("b",2,"m2","G-M2")];
    await s.ui.load();
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr=>tr.textContent.includes("DRAFT-TYPED")).querySelector("button").click();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="继续编辑").click();
    editRow(s,0);s.set("invoice-line-customer","TYPED-X");
    s.set("invoice-agreement","a3","change");
    assert.equal(s.$("invoice-line-customer").value,"TYPED-X","已手填的当前输入不被系统改写");
    assert.match(s.$("invoice-feedback").textContent,/重解客户码.*1 处按新合同更新.*当前行的客户码输入为手填/);
    editRow(s,1);
    assert.match(s.$("invoice-feedback").textContent,/未应用的修改/,"切换行先提醒未应用改动");
    assert.equal(s.$("invoice-line-customer").value,"TYPED-X");
    s.$("invoice-line-update").click();
    assert.deepEqual(lineCodes(s),["TYPED-X","G-M2"],"更新后以手填为准；b 在 a3 下仍为全局码");
    s.set("invoice-agreement","a2","change");
    assert.match(s.$("invoice-feedback").textContent,/重解客户码.*1 处.*置空.*1 行.*未改动.*确认/);
    assert.deepEqual(lineCodes(s),["TYPED-X",""],"手填行保留并提示复核，自动行在 B 下置空待补");
    s.set("invoice-agreement","a1","change");
    assert.deepEqual(lineCodes(s),["TYPED-X","G-M2"]);
    s.$("invoice-save-draft").click();await s.flight;
    assert.deepEqual(s.errors,[]);
    assert.deepEqual(s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines").map(op=>[op.kind,op.recordId,op.values.customer_material_code]),[["update","a","TYPED-X"]]);
  } finally { s.dom.window.close(); }
});

test("重开草稿取消物料：原合同自动带入的已保存码随取消清空并阻断无码确认，独立手填码保留；仅打开不改码，手填后确认通过", async () => {
  const s = mount();
  try {
    codeCatalog(s);
    const draftLine=(id,order,code)=>record(id,{request:"r1",order,basis:"quantity",quantity:"10",net_amount:null,tax_amount:null,gross_amount:null,currency:"CNY",material:"m1",material_name:"物料甲",material_unit:"件",customer_material_code:code,tax_basis:"exclusive",unit_price:"10",tax_rate:"0"});
    s.data.invoice_requests=[record("r1",{request_no:"DRAFT-CLEAR",direction:"blue",date:"2026-01-01",currency:"CNY",status:"draft",agreement:"a1"})];
    // a：恰为 a1 下 m1 的唯一映射（自动带入）；b：同一物料下的独立手填码。
    s.data.invoice_request_lines=[draftLine("a",1,"A1-M1"),draftLine("b",2,"HAND-B")];
    await s.ui.load();
    [...s.doc.querySelectorAll("#invoice-list tr")].find(tr=>tr.textContent.includes("DRAFT-CLEAR")).querySelector("button").click();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="继续编辑").click();
    assert.deepEqual(lineCodes(s),["A1-M1","HAND-B"],"仅打开、不改物料时不动原始快照");
    editRow(s,0);s.set("invoice-line-material","","change");
    assert.equal(s.$("invoice-line-customer").value,"","有证明的自动码随取消物料清空");
    assert.match(s.$("invoice-feedback").textContent,/取消物料选择.*已清空/);
    s.set("invoice-line-name","替代物料");s.$("invoice-line-update").click();
    assert.deepEqual(lineCodes(s),["","HAND-B"]);
    s.set("invoice-evidence","确认依据");
    s.$("invoice-save").click();await s.flight;
    assert.equal(s.plans.length,0,"无码不得正式确认");assert.match(s.errors.at(-1),/客户码/);
    editRow(s,1);s.set("invoice-line-material","","change");
    assert.equal(s.$("invoice-line-customer").value,"HAND-B","独立手填码保留，显式手填优先");
    assert.match(s.$("invoice-feedback").textContent,/取消物料选择.*手填客户码已保留/);
    s.set("invoice-line-name","替代物料二");s.$("invoice-line-update").click();
    editRow(s,0);s.set("invoice-line-customer","MANUAL-NEW");s.$("invoice-line-update").click();
    assert.deepEqual(lineCodes(s),["MANUAL-NEW","HAND-B"]);
    s.$("invoice-save").click();await s.flight;
    assert.equal(s.plans.length,1);assert.equal(s.errors.length,1,"手填后确认不再报错");
    const ops=s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines");
    assert.deepEqual(ops.map(op=>[op.kind,op.recordId,op.values.material,op.values.customer_material_code]),[["update","a",null,"MANUAL-NEW"],["update","b",null,"HAND-B"]]);
    assert.equal(s.plans[0].operations.find(op=>op.entity==="invoice_requests").values.status,"confirmed");
  } finally { s.dom.window.close(); }
});

test("定额展开按当前合同自动解析客户码并随合同切换重解；展开后人工选物料仍自动带码，手填码不随合同改写", async () => {
  const s = mount();
  try {
    codeCatalog(s);
    s.data.packages=[record("k1",{code:"K1",name:"包件一"})];
    s.data.column_batches=[record("b1",{package:"k1",label:"1-3",group_id:null})];
    s.data.quota_schemes=[record("q",{code:"Q",version:"1"})];
    s.data.quota_items=[record("qi1",{scheme:"q",material:"m1",unit_quantity:"2",confirmed:"1"}),record("qi2",{scheme:"q",material:"m2",unit_quantity:"3",confirmed:"1"})];
    s.data.batch_quota_uses=[record("u1",{batch:"b1",quota_scheme:"q",seq:1,confirmed:"1"})];
    await s.ui.load();
    s.$("invoice-new").click();s.set("invoice-number","BATCH");s.set("invoice-date","2026-01-01");s.set("invoice-package","k1","change");
    [...s.$("invoice-batches").options].find(o=>o.value==="b1").selected=true;
    s.$("invoice-batch-expand").click();
    assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length,2,"定额物料自动映射不倒退");
    assert.deepEqual([...s.doc.querySelectorAll("#invoice-edit-lines tr")].map(r=>[r.cells[1].textContent,r.cells[2].textContent]),[["物料甲","2 件"],["物料乙","3 件"]]);
    assert.match(s.$("invoice-feedback").textContent,/展开 2 行物料.*合同未知.*客户码/);
    assert.deepEqual(lineCodes(s),["",""],"合同未知不猜客户码");
    s.set("invoice-agreement","a1","change");
    assert.match(s.$("invoice-feedback").textContent,/重解客户码.*2 处按新合同更新/);
    assert.deepEqual(lineCodes(s),["A1-M1","G-M2"],"选定合同后展开行按合同自动解析客户码");
    editRow(s,0);assert.equal(s.$("invoice-line-customer").value,"A1-M1");
    s.set("invoice-line-material","m2","change");assert.equal(s.$("invoice-line-customer").value,"G-M2","展开后人工改选物料仍自动带码");
    s.$("invoice-line-update").click();
    editRow(s,1);s.set("invoice-line-customer","MANUAL");s.$("invoice-line-update").click();
    s.set("invoice-agreement","a2","change");
    assert.match(s.$("invoice-feedback").textContent,/重解客户码.*1 处.*置空/);
    assert.deepEqual(lineCodes(s),["","MANUAL"],"B 合同客户对 m2 无码：自动行置空待补，手填行保留");
    s.$("invoice-save-draft").click();await s.flight;
    assert.deepEqual(s.errors,[]);
    assert.deepEqual(s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines").map(op=>[op.values.material,op.values.customer_material_code,plainQuantity(op.values.quantity)]),[["m2",null,"2"],["m2","MANUAL","3"]]);
  } finally { s.dom.window.close(); }
});

test("取消物料选择不把旧物料的自动客户码交给未映射行：自动旧码清空且无码不能正式确认，手填码保留可直接录码", async () => {
  const s = mount();
  try {
    codeCatalog(s);await s.ui.load();
    s.$("invoice-new").click();s.set("invoice-number","UNMAPPED");s.set("invoice-date","2026-01-01");s.set("invoice-agreement","a1","change");
    s.set("invoice-line-material","m1","change");assert.equal(s.$("invoice-line-customer").value,"A1-M1");
    s.set("invoice-line-customer","HAND-1");
    s.set("invoice-line-material","","change");
    assert.equal(s.$("invoice-line-customer").value,"HAND-1","显式手填码保留");
    assert.match(s.$("invoice-feedback").textContent,/取消物料选择.*手填客户码已保留/);
    s.set("invoice-line-material","m1","change");assert.equal(s.$("invoice-line-customer").value,"A1-M1","选物料即自动带码");
    s.set("invoice-line-material","","change");
    assert.equal(s.$("invoice-line-customer").value,"","旧物料自动带入的客户码随取消物料清空，不交给未映射行");
    assert.match(s.$("invoice-feedback").textContent,/取消物料选择.*已清空.*手工填写.*不能正式确认/);
    s.set("invoice-line-quantity","1");s.set("invoice-line-price","10");s.set("invoice-line-rate","0");s.$("invoice-line-add").click();
    assert.deepEqual(lineCodes(s),[""]);
    assert.match(s.$("invoice-notice").textContent,/请补充客户物料编码/);
    s.set("invoice-agreement","a2","change");
    assert.equal(s.$("invoice-feedback").textContent,"","未映射行无自动码可重解，不提示");
    assert.deepEqual(lineCodes(s),[""]);
    s.$("invoice-save").click();await s.flight;
    assert.equal(s.plans.length,0,"无码不得正式确认");assert.match(s.errors.at(-1),/客户码/);
    // 未映射行直接人工录码后可正式确认；手填码不随合同改写。
    editRow(s,0);s.set("invoice-line-customer","MANUAL-UNMAPPED");s.$("invoice-line-update").click();
    s.set("invoice-agreement","a3","change");assert.deepEqual(lineCodes(s),["MANUAL-UNMAPPED"]);
    s.$("invoice-save").click();await s.flight;
    assert.equal(s.plans.length,1);assert.equal(s.errors.length,1,"补齐后确认不再报错");
    assert.deepEqual(s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines").map(op=>[op.values.material,op.values.customer_material_code]),[[null,"MANUAL-UNMAPPED"]]);
  } finally { s.dom.window.close(); }
});

test("选中申请行有未应用改动：确认/草稿/快捷键/切换行都明确提醒并保留输入，更新后才按新值保存", async () => {
  const s = mount();
  try {
    await s.ui.load();
    s.$("invoice-new").click();s.set("invoice-number","UNAPPLIED");s.set("invoice-date","2026-01-01");
    for (const name of ["A","B"]) {
      s.set("invoice-line-name",name);s.set("invoice-line-unit","件");s.set("invoice-line-quantity","10");s.set("invoice-line-price","10");s.set("invoice-line-rate","0");s.set("invoice-line-customer","C-"+name);
      s.$("invoice-line-add").click();
    }
    editRow(s,0);s.set("invoice-line-quantity","3");s.set("invoice-line-price","12");
    const fields=()=>[...s.$("invoice-line-fields").querySelectorAll("input, select")].map(control=>control.value);
    const before=fields();
    const quantities=()=>[...s.doc.querySelectorAll("#invoice-edit-lines tr")].map(row=>row.cells[2].textContent);
    const key=()=>s.$("invoice-line-quantity").dispatchEvent(new s.dom.window.KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true,cancelable:true}));
    for (const attempt of [() => s.$("invoice-save").click(),() => s.$("invoice-save-draft").click(),key,() => editRow(s,1),() => editRow(s,0)]) {
      attempt();await s.flight;
      assert.equal(s.plans.length,0);
      assert.match(s.$("invoice-feedback").textContent,/通知行有未应用的修改，请先点击「更新选中行」/);
      assert.equal(s.doc.activeElement,s.$("invoice-line-update"));
      assert.deepEqual(fields(),before);assert.deepEqual(quantities(),["10 件","10 件"]);
      assert.equal(s.$("invoice-line-update").hidden,false);
    }
    s.set("invoice-line-price","10");editRow(s,1);assert.match(s.$("invoice-feedback").textContent,/未应用的修改/);
    s.set("invoice-line-quantity","10");editRow(s,1);assert.equal(s.$("invoice-feedback").textContent,"");assert.equal(s.$("invoice-line-name").value,"B");
    editRow(s,0);s.set("invoice-line-quantity","3");s.$("invoice-line-update").click();
    s.$("invoice-save").click();await s.flight;
    assert.deepEqual(s.errors,[]);
    assert.deepEqual(s.plans[0].operations.filter(op=>op.entity==="invoice_request_lines").map(({values})=>[values.material_name,plainQuantity(values.quantity),values.net_amount]),[["A","3","3000"],["B","10","10000"]]);
  } finally { s.dom.window.close(); }
});

test("草稿编辑同样守卫未应用改动；未加入的行内容不默默丢弃，拆分只读取所填数量且不留假待办", async () => {
  const s = mount();
  try {
    savedRequest(s);await s.ui.load();
    s.doc.querySelector("#invoice-list button").click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="继续编辑").click();
    editRow(s,0);s.set("invoice-line-quantity","4");
    s.$("invoice-save-draft").click();await s.flight;assert.equal(s.plans.length,0);assert.match(s.$("invoice-feedback").textContent,/未应用的修改/);
    // 已保存行本就不可拆：拒绝后所填的 2 与 11 仍是未应用改动，不会被默默保存。
    s.set("invoice-line-price","11");s.set("invoice-line-quantity","2");s.$("invoice-line-split").click();
    assert.match(s.$("invoice-feedback").textContent,/已保存申请行不能拆分/);assert.equal(s.doc.querySelectorAll("#invoice-edit-lines tr").length,2);assert.equal(s.$("invoice-line-price").value,"11");
    s.set("invoice-line-price","10");s.$("invoice-line-update").click();s.$("invoice-save-draft").click();await s.flight;
    assert.deepEqual(s.errors,[]);assert.equal(plainQuantity(s.plans[0].operations.find(op=>op.recordId==="a").values.quantity),"2");
  } finally { s.dom.window.close(); }
  const t = mount();
  try {
    await t.ui.load();
    t.$("invoice-new").click();t.set("invoice-number","PENDING-NEW");t.set("invoice-date","2026-01-01");
    for (const [id,value] of [["name","A"],["unit","件"],["quantity","10"],["price","10"],["rate","0"],["customer","C-A"]]) t.set("invoice-line-"+id,value);
    t.$("invoice-line-add").click();
    editRow(t,0);t.set("invoice-line-price","11");t.set("invoice-line-quantity","4");t.$("invoice-line-split").click();
    assert.match(t.$("invoice-feedback").textContent,/先.*更新.*拆/);assert.equal(t.doc.querySelectorAll("#invoice-edit-lines tr").length,1);
    t.set("invoice-line-price","10");t.$("invoice-line-split").click();assert.equal(t.doc.querySelectorAll("#invoice-edit-lines tr").length,2);
    assert.equal(t.$("invoice-line-update").hidden,true);
    editRow(t,0);assert.equal(t.$("invoice-feedback").textContent,"","拆分后所填数量已被消费，不构成未应用改动");assert.equal(t.$("invoice-line-quantity").value,"4.000");
    t.set("invoice-line-quantity","1");t.$("invoice-line-split").click();assert.equal(t.doc.querySelectorAll("#invoice-edit-lines tr").length,3);
    assert.deepEqual([...t.doc.querySelectorAll("#invoice-edit-lines tr")].map(row=>row.cells[2].textContent),["1.000 件","3.000 件","6.000 件"]);
    t.set("invoice-line-name","未加入的B");
    const before=[...t.$("invoice-line-fields").querySelectorAll("input, select")].map(control=>control.value);
    const key=()=>t.$("invoice-line-name").dispatchEvent(new t.dom.window.KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true,cancelable:true}));
    for (const attempt of [() => t.$("invoice-save").click(),() => t.$("invoice-save-draft").click(),key,() => editRow(t,2)]) {
      attempt();await t.flight;
      assert.equal(t.plans.length,0);
      assert.match(t.$("invoice-feedback").textContent,/通知行有未添加的内容，请先点击「添加行」/);
      assert.equal(t.doc.activeElement,t.$("invoice-line-add"));
      assert.deepEqual([...t.$("invoice-line-fields").querySelectorAll("input, select")].map(control=>control.value),before);
    }
    // 合并不触及当前输入：未加入内容仍在，保存前仍须处理。
    for (const pick of t.doc.querySelectorAll(".invoice-merge-pick")) pick.checked = true;
    t.$("invoice-lines-merge").click();assert.equal(t.doc.querySelectorAll("#invoice-edit-lines tr").length,1);assert.equal(t.$("invoice-line-name").value,"未加入的B");
    t.$("invoice-save-draft").click();await t.flight;assert.equal(t.plans.length,0);assert.match(t.$("invoice-feedback").textContent,/未添加的内容/);
    t.set("invoice-line-name","A");
    editRow(t,0);assert.equal(t.$("invoice-feedback").textContent,"");
    t.$("invoice-save-draft").click();await t.flight;
    assert.deepEqual(t.errors,[]);assert.deepEqual(t.plans[0].operations.filter(op=>op.entity==="invoice_request_lines").map(op=>op.values.quantity),["10.000"]);
  } finally { t.dom.window.close(); }
});

test("查看另一张申请时清除未填写的来源编辑器，录入后须确认才可切换", async () => {
  const s = mount();
  try {
    for (const id of ["a", "b"]) {
      s.data.invoice_requests.push(record(id, { request_no: "SYN-" + id, direction: "blue", date: "2026-01-01", currency: "CNY", status: "confirmed" }));
      s.data.invoice_request_lines.push(record("l" + id, { request: id, order: 1, basis: "quantity", quantity: "1",
        net_amount: "100", tax_amount: "0", gross_amount: "100", currency: "CNY", material_name: "同种物料", material_unit: "件",
        customer_material_code: "A", tax_basis: "exclusive", unit_price: "1", tax_rate: "0" }));
    }
    await s.ui.load();
    const [a, b] = s.doc.querySelectorAll("#invoice-list button");
    const add = () => [...s.doc.querySelectorAll("#invoice-detail button")].find(button => button.textContent === "补充来源").click();
    a.click(); add();
    assert.match(s.$("invoice-editor-title").textContent, /SYN-a/);
    b.click();
    assert.equal(s.$("invoice-editor").hidden, true);
    assert.equal(s.$("invoice-edit-lines").childElementCount, 0);
    assert.match(s.$("invoice-detail").textContent, /SYN-b/);
    add(); s.set("invoice-source-quantity", "1");
    a.click();
    assert.ok(s.discard);
    assert.match(s.$("invoice-detail").textContent, /SYN-b/);
    assert.equal(s.$("invoice-source-quantity").value, "1");
    await s.discard.action();
    assert.match(s.$("invoice-detail").textContent, /SYN-a/);
    assert.equal(s.$("invoice-editor").hidden, true);
    assert.equal(s.plans.length, 0);
    assert.deepEqual(s.errors, []);
  } finally { s.dom.window.close(); }
});

async function expectUnaddedSource(s, value, action = "invoice-save") {
  const input = s.$("invoice-source-quantity");
  if (action === "shortcut")
    input.dispatchEvent(new s.dom.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
  else s.$(action).click();
  await s.flight;
  assert.equal(s.plans.length, 0);
  assert.equal(s.authority.pending, null);
  assert.deepEqual(s.errors, []);
  assert.match(s.$("invoice-feedback").textContent, /来源数量或分配权重尚未加入.*「加入来源」或清空/);
  assert.equal(s.doc.activeElement, input);
  assert.equal(input.value, value);
  assert.equal(s.dirty, true);
}

for (const denied of [false, true]) {
  test(`待加入来源阻止草稿、确认和快捷键，主动清空后${denied ? "拒读恢复再核验" : "正常保存"}原通知行`, async t => {
    const s = mount();
    t.after(() => s.dom.window.close());
    await s.ui.load();
    s.$("invoice-new").click();
    for (const [key, value] of Object.entries({ number: "SYN-85", date: "2026-01-01", "line-name": "合成甲",
      "line-unit": "件", "line-quantity": "8", "line-price": "10", "line-rate": "0", "line-customer": "C-A" }))
      s.set("invoice-" + key, value);
    s.$("invoice-line-add").click();
    s.set("invoice-source-quantity", "3.91");
    for (const action of ["invoice-save-draft", "invoice-save", "shortcut"])
      await expectUnaddedSource(s, "3.91", action);
    s.set("invoice-source-quantity", "");
    s.$("invoice-save-draft").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    assert.equal(s.plans.length, 1);
    const ops = s.plans[0].operations;
    assert.deepEqual(ops.filter(op => op.entity === "invoice_request_lines").map(op => op.values.quantity), ["8"]);
    assert.ok(!ops.some(op => op.entity === "invoice_request_sources"));
    if (denied) {
      s.authority.pending.phase = "submitted";
      s.host.options.deny.add("invoice_requests");
      await assert.rejects(s.ui.load(), /合成撤权/);
      s.host.options.deny.clear();
      await s.ui.load();
      s.$("invoice-save-draft").onclick();
      assert.equal(s.authority.pending.requestId, "original_request");
      assert.equal(s.dirty, true);
    }
    const result = s.host.apply(s.plans[0]);
    Object.assign(s.data, s.host.records);
    s.authority.pending = null;
    await s.after({ status: "applied", ...result });
    assert.match(s.$("invoice-list").textContent, /SYN-85/);
    assert.equal(s.dirty, false);
    assert.equal(s.plans.length, 1);
  });
}

test("待加入来源守卫忽略真实票据隐藏的来源输入", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  await s.ui.load();
  actualLine(s);
  assert.equal(s.$("invoice-source-editor").hidden, true);
  s.set("invoice-source-quantity", "3.91");
  s.$("invoice-save").click();
  await s.flight;
  assert.deepEqual(s.errors, []);
  assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "actual_invoices").map(op => op.values.invoice_no), ["SYN-RAW"]);
});

test("待加入来源的分配权重在加入失败、换行和更新明细后仍待处理", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  savedRequest(s, { amount: true });
  s.data.obligations = [record("o1", { source_key: "合成义务" })];
  await s.ui.load();
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "继续编辑").click();
  editRow(s, 0);
  s.set("invoice-source-target", "o1", "change");
  s.set("invoice-source-quantity", "0.15");
  s.$("invoice-source-add").click();
  assert.match(s.$("invoice-feedback").textContent, /权重必须为正整数/);
  await expectUnaddedSource(s, "0.15", "invoice-save-draft");
  s.set("invoice-source-quantity", "2");
  editRow(s, 1);
  assert.equal(s.$("invoice-line-name").value, "b");
  s.set("invoice-line-name", "合成乙");
  s.$("invoice-line-update").click();
  assert.match(s.$("invoice-edit-lines").textContent, /合成乙/);
  await expectUnaddedSource(s, "2");
  s.$("invoice-source-add").click();
  assert.match(s.$("invoice-edit-sources").textContent, /权重 2/);
  s.$("invoice-save-draft").click();
  await s.flight;
  assert.match(s.errors.at(-1), /不能保存来源占用/);
});

async function supplementSource(t) {
  const s = mount();
  t.after(() => s.dom.window.close());
  savedRequest(s, { unknown: false });
  s.data.invoice_requests[0].values.status = "confirmed";
  s.data.projects = [record("p1", { code: "P" })];
  s.data.packages = [record("k1", { project: "p1" })];
  s.data.obligations = [record("o1", { package: "k1", quantity: "10", source_key: "合成义务" })];
  await s.ui.load();
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "补充来源").click();
  editRow(s, 0);
  s.set("invoice-source-target", "o1", "change");
  s.set("invoice-source-quantity", "10");
  s.$("invoice-source-add").click();
  assert.match(s.$("invoice-edit-sources").textContent, /数量 10/);
  assert.equal(s.$("invoice-source-quantity").value, "10");
  return s;
}

test("待加入来源在补充来源时区分已用数量、同文重填和主动清空", async t => {
  const s = await supplementSource(t);
  for (const value of ["10", "0.15"]) {
    s.set("invoice-source-quantity", value);
    await expectUnaddedSource(s, value);
    await expectUnaddedSource(s, value, "shortcut");
  }
  s.set("invoice-source-quantity", "");
  s.$("invoice-save").click();
  await s.flight;
  assert.deepEqual(s.errors, []);
  assert.equal(s.plans.length, 1);
  assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_request_sources").map(op => op.values.quantity), ["10"]);
});

for (const pending of [false, true]) {
  test(`待加入来源拒读恢复，保留已加入分配并${pending ? "保留同文重填" : "撤下未改回填"}`, async t => {
    const s = await supplementSource(t);
    if (pending) s.set("invoice-source-quantity", "10");
    const add = s.$("invoice-source-add").onclick, save = s.$("invoice-save").onclick;
    const remove = s.doc.querySelector("#invoice-edit-sources button");
    s.host.options.deny.add("invoice_requests");
    await assert.rejects(s.ui.load(), /合成撤权/);
    for (const recovered of [false, true]) {
      if (recovered) {
        s.host.options.deny.clear();
        await s.ui.load();
      }
      add();
      remove.click();
      save();
      assert.match(s.$("invoice-feedback").textContent, /不能保存/);
      assert.equal(s.$("invoice-editor").disabled, true);
      assert.equal(s.$("invoice-source-target").value, "");
      assert.equal(s.$("invoice-source-quantity").value, pending ? "10" : "");
      assert.equal(s.$("invoice-edit-sources").textContent, "第 1 行，分配数量 10");
      assert.equal(s.dirty, true);
      assert.equal(s.plans.length, 0);
    }
  });
}

test("补充来源路径不受行输入守卫影响，只创建来源", async () => {
  const s = mount();
  try {
    s.data.projects=[record("p1",{code:"P"})];s.data.packages=[record("k1",{project:"p1"})];s.data.obligations=[record("o1",{package:"k1",quantity:"10"})];
    s.data.invoice_requests=[record("r1",{request_no:"SRC-ONLY",direction:"blue",date:"2026-01-01",currency:"CNY",status:"confirmed"})];
    s.data.invoice_request_lines=[record("rl1",{request:"r1",order:1,basis:"quantity",quantity:"10",net_amount:"10000",tax_amount:"0",gross_amount:"10000",currency:"CNY",material_name:"A",material_unit:"件",customer_material_code:"C-A",tax_basis:"exclusive",unit_price:"10",tax_rate:"0"})];
    await s.ui.load();s.doc.querySelector("#invoice-list button").click();[...s.doc.querySelectorAll("#invoice-detail button")].find(b=>b.textContent==="补充来源").click();
    s.doc.querySelector("#invoice-edit-lines button").click();
    // 隐藏的行输入即使有残留值也不参与来源路径的守卫。
    s.set("invoice-line-quantity","999");s.set("invoice-source-target","o1","change");s.set("invoice-source-quantity","10");s.$("invoice-source-add").click();
    s.$("invoice-save").click();await s.flight;
    assert.deepEqual(s.errors,[]);
    assert.deepEqual(s.plans[0].operations.filter(op=>op.entity.startsWith("invoice_")).map(op=>op.entity),["invoice_request_sources"]);
  } finally { s.dom.window.close(); }
});

function terminatedRequest(s,scenario){
  const {basis="quantity",status,draft=false,execution=null,adjustments=[]}=scenario;
  const amount=basis==="amount";
  const expected=amount?"30000":"10000";
  const knownAmounts=draft?null:expected;
  s.data.projects=[record("p1",{code:"P1"})];s.data.packages=[record("k1",{project:"p1"})];s.data.obligations=[record("o1",{source_key:"O1",package:"k1",quantity:"10"})];
  s.data.invoice_requests=[record("r1",{request_no:"TERM",direction:"blue",date:"2026-01-01",currency:"CNY",status})];
  s.data.invoice_request_lines=[record("rl1",{request:"r1",order:1,basis,quantity:amount?"0":"10",net_amount:knownAmounts,tax_amount:knownAmounts?"0":null,gross_amount:knownAmounts,currency:"CNY",material_name:"A",material_unit:"件",customer_material_code:"C-A",tax_basis:"exclusive",unit_price:"10",tax_rate:"0"})];
  s.data.invoice_request_sources=draft?[]:[record("rs1",{request_line:"rl1",source_kind:"obligation",obligation:"o1",quantity:amount?"0":"10",net_amount:expected,tax_amount:"0",gross_amount:expected})];
  if(execution){
    const {quantity,net,fulfilled}=execution;
    s.data.actual_invoices=[record("ib",{direction:"blue",invoice_no:"B1",invoice_code:"",date:"2026-01-02",currency:"CNY",sign_convention:"signed"})];
    s.data.actual_invoice_lines=[record("lb",{invoice:"ib",order:1,face_name:"A",face_unit:"件",quantity,net_amount:net,tax_amount:"0",gross_amount:net})];
    s.data.invoice_allocations=[record("ab",{invoice:"ib",actual_line:"lb",owner_kind:"requestSource",application_source:"rs1",quantity,net_amount:net,tax_amount:"0",gross_amount:net})];
    if(fulfilled)s.data.invoice_adjustments=[record("done",{type:"fulfillAmount",request_source:"rs1",actual_allocation:"ab",quantity:"0",net_amount:fulfilled,tax_amount:"0",gross_amount:fulfilled,evidence:"按实票兑现",date:"2026-01-05"})];
  }
  s.data.invoice_adjustments=[...(s.data.invoice_adjustments??[]),record(draft?"cancel0":"confirm",{type:draft?"cancelRequest":"confirmRequest",request:"r1",evidence:draft?"草稿直接取消":"确认依据"}),...adjustments.map((a,index)=>record("term"+index,a.source?{type:a.type,request_source:a.source,quantity:a.quantity??"0",net_amount:a.net,tax_amount:a.tax??"0",gross_amount:a.gross,evidence:a.evidence,date:a.date??null}:{type:a.type,request:"r1",evidence:a.evidence,date:a.date??null}))];
}

test("整单关闭/取消的申请详情区分终止未执行历史与当前可办量，不计入已执行，账本/分差/来源快照保留", async () => {
  const scenarios=[
    {name:"数量型部分执行后整单关闭",basis:"quantity",status:"closed",execution:{quantity:"4",net:"4000"},adjustments:[{type:"closeRequest",evidence:"客户终止合同",date:"2026-02-01"}],cell:/^整单已关闭 · 当前可办 0 · 已执行 4 · 终止未执行 6（不计入已执行）；金额分差 0\.00 CNY$/,heading:/整单已关闭.*客户终止合同.*2026-02-01/},
    {name:"数量型未执行直接整单关闭",basis:"quantity",status:"closed",adjustments:[{type:"closeRequest",evidence:"整单关闭"}],cell:/^整单已关闭 · 当前可办 0 · 已执行 0 · 终止未执行 10（不计入已执行）；金额分差 0\.00 CNY$/},
    {name:"金额型部分兑现后整单关闭",basis:"amount",status:"closed",execution:{quantity:"0",net:"20000",fulfilled:"20000"},adjustments:[{type:"closeRequest",evidence:"折让终止"}],cell:/^整单已关闭 · 当前可办金额 0\.00 CNY · 按来源兑现 200\.00 CNY · 来源关闭金额 0\.00 CNY · 终止未处理余额 净 100\.00 CNY \/ 税 0\.00 CNY \/ 总 100\.00 CNY；金额分差 0\.00 CNY（兑现\+关闭−实际归属）$/},
    {name:"金额型只关闭来源 300 未兑现后整单关闭",basis:"amount",status:"closed",adjustments:[{type:"closeRemaining",source:"rs1",net:"30000",gross:"30000",evidence:"余款不再开票"},{type:"closeRequest",evidence:"折让终止"}],cell:/^整单已关闭 · 当前可办金额 0\.00 CNY · 按来源兑现 0\.00 CNY · 来源关闭金额 300\.00 CNY · 终止未处理余额 净 0\.00 CNY \/ 税 0\.00 CNY \/ 总 0\.00 CNY；金额分差 300\.00 CNY（兑现\+关闭−实际归属）$/},
    {name:"金额型兑现 200 并关闭来源 100 后整单关闭",basis:"amount",status:"closed",execution:{quantity:"0",net:"20000",fulfilled:"20000"},adjustments:[{type:"closeRemaining",source:"rs1",net:"10000",gross:"10000",evidence:"余款不再开票"},{type:"closeRequest",evidence:"折让终止"}],cell:/^整单已关闭 · 当前可办金额 0\.00 CNY · 按来源兑现 200\.00 CNY · 来源关闭金额 100\.00 CNY · 终止未处理余额 净 0\.00 CNY \/ 税 0\.00 CNY \/ 总 0\.00 CNY；金额分差 100\.00 CNY（兑现\+关闭−实际归属）$/},
    {name:"已确认未执行直接永久取消",basis:"quantity",status:"cancelled",adjustments:[{type:"cancelRequest",evidence:"客户取消"}],cell:/^整单已取消 · 当前可办 0 · 已执行 0 · 终止未执行 10（不计入已执行）；金额分差 0\.00 CNY$/},
    {name:"草稿直接永久取消",basis:"quantity",status:"cancelled",draft:true,adjustments:[{type:"cancelRequest",evidence:"草稿作废"}],cell:/^整单已取消 · 当前可办 0 · 已执行 0 · 终止未执行 10（不计入已执行）；金额分差 未知$/},
    {name:"未知金额的草稿永久取消",basis:"amount",status:"cancelled",draft:true,adjustments:[{type:"cancelRequest",evidence:"金额未确认"}],cell:/^整单已取消 · 当前可办金额 0\.00 CNY · 按来源兑现 未知 · 来源关闭金额 未知 · 终止未处理余额 净 未知 \/ 税 未知 \/ 总 未知；金额分差 未知（兑现\+关闭−实际归属）$/},
  ];
  for (const scenario of scenarios) {
    const s = mount();
    try {
      terminatedRequest(s,scenario);
      await s.ui.load();
      assert.equal(s.doc.querySelector("#invoice-list tr td:nth-child(4)").textContent,scenario.status==="closed"?"已关闭":"已取消");
      s.doc.querySelector("#invoice-list button").click();
      const heading=s.doc.querySelector("#invoice-detail > p").textContent;
      assert.match(heading,scenario.status==="closed"?/整单已关闭/:/整单已取消/);
      if(scenario.heading)assert.match(heading,scenario.heading);
      const rows=[...s.doc.querySelectorAll("#invoice-detail tbody tr")];
      assert.equal(rows.length,scenario.draft?1:2,scenario.name);
      assert.equal(rows[0].cells[5].textContent,rows[0].cells[5].textContent.match(scenario.cell)?.[0],scenario.name+" · "+rows[0].cells[5].textContent);
      assert.doesNotMatch(rows[0].cells[5].textContent,/剩余/,"终止余量不是可办理的剩余");
      assert.doesNotMatch(rows[0].cells[5].textContent,/已兑现/,"consumed 含关闭额，不得标为已兑现");
      assert.deepEqual([...rows[0].cells].slice(0,5).map(cell=>cell.textContent),["A",scenario.basis==="amount"?"金额型":"10 件",...[scenario.basis==="amount"?"300.00 CNY":"100.00 CNY","0.00 CNY",scenario.basis==="amount"?"300.00 CNY":"100.00 CNY"].map(v=>scenario.draft?"未知":v)],scenario.name);
      // 来源账本行原义保留：来源数量/三金额/范围不变。
      if(!scenario.draft)assert.deepEqual([...rows[1].cells].map(cell=>cell.textContent),["↳ 商业义务 O1",scenario.basis==="amount"?"金额型":"10",scenario.basis==="amount"?"300.00 CNY":"100.00 CNY","0.00 CNY",scenario.basis==="amount"?"300.00 CNY":"100.00 CNY","项目未知 · 包件未知 · O1",""],scenario.name);
      assert.equal(s.$("invoice-disposition").hidden,true,"整单终止后无可办理处置");
      assert.deepEqual([...s.doc.querySelectorAll("#invoice-detail button")].map(control => control.textContent),
        scenario.execution ? ["查看票据"] : [], "整单终止后只允许核对已发生的票据");
    } finally { s.dom.window.close(); }
  }
});

// 正式 requestAction 写出的来源级处置（closeQuantity/closeRemaining/fulfillAmount）只有 request_source，
// 没有 request/actual_invoice 头外键；定位须沿 invoice_request_sources.request_line → invoice_request_lines.request 回到所属申请。
function located(s){
  const line=(id,request,name,basis="quantity")=>record(id,{request,order:1,basis,quantity:basis==="quantity"?"10":"0",net_amount:"10000",tax_amount:"0",gross_amount:"10000",currency:"CNY",material_name:name,material_unit:"件",customer_material_code:"C-"+name,tax_basis:"exclusive",unit_price:basis==="quantity"?"10":null,tax_rate:basis==="quantity"?"0":null});
  const source=(id,request_line,basis="quantity")=>record(id,{request_line,source_kind:"obligation",obligation:"o1",quantity:basis==="quantity"?"10":"0",net_amount:"10000",tax_amount:"0",gross_amount:"10000"});
  const sourceLevel=(id,type,request_source,extra)=>record(id,{type,request:null,request_source,actual_invoice:null,actual_allocation:null,close_remaining:type==="closeRemaining",quantity:"0",net_amount:"0",tax_amount:"0",gross_amount:"0",evidence:"合成"+id,date:"2026-02-01",...extra});
  s.data.obligations=[record("o1",{source_key:"O1"})];
  // REQ-A 数量型（closeQuantity）；REQ-B 金额型（closeRemaining/fulfillAmount）。
  s.data.invoice_requests=[record("r1",{request_no:"REQ-A",direction:"blue",date:"2026-01-01",currency:"CNY",status:"confirmed"}),record("r2",{request_no:"REQ-B",direction:"blue",date:"2026-01-02",currency:"CNY",status:"confirmed"})];
  s.data.invoice_request_lines=[line("la","r1","A"),line("lb","r2","B","amount")];
  s.data.invoice_request_sources=[source("sa","la"),source("sb","lb","amount")];
  s.data.actual_invoices=[record("iv1",{direction:"blue",invoice_no:"INV-1",invoice_code:"",date:"2026-01-03",currency:"CNY",sign_convention:"signed"})];
  s.data.actual_invoice_lines=[record("il1",{invoice:"iv1",order:1,face_name:"B",face_unit:"件",quantity:"0",net_amount:"4000",tax_amount:"0",gross_amount:"4000"})];
  s.data.invoice_allocations=[record("al1",{invoice:"iv1",actual_line:"il1",owner_kind:"requestSource",application_source:"sb",quantity:"0",net_amount:"4000",tax_amount:"0",gross_amount:"4000"})];
  s.data.invoice_adjustments=[
    sourceLevel("closeQty","closeQuantity","sa",{quantity:"3"}),
    sourceLevel("closeRem","closeRemaining","sb",{net_amount:"2000",gross_amount:"2000"}),
    sourceLevel("fulfill","fulfillAmount","sb",{actual_allocation:"al1",net_amount:"4000",gross_amount:"4000"}),
    record("header",{type:"confirmRequest",request:"r2",request_source:null,actual_invoice:null,actual_allocation:null,evidence:"B 确认依据",date:"2026-01-02"}),
    // 合成：头外键与来源分属不同申请，证明头外键/票据优先，不被来源链抢走。
    record("both",{type:"confirmRequest",request:"r2",request_source:"sa",actual_invoice:null,actual_allocation:null,evidence:"头外键优先",date:"2026-01-02"}),
    record("correct",{type:"correctInvoice",request:"r2",request_source:"sa",actual_invoice:"iv1",actual_allocation:null,evidence:"票面更正",date:"2026-02-04"}),
  ];
}

test("定位：来源级处置无头外键时经来源链回到所属申请；票据/整单头外键优先；来源行与票据链路原样", async () => {
  const s = mount();
  try {
    located(s);
    await s.ui.load();
    const view = () => s.$("invoice-view").value;
    const heading = () => s.doc.querySelector("#invoice-detail > p")?.textContent ?? "";
    const listed = () => [...s.doc.querySelectorAll("#invoice-list tr td:first-child")].map(cell => cell.textContent);
    const REQ_A = "REQ-A · 2026-01-01 · CNY", REQ_B = "REQ-B · 2026-01-02 · CNY", INV_1 = "INV-1 · 2026-01-03 · CNY";
    // 先停在真实票据视图：来源级处置必须切回申请视图并落到所属申请（fulfillAmount 回申请而非票据），而不是原地不动。
    s.ui.locate("actual_invoices", "iv1");
    assert.equal(view(), "actual"); assert.equal(heading(), INV_1); assert.deepEqual(listed(), ["INV-1"]);
    for (const [id, owner] of [["closeQty", REQ_A], ["closeRem", REQ_B], ["fulfill", REQ_B]]) {
      s.ui.locate("invoice_adjustments", id);
      assert.equal(view(), "requests", id);
      assert.equal(heading(), owner, id);
      assert.deepEqual(listed(), ["REQ-A", "REQ-B"], id);
      s.ui.locate("actual_invoices", "iv1");
    }
    // 头外键优先：整单级直达所属申请；票据级直达票据；合成的“头外键+来源分属不同申请”不被来源链抢走。
    s.ui.locate("invoice_adjustments", "both");
    assert.equal(view(), "requests"); assert.equal(heading(), REQ_B);
    s.ui.locate("invoice_adjustments", "header");
    assert.equal(view(), "requests"); assert.equal(heading(), REQ_B);
    s.ui.locate("invoice_adjustments", "correct");
    assert.equal(view(), "actual"); assert.equal(heading(), INV_1);
    s.ui.locate("invoice_adjustments", "closeQty");
    assert.equal(view(), "requests"); assert.equal(heading(), REQ_A);
    // 复用的来源链与票据链保持原样，空目标不导航。
    s.ui.locate("invoice_request_sources", "sb"); assert.equal(view(), "requests"); assert.equal(heading(), REQ_B);
    s.ui.locate("invoice_request_lines", "la"); assert.equal(heading(), REQ_A);
    s.ui.locate("invoice_requests", "r2"); assert.equal(heading(), REQ_B);
    s.ui.locate("actual_invoice_lines", "il1"); assert.equal(view(), "actual"); assert.equal(heading(), INV_1);
    s.ui.locate("invoice_adjustments", "fulfill"); assert.equal(view(), "requests"); assert.equal(heading(), REQ_B);
    s.ui.locate("invoice_allocations", "al1"); assert.equal(view(), "actual"); assert.equal(heading(), INV_1);
    s.ui.locate(null, "closeQty"); s.ui.locate("invoice_adjustments", null);
    assert.equal(view(), "actual"); assert.equal(heading(), INV_1);
  } finally { s.dom.window.close(); }
});

function traceLinks(s) {
  return [...s.doc.querySelectorAll("[data-open-allocation]")];
}
function metricValue(container, label) {
  const term = [...container.querySelectorAll(":scope > dl > dt")].find(term => term.textContent === label);
  assert.ok(term, label);
  return term.nextElementSibling.textContent;
}
function pickOption(s, id, match) {
  const found = [...s.$(id).options].filter(option => match.test(option.textContent));
  assert.equal(found.length, 1, String(match));
  s.set(id, found[0].value, "change");
}
function splitSameNameSources(s) {
  const first = s.data.invoice_request_sources[0].values;
  Object.assign(first, { quantity: "5", net_amount: "5000", gross_amount: "5000", package: "k1", project: "p1" });
  s.data.obligations[0].values.name = "同名备件";
  s.data.obligations.push(record("o2", { ...s.data.obligations[0].values, source_key: "O2", package: "k2" }));
  s.data.projects.push(record("p2", { code: "P2" }));
  s.data.packages[0].values.code = "K1";
  s.data.packages.push(record("k2", { code: "K2", project: "p2" }));
  s.data.invoice_request_sources.push(record("rs2", { ...first, obligation: "o2", package: "k2", project: "p2" }));
}
test("等量同名来源按义务标识分别核对可办量，重排后关闭 O1 仍只发出 1 件 10 元的计划", async () => {
  for (const reversed of [false, true]) {
    const s = mount();
    try {
      terminatedRequest(s, { status: "confirmed", execution: { quantity: "4", net: "4000" } });
      splitSameNameSources(s);
      if (reversed) s.data.invoice_request_sources.reverse();
      await s.ui.load();
      s.doc.querySelector("#invoice-list button").click();
      const optionLabels = [...s.$("invoice-action-source").options].slice(1).map(option => option.textContent);
      assert.ok(optionLabels.some(label => /TERM.*第 1 行 A.*O1.*P1.*K1.*已执行 4 件.*可办 1 件/.test(label)));
      assert.ok(optionLabels.some(label => /TERM.*第 1 行 A.*O2.*P2.*K2.*已执行 0 件.*可办 5 件/.test(label)));
      assert.equal(s.doc.querySelector('[data-source-heading="rs_rs1"]').textContent, "商业义务 同名备件 · O1");
      traceLinks(s)[0].click();
      [...s.doc.querySelectorAll("#invoice-detail button")].find(control => control.textContent === "分配此行").click();
      const allocations = [...s.$("invoice-owner-target").options].slice(1).map(option => option.textContent);
      assert.deepEqual(allocations, optionLabels);
      [...s.doc.querySelectorAll("#invoice-detail button")].find(control => control.textContent === "返回原申请来源").click();
      pickOption(s, "invoice-action-source", /商业义务 同名备件 · O1/);
      assert.match(s.$("invoice-action-selection").textContent, /已执行 4 件.*可办 1 件/);
      s.set("invoice-action-evidence", "仅结束 O1 未开份额");
      s.set("invoice-action-date", "2026-02-02");
      s.$("invoice-action-save").click();
      await s.flight;
      assert.deepEqual(s.errors, []);
      assert.equal(s.plans.length, 1);
      const operations = s.plans[0].operations;
      assert.deepEqual(operations.filter(op => op.entity === "invoice_adjustments").map(op =>
        [op.values.type, op.values.request_source, op.values.quantity, op.values.net_amount, op.values.tax_amount, op.values.gross_amount]),
      [["closeRemaining", "rs1", "1", "1000", "0", "1000"]]);
      assert.ok(operations.every(op => op.values?.request_source !== "rs2" && op.recordId !== "rs2"));
    } finally { s.dom.window.close(); }
  }
});

function repeatedInvoicePlan(s) {
  terminatedRequest(s, { status: "confirmed", execution: { quantity: "4", net: "4000" } });
  s.data.invoice_series = [record("sr1", { code: "Q1开票", package: "k1", current_version: "cut2" })];
  s.data.invoice_plan_versions = [2, 1].map(version =>
    record("cut" + version, { series: "sr1", version, confirmed: "1", expected_items: "2" }));
  s.data.invoice_plan_logical_items = [record("li1", { series: "sr1", obligation: "o1" })];
  s.data.invoice_plan_items = [2, 1].flatMap(version => [2, 1].map(share =>
    record("pt" + version + share, {
      plan_version: "cut" + version, logical_item: "li1", share, plan_date: "2026-01-26",
      quantity: "5", obligation: "o1", confirmed: "1",
    })));
  Object.assign(s.data.actual_invoice_lines[0].values, { quantity: "10", net_amount: "10000", gross_amount: "10000" });
  const row = s.data.invoice_request_sources[0].values;
  s.data.invoice_request_sources = [1, 2].map(i => record("rs" + i, {
    ...row, source_kind: "planItem", plan_version: "cut" + i, plan_item: "pt" + i + i,
    project: "p1", package: "k1", quantity: "5", net_amount: "5000", gross_amount: "5000",
  }));
}

test("同日同额的两个开票版本和份额可区分，处置追溯原版本，分配旧份额仍发出原版本计划", async () => {
  for (const reverse of [false, true]) {
    const s = mount();
    try {
      repeatedInvoicePlan(s);
      if (reverse) {
        s.data.invoice_plan_items.reverse();
        s.data.invoice_request_sources.reverse();
      }
      await s.ui.load();
      s.doc.querySelector("#invoice-list button").click();
      const labels = id => [...s.$(id).options].slice(1).map(o => o.textContent);
      assert.ok(labels("invoice-action-source").some(label => /Q1开票.*第 1 版.*份额 1.*已执行 4 件.*可办 1 件/.test(label)));
      assert.ok(labels("invoice-action-source").some(label => /Q1开票.*第 2 版.*份额 2.*可办 5 件/.test(label)));
      assert.match(s.doc.querySelector('[data-source-heading="rs_rs1"]').textContent, /Q1开票.*第 1 版.*份额 1/);
      traceLinks(s)[0].click();
      [...s.doc.querySelectorAll("#invoice-detail button")].find(control => control.textContent === "分配此行").click();
      s.set("invoice-owner-kind", "planItem", "change");
      assert.equal(new Set(labels("invoice-owner-target")).size, 4);
      pickOption(s, "invoice-owner-target", /Q1开票.*第 1 版.*份额 2.*2026-01-26.*O1.*数量 5/);
      s.set("invoice-covered-quantity", "1");
      s.$("invoice-allocate").click();
      await s.flight;
      assert.deepEqual(s.errors, []);
      assert.equal(s.plans.length, 1);
      const writes = s.plans[0].operations.filter(op => op.entity === "invoice_allocations");
      assert.equal(writes.length, 1);
      const applied = writes[0].values;
      assert.deepEqual([applied.actual_line, applied.plan_version, applied.plan_item, applied.quantity, applied.gross_amount],
        ["lb", "cut1", "pt12", "1", "1000"]);
    } finally { s.dom.window.close(); }
  }
});

test("补来源识别开票系列和同日份额，缺失版本或份额不会借用当前版本", async () => {
  const s = mount();
  try {
    repeatedInvoicePlan(s);
    s.data.invoice_request_sources = [];
    s.data.actual_invoices = [];
    s.data.actual_invoice_lines = [];
    s.data.invoice_allocations = [];
    s.data.invoice_plan_items.push(record("old", { plan_version: "absent", obligation: "o1", quantity: "5" }));
    await s.ui.load();
    s.doc.querySelector("#invoice-list button").click();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(control => control.textContent === "补充来源").click();
    s.set("invoice-source-kind", "planItem", "change");
    pickOption(s, "invoice-source-target", /Q1开票.*第 1 版.*份额 2.*2026-01-26.*O1.*数量 5/);
    assert.equal(s.$("invoice-source-target").value, "pt12");
    pickOption(s, "invoice-source-target", /版本待核对.*份额待核对.*old/);
    assert.equal(s.$("invoice-source-target").value, "old");
    assert.deepEqual(s.plans, []);
  } finally { s.dom.window.close(); }
});

function taxedTrace(s) {
  terminatedRequest(s, { status: "confirmed", execution: { quantity: "4", net: "4000" } });
  for (const entity of ["invoice_request_lines", "invoice_request_sources"])
    Object.assign(s.data[entity][0].values, { tax_amount: "1300", gross_amount: "11300" });
  s.data.invoice_request_lines[0].values.tax_rate = "0.13";
  for (const entity of ["actual_invoice_lines", "invoice_allocations"])
    Object.assign(s.data[entity][0].values, { tax_amount: "520", gross_amount: "4520" });
  const header = s.data.actual_invoices[0].values;
  Object.assign(header, { invoice_no: "同号票", invoice_code: "JAN" });
  s.data.actual_invoices.push(record("ib2", { ...header, invoice_code: "FEB", date: "2026-02-12" }));
  const line = s.data.actual_invoice_lines[0].values;
  s.data.actual_invoice_lines.push(
    record("lb2first", { ...line, invoice: "ib2", quantity: "1", net_amount: "1000", tax_amount: "130", gross_amount: "1130" }),
    record("lb2", { ...line, invoice: "ib2", order: 2, quantity: "11", net_amount: "10999", tax_amount: "1430", gross_amount: "12429" }));
  const allocation = s.data.invoice_allocations[0].values;
  s.data.invoice_allocations.push(record("ab2", { ...allocation, invoice: "ib2", actual_line: "lb2", quantity: "6", net_amount: "5999", tax_amount: "780", gross_amount: "6779" }));
  s.data.invoice_adjustments.push(record("fixbill", { type: "correctInvoice", actual_invoice: "ib2", evidence: "复核二月批次归属", date: null }));
}

test("同号的两票按代码、日期、票面行和精确归属跨页，四次操作走完两张并回焦，无额外读写", async () => {
  const s = mount();
  try {
    taxedTrace(s);
    const invoice = s.data.actual_invoices[0].values;
    const line = s.data.actual_invoice_lines[0].values;
    const request = s.data.invoice_requests[0].values;
    const requestLine = s.data.invoice_request_lines[0].values;
    for (let index = 0; index < 150; index++) {
      const id = "filler" + index;
      s.data.actual_invoices.unshift(record(id, { ...invoice, invoice_no: "票-" + id }));
      s.data.actual_invoice_lines.unshift(record("bill" + index, { ...line, invoice: id }));
      s.data.invoice_requests.unshift(record(id, { ...request, request_no: "申请-" + id, status: "draft" }));
      s.data.invoice_request_lines.unshift(record("req" + index, { ...requestLine, request: id, net_amount: null, tax_amount: null, gross_amount: null }));
    }
    await s.ui.load();
    s.ui.locate("invoice_requests", "r1");
    assert.match(s.$("invoice-pages").textContent, /151–151 \/ 151/);
    const detail = s.$("invoice-detail");
    const lineCard = detail.querySelector(".invoice-reconciliation-line");
    assert.match(detail.textContent, /剩余 0；金额分差 0\.01 CNY/);
    assert.match(detail.textContent, /当前全量记录.*截至日口径/);
    assert.equal(metricValue(lineCard, "已执行"), "10 件 · 净 99.99 CNY / 税 13.00 CNY / 总 112.99 CNY");
    assert.equal(metricValue(lineCard, "当前可办"), "0 件 · 净 0.00 CNY / 税 0.00 CNY / 总 0.00 CNY");
    assert.equal(metricValue(lineCard, "金额分差（计算金额−实际归属）"), "净 0.01 CNY / 税 0.00 CNY / 总 0.01 CNY");
    assert.deepEqual(traceLinks(s).map(link => link.dataset.openAllocation), ["ial_ab", "ial_ab2"]);
    assert.match(detail.querySelector('[data-trace-allocation="ial_ab2"]').textContent,
      /同号票 · 代码 FEB · 蓝字 · 2026-02-12 · 票面第 2 行 A.*本次归属 6 件 · 净 59\.99 CNY \/ 税 7\.80 CNY \/ 总 67\.79 CNY.*未归项目/);
    assert.doesNotMatch(lineCard.textContent, /124\.29|56\.50/);
    const traffic = () => [s.host.reads.length, s.host.opens.length, s.host.snapshotReads.length, s.plans.length];
    const initialTraffic = traffic();
    for (const id of ["ial_ab2", "ial_ab"]) {
      const link = traceLinks(s).find(control => control.dataset.openAllocation === id);
      link.focus();
      link.click();
      assert.equal(s.$("invoice-view").value, "actual");
      assert.match(s.$("invoice-pages").textContent, /151–152 \/ 152/);
      assert.equal(s.doc.activeElement.dataset.allocationId, id);
      assert.match(detail.querySelector(".invoice-paper-identity").textContent, id === "ial_ab2" ? /FEB/ : /JAN/);
      if (id === "ial_ab2") {
        assert.match(detail.textContent, /未分摊 56\.50 CNY/);
        assert.match(detail.textContent, /更正票据或归属 · 日期未记.*复核二月批次归属/);
      }
      const back = [...detail.querySelectorAll("button")].find(control => control.textContent === "返回原申请来源");
      back.click();
      assert.equal(s.$("invoice-view").value, "requests");
      assert.match(s.$("invoice-pages").textContent, /151–151 \/ 151/);
      assert.equal(s.doc.activeElement.dataset.openAllocation, id);
    }
    assert.deepEqual(traffic(), initialTraffic);
  } finally { s.dom.window.close(); }
});

test("票面同一行的两笔归属分别按申请和项目往返，各自只看到自己的执行", async () => {
  const s = mount();
  try {
    terminatedRequest(s, { status: "confirmed", execution: { quantity: "4", net: "4000" } });
    const header = s.data.invoice_requests[0].values;
    const line = s.data.invoice_request_lines[0].values;
    const source = s.data.invoice_request_sources[0].values;
    const share = s.data.invoice_allocations[0].values;
    s.data.projects.push(record("p2", { code: "P2" }));
    s.data.packages.push(record("k2", { code: "K2", project: "p2" }));
    s.data.obligations.push(record("o2", { source_key: "O2", package: "k2", quantity: "10" }));
    s.data.invoice_requests.push(record("r2", { ...header, request_no: "OTHER" }));
    s.data.invoice_request_lines.push(record("rl2", { ...line, request: "r2" }));
    s.data.invoice_request_sources.push(record("rs2", { ...source, request_line: "rl2", obligation: "o2", project: "p2", package: "k2" }));
    s.data.invoice_allocations.push(record("other", { ...share, application_source: "rs2", project: "p2", package: "k2", quantity: "6", net_amount: "6000", gross_amount: "6000" }));
    Object.assign(s.data.actual_invoice_lines[0].values, { quantity: "10", net_amount: "10000", gross_amount: "10000" });
    await s.ui.load();
    s.doc.querySelector("#invoice-list button").click();
    assert.deepEqual(traceLinks(s).map(link => link.dataset.openAllocation), ["ial_ab"]);
    traceLinks(s)[0].click();
    assert.equal(s.doc.activeElement.dataset.allocationId, "ial_ab");
    assert.match(s.doc.activeElement.textContent, /未归项目/);
    const other = s.doc.querySelector('[data-allocation-id="ial_other"]');
    assert.match(other.textContent, /OTHER.*商业义务 O2.*P2.*K2/);
    [...other.querySelectorAll("button")].find(button => button.textContent === "查看申请来源").click();
    assert.equal(s.doc.activeElement.dataset.openAllocation, "ial_other");
    assert.deepEqual(traceLinks(s).map(link => link.dataset.openAllocation), ["ial_other"]);
    assert.match(s.$("invoice-detail").textContent, /本次归属 6 件.*总 60\.00 CNY/);
  } finally { s.dom.window.close(); }
});

test("金额型逐来源区分实票归属、明确兑现与关闭，独立验证 300 申请的余额和分差", async () => {
  for (const [fulfilled, closed, remaining, difference] of [
    ["20000", "10000", "0", "10000"], ["12000", "0", "18000", "-8000"], [null, "0", "30000", "-20000"],
  ]) {
    const s = mount();
    try {
      terminatedRequest(s, { status: "confirmed", basis: "amount", execution: { quantity: "0", net: "20000", fulfilled },
        adjustments: closed === "0" ? [] : [{ type: "closeRemaining", source: "rs1", net: closed, gross: closed, evidence: "约定关闭尾款" }] });
      const facts = invoiceFactsFromRows(s.data);
      const line = invoiceRequestRemainder(facts, "req_r1").lines[0];
      assert.deepEqual(line.sources[0].amountBalance, {
        fulfilled: { netAmount: fulfilled ?? "0", taxAmount: "0", grossAmount: fulfilled ?? "0" },
        closed: { netAmount: closed, taxAmount: "0", grossAmount: closed },
        remaining: { netAmount: remaining, taxAmount: "0", grossAmount: remaining },
      });
      assert.equal(line.remainingGrossAmount, remaining);
      assert.equal(line.amountDifferenceGross, difference);
      await s.ui.load();
      s.doc.querySelector("#invoice-list button").click();
      const source = s.doc.querySelector(".invoice-reconciliation-source");
      const row = s.doc.querySelector("#invoice-detail tbody tr");
      assert.equal(row.cells[1].textContent, "金额型");
      assert.doesNotMatch(source.textContent, /0 件/);
      const decimal = units => (Number(units) / 100).toFixed(2) + " CNY";
      assert.match(source.querySelector(".invoice-trace-list").textContent, /本次归属 净 200\.00 CNY \/ 税 0\.00 CNY \/ 总 200\.00 CNY/);
      assert.ok(metricValue(source, "明确兑现").endsWith(decimal(fulfilled ?? "0")));
      assert.ok(metricValue(source, "来源关闭").endsWith(decimal(closed)));
      assert.ok(metricValue(source, closed === "0" ? "当前可办" : "关闭后余量").endsWith(decimal(remaining)));
      assert.ok(row.cells[5].textContent.endsWith(decimal(difference)));
      if (closed !== "0") assert.match(source.textContent, /日期未记.*约定关闭尾款/);
      if (fulfilled) assert.match(source.textContent, /明确兑现 · 2026-01-05.*票面第 1 行.*按实票兑现/);
    } finally { s.dom.window.close(); }
  }
});

test("数量型关闭六件单列证据与 60 元分差，关闭后更正余量不能新增归属但可按指定数量关闭", async () => {
  const s = mount();
  try {
    terminatedRequest(s, { status: "confirmed", execution: { quantity: "4", net: "4000" },
      adjustments: [{ type: "closeRemaining", source: "rs1", quantity: "6", net: "6000", gross: "6000", evidence: "合同结项", date: "2026-02-04" }] });
    await s.ui.load();
    s.doc.querySelector("#invoice-list button").click();
    const detail = s.$("invoice-detail");
    assert.match(detail.textContent, /剩余 0；金额分差 60\.00 CNY/);
    assert.equal(metricValue(detail.querySelector(".invoice-reconciliation-line"), "已执行"), "4 件 · 净 40.00 CNY / 税 0.00 CNY / 总 40.00 CNY");
    assert.equal(metricValue(detail.querySelector(".invoice-reconciliation-line"), "来源关闭"), "6 件");
    assert.match(detail.textContent, /关闭来源剩余 · 2026-02-04 · 6 件 · 净 60\.00 CNY.*合同结项/);
    assert.doesNotMatch(detail.querySelector(".invoice-reconciliation-source").textContent, /关闭来源指定数量/);
    Object.assign(s.data.invoice_allocations[0].values, { quantity: "3", net_amount: "3000", gross_amount: "3000" });
    s.data.invoice_adjustments.push(record("fixbill", { type: "correctInvoice", actual_invoice: "ib", evidence: "更正本次归属", date: "2026-02-11" }));
    await s.ui.load();
    assert.match(detail.textContent, /剩余 1；金额分差 60\.00 CNY/);
    assert.match(metricValue(detail.querySelector(".invoice-reconciliation-line"), "行级剩余（含已关闭来源）"), /^1 件/);
    const source = detail.querySelector(".invoice-reconciliation-source");
    assert.equal(metricValue(source, "关闭后余量"), "1 件");
    assert.match(source.textContent, /来源已关闭，当前不可办理/);
    assert.match(s.$("invoice-action-source").options[1].textContent, /来源剩余已关闭/);
    pickOption(s, "invoice-action-source", /来源剩余已关闭/);
    s.set("invoice-action", "closeQuantity", "change");
    s.set("invoice-action-quantity", "1");
    s.set("invoice-action-evidence", "结束更正退回的一件");
    s.set("invoice-action-date", "2026-02-12");
    s.$("invoice-action-save").click();
    await s.flight;
    assert.deepEqual(s.errors, []);
    assert.equal(s.plans.length, 1);
    assert.deepEqual(s.plans[0].operations.filter(op => op.entity === "invoice_adjustments").map(op =>
      [op.values.type, op.values.request_source, op.values.quantity]), [["closeQuantity", "rs1", "1"]]);
    assert.match(source.textContent, /来源已关闭，当前不可办理新增归属。.*关闭来源指定数量/);
  } finally { s.dom.window.close(); }
});

test("数量型低于分单位价格依行级权威公式，同量来源换序不改变余额或分差", async () => {
  for (const reversed of [false, true]) {
    const s = mount();
    try {
      terminatedRequest(s, { status: "confirmed", execution: { quantity: "1", net: "1" } });
      splitSameNameSources(s);
      Object.assign(s.data.invoice_request_lines[0].values, { quantity: "2", unit_price: "0.005", net_amount: "1", gross_amount: "1" });
      Object.assign(s.data.invoice_request_sources[0].values, { quantity: "1", net_amount: "1", gross_amount: "1" });
      Object.assign(s.data.invoice_request_sources[1].values, { quantity: "1", net_amount: "0", gross_amount: "0" });
      Object.assign(s.data.invoice_allocations[0].values, { application_source: "rs2" });
      if (reversed) s.data.invoice_request_sources.reverse();
      await s.ui.load();
      s.doc.querySelector("#invoice-list button").click();
      const line = s.doc.querySelector(".invoice-reconciliation-line");
      assert.equal(metricValue(line, "当前可办"), "1 件 · 净 0.00 CNY / 税 0.00 CNY / 总 0.00 CNY");
      assert.equal(metricValue(line, "金额分差（计算金额−实际归属）"), "净 0.00 CNY / 税 0.00 CNY / 总 0.00 CNY");
      assert.equal(metricValue(s.doc.querySelector('[data-source-heading="rs_rs1"]').parentElement, "当前可办"), "1 件");
      assert.equal(metricValue(s.doc.querySelector('[data-source-heading="rs_rs2"]').parentElement, "已执行"), "1 件");
    } finally { s.dom.window.close(); }
  }
});

test("草稿、原请求待核验与读取失败保护追溯，失效按钮和待确认动作不能跳转", async () => {
  const s = mount();
  try {
    taxedTrace(s);
    const click = control => control.dispatchEvent(new s.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await s.ui.load();
    s.doc.querySelector("#invoice-list button").click();
    const original = traceLinks(s)[1];
    s.$("invoice-new").click();
    s.set("invoice-number", "未保存合成草稿");
    original.click();
    assert.equal(s.discard.origin, original);
    assert.equal(s.$("invoice-view").value, "requests");
    assert.equal(s.$("invoice-number").value, "未保存合成草稿");
    const delayed = s.discard.action;
    s.authority.pending = { requestId: "原请求", phase: "submitted" };
    s.ui.availability(false);
    assert.equal(original.disabled, true);
    click(original);
    assert.equal(await delayed(), false);
    assert.equal(s.authority.pending.requestId, "原请求");
    assert.equal(s.$("invoice-number").value, "未保存合成草稿");
    s.authority.pending = null;
    s.authority.pendingUnknown = true;
    s.ui.availability(false);
    assert.equal(original.disabled, true);
    click(original);
    assert.equal(s.$("invoice-view").value, "requests");
    s.authority.pendingUnknown = false;
    s.ui.availability(true);
    click(original);
    assert.equal(s.$("invoice-view").value, "requests");
    s.ui.availability(false);
    original.click();
    let afterConfirm;
    assert.equal(await s.discard.action(target => { afterConfirm = target; }), true);
    assert.equal(afterConfirm.dataset.allocationId, "ial_ab2");
    assert.equal(s.dirty, false);
    click(original);
    assert.equal(s.$("invoice-view").value, "actual");
    const back = [...s.doc.querySelectorAll("#invoice-detail button")].find(control => control.textContent === "返回原申请来源");
    s.failReads();
    const read = s.ui.load();
    assert.equal(back.disabled, true);
    click(back);
    assert.equal(s.$("invoice-view").value, "actual");
    await assert.rejects(read, /读取失败/);
    assert.equal(back.disabled, true);
    click(back);
    assert.equal(s.$("invoice-view").value, "actual");
    assert.equal(s.plans.length, 0);
  } finally { s.dom.window.close(); }
});

test("旧票面、回填及来源撤下，手填更正依据仍在，恢复后旧稿不能套新守卫", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  reversedInvoice(s);
  await s.ui.load();
  s.set("invoice-view", "actual", "change");
  s.doc.querySelector("#invoice-list button").click();
  const edit = [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "有依据更正");
  edit.click();
  s.set("invoice-evidence", "合成更正理由");
  assert.equal(s.$("invoice-number").value, "REV-TWO");
  s.host.options.versionError = "plugin_model_binding_stale";
  await assert.rejects(s.ui.load(), /plugin_model_binding_stale/);
  assert.equal(s.$("invoice-number").value, "");
  assert.doesNotMatch(s.$("invoicing").textContent, /REV-TWO|四件行|两件行/);
  assert.equal(s.$("invoice-evidence").value, "合成更正理由");
  assert.equal(s.dirty, true);
  assert.match(s.$("invoice-feedback").textContent, /修复/);
  s.host.options.versionError = null;
  s.data.actual_invoices[0].values.invoice_no = "NEW-TWO";
  await s.ui.load();
  assert.match(s.$("invoice-list").textContent, /NEW-TWO/);
  edit.click();
  s.$("invoice-save").click();
  assert.equal(s.$("invoice-evidence").value, "合成更正理由");
  assert.equal(s.$("invoice-save").disabled, true);
  assert.equal(s.plans.length, 0);
});

test("连续撤权和恢复再拒绝，保留改过的第二行及手工合并数量", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  reversedRequest(s);
  await s.ui.load();
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "继续编辑").click();
  const body = s.$("invoice-edit-lines");
  body.rows[1].querySelector("button").click();
  s.set("invoice-line-name", "手工改名");
  s.$("invoice-line-update").click();
  for (const quantity of ["3", "4"]) {
    s.set("invoice-line-name", "手填明细");
    s.set("invoice-line-unit", "件");
    s.set("invoice-line-quantity", quantity);
    s.$("invoice-line-add").click();
    body.rows[body.rows.length - 1].querySelector("input").checked = true;
  }
  for (const row of [...body.rows].slice(2)) row.querySelector("input").checked = true;
  s.$("invoice-lines-merge").click();
  assert.equal(body.rows.length, 3, s.$("invoice-feedback").textContent);
  for (const fail of [true, true, false, true]) {
    if (fail) {
      s.host.options.deny.add("invoice_requests");
      await assert.rejects(s.ui.load(), /合成撤权/);
    } else {
      s.host.options.deny.clear();
      await s.ui.load();
    }
    assert.match(body.textContent, /手工改名.*手填明细.*7\.000/);
    assert.doesNotMatch(body.textContent, /A行|B行|C-A|C-B/);
    assert.equal(s.$("invoice-save-draft").disabled, true);
  }
  assert.equal(s.plans.length, 0);
});

test("复核 失效的添加行回调不能带回旧申请行，也不能消费未加入的输入", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  reversedRequest(s);
  await s.ui.load();
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "继续编辑").click();
  s.set("invoice-line-name", "尚未加入的合成明细");
  s.set("invoice-line-unit", "件");
  s.set("invoice-line-quantity", "1.25");
  const add = s.$("invoice-line-add");
  s.host.options.deny.add("invoice_requests");
  await assert.rejects(s.ui.load(), /合成撤权/);
  const feedback = s.$("invoice-feedback").textContent;
  assert.equal(s.$("invoice-edit-lines").childElementCount, 0);
  add.click();
  add.onclick();
  assert.equal(s.$("invoice-edit-lines").childElementCount, 0);
  assert.equal(s.$("invoice-feedback").textContent, feedback);
  s.host.options.deny.clear();
  await s.ui.load();
  add.onclick();
  assert.equal(s.$("invoice-edit-lines").childElementCount, 0);
  assert.equal(s.$("invoice-line-name").value, "尚未加入的合成明细");
  assert.equal(s.$("invoice-line-quantity").value, "1.25");
  assert.equal(s.plans.length, 0);
});

for (const control of ["invoice-discard", "invoice-refresh"]) {
  test(`过期确认 ${control} 不能放弃开票手填行`, async t => {
    const s = mount();
    t.after(() => s.dom.window.close());
    reversedRequest(s);
    await s.ui.load();
    s.doc.querySelector("#invoice-list button").click();
    [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "继续编辑").click();
    s.set("invoice-line-name", "手工新行");
    s.$(control).click();
    const old = s.discard.action;
    s.host.options.deny.add("invoice_requests");
    await assert.rejects(s.ui.load(), /合成撤权/);
    s.host.options.deny.clear();
    await s.ui.load();
    assert.equal(await old(), false);
    assert.equal(s.$("invoice-line-name").value, "手工新行");
    assert.equal(s.dirty, true);
    s.$(control).click();
    assert.equal(await s.discard.action(), true);
    assert.equal(s.$("invoice-line-name").value, "");
    assert.equal(s.dirty, false);
    assert.equal(s.plans.length, 0);
  });
}

test("过期确认发起的开票刷新晚于撤权返回，不能清空手填行", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  await s.ui.load();
  s.$("invoice-new").click();
  s.set("invoice-line-name", "手工新行");
  s.$("invoice-refresh").click();
  const wait = Promise.withResolvers(), started = Promise.withResolvers();
  s.host.options.beforeVersions = () => { started.resolve(); return wait.promise; };
  const refreshing = s.discard.action();
  await started.promise;
  s.host.options.beforeVersions = null;
  s.host.options.deny.add("invoice_requests");
  await assert.rejects(s.ui.load(), /合成撤权/);
  s.host.options.deny.clear();
  wait.resolve();
  assert.equal(await refreshing, false);
  assert.equal(s.$("invoice-line-name").value, "手工新行");
  assert.equal(s.dirty, true);
  assert.equal(s.plans.length, 0);
});

async function deniedCorrection(t) {
  const s = mount();
  t.after(() => s.dom.window.close());
  reversedInvoice(s);
  s.data.actual_invoices[0].values.currency = "JPY";
  await s.ui.load();
  s.set("invoice-view", "actual", "change");
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "有依据更正").click();
  assert.equal(s.$("invoice-currency").value, "JPY");
  s.set("invoice-evidence", "手填更正依据");
  s.host.options.deny.add("actual_invoices");
  s.$("invoice-refresh").click();
  assert.equal(await s.discard.action(), false);
  assert.equal(s.$("invoice-number").value, "");
  assert.equal(s.$("invoice-evidence").value, "手填更正依据");
  assert.match(s.$("invoice-feedback").textContent, /合成撤权/);
  assert.equal(s.plans.length, 0);
  return s;
}

test("币种不能从失效旧票带入新票，人民币预览的 100 元为 10000 分", async t => {
  const s = await deniedCorrection(t);
  s.data.actual_invoices = [];
  s.data.actual_invoice_lines = [];
  s.host.options.deny.clear();
  s.$("invoice-refresh").click();
  assert.equal(await s.discard.action(), true);
  assert.equal(s.dirty, false);
  s.$("invoice-new").click();
  for (const [id, value] of [["number", "SYN-NEW"], ["date", "2026-01-02"], ["line-name", "手工明细"],
    ["line-quantity", "10"], ["line-net", "100"], ["line-tax-amount", "0"], ["line-gross", "100"]])
    s.set("invoice-" + id, value);
  s.$("invoice-line-add").click();
  s.$("invoice-save").click(); await s.flight;
  assert.equal(s.plans.length, 1);
  const ops = s.plans[0].operations;
  assert.deepEqual([ops.find(op => op.entity === "actual_invoices").values.currency,
    ops.find(op => op.entity === "actual_invoice_lines").values.net_amount], ["CNY", "10000"]);
});

test("币种和撤权提示随刷新确认恢复，放弃后不再声称保留草稿", async t => {
  const s = await deniedCorrection(t);
  const currency = s.$("invoice-currency").value;
  s.host.options.deny.clear();
  s.$("invoice-refresh").click();
  assert.equal(await s.discard.action(), true);
  assert.equal(s.$("invoice-evidence").value, "");
  assert.equal(s.$("invoice-new").disabled, false);
  assert.doesNotMatch(s.$("invoice-feedback").textContent, /已保留|不能保存/);
  assert.notEqual(currency, "JPY");
  assert.equal(s.plans.length, 0);
});

test("币种在未恢复时也撤下，主动放弃后仍可读到拒绝原因", async t => {
  const s = await deniedCorrection(t);
  s.$("invoice-discard").click();
  assert.equal(await s.discard.action(), true);
  assert.match(s.$("invoice-feedback").textContent, /合成撤权/);
  assert.doesNotMatch(s.$("invoice-feedback").textContent, /输入已保留/);
  assert.notEqual(s.$("invoice-currency").value, "JPY");
  assert.equal(s.plans.length, 0);
});

test("币种、红字申请与金额行的回填撤下，用户手选的税基保留", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  savedRequest(s, { amount: true });
  for (const r of [...s.data.invoice_requests, ...s.data.invoice_request_lines]) r.values.currency = "USD";
  await s.ui.load();
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "继续编辑").click();
  s.doc.querySelector("#invoice-edit-lines button").click();
  const choices = () => ["direction", "currency", "line-basis", "line-tax"].map(id => s.$("invoice-" + id).value);
  assert.deepEqual(choices(), ["red", "USD", "amount", "exclusive"]);
  s.set("invoice-line-tax", "inclusive", "change");
  s.host.options.deny.add("invoice_requests");
  await assert.rejects(s.ui.load(), /合成撤权/);
  assert.deepEqual(choices(), ["blue", "CNY", "quantity", "inclusive"]);
  assert.equal(s.plans.length, 0);
});

test("币种和归属类型不能沿用旧分配，手填更正依据保留", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  twoLineInvoice(s);
  s.data.actual_invoices[0].values.currency = "JPY";
  await s.ui.load();
  s.set("invoice-view", "actual", "change");
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "更正归属").click();
  s.set("invoice-allocation-evidence", "合成归属依据");
  assert.equal(s.$("invoice-owner-kind").value, "project");
  s.host.options.deny.add("actual_invoices");
  await assert.rejects(s.ui.load(), /合成撤权/);
  assert.equal(s.$("invoice-allocation-evidence").value, "合成归属依据");
  assert.equal(s.$("invoice-owner-kind").value, "requestSource");
  assert.notEqual(s.$("invoice-currency").value, "JPY");
  assert.equal(s.plans.length, 0);
});

test("币种和红冲选项由用户亲选时，反复拒读和重读仍保留供核对", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  await s.ui.load();
  s.set("invoice-view", "actual", "change");
  s.$("invoice-new").click();
  const selections = [["currency", "JPY"], ["direction", "red"], ["convention", "magnitude"], ["line-kind", "physicalReturn"]];
  for (const [id, value] of selections) s.set("invoice-" + id, value, "change");
  for (const [id, value] of [["name", "合成退回"], ["quantity", "2"], ["net", "99"], ["tax-amount", "0"], ["gross", "99"]])
    s.set("invoice-line-" + id, value);
  s.$("invoice-line-add").click();
  s.doc.querySelector("#invoice-edit-lines button").click();
  assert.equal(s.$("invoice-line-kind").value, "physicalReturn");
  s.host.options.deny.add("actual_invoices");
  for (let i = 0; i < 2; i++) await assert.rejects(s.ui.load(), /合成撤权/);
  s.host.options.deny.clear();
  await s.ui.load();
  for (const [id, value] of selections) assert.equal(s.$("invoice-" + id).value, value);
  assert.equal(s.$("invoice-save").disabled, true);
  assert.equal(s.plans.length, 0);
});

test("同值手选和宿主覆盖按最后一次操作区分，正常放弃仍沿用币种", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  reversedInvoice(s);
  s.data.actual_invoices[0].values.currency = "JPY";
  await s.ui.load();
  s.set("invoice-view", "actual", "change");
  s.$("invoice-new").click();
  s.set("invoice-currency", "JPY", "change");
  s.$("invoice-discard").click();
  assert.equal(await s.discard.action(), true);
  assert.equal(s.$("invoice-currency").value, "JPY");
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "有依据更正").click();
  s.host.options.deny.add("actual_invoices");
  await assert.rejects(s.ui.load(), /合成撤权/);
  assert.equal(s.$("invoice-currency").value, "CNY");
  assert.equal(s.plans.length, 0);
});

test("手选税基在新申请拆行、合并与重新选行后仍可核对", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  await s.ui.load();
  s.$("invoice-new").click();
  s.set("invoice-line-name", "合成申请");
  s.set("invoice-line-unit", "件");
  s.set("invoice-line-quantity", "5");
  s.set("invoice-line-tax", "inclusive", "change");
  s.$("invoice-line-add").click();
  s.set("invoice-line-quantity", "2");
  s.$("invoice-line-split").click();
  const body = s.$("invoice-edit-lines");
  assert.equal(body.rows.length, 2);
  for (const pick of body.querySelectorAll(".invoice-merge-pick")) pick.checked = true;
  s.$("invoice-lines-merge").click();
  assert.equal(body.rows.length, 1);
  body.querySelector("button").click();
  assert.equal(s.$("invoice-line-tax").value, "inclusive");
  s.host.options.deny.add("invoice_requests");
  await assert.rejects(s.ui.load(), /合成撤权/);
  assert.match(body.textContent, /合成申请.*5\.000/);
  assert.equal(s.$("invoice-line-tax").value, "inclusive");
  assert.equal(s.plans.length, 0);
});

test("开票撤下后同值的税率、单价和含税单价按预览字段逐行核对", async t => {
  const prepare = async () => {
    const s = mount();
    t.after(() => s.dom.window.close());
    await s.ui.load();
    s.$("invoice-new").click();
    s.set("invoice-number", "SYN-LABEL");
    s.set("invoice-date", "2026-01-03");
    for (const [name, entered] of [["甲行", "rate"], ["乙行", "price"], ["丙行", "inclusive"]]) {
      s.set("invoice-line-name", name);
      s.set("invoice-line-customer", "客户码-" + name);
      s.set("invoice-line-quantity", "2");
      s.set("invoice-line-unit", "个");
      for (const field of ["price", "inclusive", "rate"]) s.set("invoice-line-" + field, field === entered ? "0.13" : "");
      s.$("invoice-line-add").click();
    }
    return s;
  };
  const control = await prepare();
  control.$("invoice-save-draft").click();
  await control.flight;
  assert.equal(control.plans.length, 1, control.errors.join("、"));
  const preview = control.plans[0].operations.filter(op => op.entity === "invoice_request_lines");
  assert.deepEqual(preview.map(({ values: v }) => [v.tax_rate, v.unit_price, v.inclusive_unit_price]), [
    ["0.13", null, null], [null, "0.13", null], [null, null, "0.13"],
  ]);

  const s = await prepare();
  s.host.options.deny.add("invoice_requests");
  await assert.rejects(s.ui.load(), /合成撤权/);
  for (const restored of [false, true]) {
    if (restored) { s.host.options.deny.clear(); await s.ui.load(); }
    const rows = [...s.$("invoice-edit-lines").rows];
    assert.deepEqual(rows.map(row => row.cells[3].textContent), [
      "单价 未填 / 已确认含税单价 未填 / 税率 0.13",
      "单价 0.13 / 已确认含税单价 未填 / 税率 未填",
      "单价 未填 / 已确认含税单价 0.13 / 税率 未填",
    ]);
    assert.match(rows[0].cells[1].textContent, /名称 甲行.*客户物料代码 客户码-甲行/);
    assert.match(rows[0].cells[2].textContent, /数量 2.*单位 个/);
    assert.equal(s.$("invoice-save-draft").disabled, true);
    assert.equal(s.plans.length, 0);
  }
});

test("开票撤下后注明票面规格及三种金额，手填零不与留空混淆", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  await s.ui.load();
  s.set("invoice-view", "actual", "change");
  s.$("invoice-new").click();
  for (const [id, value] of [["name", "合成行"], ["spec", "合成规格"], ["quantity", "2"],
    ["price", ""], ["rate", "0"], ["net", "12"], ["tax-amount", "0"], ["gross", "12"]])
    s.set("invoice-line-" + id, value);
  s.$("invoice-line-add").click();
  s.host.options.deny.add("actual_invoices");
  await assert.rejects(s.ui.load(), /合成撤权/);
  const row = s.$("invoice-edit-lines").rows[0];
  assert.match(row.cells[1].textContent, /名称 合成行.*规格 合成规格/);
  assert.match(row.cells[3].textContent, /单价 未填.*税率 0/);
  assert.match(row.cells[4].textContent, /净额 12.*税额 0.*总额 12/);
  assert.equal(s.plans.length, 0);
});

test("重选实际票行只更新规格，原手填金额不会随格式化消失", async t => {
  const prepare = async currency => {
    const s = mount();
    t.after(() => s.dom.window.close());
    await s.ui.load();
    s.set("invoice-view", "actual", "change");
    s.$("invoice-new").click();
    s.set("invoice-currency", currency, "change");
    s.set("invoice-number", "SYN-" + currency);
    s.set("invoice-date", "2026-01-03");
    for (const [field, value] of [["name", "合成票面"], ["quantity", "2"], ["net", "12"], ["tax-amount", "0"], ["gross", "12"]])
      s.set("invoice-line-" + field, value);
    s.$("invoice-line-add").click();
    editRow(s, 0);
    assert.equal(s.$("invoice-line-net").value, currency === "CNY" ? "12.00" : "12");
    s.set("invoice-line-spec", "合成规格");
    s.$("invoice-line-update").click();
    return s;
  };
  const control = await prepare("CNY");
  control.$("invoice-save").click(); await control.flight;
  const line = control.plans[0].operations.find(op => op.entity === "actual_invoice_lines").values;
  assert.deepEqual([line.net_amount, line.tax_amount, line.gross_amount], ["1200", "0", "1200"]);
  for (const currency of ["CNY", "JPY"]) {
    const s = await prepare(currency);
    editRow(s, 0);
    s.set("invoice-line-spec", "还没更新");
    s.host.options.deny.add("actual_invoices");
    await assert.rejects(s.ui.load(), /合成撤权/);
    for (const restored of [false, true]) {
      if (restored) { s.host.options.deny.clear(); await s.ui.load(); }
      const row = s.$("invoice-edit-lines").rows[0];
      assert.equal(row.cells[4].textContent, "净额 12 / 税额 0 / 总额 12");
      assert.match(row.cells[1].textContent, /规格 合成规格/);
      assert.equal(s.$("invoice-line-spec").value, "还没更新");
      assert.equal(s.$("invoice-line-tax-amount").value, "0");
      assert.equal(s.plans.length, 0);
    }
  }
});

test("重选申请类型时，数量型行不继承另一行的隐藏手填金额", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  await s.ui.load();
  s.$("invoice-new").click();
  s.set("invoice-direction", "red", "change");
  s.set("invoice-line-basis", "amount", "change");
  s.set("invoice-line-name", "金额甲行");
  s.set("invoice-line-unit", "件");
  s.set("invoice-line-net", "12");
  s.set("invoice-line-tax-amount", "0");
  s.set("invoice-line-gross", "12");
  s.$("invoice-line-add").click();
  s.set("invoice-line-basis", "quantity", "change");
  s.set("invoice-line-name", "数量乙行");
  s.set("invoice-line-quantity", "2");
  s.set("invoice-line-price", "10");
  s.set("invoice-line-rate", "0");
  s.$("invoice-line-add").click();
  const rows = s.$("invoice-edit-lines").rows;
  assert.match(rows[1].cells[4].textContent, /20\.00/);
  s.host.options.deny.add("invoice_requests");
  await assert.rejects(s.ui.load(), /合成撤权/);
  assert.equal(rows[0].cells[4].textContent, "净额 12 / 税额 0 / 总额 12");
  assert.equal(rows[1].cells[4].textContent, "");
  assert.match(rows[1].textContent, /数量乙行.*数量 2.*单价 10.*税率 0/);
  assert.equal(s.$("invoice-line-net").value, "");
  assert.equal(s.plans.length, 0);
});

test("重选宿主草稿同值行，只能保留本行已更新或待更新的字段", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  reversedRequest(s);
  await s.ui.load();
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "继续编辑").click();
  editRow(s, 0);
  s.set("invoice-line-quantity", "8");
  s.$("invoice-line-update").click();
  editRow(s, 1);
  assert.equal(s.$("invoice-line-quantity").value, "8");
  s.set("invoice-line-name", "SYN-B");
  s.$("invoice-line-update").click();
  s.set("invoice-line-customer", "未更新客户码");
  s.host.options.deny.add("invoice_requests");
  await assert.rejects(s.ui.load(), /合成撤权/);
  for (const restored of [false, true]) {
    if (restored) { s.host.options.deny.clear(); await s.ui.load(); }
    const rows = s.$("invoice-edit-lines").rows;
    assert.match(rows[0].textContent, /数量 8/);
    assert.match(rows[1].textContent, /名称 SYN-B/);
    assert.doesNotMatch(rows[1].textContent, /数量|客户码|C-B/);
    assert.equal(s.$("invoice-line-quantity").value, "");
    assert.equal(s.$("invoice-line-customer").value, "未更新客户码");
    assert.equal(s.plans.length, 0);
  }
});

test("重选物料自动回填同值名称、单位和客户码时，以最后一次操作为准", async t => {
  for (const manual of [true, false]) {
    const s = mount();
    t.after(() => s.dom.window.close());
    codeCatalog(s);
    await s.ui.load();
    s.$("invoice-new").click();
    s.set("invoice-agreement", "a1", "change");
    const type = () => {
      s.set("invoice-line-name", "物料甲");
      s.set("invoice-line-unit", "件");
      s.set("invoice-line-customer", "A1-M1");
    };
    if (!manual) type();
    s.set("invoice-line-material", "m1", "change");
    if (manual) type();
    s.set("invoice-line-quantity", "3");
    s.$("invoice-line-add").click();
    s.host.options.deny.add("materials");
    await assert.rejects(s.ui.load(), /合成撤权/);
    const row = s.$("invoice-edit-lines").rows[0];
    assert.match(row.textContent, /数量 3/);
    if (manual) assert.match(row.textContent, /名称 物料甲.*客户物料代码 A1-M1.*单位 件/);
    else assert.doesNotMatch(row.textContent, /物料甲|单位 件|A1-M1/);
    for (const [field, value] of [["name", "物料甲"], ["unit", "件"], ["customer", "A1-M1"]])
      assert.equal(s.$("invoice-line-" + field).value, manual ? value : "");
    assert.equal(s.plans.length, 0);
  }
});

test("实票原行和本次手填金额同值时，切换后不把原票金额带进核对表", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  reversedInvoice(s);
  await s.ui.load();
  s.set("invoice-view", "actual", "change");
  s.doc.querySelector("#invoice-list button").click();
  [...s.doc.querySelectorAll("#invoice-detail button")].find(b => b.textContent === "有依据更正").click();
  editRow(s, 0);
  s.set("invoice-line-net", "40.00");
  s.set("invoice-line-tax-amount", "0.00");
  s.set("invoice-line-gross", "40.00");
  s.$("invoice-line-update").click();
  editRow(s, 1);
  assert.equal(s.$("invoice-line-net").value, "40.00");
  s.set("invoice-line-spec", "只更新规格");
  s.$("invoice-line-update").click();
  s.host.options.deny.add("actual_invoices");
  await assert.rejects(s.ui.load(), /合成撤权/);
  const rows = s.$("invoice-edit-lines").rows;
  assert.equal(rows[0].cells[4].textContent, "净额 40.00 / 税额 0.00 / 总额 40.00");
  assert.match(rows[1].textContent, /只更新规格/);
  assert.equal(rows[1].cells[4].textContent, "");
  for (const id of ["net", "tax-amount", "gross"]) assert.equal(s.$("invoice-line-" + id).value, "");
  assert.equal(s.plans.length, 0);
});

test("合并自动映射和手填同值行后拆分，保留手填客户码和单位，原物料名称不恢复", async t => {
  const s = mount();
  t.after(() => s.dom.window.close());
  codeCatalog(s);
  await s.ui.load();
  s.$("invoice-new").click();
  s.set("invoice-agreement", "a1", "change");
  s.set("invoice-line-material", "m1", "change");
  s.set("invoice-line-quantity", "2");
  s.$("invoice-line-add").click();
  s.set("invoice-line-customer", "A1-M1");
  s.set("invoice-line-unit", "件");
  s.set("invoice-line-quantity", "3");
  s.$("invoice-line-add").click();
  const body = s.$("invoice-edit-lines");
  for (const pick of body.querySelectorAll(".invoice-merge-pick")) pick.checked = true;
  s.$("invoice-lines-merge").click();
  assert.equal(body.rows.length, 1, s.$("invoice-feedback").textContent);
  s.set("invoice-line-quantity", "1");
  s.$("invoice-line-split").click();
  assert.equal(body.rows.length, 2, s.$("invoice-feedback").textContent);
  editRow(s, 1);
  s.host.options.deny.add("invoice_requests");
  await assert.rejects(s.ui.load(), /合成撤权/);
  assert.doesNotMatch(body.textContent, /物料甲/);
  assert.deepEqual([...body.rows].map(row => row.cells[1].textContent), ["客户物料代码 A1-M1", "客户物料代码 A1-M1"]);
  assert.deepEqual([...body.rows].map(row => row.cells[2].textContent), ["数量 1.000 / 单位 件", "数量 4.000 / 单位 件"]);
  assert.equal(s.plans.length, 0);
});
