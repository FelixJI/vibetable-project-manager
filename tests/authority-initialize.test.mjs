import assert from "node:assert/strict";
import { withPlatformSdk } from "./helpers/platform-sdk.mjs";
import test from "node:test";

/**
 * Authority.initialize：恢复标识（storage.get）与模型（model.read）两个只读请求同时发给 SDK，两者都落定才返回；
 * 业务权限与恢复语义与旧串行路径等同——pendingUnknown + 模型 completed 照常补读一次存储；读模失败优先；原先存储异常不吞；
 * 任一失败 / 旧标识 / 旧模型都不提前解除写门禁；手动旧入口 readModel 照常。
 * 真实 Authority；宿主用按次序编排应答（值 / 错误 / 手动兑现）的合成 api，可精确控制发出顺序、返回顺序与失败。
 * 真实 SDK 整链（手动启动 stale / 非法标识 / 修复后补读）见 dom-shell.test.mjs；预热帧提升见 surface-prewarm-shell.test.mjs。
 */
const [{ Authority }, { PluginCapabilityError }] = await withPlatformSdk(() => Promise.all([
  import("../plugin/src/authority.ts"),
  import("@vibetable/plugin-sdk"),
]));

const KEY = "pmvt.pending_transaction.v1";
const completed = { status: "completed", bindings: {} };
const marker = { requestId: "original-request", phase: "prepared" };
/** 与真实 sidecar 一致：绑定失效时 storage.get 经 surfaceInstallation 同样返回 plugin_model_binding_stale。 */
const staleError = () => new PluginCapabilityError("plugin_model_binding_stale", "合成绑定失效拒绝恢复存储");
const storageError = message => new PluginCapabilityError("plugin_storage_failed", message);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/** 手动兑现的应答：测试决定返回顺序（逆序返回）与失败时机。 */
function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

/** 合成宿主：storage.get / model.read 每次调用的应答按调用次序从队列取——deferred 原样兑现；{ value } / { error } 异步给出；
 *  队列空时回退默认（无标识 / completed 模型）。calls 按发出顺序记录。 */
function host({ stored = null, model = completed } = {}) {
  const calls = [];
  const queues = { storage: [], model: [] };
  const reply = (name, fallback) => {
    const next = queues[name].shift();
    if (next?.promise) return next.promise;
    return Promise.resolve().then(() => {
      const item = next ?? {};
      if ("error" in item) throw item.error;
      return "value" in item ? item.value : fallback();
    });
  };
  const api = {
    storage: { get: key => { calls.push({ method: "storage.get", key }); return reply("storage", () => stored); } },
    model: { read: () => { calls.push({ method: "model.read" }); return reply("model", () => model); } },
  };
  return { api, calls, queues, methods: () => calls.map(call => call.method) };
}

test("并发发出：initialize 在同一同步段发出 storage.get 与 model.read（任一应答前两者都已在途），两者都落定才返回；期间写门禁保持关闭", async () => {
  const h = host();
  const storage = deferred(), model = deferred();
  h.queues.storage.push(storage); h.queues.model.push(model);
  const authority = new Authority(h.api);
  let settled = false;
  const init = authority.initialize().then(() => { settled = true; });
  assert.deepEqual(h.methods(), ["storage.get", "model.read"], "调用 initialize 的同一同步段内两个请求都已发出：没有等存储应答再读模型");
  assert.equal(h.calls[0].key, KEY, "恢复标识键不变");
  assert.equal(authority.ready, false, "发出前规则就绪已关闭");
  await tick();
  assert.equal(settled, false, "任一应答前 initialize 不返回");
  // 逆序返回：模型先落定、存储仍在途
  model.resolve(completed);
  await tick(); await tick();
  assert.equal(authority.model, completed, "模型应答即落位：绑定诊断可见");
  assert.equal(settled, false, "只有模型落定：initialize 仍不返回（控件仍由 manager 锁住）");
  assert.equal(authority.ready, false, "写门禁仍关闭");
  storage.resolve(null);
  await init;
  assert.equal(settled, true);
  assert.deepEqual(h.methods(), ["storage.get", "model.read"], "确认无标识：不补读");
  assert.equal(authority.pending, null); assert.equal(authority.pendingUnknown, false);
  assert.equal(authority.rulesReady, false); assert.equal(authority.ready, false, "规则仍需用户显式确认（与旧路径一致）");
});

