import test from "node:test";
import assert from "node:assert/strict";
import { assertInvoiceConservation, assertInvoiceRecovery, invoiceRecoveryIntent, assertQualificationPreserved, assertQualificationRecovery, orderedFaceLines, faceLineByOrder } from "./invoice-flow.mjs";

test("invoice readback keeps signed/magnitude red effects and all three face amounts exact", () => {
  const line = { quantity: "10.000", net_amount: "9999", tax_amount: "1300", gross_amount: "11299", red_kind: null };
  const allocations = [{ quantity: "4", net_amount: "4000", tax_amount: "520", gross_amount: "4520" }, { quantity: "6", net_amount: "5999", tax_amount: "780", gross_amount: "6779" }];
  assert.doesNotThrow(() => assertInvoiceConservation(line, allocations));
  for (const key of ["quantity", "net_amount", "tax_amount", "gross_amount"]) {
    const broken = structuredClone(allocations); broken[0][key] = "0";
    assert.throws(() => assertInvoiceConservation(line, broken), assert.AssertionError, key);
  }
  const red = allocations.map(row => Object.fromEntries(Object.entries(row).map(([key,value]) => [key,"-"+value])));
  assert.doesNotThrow(() => assertInvoiceConservation(line, red, "red", "magnitude"));
  assert.doesNotThrow(() => assertInvoiceConservation({ ...line, quantity: "-10", net_amount: "-9999", tax_amount: "-1300", gross_amount: "-11299" }, red, "red", "signed"));
  assert.throws(() => assertInvoiceConservation(line, allocations, "red", "magnitude"));
  assert.doesNotThrow(() => assertInvoiceConservation({ ...line, red_kind: "priceDiscount" }, red.map(row => ({ ...row, quantity: "0" })), "red", "magnitude"));
  assert.throws(() => assertInvoiceConservation({ ...line, red_kind: "priceDiscount" }, red, "red", "magnitude"));
});

