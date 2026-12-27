import { createSurfaceClient, PluginCapabilityError, type SurfacePresentation } from "@vibetable/plugin-sdk";
import type { OverviewEntry } from "./overview-panel.ts";
import type { DocumentMatch } from "./document-lookup.ts";
import { installHelp } from "./help-tooltip.ts";
import { startManager } from "./manager.ts";
import type { ConfirmNotice, FocusAfterConfirm, Section } from "./panel-actions.ts";
import { startFieldProtection } from "./field-protection.ts";
import { lifecyclePort, lacksLifecycleSupport, readyToActivate, startOverviewPreparation, type OverviewPreparation } from "./surface-lifecycle.ts";
import { RULES_VERSION, dictionaryReport } from "./domain/index.ts";

const api = createSurfaceClient(window.name);
const removeHelp = installHelp(document);
const get = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const SECTION_TITLES: Record<Section, string> = { dashboard: "仪表盘", overview: "项目总览", projects: "项目与合同", planning: "物料计划", delivery: "交付", invoicing: "开票", reports: "报表与模板", settings: "设置" };
function isSection(value: string | undefined): value is Section {
  return value !== undefined && Object.hasOwn(SECTION_TITLES, value);
}
const WRITE_BLOCKED_NOTE = "所有业务保存须先完成模型和权威规则确认；开票还须完成兼容模型升级。";

let section: Section = "dashboard";
let busy = false;
let managerBusy = false;
let leaving = false;
/** #596：宿主在后台预热时管理器尚未启动（只在用户打开表面后前台启动）；后台帧禁用应用导航，但保留宿主返回入口。 */
let manager: ReturnType<typeof startManager> | undefined;
let managerReady = false;
let disposed = false;

let managerDirty = false;
interface LookupReturn {
  view: "overview" | "dashboard";
  destination: "delivery" | "invoicing";
  match: DocumentMatch;
  quantityOrigin?: string;
}
let lookupReturn: LookupReturn | undefined;
function quantityFocus(origin: string): HTMLElement {
  const section = get<HTMLDetailsElement>("ov-quantity");
  if (!section.open) return section.querySelector("summary")!;
  const action = Array.from(section.querySelectorAll<HTMLButtonElement>("button[data-quantity-origin]"))
    .find(button => button.dataset.quantityOrigin === origin && !button.closest("[hidden]"));
  if (action) return action;
  const search = get<HTMLInputElement>("ov-quantity-search");
  return search.disabled ? get("ov-quantity-state") : search;
}
let diagnostics: Array<{ name: string; ok: boolean; detail: string }> = [];
// 连接诊断按需：启动时的 data.describe 只供设置页“连接诊断”列表消费；总览落地与前台就绪声明都不需要数据目录
// （扩展字段等其它 data.describe 调用本来就由各自按钮按需发出）。首次打开设置页时读一次，总览因此不必等待全目录；旧宿主手动启动同样按需。
let diagnosticsRequested: Promise<void> | undefined;
// 字段保护状态只在用户进入设置页时读取（render → setVisible），离开 / 关闭即失效重读；后台预热与总览路径从不读取。
// 物理表显示名复用设置页“连接诊断”读到的授权目录（没有目录时只显示物理标识）。
let catalogNames: ReadonlyMap<string, string> = new Map();
const protection = startFieldProtection(api, (tableId) => catalogNames.get(tableId));

function status(text: string, state: "info" | "loading" | "error" = "info"): void {
  const el = get("status");
  el.dataset.state = state;
  el.hidden = state === "error";
  el.setAttribute("aria-live", state === "error" ? "off" : "polite");
  el.textContent = text;
  get("error").textContent = state === "error" ? text : "";
  get("error").classList.toggle("sr-only", state !== "error");
}

function renderDiagnostics(pending = false): void {
  const list = get("diagnostics");
  list.replaceChildren();
  if (pending || !diagnostics.length) { const li = document.createElement("li"); li.textContent = pending ? "正在检测。" : "尚未完成检测。"; list.append(li); return; }
  for (const item of diagnostics) {
    const li = document.createElement("li");
    li.textContent = `${item.ok ? "✓" : "✗"} ${item.name}：${item.detail}`;
    list.append(li);
  }
}

