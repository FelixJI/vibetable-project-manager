import test from "node:test";
import assert from "node:assert/strict";
import { invoiceSourceSelection, invoiceEntities, invoiceReadEntities, invoiceIds as id, invoiceFactsFromRows, saveInvoiceRequest, assignInvoiceRequestSources, saveActualInvoice, attributeInvoice, amendInvoiceAllocation, correctInvoice, editInvoiceRequest, confirmInvoiceRequest, invoiceTransaction, appliedInvoiceSelection, requestAction } from "../plugin/src/invoice-writes.ts";

const row=(id,values)=> ({id,digest:"guard-"+id,values});
test("申请来源按真实关系区分计划、列批、通知与票面行，错误引用应在形成预览前拦截", () => {
  const data = {
    invoice_plan_items: [row("pi", { plan_version: "pv", obligation: "o" })],
    invoice_request_lines: [row("r", { request: "a" })],
    actual_invoice_lines: [row("l", { invoice: "i" })],
    delivery_documents: [row("d", { phase: "delivery_confirmed" })],
    delivery_lines: [row("dl", { document: "d" })],
  };
  const select = (kind, key) => invoiceSourceSelection(data, kind, key);
  assert.deepEqual(select("planItem", "pi"), { source: { kind: "planItem", planVersionId: "plv_pv", planItemId: "pli_pi" },
    planVersionId: "plv_pv", planItemId: "pli_pi", obligationId: "obl_o" });
  assert.deepEqual(select("columnBatch", "b").source, { kind: "columnBatch", columnBatchId: "col_b" });
  assert.deepEqual(select("application", id.requestLine("r")).source, { kind: "application", documentId: "app_a", lineId: "ln_rl_r" });
  assert.deepEqual(select("invoice", id.actualLine("l")).source, { kind: "invoice", documentId: "inv_i", lineId: "ln_al_l" });
  assert.throws(() => select("application", id.actualLine("l")), /身份类型/);
  assert.throws(() => select("instructionLine", "dl"), /单据类型不一致/);
  assert.throws(() => select("invoice", id.actualLine("gone")), /不存在/);
  assert.throws(() => select("constructor", "a"), /来源类型/);
});

function fixture(){return {...Object.fromEntries(invoiceReadEntities.map(e=>[e,[]])),projects:[row("p1",{code:"P"})],agreements:[row("a1",{code:"A",currency:"CNY"})],packages:[row("k1",{project:"p1"}),row("k2",{project:"p1"})],package_agreement_bindings:[row("b1",{package:"k1",agreement:"a1"}),row("b2",{package:"k2",agreement:"a1"})],materials:[row("m1",{name:"物料",unit:"件"})],obligations:[row("o1",{package:"k1",material:"m1",unit:"件",quantity:"10"}),row("o2",{package:"k2",material:"m1",unit:"件",quantity:"10"})]};}
const requestLine=(extra={})=>({id:id.requestLine("new"),order:1,basis:"quantity",quantity:"10",expectedNetAmount:"10000",expectedTaxAmount:"0",expectedGrossAmount:"10000",currency:"CNY",materialId:id.material("m1"),customerMaterialCode:"C-A",materialName:"物料",materialUnit:"件",priceSnapshot:{taxBasis:"exclusive",unitPrice:"10",inclusiveUnitPrice:null,taxRate:"0"},...extra});
const request=(extra={})=>({id:"req_new",direction:"blue",requestNo:"REQ",date:"2026-01-01",currency:"CNY",agreementId:id.agreement("a1"),status:"confirmed",lines:[requestLine()],...extra});
const actual=(extra={})=>({id:id.invoice("new"),direction:"blue",invoiceNo:"B1",invoiceCode:null,date:"2026-01-02",currency:"CNY",signConvention:"signed",lines:[{id:id.actualLine("new"),order:1,faceName:"票面物料",faceSpec:null,faceUnit:"件",materialId:null,redKind:null,quantity:"10",unitPrice:null,taxRate:null,netAmount:"10000",taxAmount:"-0",grossAmount:"10000"}],...extra});

