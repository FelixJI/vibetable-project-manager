/**
 * #596 宿主表面生命周期（vibetable.plugin-surface-lifecycle.v1）消费端。
 * 宿主在后台预热应用表面时只准入只读方法：插件在后台只做一次只读准备——model.read → 一次 snapshot.open → readBatch → release
 * （仅授权数据快照，只留在内存）。用户打开表面后，正式总览读取以当前模型绑定与完整版本向量核对这份快照，决定复用或重读；
 * 过期快照永远不会被当作新读取。后台从不调用 initialize / storage / 表单 / 规则确认 / data.describe / data.versions / data.query，不碰 DOM。
 * SDK 成员只做鸭子类型探测：宿主注入的旧 SDK 没有 api.lifecycle → 不会预热的旧宿主，照常手动启动。
 */
import type { SurfaceCapabilities } from "@vibetable/plugin-sdk";
import { Authority } from "./authority.ts";
import { overviewEntities, overviewMissing } from "./overview-panel.ts";
import { overviewSnapshotFromRead, type OverviewWorkspaceSnapshot } from "./workspace.ts";

/** 与 SDK SurfacePhase 同义（只以结构类型引用，不在模块加载期依赖新导出）。 */
export type SurfacePhase = "background" | "foreground";
export interface SurfaceLifecyclePort {
  /** 宿主已通告的阶段；尚未通告（或 context.read 尚未提供）时为 undefined。 */
  current(): SurfacePhase | undefined;
  /** 订阅阶段变化；已知阶段时立即回放当前阶段。返回取消订阅函数。 */
  onChanged(listener: (phase: SurfacePhase) => void): () => void;
  /** 等待前台：先向宿主确认权威阶段（context.read），不预热的宿主归一化为 foreground 立即兑现。 */
  whenForeground(signal?: AbortSignal): Promise<SurfacePhase>;
  /**
   * 应用就绪握手（与 SDK transport ready 无关）：初始只读准备做完后调用一次，后台或已在前台皆然。SDK 幂等、不抛错，
   * 只在宿主通告生命周期契约后向父页面发一次同名事件；没有该成员的旧 SDK 什么都不发。没有这个信号，宿主在用户点击预热帧时会关闭它并新开可见表面。
   * 可选成员：仅以结构类型引用，宿主注入的旧 SDK 没有就不调用。
   */
  readyToActivate?(): void;
}
/** 旧 SDK 没有生命周期成员（或成员不完整）时返回 null：调用方按前台手动启动处理。 */
export function lifecyclePort(api: SurfaceCapabilities): SurfaceLifecyclePort | null {
  const port = (api as unknown as { lifecycle?: Partial<SurfaceLifecyclePort> }).lifecycle;
  return typeof port?.current === "function" && typeof port?.onChanged === "function" && typeof port?.whenForeground === "function"
    ? (port as SurfaceLifecyclePort) : null;
}

/** whenForeground / onChanged 失败时，只有「宿主缺能力」（plugin_api_unsupported：没有可信父通道，或宿主不支持 context.read）才允许立即手动启动——
 *  这类宿主从不预热。其它失败（拒绝 / 超时 / 传输 / 关闭）不猜相位：后台绝不执行前台初始化，只等宿主明确通告前台。 */
export function lacksLifecycleSupport(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code === "plugin_api_unsupported";
}

/** 声明应用已就绪（lifecycle.readyToActivate）。返回宿主注入的 SDK 是否提供该成员：旧 SDK 没有就不声明（不是错误），成员抛错也不外泄。 */
export function readyToActivate(lifecycle: SurfaceLifecyclePort): boolean {
  const notify = lifecycle.readyToActivate;
  if (typeof notify !== "function") return false;
  try { notify.call(lifecycle); return true; } catch { return false; }
}

/** 有界受控交接：前台正式读取最多等后台预备这么久；超时即取消预备（宿主停止读取并释放句柄），由正式读取自己完整读取，不会无期限等待。 */
export const PREWARM_HANDOFF_MS = 3_000;