function render(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-section]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.section === section)));
  // 面板在 #workspace 内（HTML 结构），不能再用 main > section 直连选择器。
  document.querySelectorAll<HTMLElement>("#workspace > section[data-panel]").forEach((panel) => { panel.hidden = panel.dataset.panel !== section; });
  get("panel-title").textContent = SECTION_TITLES[section];
  protection.setVisible(section === "settings");
  updateShortcut();
}

const shortcut = get<HTMLButtonElement>("settings-shortcut");
const lookupBack = document.createElement("button");
lookupBack.type = "button";
lookupBack.id = "document-lookup-return";
lookupBack.textContent = "返回查单结果";
lookupBack.onclick = () => {
  const previous = lookupReturn;
  if (!previous || section !== previous.destination) return;
  switchSection(previous.view, lookupBack, undefined, previous);
};
function updateShortcut(): void {
  const authority = manager?.authority;
  shortcut.hidden = section === "settings" || !managerReady || !authority || (authority.ready && !authority.pending);
  shortcut.disabled = busy || managerBusy || leaving || !!leaveAction;
  if (!authority || shortcut.hidden) return;
  const pending = authority.pending;
  const canConfirmRules = authority.model?.status === "completed" && !authority.pendingUnknown;
  const caption = pending ? authority.preview && pending.phase === "prepared" ? "核对保存预览" : "核验保存结果"
    : canConfirmRules ? "前往确认保存校验" : "配置工作区";
  if (shortcut.textContent !== caption) shortcut.textContent = caption;
  shortcut.dataset.help = pending ? "前往设置查看原请求和影响，跳转不会提交任何改动。"
    : canConfirmRules ? "保留当前输入，确认保存校验后可从导航返回本页继续编辑。" : "前往设置查看工作区配置和保存条件。";
}
shortcut.onclick = () => {
  switchSection("settings", shortcut);
  if (section === "settings") get(manager?.hasPending() ? "transaction-state" : "model-summary").focus();
};

function availability(): void {
  const active=busy || managerBusy || leaving;
  get("workspace").setAttribute("aria-busy", String(active));
  get("workspace").inert=!!leaveAction || leaving;
  // 进行中的宿主操作与离开确认共用导航门禁；失败后仍可返回。
  document.querySelectorAll<HTMLButtonElement>("#nav [data-section]").forEach((button) => { button.disabled = active || !!leaveAction || !managerReady; });
  // 初始化时侧栏不可用，但返回平台必须始终可用；管理器就绪后的普通业务操作仍保护未完成的请求。
  get<HTMLButtonElement>("back").disabled = busy || leaving || !!leaveAction || (managerBusy && managerReady);
  get<HTMLButtonElement>("leave-confirm").disabled=active;
  get<HTMLButtonElement>("leave-cancel").disabled=active;
  lookupBack.disabled = active || !!leaveAction;
  updateShortcut();
}

const themeVariables = new Set<string>();
function applyTheme(presentation: SurfacePresentation): void {
  for (const key of themeVariables) document.documentElement.style.removeProperty(key);
  themeVariables.clear();
  document.documentElement.dataset.theme = presentation.mode;
  document.documentElement.dataset.density = presentation.density;
  for (const [key, value] of Object.entries(presentation.variables)) { document.documentElement.style.setProperty(key, value); themeVariables.add(key); }
}

function showSection(next: Section, origin: HTMLElement | null): void {
  if (lookupReturn && next !== lookupReturn.destination && next !== "settings") {
    lookupReturn = undefined;
    lookupBack.remove();
  }
  section = next;
  render();
  origin?.focus();
}