/** 仅检验计划序列化往返；不是宿主/原生规则实现或验收替身。 */
function apply(data,write){const next=structuredClone(data),newIds={};let n=Object.values(data).flat().length;for(const op of write.plan.operations)if(op.kind==="create")(newIds[op.entity]??={})[op.tempId]="record_"+(++n);const decode=value=>value&&typeof value==="object"&&!Array.isArray(value)&&"tempId"in value?newIds[value.entity][value.tempId]:value;for(const op of write.plan.operations){if(op.kind==="create")next[op.entity].push(row(newIds[op.entity][op.tempId],Object.fromEntries(Object.entries(op.values).map(([k,v])=>[k,decode(v)]))));if(op.kind==="update"){const item=next[op.entity].find(row=>row.id===op.recordId);assert.equal(op.expectedDigest,item.digest);Object.assign(item.values,Object.fromEntries(Object.entries(op.values).map(([k,v])=>[k,decode(v)])));}if(op.kind==="delete")next[op.entity]=next[op.entity].filter(row=>row.id!==op.recordId);}return{data:next,receipt:{status:"applied",newIds}};}

test("申请新来源拒绝交付和指令草稿，写入时再次检查阶段，历史关联仍可回读", () => {
  const data = fixture();
  const header = row("d", { phase: "delivery_confirmed" });
  data.delivery_documents.push(header);
  data.delivery_lines.push(row("l", { document: "d" }));
  const selected = invoiceSourceSelection(data, "delivery", "l");
  const input = request();
  const allocations = [{ requestId: input.id, lineId: input.lines[0].id, shares: [{ id: "rs_s", ...selected, quantity: "10" }] }];
  const write = saveInvoiceRequest(data, invoiceFactsFromRows(data), input, allocations);
  const saved = apply(data, write).data;
  header.values.phase = "delivery_draft";
  assert.throws(() => invoiceSourceSelection(data, "delivery", "l"), /已确认交付/);
  assert.throws(() => saveInvoiceRequest(data, invoiceFactsFromRows(data), input, allocations), /已确认交付/);
  saved.delivery_documents[0].values.phase = "delivery_draft";
  assert.equal(invoiceFactsFromRows(saved).requestSources[0].source.kind, "delivery");
  header.values.phase = "instruction_draft";
  assert.throws(() => invoiceSourceSelection(data, "instructionLine", "l"), /已下达/);
  for (const phase of ["delivery_invalid", "instruction_future"]) {
    header.values.phase = phase;
    assert.throws(() => invoiceFactsFromRows(data), { code: "delivery_phase" });
    assert.throws(() => invoiceSourceSelection(data, "delivery", "l"), { code: "delivery_phase" });
  }
});

test("原票头行一次事务，raw负零/未映射/无代码往返；新身份只从回执取",()=>{
  const data=fixture(),facts=invoiceFactsFromRows(data),write=saveActualInvoice(data,facts,actual());
  assert.equal(write.plan.operations.length,2);assert.equal(write.plan.operations[0].entity,"actual_invoices");
  assert.equal(write.plan.operations[0].values.invoice_code,"");assert.deepEqual(write.plan.operations[1].values.invoice,{entity:"actual_invoices",tempId:write.plan.operations[0].tempId});
  const saved=apply(data,write),read=invoiceFactsFromRows(saved.data);assert.equal(read.invoiceLines[0].taxAmount,"-0");assert.equal(read.invoiceLines[0].materialId,null);assert.equal(read.invoices[0].invoiceCode,null);
  assert.equal(read.allocations.length,0);assert.equal(read.requests.length,0);assert.equal(appliedInvoiceSelection(write,saved.receipt),saved.data.actual_invoices[0].id);
  assert.throws(()=>appliedInvoiceSelection(write,{status:"applied",newIds:{}}),/不要重提/);
});

