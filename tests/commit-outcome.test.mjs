import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  COMMIT_CONFLICT_CODES, COMMIT_GUARD_CODES, COMMIT_REJECTION_CODES, RecoveryPersistenceError,
  appliedCleanupFailure, commitOutcome, describeCommitFailure, describeRefreshFailure, discardCleanupFailure, notCommittedRecordFailure, unknownRecordFailure, unsentRecordFailure,
} from "../plugin/src/commit-outcome.ts";

/**
 * 提交结果分类（plugin/src/commit-outcome.ts）与固定宿主拒绝目录的一致性：
 * 目录文件 sidecar/internal/app/surface_commit_rejections.json 由 Go（plugin_surface_api.go:184-200）与 C#（PluginSurfaceApi.cs:576 附近）
 * 同源嵌入；只有 methods 含 transaction.commit 的 scope 内的码才带 not-committed 透传到插件，其余一律改报 plugin_commit_unknown。
 * 分类边界：commitOutcome 只用于 transaction.commit 自己抛出的错误；刷新阶段与恢复标识（storage）失败不进入分类。
 */
const catalogFile = fileURLToPath(new URL("../.platform/vibetable/sidecar/internal/app/surface_commit_rejections.json", import.meta.url));
const catalogScopes = JSON.parse(readFileSync(catalogFile, "utf8"));
const commitCatalog = new Set(catalogScopes.filter(scope => scope.methods.includes("transaction.commit")).flatMap(scope => scope.codes));
const HOST_MESSAGE = "插件请求未完成。";
const hostError = code => Object.assign(new Error(HOST_MESSAGE), { code });

test("插件拒绝码集合与固定宿主目录（methods 含 transaction.commit 的 scope 合并）完全一致", () => {
  assert.ok(commitCatalog.size >= 70, "目录文件应包含完整的 transaction.commit scope");
  assert.deepEqual([...COMMIT_REJECTION_CODES].sort(), [...commitCatalog].sort());
  for (const code of COMMIT_CONFLICT_CODES) assert.ok(code === "plugin_write_conflict" || commitCatalog.has(code), `冲突码必须在宿主目录内：${code}`);
  for (const code of COMMIT_GUARD_CODES) assert.ok(commitCatalog.has(code), `守卫码必须在宿主目录内：${code}`);
  // 目录外、宿主会改报 plugin_commit_unknown 的码，插件不得自行当作拒绝
  for (const code of ["transaction.unknown", "transaction.authority_unavailable", "mutation.storage.failed", "plugin_commit_unknown", "plugin_write_conflict"])
    assert.equal(commitCatalog.has(code), false, `${code} 不应在 transaction.commit 目录内`);
});

test("commitOutcome：目录内的码逐码证实为冲突 / 拒绝，目录外与无 code 一律 unknown，不按 mutation.* / transaction.* 前缀归类", () => {
  assert.equal(commitOutcome(hostError("plugin_cancel_requested")), "cancelled");
  for (const code of commitCatalog) {
    const outcome = commitOutcome(hostError(code));
    assert.ok(outcome === "conflict" || outcome === "rejected", `${code} → ${outcome}`);
  }
  assert.equal(commitOutcome(hostError("mutation.digest_conflict")), "conflict");
  assert.equal(commitOutcome(hostError("mutation.revision_conflict")), "conflict");
  assert.equal(commitOutcome(hostError("mutation.schema_revision_conflict")), "conflict");
  assert.equal(commitOutcome(hostError("mutation.record.not_found")), "rejected");
  assert.equal(commitOutcome(hostError("plugin_guard_required")), "rejected");
  // 同前缀但不在目录内：必须保持未知（封闭），这正是“不要无条件把 mutation.* 归为拒绝”的边界
  for (const code of ["mutation.storage.failed", "mutation.unknown_code", "mutation.digest_mismatch_future", "transaction.unknown", "transaction.authority_unavailable", "transaction.future_code", "plugin_commit_unknown", "plugin_request_failed", "plugin_transport_failed"])
    assert.equal(commitOutcome(hostError(code)), "unknown", code);
  assert.equal(commitOutcome(new Error("原请求状态未知，只能继续查询，不能重提")), "unknown");
  assert.equal(commitOutcome(null), "unknown"); assert.equal(commitOutcome("x"), "unknown");
  assert.equal(commitOutcome({ code: ["mutation.digest_conflict"] }), "unknown", "非字符串 code 不算目录码");
});