function switchSection(next: Section, origin: HTMLElement | null, entry?: OverviewEntry, returningToLookup?: LookupReturn): void {
  const current = manager;
  if (busy || managerBusy || leaving || leaveAction || next === section || !current) return;
  const match = entry?.document;
  if (match && (section === "overview" || section === "dashboard") && (next === "delivery" || next === "invoicing")) {
    const view = section;
    const confirmDraft = current.hasOverviewDraft();
    const lookup = async (focusAfter?: FocusAfterConfirm) => {
      const heading = await current.openLookupDocument(match, origin);
      if (disposed || section !== view) return true;
      const quantityOrigin = origin?.dataset.quantityOrigin;
      let focus = quantityOrigin ? quantityFocus(quantityOrigin) : get("ov-document-search");
      if (heading) {
        if (confirmDraft) current.discardOverviewDraft();
        lookupReturn = { view, destination: next, match, quantityOrigin };
        get(next).querySelector(".section-heading")!.append(lookupBack);
        showSection(next, null);
        focus = heading;
      }
      if (focusAfter) focusAfter(focus); else focus.focus();
      return true;
    };
    if (confirmDraft) {
      // 原单只有在重读和核验成功后才替换当前页面；失败会保留已有输入。
      confirmLeave(lookup, origin, () => true);
    } else void lookup();
    return;
  }
  const doSwitch = (focusAfter?: FocusAfterConfirm): void | Promise<boolean> => {
    // 先落焦点再触发面板异步加载：加载期间的忙碌态会暂时禁用导航，避免丢失焦点目标。
    const fromOverview = section === "dashboard" || section === "overview";
    showSection(next, entry ? document.querySelector<HTMLElement>(`[data-section="${next}"]`) : origin);
    if (entry) { void current.openOverviewEntry(entry); return; }
    if (next === "overview" || next === "dashboard") {
      const opened = current.openOverview(next, fromOverview, !!returningToLookup);
      if (!returningToLookup) return;
      return opened.then(() => {
        if (section !== next || disposed) return true;
        const { quantityOrigin, match } = returningToLookup;
        const target = quantityOrigin ? quantityFocus(quantityOrigin)
          : Array.from(get("ov-document-results").querySelectorAll<HTMLButtonElement>("button"))
            .find(button => button.dataset.documentEntity === match.entity && button.dataset.documentId === match.id)
            ?? get("ov-document-search");
        if (focusAfter) focusAfter(target); else target.focus();
        return true;
      });
    }
    // #596 以总览落地时项目 / 条款列表未在首屏读取：首次打开“项目与合同”页时补读（手动启动已在初始化读完，这里不再读）。
    if (next === "projects") void current.openProjects();
    if (next === "planning" && !current.hasPending()) void current.openPlanning();
    if (next === "delivery" && !current.hasPending()) void current.openDelivery();
    if (next === "invoicing" && !current.hasPending()) void current.openInvoicing();
    if (next === "reports" && !current.hasPending()) void current.openReports();
    // 连接诊断按需：首次打开设置页时读取一次数据目录，之后切回不再读。
    if (next === "settings") void ensureDiagnostics();
  };
  if (!current.hasPending() && managerDirty && (entry || !current.ownsDrafts(next, origin === shortcut))) {
    const retained = current.retainedDelivery();
    const notice = retained && { ...LEAVE_DRAFT, text: retained.keepOnSwitch
      ? `交付页的${retained.label}会保留。是否丢弃其他页的未保存草稿并继续？`
      : `交付页有${retained.label}。是否丢弃并继续？` };
    confirmLeave(doSwitch, origin, discardDraft, notice);
    return;
  }
  void doSwitch();
}