test("申请头/行/跨包件来源一笔保存，快照来自真实义务与绑定，份额不再计价",()=>{
  const data=fixture(),facts=invoiceFactsFromRows(data),input=request();
  const write=saveInvoiceRequest(data,facts,input,[{requestId:input.id,lineId:input.lines[0].id,shares:[{id:"rs_one",source:{kind:"obligation",obligationId:id.obligation("o1")},quantity:"2"},{id:"rs_two",source:{kind:"obligation",obligationId:id.obligation("o2")},quantity:"8"}]}]);
  const sources=write.plan.operations.filter(op=>op.entity==="invoice_request_sources");assert.deepEqual(sources.map(op=>[op.values.package,op.values.project,op.values.agreement,op.values.net_amount]),[["k1","p1","a1","2000"],["k2","p1","a1","8000"]]);
  assert.equal(write.plan.operations.filter(op=>op.entity==="invoice_request_lines").length,1);
  const saved=apply(data,write);assert.equal(invoiceFactsFromRows(saved.data).requestSources.length,2);assert.equal(facts.requests.length,0);
});

test("一条列批申请来源只接受同包件义务，多条来源可独立跨包件", () => {
  const data = fixture();
  data.column_batches = [row("c1", { package: "k1" }), row("c2", { package: "k2" })];
  const facts = invoiceFactsFromRows(data), input = request();
  const batch = (idValue, batchId, obligationId, quantity) => ({
    id: idValue, source: { kind: "columnBatch", columnBatchId: id.batch(batchId) }, obligationId, quantity,
  });
  const shares = [batch("rs_one", "c1", id.obligation("o2"), "2"), batch("rs_two", "c2", null, "8")];
  const sourceInput = { requestId: input.id, lineId: input.lines[0].id, shares };
  assert.throws(() => saveInvoiceRequest(data, facts, input, [sourceInput]), { code: "request_source_package_mismatch" });

  const saved = apply(data, saveInvoiceRequest(data, facts, input)).data;
  const persisted = invoiceFactsFromRows(saved);
  const requestId = persisted.requests[0].id, lineId = persisted.requestLines[0].id;
  const assign = () => assignInvoiceRequestSources(saved, persisted, requestId, [{ requestId, lineId, shares }]);
  assert.throws(assign, { code: "request_source_package_mismatch" });
  shares[0] = batch("rs_one", "c1", id.obligation("o1"), "2");
  const sourceOps = assign().plan.operations.filter(op => op.entity === "invoice_request_sources");
  assert.deepEqual(sourceOps.map(({ values }) => [values.column_batch, values.obligation, values.package, values.gross_amount]), [
    ["c1", "o1", "k1", "2000"], ["c2", null, "k2", "8000"],
  ]);
});

