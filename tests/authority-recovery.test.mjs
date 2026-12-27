import test from "node:test";
import assert from "node:assert/strict";
import { confirmStandardTermsPlan } from "../plugin/src/domain/terms.ts";
import { recordMilestone } from "../plugin/src/followup-writes.ts";
import { withPlatformSdk } from "./helpers/platform-sdk.mjs";
import { managerHost, managerTransport } from "./helpers/manager-host.mjs";

const [{ transaction }, { Authority }, { createSurfaceClient }, { catalogPlan }, { checkFreezeWorkspace }] = await withPlatformSdk(() => Promise.all([
  import("../plugin/src/delivery-writes.ts"), import("../plugin/src/authority.ts"), import("@vibetable/plugin-sdk"), import("../plugin/src/catalog.ts"),
  import("../plugin/src/reports/freeze-capacity.ts"),
]));
const plan = () => catalogPlan("projects", { code: "SYN-019", name: "合成项目" });
const denied = { code: "plugin_storage_failed", message: "合成恢复标识写入中断" };
const submits = host => host.calls.filter(call => call.method === "transaction.submit").length;

// 每次打开都使用新的 SDK 客户端。只有合成宿主能跨会话保留事务状态和恢复标识。
async function open(t, host, respond = host.respond) {
  const token = "synthetic-recovery";
  const api = createSurfaceClient(token, managerTransport(token, respond));
  t.after(() => api.dispose());
  const authority = new Authority(api);
  await authority.initialize();
  return authority;
}

test("取消凭据重试写回后不重新启用已被模型拒读撤下的预览", async t => {
  const host = managerHost({submit:"cancelled"});
  let refused = false;
  const session = await open(t, host, message => refused && message.method === "model.read"
    ? {error:{code:"plugin_read_denied",message:"映射不可读"}} : host.respond(message));
  await session.configureRules();
  const original = await session.prepare(plan());
  host.hooks.setDenied = marker => marker.phase === "prepared" ? denied : null;
  await assert.rejects(session.submit(), {evidence:"not-committed"});
  assert.equal(session.cancelled, true);
  refused = true;
  await assert.rejects(session.readModel(), /映射不可读/);
  refused = false;
  host.hooks.setDenied = null;
  await session.readModel();
  await session.configureRules();
  assert.equal((await session.recover()).requestId, original.requestId);
  assert.equal(session.preview, null);
  assert.equal(session.canDiscard, true);
  await assert.rejects(session.refreshPrepared(), /原预览.*失效/);
  await assert.rejects(session.submit(), /没有本次可提交预览/);
  assert.equal(submits(host), 1);
  assert.equal(host.calls.filter(call => call.method === "transaction.preview").length, 1);
  await session.discardUnsubmitted();
  assert.equal(host.getPending(), null);
  await session.prepare(plan());
  assert.equal(session.catalogPreviewBlocked, false);
});

test("冷重开核对建档原守卫和引用，缺失或并发修改时不提交，不生成替代计划", async t => {
  const host = managerHost();
  const row = {id:"p1", values:{code:"SYN-A", name:"原项目", customer:"customer"}};
  host.rows.set("projects", [row]);
  const first = await open(t, host);
  await first.configureRules();
  host.rows.set("parties", [{id:"customer", values:{code:"SYN-C"}}]);
  const original = await first.prepare(catalogPlan("projects", {...row.values, name:"新名称"},
    {...row, digest:"opaque-p1-r1"}));
  assert.equal(first.preview, original);
  host.rows.delete("parties");
  first.api.dispose();
  const cold = await open(t, host);
  await cold.configureRules();
  await assert.rejects(cold.refreshPrepared(), /关联资料已不可用/);
  assert.equal(cold.canDiscard, true);
  assert.equal(cold.preview, null);
  host.rows.set("parties", [{id:"customer", values:{code:"SYN-C"}}]);
  host.bump("projects");
  await assert.rejects(cold.refreshPrepared(), /原记录已变化或不存在/);
  await assert.rejects(cold.submit(), /没有本次可提交预览/);
  assert.equal(submits(host), 0);
  assert.equal(host.calls.filter(call => call.method === "transaction.preview").length, 1);
  assert.deepEqual(host.getPending(), {requestId:original.requestId,phase:"prepared"});
  host.markApplied();
  assert.equal((await cold.recover()).status, "applied");
  assert.equal(host.getPending(), null);
});

async function projectWithFormerCustomer(t, {replace=false, submit="unknown", legacy=false} = {}) {
  const relatedUpdates = [["parties","old"]];
  if (replace) relatedUpdates.push(["parties","new"]);
  const host = managerHost({relatedUpdates, submit, saved:legacy ? {requestId:"original-request",phase:"prepared"} : null});
  const row = {id:"project", digest:"opaque-project-r1", values:{code:"SYN-P", name:"合成项目", customer:"old"}};
  host.rows.set("projects", [row]);
  host.rows.set("parties", ["old","new"].map(id => ({id,values:{code:id,name:"合成主体"}})));
  const input = catalogPlan("projects", {...row.values, customer:replace ? "new" : null}, row);
  if (legacy) host.respond({method:"transaction.preview", params:{plan:input}});
  else {
    const session = await open(t, host);
    await session.configureRules();
    await session.prepare(input);
    session.api.dispose();
  }
  return {host, relatedUpdates, input};
}

const refreshCalls = host => host.calls.filter(m => m.method === "transaction.preview" && m.params.refresh);
for (const changed of ["清空后旧客户变化", "换客户后旧客户删除", "旧客户表拒读", "原绑定变化"]) {
  test("F6 显式操作未保留旧关联时仍核对反向更新：" + changed, async t => {
    const {host} = await projectWithFormerCustomer(t, {replace:changed.includes("换客户")});
    if (changed.includes("删除")) host.rows.get("parties").shift();
    if (changed.includes("变化") && changed.includes("客户")) host.bump("parties");
    if (changed === "原绑定变化") host.model().bindings.parties.fields.name = "different_field";
    const cold = await open(t, host, message => changed.includes("拒读") && message.method === "data.query" && message.params.collection === "tbl_parties"
      ? {error:{code:"plugin_read_denied", message:"不允许核对旧关联行"}} : host.respond(message));
    await cold.configureRules();
    await assert.rejects(cold.refreshPrepared(), /核对未通过|绑定.*变化|不可用/);
    assert.equal(refreshCalls(host).length, 0);
    assert.equal(cold.canDiscard, true);
    await assert.rejects(cold.submit(), /没有本次可提交预览/);
    assert.equal(submits(host), 0);
    host.markApplied();
    assert.equal((await cold.recover()).status, "applied");
    assert.equal(host.getPending(), null);
  });
}