test("正序与逆序返回等价：存储 stale + 模型 completed 都恰好补读一次存储，补读结果落位", async () => {
  for (const [label, first] of [["存储先落定", "storage"], ["模型先落定（逆序）", "model"]]) {
    const h = host();
    const storage = deferred(), model = deferred();
    h.queues.storage.push(storage, { value: marker }); h.queues.model.push(model);
    const authority = new Authority(h.api);
    const init = authority.initialize();
    if (first === "storage") storage.reject(staleError()); else model.resolve(completed);
    await tick(); await tick();
    assert.deepEqual(h.methods(), ["storage.get", "model.read"], label + "：另一请求未落定前不补读");
    assert.equal(authority.pendingUnknown, first === "storage", label + "：存储被拒即置未知，不当作无待核验");
    if (first === "storage") model.resolve(completed); else storage.reject(staleError());
    await init;
    assert.deepEqual(h.methods(), ["storage.get", "model.read", "storage.get"], label + "：pendingUnknown + completed 恰好补读一次");
    assert.deepEqual(authority.pending, marker, label + "：补读到的标识落位");
    assert.equal(authority.persisted, "prepared"); assert.equal(authority.pendingUnknown, false);
    assert.equal(authority.canDiscard, false, label + "：冷重开的 prepared 记录核验前仍不允许放弃");
    assert.equal(authority.ready, false, label + "：规则确认前写门禁仍关闭");
  }
});

test("补读仍 stale：保持待核验未知、不抛、不再补读；绑定诊断可见、写门禁关闭", async () => {
  const h = host();
  h.queues.storage.push({ error: staleError() }, { error: staleError() });
  const authority = new Authority(h.api);
  await authority.initialize();
  assert.deepEqual(h.methods(), ["storage.get", "model.read", "storage.get"], "只补读一次");
  assert.equal(authority.pendingUnknown, true); assert.equal(authority.pending, null); assert.equal(authority.persisted, null);
  assert.equal(authority.model, completed, "绑定诊断可见");
  assert.equal(authority.ready, false);
});

test("读模失败优先：另一请求仍在途时不在发出处上抛；两者落定后抛读模错误本身、不补读，存储失败的未知保持", async () => {
  const failure = new Error("合成读模失败");
  const broken = storageError("合成存储失败");
  for (const [label, order] of [["读模先失败、存储仍在途", "model"], ["存储先失败、读模后在途", "storage"]]) {
    const h = host();
    const storage = deferred(), model = deferred();
    h.queues.storage.push(storage); h.queues.model.push(model);
    const authority = new Authority(h.api);
    let settled = false;
    const init = authority.initialize().then(() => { settled = true; return null; }, error => { settled = true; return error; });
    if (order === "model") model.reject(failure); else storage.reject(broken);
    await tick(); await tick();
    assert.equal(settled, false, label + "：另一请求未落定前不报错");
    if (order === "model") storage.reject(broken); else model.reject(failure);
    assert.equal(await init, failure, label + "：抛的是读模错误本身（不是存储错误）");
    assert.deepEqual(h.methods(), ["storage.get", "model.read"], label + "：读模失败不补读");
    assert.equal(authority.model, null, label + "：没有旧模型被当作新结果");
    assert.equal(authority.pendingUnknown, true, label + "：存储失败的未知保持，不当作无待核验");
    assert.equal(authority.rulesReady, false); assert.equal(authority.ready, false, label + "：写门禁关闭");
  }
});

test("原先存储异常不吞：模型 completed 时先补读一次，补读成功仍抛原存储错误；补读失败抛补读的错误；模型未 completed 不补读直接抛原错误", async () => {
  const failure = storageError("合成存储失败");
  const recovered = host();
  recovered.queues.storage.push({ error: failure }, { value: marker });
  const authority = new Authority(recovered.api);
  await assert.rejects(authority.initialize(), error => error === failure, "补读成功后原存储错误仍原样上抛");
  assert.deepEqual(recovered.methods(), ["storage.get", "model.read", "storage.get"], "completed 模型下照常补读一次");
  assert.deepEqual(authority.pending, marker); assert.equal(authority.pendingUnknown, false, "补读成功已解除未知");
  assert.equal(authority.ready, false, "规则确认前写门禁仍关闭");
  // 补读仍失败：与旧路径一致，补读的错误直接上抛（readModel 内补读同样直接抛），未知保持
  const still = storageError("合成补读仍失败");
  const broken = host();
  broken.queues.storage.push({ error: failure }, { error: still });
  const other = new Authority(broken.api);
  await assert.rejects(other.initialize(), error => error === still, "补读失败抛补读的错误");
  assert.equal(other.pendingUnknown, true); assert.equal(other.pending, null); assert.equal(other.ready, false);
  // 模型未 completed：没有补读，原存储错误直接上抛
  const unconfigured = host({ model: { status: "unconfigured", bindings: {} } });
  unconfigured.queues.storage.push({ error: failure });
  await assert.rejects(new Authority(unconfigured.api).initialize(), error => error === failure);
  assert.deepEqual(unconfigured.methods(), ["storage.get", "model.read"], "模型未 completed 不补读");
});

