import type { SurfaceModelStatus } from "@vibetable/plugin-sdk";

/** 只用于读取路径。事务、恢复存储的同名错误不能当作业务快照已失效的证据。 */
export class WorkspaceBindingError extends Error {}

export function snapshotAccessLost(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return error instanceof WorkspaceBindingError || code === "plugin_read_denied" || code === "plugin_model_binding_stale";
}

export function snapshotLimit(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "plugin_snapshot_limit";
}

function snapshotLimitHint(error: unknown): string {
  return snapshotLimit(error)
    ? "快照超限（plugin_snapshot_limit）。可展开页首「本窗口读取」，启用完整分页后重新读取。"
    : "";
}

/** 仅补充用户主动切换的入口，保留宿主错误对象供撤权和原请求核验归因。 */
export function readFailureMessage(error: unknown): string {
  return [error instanceof Error ? error.message : String(error), snapshotLimitHint(error)].filter(Boolean).join(" ");
}

export function readNextStep(error: unknown): string {
  const hint = snapshotLimitHint(error);
  if (hint) return hint;
  if ((error as { code?: unknown } | null)?.code === "plugin_read_denied") return "请在设置确认读取权限后重新读取。";
  if (snapshotAccessLost(error)) return "请在设置核对并修复工作区绑定，再重新读取。";
  return "请重新读取；若反复出现，请到设置刷新宿主数据后再试。";
}

/** 每页、核验前后和总览返回前都必须仍绑定到读取开始时的模型。 */
export function verifyBinding(current: SurfaceModelStatus | null, expected: SurfaceModelStatus | null): void {
  if (current !== expected) throw new WorkspaceBindingError("读取期间工作区绑定已变化，请重新读取");
}

/** Authority.snapshotRows 的失败阶段标记（无 SDK 运行时依赖，由各工作区读取入口共用）。
 *
 *  snapshotRows 把宿主原错误对象原样上抛（code / message / 类型都不变）；只有 snapshot.open 阶段的失败额外带
 *  snapshotStage:"open"。调用方只允许对该阶段的 plugin_api_unsupported 退回上一级读法（旧宿主没有快照能力）；
 *  续读 / 释放阶段的任何失败——包括同样回 plugin_api_unsupported——都不带标记，绝不降级。 */
export const SNAPSHOT_OPEN_STAGE = "open";

/** 是否为 snapshot.open 阶段明确不支持（唯一允许退回上一级读法的失败）。 */
export function snapshotOpenUnsupported(error: unknown): boolean {
  const failure = error as { code?: unknown; snapshotStage?: unknown } | null;
  return failure?.code === "plugin_api_unsupported" && failure.snapshotStage === SNAPSHOT_OPEN_STAGE;
}