for (const change of ["移除守卫","新增关联","换行","改绑定","丢回应"]) {
  test("F6 刷新请求期间" + change + "不能在下一次核验或重开后重新确认", async t => {
    const {host, relatedUpdates} = await projectWithFormerCustomer(t);
    const cold = await open(t, host, message => {
      if (message.method !== "transaction.preview" || !message.params.refresh) return host.respond(message);
      if (change === "移除守卫") relatedUpdates.length = 0;
      if (change === "新增关联") relatedUpdates.push(["parties","new"]);
      if (change === "换行") relatedUpdates[0][1] = "new";
      if (change === "改绑定") host.model().bindings.parties.fields.name = "different_field";
      if (change === "丢回应") host.bump("parties");
      const reply = host.respond(message);
      return change === "丢回应" ? {error:{code:"plugin_timeout",message:"合成丢失刷新回应"}} : reply;
    });
    await cold.configureRules();
    await assert.rejects(cold.refreshPrepared());
    assert.equal(cold.preview, null);
    assert.equal(cold.canDiscard, true);
    await assert.rejects(cold.refreshPrepared());
    cold.api.dispose();
    const again = await open(t, host);
    await again.configureRules();
    await assert.rejects(again.refreshPrepared());
    assert.equal(again.canDiscard, true);
    await assert.rejects(again.submit(), /没有本次可提交预览/);
    assert.equal(refreshCalls(host).length, 1);
    assert.equal(submits(host), 0);
    await again.discardUnsubmitted();
    assert.equal(host.getPending(), null);
  });
}

for (const failure of ["发送前","收到后"]) test("F6 旧版标识在刷新" + failure + "写入技术版本失败", async t => {
  const {host} = await projectWithFormerCustomer(t, {legacy:true});
  const session = await open(t, host);
  await session.configureRules();
  host.hooks.setDenied = () => refreshCalls(host).length === (failure === "发送前" ? 0 : 1) ? denied : null;
  await assert.rejects(session.refreshPrepared(), /恢复|版本|标识/);
  assert.equal(session.preview, null);
  assert.equal(session.canDiscard, true);
  assert.equal(refreshCalls(host).length, failure === "发送前" ? 0 : 1);
  host.hooks.setDenied = null;
  const cold = await open(t, host);
  await cold.configureRules();
  if (failure === "收到后") await assert.rejects(cold.refreshPrepared());
  else assert.equal((await cold.refreshPrepared()).status, "prepared");
  assert.equal(refreshCalls(host).length, 1);
  await cold.discardUnsubmitted();
  assert.equal(host.getPending(), null);
  assert.equal(submits(host), 0);
});

test("F6 旧版恢复重读未变，取消后与重开仍按已核对的预览版本办理", async t => {
  const {host, input} = await projectWithFormerCustomer(t, {legacy:true, submit:"cancelled"});
  const first = await open(t, host);
  await first.configureRules();
  const original = await first.recover();
  const accepted = await first.refreshPrepared();
  assert.equal(accepted.requestId, original.requestId);
  assert.deepEqual(accepted.plan, input);
  assert.equal(accepted.previewRevision, original.previewRevision+1);
  assert.deepEqual(host.getPending(), {requestId:original.requestId, phase:"prepared", previewRevision:accepted.previewRevision});
  assert.equal(await first.submit(), null);
  assert.equal(host.getPending().previewRevision, accepted.previewRevision);
  const cold = await open(t, host);
  await cold.configureRules();
  assert.equal((await cold.refreshPrepared()).previewRevision, accepted.previewRevision+1);
  assert.equal(submits(host), 1);
  await cold.discardUnsubmitted();
});

test("F6 已核实新版后不接受过期状态，原 ID 仍可核验结果", async t => {
  const {host} = await projectWithFormerCustomer(t);
  const first = await open(t, host);
  await first.configureRules();
  const old = await first.recover();
  await first.refreshPrepared();
  const cold = await open(t, host, message => {
    const reply = host.respond(message);
    return message.method === "transaction.status" && reply.result?.status === "prepared" ? {result:old} : reply;
  });
  await cold.configureRules();
  await assert.rejects(cold.refreshPrepared());
  assert.equal(refreshCalls(host).length, 1);
  assert.equal(cold.canDiscard, true);
  host.markApplied();
  assert.equal((await cold.recover()).status, "applied");
  assert.equal(host.getPending(), null);
  assert.equal(submits(host), 0);
});

test("F6 旧标识首次核验后不能倒退到更早的预览，未知结果只查询原 ID", async t => {
  const {host,input} = await projectWithFormerCustomer(t, {legacy:true});
  const old = host.respond({method:"transaction.status",params:{}}).result;
  host.respond({method:"transaction.preview",params:{plan:input,requestId:old.requestId,refresh:true}});
  let stale = false;
  const session = await open(t, host, message => {
    const reply = host.respond(message);
    return stale && message.method === "transaction.status" && reply.result?.status === "prepared" ? {result:old} : reply;
  });
  await session.configureRules();
  assert.equal((await session.recover()).previewRevision, old.previewRevision+1);
  stale = true;
  await assert.rejects(session.refreshPrepared(), /预览版本/);
  assert.equal(refreshCalls(host).length, 1);
  assert.equal(session.canDiscard, true);
  host.markUnknown();
  assert.equal((await session.recover()).status, "unknown");
  assert.equal(session.canDiscard, false);
  assert.deepEqual(host.getPending(), {requestId:old.requestId, phase:"submitted"});
  await assert.rejects(session.discardUnsubmitted());
  host.markApplied();
  assert.equal((await session.recover()).status, "applied");
  assert.equal(submits(host), 0);
  assert.equal(host.getPending(), null);
});

test("F6 原生取消写回失败后出现新守卫，仍可证明未提交并放弃，不能恢复确认", async t => {
  const {host, input} = await projectWithFormerCustomer(t, {submit:"cancelled"});
  const session = await open(t, host);
  await session.configureRules();
  const original = await session.refreshPrepared();
  host.hooks.setDenied = marker => marker.phase === "prepared" ? denied : null;
  await assert.rejects(session.submit(), {evidence:"not-committed"});
  host.hooks.setDenied = null;
  host.bump("parties");
  host.respond({method:"transaction.preview",params:{requestId:original.requestId,plan:input,refresh:true}});
  await assert.rejects(session.recover(), /已变化/);
  assert.equal(session.preview, null);
  assert.equal(session.canDiscard, true);
  assert.equal(host.getPending().previewRevision, original.previewRevision);
  const cold = await open(t, host);
  await cold.configureRules();
  await assert.rejects(cold.refreshPrepared(), /预览版本/);
  await assert.rejects(cold.submit(), /没有本次可提交预览/);
  assert.equal(submits(host), 1);
  await cold.discardUnsubmitted();
  assert.equal(host.getPending(), null);
});

for (const fault of ["守卫缺失","绑定未知","计划来源丢失"]) test("F6 原请求" + fault + "不能以空结果放行", async t => {
  const {host} = await projectWithFormerCustomer(t);
  const cold = await open(t, host, message => {
    const reply = host.respond(message);
    if (message.method !== "transaction.status") return reply;
    const original = structuredClone(reply.result);
    if (fault === "守卫缺失") delete original.effects.at(-1).expectedDigest;
    if (fault === "绑定未知") original.effects.at(-1).tableId = "unbound";
    if (fault === "计划来源丢失") original.plan = {operations:[]};
    return {result: original};
  });
  await cold.configureRules();
  await assert.rejects(cold.refreshPrepared(), /预览版本|原请求/);
  assert.equal(refreshCalls(host).length, 0);
  assert.equal(submits(host), 0);
  assert.equal(cold.canDiscard, true);
  await cold.discardUnsubmitted();
});


