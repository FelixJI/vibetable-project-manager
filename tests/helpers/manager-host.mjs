import assert from "node:assert/strict";
import { MODEL_DECLARATION, TRANSACTIONS_DECLARATION } from "../../plugin/src/domain/binding.ts";

const API_CONTRACT = "vibetable.plugin-api.v1";

/** 界面与冷重开测试使用同一条 SDK 消息通道。只替换宿主的消息应答。 */
export function managerTransport(surfaceToken, respond, { posted = [], receiver = JSON } = {}) {
  const listeners = new Set();
  return {
    postMessage(message) {
      posted.push(message);
      if (!message || message.contract !== API_CONTRACT) return;
      const reply = respond(message);
      const deliver = response => {
        const envelope = { contract: API_CONTRACT, surfaceToken, requestId: message.requestId,
          ...("error" in response ? { error: response.error } : { result: response.result }) };
        // 版本对象由接收帧的 JSON 还原，保留 SDK 的原型校验。
        const data = message.method === "data.versions" ? receiver.parse(JSON.stringify(envelope)) : envelope;
        for (const listener of listeners) listener({ data });
      };
      if (typeof reply.then === "function") void reply.then(deliver);
      else deliver(reply);
    },
    addEventListener(type, listener) { if (type === "message") listeners.add(listener); },
    removeEventListener(type, listener) { listeners.delete(listener); },
  };
}