function recoveryFixture(phase="invoice-hot") {
  const entities=["projects","agreements","actual_invoices","actual_invoice_lines","invoice_allocations","invoice_adjustments"];
  const bindings=Object.fromEntries(entities.map(entity=>[entity,{tableId:"table_"+entity,fields:{}}]));
  const snapshot=Object.fromEntries(entities.map(entity=>[entity,[]]));snapshot.projects=[{id:"project",name:"Keep"}];snapshot.agreements=[{id:"agreement",currency:"CNY"}];
  const seen={project:"project",agreement:"agreement",unknown:"invoice"};
  const preview={newIds:{actual_invoices:{head:"invoice"},actual_invoice_lines:{line:"line"},invoice_allocations:{allocation:"allocation"},invoice_adjustments:{event:"event"}},effects:[]};
  const triples=phase==="invoice-hot"?[["actual_invoices","invoice","insert"],["actual_invoice_lines","line","insert"]]:phase==="invoice-allocation-hot"?[["invoice_allocations","allocation","insert"]]:[["actual_invoices","invoice","update"],["invoice_adjustments","event","insert"]];
  if(phase!=="invoice-hot"){
    const registration=recoveryFixture();snapshot.actual_invoices=registration.actual.actual_invoices;snapshot.actual_invoice_lines=registration.actual.actual_invoice_lines;
  }
  preview.effects=triples.map(([entity,recordId,operation])=>({tableId:bindings[entity].tableId,recordId,operation}));
  const intent=invoiceRecoveryIntent(phase,snapshot,seen,preview,bindings),seed={runId:"owned",workspaceId:"uuid",startedAtUtc:"hot",pid:10,bindings:structuredClone(bindings),pendingRequestId:"original",snapshot,intent};
  const actual=structuredClone(snapshot);for(const row of intent.rows){actual[row.entity]=actual[row.entity].filter(item=>item.id!==row.id);actual[row.entity].push(structuredClone(row.values));}
  const proof={requestId:"original",workspaceId:"uuid",status:"applied",receipt:{status:"applied",changeSetId:"one-change",rows:preview.effects}};
  const owner={runId:"owned",startedAtUtc:"cold",pid:11};
  return {seed,proof,actual,bindings,owner,preview,seen};
}
const recover = fixture => assertInvoiceRecovery(fixture.seed,fixture.proof,fixture.actual,fixture.bindings,fixture.owner,"uuid");
test("cold registration rejects a wrong saved face even when the receipt IDs are correct",()=>{
  const good=recoveryFixture();assert.doesNotThrow(()=>recover(good));
  const bad=structuredClone(good);Object.assign(bad.actual.actual_invoice_lines[0],{quantity:"99",net_amount:"999900",gross_amount:"999900"});assert.throws(()=>recover(bad),/Unexpected recovery value/);
  for(const fault of ["request","workspace","process","missing","duplicate","unrelated","bindings","empty receipt","extra receipt","wrong operation"]){
    const f=structuredClone(good);
    if(fault==="request")f.proof.requestId="replay";if(fault==="workspace")f.proof.workspaceId="wrong";if(fault==="process")f.owner.startedAtUtc="hot";
    if(fault==="missing")f.actual.actual_invoices=[];if(fault==="duplicate")f.actual.actual_invoices.push(f.actual.actual_invoices[0]);if(fault==="unrelated")f.actual.projects[0].name="changed";
    if(fault==="bindings")f.bindings.actual_invoices.tableId="replacement";if(fault==="empty receipt")f.proof.receipt.rows=[];
    if(fault==="extra receipt")f.proof.receipt.rows.push({tableId:"table_projects",recordId:"other",operation:"update"});if(fault==="wrong operation")f.proof.receipt.rows[0].operation="update";
    assert.throws(()=>recover(f),assert.AssertionError,fault);
  }
  assert.doesNotThrow(()=>recover({...good,owner:{...good.owner,pid:10}}),"A reused PID with a distinct verified start is another Host");
});
test("cold allocation rejects conserved amounts attributed to the wrong project",()=>{
  const good=recoveryFixture("invoice-allocation-hot");assert.doesNotThrow(()=>recover(good));
  const bad=structuredClone(good);bad.actual.invoice_allocations[0].project="wrong-project";
  assert.doesNotThrow(()=>assertInvoiceConservation(bad.actual.actual_invoice_lines[0],bad.actual.invoice_allocations));
  assert.throws(()=>recover(bad),/project/);
  const wrong=structuredClone(good.preview);wrong.effects.push({tableId:"table_projects",recordId:"wrong-project",operation:"update"});
  assert.throws(()=>invoiceRecoveryIntent("invoice-allocation-hot",good.seed.snapshot,good.seen,wrong,good.bindings),/exceeds the explicit business intention/);
});
test("cold correction permits only the intended date/evidence changes on the same original invoice",()=>{
  const good=recoveryFixture("invoice-correction-hot");assert.doesNotThrow(()=>recover(good));
  for(const field of ["invoice_no","invoice_code","agreement"]){const bad=structuredClone(good);bad.actual.actual_invoices[0][field]="changed";assert.throws(()=>recover(bad),assert.AssertionError,field);}
  const bad=structuredClone(good);bad.actual.actual_invoice_lines[0].face_name="unexpected rewrite";assert.throws(()=>recover(bad),/unrelated facts/);
});
test("all 33 legacy tables keep original rows, raw null/text, canonical schema and user extensions while new business rows are allowed",()=>{
  const before=Object.fromEntries(Array.from({length:33},(_,i)=>[i===0?"delivery_lines":i===1?"projects":"old_table_"+i,{fields:[{identity:{fieldId:"field_"+i,physicalName:"physical_"+i},displayName:i===1?"用户改名":"Old"}],rows:[]} ]));
  before.delivery_lines.rows=[{id:"old-null",cells:{physical_0:{present:true,value:null}}},{id:"old-text",cells:{physical_0:{present:true,value:"10"}}}];
  before.projects.rows=[{id:"old-project",cells:{physical_1:{present:true,value:"用户扩展原值必须保留"}}}];
  const added=structuredClone(before);added.delivery_lines.rows.push({id:"new-business",cells:{physical_0:{present:true,value:"0"}}});assert.doesNotThrow(()=>assertQualificationPreserved(before,added));
  const bindings=Object.fromEntries(Object.keys(before).map(entity=>[entity,{tableId:"table_"+entity}])),proof={receipt:{rows:[]}};assert.throws(()=>assertQualificationRecovery(before,added,proof,bindings),/outside the recovered receipt/);
  proof.receipt.rows.push({tableId:"table_delivery_lines",recordId:"new-business",operation:"insert"});assert.doesNotThrow(()=>assertQualificationRecovery(before,added,proof,bindings));
  for(const fault of ["deleted delivery","null to zero","user extension","canonical schema","missing table"]){const bad=structuredClone(added);
    if(fault==="deleted delivery")bad.delivery_lines.rows.shift();if(fault==="null to zero")bad.delivery_lines.rows[0].cells.physical_0.value="0";if(fault==="user extension")bad.projects.rows[0].cells.physical_1.value="overwritten";if(fault==="canonical schema")bad.projects.fields[0].identity.fieldId="replacement";if(fault==="missing table")delete bad.old_table_32;
    assert.throws(()=>assertQualificationPreserved(before,bad),assert.AssertionError,fault);
  }
});