test("describeCommitFailure（preview / submit）：目录码证明未写入，带 拒绝码：宿主说明 与阶段匹配的下一步；submit 阶段不说“输入已保留”（可能冷重开）", () => {
  // submit 阶段的宿主错误只会在内存已锁定为 submitted（发送之后）到达
  for (const [stage, phase] of [["preview", null], ["submit", "submitted"]]) {
    const conflict = describeCommitFailure(hostError("mutation.digest_conflict"), stage, phase);
    assert.equal(conflict.outcome, "conflict"); assert.equal(conflict.stage, stage); assert.equal(conflict.code, "mutation.digest_conflict");
    assert.ok(conflict.message.includes(`（mutation.digest_conflict：${HOST_MESSAGE}）`), conflict.message);
    assert.match(conflict.message, /未写入业务数据/); assert.match(conflict.message, /已被修改/);
    assert.doesNotMatch(conflict.message, /结果未知|自动重提/);
    if (stage === "preview") { assert.match(conflict.message, /^宿主拒绝生成预览，未写入业务数据/); assert.match(conflict.message, /输入已保留，请刷新数据并核对来源后重新预览。$/); }
    else {
      assert.match(conflict.message, /^宿主明确拒绝提交，未写入业务数据/); assert.match(conflict.message, /旧预览已失效，不能直接重提/);
      assert.match(conflict.message, /「放弃预览」，再返回业务页刷新数据，核对最新来源后重新预览并确认。$/);
      assert.doesNotMatch(conflict.message, /输入已保留|表单保留/, "submit 阶段可能来自冷重开，不得宣称输入已保留");
    }
    const rule = describeCommitFailure(hostError("transaction.unique_violation"), stage, phase);
    assert.equal(rule.outcome, "rejected"); assert.match(rule.message, /业务规则或关联记录校验未通过/); assert.match(rule.message, /transaction\.unique_violation：/);
    const guard = describeCommitFailure(hostError("plugin_write_denied"), stage, phase);
    assert.equal(guard.outcome, "rejected"); assert.match(guard.message, /权限、能力或并发守卫未满足/); assert.match(guard.message, /plugin_write_denied：/);
  }
  assert.match(describeCommitFailure(hostError("plugin_write_conflict"), "preview", null).message, /输入已保留，请刷新数据并核对来源后重新预览。$/);
});

test("宿主明确拒绝规则读取超限时指出工作区占用，状态未知仍只核验原请求", () => {
  const limit = hostError("transaction.read_budget_exceeded");
  const failed = describeCommitFailure(limit, "submit", "submitted");
  assert.equal(failed.outcome, "rejected");
  assert.match(failed.message, /明确拒绝提交，未写入业务数据.*前后.*容量.*工作区管理员/);
  assert.doesNotMatch(failed.message, /输入已保留|再确认|自动重提/);
  const refresh = describeCommitFailure(limit, "refresh", "submitted");
  assert.match(refresh.message, /原请求状态未知.*查询原请求/);
  assert.doesNotMatch(refresh.message, /未写入业务数据|拒绝提交|放弃预览/);
  const uncertain = describeCommitFailure(new Error("transaction.read_budget_exceeded"), "submit", "submitted");
  assert.equal(uncertain.outcome, "unknown");
  assert.match(uncertain.message, /提交结果未知/);
});

test("describeCommitFailure（refresh）：不套用 commit 分类——目录码也只陈述“本步没有发送提交”，不说未写入 / 拒绝 / 输入已保留", () => {
  for (const code of ["plugin_read_denied", "plugin_cursor_stale", "mutation.digest_conflict", "plugin_transport_failed"]) {
    const refresh = describeCommitFailure(hostError(code), "refresh", "prepared");
    assert.equal(refresh.outcome === "unknown" ? "unknown" : refresh.outcome, commitOutcome(hostError(code)), "outcome 字段仍如实反映目录分类，供调用方判断");
    assert.match(refresh.message, /^本次重新核验没有发送提交，原预览已清除，不能直接确认（/);
    assert.ok(refresh.message.includes(`${code}：${HOST_MESSAGE}`), refresh.message);
    assert.match(refresh.message, /可稍后再「刷新预览」或「核验保存结果」。$/);
    assert.doesNotMatch(refresh.message, /未写入业务数据|拒绝|结果未知|输入已保留|「放弃预览」/, `${code} 在刷新阶段没有 not-committed 保证`);
  }
});

