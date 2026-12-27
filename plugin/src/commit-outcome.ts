/**
 * 固定宿主“提交是否已写入”的契约（desktop PluginSurfaceApi.cs:576 附近 + sidecar plugin_surface_api.go:150-200，
 * 目录文件 sidecar/internal/app/surface_commit_rejections.json，由 Go 与 C# 同源嵌入）：
 * - 只有目录内的拒绝码在 transaction.commit 上带 commitOutcome=not-committed 透传到插件；
 * - 目录外的码，以及宿主拿不到“未写入”证明的情形（已有 PocketBase 回执 / 回应丢失 / 超时）一律改报 plugin_commit_unknown。
 * 因此这里逐码列明宿主目录（tests/commit-outcome.test.mjs 与固定宿主源码交叉核对），不按 mutation.* / transaction.* 前缀一概而论。
 *
 * 分类边界（必须遵守，否则会向用户误报“未写入”）：
 * - commitOutcome / describeCommitFailure(stage="submit") 只用于 transaction.commit 自己抛出的 PluginCapabilityError；
 * - 刷新（status / preview refresh）阶段的错误不带 not-committed 保证（事务 stale 可能代表另一方已提交），只按“本步没有发送提交”陈述；
 * - 恢复标识的读 / 写 / 删除失败用 RecoveryPersistenceError 单独陈述，不进入目录分类；
 * - 发送前的 submitted 标识写盘失败（RecoveryPersistenceError evidence="unsent"）：没有发送提交，预览保留可再次确认；内存仍为 prepared 时
 *   describeCommitFailure(stage="submit") 一律按“未发送”陈述，不看错误码（目录内的 plugin_read_denied / plugin_cursor_stale 也会从本地存储路径来）；
 * - 插件自己持久化的恢复阶段（submitted）才是“结果未知”的最终依据。
 * 本模块不引用 SDK 运行时，仅按错误对象的 code 字符串分类，可直接在 Node 下测试。
 */
/** 设置页按钮与各业务页的恢复指引使用同一组名称。 */
export const SAVE_ACTIONS = {
  configure: "确认保存校验", submit: "确认保存", recover: "核验保存结果", refresh: "刷新预览", discard: "放弃预览",
} as const;

export type CommitOutcome = "cancelled" | "conflict" | "rejected" | "unknown";
/** preview = 首次生成预览（总是由本会话表单发起）；submit = 确认提交；refresh = 对原请求重新核验（可能来自冷重开，没有原表单）。 */
export type CommitStage = "preview" | "submit" | "refresh";
export interface CommitFailure { readonly outcome: CommitOutcome; readonly stage: CommitStage; readonly code: string; readonly message: string }
/** 宿主“未写入”证据的形状：cancelled = 写入前取消（transaction.submit 返回 null 或 plugin_cancel_requested，null 时没有码）；rejected = 目录拒绝。 */
export interface CommitProof { readonly code: string; readonly message: string; readonly kind: "cancelled" | "rejected" }

