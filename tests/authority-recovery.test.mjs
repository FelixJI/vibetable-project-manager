import test from "node:test";
import assert from "node:assert/strict";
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
  const original = await first.prepare(catalogPlan("projects", {...row.values, name:"新名称"},
    {...row, digest:"opaque-p1-r1"}));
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