test("describeRefreshFailure：以宿主状态 prepared 为原请求状态的唯一依据；目录码只解释原因（来源已改），不代表 commit 的未写入证明", () => {
  const conflict = describeRefreshFailure(hostError("mutation.digest_conflict"));
  assert.match(conflict, /^重新核验预览未完成（mutation\.digest_conflict：插件请求未完成。）：预览所依据的来源记录或表结构已被修改；宿主查询原请求状态为 prepared（尚未提交）。/);
  assert.match(conflict, /原预览已清除，不能直接确认。请到设置「放弃预览」，再返回业务页刷新数据，核对最新来源后重新预览并确认。$/);
  assert.doesNotMatch(conflict, /未写入业务数据|拒绝提交|输入已保留/);
  const guard = describeRefreshFailure(hostError("plugin_guard_required"));
  assert.match(guard, /^重新核验预览未完成（plugin_guard_required：插件请求未完成。）；宿主查询原请求状态为 prepared（尚未提交）。/);
  assert.match(describeRefreshFailure(new Error("合成传输中断")), /^重新核验预览未完成（合成传输中断）；宿主查询原请求状态为 prepared（尚未提交）。/, "无 code 的错误保留原说明");
});

test("describeCommitFailure：结果未知（submitted）只允许查询原请求；发送前失败（prepared）不看错误码一律“未发送”；取消不是“预览已失效”", () => {
  const unknown = describeCommitFailure(hostError("plugin_commit_unknown"), "submit", "submitted");
  assert.equal(unknown.outcome, "unknown");
  assert.match(unknown.message, /^提交结果未知，尚不能确认是否已写入（plugin_commit_unknown：插件请求未完成。）/); assert.match(unknown.message, /不会自动重提，请勿重复提交。$/);
  assert.doesNotMatch(unknown.message, /未写入业务数据|放弃|刷新预览|输入已保留/);
  // 目录外的码（宿主固定版本会改报 plugin_commit_unknown，这里证明插件自身也不会放行）
  assert.match(describeCommitFailure(hostError("mutation.storage.failed"), "submit", "submitted").message, /^提交结果未知，尚不能确认是否已写入（mutation\.storage\.failed：/);
  // 无 code 的内部错误：保留原说明
  const inner = describeCommitFailure(new Error("原请求状态未知，只能继续查询，不能重提"), "submit", "submitted");
  assert.match(inner.message, /^提交结果未知，尚不能确认是否已写入（原请求状态未知，只能继续查询，不能重提）/);
  // 发送前失败（内存仍 prepared = 没有任何提交被发出）：无论错误码是否在目录内都不能按宿主 commit 解释——
  // plugin_read_denied / plugin_cursor_stale 也会从本地存储路径（storage.set）来，必须仍是“未发送”。
  for (const code of ["plugin_storage_failed", "plugin_read_denied", "plugin_cursor_stale", "mutation.digest_conflict"]) {
    const unsent = describeCommitFailure(hostError(code), "submit", "prepared");
    assert.match(unsent.message, new RegExp(`^本次提交没有发送，业务数据未写入（${code.replace(".", "\\.")}：插件请求未完成。）。可稍后再次确认保存。$`));
    assert.doesNotMatch(unsent.message, /拒绝|权限|预览已失效|结果未知|输入已保留/);
  }
  assert.match(describeCommitFailure(hostError("plugin_transport_failed"), "preview", null).message, /^本次生成预览未完成，没有发送提交，业务数据未写入（plugin_transport_failed：/);
  // 写入前取消：同一预览保留、可再次确认；不得显示“预览已失效”
  const cancelled = describeCommitFailure(hostError("plugin_cancel_requested"), "submit", "submitted");
  assert.equal(cancelled.outcome, "cancelled"); assert.match(cancelled.message, /^宿主在写入前取消了本次确认，未写入业务数据（plugin_cancel_requested：插件请求未完成。）。同一预览保留，可再次确认或显式放弃。$/);
  assert.doesNotMatch(cancelled.message, /预览已失效|拒绝/);
  assert.match(describeCommitFailure(hostError("plugin_cancel_requested"), "preview", null).message, /^宿主取消了本次预览，未写入业务数据（plugin_cancel_requested：/);
});