/** 宿主拒绝目录：methods 含 transaction.commit 的两个 scope 合并（共 74 码）。只有这些码能证明“未写入”。 */
export const COMMIT_REJECTION_CODES: ReadonlySet<string> = new Set([
  // scope 1（methods: mutation.commit / transaction.commit / transaction.configure）
  "plugin_read_denied",
  "plugin_write_denied",
  "plugin_cursor_stale",
  "plugin_api_unsupported",
  "plugin_capability_invalid",
  "plugin_guard_required",
  "plugin_audit_invalid",
  "mutation.relation.restricted",
  // 固定宿主插件字段保护：写入受保护字段 / 保护账本读不到时 fail-closed，都在 transaction.commit 上带 not-committed 证据（是明确拒绝，不是 unknown，不进「核验保存结果」）
  "mutation.field_protected",
  "mutation.field_protection.unavailable",
  "mutation.digest_conflict",
  "mutation.revision_conflict",
  "mutation.schema_revision_conflict",
  "mutation.idempotency_conflict",
  "mutation.record.not_found",
  "mutation.relation.cardinality",
  "mutation.relation.reciprocal_cardinality",
  "mutation.relation.target_not_found",
  "transaction.binding_stale",
  "transaction.decimal_mapping_invalid",
  "transaction.reference_mapping_invalid",
  "transaction.rule_budget_exceeded",
  "transaction.read_budget_exceeded",
  "transaction.decimal_invalid",
  "transaction.decimal_overflow",
  "transaction.decimal_noncanonical",
  "transaction.decimal_scale_mismatch",
  "transaction.decimal_sign_violation",
  "transaction.unique_null",
  "transaction.unique_violation",
  "transaction.reference_violation",
  "transaction.at_most_one_violation",
  "transaction.conservation_violation",
  "transaction.balance_violation",
  "transaction.same_target_violation",
  "transaction.state_invalid",
  "transaction.state_frozen",
  "transaction.state_transition_denied",
  "transaction.parent_frozen",
  "transaction.reservation_invalid",
  "transaction.reservation_exhausted",
  "transaction.reservation_exceeded",
  "transaction.reservation_released",
  "transaction.reservation_frozen",
  "transaction.reservation_transfer_invalid",
  "transaction.reservation_plan_required",
  "transaction.reversal_invalid",
  "transaction.reversal_mismatch",
  "transaction.reversal_exceeded",
  "transaction.allocation_invalid",
  "transaction.allocation_mismatch",
  "transaction.allocation_exceeded",
  "transaction.settlement_invalid",
  "transaction.settlement_exceeded",
  "transaction.evidence_invalid",
  "transaction.evidence_frozen",
  "transaction.evidence_required",
  "transaction.evidence_reused",
  // scope 2（methods: transaction.commit / transaction.configure）
  "transaction.plan_stale",
  "transaction.request_invalid",
  "transaction.declaration_invalid",
  "transaction.model_required",
  "transaction.configuration_denied",
  "transaction.configuration_conflict",
  "transaction.configuration_required",
  "transaction.plan_invalid",
  "transaction.operation_invalid",
  "transaction.duplicate_row",
  "transaction.id_required",
  "transaction.budget_exceeded",
  "transaction.result_budget_exceeded",
  "transaction.input_conflict",
  "transaction.relation_conflict",
  "transaction.reference_invalid",
]);

/** 预览所依据的来源行 / 表结构在预览后被修改（sidecar internal/mutation/apply.go 的 expectedDigest / expectedRevision / schemaRevision 校验）。
 *  plugin_write_conflict 是插件早期使用的同类并发码（预览阶段由宿主直接返回，不在提交目录内）。 */
export const COMMIT_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "mutation.digest_conflict", "mutation.revision_conflict", "mutation.schema_revision_conflict", "mutation.idempotency_conflict", "plugin_write_conflict",
]);
/** 权限 / 能力 / 审计 / 并发守卫类明确拒绝。 */
export const COMMIT_GUARD_CODES: ReadonlySet<string> = new Set([
  "plugin_read_denied", "plugin_write_denied", "plugin_cursor_stale", "plugin_guard_required",
  "plugin_api_unsupported", "plugin_capability_invalid", "plugin_audit_invalid",
]);

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
};
const detailOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** 按宿主目录逐码分类；没有 code 的错误与非目录码一律视为 unknown（不能证明未写入）。只用于 transaction.commit 抛出的错误。 */
export function commitOutcome(error: unknown): CommitOutcome {
  const code = errorCode(error);
  if (code === "plugin_cancel_requested") return "cancelled";
  if (COMMIT_CONFLICT_CODES.has(code)) return "conflict";
  return COMMIT_REJECTION_CODES.has(code) ? "rejected" : "unknown";
}

/** 恢复标识（storage.get/set/delete）读改失败：宿主证据已经到位（evidence），本会话状态已按证据锁定，只是没能落盘；
 *  重开后会从旧记录恢复，必须先核验原请求状态。不属于宿主对 commit 的拒绝，绝不进入目录分类。
 *  evidence="unsent"：发送前的 submitted 标识写盘失败，没有任何提交被发出（预览保留，可再次确认）。 */