test("非法标识：保留现场、置未知并报错；模型 completed 时补读仍非法 → 报错、不再放宽、不再补读", async () => {
  const invalid = { requestId: "   ", phase: "prepared" };
  const h = host();
  h.queues.storage.push({ value: invalid }, { value: invalid });
  const authority = new Authority(h.api);
  await assert.rejects(authority.initialize(), /事务恢复标识无效/);
  assert.deepEqual(h.methods(), ["storage.get", "model.read", "storage.get"], "completed 模型下照常补读一次");
  assert.equal(authority.pendingUnknown, true); assert.equal(authority.pending, null);
  assert.equal(authority.ready, false);
  // 模型未 completed：不补读，非法标识错误直接上抛
  const stale = host({ model: { status: "stale", bindings: {}, diagnostics: [] } });
  stale.queues.storage.push({ value: invalid });
  await assert.rejects(new Authority(stale.api).initialize(), /事务恢复标识无效/);
  assert.deepEqual(stale.methods(), ["storage.get", "model.read"]);
});

test("旧标识 / 旧模型不提前解除写门禁：再次 initialize 在发出请求的同一同步段关闭规则就绪，旧标识保留到存储应答为止", async () => {
  const h = host();
  const authority = new Authority(h.api);
  // 模拟上一轮：模型完成、规则已确认、有一份旧的 submitted 标识
  authority.model = completed; authority.rulesReady = true;
  authority.pending = { requestId: "old-request", phase: "submitted" }; authority.persisted = "submitted";
  assert.equal(authority.ready, true, "前置：上一轮写门禁是开着的（有待核验时另由 pending 拦截）");
  const storage = deferred();
  h.queues.storage.push(storage);
  const init = authority.initialize();
  assert.equal(authority.ready, false, "发出请求的同一同步段内规则就绪已关闭");
  assert.equal(authority.pending.requestId, "old-request", "旧标识保留到存储应答为止，不提前清空");
  await tick(); await tick();
  assert.equal(authority.model, completed, "新模型已落位");
  assert.equal(authority.ready, false, "存储仍在途：写门禁保持关闭");
  assert.equal(authority.pending.requestId, "old-request");
  storage.resolve(null);
  await init;
  assert.equal(authority.pending, null, "确认无标识后才清空");
  assert.equal(authority.pendingUnknown, false);
  assert.equal(authority.rulesReady, false); assert.equal(authority.ready, false, "规则就绪需重新确认");
});

test("手动旧入口照常：readModel 在 pendingUnknown + completed 时补读一次存储；无未知或模型未 completed 时不碰存储", async () => {
  const h = host();
  const authority = new Authority(h.api);
  assert.equal(await authority.readModel(), completed);
  assert.deepEqual(h.methods(), ["model.read"], "无未知：手动读模不碰存储");
  authority.pendingUnknown = true;
  h.queues.storage.push({ value: marker });
  assert.equal(await authority.readModel(), completed);
  assert.deepEqual(h.methods(), ["model.read", "model.read", "storage.get"], "pendingUnknown + completed：先重读技术 pending 再允许写入");
  assert.deepEqual(authority.pending, marker); assert.equal(authority.pendingUnknown, false);
  authority.pendingUnknown = true;
  h.queues.model.push({ value: { status: "stale", bindings: {}, diagnostics: [] } });
  await authority.readModel();
  assert.deepEqual(h.methods(), ["model.read", "model.read", "storage.get", "model.read"], "模型未 completed（如仍失效）：不补读，未知保持");
  assert.equal(authority.pendingUnknown, true);
});