type LeaveAction = (focusAfter: FocusAfterConfirm) => void | Promise<boolean>;
let leaveAction: LeaveAction | undefined;
let leaveOrigin: HTMLElement | null = null;
let leaveDiscard: () => Promise<boolean> | boolean = discardDraft;
/** 公共确认区默认文案：未保存草稿；其他场景（如报表未归档原件）传入自己的点名文案。 */
const LEAVE_DRAFT: ConfirmNotice = { label: "未保存草稿", text: "草稿有未保存内容，关闭即丢失。是否丢弃并继续？", confirm: "丢弃并继续", cancel: "保留草稿" };
function confirmLeave(action: LeaveAction, origin: HTMLElement | null, discard: () => Promise<boolean> | boolean = discardDraft, notice: ConfirmNotice = LEAVE_DRAFT): void {
  if (busy || managerBusy || leaving || leaveAction) return;
  leaveDiscard = discard;
  leaveAction = action;
  leaveOrigin = origin;
  get("leave").setAttribute("aria-label", notice.label);
  get<HTMLElement>("leave-text").textContent = notice.text;
  get<HTMLButtonElement>("leave-confirm").textContent = notice.confirm;
  get<HTMLButtonElement>("leave-cancel").textContent = notice.cancel;
  get("leave").hidden = false;
  availability();
  get("leave-cancel").focus();
}
function cancelLeave(): void {
  if (busy || managerBusy || leaving) return;
  leaveAction = undefined;
  get("leave").hidden = true;
  availability();
  // 焦点回到可见的来源控件（隐藏面板内的元素不可聚焦）。不使用 offsetParent 判断
  // 可见性：无布局环境（如测试运行器）与真实浏览器中的 position:fixed 元素都会得到 null。
  const fallback = leaveOrigin?.isConnected && leaveOrigin.closest("[hidden]") === null ? leaveOrigin : get("back");
  fallback.focus();
  leaveOrigin = null;
}
async function discardDraft(): Promise<boolean> {
  return manager ? manager.discard() : false;
}
get("leave-cancel").onclick = cancelLeave;
document.addEventListener("keydown", (event) => { if (!event.defaultPrevented && event.key === "Escape" && leaveAction) { event.preventDefault(); cancelLeave(); } });
get("leave-confirm").onclick = () => void (async () => {
  if (busy || managerBusy || leaving || !leaveAction) return;
  const action = leaveAction;
  const origin = leaveOrigin;
  leaving=true;
  get("leave").hidden = true;
  availability();
  let completed = false;
  let destination: HTMLElement | undefined;
  try {
    if (await leaveDiscard()) completed = await action(target => { destination = target; }) !== false;
  }
  catch(error) {status(error instanceof Error ? error.message : String(error),"error");}
  finally {
    leaving=false;
    if(completed) {leaveAction=undefined;leaveOrigin=null;} else get("leave").hidden=false;
    availability();
    // 先解除 workspace.inert，再聚焦本次成功动作指定的控件。取消或失败不使用它。
    if (!completed) get("leave-cancel").focus();
    else if (destination?.isConnected && !destination.closest("[hidden]") && !destination.matches(":disabled")) destination.focus();
    else if (origin?.isConnected && !origin.closest("[hidden]")) origin.focus();
    else document.querySelector<HTMLButtonElement>(`[data-section="${section}"]`)?.focus();
  }
})();

document.querySelectorAll<HTMLButtonElement>("[data-section]").forEach((button) => {
  const target = button.dataset.section;
  if (isSection(target)) button.addEventListener("click", () => switchSection(target, button));
});

get("back").addEventListener("click", () => {
  if (busy || (managerBusy && managerReady) || leaving || leaveAction) return;
  if (manager?.hasUnsettledReportOutput()) { status("报表文件保存结果待核对，请在报表与模板查询原保存请求。", "error"); return; }
  const goBack = async (): Promise<boolean> => {
    busy=true;availability();
    try {await api.ui.navigation.back();return true;}
    catch {status("返回平台失败：请使用宿主导航。", "error");return false;}
    finally {busy=false;availability();}
  };
  // 返回可能被宿主拒绝；只有真正关闭页面才丢弃内存，不提前清空输入或原请求。
  const retained = manager?.retainedDelivery();
  if (managerDirty || retained) {
    const notice = retained && { ...LEAVE_DRAFT, text: `交付页有${retained.label}。返回平台将丢失所有未保存内容，是否继续？` };
    confirmLeave(goBack, get("back"), () => true, notice);
    return;
  }
  void goBack();
});