/** 浏览器标准 performance.measure 名称（只含名称与耗时，不含表 / 行 / 工作区标识，不持久化；DevTools 与 WPF 资格据此测量真实的后台段）。
 *  只有后台预备成功读完并释放完整快照（每个总览来源都有完整版本向量）才留成功条目；未成功（失败 / 取消 / 放弃）只留不同的未完成条目。 */
export const PREWARM_MEASURE = "pmvt.project-manager/overview-prewarm";
export const PREWARM_INCOMPLETE_MEASURE = "pmvt.project-manager/overview-prewarm-incomplete";

function recordMeasure(name: string, start: number, end: number): void {
  // performance.measure 在无布局环境（部分测试运行器）可能缺失：测量只是证据，绝不影响预备本身。
  if (typeof performance === "undefined" || typeof performance.measure !== "function") return;
  try { performance.measure(name, { start, end }); } catch { /* 忽略测量失败 */ }
}

export interface OverviewPreparation {
  /** 后台预备结果：可复用的上轮快照（完整版本向量），或 null（未预备 / 模型未完成 / 读取失败 / 已取消）。永不拒绝。 */
  readonly promise: Promise<OverviewWorkspaceSnapshot | null>;
  /** 有界受控交接：预备已落定立即兑现；否则最多等 handoffMs，超时取消预备并兑现 null（正式读取自己完整读取）。 */
  settle(handoffMs?: number): Promise<OverviewWorkspaceSnapshot | null>;
  cancel(): void;
}

/** 后台只读准备：新建 Authority 不做 initialize（不读恢复存储、不确认规则），只用宿主在后台准入的方法。
 *  模型未完成 / 缺必需绑定 / 任一来源版本向量不完整 / 任何失败 / 取消 → null（静默：前台正式读取会给出自己的错误）；永不拒绝。 */
export async function prepareOverview(api: SurfaceCapabilities, signal: AbortSignal): Promise<OverviewWorkspaceSnapshot | null> {
  // 只有快照宿主（#590：openSnapshot + data.versions）才值得预备：其余读法没有可复用的完整向量。
  if (signal.aborted || typeof api.data.openSnapshot !== "function" || typeof api.data.versions !== "function") return null;
  try {
    const authority = new Authority(api);
    const model = await authority.readModel();
    if (signal.aborted || model.status !== "completed" || overviewMissing(model).length) return null;
    const entities = overviewEntities(model);
    const read = await authority.snapshotRows(entities, signal);
    if (signal.aborted) return null;
    return overviewSnapshotFromRead(authority, entities, read);
  } catch { return null; }
}

/** 启动一次后台准备；cancel() 只取消进行中的读取（页面隐藏 / 表面销毁 / 交接超时），结果只留在内存。
 *  成功读完并释放完整快照时留 performance.measure(PREWARM_MEASURE)（单调时钟：开始 = 启动预备，结束 = 释放后）；未成功只留 PREWARM_INCOMPLETE_MEASURE。 */
export function startOverviewPreparation(api: SurfaceCapabilities): OverviewPreparation {
  const controller = new AbortController();
  let settled = false;
  const startedAt = performance.now();
  const promise = prepareOverview(api, controller.signal).then(value => {
    settled = true;
    recordMeasure(value ? PREWARM_MEASURE : PREWARM_INCOMPLETE_MEASURE, startedAt, performance.now());
    return value;
  });
  return {
    promise,
    settle(handoffMs = PREWARM_HANDOFF_MS) {
      if (settled) return promise;
      return new Promise(resolve => {
        const timer = setTimeout(() => { if (!settled) { controller.abort(); resolve(null); } }, handoffMs);
        promise.then(value => { clearTimeout(timer); resolve(value); });
      });
    },
    cancel: () => controller.abort(),
  };
}