test("红票可先登记，归属只能沿原蓝已知项目和包件，重绑包件后保留原蓝快照", () => {
  let data = fixture(), facts = invoiceFactsFromRows(data);
  data.projects.push(row("p2", { code: "另一项目" }));
  data.column_batches = [row("c2", { package: "k2" })];
  data = apply(data, saveActualInvoice(data, facts, actual())).data;
  facts = invoiceFactsFromRows(data);
  const blue = facts.invoices[0];
  const obligation = { kind: "obligation", obligationId: id.obligation("o1") };
  data = apply(data, attributeInvoice(data, facts, {
    invoiceId: blue.id, lineId: blue.lineIds[0],
    shares: [{ id: "ial_blue", owner: obligation, quantity: "10" }],
  })).data;
  facts = invoiceFactsFromRows(data);
  data.packages[0].values.project = "p2";
  const face = actual().lines[0];
  const red = actual({
    id: id.invoice("red"), invoiceNo: "R1", direction: "red", originalInvoiceId: blue.id,
    lines: [{ ...face, id: id.actualLine("red"), redKind: "physicalReturn", quantity: "-2", netAmount: "-2000", grossAmount: "-2000" }],
  });
  const raw = apply(data, saveActualInvoice(data, facts, red)).data;
  facts = invoiceFactsFromRows(raw);
  const redId = facts.invoices.find(invoice => invoice.direction === "red").id;
  const redLineId = facts.invoices.find(invoice => invoice.id === redId).lineIds[0];
  const anchor = facts.allocations[0];
  assert.equal(facts.allocations.length, 1);

  const share = owner => ({ id: "ial_red", owner, quantity: "-2", originalBlueAllocationId: anchor.id });
  const attribute = owner => attributeInvoice(raw, facts, {
    invoiceId: redId, lineId: redLineId, shares: [share(owner)],
  });
  const otherProject = { kind: "project", projectId: id.project("p2") };
  assert.throws(() => attribute(otherProject), { code: "red_anchor_dimension_mismatch" });
  assert.throws(() => attribute({ kind: "columnBatch", columnBatchId: id.batch("c2") }), { code: "red_anchor_dimension_mismatch" });
  for (const owner of [obligation, { kind: "project", projectId: id.project("p1") }]) {
    const write = attribute(owner);
    const op = write.plan.operations.find(op => op.entity === "invoice_allocations");
    assert.deepEqual([op.values.project, op.values.package, op.values.agreement, op.values.obligation], ["p1", "k1", "a1", "o1"]);
  }
  const attributed = apply(raw, attribute(obligation)).data;
  const stored = invoiceFactsFromRows(attributed);
  const allocation = stored.allocations.find(allocation => allocation.invoiceId === redId);
  assert.throws(() => amendInvoiceAllocation(attributed, stored, {
    id: "evt_change", allocationId: allocation.id, replacement: share(otherProject), evidence: "核对错误项目",
  }), { code: "red_anchor_dimension_mismatch" });
});

test("关闭或作废红申请后更正原蓝归属，旧申请保存历史，新申请取得当前原蓝范围", () => {
  let data = fixture();
  data.projects.push(row("p2", {code: "P2"}));
  data.packages[1].values.project = "p2";
  const owner = obligation => ({kind: "obligation", obligationId: id.obligation(obligation)});
  data = apply(data, saveActualInvoice(data, invoiceFactsFromRows(data), actual())).data;
  let facts = invoiceFactsFromRows(data);
  data = apply(data, attributeInvoice(data, facts, {
    invoiceId: facts.invoices[0].id, lineId: facts.invoiceLines[0].id,
    shares: [{id: "ial_blue", owner: owner("o1"), quantity: "10"}],
  })).data;
  facts = invoiceFactsFromRows(data);
  const allocationId = facts.allocations[0].id;
  const createRequest = (rows, state, extra = {}) => {
    const input = request({direction: "red", ...extra});
    return saveInvoiceRequest(rows, state, input, [{
      requestId: input.id, lineId: input.lines[0].id, shares: [{id: "rs_new", blueAllocationId: allocationId, quantity: "10"}],
    }]);
  };
  const amend = (rows, state) => amendInvoiceAllocation(rows, state, {
    id: "evt_change_scope", allocationId, replacement: {owner: owner("o2"), quantity: "10"}, evidence: "原蓝项目复核",
  });
  data = apply(data, createRequest(data, facts)).data;
  facts = invoiceFactsFromRows(data);
  const originalRequest = facts.requests[0], frozen = facts.requestSources[0];
  assert.throws(() => amend(data, facts), {code: "red_request_anchor_scope_in_use", message: /关闭该来源剩余范围/});

  for (const type of ["closeRemaining", "closeRequest", "cancelRequest"]) {
    const target = type === "closeRemaining" ? frozen.id : originalRequest.id;
    const closedData = apply(data, requestAction(data, facts, type, target, "终止原申请范围", "2026-01-03")).data;
    const closedFacts = invoiceFactsFromRows(closedData);
    const write = amend(closedData, closedFacts);
    assert.equal(write.plan.operations.some(op => op.entity === "invoice_request_sources" || op.entity === "invoice_requests"), false);
    const updated = apply(closedData, write).data;
    const updatedFacts = invoiceFactsFromRows(updated);
    assert.deepEqual(updatedFacts.requestSources[0], frozen);
    assert.deepEqual(updatedFacts.adjustments.slice(0, -1), closedFacts.adjustments);
    assert.equal(updatedFacts.allocations[0].id, allocationId);

    const latest = createRequest(updated, updatedFacts, {id: "req_fresh", requestNo: "REQ-AFTER", lines: [requestLine({id: id.requestLine("fresh")})]});
    const sourceOp = latest.plan.operations.find(op => op.entity === "invoice_request_sources");
    assert.deepEqual([sourceOp.values.project, sourceOp.values.package, sourceOp.values.obligation], ["p2", "k2", "o2"]);
  }
});