test("建档预览失败仍保住原请求，缺少依据不能发送提交或自动刷新", async t => {
  const host = managerHost();
  host.rows.set("projects", [{id:"p",values:{name:"只有名称，未核实编号"}}]);
  const session = await open(t, host);
  await session.configureRules();
  await assert.rejects(session.prepare(catalogPlan("packages", {code:"SYN-A",project:"p"})), /编号.*核验保存结果/);
  assert.equal(session.preview, null);
  assert.equal(session.canDiscard, true);
  assert.equal((await session.recover()).requestId, host.getPending().requestId);
  await assert.rejects(session.submit(), /没有本次可提交预览/);
  assert.equal(submits(host), 0);
  assert.equal(refreshCalls(host).length, 0);
});

for (const failure of ["计划替换","写入范围不符","绑定被换"]) test("宿主预览" + failure + "不使用旧表单或裸 ID 替代", async t => {
  const host = managerHost();
  const session = await open(t, host, message => {
    const response = host.respond(message);
    if (message.method !== "transaction.preview") return response;
    const result = structuredClone(response.result);
    if (failure === "计划替换") result.plan.operations[0].values.code = "NEW";
    if (failure === "写入范围不符") result.effects[0].tableId = "tbl_packages";
    if (failure === "绑定被换") result.model.bindings.projects.fields.code = "new-field";
    return {result};
  });
  await session.configureRules();
  await assert.rejects(session.prepare(plan()), /核对|核验/);
  assert.equal(session.preview, null);
  assert.equal(session.canDiscard, true);
  await assert.rejects(session.submit());
  assert.equal(submits(host), 0);
});

for (const fault of ["原行变化","关联改名","拒读"]) test("确认前" + fault + "不得沿用旧内容，原请求仍可查询", async t => {
  const host = managerHost();
  const pkg = {id:"pkg",digest:"opaque-pkg-r1",values:{code:"SYN-PKG",project:"p"}};
  host.rows.set("packages",[pkg]);
  host.rows.set("projects",[{id:"p",values:{code:"SYN-P",name:"核对项目"}}]);
  let deny = false;
  const session = await open(t, host, message => deny && message.method === "data.versions" ?
    {error:{code:"plugin_read_denied",message:"不允许重读合成项目"}} : host.respond(message));
  await session.configureRules();
  const original = await session.prepare(catalogPlan("packages",pkg.values,pkg));
  assert.equal(session.preview, original);
  if (fault === "原行变化") host.bump("packages");
  if (fault === "关联改名") {
    host.rows.get("projects")[0].values.name = "改名后的项目";
    host.bump("projects");
  }
  deny = fault === "拒读";
  await assert.rejects(session.submit(), /核验保存结果/);
  assert.equal(session.preview, null);
  assert.equal(submits(host), 0);
  assert.equal(host.getPending().phase,"prepared");
  assert.equal((await session.recover()).requestId, original.requestId);
  assert.equal(session.preview, null);
  await session.discardUnsubmitted();
  assert.equal(host.getPending(),null);
});

test("迟到的核对结果不能覆盖已应用回执，也不能撤下随后办理的预览", async t => {
  const host = managerHost();
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(release.resolve);
  let hold = false;
  const session = await open(t, host, message => {
    const response = host.respond(message);
    if (!hold || message.method !== "data.versions") return response;
    hold = false;
    waiting.resolve();
    return release.promise.then(() => response);
  });
  await session.configureRules();
  await session.prepare(plan());
  hold = true;
  const checking = session.recover();
  await Promise.race([waiting.promise, checking.then(() => assert.fail("没有核对待确认内容"))]);
  const failed = assert.rejects(checking, /变化|不符/);
  host.markApplied();
  assert.equal((await session.recover()).status, "applied");
  const next = await session.prepare(catalogPlan("projects", {code:"SYN-NEXT", name:"下一笔"}));
  release.resolve();
  await failed;
  assert.equal(session.preview, next);
  assert.equal(submits(host), 0);
});


test("F1 规格缺项、空串、空值与同名文本和标记自身可区分", async t => {
  const host = managerHost();
  const session = await open(t,host);
  await session.configureRules();
  const display = async value => {
    const spec = value === undefined ? {} : {spec:value};
    await session.prepare(catalogPlan("materials",{code:"SYN-97",name:"物料",unit:"件",...spec}));
    const text = Object.fromEntries(session.catalogReview.fields)["规格图号"];
    await session.discardUnsubmitted();
    return text;
  };
  const results = new Set();
  for (const [empty,status] of [[null,"未提供"], [undefined,"未写入"], ["","空字符串"]]) {
    assert.equal(await display(empty),status);
    const literal = await display(status);
    assert.notEqual(literal,status);
    assert.ok(literal.includes(status));
    const nested = await display(literal);
    assert.ok(nested.includes(literal));
    for (const text of [status,literal,nested]) results.add(text);
  }
  assert.equal(results.size,9);
});

test("单笔新增物料显示实际字段，单行清单保留自己的核对入口", async t => {
  const host = managerHost();
  const session = await open(t,host);
  await session.configureRules();
  const input = catalogPlan("materials", {code:"SYN-M", name:"合成物料", spec:null, unit:"件"});
  await session.prepare(input);
  assert.equal(session.catalogReview.title, "新建物料");
  assert.deepEqual(Object.fromEntries(session.catalogReview.fields), {"物料编号":"SYN-M", "物料名称":"合成物料", "规格图号":"未提供", "计量单位":"件"});
  await session.discardUnsubmitted();
  const [create] = input.operations;
  await session.prepare({...input, operations:[{...create, tempId:"material_line_3"}]});
  assert.equal(session.catalogReview, undefined);
  assert.equal(submits(host),0);
});

function standardTermsHost() {
  const host = managerHost();
  host.rows.set("packages", [{id:"pkg",values:{code:"SYN-PKG",name:"合成包件"}}]);
  host.rows.set("agreements", [{id:"agr",values:{code:"SYN-AGR",currency:"CNY"}}]);
  host.rows.set("terms_drafts", [{id:"draft",values:{package:"pkg",kind:"standard"}}]);
  const input = confirmStandardTermsPlan({
    packageRecordId:"pkg", basisAgreementRecordId:"agr", draft:{recordId:"draft",expectedDigest:"opaque-draft-r1"},
    currency:"CNY", note:"原计划", ratios:["0.1","0.4","0.3","0.1","0.1"], bases:Array(5).fill("100"),
    triggers:Array(5).fill(null), dueDays:Array(5).fill(null), bankGuarantee:Array(5).fill(false),
  });
  return {host,input};
}

for (const fault of ["缺少阶段比例","丢失结束草稿","重复阶段","串接版本","缺少合同币种"]) test("冷开确认计划" + fault + "不生成替代预览", async t => {
  const {host,input} = standardTermsHost();
  const ops = input.operations;
  if (fault === "缺少阶段比例") delete ops[2].values.ratio;
  if (fault === "丢失结束草稿") ops.pop();
  if (fault === "重复阶段") ops[2].values.name = ops[3].values.name;
  if (fault === "串接版本") ops[3].values.terms.tempId = "other";
  if (fault === "缺少合同币种") delete ops[0].values.currency;
  const original = host.respond({method:"transaction.preview", params:{plan:input}}).result;
  // 只有从上一会话保留的标识。以同一个宿主应答模拟重开。
  host.respond({method:"storage.set",params:{value:{requestId:original.requestId,phase:"prepared"}}});
  const cold = await open(t,host);
  await cold.configureRules();
  await assert.rejects(cold.refreshPrepared(), /核对|原请求/);
  assert.equal(cold.preview,null);
  assert.equal(cold.canDiscard,true);
  assert.equal(refreshCalls(host).length,0);
  assert.equal(submits(host),0);
});

