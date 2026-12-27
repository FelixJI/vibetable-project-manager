/**
 * 插件字段保护（宿主 #591）设置面板消费端。
 * - 保护默认关闭；启用 / 解除是工作区管理员在宿主「设置 → 插件字段保护」里的操作。插件没有任何启用 / 解除调用（SDK 不暴露
 *   plugin.fieldProtection.*），也不以内存或私有存储冒充授权。本模块只展示宿主 fieldProtection.status() 的真实返回，并以
 *   navigation.openFieldProtection() 跳转宿主正式入口；打开宿主设置后本页清空状态、只提示“请刷新”，绝不自行显示“已启用”。
 * - 只在用户进入设置页时读取（app.ts render() → setVisible(true)）；离开设置页、表面关闭都使进行中的读取失效（代次 + 可见标记），
 *   迟到的回复被丢弃；刷新 / 重新进入都重新读取，最多只有一个未完成的请求；失败时清空上一次结果，不保留陈旧的“已保护”。
 * - 后台预热（surface-lifecycle.ts）与总览打开路径从不经过本模块。旧宿主缺能力（plugin_api_unsupported）明确说“真实保护状态未知”：
 *   宿主可能仍保留本插件的保护记录（例如降级前启用），本页无法确认，绝不说“未启用”；业务功能不受影响。
 * - 状态口径与宿主一致：当前已保护 = state protected 且非 ownerStale 且无诊断；ownerStale = 本插件旧安装启用（当前安装写入会被宿主拒绝）；
 *   protected_by_other = 其他插件保护（不计入本插件记录）；诊断非空 = 绑定不可用；activeProtectionCount / currentProtectedCount 只是本插件的记录数，
 *   超出列表内 protected 的部分 = 当前声明之外的旧映射记录；本插件 0 记录不代表宿主没有保护。
 * - 列表只按宿主返回的字段分组：declared=false、空列表、缺少实体或带模型外实体都不抛；旧授权与绑定诊断照常显示。
 * - 连接诊断目录（物理表显示名）可能晚于保护状态到达：rerender 只改已渲染分组标题里的文本，不重建 details / li，
 *   展开、焦点、滚动与行节点全部保留，也不重读宿主（刷新 / 重进才读新状态）。
 * - 打开宿主设置的导航回执只在发起时的可见代次内有效：等待宿主期间用户离开又进入（已读到新的权威状态），旧回执不得覆盖成
 *   host-opened / 旧错误，也不动新读取期间的按钮。summary 的 data-* 计数在读取失效 / 导航成功 / 读取失败时一并清掉，不残留陈旧数字。
 */
import { FIELD_PROTECTION_CONTRACT, PluginCapabilityError, type SurfaceCapabilities, type SurfaceFieldProtectionField, type SurfaceFieldProtectionStatus } from "@vibetable/plugin-sdk";
import { FIELD_PROTECTION_DECLARATION, MODEL_DECLARATION } from "./domain/binding.ts";
import { MODEL_DIAGNOSTIC_REASONS } from "./manager.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export type ProtectedFieldState = "protected" | "stale" | "other" | "problem" | "unprotected";
const STATE_LABELS: Record<ProtectedFieldState, string> = {
  protected: "已保护（当前安装）",
  stale: "已保护，但由本插件旧安装启用：当前安装的写入会被宿主拒绝，请在宿主设置重新启用或解除",
  other: "已被其他插件保护：本插件的写入会被宿主拒绝",
  problem: "绑定不可用，无法保护",
  unprotected: "未保护",
};
const FIELD_PROTECTION_DIAGNOSTIC_REASONS: Readonly<Record<string, string>> = {
  plugin_model_not_bound: "模型未绑定",
  plugin_model_table_missing: "原表不存在",
  plugin_model_field_missing: "原字段不存在",
  ...MODEL_DIAGNOSTIC_REASONS,
};
const STATES: readonly ProtectedFieldState[] = ["protected", "stale", "other", "problem", "unprotected"];
const zeroCounts = (): Record<ProtectedFieldState, number> => ({ protected: 0, stale: 0, other: 0, problem: 0, unprotected: 0 });

/** 旧 SDK / 旧宿主没有成员时不抛错，按缺能力展示。 */
interface ProtectionPort { status(): Promise<SurfaceFieldProtectionStatus> }
function protectionPort(api: SurfaceCapabilities): ProtectionPort | null {
  const port = (api as unknown as { fieldProtection?: Partial<ProtectionPort> }).fieldProtection;
  return typeof port?.status === "function" ? (port as ProtectionPort) : null;
}
function openHostPort(api: SurfaceCapabilities): (() => Promise<{ readonly navigated: boolean }>) | null {
  const open = (api as unknown as { ui?: { navigation?: { openFieldProtection?: unknown } } }).ui?.navigation?.openFieldProtection;
  return typeof open === "function" ? (open as () => Promise<{ readonly navigated: boolean }>) : null;
}