async function runDiagnostics(): Promise<void> {
  // 按需运行时不锁导航 / 按钮，也不改写状态区：用户打开设置页往往带着待办（待核验事务、失效绑定），状态区里的操作提示必须保留；
  // 诊断进度与结果都在列表里（正在检测 → ✓ / ✗ 明细）。
  diagnostics = []; renderDiagnostics(true);
  try {
    try {
      const catalog = await api.data.describe({ accepts: ["vibetable.plugin-data.v2"] });
      diagnostics.push({ name: "数据目录", ok: "tables" in catalog, detail: "tables" in catalog ? `授权 ${catalog.tables.length} 张表（仅含已授权目录）` : "未返回表目录" });
      if ("tables" in catalog) { catalogNames = new Map(catalog.tables.map(table => [table.collection, table.displayName])); protection.rerender(); }
    } catch (error) {
      const detail = error instanceof PluginCapabilityError ? `${error.code}：${error.message}` : String(error);
      diagnostics.push({ name: "数据目录", ok: false, detail: `不可用（${detail}）` });
    }
    diagnostics.push({ name: "业务写入门禁", ok: true, detail: WRITE_BLOCKED_NOTE });
    diagnostics.push({ name: "草稿存储", ok: true, detail: "条款与开票事实只保存在授权工作区；未提交编辑仅留当前会话。" });
    const report = dictionaryReport();
    diagnostics.push({ name: "领域规则版本", ok: true, detail: `${RULES_VERSION}；实体 ${Object.keys(report.entities).length} 个、投影 ${report.projections.length} 项（不持久化）` });
  } finally {
    // 无论诊断成败列表都落定（失败明细留在列表里），导航 / 返回从未被锁。
    renderDiagnostics();
  }
}

// 首次打开设置页时读取一次连接诊断（重复打开不重读）；入口（设置页“连接诊断”）与列表文案与原启动时检测一致。
function ensureDiagnostics(): Promise<void> {
  return diagnosticsRequested ??= runDiagnostics();
}