for (const action of ["recover","refreshPrepared"]) test("" + action + " 不接受新增记录标识被替换的回包", async t => {
  const {host,input} = standardTermsHost();
  const session = await open(t,host,message => {
    const reply = host.respond(message);
    if (action === "recover" ? message.method !== "transaction.status" : !message.params.refresh) return reply;
    const result = structuredClone(reply.result);
    result.newIds.standard_terms.terms = "other";
    result.effects[0].recordId = "other";
    return {result};
  });
  await session.configureRules();
  await session.prepare(input);
  await assert.rejects(session[action](), /变化|不符/);
  assert.equal(session.preview,null);
  assert.equal(session.canDiscard,true);
  assert.equal(submits(host),0);
});

test("里程碑只核对包件守卫，合同不可读仍可恢复原请求", async t => {
  const host = managerHost();
  const pkg = {id:"pkg", digest:"opaque-pkg-r1", values:{project:"p", code:"SYN-PKG"}};
  host.rows.set("packages", [pkg]);
  const first = await open(t, host);
  await first.configureRules();
  const {plan} = recordMilestone({packages:[pkg]}, {kind:"acceptance", packageId:"pkg", date:"2026-01-01", evidence:"验收依据"});
  const original = await first.prepare(plan);
  first.api.dispose();
  const cold = await open(t, host, message => message.method === "data.query" && message.params.collection !== "tbl_packages"
    ? {error:{code:"plugin_read_denied", message:"只有包件可读"}} : host.respond(message));
  await cold.configureRules();
  const refreshed = await cold.refreshPrepared();
  assert.equal(refreshed.requestId, original.requestId);
  assert.deepEqual(refreshed.plan, original.plan);
  host.bump("packages");
  await assert.rejects(cold.refreshPrepared(), /原记录已变化或不存在/);
  assert.equal(cold.preview, null);
  assert.equal(submits(host), 0);
});

test("迟到的原请求刷新不能恢复已失效的建档预览", async t => {
  const host = managerHost();
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  const session = await open(t, host, message => {
    const reply = host.respond(message);
    if (message.method !== "transaction.preview" || !message.params.refresh) return reply;
    pending.resolve();
    return release.promise.then(() => reply);
  });
  await session.configureRules();
  await session.prepare(plan());
  const refresh = session.refreshPrepared();
  await pending.promise;
  session.revokeCatalog(key => key === "projects");
  release.resolve();
  await assert.rejects(refresh, /已变化|失效/);
  assert.equal(session.preview, null);
  await assert.rejects(session.submit(), /没有本次可提交预览/);
  assert.equal(submits(host), 0);
  assert.equal(session.canDiscard, true);
});

test("核验与刷新预览之间原请求已应用，旧预览立即失效，只清理原标识", async t => {
  const host = managerHost();
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const session = await open(t, host, message => {
    const reply = host.respond(message);
    if (message.method !== "transaction.status") return reply;
    waiting.resolve();
    return release.promise.then(() => reply);
  });
  await session.configureRules();
  const original = await session.prepare(plan());
  const refresh = session.refreshPrepared();
  await waiting.promise;
  try {
    assert.equal(session.preview, null);
    await assert.rejects(session.submit(), /没有本次可提交预览/);
    host.markApplied();
  } finally { release.resolve(); }
  const result = await refresh;
  assert.equal(result.status, "applied");
  assert.equal(result.requestId, original.requestId);
  assert.equal(host.calls.find(call => call.params.refresh)?.params.requestId, original.requestId);
  assert.equal(submits(host), 0);
  assert.equal(host.getPending(), null);
  assert.equal(session.pending, null);
  assert.equal(await session.recover(), null);
});

test("原生取消后写回标识失败，重开不能沿用上次会话的未提交凭据", async t => {
  const host = managerHost({ submit: "cancelled" });
  const first = await open(t, host);
  await first.configureRules();
  const original = await first.prepare(plan());
  host.hooks.setDenied = marker => marker.phase === "prepared" ? denied : null;
  await assert.rejects(first.submit(), { evidence: "not-committed" });
  assert.equal(first.cancelled, true);
  assert.deepEqual(host.getPending(), { requestId: original.requestId, phase: "submitted" });
  first.api.dispose();
  host.hooks.setDenied = null;
  const cold = await open(t, host);
  await cold.configureRules();
  assert.equal((await cold.recover()).status, "prepared");
  assert.equal(cold.canDiscard, false);
  assert.equal(cold.preview, null);
  await assert.rejects(cold.discardUnsubmitted(), /查询结果/);
  await assert.rejects(cold.submit(), /只允许查询/);
  assert.equal(submits(host), 1);
  assert.deepEqual(host.getPending(), { requestId: original.requestId, phase: "submitted" });
});

test("核验时结果未知且写盘失败，重试查询补写锁定状态，重开只清理已应用的原请求", async t => {
  const host = managerHost();
  const first = await open(t, host);
  await first.configureRules();
  const original = await first.prepare(plan());
  host.markUnknown();
  host.hooks.setDenied = () => denied;
  await assert.rejects(first.refreshPrepared(), { evidence: "unknown" });
  assert.equal(first.pending.phase, "submitted");
  assert.equal(first.canDiscard, false);
  assert.equal(host.getPending().phase, "prepared");
  host.hooks.setDenied = null;
  assert.equal((await first.recover()).status, "unknown");
  assert.deepEqual(host.getPending(), { requestId: original.requestId, phase: "submitted" });
  first.api.dispose();
  const cold = await open(t, host);
  host.markApplied();
  host.hooks.deleteDenied = denied;
  await assert.rejects(cold.recover(), { evidence: "applied" });
  assert.equal(cold.applied.requestId, original.requestId);
  assert.equal(cold.canDiscard, false);
  host.hooks.deleteDenied = null;
  assert.equal((await cold.recover()).status, "applied");
  assert.equal(host.getPending(), null);
  assert.equal(submits(host), 0);
});

test("核对模型进度使旧规则失效，修复映射后重读原请求才能显式放弃", async t => {
  const saved = { requestId: "original-request", phase: "prepared" };
  const host = managerHost({ stale: true, saved });
  const session = await open(t, host);
  assert.equal(session.pendingUnknown, true);
  await assert.rejects(session.configureRules(), /未完整绑定/);
  await session.configureModel("repair");
  assert.deepEqual(session.pending, saved);
  assert.equal(session.canDiscard, false);
  await session.configureRules();
  await assert.rejects(session.prepare(plan()), /存在待核验事务/);
  await session.modelStatus();
  assert.equal(session.ready, false);
  await assert.rejects(session.discardUnsubmitted(), /尚未核验/);
  assert.equal((await session.recover()).status, "prepared");
  assert.equal(session.canDiscard, true);
  await session.discardUnsubmitted();
  assert.equal(host.getPending(), null);
  await assert.rejects(session.prepare(plan()), /未就绪/);
  assert.equal(host.calls.some(call => call.method === "transaction.preview"), false);
  assert.equal(submits(host), 0);
});