test("allocation identity resolves the exact persisted face line by order, never the record iteration order", () => {
  // 复现 QA6-TWO-6：权威记录倒序返回（order 2 的 4 件行在前，order 1 的 2 件行在后）。
  const records = [
    { id: "ln_40", invoice: "inv", order: 2, quantity: "4.000", face_unit: "件" },
    { id: "ln_20", invoice: "inv", order: 1, quantity: "2.000", face_unit: "件" },
  ];
  const ordered = orderedFaceLines(records);
  assert.deepEqual(ordered.map(line => line.id), ["ln_20", "ln_40"], "Detail order must follow the persisted order");
  assert.equal(faceLineByOrder(ordered, 1).id, "ln_20");
  assert.equal(faceLineByOrder(ordered, 2).id, "ln_40");
  assert.throws(() => faceLineByOrder(ordered, 3), /One face line with persistent order 3/);
  assert.throws(() => faceLineByOrder([...ordered, { id: "ln_dup", invoice: "inv", order: 1, quantity: "9.000", face_unit: "件" }], 1), /One face line with persistent order 1/);
});

test("the formal precision fixture needs explicit inclusive evidence and preserves the source amounts", async () => {
  const { computeLineAmounts } = await import("../../plugin/src/domain/money.ts");
  const { parseDecimal, toScaled } = await import("../../plugin/src/domain/decimal.ts");
  const { buildInvoiceNoticeDataset } = await import("../../plugin/src/domain/invoice-notice.ts");
  const input={quantity:"10",unitPrice:"10.2215",taxRate:"0.13",currency:"CNY",taxBasis:"exclusive"};
  const amounts=computeLineAmounts(input,Object.fromEntries(["quantity","unitPrice","taxRate"].map(key=>[key,toScaled(parseDecimal(input[key],{maxScale:{quantity:3,unitPrice:4,taxRate:6}[key]}))])));
  const row={...input,id:"ln_qa6",order:1,materialName:"合成配件",customerMaterialCode:"QA6-A",unit:"件",netAmount:amounts.net.toString(),taxAmount:amounts.tax.toString(),grossAmount:amounts.gross.toString(),inclusiveUnitPrice:null};
  const missing=buildInvoiceNoticeDataset([row]);assert.equal(missing.draft,true);assert.ok(missing.rows[0].issues.some(issue=>issue.code==="inclusive_price_unproven"));
  const ready=buildInvoiceNoticeDataset([{...row,inclusiveUnitPrice:"11.551"}]);assert.equal(ready.draft,false);assert.equal(ready.taxBasis,"inclusive");assert.equal(ready.rows[0].spec,"QA6-A");assert.deepEqual(ready.totals,{netAmount:"10222",taxAmount:"1329",grossAmount:"11551"});assert.equal(row.unitPrice,"10.2215");
});