test("红申请旧表单在原蓝已知与未知范围切换后必须重新读取", () => {
  for (const startsKnown of [false, true]) {
    let data = fixture();
    const project = {kind: "project", projectId: id.project("p1")};
    const obligation = {kind: "obligation", obligationId: id.obligation("o1")};
    data = apply(data, saveActualInvoice(data, invoiceFactsFromRows(data), actual())).data;
    let facts = invoiceFactsFromRows(data);
    data = apply(data, attributeInvoice(data, facts, {
      invoiceId: facts.invoices[0].id, lineId: facts.invoiceLines[0].id,
      shares: [{id: "ial_blue", owner: startsKnown ? obligation : project, quantity: "10"}],
    })).data;
    facts = invoiceFactsFromRows(data);
    const anchor = data.invoice_allocations[0], allocationId = facts.allocations[0].id;
    const prepare = (rows, loaded) => {
      const input = request({direction: "red"});
      return saveInvoiceRequest(rows, loaded, input, [{
        requestId: input.id, lineId: input.lines[0].id,
        shares: [{id: "rs_new", blueAllocationId: allocationId, quantity: "10"}],
      }]);
    };
    const changed = apply(data, amendInvoiceAllocation(data, facts, {
      id: "evt_change", allocationId, evidence: "复核原蓝范围",
      replacement: {owner: startsKnown ? project : obligation, quantity: "10"},
    })).data;
    changed.invoice_allocations[0].digest = "after-correction";
    const stale = prepare(data, facts);

    assert.deepEqual(stale.plan.operations.filter(op => op.entity === "invoice_allocations"), [{
      kind: "update", entity: "invoice_allocations", recordId: anchor.id,
      expectedDigest: anchor.digest, values: {owner_kind: anchor.values.owner_kind},
    }]);
    assert.throws(() => apply(changed, stale), {actual: anchor.digest, expected: "after-correction"});
    assert.deepEqual(changed.invoice_request_sources, []);
    const fresh = apply(changed, prepare(changed, invoiceFactsFromRows(changed))).data;
    assert.equal(fresh.invoice_request_sources[0].values.package, startsKnown ? null : "k1");
    assert.equal(fresh.invoice_request_sources[0].values.obligation, startsKnown ? null : "o1");
    assert.deepEqual(fresh.invoice_allocations, changed.invoice_allocations);
  }
});

test("红申请确认必须给每一行提供原蓝来源，金额数量全零也不能空确认", () => {
  const data = fixture(), facts = invoiceFactsFromRows(data);
  const rejectMissing = {code: "red_request_source_required"};
  for (const line of [
    requestLine(),
    requestLine({expectedNetAmount: "0", expectedTaxAmount: "0", expectedGrossAmount: "0", priceSnapshot: {...requestLine().priceSnapshot, unitPrice: "0"}}),
    requestLine({basis: "amount", quantity: "0", expectedNetAmount: "0", expectedTaxAmount: "0", expectedGrossAmount: "0"}),
  ]) {
    assert.throws(() => saveInvoiceRequest(data, facts, request({direction: "red", lines: [line]})), rejectMissing);
  }
  const blue = saveInvoiceRequest(data, facts, request());
  assert.equal(blue.plan.operations.find(op => op.entity === "invoice_requests").values.status, "confirmed");
  assert.equal(blue.plan.operations.some(op => op.entity === "invoice_request_sources"), false);
  const raw = actual({direction: "red", invoiceNo: "RED-RAW", signConvention: "magnitude"});
  const saved = apply(data, saveActualInvoice(data, facts, raw));
  const readback = invoiceFactsFromRows(saved.data);
  assert.equal(readback.invoices[0].originalInvoiceId, null);
  assert.equal(readback.allocations.length, 0);
  assert.equal(readback.invoiceLines[0].grossAmount, "10000");
});