/** 只模拟消息 transport 与合成查询行，不模拟/宣称权威规则或原生 WPF 确认。 */
export function managerHost({configured=true, relatedUpdates=[], saved=null, submit="unknown", configureCancelled=false, previewError=null, rulesDenied=false, queryIncomplete=false, storageSetDenied=false, submitError=null, submitErrorCode="plugin_commit_unknown", newIds={}, stale=false, repairResult="repaired", repairStorage="ok", refreshError=null, refreshErrorCode="mutation.digest_conflict"}={}) {
  const bindings=Object.fromEntries(MODEL_DECLARATION.entities.map(entity=>[entity.key,{tableId:`tbl_${entity.key}`,fields:Object.fromEntries(entity.fields.map(field=>[field.key,`fld_${entity.key}_${field.key}`]))}]));
  let model=stale
    ?{contract:"vibetable.plugin-model.v1",status:"stale",bindings,completed:250,total:250,diagnostics:[{code:"plugin_model_field_missing",path:"projects.code"},{code:"plugin_model_table_missing",path:"terms_drafts"}]}
    :{contract:"vibetable.plugin-model.v1",status:configured?"completed":"unconfigured",bindings:configured?bindings:{},completed:configured?250:0,total:250};
  // 与真实 sidecar 一致：绑定失效时 storage.get 经 surfaceInstallation 同样返回 plugin_model_binding_stale。
  let staleStorage=stale,storageBroken=false;
  let pending=saved;
  let plan=null;
  // 重开 prepared 记录时宿主侧原请求仍为 prepared（没有本会话预览也不会把它变成 unknown）；submitted 记录默认 unknown，由测试按需 markApplied。
  let status = saved?.phase === "prepared" ? "prepared" : "unknown";
  const rows=new Map();
  const calls=[];
  const revisions = new Map();
  const revision = collection => revisions.get(collection) ?? 1;
  const bump = entity => revisions.set("tbl_" + entity, revision("tbl_" + entity) + 1);
  const identity={contract:"vibetable.plugin-transactions.v1",workspaceId:"synthetic-workspace",installationId:"synthetic-install",requestId:"original-request",newIds};
  // status 返回上次预览的写入边界。只有同请求显式刷新才按新查询版本重新生成反向更新。
  let previewRevision = 1, effects = [], previewBindings = bindings;
  const prepared = () => ({...identity,status:"prepared",installationRevision:1,epoch:1,previewRevision,effects,
    ...(plan?.operations.some(op => op.entity === "materials" && op.kind === "create" && op.tempId !== "record")
      ? {newIds:{materials:Object.fromEntries(plan.operations.map((op,i) => [op.tempId, "new_" + i]))}} : {}),
    dataRevisions:{},plan:plan??{operations:[]},declaration:TRANSACTIONS_DECLARATION,model:{bindings:previewBindings}});
  const applied=()=>({...identity,status:"applied",receipt:{status:"applied",changeSetId:"applied-change-set",rows:[],revisions:{},emittedEvents:[],warnings:[]}});
  // 存储故障注入点（测试在合适的时机设置）：hooks.deleteDenied = {code,message} 让 storage.delete 失败；hooks.setDenied = value => error|null 让指定阶段的 storage.set 失败。
  const hooks={deleteDenied:null,setDenied:null,statusDenied:null};
  const respond=message=>{
    calls.push(message);
    switch(message.method){
      case "storage.get":
        if(staleStorage) return {error:{code:"plugin_model_binding_stale",message:"合成绑定失效拒绝恢复存储"}};
        if(storageBroken) return {error:{code:"plugin_storage_failed",message:"合成修复后存储仍失败"}};
        return {result:pending};
      case "storage.set":{
        if(storageSetDenied)return {error:{code:"plugin_storage_failed",message:"合成恢复存储失败"}};
        const denied=hooks.setDenied?.(message.params.value);if(denied)return {error:denied};
        pending=message.params.value;return {result:null};
      }
      case "storage.delete":if(hooks.deleteDenied)return {error:hooks.deleteDenied};pending=null;return {result:null};
      case "model.read":case "model.status":return {result:model};
      case "model.configure":
        if(stale) {
          if(repairResult==="cancel") return {result:null};
          if(repairResult==="error") return {error:{code:"plugin_write_denied",message:"合成宿主拒绝修复"}};
          if(repairResult==="unsupported") return {error:{code:"plugin_capability_invalid",message:"合成旧宿主不支持该模式"}};
          bindings.projects.fields.code="fld_projects_code_repaired";
          staleStorage=false;
          if(repairStorage==="failed") storageBroken=true;
          model={contract:"vibetable.plugin-model.v1",status:"completed",bindings,completed:250,total:250};
          return {result:model};
        }
        model=configureCancelled?{...model,status:"partial",completed:2,bindings:{projects:bindings.projects},requestId:"model-original"}:{...model,status:"completed",completed:250,bindings};return {result:configureCancelled?null:model};
      case "transaction.configure":return rulesDenied?{error:{code:"plugin_write_denied",message:"合成权限拒绝"}}:{result:{contract:"vibetable.plugin-transactions.v1",status:"configured",modelId:message.params.declaration.modelId,version:message.params.declaration.version}};
      case "snapshot.open": return { error: { code: "plugin_api_unsupported", message: "合成旧宿主不支持快照" } };
      case "data.versions": return { result: { contract: "vibetable.plugin-data-versions.v1",
        versions: Object.fromEntries(message.params.sources.map(({ collection }) => [collection, { schemaRevision: "s1", dataRevision: revision(collection), clockPeriod: "c1", computed: {} }])),
        ...(message.params.versions === undefined ? {} : { stale: [] }) } };
      case "data.releaseCursor": return {result:{released:true}};
      case "data.query": {
        const {collection, fields, cursor, pageSize, ids} = message.params;
        const entity = collection.slice(4);
        const all = rows.get(entity) ?? [];
        const matches = ids ? all.filter(row => ids.includes(row.id)) : all;
        const start = Number(cursor ?? 0), end = start + (pageSize ?? 200);
        // 固定宿主逐列返回请求的投影。未填的字段有显式 null，漏字段需要由用例单独注入。
        const items = matches.slice(start, end).map(row => {
          const values = Object.fromEntries(Object.entries(row.values).map(([key, value]) => [bindings[entity].fields[key], value]));
          return Object.fromEntries(fields.map(field => [field, field === "id" ? row.id : values[field] ?? null]));
        });
        return {result:{contract:"vibetable.plugin-query-page.v2",items,nextCursor:end < matches.length ? String(end) : null,
          filteredRows:matches.length,totalRows:all.length,schemaRevision:"s1",dataRevision:revision(collection),complete:!queryIncomplete,
          rowGuards:Object.fromEntries(items.map(row=>[row.id,`opaque-${row.id}-r${revision(collection)}`]))}};
      }
      case "transaction.preview":
        if (message.params.refresh === true && status === "applied") return { result: applied() };
        if (message.params.refresh === true && refreshError) return { error: { code: refreshErrorCode, message: refreshError } };
        if (previewError) return { error: { code: "plugin_write_conflict", message: previewError } };
        plan = message.params.plan;
        previewRevision = message.params.refresh ? previewRevision + 1 : 1;
        previewBindings = structuredClone(bindings);
        effects = plan.operations.map((op,i) => ({
          tableId:bindings[op.entity]?.tableId ?? `tbl_${op.entity}`, recordId:op.recordId ?? (op.kind === "create" && op.tempId === "record" ? newIds?.[op.entity]?.[op.tempId] : undefined) ?? `new_${i}`,
          operation:op.kind === "create" ? "insert" : op.kind, schemaRevision:"s1",
          ...(op.expectedDigest ? {expectedDigest:op.expectedDigest} : {}),
        }));
        for (const [entity,recordId] of relatedUpdates) {
          const tableId = bindings[entity].tableId;
          effects.push({tableId, recordId, operation:"update", schemaRevision:"s1", expectedDigest:`opaque-${recordId}-r${revision(tableId)}`});
        }
        // 建档与条款确认使用宿主新增标识核对 insert 效果，按本次原计划重新生成映射。
        if (plan.operations.some(op => op.kind === "create" && op.tempId === "record" || op.entity === "terms_drafts")) {
          identity.newIds = {};
          for (const [index, op] of plan.operations.entries()) {
            if (op.kind === "create") (identity.newIds[op.entity] ??= {})[op.tempId] = effects[index].recordId;
          }
        } else identity.newIds = newIds;
        status = "prepared";
        return { result: prepared() };
      case "transaction.submit":assert.equal(pending.phase,"submitted","submit发送前恢复ID必须已持久保存");assert.equal(pending.requestId,"original-request");if(submitError)return {error:{code:submitErrorCode,message:submitError}};status=submit;return {result:submit==="applied"?applied():submit==="cancelled"?null:{...identity,status:"unknown"}};
      case "transaction.status":if(hooks.statusDenied)return {error:hooks.statusDenied};return {result:status==="applied"?applied():status==="prepared"||status==="cancelled"?prepared():{...identity,status:"unknown"}};
      default:return undefined;
    }
  };
  return {respond,calls,rows,bump,getPending:()=>pending,markApplied:()=>{status="applied";},markUnknown:()=>{status="unknown";},model:()=>model,hooks};
}