export class RecoveryPersistenceError extends Error {
  readonly evidence: "applied" | "unknown" | "not-committed" | "unsent";
  readonly cause: unknown;
  constructor(evidence: "applied" | "unknown" | "not-committed" | "unsent", cause: unknown, message: string) {
    super(message);
    this.name = "RecoveryPersistenceError";
    this.evidence = evidence;
    this.cause = cause;
  }
}
const causeText = (cause: unknown): string => {
  const code = errorCode(cause);
  return `${code ? `${code}：` : ""}${detailOf(cause)}`;
};
/** 宿主证据已确认 applied，但恢复标识清除失败：回执保留，本会话只允许核验（重试清理）。 */
export function appliedCleanupFailure(cause: unknown): RecoveryPersistenceError {
  return new RecoveryPersistenceError("applied", cause, `宿主已确认保存应用（回执已保留），但本地恢复标识清除失败（${causeText(cause)}）。清理前只能到设置「${SAVE_ACTIONS.recover}」重试清理，不能发起新的保存；重开后也会先要求核验原请求状态。`);
}
/** 宿主证据为结果未知，本会话已在内存锁定，但 submitted 标识写盘失败：重开后从旧记录恢复，仍先核验。 */
export function unknownRecordFailure(cause: unknown): RecoveryPersistenceError {
  return new RecoveryPersistenceError("unknown", cause, `原请求结果未知，本会话已锁定（不能放弃、不能提交，只能查询原请求），但本地恢复标识写入失败（${causeText(cause)}）。重开后会从旧记录恢复：请先到设置「${SAVE_ACTIONS.recover}」查询原请求，核验前不要重复提交。`);
}
/** 发送前 submitted 标识写盘失败：本地存储路径的独立阶段错误，没有发送提交，同一预览保留可再次确认；不是宿主拒绝（无论错误码是否在目录内）。 */
export function unsentRecordFailure(cause: unknown): RecoveryPersistenceError {
  return new RecoveryPersistenceError("unsent", cause, `本次提交没有发送，业务数据未写入：本地恢复标识写入失败（${causeText(cause)}）。同一预览已保留，可稍后再次确认保存。`);
}
/** 宿主证据为未提交（写入前取消 / 目录拒绝），但 prepared 标识写盘失败；locked = 内存仍保持 submitted（只允许查询）。 */
export function notCommittedRecordFailure(cause: unknown, locked: boolean, proof: CommitProof): RecoveryPersistenceError {
  const evidence = proof.kind === "cancelled"
    ? `宿主在写入前取消了本次确认，未写入业务数据${proof.code ? `（${proof.code}：${proof.message}）` : ""}`
    : `宿主已明确拒绝本次提交，未写入业务数据（${proof.code}：${proof.message}）`;
  return new RecoveryPersistenceError("not-committed", cause, locked
    ? `${evidence}，但本地恢复标识写回失败（${causeText(cause)}）。为避免重复提交，本会话仍只能「${SAVE_ACTIONS.recover}」，不能放弃或再次提交。`
    : `本地恢复标识更新失败（${causeText(cause)}）。原请求仍未提交，原预览已清除，不能直接确认；可到设置「${SAVE_ACTIONS.discard}」或稍后再次「${SAVE_ACTIONS.refresh}」。`);
}
/** 放弃时恢复标识清除失败：原请求仍未提交，可重试放弃。 */
export function discardCleanupFailure(cause: unknown): RecoveryPersistenceError {
  return new RecoveryPersistenceError("not-committed", cause, `放弃未完成：本地恢复标识清除失败（${causeText(cause)}）。原请求仍未提交，可稍后再次「${SAVE_ACTIONS.discard}」。`);
}

const restartPreview = `请到设置「${SAVE_ACTIONS.discard}」，再返回业务页刷新数据，核对最新来源后重新预览并确认。`;
const REASONS = {
  conflict: { why: "预览所依据的来源记录或表结构已被修改，旧预览已失效，不能直接重提", hint: restartPreview },
  guard: { why: "权限、能力或并发守卫未满足", hint: `请到设置确认权限后「${SAVE_ACTIONS.refresh}」再确认，或「${SAVE_ACTIONS.discard}」后重新预览。` },
  capacity: { why: "工作区在写入前后需要核对的数据超过宿主容量", hint: `请在设置「${SAVE_ACTIONS.discard}」，缩小本次范围后重新预览。仍超限时请联系工作区管理员核查已有记录和规则占用。` },
  rule: { why: "业务规则或关联记录校验未通过", hint: `请按提示修正后在设置「${SAVE_ACTIONS.discard}」并重新预览，或「${SAVE_ACTIONS.refresh}」后再确认。` },
} as const;
const reasonOf = (code: string): keyof typeof REASONS => {
  if (code === "transaction.read_budget_exceeded") return "capacity";
  return COMMIT_CONFLICT_CODES.has(code) ? "conflict" : COMMIT_GUARD_CODES.has(code) ? "guard" : "rule";
};
const PREVIEW_STEPS: Record<keyof typeof REASONS, string> = {
  conflict: "输入已保留，请刷新数据并核对来源后重新预览。",
  guard: "输入已保留；请在设置确认权限后重新预览。",
  capacity: "输入已保留。请先缩小本次范围。仍超限时请联系工作区管理员核查已有记录和规则占用。",
  rule: "输入已保留；请核对后重新预览，或先刷新再试。",
};