test("红草稿可保存，确认及更新草稿需要来源；同笔覆盖保留原头行与剩余容量", () => {
  let data = fixture();
  ({data} = apply(data, saveActualInvoice(data, invoiceFactsFromRows(data), actual())));
  const beforeAnchor = invoiceFactsFromRows(data);
  ({data} = apply(data, attributeInvoice(data, beforeAnchor, {
    invoiceId: beforeAnchor.invoices[0].id, lineId: beforeAnchor.invoiceLines[0].id,
    shares: [{id: "ial_blue", owner: {kind: "project", projectId: id.project("p1")}, quantity: "10"}],
  })));
  const draftLine = requestLine({quantity: "2", expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null});
  ({data} = apply(data, saveInvoiceRequest(data, invoiceFactsFromRows(data), request({direction: "red", status: "draft", lines: [draftLine]}))));
  const facts = invoiceFactsFromRows(data), [draft] = facts.requests, [line] = facts.requestLines;
  assert.equal(draft.status, "draft");
  assert.equal(line.expectedNetAmount, null);
  assert.equal(facts.requestSources.length, 0);
  const amounts = {netAmount: "2000", taxAmount: "0", grossAmount: "2000"};
  const confirm = {id: "evt_confirm", requestId: draft.id, evidence: "本次确认依据", lineAmounts: [{lineId: line.id, ...amounts}]};
  const confirmedLine = {...line, expectedNetAmount: amounts.netAmount, expectedTaxAmount: amounts.taxAmount, expectedGrossAmount: amounts.grossAmount};
  const edit = {...draft, status: "confirmed", lines: [confirmedLine]};
  assert.throws(() => confirmInvoiceRequest(data, facts, confirm), {code: "red_request_source_required"});
  assert.throws(() => editInvoiceRequest(data, facts, edit, [], confirm.evidence), {code: "red_request_source_required"});

  const newLine = {...confirmedLine, id: id.requestLine("second"), order: 2};
  const red = request({direction: "red", lines: [{...confirmedLine, id: id.requestLine("first")}, newLine]});
  const source = (requestId, lineId, suffix) => ({
    requestId, lineId, shares: [{id: "rs_" + suffix, blueAllocationId: facts.allocations[0].id, quantity: "2"}],
  });
  assert.throws(
    () => saveInvoiceRequest(data, facts, red, [source(red.id, red.lines[0].id, "first")]),
    {code: "red_request_source_required", message: /第 2 行/},
  );
  const withSources = saveInvoiceRequest(data, facts, red, red.lines.map((l, i) => source(red.id, l.id, String(i))));
  assert.equal(withSources.plan.operations.filter(op => op.entity === "invoice_request_sources").length, 2);
  const anchor = data.invoice_allocations[0];
  const readGuard = {kind: "update", entity: "invoice_allocations", recordId: anchor.id, expectedDigest: anchor.digest, values: {owner_kind: anchor.values.owner_kind}};
  assert.deepEqual(withSources.plan.operations.filter(op => op.entity === "invoice_allocations"), [readGuard]);

  const write = editInvoiceRequest(data, facts, edit, [source(draft.id, line.id, "confirmed")], confirm.evidence);
  assert.deepEqual(write.plan.operations.filter(op => op.entity === "invoice_allocations"), [readGuard]);
  const saved = apply(data, write), next = invoiceFactsFromRows(saved.data);
  assert.equal(next.requests[0].id, draft.id);
  assert.equal(next.requests[0].status, "confirmed");
  assert.equal(next.requestLines[0].id, line.id);
  assert.equal(next.requestSources[0].originalBlueAllocationId, facts.allocations[0].id);
  assert.throws(
    () => invoiceTransaction(saved.data, next, {...next, requestSources: []}, {entity: "invoice_requests", id: draft.id}),
    {code: "red_request_source_required"},
  );
  const excess = request({direction: "red", lines: [requestLine()]});
  assert.throws(() => saveInvoiceRequest(saved.data, next, excess, [{
    requestId: excess.id, lineId: excess.lines[0].id,
    shares: [{id: "rs_excess", blueAllocationId: facts.allocations[0].id, quantity: "10"}],
  }]), {code: "red_budget_exceeded"});
});