// 旧插件生成的未压缩冻结请求。冷重开只持有请求标识，须按宿主的原计划核对，不能另造小版。
function legacyFreeze(parts) {
  const report = { entity: "report_editions", tempId: "edition" };
  return transaction([
    { kind: "create", ...report, values: { template: "T06", template_version: "T06.1", title: "合成旧版",
      state: "frozen", cutoff: "2027-02-28", data_version: "old", artifact_id: "original", part_count: parts } },
    ...Array.from({ length: parts }, (_, index) => ({ kind: "create", entity: "report_parts", tempId: "part_" + index,
      values: { edition: report, position: index + 1, payload: "x".repeat(1000) } })),
  ]);
}

function addHistory(host, payload = "h".repeat(1000)) {
  host.rows.set("report_parts", Array.from({ length: 431 }, (_, i) => ({
    id: "history" + String(i).padStart(8, "0"), values: { edition: "earlier", position: i + 1, payload },
  })));
  host.bump("report_parts");
}

// 完整历史会超过容量。短读、重复较短的分段或漏掉末页正文都可能让原本超限的版本看似能写。
function historyPages(host, fault, seen) {
  let prefix;
  return message => {
    const response = host.respond(message);
    if (message.method !== "data.query" || message.params.collection !== "tbl_report_parts") return response;
    const page = response.result;
    const start = Number(message.params.cursor ?? 0);
    if (fault === "错误版本类型") page.schemaRevision = 3;
    if (fault === "负版本") page.dataRevision = -1;
    if (message.params.ids) {
      if (fault === "复核数量不符") page.totalRows = 431;
      return response;
    }
    seen.push(page.items.length);
    if (fault === "提前结束" && start === 200) page.nextCursor = null;
    if (fault === "漏正文" && start === 400)
      for (const item of page.items) delete item.fld_report_parts_payload;
    if (fault === "重复短行" && start === 0) {
      const items = page.items.slice(0, 31);
      prefix = {items, rowGuards: Object.fromEntries(items.map(row => [row.id, page.rowGuards[row.id]]))};
    }
    if (fault === "重复短行" && start === 400) {
      page.items = prefix.items;
      page.rowGuards = prefix.rowGuards;
    }
    if (fault === "计数改变" && start === 0) page.totalRows = page.filteredRows = 431;
    if (fault === "漏行") page.totalRows = 431;
    if (fault === "空页仍有后续" && start === 0) page.items = [];
    if (fault === "已齐仍有后续") page.totalRows = page.filteredRows = 200;
    return response;
  };
}

for (const fault of ["提前结束", "漏正文", "重复短行", "计数改变", "漏行", "负版本", "错误版本类型", "空页仍有后续", "已齐仍有后续", "复核数量不符"]) {
  test("冻结完整性 · " + fault + " 在预检、刷新和确认均拒绝，原请求仍可核验", async t => {
    const host = managerHost({submit:"applied"});
    addHistory(host);
    const rows = host.rows.get("report_parts");
    if (fault === "重复短行") for (const row of rows.slice(0, 31)) row.values.payload = "h".repeat(500);
    if (!["提前结束", "漏正文", "重复短行"].includes(fault)) rows.length = 400;
    const plan = legacyFreeze(81);
    const seen = [];
    const submitter = await open(t, host, historyPages(host, fault, seen));
    await submitter.configureRules();
    await assert.rejects(checkFreezeWorkspace(submitter, plan), /不完整|未返回来源版本/);
    assert.equal(host.getPending(), null);
    assert.equal(host.calls.some(c => c.method === "transaction.preview"), false);

    // 预览先在合成宿主登记成功，确认前回包残缺时绝不能标记 submitted。
    const original = await submitter.prepare(plan);
    const start = host.calls.length;
    await assert.rejects(submitter.submit(), /签发容量核对未通过.*本次未发送提交/);
    assert.equal(submitter.preview, null);
    assert.equal(host.calls.slice(start).some(c => c.method === "storage.set"), false);
    submitter.api.dispose();

    const cold = await open(t, host, historyPages(host, fault, seen));
    await cold.configureRules();
    await assert.rejects(cold.refreshPrepared(), /签发容量核对未通过.*本次未发送提交/);
    assert.equal(cold.preview, null);
    assert.equal(cold.canDiscard, true);
    assert.deepEqual(host.getPending(), {requestId: original.requestId, phase: "prepared"});
    assert.equal(host.calls.filter(c => c.method === "transaction.preview").length, 1);
    assert.equal(submits(host), 0);
    assert.equal((await cold.recover()).status, "prepared");
    if (fault === "提前结束") assert.deepEqual(seen, [200, 200, 200, 200, 200, 200]);
    if (fault === "空页仍有后续" || fault === "已齐仍有后续")
      assert.equal(host.calls.filter(c => c.method === "data.releaseCursor").length, 3);
  });
}

test("冻结完整性 · 431 行完整分三页仍超限", async t => {
  const host = managerHost({submit: "applied"});
  const seen = [];
  const session = await open(t, host, historyPages(host, null, seen));
  await session.configureRules();
  const plan = legacyFreeze(81);
  addHistory(host);
  await assert.rejects(checkFreezeWorkspace(session, plan), /后续写入.*上限/);
  assert.deepEqual(seen, [200, 200, 31]);
});

test("冻结完整性 · 合法空值和小版在读取恢复后可确认原请求一次", async t => {
  const host = managerHost({submit: "applied"});
  addHistory(host, "小");
  host.rows.set("projects", [{id:"p", values:{code:"合成", name:null}}]);
  const first = await open(t, host, historyPages(host, "漏正文", []));
  await first.configureRules();
  const original = await first.prepare(legacyFreeze(81));
  await assert.rejects(first.submit(), /签发容量核对未通过.*本次未发送提交/);
  assert.equal(submits(host), 0);
  first.api.dispose();
  const cold = await open(t, host);
  await cold.configureRules();
  assert.equal((await cold.rows("projects"))[0].values.name, null);
  assert.equal((await cold.refreshPrepared()).requestId, original.requestId);
  assert.equal((await cold.submit()).status, "applied");
  assert.equal(submits(host), 1);
  assert.equal(host.getPending(), null);
});

for (const parts of [81, 527]) test("冷恢复冻结计划 " + parts + " 段，容量不足保留原请求且不开放确认", async t => {
  const host = managerHost();
  const first = await open(t, host);
  await first.configureRules();
  const original = await first.prepare(legacyFreeze(parts));
  first.api.dispose();
  if (parts === 81) addHistory(host);
  const cold = await open(t, host);
  await cold.configureRules();
  const start = host.calls.length;
  await assert.rejects(cold.refreshPrepared(), /后续写入.*上限/);
  assert.equal(cold.preview, null);
  assert.equal(cold.canDiscard, true);
  assert.deepEqual(host.getPending(), { requestId: original.requestId, phase: "prepared" });
  assert.deepEqual(cold.pending, host.getPending());
  assert.deepEqual(host.calls.slice(start).filter(c => c.method.startsWith("transaction.")).map(c => c.method), ["transaction.status"]);
  await assert.rejects(cold.submit(), /没有本次可提交预览/);
  assert.equal(submits(host), 0);
  host.markApplied();
  const query = host.calls.length;
  assert.equal((await cold.refreshPrepared()).status, "applied");
  assert.equal(host.getPending(), null);
  assert.deepEqual(host.calls.slice(query).map(c => c.method), ["transaction.status", "storage.delete"]);
});