export function classifyProtectedField(item: SurfaceFieldProtectionField): ProtectedFieldState {
  if (item.state === "protected_by_other") return "other";
  if (item.state === "protected") return item.ownerStale ? "stale" : item.diagnostic ? "problem" : "protected";
  return item.diagnostic ? "problem" : "unprotected";
}

/** 只接受宿主契约的真实回复；形状不符按失败处理，不猜测。 */
export function assertFieldProtectionStatus(status: unknown): asserts status is SurfaceFieldProtectionStatus {
  const value = status as Partial<SurfaceFieldProtectionStatus> | null | undefined;
  if (!value || typeof value !== "object" || value.contract !== FIELD_PROTECTION_CONTRACT || typeof value.declared !== "boolean"
    || !Number.isInteger(value.activeProtectionCount) || !Number.isInteger(value.currentProtectedCount) || !Array.isArray(value.fields)
    || !value.fields.every(item => item && typeof item === "object" && typeof item.entity === "string" && typeof item.field === "string" && typeof item.tableId === "string" && typeof item.fieldId === "string"
      && ["unprotected", "protected", "protected_by_other"].includes(item.state) && typeof item.ownerStale === "boolean" && typeof item.diagnostic === "string"))
    throw new Error(`宿主返回了无法识别的字段保护状态（contract=${value && typeof value === "object" ? String(value.contract) : typeof value}）`);
}

const lacksSupport = (error: unknown): boolean => error instanceof PluginCapabilityError && error.code === "plugin_api_unsupported";
/** 把 SDK / 宿主错误翻译成用户可读的原因；缺能力与生命周期错误用固定文案，其它错误保留宿主错误码。 */
function describeFailure(error: unknown, unsupported: string, failure: (code: string, message: string) => string): string {
  if (error instanceof PluginCapabilityError) {
    switch (error.code) {
      case "plugin_api_unsupported": return unsupported;
      case "plugin_surface_background": return "插件面板不在前台，宿主拒绝该操作；请在前台打开设置页后重试。";
      case "plugin_surface_closed": return "插件面板已关闭，未完成该操作。";
      case "plugin_concurrency_limit": return "宿主并发请求已满，请稍后重试。";
      case "plugin_cancel_requested": return "操作已取消，请重试。";
      default: return failure(error.code, error.message);
    }
  }
  return error instanceof Error ? error.message : String(error);
}
const STATUS_UNSUPPORTED = "当前宿主不支持读取插件字段保护状态（宿主版本较旧或没有该能力）。真实保护状态未知：宿主可能仍保留本插件的保护记录（例如降级前启用的），本页无法确认；本插件的业务功能不受影响。";
const OPEN_UNSUPPORTED = "当前宿主不支持打开字段保护设置（宿主版本较旧或没有该能力）。";
const describeStatusFailure = (error: unknown): string => describeFailure(error, STATUS_UNSUPPORTED, (code, message) => `读取保护状态失败（${code}）：${message}`);
const describeOpenFailure = (error: unknown): string => describeFailure(error, OPEN_UNSUPPORTED, (code, message) => `打开宿主设置失败（${code}）：${message}`);

export interface FieldProtectionPanel {
  /** 设置页可见性：进入即读取（重新进入重读）；离开使进行中的读取失效。 */
  setVisible(visible: boolean): void;
  /** 宿主状态未变、只是展示依据变化（如数据目录给出物理表显示名）：只更新已渲染分组标题的文本，不重建行、不动展开 / 焦点 / 滚动；不读宿主。 */
  rerender(): void;
}

/** 只按宿主返回的字段分组：declared=false、空列表或缺少某些实体时不抛；不在模型内的实体键也照常列出（标签退化为键名）。 */
function groupFields(status: SurfaceFieldProtectionStatus): Map<string, SurfaceFieldProtectionField[]> {
  const groups = new Map<string, SurfaceFieldProtectionField[]>();
  for (const item of status.fields) groups.set(item.entity, [...(groups.get(item.entity) ?? []), item]);
  return groups;
}