export function previewNextStep(code: unknown): string {
  return PREVIEW_STEPS[typeof code === "string" ? reasonOf(code) : "rule"];
}

/**
 * 把失败翻译成明确、可操作的提示。三条边界：
 * - stage="submit" 且目录内的码：宿主明确拒绝 commit，已证明未写入（唯一可以这样说的地方）；
 * - stage="submit" 且 phase≠submitted：提交尚未发送（Authority 在发送前就把内存锁定为 submitted），一律按“未发送”陈述，不看错误码；
 * - stage="submit" 且 unknown：phase=submitted → 结果未知，只允许查询原请求；
 * - stage="refresh"：重新核验只发 status / preview，本步没有发送提交；不按目录码推断原请求是否写入（事务 stale 可能代表另一方已提交）；
 * - stage="preview"：首次预览由本会话表单发起，可以说明输入已保留。
 * submit / refresh 阶段不说“输入已保留”：冷重开只有 requestId / phase，没有原表单。
 */
export function describeCommitFailure(error: unknown, stage: CommitStage, phase: "prepared" | "submitted" | null): CommitFailure {
  const outcome = commitOutcome(error);
  const code = errorCode(error), detail = detailOf(error);
  const evidence = `（${code ? `${code}：` : ""}${detail}）`;
  let message: string;
  if (stage === "refresh") {
    const next = phase === "submitted"
      ? `原请求状态未知，只能「${SAVE_ACTIONS.recover}」查询原请求，不会自动重提。`
      : `可稍后再「${SAVE_ACTIONS.refresh}」或「${SAVE_ACTIONS.recover}」。`;
    message = `本次重新核验没有发送提交，原预览已清除，不能直接确认${evidence}。${next}`;
  } else if (stage === "submit" && (phase !== "submitted" || outcome === "unknown")) {
    message = phase === "submitted"
      ? `提交结果未知，尚不能确认是否已写入${evidence}。请到设置「${SAVE_ACTIONS.recover}」查询原请求；不会自动重提，请勿重复提交。`
      : `本次提交没有发送，业务数据未写入${evidence}。可稍后再次确认保存。`;
  } else if (outcome === "unknown") {
    message = `本次生成预览未完成，没有发送提交，业务数据未写入${evidence}。${PREVIEW_STEPS.rule}`;
  } else if (outcome === "cancelled") {
    // 写入前取消：不是拒绝，也不是“预览已失效”——提交阶段的同一预览保留，可再次确认。
    message = stage === "submit"
      ? `宿主在写入前取消了本次确认，未写入业务数据${evidence}。同一预览保留，可再次确认或显式放弃。`
      : `宿主取消了本次预览，未写入业务数据${evidence}。输入已保留；可重新预览。`;
  } else {
    const reason = reasonOf(code);
    const { why } = REASONS[reason];
    const hint = stage === "preview" ? PREVIEW_STEPS[reason] : REASONS[reason].hint;
    const action = stage === "preview" ? "拒绝生成预览" : "明确拒绝提交";
    message = `宿主${action}，未写入业务数据${evidence}：${why}。${hint}`;
  }
  return { outcome, stage, code, message };
}

/** 重新核验预览（transaction.preview refresh）失败后的提示：宿主状态查询已确认原请求仍为 prepared（未提交）——这是原请求状态的唯一依据；
 *  目录码在这里只用于解释原因（如来源已被修改），不代表 commit 的 not-committed 保证。 */
export function describeRefreshFailure(error: unknown): string {
  const code = errorCode(error), detail = detailOf(error);
  const why = COMMIT_CONFLICT_CODES.has(code) ? "预览所依据的来源记录或表结构已被修改" : null;
  return `重新核验预览未完成（${code ? `${code}：` : ""}${detail}）${why ? `：${why}` : ""}；宿主查询原请求状态为 prepared（尚未提交）。原预览已清除，不能直接确认。${restartPreview}`;
}