test("冻结预览通过后容量增长，确认前拒绝且不写 submitted；未知结果仍只核验原请求", async t => {
  const host = managerHost();
  const session = await open(t, host);
  await session.configureRules();
  const original = await session.prepare(legacyFreeze(81));
  const refreshed = await session.refreshPrepared();
  assert.equal(refreshed.requestId, original.requestId);
  assert.deepEqual(refreshed.plan, original.plan);
  addHistory(host);
  const start = host.calls.length;
  await assert.rejects(session.submit(), /后续写入.*上限/);
  assert.equal(session.preview, null);
  assert.equal(submits(host), 0);
  assert.deepEqual(host.getPending(), { requestId: original.requestId, phase: "prepared" });
  assert.ok(!host.calls.slice(start).some(c => c.method === "storage.set"));
  host.markUnknown();
  const query = host.calls.length;
  await assert.rejects(session.refreshPrepared(), /状态未知/);
  assert.deepEqual(host.calls.slice(query).map(c => c.method), ["transaction.status", "storage.set"]);
  assert.equal(session.canDiscard, false);
  assert.deepEqual(host.getPending(), { requestId: original.requestId, phase: "submitted" });
  assert.equal(submits(host), 0);
});

test("同一待核验记录的两次刷新反序，旧回包不能覆盖已采用的新预览", async t => {
  const host = managerHost();
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  let hold = true;
  const session = await open(t, host, message => {
    const reply = host.respond(message);
    if (message.method !== "transaction.preview" || !message.params.refresh || !hold) return reply;
    hold = false;
    arrived.resolve();
    return release.promise.then(() => reply);
  });
  await session.configureRules();
  const firstPlan = legacyFreeze(2);
  const secondPlan = structuredClone(firstPlan);
  secondPlan.operations[0].values.title = "另一合成签发应答";
  const original = await session.prepare(firstPlan);
  const older = session.refreshPrepared();
  const rejected = assert.rejects(older, /应答与当前原请求不符/);
  await arrived.promise;
  try {
    assert.equal(session.preview, null);
    host.respond({ method: "transaction.preview", params: { plan: secondPlan } });
    const newest = await session.refreshPrepared();
    assert.equal(newest.requestId, original.requestId);
    assert.deepEqual(newest.plan, secondPlan);
    assert.equal(session.preview, newest);
    release.resolve();
    await rejected;
    assert.equal(session.preview, newest);
    assert.equal(submits(host), 0);
    assert.deepEqual(host.getPending(), { requestId: original.requestId, phase: "prepared" });
  } finally { release.resolve(); }
});

test("原请求已放弃且新请求就绪后，迟到回包不能恢复旧签发信息", async t => {
  const host = managerHost();
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  const session = await open(t, host, message => {
    const reply = host.respond(message);
    if (message.method !== "transaction.preview" || !message.params.refresh) return reply;
    arrived.resolve();
    return release.promise.then(() => reply);
  });
  await session.configureRules();
  await session.prepare(legacyFreeze(2));
  const older = session.refreshPrepared();
  const rejected = assert.rejects(older, /应答与当前原请求不符/);
  await arrived.promise;
  try {
    await session.discardUnsubmitted();
    const newest = await session.prepare(plan());
    release.resolve();
    await rejected;
    assert.deepEqual(session.preview.plan, newest.plan);
    assert.equal(session.canDiscard, true);
    assert.equal(submits(host), 0);
  } finally { release.resolve(); }
});

function budgetPlan(packageId = "k", material = "m") {
  return transaction([
    { kind: "create", entity: "budget_profiles", tempId: "profile", values: { state: "frozen", version_key: "SYN-BUDGET",
      revision: 1, label: "合成预算", basis: "manualEstimate", tax_basis: "exclusive", currency: "CNY", display_unit: "major",
      month: "2026-12", cutoff: "2026-12-31" } },
    { kind: "create", entity: "budget_estimates", tempId: "estimate", values: { profile: { entity: "budget_profiles", tempId: "profile" },
      kind: material ? "unitCost" : "periodSales", scope_key: material ? "material:p/k/m" : packageId ? "package:p/k" : "project:p",
      project: "p", package: packageId, material, month: "2026-12", currency: "CNY", unit_cost: material ? "2.50" : null,
      period_minor: material ? null : "32110", basis: "合成依据" } },
  ]);
}

function budgetHost() {
  const host = managerHost({ submit: "applied" });
  host.rows.set("projects", [{ id: "p", values: { code: "SYN-A" } }, { id: "q", values: { code: "SYN-B" } }]);
  host.rows.set("materials", [{ id: "m", values: { code: "SYN-M", unit: "件" } }]);
  host.rows.set("obligations", [{ id: "o", values: { package: "k", material: "m", confirmed: "1", source_key: "SYN-O" } }]);
  setBudgetPackageProject(host, "p");
  return host;
}

function setBudgetPackageProject(host, project) {
  host.rows.set("packages", [{ id: "k", values: { code: "SYN-PKG", project } }]);
  host.bump("packages");
}

test("预算预览后包件改挂，首次确认、冷开刷新及再次确认均核对原计划", async t => {
  const host = budgetHost();
  const first = await open(t, host);
  await first.configureRules();
  const original = await first.prepare(budgetPlan());
  const saved = { requestId: original.requestId, phase: "prepared" };
  setBudgetPackageProject(host, "q");
  const firstAttempt = host.calls.length;
  await assert.rejects(first.submit(), /本次未发送提交.*所选包件不属于该项目/);
  assert.equal(first.preview, null);
  assert.deepEqual(host.getPending(), saved);
  assert.equal(host.calls.slice(firstAttempt).some(call => call.method === "storage.set"), false);
  first.api.dispose();

  const cold = await open(t, host);
  await cold.configureRules();
  assert.equal(cold.canDiscard, false);
  await assert.rejects(cold.discardUnsubmitted(), /尚未核验/);
  const refreshAttempt = host.calls.length;
  await assert.rejects(cold.refreshPrepared(), /本次未发送提交.*所选包件不属于该项目/);
  assert.equal(cold.preview, null);
  assert.equal(cold.canDiscard, true);
  assert.deepEqual(host.getPending(), saved);
  assert.deepEqual(host.calls.slice(refreshAttempt).filter(call => call.method.startsWith("transaction.")).map(call => call.method),
    ["transaction.status"]);
  const queried = await cold.recover();
  assert.equal(queried.requestId, original.requestId);
  assert.deepEqual(queried.plan, original.plan);
  assert.equal(submits(host), 0);

  setBudgetPackageProject(host, "p");
  const refreshed = await cold.refreshPrepared();
  assert.equal(refreshed.requestId, original.requestId);
  assert.deepEqual(refreshed.plan, original.plan);
  const secondAttempt = host.calls.length;
  setBudgetPackageProject(host, "q");
  await assert.rejects(cold.submit(), /本次未发送提交.*所选包件不属于该项目/);
  assert.equal(cold.preview, null);
  assert.equal(cold.canDiscard, true);
  assert.equal(submits(host), 0);
  assert.equal(host.calls.slice(secondAttempt).some(call => call.method === "storage.set"), false);
  await cold.discardUnsubmitted();
  assert.equal(host.getPending(), null);
});