test("金额红申请满额归属与兑现同次计划，没有伪造更正事件；更正另用真实依据与旧canonical",()=>{
  let data=fixture(),facts=invoiceFactsFromRows(data);
  ({data}=apply(data,saveActualInvoice(data,facts,actual({id:id.invoice("blue")}))));facts=invoiceFactsFromRows(data);
  ({data}=apply(data,attributeInvoice(data,facts,{invoiceId:facts.invoices[0].id,lineId:facts.invoiceLines[0].id,shares:[{id:"ial_blue",owner:{kind:"project",projectId:id.project("p1")},quantity:"10"}]})));facts=invoiceFactsFromRows(data);
  const blue=facts.invoices[0],anchor=facts.allocations[0];const input=request({direction:"red",lines:[requestLine({basis:"amount",quantity:"0"})]});
  ({data}=apply(data,saveInvoiceRequest(data,facts,input,[{requestId:input.id,lineId:input.lines[0].id,shares:[{id:"rs_red",blueAllocationId:anchor.id,weight:1}]}])));facts=invoiceFactsFromRows(data);
  assert.equal(facts.requestSources[0].projectId,anchor.projectId,"红申请继承锚点历史快照");
  ({data}=apply(data,saveActualInvoice(data,facts,actual({id:id.invoice("red"),direction:"red",invoiceNo:"R1",originalInvoiceId:blue.id,signConvention:"magnitude",lines:[{...actual().lines[0],id:id.actualLine("red"),redKind:"priceDiscount",quantity:"4",taxAmount:"0"}]}))));facts=invoiceFactsFromRows(data);
  const red=facts.invoices.find(i=>i.direction==="red"),source=facts.requestSources[0],requestFact=facts.requests[0];
  const write=attributeInvoice(data,facts,{invoiceId:red.id,lineId:red.lineIds[0],shares:[{id:"ial_red",owner:{kind:"requestSource",requestId:requestFact.id,requestSourceId:source.id},originalBlueAllocationId:anchor.id,netAmount:"-10000",taxAmount:"0",grossAmount:"-10000"}],fulfillments:[{id:"evt_fulfill",requestSourceId:source.id,allocationId:"ial_red",netAmount:"10000",taxAmount:"0",grossAmount:"10000",evidence:"实际折让兑现"}]});
  assert.equal(write.plan.operations.filter(op=>op.entity==="invoice_allocations").length,1);assert.deepEqual(write.plan.operations.filter(op=>op.entity==="invoice_adjustments").map(op=>op.values.type),["fulfillAmount"]);
  const final=apply(data,write);assert.equal(invoiceFactsFromRows(final.data).allocations.length,2);
  assert.equal(invoiceFactsFromRows(final.data).allocations[1].projectId,anchor.projectId,"红实际抵消同一历史项目");
  const correction=correctInvoice(data,facts,{id:"evt_correction",invoiceId:red.id,invoiceNo:"R1-FIX",evidence:"原件复核票号更正",lines:facts.invoiceLines.filter(l=>l.invoiceId===red.id)});
  const head=correction.plan.operations.find(op=>op.entity==="actual_invoices");assert.equal(head.kind,"update");assert.equal(head.recordId,data.actual_invoices.find(r=>r.values.direction==="red").id);assert.equal(head.expectedDigest,"guard-"+head.recordId);assert.equal(typeof head.values.latest_evidence,"object");
});