// #596 表面生命周期：宿主在后台预热本表面时（compatibility.surfaceLifecycle），后台只做一次只读准备（surface-lifecycle.ts），
// 用户打开表面（前台）后才启动管理器——连接诊断在打开设置页时才读取；旧 SDK 没有生命周期成员时立即手动启动。
let preparation: OverviewPreparation | undefined;
let stopLifecycle = (): void => {};
let unsubscribePresentation = (): void => {};
let subscribed = false, activationRequested = false, preparationSettled = false;
// 落地页只看宿主是否明确把本表面置于前台：宿主通告 foreground——同帧从后台提升，或新开的可见帧（预热未完成的隐藏帧被宿主淘汰后
// 用户点击直接拉起的前台帧，从未观测过 background）——都确认用户就在前台看项目总览 → 以总览落地：有预备就核对复用，没有就前台真实冷读。
// 公开 SDK 无法区分“宿主通告的前台”与“旧宿主 ff6300bf context.read 缺 surfacePhase 归一化出的前台”：后者模型已绑定时同样直接进总览，用户仍可手动切页；
// 只有宿主明确缺能力（plugin_api_unsupported）或旧 SDK 才手动启动（仪表盘）。没有证据的相位（其它失败）不猜。
const lifecycle = lifecyclePort(api);
// 应用就绪握手（SDK 契约 lifecycle.readyToActivate）：初始只读准备做完后声明一次——后台是预备落定（成功或未成功，前台都有冷读恢复），前台是初始化（恢复标识与模型并发）落定；连接诊断按需，不计入。
// SDK 幂等、只在宿主通告契约后发一次、无契约宿主不发。预备进行中则等它落定；生命周期订阅未建立不声明（宿主提升后应用会收不到前台通告）。
function announceReadyToActivate(): void {
  if (activationRequested || disposed || !lifecycle || !subscribed) return;
  if (preparation && !preparationSettled) return;
  activationRequested = true;
  readyToActivate(lifecycle);
}
// 落地页：“overview” = 宿主已确认本表面在前台（通告 foreground，或 context.read 归一化为 foreground）→ 已绑定、无待核验恢复、无草稿时实际进入项目总览
// （有预备则核对复用，没有则前台冷读）；“manual” = 宿主明确缺能力（plugin_api_unsupported）或旧 SDK 没有生命周期成员的手动启动（首屏仪表盘）。
function startForeground(landing: "overview" | "manual" = "manual"): void {
  if (manager || disposed) return;
  const started = startManager(api, status, (value) => { managerDirty = value; }, (action, origin, notice) => confirmLeave(action, origin, () => true, notice), (value) => {managerBusy=value;availability();}, () => busy, () => {
    if (section === "settings") showSection("invoicing", document.querySelector('[data-section="invoicing"]'));
  }, (entry, origin) => switchSection(entry.section, origin, entry), { preparation, lazyLists: landing === "overview" });
  manager = started;
  availability();
  render();
  // 首次快照不能覆盖已到达的展示更新。
  let presentationChanged = false;
  let unsubscribeTheme = (): void => {};
  try { unsubscribeTheme = api.context.onChanged(value => { presentationChanged=true;applyTheme(value); }); } catch { /* 无展示通道时使用CSS回退 */ }
  unsubscribePresentation = unsubscribeTheme;
  void api.context.current().then(value => { if (!presentationChanged) applyTheme(value); }).catch(() => {});
  // 首屏保留“尚未读取”，用户可直接办理业务或主动读取仪表盘。
  // 前台启动同样在初始只读准备（恢复标识与模型并发）落定后声明可激活（SDK 幂等、只发一次）；连接诊断只在打开设置页时读取，不占首屏路径。
  const initialized = (): void => { managerReady = true; availability(); announceReadyToActivate(); };
  void started.initialized.then(initialized, initialized);
  // #596 用户打开表面就是来看项目总览：等初始化落定，正常情形（模型已绑定、无待核验恢复、无草稿、用户未另选页）下实际选中“项目总览”标签，
  // 并以正式读取收尾——后台已预备（或正在预备）就核对复用，没有预备（预备未成功 / 被取消）就前台完整读取；非正常情形留在仪表盘，由状态区说明原因。
  if (landing === "overview") void (async () => {
    await started.initialized;
    if (disposed || section !== "dashboard" || managerDirty || started.hasPending() || started.authority.pendingUnknown) return;
    if (started.authority.model?.status !== "completed") return;
    switchSection("overview", document.querySelector('[data-section="overview"]'));
  })();
}
if (!lifecycle) startForeground("manual");
else {
  // 后台通告：只启动一次只读准备；前台通告：启动管理器并以总览落地。先订阅再确认权威阶段，避免漏掉两次读取之间的变化。
  const begin = (): void => {
    if (preparation || disposed || manager) return;
    preparationSettled = false;
    preparation = startOverviewPreparation(api);
    void preparation.promise.then(() => { preparationSettled = true; announceReadyToActivate(); });
  };
  try { stopLifecycle = lifecycle.onChanged(phase => { if (phase === "foreground") startForeground("overview"); else begin(); }); subscribed = true; }
  catch (error) { if (lacksLifecycleSupport(error)) startForeground("manual"); }
  // 尚未通告阶段：向宿主确认一次（context.read，后台准入）。回复合入后台（预热帧）就只做准备等前台通告；归一化为 foreground = 表面已在前台
  // （不预热的新宿主，或固定旧宿主 ff6300bf 支持 context.read 但没有 surfacePhase）→ 以总览落地，没有预备就冷读；宿主缺能力才手动启动。
  // 其它失败不猜相位：后台绝不执行前台初始化，只等宿主明确通告前台（上面的订阅仍然有效；此时没有进行中的预备，可以声明就绪）。
  if (subscribed && lifecycle.current() === undefined && !manager)
    void lifecycle.whenForeground().then(() => startForeground("overview"), error => { if (lacksLifecycleSupport(error)) startForeground("manual"); else announceReadyToActivate(); });
}
window.addEventListener("pagehide", () => {
  disposed = true;
  removeHelp();
  stopLifecycle();
  preparation?.cancel();
  protection.setVisible(false);
  manager?.unmountOverview();
  unsubscribePresentation();
  api.dispose();
}, { once: true });