test("预算显式刷新期间包件改挂，宿主刷新回执不开放确认，已应用仍可核验", async t => {
  const host = budgetHost();
  const session = await open(t, host, message => {
    const reply = host.respond(message);
    if (message.method === "transaction.preview" && message.params.refresh) setBudgetPackageProject(host, "q");
    return reply;
  });
  await session.configureRules();
  const original = await session.prepare(budgetPlan());
  await assert.rejects(session.refreshPrepared(), /本次未发送提交.*读取期间来源已变化/);
  assert.equal(session.preview, null);
  assert.equal(session.canDiscard, true);
  assert.equal(submits(host), 0);
  assert.equal(session.pending.requestId, original.requestId);
  host.markApplied();
  const checked = host.calls.length;
  assert.equal((await session.refreshPrepared()).status, "applied");
  assert.deepEqual(host.calls.slice(checked).map(call => call.method), ["transaction.status", "storage.delete"]);
  assert.equal(host.getPending(), null);
});

test("预算刷新和确认复核当前依据，合法草稿可独立支持原请求", async t => {
  const host = budgetHost();
  const session = await open(t, host);
  await session.configureRules();
  const original = await session.prepare(budgetPlan());
  host.rows.get("obligations")[0].values.confirmed = "0";
  host.bump("obligations");
  await assert.rejects(session.refreshPrepared(), /物料或包件物料依据已失效/);
  assert.equal(submits(host), 0);
  host.rows.set("package_materials", [{ id: "draft", values: { package: "k", material: "m" } }]);
  host.bump("package_materials");
  const checked = host.calls.length;
  assert.equal((await session.refreshPrepared()).requestId, original.requestId);
  assert.equal((await session.submit()).status, "applied");
  assert.equal(submits(host), 1);
  assert.equal(host.calls.slice(checked).some(call => call.params?.collection === "tbl_obligations"), false);
  assert.equal(host.getPending(), null);
});

for (const packageId of [null, "k"]) test("预算非物料范围不读取物料依据 · " + (packageId ? "整包" : "项目"), async t => {
  const host = budgetHost();
  const session = await open(t, host);
  await session.configureRules();
  const original = await session.prepare(budgetPlan(packageId, null));
  const checked = host.calls.length;
  assert.equal((await session.refreshPrepared()).requestId, original.requestId);
  assert.equal((await session.submit()).status, "applied");
  assert.equal(submits(host), 1);
  const read = host.calls.slice(checked).filter(call => call.method === "data.query" && !call.params.ids).map(call => call.params.collection);
  assert.deepEqual(read, packageId ? ["tbl_projects", "tbl_packages", "tbl_projects", "tbl_packages"] : []);
});

test("模型拒读不清除原请求或已应用回执，恢复存储的同码拒绝也不作废绑定", async t => {
  const saved = { requestId: "original-request", phase: "submitted" };
  const host = managerHost({ saved });
  const refusal = { code: "plugin_read_denied", message: "合成拒绝" };
  let failure;
  const session = await open(t, host, message => message.method === "model.read" && failure
    ? { error: failure } : host.respond(message));
  failure = { code: "plugin_timeout", message: "暂时无法连通" };
  await assert.rejects(session.readModel(), /暂时无法连通/);
  assert.equal(session.model.status, "completed");
  failure = refusal;
  await assert.rejects(session.readModel(), /合成拒绝/);
  assert.equal(session.model, null);
  assert.deepEqual(session.pending, saved);
  assert.deepEqual(host.getPending(), saved);
  failure = null;
  await session.readModel();
  host.markApplied();
  host.hooks.deleteDenied = refusal;
  await assert.rejects(session.recover(), { evidence: "applied" });
  assert.equal(session.model.status, "completed");
  failure = refusal;
  await assert.rejects(session.readModel(), /合成拒绝/);
  assert.equal(session.applied.requestId, saved.requestId);
  assert.deepEqual(host.getPending(), saved);
  failure = null;
  await session.readModel();
  host.hooks.deleteDenied = null;
  assert.equal((await session.recover()).status, "applied");
  assert.equal(host.getPending(), null);
  assert.equal(submits(host), 0);
});

const { checkMaterialList, materialListPlan } = await import("../plugin/src/material-list.ts");
const materialBatch = () => materialListPlan(checkMaterialList("0007\t合成材料\t\t米"));
const previews81 = host => host.calls.filter(m => m.method === "transaction.preview");
const materialHistory = count => Array.from({length:count}, (_, n) => ({
  id: String(n).padStart(15, "a"), values:{code:"SYN-" + n, name:"物料" + n, unit:"件"},
}));

test("只有清单在预览前检查后续容量，超限或材料已建时不请求预览", async t => {
  const host = managerHost();
  const session = await open(t, host);
  await session.configureRules();
  host.rows.set("materials", materialHistory(4999));
  await assert.rejects(session.prepare(materialBatch()), /10000 行/);
  host.rows.set("materials", [{id:"original", values:{code:"0007"}}]);
  await assert.rejects(session.prepare(materialBatch()), /第 1 行.*已建/);
  assert.equal(previews81(host).length, 0);
  assert.equal(host.getPending(), null);
  host.rows.set("materials", materialHistory(4999));
  host.calls.length = 0;
  await session.prepare(catalogPlan("materials",{code:"SINGLE", name:"单笔", unit:"件"}));
  // 的单笔资料核对在预览及原请求标记落盘之后，只读取当前物料表。
  assert.deepEqual(host.calls.map(call => call.method), [
    "transaction.preview","storage.set","data.versions", ...Array(25).fill("data.query"), "data.versions",
  ]);
  assert.deepEqual(host.calls.filter(call => call.method === "data.versions")
    .map(call => call.params.sources.map(source => source.collection)), [["tbl_materials"], ["tbl_materials"]]);
  assert.deepEqual(host.calls.filter(call => call.method === "data.query")
    .map(({params}) => [params.collection, params.pageSize, params.cursor ?? null]),
    Array.from({length: 25}, (_, i) => ["tbl_materials", 200, i ? String(i * 200) : null]));
  assert.deepEqual(session.catalogReview, { title:"新建物料", target:undefined, identity:undefined, fields:[
    ["物料编号","SINGLE"], ["物料名称","单笔"], ["规格图号","未写入"], ["计量单位","件"],
  ] });
});

test("清单读取不完整、超限或版本变化阻止预览，不偷偷改读法", async t => {
  const host = managerHost();
  let fault = "limit";
  const session = await open(t, host, message => {
    if (message.method === "snapshot.open") return {error:{code:"plugin_snapshot_limit",message:"超限"}};
    const reply = host.respond(message);
    if (message.method === "data.query" && message.params.collection === "tbl_materials") {
      if (fault === "incomplete") reply.result.totalRows = 3;
      if (fault === "changed") host.bump("projects");
    }
    return reply;
  });
  await session.configureRules();
  await assert.rejects(session.prepare(materialBatch()), /完整分页/);
  assert.equal(host.calls.some(m => m.method === "data.query"), false);
  const {setWorkspacePaging} = await import("../plugin/src/workspace.ts");
  setWorkspacePaging(session, true);
  fault = "incomplete";
  await assert.rejects(session.prepare(materialBatch()), /不完整/);
  fault = "changed";
  await assert.rejects(session.prepare(materialBatch()), /变化/);
  assert.equal(previews81(host).length, 0);
});