test("RecoveryPersistenceError：宿主证据、持久化失败与后果分开陈述；无 code，commitOutcome 视为 unknown，绝不进入目录分类", () => {
  const cause = hostError("plugin_read_denied");
  const applied = appliedCleanupFailure(cause);
  assert.ok(applied instanceof RecoveryPersistenceError); assert.equal(applied.evidence, "applied"); assert.equal(applied.cause, cause); assert.equal(applied.name, "RecoveryPersistenceError");
  assert.match(applied.message, /^宿主已确认保存应用（回执已保留），但本地恢复标识清除失败（plugin_read_denied：插件请求未完成。）。清理前只能到设置「核验保存结果」重试清理，不能发起新的保存；重开后也会先要求核验原请求状态。$/);
  const unknown = unknownRecordFailure(new Error("合成写盘失败"));
  assert.equal(unknown.evidence, "unknown"); assert.match(unknown.message, /^原请求结果未知，本会话已锁定（不能放弃、不能提交，只能查询原请求），但本地恢复标识写入失败（合成写盘失败）。重开后会从旧记录恢复：请先到设置「核验保存结果」查询原请求，核验前不要重复提交。$/);
  const locked = notCommittedRecordFailure(cause, true, { code: "mutation.digest_conflict", message: HOST_MESSAGE, kind: "rejected" });
  assert.equal(locked.evidence, "not-committed"); assert.match(locked.message, /^宿主已明确拒绝本次提交，未写入业务数据（mutation\.digest_conflict：插件请求未完成。），但本地恢复标识写回失败（plugin_read_denied：插件请求未完成。）。为避免重复提交，本会话仍只能「核验保存结果」，不能放弃或再次提交。$/);
  // 写入前取消后写回失败：陈述的是取消（不是拒绝），没有码（null 回执）时不编造
  const cancelLocked = notCommittedRecordFailure(cause, true, { code: "plugin_cancel_requested", message: "用户取消", kind: "cancelled" });
  assert.match(cancelLocked.message, /^宿主在写入前取消了本次确认，未写入业务数据（plugin_cancel_requested：用户取消），但本地恢复标识写回失败（plugin_read_denied：插件请求未完成。）。为避免重复提交，本会话仍只能「核验保存结果」，不能放弃或再次提交。$/);
  const nullLocked = notCommittedRecordFailure(cause, true, { code: "", message: "", kind: "cancelled" });
  assert.match(nullLocked.message, /^宿主在写入前取消了本次确认，未写入业务数据，但本地恢复标识写回失败（plugin_read_denied：插件请求未完成。）。/);
  const unlocked = notCommittedRecordFailure(cause, false, { code: "", message: "", kind: "cancelled" });
  assert.match(unlocked.message, /^本地恢复标识更新失败（plugin_read_denied：插件请求未完成。）。原请求仍未提交，原预览已清除，不能直接确认；可到设置「放弃预览」或稍后再次「刷新预览」。$/);
  const discard = discardCleanupFailure(cause);
  assert.equal(discard.evidence, "not-committed"); assert.match(discard.message, /^放弃未完成：本地恢复标识清除失败（plugin_read_denied：插件请求未完成。）。原请求仍未提交，可稍后再次「放弃预览」。$/);
  // 发送前的 submitted 标识写盘失败：本地存储路径的独立阶段错误（不是宿主拒绝，与码是否在目录内无关）
  const unsent = unsentRecordFailure(hostError("plugin_read_denied"));
  assert.equal(unsent.evidence, "unsent"); assert.equal(unsent.cause?.code, "plugin_read_denied");
  assert.match(unsent.message, /^本次提交没有发送，业务数据未写入：本地恢复标识写入失败（plugin_read_denied：插件请求未完成。）。同一预览已保留，可稍后再次确认保存。$/);
  assert.match(unsentRecordFailure(hostError("plugin_storage_failed")).message, /^本次提交没有发送，业务数据未写入：本地恢复标识写入失败（plugin_storage_failed：插件请求未完成。）。同一预览已保留，可稍后再次确认保存。$/);
  for (const error of [applied, unknown, locked, cancelLocked, nullLocked, unlocked, discard, unsent]) {
    assert.equal(commitOutcome(error), "unknown", "恢复标识失败没有 code，不能被当成宿主拒绝");
    assert.equal(error.code, undefined);
    for (const message of [error.message]) assert.doesNotMatch(message, /输入已保留|结果未知，尚不能确认/);
  }
});