/** 物理表显示名来自设置页“连接诊断”读取过的授权目录；没有目录时只显示物理标识。 */
export function startFieldProtection(api: SurfaceCapabilities, tableNameOf: (tableId: string) => string | undefined): FieldProtectionPanel {
  const summary = $("protection-summary");
  const note = $("protection-note");
  const list = $("protection-entities");
  const refresh = $<HTMLButtonElement>("protection-refresh");
  const openHost = $<HTMLButtonElement>("protection-open-host");
  const scope = $<HTMLElement>("protection-scope");
  let visible = false;
  /** 代次：每次读取 / 失效递增；只有当前代次且设置页仍可见的回复才会被接受。 */
  let generation = 0;
  let inflight: Promise<void> | null = null;
  let queued = false;
  let last: SurfaceFieldProtectionStatus | null = null;
  scope.textContent = `保护范围是随包静态声明的 ${FIELD_PROTECTION_DECLARATION.fields.length} 个模型写入字段（下方按表列出）。模型内由宿主维护的关联多值字段（反向引用）以及少量宿主维护 / 预留字段在本插件的保护声明之外，不会被本插件保护；用户扩展字段与投影字段不属于模型，同样不在保护范围。启用与解除只在宿主设置进行，默认关闭；本页只显示宿主返回的真实状态，不代为启用。`;

  function buttons(pending: boolean): void {
    refresh.disabled = pending || !visible;
    openHost.disabled = pending || !visible || !openHostPort(api);
  }
  const COUNT_KEYS = ["protected", "stale", "other", "problem", "outside"] as const;
  /** 计数只属于一次被接受的宿主回复：任何非 loaded 展示（读取中 / 失败 / 缺能力 / 已打开宿主）都不得残留上一次的数字。 */
  function clearCounts(): void { for (const key of COUNT_KEYS) delete summary.dataset[key]; }
  function show(text: string, state: "loading" | "loaded" | "error" | "unsupported" | "host-opened"): void {
    summary.textContent = text; summary.dataset.state = state; clearCounts();
  }
  /** 本次 render 的分组标题及其文本来源：实体标签、物理表标识与计数在 render 时已定，只有物理表显示名可能随诊断目录晚到。 */
  let headings: { readonly heading: HTMLElement; readonly text: () => string }[] = [];
  /** 物理表标签：目录给出显示名时“显示名（物理标识）”，否则只给物理标识；多表 / 未绑定单独说明。 */
  function tableLabel(tableIds: string[]): string {
    if (tableIds.length === 0) return "未绑定";
    if (tableIds.length > 1) return `${tableIds.length} 张物理表`;
    const name = tableNameOf(tableIds[0]);
    return name ? `${name}（${tableIds[0]}）` : tableIds[0];
  }

  function render(status: SurfaceFieldProtectionStatus): void {
    const groups = groupFields(status);
    const known = new Set(MODEL_DECLARATION.entities.map((entity) => entity.key));
    const order = [...MODEL_DECLARATION.entities.map((entity) => entity.key).filter((key) => groups.has(key)), ...[...groups.keys()].filter((key) => !known.has(key))];
    const counts = zeroCounts();
    let protectedWithProblem = 0;
    const fragments: HTMLElement[] = [];
    headings = [];
    for (const key of order) {
      const items = groups.get(key) ?? [];
      const definition = MODEL_DECLARATION.entities.find(entity => entity.key === key);
      const tableIds = [...new Set(items.map(item => item.tableId).filter(Boolean))];
      const entityCounts = zeroCounts();
      const details = document.createElement("details"); details.dataset.entity = key;
      const ul = document.createElement("ul"); ul.className = "protection-fields";
      for (const item of items) {
        const state = classifyProtectedField(item);
        counts[state] += 1; entityCounts[state] += 1;
        if (item.state === "protected" && !item.ownerStale && item.diagnostic) protectedWithProblem += 1;
        const field = definition?.fields.find(entry => entry.key === item.field);
        const physical = item.tableId ? `${item.tableId}/${item.fieldId || "未绑定"}` : "未绑定";
        const reason = item.diagnostic ? `（${item.diagnostic}：${FIELD_PROTECTION_DIAGNOSTIC_REASONS[item.diagnostic] ?? item.diagnostic}）` : "";
        const li = document.createElement("li"); li.dataset.field = item.field; li.dataset.state = state;
        li.textContent = `${field?.label ?? item.field} · ${item.entity}.${item.field} → ${physical} · ${STATE_LABELS[state]}${reason}`;
        ul.append(li);
      }
      for (const state of STATES) details.dataset[state] = String(entityCounts[state]);
      details.dataset.total = String(items.length);
      const heading = document.createElement("summary");
      // 文本来源闭包：计数在上方循环中已定，只待物理表显示名（可能晚到）
      const text = (): string => `${definition?.label ?? key} · ${key} → ${tableLabel(tableIds)} · 已保护 ${entityCounts.protected}/${items.length}${entityCounts.stale ? ` · 旧安装 ${entityCounts.stale}` : ""}${entityCounts.other ? ` · 其他插件 ${entityCounts.other}` : ""}${entityCounts.problem ? ` · 绑定不可用 ${entityCounts.problem}` : ""}`;
      heading.textContent = text();
      headings.push({ heading, text });
      details.append(heading, ul);
      fragments.push(details);
    }
    list.replaceChildren(...fragments);
    // activeProtectionCount 只统计本插件的记录（含旧映射 / 旧安装），不代表整个宿主没有保护：其他插件的保护单独计数。
    const outside = Math.max(0, status.activeProtectionCount - (counts.protected + counts.stale + protectedWithProblem));
    const current = status.currentProtectedCount;
    show(status.declared
      ? `宿主已声明 ${status.fields.length} 个可保护字段；当前安装已保护 ${current} 项`
        + (counts.stale ? ` · 本插件旧安装启用 ${counts.stale} 项` : "")
        + (counts.other ? ` · 被其他插件保护 ${counts.other} 项（其他插件的记录不计入本插件）` : "")
        + (counts.problem ? ` · 绑定不可用 ${counts.problem} 项` : "")
        + (outside ? ` · 另有 ${outside} 项本插件保护记录在当前声明之外（旧映射，仍生效）` : "")
        + (status.activeProtectionCount === 0
          ? counts.other ? "。本插件没有保护记录；其他插件的保护仍在生效，本插件对这些字段的写入会被宿主拒绝。" : "。本插件没有保护记录：本插件的字段保护未启用。"
          : current === 0 ? "。当前安装没有在当前映射上受保护的字段。" : "。")
      : `宿主记录的安装没有声明字段保护（本包声明 ${FIELD_PROTECTION_DECLARATION.fields.length} 项）：请重新安装本插件后再读取。`, "loaded");
    summary.dataset.protected = String(current); summary.dataset.stale = String(counts.stale); summary.dataset.other = String(counts.other);
    summary.dataset.problem = String(counts.problem); summary.dataset.outside = String(outside);
  }

  function read(): void {
    const token = generation;
    const port = protectionPort(api);
    note.textContent = "";
    if (!port) { last = null; list.replaceChildren(); show("当前宿主注入的 SDK 没有字段保护成员：无法读取保护状态，真实保护状态未知。本插件的业务功能不受影响。", "unsupported"); buttons(false); return; }
    show("正在读取宿主字段保护状态…", "loading");
    list.replaceChildren(); buttons(true);
    const run = (async () => {
      try {
        const status = await port.status();
        if (token !== generation || !visible) return;
        assertFieldProtectionStatus(status);
        last = status; render(status);
      } catch (error) {
        if (token !== generation || !visible) return;
        last = null; list.replaceChildren();
        show(`保护状态未知：${describeStatusFailure(error)}`, lacksSupport(error) ? "unsupported" : "error");
      } finally {
        inflight = null;
        if (queued) { queued = false; read(); } else buttons(false);
      }
    })();
    inflight = run;
  }
  function load(): void {
    if (!visible) return;
    generation += 1; last = null;
    if (inflight) { queued = true; show("正在重新读取宿主字段保护状态…", "loading"); list.replaceChildren(); buttons(true); return; }
    read();
  }

  refresh.addEventListener("click", load);
  openHost.addEventListener("click", () => void (async () => {
    const open = openHostPort(api);
    if (!open) { note.textContent = OPEN_UNSUPPORTED; return; }
    // 导航回执只对发起时的可见代次有效：等待宿主期间离开又进入会递增代次并读到新的权威状态，旧回执一律作废。
    const token = generation;
    const current = () => visible && token === generation;
    let accepted = false;
    buttons(true);
    try {
      const result = await open();
      if (!current()) return;
      accepted = true;
      if (result.navigated) {
        // 宿主设置已打开：用户可能启用了保护。本页不再显示任何“已保护”结论，只等用户回来刷新重读。
        last = null; list.replaceChildren(); note.textContent = "";
        show("已打开宿主的字段保护设置。返回本页后请点击「刷新保护状态」重新读取；本页不会自行推断保护已启用。", "host-opened");
      } else note.textContent = "宿主没有打开字段保护设置；当前显示的仍是上次读取的状态。";
    } catch (error) {
      if (!current()) return;
      accepted = true;
      note.textContent = describeOpenFailure(error);
    } finally {
      // 被作废的导航不能动按钮：重入后的新读取期间按钮仍由那次读取管理
      if (accepted && visible && !inflight) buttons(false);
    }
  })());

  return {
    setVisible(next: boolean): void {
      if (next === visible) return;
      visible = next;
      if (!visible) { generation += 1; queued = false; clearCounts(); buttons(true); return; }
      load();
    },
    rerender(): void {
      // 连接诊断目录（物理表显示名）可能晚于保护状态到达：只重算本次 render 保存的分组标题文本。details / li 节点、展开、焦点与滚动全部保留，
      // 也不重读宿主；文本未变时不触碰 DOM。刷新 / 重进才读取新状态并重建清单。
      if (!visible || !last) return;
      for (const { heading, text } of headings) { const next = text(); if (heading.textContent !== next) heading.textContent = next; }
    },
  };
}