test("预览后并发增长、冷开拒读和刷新期间变更均保留原请求，解除后只能显式刷新再确认", async t => {
  const host = managerHost({submit:"applied"});
  const first = await open(t, host);
  await first.configureRules();
  const {requestId} = await first.prepare(materialBatch());
  host.rows.set("materials", materialHistory(4999)); host.bump("materials");
  await assert.rejects(first.submit(), /10000 行/);
  assert.equal(first.preview, null);
  assert.equal(host.getPending().requestId, requestId);
  assert.equal(host.getPending().phase, "prepared");
  assert.equal(submits(host), 0);
  first.api.dispose();
  let fault = "denied";
  const cold = await open(t, host, message => {
    if (message.method === "data.query" && message.params.collection === "tbl_projects" && fault === "denied")
      return {error:{code:"plugin_read_denied", message:"项目读取拒绝"}};
    const reply = host.respond(message);
    if (message.method === "transaction.preview" && message.params.refresh && fault === "during") host.bump("projects");
    return reply;
  });
  await cold.configureRules();
  await assert.rejects(cold.refreshPrepared(), /项目读取拒绝/);
  assert.equal(cold.canDiscard, true);
  fault = "";
  await assert.rejects(cold.refreshPrepared(), /10000 行/);
  assert.equal(previews81(host).length, 1);
  assert.equal(cold.preview, null);
  host.rows.set("materials", materialHistory(40)); host.bump("materials");
  fault = "during";
  await assert.rejects(cold.refreshPrepared(), /变化/);
  assert.equal(cold.preview, null);
  assert.equal(submits(host), 0);
  fault = "";
  const refreshed = await cold.refreshPrepared();
  assert.equal(refreshed.requestId, requestId);
  assert.deepEqual(refreshed.plan, materialBatch());
  assert.ok(previews81(host).slice(1).every(m => m.params.requestId === requestId && m.params.refresh));
  assert.equal(submits(host), 0);
  assert.equal((await cold.submit()).status, "applied");
  assert.equal(submits(host), 1);
});

test("原预览被换成同笔数的其它物料时禁用确认，避免将原文当作宿主结果", async t => {
  const host = managerHost();
  const session = await open(t, host, message => {
    const reply = host.respond(message);
    if (message.method === "transaction.preview") {
      reply.result.plan = structuredClone(reply.result.plan);
      reply.result.plan.operations[0].values.name = "被替换";
    }
    return reply;
  });
  await session.configureRules();
  await assert.rejects(session.prepare(materialBatch()), /计划|清单/);
  assert.equal(session.preview, null);
  await assert.rejects(session.submit());
  assert.equal(submits(host), 0);
});

for (const fault of ["完整返回", "来源未读全", "读取后版本变化", "同一条记录返回两次"]) test("普通快照按整表总数和完整版本核对 · " + fault, async t => {
  const host = managerHost();
  let opened, released = 0;
  const session = await open(t, host, message => {
    if (message.method === "snapshot.open") {
      const sources = message.params.sources.map(({query:{collection,fields}}) => {
        const count = collection !== "tbl_materials" ? 0 : fault === "同一条记录返回两次" ? 2 : 1;
        return {collection,fields,computedFields:[],filteredRows:count,
          totalRows:collection === "tbl_materials" && fault === "来源未读全" ? count + 1 : count,complete:true};
      });
      const versions = host.respond({method:"data.versions",params:{sources}}).result.versions;
      opened = {contract:"vibetable.plugin-snapshot.v1", snapshotId:"synthetic", sources, versions,
        expiresAt:new Date(Date.now() + 300000).toISOString()};
      return {result:opened};
    }
    if (message.method === "snapshot.readBatch") {
      const chunks = opened.sources.map(({collection,fields,filteredRows}) => {
        const items = Array.from({length:filteredRows}, () =>
          Object.fromEntries(fields.map(field => [field,field === "id" ? "same" : null])));
        return {collection,items,complete:true,rowGuards:items.length ? {same:"same-row"} : {},nextOffset:null};
      });
      return {result:{snapshotId:opened.snapshotId, chunks, next:null, versions:opened.versions}};
    }
    if (message.method === "snapshot.release") {
      if (!released && fault === "读取后版本变化") host.bump("projects");
      released++;
      return {result:{released:true}};
    }
    return host.respond(message);
  });
  await session.configureRules();
  if (fault === "完整返回") {
    assert.equal((await session.prepare(materialBatch())).status, "prepared");
    assert.equal(released, 1);
    assert.equal(previews81(host).length, 1);
    return;
  }
  await assert.rejects(session.prepare(materialBatch()), /变化|不完整|重复/);
  assert.ok(released > 0);
  assert.equal(previews81(host).length, 0);
  assert.equal(host.getPending(), null);
});

test("取消凭据写回失败后再次核验也检查容量，不能恢复已无法确认的原预览", async t => {
  const host = managerHost({submit:"cancelled"});
  const session = await open(t, host);
  await session.configureRules();
  await session.prepare(materialBatch());
  host.hooks.setDenied = value => value.phase === "prepared" ? denied : null;
  await assert.rejects(session.submit(), {evidence:"not-committed"});
  host.hooks.setDenied = null;
  host.rows.set("materials", materialHistory(4999)); host.bump("materials");
  await assert.rejects(session.recover(), /10000 行/);
  assert.equal(session.pending.phase, "prepared");
  assert.equal(session.canDiscard, true);
  assert.equal(session.preview, null);
  assert.equal(submits(host), 1);
});

test("清单预览后另处建档，按最新编号阻止整批提交并保留原请求", async t => {
  const host = managerHost();
  const session = await open(t, host);
  await session.configureRules();
  const plan = materialListPlan(checkMaterialList("0007\t合成材料\t\t米\n7\t合成零件\t\t件"));
  const preview = await session.prepare(plan);
  host.rows.set("materials", [{id:"other", values:{code:"7",name:"另一处建档",unit:"套"}}]);
  host.bump("materials");
  await assert.rejects(session.submit(), /第 2 行.*物料编号已建/);
  assert.equal(submits(host), 0);
  assert.equal(session.preview, null);
  assert.equal(session.canDiscard, true);
  assert.equal(host.getPending().requestId, preview.requestId);
  await assert.rejects(session.refreshPrepared(), /第 2 行.*物料编号已建/);
  assert.equal(previews81(host).length, 1);
});

test("取消写回的容量核对迟到，不得重新恢复已经核验为应用的原请求", async t => {
  const host = managerHost({submit:"cancelled"});
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  let hold = false;
  const session = await open(t, host, message => {
    const reply = host.respond(message);
    if (!hold || message.method !== "data.versions") return reply;
    hold = false;
    arrived.resolve();
    return release.promise.then(() => reply);
  });
  await session.configureRules();
  await session.prepare(materialBatch());
  host.hooks.setDenied = value => value.phase === "prepared" ? denied : null;
  await assert.rejects(session.submit(), {evidence:"not-committed"});
  host.hooks.setDenied = null;
  hold = true;
  const old = assert.rejects(session.recover(), /状态已变化|当前原请求不符/);
  await arrived.promise;
  try {
    host.markApplied();
    assert.equal((await session.recover()).status, "applied");
  } finally { release.resolve(); }
  await old;
  assert.equal(host.getPending(), null);
  assert.equal(session.pending, null);
  assert.equal(submits(host), 1);
});