test("已保存草稿沿用头行canonical，确认快照与依据同事务，用户扩展不进入payload",()=>{
  let data=fixture();const draft=request({status:"draft",lines:[requestLine({expectedNetAmount:null,expectedTaxAmount:null,expectedGrossAmount:null})]});
  ({data}=apply(data,saveInvoiceRequest(data,invoiceFactsFromRows(data),draft)));data.invoice_request_lines[0].values.user_note="扩展原文";
  const facts=invoiceFactsFromRows(data),saved=facts.requests[0],line=facts.requestLines[0];
  const write=editInvoiceRequest(data,facts,{...request(),id:saved.id,lines:[{...line,expectedNetAmount:"10000",expectedTaxAmount:"0",expectedGrossAmount:"10000"}]},[],"客户确认价格");
  assert.equal(write.plan.operations.some(op=>op.kind==="delete"),false);assert.equal(write.plan.operations.some(op=>op.kind==="create"&&op.entity==="invoice_request_lines"),false);
  assert.equal(write.plan.operations.find(op=>op.entity==="invoice_request_lines").values.user_note,undefined);
  const final=apply(data,write);assert.equal(final.data.invoice_request_lines[0].values.user_note,"扩展原文");assert.equal(invoiceFactsFromRows(final.data).requests[0].status,"confirmed");
  const invalid=structuredClone(final.data);invalid.invoice_request_lines[0].values.basis="arbitrary";assert.throws(()=>invoiceFactsFromRows(invalid),/枚举无效/);
});

test("更正归属只更新旧canonical，沿用历史快照，真实依据同事务且扩展不重建",()=>{
  let data=fixture();({data}=apply(data,saveActualInvoice(data,invoiceFactsFromRows(data),actual())));let facts=invoiceFactsFromRows(data);
  ({data}=apply(data,attributeInvoice(data,facts,{invoiceId:facts.invoices[0].id,lineId:facts.invoiceLines[0].id,shares:[{id:"ial_old",owner:{kind:"obligation",obligationId:id.obligation("o1")},quantity:"6"}]})));facts=invoiceFactsFromRows(data);
  data.projects.push(row("p2",{code:"P2"}));data.packages[0].values.project="p2";data.invoice_allocations[0].values.user_note="原生扩展";
  const allocation=facts.allocations[0];const write=amendInvoiceAllocation(data,facts,{id:"evt_amend",allocationId:allocation.id,replacement:{owner:allocation.owner,quantity:"5"},evidence:"分配数量更正"});
  const update=write.plan.operations.find(op=>op.entity==="invoice_allocations");assert.equal(update.kind,"update");assert.equal(update.recordId,data.invoice_allocations[0].id);assert.equal(update.values.project,"p1");assert.equal(update.values.user_note,undefined);
  assert.equal(write.plan.operations.some(op=>op.kind==="delete"),false);assert.equal(write.plan.operations.find(op=>op.entity==="invoice_adjustments").values.type,"correctInvoice");
  assert.equal(apply(data,write).data.invoice_allocations[0].values.user_note,"原生扩展");
});

test("已确认未分配通知可显式后补来源，只创建来源且不改冻结头行，重复不重建",()=>{
  let data=fixture();({data}=apply(data,saveInvoiceRequest(data,invoiceFactsFromRows(data),request())));const facts=invoiceFactsFromRows(data),req=facts.requests[0],line=facts.requestLines[0];
  const input={requestId:req.id,lineId:line.id,shares:[{id:"rs_later",source:{kind:"obligation",obligationId:id.obligation("o1")},quantity:"10"}]};
  const write=assignInvoiceRequestSources(data,facts,req.id,[input]);assert.deepEqual(write.plan.operations.filter(op=>invoiceEntities.includes(op.entity)).map(op=>op.entity),["invoice_request_sources"]);assert.equal(write.plan.operations.find(op=>op.entity==="packages").expectedDigest,"guard-k1");assert.equal(write.plan.operations.find(op=>op.entity==="package_agreement_bindings").expectedDigest,"guard-b1");
  const final=apply(data,write);assert.throws(()=>assignInvoiceRequestSources(final.data,invoiceFactsFromRows(final.data),req.id,[input]),{code:"request_source_exists"});
});
