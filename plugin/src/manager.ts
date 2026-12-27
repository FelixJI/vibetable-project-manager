import { materialListEditor, pendingMaterialList } from "./material-list-panel.ts";
import { isMaterialListPlan } from "./material-list.ts";
import { pageRows } from "./page-rows.ts";
import { documentLookup, type DocumentMatch } from "./document-lookup.ts";
import { setOptions, type Choice } from "./select-options.ts";
import { bindSearchInput, describeMaterial } from "./material-picker.ts";
import { controlValue, currentCatalogProject, PendingCatalogError, recordSources, retainCatalogInput, termsSources, type CatalogProject } from "./catalog-read.ts";
import { failedWorkspaceCollections, sameProjection, setWorkspacePaging, workspacePaging, readLinkedWorkspace, workspaceSourcesChanged, readWorkspace, type OverviewWorkspaceSnapshot } from "./workspace.ts";
import { byId } from "./domain/indexes.ts";
import { readFailureMessage, snapshotAccessLost, snapshotLimit, WorkspaceBindingError } from "./snapshot-stage.ts";
import { startPlanning } from "./planning.ts";
import { startDelivery } from "./delivery.ts";
import { startInvoicing } from "./invoicing.ts";
import { startOverview, type Locate, type OverviewEntry } from "./overview-panel.ts";
import { caseReferenceScopeProblem, FOLLOWUP_SOURCE_ENTITIES } from "./followup-writes.ts";
import { ExtensionSchemaChanged, readExtensionValues } from "./extension-reader.ts";
import { startReports } from "./reports-panel.ts";
import { pendingCatalogReview } from "./catalog-review.ts";
import { pendingReportReview } from "./pending-report.ts";
import type { ConfirmDiscard, FocusAfterConfirm, Section } from "./panel-actions.ts";
import type { OverviewPreparation } from "./surface-lifecycle.ts";
import { PluginCapabilityError, type JsonObject, type SurfaceCapabilities, type SurfaceModelStatus, type TransactionApplied, type TransactionPlan, type TransactionStatus } from "@vibetable/plugin-sdk";
import { SAVE_ACTIONS, RecoveryPersistenceError, commitOutcome, describeCommitFailure, type CommitStage } from "./commit-outcome.ts";
import { saveGuidance } from "./save-guidance.ts";
import { Authority, PendingBudgetScopeError, PendingFreezeError, type AuthorityRow } from "./authority.ts";
import { MODEL_DECLARATION, MODEL_VERSION, TRANSACTIONS_DECLARATION, STAGE_NAMES } from "./domain/binding.ts";
import { packageFromAuthority } from "./domain/authority-model.ts";
import { EDITABLE_ENTITIES, IMMUTABLE_ENTITIES, CHOICES, editableFields, requiredFields, catalogIssues, catalogPlan } from "./catalog.ts";
import { saveTermsDraftPlan, confirmStandardTermsPlan, confirmSpecialTermsPlan, standardRatiosReady, specialRatiosReady, stageAmountText, warrantyProjection, stageDueProjection, checkedDays, validateWarrantyAgreement, warrantyAgreementValues, type WarrantyAgreement, type StageTrigger, type DraftInput } from "./domain/terms.ts";

const STAGE_LABELS = ["预付款", "到货款", "验收款", "审计款", "质保金"];
/** 状态与诊断简述与固定宿主原生窗口口径一致；未知代码原样呈现，不臆造解释。 */
const MODEL_STATUS_LABELS: Record<SurfaceModelStatus["status"], string> = {unconfigured:"未配置",pending:"配置中",partial:"部分完成",failed:"配置失败",completed:"表组已配置",stale:"绑定已失效"};
export const MODEL_DIAGNOSTIC_REASONS: Readonly<Record<string, string>> = {
  "plugin_model_table_missing": "原表不存在或物理标识已变化",
  "plugin_model_field_missing": "原字段不存在或物理标识已变化",
  "plugin_model_field_access_denied": "字段不可访问",
  "plugin_model_type_mismatch": "字段类型不兼容",
  "plugin_model_precision_loss": "数字精度不兼容，禁止自动转换或舍入",
  "plugin_model_relation_mismatch": "关联两端、基数或登记信息不一致",
  "plugin_model_history_unknown": "无法核实原表历史",
  "plugin_model_history_present": "原表或目标表已有记录或写入历史",
  "plugin_model_relation_protected": "原目标或新目标已用于现有关系",
  "plugin_model_rule_protected": "原目标或新目标受已登记事务规则保护",
  "plugin_model_name_conflict": "名称与现有对象冲突，请手动映射",
  "plugin_model_mapping_required": "必须选择已有对象",
  "plugin_model_duplicate_mapping": "多个逻辑对象不能映射到同一对象",
};
const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const text = (value: unknown): string => value === null || value === undefined ? "待确认" : Array.isArray(value) ? value.join("、") : String(value);
const str = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
function option(select: HTMLSelectElement, value: string, label: string): void { const node = document.createElement("option"); node.value = value; node.textContent = label; select.append(node); }
function storedChoice(select: HTMLSelectElement, value: string): void {
  select.value = value;
  if (value && select.value !== value) {
    option(select, value, `待修复：${value}`);
    select.lastElementChild!.setAttribute("data-unavailable", "");
    select.value = value;
  }
}
function labelRow(row: AuthorityRow): string { return [...new Set([row.values.code,row.values.name,row.values.label].filter(value=>typeof value === "string" && value !== ""))].join(" · ") || "未命名记录"; }
function labelProject(row: AuthorityRow): string {
  return [str(row.values.code) ?? "未填写项目编号", str(row.values.name) ?? "未填写项目名称"].join(" · ");
}

/** 协调业务面板与宿主的事务预览、保存和恢复。 */
export function startManager(api: SurfaceCapabilities, report: (message: string, state?: "info" | "loading" | "error") => void, changed: (dirty: boolean) => void, confirmDiscard: ConfirmDiscard, activityChanged: (busy: boolean) => void, appBusy: () => boolean, showAppliedInvoice: () => void, locateOverview: Locate, options: { preparation?: OverviewPreparation; lazyLists?: boolean } = {}) {
  const authority = new Authority(api);
  let busy = false;
  // #596 后台预备后的前台启动（lazyLists）：首屏是项目总览，初始化不读与总览无关的项目 / 条款列表，首次打开“项目与合同”页时再读；
  // 权威恢复（待核验事务）与模型校验照旧。旧宿主手动启动（无 lazyLists）仍在初始化读完两个列表，行为不变。
  const lazyLists = options.lazyLists === true;
  let recordSnapshot: OverviewWorkspaceSnapshot | undefined;
  let termsSnapshot: OverviewWorkspaceSnapshot | undefined;
  type Draft = "record" | "terms" | Exclude<Section, "dashboard" | "settings" | "projects">;
  const draftsInProgress = new Set<Draft>();
  // 重载候选时不能用别的窗口写入的新版本代替当前编辑基线。
  let selectedDraft: AuthorityRow | undefined;
  function setDirty(scope: Draft, value: boolean): void {
    if (value) draftsInProgress.add(scope);
    else draftsInProgress.delete(scope);
    changed(draftsInProgress.size > 0);
  }
  // 从设置返回同一编辑区不应触发丢弃；建档和条款各自保存，仪表盘与总览共享一份编辑器。
  function ownsDrafts(section: Section, viaSaveShortcut: boolean): boolean {
    return [...draftsInProgress].every(scope => {
      // 保存校验快捷入口保留当前编辑。建档和条款也允许从设置导航往返修复映射。
      const projectForm = scope === "record" || scope === "terms";
      if (section === "settings") return !authority.ready && (projectForm || (viaSaveShortcut && authority.model?.status === "completed"));
      if (projectForm) return section === "projects";
      if (scope === "overview") return section === "overview" || section === "dashboard";
      return section === scope;
    });
  }
  // 交付待用输入不阻止已保存单据重读。撤权后它也会进入草稿集合，不能随另一页的草稿一并清掉。
  function retainedDelivery() {
    const label = delivery.retainedInput();
    if (!label) return;
    return { label, keepOnSwitch: [...draftsInProgress].some(scope => scope !== "delivery") };
  }
  function replace(scopes: readonly ("record" | "terms")[], origin: HTMLElement, action: () => void | Promise<void>, focus?: () => HTMLElement | null): void {
    if (busy || appBusy() || authority.pending || origin.matches(":disabled") || !$("leave").hidden || !origin.isConnected) return;
    const run = async (focusAfter?: FocusAfterConfirm) => {
      if (!origin.isConnected) return true;
      const ok = await act(async () => {await action();for (const scope of scopes) setDirty(scope,false);});
      const target = ok && focus?.();
      if (target && !target.closest("[hidden]")) {
        if (focusAfter) focusAfter(target);
        else target.focus();
      }
      return ok;
    };
    if (scopes.some(scope => draftsInProgress.has(scope))) confirmDiscard(run,origin); else void run();
  }
  let termsConfirmValid = false;
  let recordEditor: "unavailable" | "choose-package" | "ready" = "unavailable";
  let termsReady = false;
  let entity = "projects";
  type PackageScope = { readonly project: CatalogProject; readonly projectSearch: string };
  type ScopedPackage = { readonly scope: PackageScope; readonly row?: AuthorityRow; readonly destination?: CatalogProject };
  let packageScope: PackageScope | undefined;
  let scopedPreview: ScopedPackage | undefined;
  let records: { row: AuthorityRow; label: string; searchText: string }[] = [];
  let selected: AuthorityRow | undefined;
  let recordAttempted = false;
  const touchedRecordFields = new Set<string>();
  type Control = HTMLInputElement | HTMLSelectElement;
  const recordFields = () => $("record-fields").querySelectorAll<Control>("input,select");
  const originalValues = new Map<string, string | boolean>();
  const changedFields = new Set<string>();
  function rememberOriginal(input: Control) {
    originalValues.set(input.id, controlValue(input));
    changedFields.delete(input.id);
  }
  function trackEdit(input: Control) {
    if (controlValue(input) === originalValues.get(input.id)) changedFields.delete(input.id);
    else changedFields.add(input.id);
  }
  let retainedRecord: ReturnType<typeof retainCatalogInput> | undefined;
  let retainedTerms: (ReturnType<typeof retainCatalogInput> & { stagesFromCommon: boolean; repairingBasis: boolean }) | undefined;
  let stagesFromCommon = false, repairingBasis = false;
  let recordProblem = "", termsProblem = "", historyProblem = "";
  let draftListBlocked = false, basisBlocked = false;
  let afterApplied: ((result: TransactionApplied) => void | Promise<void | "invoicing">) | null = null;
  // 条款事实来自独立的宿主查询快照，目录标签缓存的清理不能改变条款口径。
  let termsFacts: {packages: readonly AuthorityRow[]; agreements: readonly AuthorityRow[]} | null = null;
  const relationIndices = new WeakMap<readonly AuthorityRow[], ReadonlyMap<unknown, AuthorityRow>>();
  function relatedRow(table: string, id: unknown): AuthorityRow | undefined {
    const rows = recordSnapshot?.rows[table];
    if (!rows || !id) return undefined;
    let index = relationIndices.get(rows);
    if (!index) {
      index = byId(rows);
      relationIndices.set(rows, index);
    }
    return index.get(id);
  }
  function labelFor(row: AuthorityRow): string {
    if (row.values.code || row.values.name || row.values.label) return labelRow(row);
    const labels = [];
    for (const [field, table] of [["package", "packages"], ["agreement", "agreements"], ["party", "parties"], ["material", "materials"]] as const) {
      const target = relatedRow(table, row.values[field]);
      if (target) labels.push(labelRow(target));
    }
    return labels.join(" · ") || "未命名记录";
  }
  // stale 诊断定位：实际逻辑键（带中文标签）→ 旧 canonical 绑定 → 简洁原因；技术标识只在此处显示。
  function modelDiagnosticText(item: {readonly code: string; readonly path: string}): string {
    const [entityKey, fieldKey] = item.path.split(".");
    const definition = MODEL_DECLARATION.entities.find(entry => entry.key === entityKey);
    const field = fieldKey ? definition?.fields.find(entry => entry.key === fieldKey) : undefined;
    const binding = authority.model?.bindings[entityKey];
    const canonical = binding ? fieldKey ? `${binding.tableId}/${binding.fields[fieldKey] ?? "未绑定"}` : binding.tableId : "未绑定";
    return `${[definition?.label, field?.label].filter(Boolean).join(" · ") || item.path}（${item.path}）→ 旧绑定 ${canonical}：${MODEL_DIAGNOSTIC_REASONS[item.code] ?? item.code}`;
  }

  $("project-manager").innerHTML = `
    <div class="section-heading"><h2>项目与合同</h2>
      <button id="records-refresh" type="button" data-help="重新读取当前类别、关联资料与条款。有未保存输入时会先请你确认。">刷新列表</button>
    </div>
    <p id="record-read-warning" class="notice-panel" role="status" hidden>部分资料尚未刷新。选择商务条款旁的“更新可选资料”，可保留未保存的输入并重读。</p>
    <section id="package-scope" aria-label="包件范围" hidden>
      <div><p class="muted">当前项目</p><h3 id="package-scope-project"></h3></div>
      <div id="package-scope-actions" class="fields"></div>
    </section>
    <div class="manager-grid">
      <aside aria-label="资料列表">
        <label>资料类别<select id="entity-select" data-help="切换到项目、包件、物料、价格版本或其他资料。"></select></label>
        <label>查找资料<input id="record-search" type="search" autocomplete="off" placeholder="输入编码或名称" aria-controls="record-list" data-help="仅筛选已读取的列表，保留正在编辑的表单。"></label>
        <button id="record-search-clear" type="button" hidden>清除搜索</button>
        <p id="record-count" role="status" class="muted"></p>
        <div id="record-pages" class="page-bar" hidden></div>
        <ul id="record-list" class="record-list" aria-label="已读取的资料"></ul>
      </aside>
      <div>
        <div class="section-heading"><div><h3 id="record-heading">新建项目</h3><span id="record-selection" class="muted"></span></div>
          <div id="record-actions" class="fields record-modes"><button id="material-list-open" type="button" hidden>粘贴物料清单</button>
          <button id="record-new" type="button" data-help="在当前类别新建一条记录。已有输入时会先请你确认。">新建</button></div></div>
        <div id="material-list" hidden></div>
        <form id="record-form" aria-labelledby="record-heading" novalidate>
          <div id="record-fields" class="form-grid"></div>
          <p id="record-feedback" role="status" class="notice-panel"></p>
          <div class="fields record-save-actions">
            <button id="record-save" class="primary" type="button" data-help="先核对变更和关联记录，再到设置确认保存。">预览保存</button>
            <button id="record-cancel" type="button" hidden>取消编辑</button>
          </div>
        </form>
        <div id="record-detail" class="detail"></div>
      </div>
    </div>
    <hr><div class="section-heading"><h2>商务条款</h2>
      <button id="terms-refresh-options" type="button" data-help="重读包件、合同和条款列表，保留正在编辑的内容，不会提交。">更新可选资料</button>
    </div>
    <div class="fields" id="terms-conflict-actions" hidden>
      <span id="terms-conflict" role="alert"></span>
      <button id="terms-reload" type="button" data-help="仅重读当前草稿。放弃未保存的条款前会请你确认。">重载草稿</button>
    </div>
    <div class="form-grid"><label>已保存草稿<select id="terms-draft" aria-describedby="terms-conflict"><option value="">新草稿</option></select></label><label>包件<select id="terms-package"></select></label><label>口径<select id="terms-kind" data-help="普通条款共用一个基数，阶段增量合计为 100%。其他口径需选择合同依据。"><option value="standard">共同基数、分阶段增量合计100%</option><option value="staged_non_full">有依据：非100%分阶段约定</option><option value="per_stage_basis">有依据：阶段独立基数</option></select></label><label>明确选择依据合同<select id="terms-basis"></select></label><label>金额口径<select id="terms-base-kind"><option value="package_net">本包件净额</option><option value="package_gross">本包件含税额</option><option value="explicit_basis">约定基数</option></select></label><label>本包件基数（元）<input id="terms-common-base" data-help="仅填写本包件金额，不能用整个合同总额代替。" inputmode="decimal" placeholder="仅本包件，如 600"></label><label>特殊约定总比例<input id="terms-total" data-help="填入合同约定的总比例，例如 105% 填 1.05。" placeholder="如 1.01；普通模式不使用"></label><label>质保时长<input id="terms-warranty-duration" placeholder="未知可留空"></label><label>单位<select id="terms-warranty-unit"><option value="">未知</option><option value="day">天</option><option value="month">月</option><option value="year">年</option></select></label><label>起算规则<select id="terms-warranty-start"><option value="">未知</option><option value="acceptance">验收</option><option value="delivery">交付</option><option value="explicit">约定日期</option></select></label><label>变更依据补充<input id="terms-note" placeholder="补充说明，可留空"></label></div>
    <div class="table-scroll" tabindex="0" role="region" aria-label="五阶段付款条款"><table class="terms-table"><caption class="sr-only">付款比例、基数与期限</caption><thead><tr><th scope="col">阶段</th><th scope="col">比例</th><th scope="col">本包件基数</th><th scope="col">触发规则</th><th scope="col">触发说明</th><th scope="col">触发后天数</th><th scope="col">保函替代约定</th><th scope="col">推导金额</th></tr></thead><tbody id="terms-stages"></tbody></table></div>
    <p id="terms-feedback" role="status"></p><div class="fields"><button id="terms-save" data-help="保存可继续修改的条款草稿。" type="button">预览保存草稿</button><button id="terms-confirm" data-help="核对五个阶段的比例、基数和依据，确认后生成固定版本。" type="button" class="primary">预览确认新版本</button></div><details class="field-help"><summary>填写说明</summary><p>10%填0.1；空白表示未知，0表示明确为零。基数只填本包件金额，不填整个合同总额。保函替代保留名义比例，不代表到账，也不扣减发票。确认后形成固定版本，变更请另建版本并选择依据。</p></details>
    <h3>历史条款</h3><select id="terms-version" data-help="查看已确认版本的条款和推导金额。" aria-label="历史条款版本"><option value="">请选择具体版本</option></select><div id="terms-history" class="detail"></div>`;
  $("model-settings").innerHTML = `
    <h2>工作区配置</h2>
    <div class="fields"><button id="model-create" data-help="由宿主配置插件所需的业务表，执行前可在宿主确认。" type="button">创建或更新表组</button><button id="model-map" type="button">映射已有表</button><button id="model-repair" data-help="依据绑定诊断重新匹配表和字段，修复后还需确认保存校验。" type="button">修复映射</button><button id="model-read" type="button">重新读取映射</button><button id="model-status" type="button">查询配置进度</button><button id="rules-configure" data-help="本次打开工作区后需要确认校验规则，确认后才可预览保存。" type="button">${SAVE_ACTIONS.configure}</button></div>
    <p id="model-summary" role="status" tabindex="-1"></p><ul id="model-diagnostics" hidden aria-label="绑定诊断"></ul><details><summary>配置详情</summary><p id="model-state"></p><div id="model-bindings" class="table-scroll"></div></details>
    <details><summary>连接诊断</summary><ul id="diagnostics" aria-label="能力诊断"><li>打开设置页时检测宿主能力。</li></ul></details><h3>保存与恢复</h3><p id="transaction-state" tabindex="-1">没有待处理事务</p><p id="transaction-summary" role="status"></p><p id="transaction-project" hidden></p><section id="pending-material-list" aria-label="待新增物料" hidden></section><section id="pending-report" aria-label="待签发报表" hidden></section><div class="fields"><button id="transaction-submit" data-help="核对影响范围后提交当前预览。含删除操作时，宿主还会要求确认。" type="button" class="primary">${SAVE_ACTIONS.submit}</button><button id="transaction-recover" data-help="向宿主查询原请求的处理结果，不重复提交。" type="button">${SAVE_ACTIONS.recover}</button><button id="transaction-refresh" data-help="使用原请求重新核对预览，不会自动提交。" type="button">${SAVE_ACTIONS.refresh}</button><button id="transaction-discard" data-help="放弃待确认的预览，保留本次编辑内容。" type="button">${SAVE_ACTIONS.discard}</button></div><details><summary>事务详情</summary><p id="transaction-identity"></p><pre id="transaction-effects"></pre></details>
    <h3>扩展字段</h3><p class="muted">选择工作区中的表和字段查看内容，编辑请返回宿主表格。</p><div class="fields"><button id="extension-describe" type="button">查看工作区表</button><select id="extension-table" aria-label="授权扩展表"></select><button id="extension-fields-load" type="button">选择字段</button><select id="extension-field" aria-label="授权扩展字段"></select><button id="extension-query" data-help="只读取已选字段，不会修改扩展表。" type="button">读取所选字段</button></div><div id="extension-pages" class="page-bar" hidden></div><div id="extension-result" class="detail"></div>`;
  const termsFields = document.querySelector<HTMLElement>("#project-manager > .form-grid")!;
  termsFields.className="terms-groups";
  for (const [legend,ids] of [["条款",["terms-draft","terms-package","terms-kind","terms-basis","terms-note"]],["金额",["terms-base-kind","terms-common-base","terms-total"]],["质保约定",["terms-warranty-duration","terms-warranty-unit","terms-warranty-start"]]] as const) {
    const group=document.createElement("fieldset");const heading=document.createElement("legend");heading.textContent=legend;group.append(heading);const fields=document.createElement("div");fields.className="form-grid";for(const id of ids) fields.append($(id).closest("label")!);group.append(fields);termsFields.append(group);
  }
  for (const key of EDITABLE_ENTITIES) option($<HTMLSelectElement>("entity-select"), key, MODEL_DECLARATION.entities.find(item => item.key === key)!.label);
  $<HTMLSelectElement>("entity-select").value = entity;
  STAGE_NAMES.forEach((_, i) => {
    const tr = document.createElement("tr");
    const heading = document.createElement("th"); heading.textContent = STAGE_LABELS[i]; heading.scope = "row"; tr.append(heading);
    for (const [prefix, title, kind] of [["r", "比例", "text"], ["b", "本包件基数", "text"], ["t", "触发说明", "text"], ["d", "触发后天数", "text"], ["g", "保函替代约定", "checkbox"]]) {
      if (prefix === "t") {
        const eventCell = document.createElement("td"); const eventSelect = document.createElement("select"); eventSelect.id = `terms-e${i+1}`; eventSelect.setAttribute("aria-label",`${STAGE_LABELS[i]}触发规则`);
        for (const [value,label] of [["pending","未约定"],["signing","签订"],["delivery","交付"],["acceptance","验收"],["audit","审计"],["warranty_end","质保到期"],["explicit","约定日期"]]) option(eventSelect,value,label);
        eventCell.append(eventSelect); tr.append(eventCell);
      }
      const td = document.createElement("td"); const input = document.createElement("input"); input.id = `terms-${prefix}${i + 1}`; input.type = kind;
      if (prefix === "r") { input.inputMode = "decimal"; input.dataset.help = "按小数填写比例，10% 填 0.1。空白表示未知，0 表示明确为零。"; }
      if (prefix === "b") { input.inputMode = "decimal"; input.dataset.help = "阶段独立基数只填本包件在这一阶段约定的金额。"; }
      if (prefix === "g") input.dataset.help = "保函替代保留名义比例，不代表到账，也不扣减开票额。";
      if (prefix === "d") input.setAttribute("aria-describedby", `terms-a${i + 1}`);
      input.setAttribute("aria-label", `${STAGE_LABELS[i]}${title}`);
      td.append(input); tr.append(td);
    }
    const amount = document.createElement("td"); amount.id = `terms-a${i + 1}`; tr.append(amount); $("terms-stages").append(tr);
  });
  const termsInputs = document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("#terms-stages input, #terms-stages select, #terms-package, #terms-kind, #terms-basis, #terms-total, #terms-common-base, #terms-base-kind, #terms-note, #terms-warranty-duration, #terms-warranty-unit, #terms-warranty-start");
  const basisChoice = $<HTMLSelectElement>("terms-basis");
  const packageChoice = $<HTMLSelectElement>("terms-package");
  const commonBase = $<HTMLInputElement>("terms-common-base");
  const stageBases = STAGE_NAMES.map((_, i) => $<HTMLInputElement>(`terms-b${i+1}`));
  termsInputs.forEach(rememberOriginal);
  const track = (scope: Draft) => (value: boolean) => setDirty(scope, value);
  const planning = startPlanning($("planning"), authority, act, prepare, track("planning"), confirmDiscard);
  const delivery = startDelivery($("delivery"), authority, act, prepare, track("delivery"), confirmDiscard);
  const invoicing = startInvoicing($("invoicing"), authority, act, prepare, track("invoicing"), confirmDiscard);
  const reports = startReports($("reports"), authority, act, prepare, track("reports"), confirmDiscard);
  const overview = startOverview($("dashboard-overview"), authority, act, prepare, track("overview"), confirmDiscard, locateOverview, report, options.preparation);
  overview.mount($("dashboard-overview"), "dashboard");
  const showCatalogReview = pendingCatalogReview($("pending-report"));
  let checkingTransaction = false;
  const readToggle = $<HTMLButtonElement>("workspace-read-toggle");
  readToggle.onclick = () => {
    if (busy || appBusy() || !$("leave").hidden) return;
    const paged = !workspacePaging(authority);
    setWorkspacePaging(authority, paged);
    $("workspace-read-mode").toggleAttribute("data-paged", paged);
    $("workspace-read-state").textContent = "本窗口读取 · " + (paged ? "完整分页" : "普通模式");
    readToggle.textContent = paged ? "恢复普通模式" : "启用完整分页";
  };
  const materials = materialListEditor($("material-list"), track("record"));
  const materialReview = pendingMaterialList($("pending-material-list"));
  const reportReview = pendingReportReview($("pending-report"), availability);
  function termsWritable(): boolean {
    return termsReady && basisChoice.selectedIndex >= 0 &&
      (!repairingBasis || (packageChoice.value === selectedDraft?.values.package && !basisBlocked && !draftListBlocked));
  }
  function availability(): void {
    readToggle.disabled = busy;
    overview.availability(busy);
    reports.availability(busy);
    planning.availability(busy);
    delivery.availability(busy);
    invoicing.availability(busy);
    const pending = authority.pending !== null;
    const writable = authority.ready && !pending && !busy;
    $<HTMLButtonElement>("record-save").disabled = !writable || recordEditor !== "ready" || materials.active;
    const openList = $<HTMLButtonElement>("material-list-open");
    openList.hidden = entity !== "materials" || materials.active;
    openList.disabled = busy || pending || !recordSnapshot;
    $("record-new").textContent = materials.active ? "返回单笔" : packageScope ? "新建包件" : "新建";
    materials.availability(recordEditor === "ready" && !busy && !pending, writable);
    for (const id of ["terms-save", "terms-confirm"]) $<HTMLButtonElement>(id).disabled = !writable || !termsWritable() || (id === "terms-confirm" && (!termsConfirmValid || !termsFacts));
    $<HTMLButtonElement>("rules-configure").disabled = busy || authority.model?.status !== "completed" || authority.pending?.phase === "submitted";
    for (const id of ["model-create", "model-map", "records-refresh", "entity-select"]) $<HTMLButtonElement>(id).disabled = busy || pending;
    $<HTMLButtonElement>("record-new").disabled = busy || pending || !recordSnapshot;
    $<HTMLButtonElement>("record-cancel").disabled = busy || pending;
    $<HTMLButtonElement>("record-search-clear").disabled = busy || pending || !recordSnapshot || !$<HTMLInputElement>("record-search").value;
    for (const control of document.querySelectorAll<HTMLButtonElement>("#package-scope-actions button, #project-packages"))
      control.disabled = busy || pending || !recordSnapshot;
    $("record-pages").inert = busy || pending;
    const transactionProject = $("transaction-project");
    const previewProject = pending && authority.preview && scopedPreview && scopedPreview.scope === packageScope && !authority.catalogPreviewBlocked
      ? (scopedPreview.destination ?? scopedPreview.scope.project).row : undefined;
    transactionProject.hidden = !previewProject;
    transactionProject.textContent = previewProject ? "所属项目：" + labelProject(previewProject) : "";
    for (const id of ["terms-refresh-options", "terms-reload"])
      $<HTMLButtonElement>(id).disabled = busy || pending || authority.model?.status !== "completed";
    // 修复映射仅在表组已配置或绑定失效时可用；待处理事务期间保护性禁用，避免换绑干扰原请求。
    $<HTMLButtonElement>("model-repair").disabled = busy || pending || (authority.model?.status !== "completed" && authority.model?.status !== "stale");
    const preview = authority.ready && authority.pending?.phase === "prepared" && authority.preview?.requestId === authority.pending.requestId
      ? authority.preview : null;
    showCatalogReview(!checkingTransaction && preview ? authority.catalogReview : undefined);
    const review = reportReview.update(checkingTransaction ? null : preview);
    materialReview(checkingTransaction ? null : preview);
    $<HTMLButtonElement>("transaction-submit").disabled = busy || !preview || !reportReview.canConfirm(preview);
    $<HTMLButtonElement>("transaction-recover").disabled = busy || !pending;
    $<HTMLButtonElement>("transaction-refresh").disabled = busy || authority.catalogPreviewBlocked || !authority.ready || authority.pending?.phase !== "prepared";
    // 冷重开的 prepared 记录（仅含技术恢复标识）必须先经「核验保存结果」/「刷新预览」确认宿主状态，才允许放弃。
    $<HTMLButtonElement>("transaction-discard").disabled = busy || !authority.canDiscard;
    // 已应用但重读失败时不接收会被新快照清掉的编辑，另一侧在编内容仍受保护。
    const bound = authority.model?.status === "completed";
    const warning = $("record-read-warning");
    const reasons = [...new Set([recordProblem, termsProblem, historyProblem].filter(Boolean))];
    if (!reasons.length && bound && ((recordSnapshot && recordEditor === "unavailable") || (termsSnapshot && !termsReady)))
      reasons.push("部分资料尚未刷新。");
    warning.hidden = !reasons.length;
    if (!reasons.length) warning.textContent = "";
    else warning.textContent = reasons.join(" ") + (pending
      ? " 请先到设置核验原请求。" : bound ? " 点「更新可选资料」可保留输入并重新读取。" : " 请到设置核对权限并重新读取映射。");
    document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("#record-fields input, #record-fields select")
      .forEach(input => input.disabled = busy || pending || recordEditor !== "ready" || input.hasAttribute("data-fixed-project"));
    const termsLocked = busy || pending || (!termsReady && (bound || !!termsProblem));
    termsInputs.forEach(input => input.disabled = termsLocked);
    $<HTMLSelectElement>("terms-draft").disabled = busy || pending || draftListBlocked || !termsSnapshot;
    basisChoice.disabled = termsLocked || basisBlocked;
    packageChoice.disabled = termsLocked || repairingBasis;
    $<HTMLSelectElement>("terms-version").disabled = busy || !termsSnapshot;
    const ordinary = $<HTMLSelectElement>("terms-kind").value === "standard";
    commonBase.disabled = termsLocked || !ordinary;
    for (const base of stageBases) base.disabled = termsLocked || ordinary;
    $<HTMLInputElement>("record-search").disabled = busy || pending || !recordSnapshot;
    document.querySelectorAll<HTMLButtonElement>("#record-list button").forEach(button => button.disabled = busy || pending);
    const guidance = saveGuidance(authority, afterApplied !== null);
    $("blocked-write").hidden = !guidance?.banner;
    $("blocked-write").textContent = guidance?.banner ?? (authority.ready ? `模型与规则已就绪。请先核对预览，再点「${SAVE_ACTIONS.submit}」。含删除操作时，宿主还会要求确认。` : authority.model?.status === "stale" ? "绑定已失效，业务保存已禁用。请在设置按诊断修复映射后重新确认规则。" : authority.pendingUnknown ? "待核验状态未确认，业务保存已禁用。请保留现场，修复映射或重新读取映射后重试。" : "尚未配置，业务保存已禁用。请到设置完成配置。");
    $("transaction-state").textContent = authority.pendingUnknown ? "恢复标识暂不可读或无效（绑定失效、存储失败或非法标识）；不会当作无待核验，写入保持禁用。"
      : review === "invalid" ? "原请求的待签发报表无法核对，确认保存已禁用。"
      : review === "checking" ? "正在读取原请求的待签发报表。"
      : guidance?.summary ?? "没有待处理事务";
    if (authority.catalogPreviewBlocked) {
      $("blocked-write").hidden = false;
      $("blocked-write").textContent = $("transaction-state").textContent =
        "原预览的资料已失效。请核验保存结果，确认未提交后放弃预览，再重新读取资料。";
    }
    $("transaction-identity").textContent = authority.pending?.requestId ?? "";
    // 只展示当前有效预览的影响，原请求被拒、放弃或已应用时不得保留上次内容。
    const operations = { insert: "新增", update: "更新", delete: "删除", archive: "归档", restore: "恢复" };
    const counts = new Map<string, number>();
    const visible = checkingTransaction ? null : preview;
    if (visible) {
      const bindings = visible.model.bindings;
      const names = new Map(MODEL_DECLARATION.entities.map(entity => [bindings[entity.key]?.tableId, entity.label]));
      for (const effect of visible.effects) {
        const label = operations[effect.operation] + (names.get(effect.tableId) ?? effect.tableId);
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
    const summary = [...counts].map(([label, count]) => `${label} ${count} 条`).join(" · ");
    if ($("transaction-summary").textContent !== summary) $("transaction-summary").textContent = summary;
    const effects = visible?.effects.map(effect => `${effect.operation} · ${effect.tableId} / ${effect.recordId}`).join("\n") ?? "";
    if ($("transaction-effects").textContent !== effects) $("transaction-effects").textContent = effects;
  }
  /** 上次渲染诊断列表与绑定列表所用的模型对象。Authority 每次读取 / 配置 / 查询进度都返回新对象，从不原地改写 bindings；
   *  同一模型对象时这些只由模型决定的 DOM 不重建——总览只读刷新经 act 收尾时，不可见设置页的绑定列表保留原节点，权限状态与按钮仍由 availability 刷新。 */
  let renderedModel: SurfaceModelStatus | null | undefined;
  function renderModel(): void {
    const model = authority.model;
    const diagnostics = model?.diagnostics ?? [];
    $("model-summary").textContent = model ? `${MODEL_STATUS_LABELS[model.status]}${["pending","partial","failed"].includes(model.status) ? ` · ${model.completed ?? 0}/${model.total ?? 0}` : ""}${authority.rulesReady ? " · 保存校验已确认" : model.status === "completed" ? " · 请确认保存校验" : model.status === "stale" ? " · 请修复映射后重新确认规则" : model.status === "unconfigured" ? " · 请选择新建或映射已有表" : " · 请查询配置进度并核对绑定"}` : "未读取配置，请重试";
    const issues = $("model-diagnostics");
    $("model-state").textContent = model ? `模型 v${MODEL_VERSION} · ${model.status} · 已完成 ${model.completed ?? 0}/${model.total ?? 0} 步${model.errorCode ? ` · ${model.errorCode}` : ""}${diagnostics.length ? ` · 诊断 ${diagnostics.length} 条` : ""} · ${authority.rulesReady ? "权威规则已登记" : "本次尚未确认规则"}（${TRANSACTIONS_DECLARATION.rules.length} 条）` : "尚未读取模型或没有权限";
    if (model === renderedModel) { availability(); return; }
    if (renderedModel?.status === "completed" && model?.status !== "completed") {
      // 从设置重新读取到失效绑定时，导航可能因未保存草稿或待核验请求跳过 load。
      const failure = authority.modelReadFailure ?? new WorkspaceBindingError("工作区绑定已不可用。");
      revokeCatalog(failure);
      planning.revoke(failure); delivery.revoke(failure); invoicing.revoke(failure);
      overview.documentFailed(failure);
    }
    if (renderedModel?.status === "completed" && model?.status === "completed") {
      const changed = (key: string) => {
        const previous = recordSnapshot?.projections[key] ?? termsSnapshot?.projections[key];
        if (!previous) return false;
        try { return !sameProjection(previous, authority.projection(key)); }
        catch { return true; }
      };
      if ([...recordSources(entity), ...termsSources].some(changed))
        revokeCatalog(new WorkspaceBindingError("工作区绑定已变化。"), changed);
    }
    renderedModel = model;
    issues.hidden = diagnostics.length === 0;
    issues.replaceChildren(...diagnostics.map(item => { const li = document.createElement("li"); li.textContent = modelDiagnosticText(item); return li; }));
    $("model-bindings").replaceChildren();
    if (model) for (const definition of MODEL_DECLARATION.entities) {
      const binding = model.bindings[definition.key];
      const details = document.createElement("details"); const summary = document.createElement("summary"); summary.textContent = `${definition.label} · ${definition.key} → ${binding?.tableId ?? "未绑定"} · ${definition.operations.join("/")}`; details.append(summary);
      for (const field of definition.fields) { const p = document.createElement("p"); p.textContent = `${field.label} · ${field.key} → ${binding?.fields[field.key] ?? "未绑定"} · ${field.type}${field.precision ? `/${field.precision}` : ""}${field.relation ? ` → ${field.relation.entity}.${field.relation.field} (${field.relation.cardinality})` : ""}`; details.append(p); }
      $("model-bindings").append(details);
    }
    availability();
  }
  // 切换资料类别或重新进入业务页成功时通常没有新提示。只撤下旧的直接超限提示，
  // 不清除保存已应用但刷新失败的回执，也不覆盖原请求状态。
  let limitNotice: string | undefined;
  function reportFailure(error: unknown) {
    const message = readFailureMessage(error);
    limitNotice = snapshotLimit(error) ? message : undefined;
    report(message, "error");
  }
  async function act(action: () => Promise<void | "invoicing">): Promise<boolean> {
    if (busy || appBusy() || !$("leave").hidden) return false;
    busy = true; availability(); activityChanged(true);
    let destination: void | "invoicing" = undefined;
    const prior = limitNotice;
    limitNotice = undefined;
    try {
      destination = await action();
      if (prior && !limitNotice && $("error").textContent === prior) report("");
      return true;
    } catch (error) {
      if (error instanceof PendingCatalogError) revokeCatalog(error.cause);
      reportFailure(error);
      return false;
    }
    finally {
      busy = false;
      renderModel();
      activityChanged(false);
      if (destination === "invoicing") showAppliedInvoice();
    }
  }
  function detail(target: string, values: JsonObject): void {
    $(target).replaceChildren();
    const dl = document.createElement("dl");
    for (const [key,value] of Object.entries(values)) { const dt = document.createElement("dt"); dt.textContent = key; const dd = document.createElement("dd"); dd.textContent = text(value); dl.append(dt,dd); }
    $(target).append(dl);
  }
  function packageDetails(row: AuthorityRow | undefined, key: string, snapshot: OverviewWorkspaceSnapshot | undefined) {
    if (!row || key !== "packages") return null;
    if (!snapshot) throw new Error("包件资料尚未读取，请先刷新列表。");
    return packageFromAuthority(row, snapshot.rows.package_agreement_bindings);
  }
  // 仅允许直接维护的可选关联显式清空。确认义务反向指向冻结的 draft_source。
  function clearableRelation(key: string): boolean {
    return (entity === "projects" && key === "customer") || (entity === "package_materials" && key === "price_version");
  }
  function renderRecord(row?: AuthorityRow, domainPackage = packageDetails(row, entity, recordSnapshot), newScopedPackage = false): void {
    if (!recordSnapshot || (row && !recordSnapshot.rows[entity].includes(row))) throw new Error("项目资料尚未读取，请先刷新列表。");
    retainedRecord = undefined;
    recordProblem = "";
    for (const input of recordFields()) {
      originalValues.delete(input.id);
      changedFields.delete(input.id);
    }
    const related = recordSnapshot.rows;
    recordEditor = "unavailable";
    materials.close();
    selected = row;
    selectRecord();
    recordAttempted = false; touchedRecordFields.clear();
    const definition = MODEL_DECLARATION.entities.find(item => item.key === entity)!;
    const required = requiredFields(entity);
    const scopeIdle = !!packageScope && !row && !newScopedPackage;
    const fixedProject = newScopedPackage ? packageScope?.project.row : undefined;
    const mode = !row ? "新建" : IMMUTABLE_ENTITIES.includes(entity) ? "查看" : "查看 / 编辑";
    $("record-heading").textContent = scopeIdle ? "所属包件" : mode + definition.label;
    renderPackageActions();
    $("record-selection").textContent = row ? (entity === "materials" ? describeMaterial(row).label : labelFor(row)) : "";
    $("record-fields").replaceChildren();
    for (const field of editableFields(entity)) {
      const wrapper = document.createElement("label"), caption = document.createElement("span");
      caption.textContent = field.label;
      wrapper.append(caption);
      let input: HTMLInputElement | HTMLSelectElement;
      if (field.relation || CHOICES[`${entity}.${field.key}`]) {
        const select = document.createElement("select");
        if (fixedProject && field.key === "project") {
          select.dataset.fixedProject = "";
          option(select, fixedProject.id, labelProject(fixedProject));
        } else {
          option(select,"","未知 / 未选择");
          if (field.relation) for (const target of related[field.relation.entity]) option(select,target.id,labelFor(target));
        }
        if (!field.relation) for (const [value,label] of CHOICES[`${entity}.${field.key}`]) option(select,value,label);
        input = select;
      } else { input = document.createElement("input"); input.type = field.type === "date" ? "date" : field.type === "bool" ? "checkbox" : "text"; }
      input.id = `field-${field.key}`; input.dataset.key = field.key;
      if (required.includes(field.key)) { input.required = true; caption.dataset.required = ""; }
      if (field.key === "quantity" || field.key === "price") {
        input.inputMode = "decimal";
        input.dataset.help = field.key === "price" ? "单价最多保留 4 位小数。" : "数量最多保留 3 位小数。空白表示未知。";
      }
      const value = fixedProject && field.key === "project" ? fixedProject.id : row?.values[field.key];
      if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = value === true;
      else if (input instanceof HTMLSelectElement && field.relation) {
        input.value = relatedRow(field.relation.entity, value)?.id ?? "";
        // 旧引用消失时不替用户选中「未知」。即使没有其他候选，也可以主动选择这一项。
        if (value && !input.value && clearableRelation(field.key)) input.selectedIndex = -1;
      } else if (input instanceof HTMLSelectElement) storedChoice(input, String(value ?? ""));
      else input.value = String(value ?? "");
      const feedback = document.createElement("small"); feedback.id = `feedback-${field.key}`; feedback.className = "field-feedback"; input.setAttribute("aria-describedby",feedback.id);
      rememberOriginal(input);
      const edited = () => {
        if (!input.isConnected || recordEditor !== "ready" || input.disabled) return;
        trackEdit(input);
        touchedRecordFields.add(field.key);
        setDirty("record",true);
        recordFeedback();
      };
      input.addEventListener("input", edited);
      if (input instanceof HTMLSelectElement) input.addEventListener("change", edited);
      wrapper.append(input,feedback); $("record-fields").append(wrapper);
    }
    if (row) {
      $("record-detail").replaceChildren();
      if (IMMUTABLE_ENTITIES.includes(entity)) detail("record-detail",Object.fromEntries(editableFields(entity).map(field=>{const target=field.relation ? relatedRow(field.relation.entity, row.values[field.key]) : undefined;return [field.label,target ? labelFor(target) : field.relation ? null : row.values[field.key] ?? null];})));
      if (domainPackage) {
        const bindingLine = document.createElement("p"); bindingLine.textContent = `合同归属：${domainPackage.agreementId === null ? "尚未绑定，可后补合同" : labelFor(relatedRow("agreements", domainPackage.agreementId.slice(4)) ?? {id:"",digest:"",values:{}})}`; $("record-detail").append(bindingLine);
        const p = document.createElement("p");p.textContent="质保约定见商务条款。";$("record-detail").append(p);
      }
    } else $("record-detail").replaceChildren();
    $("record-form").hidden = scopeIdle || (!!row && IMMUTABLE_ENTITIES.includes(entity));
    $("record-cancel").hidden = !packageScope || scopeIdle;
    recordEditor = scopeIdle ? "choose-package" : "ready";
    recordFeedback(); availability();
  }
  function showMaterialList(text = "") {
    materials.open(text);
    $("record-heading").textContent = "新增物料清单";
    $("record-form").hidden = true;
  }
  function recordValues(): JsonObject {
    const values: Record<string, import("@vibetable/plugin-sdk").JsonValue> = {};
    for (const field of editableFields(entity)) {
      const input = $<HTMLInputElement | HTMLSelectElement>(`field-${field.key}`);
      values[field.key] = input instanceof HTMLInputElement && input.type === "checkbox" ? input.checked : input.value === "" ? null : field.type === "number" ? Number(input.value) : input.value;
    }
    return values;
  }
  function recordFeedback(): void {
    const values = recordValues(); const issues = catalogIssues(entity, values);
    for (const field of editableFields(entity)) {
      const input = $<Control>(`field-${field.key}`);
      const issue = selected || recordAttempted || touchedRecordFields.has(field.key) ? issues.find(item => item.field === field.key) : undefined;
      const message = input instanceof HTMLSelectElement && clearableRelation(field.key) && input.selectedIndex < 0
        ? "原关联不可用，请重新选择，或选择「未知 / 未选择」清除原关联。" : issue?.message ?? "";
      $(`feedback-${field.key}`).textContent = message;
      input.setAttribute("aria-invalid", String(!!message));
    }
    $("record-feedback").textContent = entity === "package_materials"
      ? ($<HTMLSelectElement>("field-price_version").selectedIndex === 0 ? "价格留空表示未知，可先保存草稿。" : "")
      : entity === "materials" ? "客户编码另行维护，缺失时不以内部规格替代。" : issues.length && (recordAttempted || selected) ? "请补充必填项。" : "";
  }

  const termsRelations = new Map([["terms-package","packages"], ["terms-basis","agreements"]]);
  function clearControl(input: Control, keepEdit = false): void {
    originalValues.delete(input.id);
    for (const item of input.querySelectorAll("[data-unavailable]")) item.remove();
    input.removeAttribute("aria-invalid");
    if (keepEdit && changedFields.has(input.id)) return;
    if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = false;
    else input.value = "";
  }
  function hideRecord(keepScope = false): void {
    if (materials.active) materials.invalidate("原文已保留，重新读取资料后请再核对。");
    const relations = new Map<string, string>(editableFields(entity).flatMap(field => field.relation
      ? [[`field-${field.key}`, field.relation.entity] as const] : []));
    if (!retainedRecord && recordSnapshot && draftsInProgress.has("record"))
      retainedRecord = retainCatalogInput(recordSnapshot, entity, selected, recordFields(), changedFields, relations, !!packageScope);
    if (!keepScope) packageScope = undefined;
    recordSnapshot = undefined;
    recordEditor = "unavailable";
    selected = undefined;
    records = visibleMatches = [];
    renderPackageActions();
    if (retainedRecord) $("record-form").hidden = false;
    $("record-cancel").hidden = true;
    list.replaceChildren();
    $("record-pages").replaceChildren();
    $("record-pages").hidden = true;
    $("record-selection").textContent = "";
    $("record-detail").replaceChildren();
    $("record-count").textContent = "资料不可用，请重新读取。";
    $("record-heading").textContent = retainedRecord ? "待核对的输入" : "资料不可用";
    $("record-feedback").textContent = "";
    for (const input of recordFields()) {
      if (relations.has(input.id)) setOptions(input as HTMLSelectElement, [], "请重新读取");
      clearControl(input, !relations.has(input.id));
    }
    for (const field of $("record-fields").querySelectorAll(".field-feedback")) field.textContent = "";
    retainedRecord?.restore(recordFields(), false);
  }
  function hideAmounts(): void {
    termsConfirmValid = false;
    termsFacts = null;
    for (let i = 1; i <= 5; i++) $(`terms-a${i}`).textContent = "待重新读取";
    $("terms-feedback").textContent = "资料未核实，暂不推导金额和到期日。";
  }
  function holdChoice(id: string, value: string): void {
    const select = $<HTMLSelectElement>(id);
    select.replaceChildren();
    if (value) option(select, value, "原选择待核对");
  }
  function keepTermsOnRefresh(): boolean {
    // 局部拒读允许继续编辑原草稿。重读前即使没改字段，也不能放弃它的原身份和关联守卫。
    return draftsInProgress.has("terms") || !!retainedTerms || (termsReady && !!selectedDraft && (basisBlocked || draftListBlocked || repairingBasis));
  }
  function hideTerms(holdDraft: boolean, preserveIdentity = false): void {
    // 首次读取前的新草稿只有本地默认值、手填和共同基数带出的阶段值，没有可供重建的原行。
    const initialDraft = !termsSnapshot && !selectedDraft && !retainedTerms && draftsInProgress.has("terms");
    if (!retainedTerms && termsSnapshot && (keepTermsOnRefresh() || preserveIdentity))
      retainedTerms = {
        ...retainCatalogInput(termsSnapshot, "terms_drafts", selectedDraft, termsInputs, changedFields, termsRelations),
        stagesFromCommon, repairingBasis,
      };
    termsSnapshot = undefined;
    termsReady = false;
    selectedDraft = undefined;
    draftListBlocked = true;
    $("terms-conflict-actions").hidden = true;
    $("terms-conflict").textContent = "";
    holdChoice("terms-draft", holdDraft ? retainedTerms?.id ?? "" : "");
    for (const input of termsInputs) {
      if (termsRelations.has(input.id)) holdChoice(input.id, "");
      else if (initialDraft) continue;
      // applied 已清除脏标志，手填原文仍可在锁定期间核对，但不再作为新草稿恢复。
      clearControl(input, !termsRelations.has(input.id));
    }
    retainedTerms?.restore(termsInputs, false);
    hideAmounts();
  }

  /** 共用表只撤下依赖该表的一侧。替换目标未读到时，原编辑仍按开始编辑时的身份与版本核对。 */
  function revokeCatalog(error: unknown, affected?: (key: string) => boolean, purpose?: "switch" | "confirm"): void {
    if (!snapshotAccessLost(error)) return;
    const collections = failedWorkspaceCollections(error);
    const lost = affected ?? ((key: string) => !collections || collections.includes(authority.model?.bindings[key]?.tableId ?? ""));
    authority.revokeCatalog(lost);
    // 一次联合读取的两份视图都可能带有拒读表的版本。撤下复用凭证，阻止从另一侧补齐时跳过读行。
    const withoutDenied = (snapshot: OverviewWorkspaceSnapshot | undefined) => snapshot && ({
      ...snapshot, vectors:Object.fromEntries(Object.entries(snapshot.vectors).filter(([key]) => !lost(key))),
    });
    recordSnapshot = withoutDenied(recordSnapshot);
    termsSnapshot = withoutDenied(termsSnapshot);
    const message = "部分资料不可用。" + (error instanceof Error ? error.message : "读取权限或绑定已失效。");
    if (recordSources(entity).some(lost)) {
      recordProblem = message;
      hideRecord();
    }
    const packageLost = lost("packages"), agreementLost = lost("agreements"), draftsLost = lost("terms_drafts");
    if (packageLost || agreementLost || draftsLost) {
      termsProblem = message;
      if (purpose === "confirm" && termsReady && selectedDraft && termsSnapshot && !packageLost && !draftsLost) {
        // 仅依据合同不可读：保留原草稿的文本引用用于草稿保存，既不展示旧标签，也不确认新版本。
        basisBlocked = true;
        holdChoice("terms-basis", $<HTMLSelectElement>("terms-basis").value);
        hideAmounts();
      } else if (purpose === "switch" && termsReady && selectedDraft && !packageLost && !agreementLost) {
        draftListBlocked = true;
        holdChoice("terms-draft", selectedDraft?.id ?? "");
      } else hideTerms(draftsLost && !packageLost);
    }
    if (packageLost || agreementLost || lost("standard_terms") || lost("special_terms") || lost("standard_stages") || lost("special_stages")) {
      historyProblem = message;
      $("terms-history").replaceChildren();
      const versions = $<HTMLSelectElement>("terms-version");
      versions.value = "";
      for (const item of [...versions.options]) {
        if (item.value && (packageLost || agreementLost || lost(item.value.split(":")[0]))) item.remove();
      }
    }
  }
  async function readCatalog<T>(read: Promise<T>, purpose?: "switch" | "confirm" | "record"): Promise<T> {
    try { return await read; }
    catch (error) {
      // 无效日期、缺失守卫等校验错误仍须阻止预览，但不撤下已读取的另一侧，也不销毁手填输入。
      if (snapshotAccessLost(error)) revokeCatalog(error, undefined, purpose === "record" ? undefined : purpose);
      else if (purpose === "record" && !(error instanceof PluginCapabilityError) && !draftsInProgress.has("record") && !packageScope) recordEditor = "unavailable";
      if (purpose === "record" && packageScope) {
        if (!snapshotAccessLost(error) && termsSnapshot) withdrawPackageTerms();
        invalidatePackageScope();
      }
      throw error;
    }
  }

  const recordPageSize = 50;
  const scopedPackagePageSize = 15;
  const search = $<HTMLInputElement>("record-search");
  const list = $("record-list");
  let visibleMatches = records;
  function selectRecord(): void {
    if (!recordSnapshot) return;
    const filtered = !!search.value.trim();
    const count = !records.length ? "尚无记录，可从“新建”开始。"
      : !visibleMatches.length ? "没有匹配的资料，请更换关键词。"
      : filtered ? `匹配 ${visibleMatches.length} 条，共 ${records.length} 条` : `共 ${records.length} 条`;
    const outside = entity === "materials" && filtered && selected && !visibleMatches.some(item => item.row.id === selected?.id);
    const clear = $<HTMLButtonElement>("record-search-clear");
    clear.hidden = !packageScope;
    clear.disabled = !search.value;
    $("record-count").textContent = packageScope
      ? `匹配 ${visibleMatches.length} 条 · 所属 ${records.length} 条 · 全部 ${recordSnapshot.rows.packages.length} 条` +
        (!records.length ? "。当前项目尚无包件，可新建包件。" : !visibleMatches.length ? "。没有匹配的包件。" : "")
      : outside ? count + " 当前所选物料不匹配筛选。" : count;
    for (const control of list.querySelectorAll("button")) {
      if (selected && control.dataset.record === selected.id) control.setAttribute("aria-current", "true");
      else control.removeAttribute("aria-current");
    }
  }
  function filterRecords(initialIndex = 0): void {
    if (!recordSnapshot) return;
    const term = search.value.trim().toLowerCase();
    const matches = term ? records.filter(item => item.searchText.includes(term)) : records;
    visibleMatches = matches;
    pageRows($("record-pages"), "资料列表", matches, visible => {
      const fragment = document.createDocumentFragment();
      for (const { row, label } of visible) {
        const li = document.createElement("li"), control = document.createElement("button");
        control.type = "button";
        control.textContent = label;
        control.dataset.record = row.id;
        control.disabled = busy || authority.pending !== null;
        control.onclick = () => {
          if (!list.contains(control)) return;
          const scope = packageScope;
          replace(["record"], control, async () => {
            if (!scope) { renderRecord(row); return; }
            const snapshot = await readScopedPackages({scope, row});
            renderRecords(snapshot, "packages", {id:row.id});
          }, scope ? () => $("field-code") : undefined);
        };
        li.append(control);
        fragment.append(li);
      }
      list.replaceChildren(fragment);
      list.scrollTop = 0;
      selectRecord();
    }, undefined, { size: packageScope ? scopedPackagePageSize : recordPageSize, initialIndex });
  }
  bindSearchInput(search, () => { if (!search.disabled && !busy && !authority.pending) filterRecords(); });
  $("record-search-clear").onclick = () => {
    if (!packageScope || busy || authority.pending) return;
    search.value = "";
    filterRecords();
    search.focus();
  };

  function catalogButton(id: string, label: string, run: (control: HTMLButtonElement) => void): HTMLButtonElement {
    const control = document.createElement("button");
    control.id = id;
    control.type = "button";
    control.textContent = label;
    control.onclick = () => run(control);
    return control;
  }
  function renderPackageActions(): void {
    const scope = packageScope;
    $("package-scope").hidden = !scope;
    $("package-scope-project").textContent = scope ? labelProject(scope.project.row) : "";
    $("record-search-clear").hidden = !scope;
    const actions = $("package-scope-actions");
    actions.replaceChildren();
    $("project-packages")?.remove();

    if (scope) {
      actions.append(
        catalogButton("package-return-project", "返回原项目", control => replace(["record"], control, async () => {
          const snapshot = await readPackageCatalog([...new Set([...recordSources("projects"), ...recordSources("packages")])]);
          const project = currentCatalogProject(snapshot, scope.project);
          renderRecords(snapshot, "projects", {id:project?.id});
          if (!project) {
            report("原项目已删除、改号或变更，请重新选择项目。", "error");
            return;
          }
          search.value = scope.projectSearch;
          const index = records.findIndex(item => item.row.id === project.id);
          filterRecords(search.value ? 0 : index);
        }, () => $("project-packages") ?? search)),
        catalogButton("package-show-all", "全部包件", control => replace(["record"], control, async () => {
          const snapshot = await readPackageCatalog();
          renderRecords(snapshot, "packages", {scope:null});
        }, () => search)),
      );
    } else if (entity === "projects" && selected && recordSnapshot) {
      const project: CatalogProject = {row:selected, projection:recordSnapshot.projections.projects};
      const control = catalogButton("project-packages", "查看所属包件", origin => {
        const nextScope: PackageScope = {project, projectSearch:search.value};
        replace(["record"], origin, async () => {
          const snapshot = await readScopedPackages({scope:nextScope});
          renderRecords(snapshot, "packages", {scope:nextScope});
        }, () => search);
      });
      $("record-actions").prepend(control);
    }
  }
  function invalidatePackageScope(problem = "当前包件范围无法核验，已解除范围。请重新读取列表后选择项目。"): void {
    if (scopedPreview) authority.revokeCatalog(key => key === "projects" || key === "packages");
    recordProblem = problem;
    hideRecord();
  }
  function packageScopeProblem(snapshot: OverviewWorkspaceSnapshot, {scope, row, destination}: ScopedPackage): string | undefined {
    if (!currentCatalogProject(snapshot, scope.project))
      return "当前项目已删除、改号或变更，已解除包件范围。请重新读取列表后选择项目。";
    if (row && !snapshot.rows.packages.some(item => item.id === row.id && item.values.project === scope.project.row.id &&
        item.digest === row.digest))
      return "包件已变更、删除或转到其他项目。请重新读取列表后选择资料。";
    if (destination && !currentCatalogProject(snapshot, destination))
      return "改选的项目已删除、改号或变更。请重新读取列表后选择资料。";
  }
  function checkPackageScope(snapshot: OverviewWorkspaceSnapshot, selection: ScopedPackage): void {
    const problem = packageScopeProblem(snapshot, selection);
    if (!problem) return;
    if (termsSnapshot && termsSources.every(key => snapshot.rows[key]) &&
        workspaceSourcesChanged(termsSnapshot, snapshot, ["packages", "agreements"]))
      renderLinkedTerms(snapshot, "", undefined, guardPackageTerms());
    invalidatePackageScope(problem);
    throw new Error(problem);
  }
  function verifyPreviewScope(): void {
    if (!scopedPreview) return;
    // 宿主响应期间项目仍可能变化。用生成确认明细的同一份资料复核，不显示相互矛盾的归属。
    const snapshot = authority.catalogReviewSnapshot;
    if (!snapshot) {
      invalidatePackageScope();
      throw new Error(recordProblem);
    }
    checkPackageScope(snapshot, scopedPreview);
  }
  function withdrawStaleScopedCatalog(snapshot: OverviewWorkspaceSnapshot): void {
    if (!packageScope) return;
    const shared = ["packages", "agreements"];
    if (termsSnapshot && workspaceSourcesChanged(termsSnapshot, snapshot, shared)) withdrawPackageTerms();
    if (recordSnapshot && workspaceSourcesChanged(recordSnapshot, snapshot, shared))
      invalidatePackageScope("包件或合同资料已变化。已保留手填内容，请重新读取列表后选择资料。");
  }
  function withdrawPackageTerms(): void {
    hideTerms(false, !!selectedDraft);
    $("terms-history").replaceChildren();
    setOptions($<HTMLSelectElement>("terms-version"), [], "请重新读取");
    termsProblem = "包件与条款资料尚未一同核对。请更新可选资料。";
  }
  function guardPackageTerms(): boolean {
    const keepInput = keepTermsOnRefresh() || !!selectedDraft;
    // 捕获旧选择的守卫，再重建候选。变更的关联须重新选择。
    if (keepInput) withdrawPackageTerms();
    return keepInput;
  }
  async function readPackageCatalog(sources = recordSources("packages")): Promise<OverviewWorkspaceSnapshot> {
    try {
      const { snapshot, linkedChanged } = await readCatalog(readLinkedWorkspace(authority, sources, termsSources, termsSnapshot, "refresh"), "record");
      if (linkedChanged) renderLinkedTerms(snapshot, "", undefined, guardPackageTerms());
      return snapshot;
    } catch (error) {
      if (!snapshotAccessLost(error) && termsSnapshot) withdrawPackageTerms();
      throw error;
    }
  }
  function renderLinkedTerms(snapshot: OverviewWorkspaceSnapshot, id: string, targetPackage?: string, keepInput = false): void {
    try { renderTerms(snapshot, id, targetPackage, keepInput); }
    catch (error) {
      withdrawStaleScopedCatalog(snapshot);
      throw error;
    }
  }
  async function readScopedPackages(selection: ScopedPackage, verifyOnly = false): Promise<OverviewWorkspaceSnapshot> {
    const snapshot = await readPackageCatalog();
    checkPackageScope(snapshot, selection);
    if (verifyOnly && recordSnapshot && workspaceSourcesChanged(recordSnapshot, snapshot, ["packages", "agreements"])) {
      const problem = "包件或合同资料已变化。已保留手填内容，请重新读取列表后选择资料。";
      invalidatePackageScope(problem);
      throw new Error(problem);
    }
    return snapshot;
  }

  function renderRecords(snapshot: OverviewWorkspaceSnapshot, next: string, {
    id:keepId, recover = false, scope = next === "packages" ? packageScope : undefined, newScopedPackage = false,
  }: { id?: string; recover?: boolean; scope?: PackageScope | null; newScopedPackage?: boolean } = {}): void {
    // 先校验即将保留的详情。无效编号或多重合同不能只替换列表，留下旧详情和旧候选。
    const retained = recover ? retainedRecord : undefined;
    const resume = retained?.matches(snapshot);
    if (resume) keepId = retained?.id;
    const rows = scope ? snapshot.rows.packages.filter(row => row.values.project === scope.project.row.id) : snapshot.rows[next];
    const index = keepId ? rows.findIndex(row => row.id === keepId) : -1;
    let details: ReturnType<typeof packageDetails>;
    try { details = packageDetails(rows[index], next, snapshot); }
    catch (error) {
      withdrawStaleScopedCatalog(snapshot);
      throw error;
    }
    recordSnapshot = snapshot;
    if (entity !== next || packageScope !== (scope ?? undefined)) search.value = "";
    entity = next;
    packageScope = scope ?? undefined;
    $<HTMLSelectElement>("entity-select").value = next;
    search.placeholder = next === "materials" ? "输入编号、名称或规格图号" : "输入编码或名称";
    records = rows.map(row => {
      if (next === "materials") return { row, ...describeMaterial(row) };
      const label = labelFor(row);
      return { row, label, searchText: label.toLowerCase() };
    });
    filterRecords(!search.value && index > 0 ? index : 0);
    const materialText = recover && materials.active && next === "materials" ? materials.input.value : undefined;
    renderRecord(rows[index], details, newScopedPackage);
    if (materialText !== undefined) showMaterialList(materialText);
    if (retained) {
      retained.restore(recordFields(), !!resume);
      for (const input of recordFields()) trackEdit(input);
      if (resume) recordFeedback();
      else {
        retainedRecord = retained;
        recordEditor = "unavailable";
        $("record-heading").textContent = "待核对的输入";
        recordProblem = "原记录、关联资料或绑定已变化。已保留手填内容，请记下后重新选取资料或点「新建」。";
      }
    }
  }
  async function refreshRecords(next = entity, mode: "records" | "both" | "keepTerms" | "recover" = "records",
    {checkCaseScope = false, allPackages = false, id}: {checkCaseScope?: boolean; allPackages?: boolean; id?: string} = {}): Promise<void> {
    const scope = next === "packages" && !allPackages ? packageScope ?? null : null;
    const sources = checkCaseScope
      ? [...new Set([...recordSources(next), "projects", "packages", "package_agreement_bindings"])]
      : recordSources(next);
    if (mode !== "records") {
      const snapshot = await readCatalog(readWorkspace(authority, [...new Set([...sources, ...termsSources])]), "record");
      // 刷新列表仅在用户已确认放弃在编条款时替换输入。未修改的受限草稿也要核对原关联。
      if (scope) checkPackageScope(snapshot, {scope});
      const discardTerms = mode === "both" && draftsInProgress.has("terms");
      const draftId = selectedDraft?.id ?? "";
      const sharedChanged = scope && termsSnapshot && workspaceSourcesChanged(termsSnapshot, snapshot, ["packages", "agreements"]);
      const keepInput = !discardTerms && (sharedChanged ? guardPackageTerms() : keepTermsOnRefresh());
      renderLinkedTerms(snapshot, draftId, undefined, keepInput);
      renderRecords(snapshot, next, {id, scope, recover:mode === "recover"});
      return;
    }
    const { snapshot, linkedChanged } = await readCatalog(readLinkedWorkspace(authority, sources, termsSources, termsSnapshot, "refresh"), "record");
    if (scope) checkPackageScope(snapshot, {scope});
    if (linkedChanged) {
      if (draftsInProgress.has("terms")) {
        if (packageScope) {
          invalidatePackageScope("包件或条款资料已变化。已保留手填内容，请重新读取列表后选择资料。");
          withdrawPackageTerms();
        }
        throw new Error("条款资料已变化，输入已保留。请核对条款后刷新列表。");
      }
      renderLinkedTerms(snapshot, selectedDraft?.id ?? "", undefined, keepTermsOnRefresh());
    }
    renderRecords(snapshot, next, {id, scope});
  }
  async function refreshUnedited(loadedOnly: boolean): Promise<void> {
    if (!loadedOnly && recordEditor !== "ready" && (!draftsInProgress.has("record") || retainedRecord))
      return refreshRecords(entity, "recover");
    const refreshCatalog = !draftsInProgress.has("record") && (!loadedOnly || !!recordSnapshot);
    const refreshDrafts = !keepTermsOnRefresh() && (!loadedOnly || !!termsSnapshot);
    if (refreshCatalog) await refreshRecords(entity, refreshDrafts ? "both" : "records",
      {id:packageScope ? selected?.id : undefined});
    else if (refreshDrafts) await refreshTerms();
    if (!loadedOnly && !termsSnapshot && draftsInProgress.has("terms")) await refreshTerms();
  }
  async function prepare(plan: TransactionPlan, after: NonNullable<typeof afterApplied>, selection?: ScopedPackage): Promise<void> {
    try { await authority.prepare(plan); }
    catch (error) {
      if (error instanceof PendingCatalogError) {
        // 宿主已签发原请求时，资料核对失败也必须保留刷新和提交所需的原项目依据。
        if (authority.pending) {
          afterApplied = after;
          scopedPreview = selection;
        }
        throw error;
      }
      if (isMaterialListPlan(plan) && error instanceof PluginCapabilityError &&
          ["plugin_message_too_large","transaction.budget_exceeded"].includes(error.code))
        throw new Error("宿主预览超出容量限制。整份消息最多 1 MiB，请精简后重新核对。未拆分或提交。");
      // 预览阶段目录内的拒绝码（如来源已被修改）翻译成可操作提示；其余错误原样报告，不猜测。
      if (commitOutcome(error) === "unknown") throw error;
      throw new Error(describeCommitFailure(error, "preview", null).message);
    }
    afterApplied = after;
    scopedPreview = selection;
    verifyPreviewScope();
    report(authority.preview && !reportReview.canConfirm(authority.preview)
      ? "签发预览已返回，业务数据尚未保存。请到设置查看待签发核对。"
      : "预览已就绪，业务数据尚未保存。请到设置核对后确认保存。");
  }
  async function finishApplied(message: string, result: TransactionApplied): Promise<void | "invoicing"> {
    const update = afterApplied;
    afterApplied = null;
    availability();
    report(message);
    try {
      const destination = await update?.(result);
      if (!update && authority.model?.status === "completed") {
        // 保存后只刷新已显示的列表：后台预备启动后尚未打开“项目与合同”页时列表未加载，不为刷新而加载（首次打开时再读）。
        await refreshUnedited(true);
      }
      return destination;
    } catch (error) {
      report(`${message}刷新失败，请重新读取列表。\n${readFailureMessage(error)}`, "error");
    }
  }
  function draftInput(): DraftInput {
    const kind = $<HTMLSelectElement>("terms-kind").value;
    return {warranty:{durationValue:str($<HTMLInputElement>("terms-warranty-duration").value),durationUnit:str($<HTMLSelectElement>("terms-warranty-unit").value) as WarrantyAgreement["durationUnit"],startRule:str($<HTMLSelectElement>("terms-warranty-start").value) as WarrantyAgreement["startRule"]},baseKind:$<HTMLSelectElement>("terms-base-kind").value as "package_net"|"package_gross"|"explicit_basis", packageRecordId:$<HTMLSelectElement>("terms-package").value, kind:kind === "standard" ? "standard" : "special", basisKind:kind === "standard" ? null : kind, basisReference:str($<HTMLSelectElement>("terms-basis").value), ratios:STAGE_NAMES.map((_,i) => str($<HTMLInputElement>(`terms-r${i+1}`).value)), bases:STAGE_NAMES.map((_,i) => str($<HTMLInputElement>(kind === "standard" ? "terms-common-base" : `terms-b${i+1}`).value)), triggers:STAGE_NAMES.map((_,i) => str($<HTMLInputElement>(`terms-t${i+1}`).value)), dueDays:STAGE_NAMES.map((_,i) => str($<HTMLInputElement>(`terms-d${i+1}`).value)), events:STAGE_NAMES.map((_,i) => $<HTMLSelectElement>(`terms-e${i+1}`).value), bankGuarantee:STAGE_NAMES.map((_,i) => $<HTMLInputElement>(`terms-g${i+1}`).checked), totalRatio:str($<HTMLInputElement>("terms-total").value), note:str($<HTMLInputElement>("terms-note").value)};
  }
  function packageEvents(packageRow: AuthorityRow | undefined, agreementRow: AuthorityRow | undefined, agreement: JsonObject) {
    const values = packageRow?.values ?? {};
    validateWarrantyAgreement({durationValue:str(agreement.warranty_duration_value),durationUnit:agreement.warranty_duration_unit as WarrantyAgreement["durationUnit"],startRule:agreement.warranty_start_rule as WarrantyAgreement["startRule"]});
    const warranty = warrantyProjection({warrantyStartRule:agreement.warranty_start_rule as "acceptance"|"delivery"|"explicit"|null,acceptanceDate:str(values.acceptance_date),deliveryDate:str(values.delivery_date),explicitStartDate:str(values.explicit_start_date),warrantyDurationValue:str(agreement.warranty_duration_value),warrantyDurationUnit:agreement.warranty_duration_unit as "day"|"month"|"year"|null});
    return {signing:str(agreementRow?.values.sign_date),delivery:str(values.delivery_date),acceptance:str(values.acceptance_date),audit:str(values.audit_date),warranty_end:warranty.dueDate,explicit:str(values.explicit_start_date)};
  }
  function applyCommonBase(): void {
    stagesFromCommon = true;
    for (const base of stageBases) {
      base.value = commonBase.value;
      changedFields.delete(base.id);
    }
  }
  function termsFeedback(): void {
    if (termsProblem && !termsReady) { hideAmounts(); return; }
    const input = draftInput();
    if (input.kind === "standard") applyCommonBase();
    else if (stagesFromCommon) {
      // 转特殊后，手填的共同基数成为各段输入。单段覆盖以继承值为准，即使改回草稿原值也要保留。
      for (const base of stageBases) {
        if (changedFields.has(commonBase.id) || base.value !== commonBase.value) changedFields.add(base.id);
        else changedFields.delete(base.id);
      }
    }
    availability();
    if (basisBlocked) { hideAmounts(); return; }
    if (selectedDraft && basisChoice.selectedIndex < 0) {
      termsConfirmValid = false;
      for (let i = 1; i <= STAGE_NAMES.length; i++) $(`terms-a${i}`).textContent = "待选择依据";
      $("terms-feedback").textContent = "原依据合同不可用，请改选有效合同，或选择「无依据（仅保存草稿）」清除原引用。";
      return;
    }
    const check = input.kind === "standard" ? standardRatiosReady(input.ratios) : specialRatiosReady(input.ratios,input.totalRatio);
    const messages = check.errors.map(error => error.message);
    if (!termsFacts) messages.push("包件与依据合同尚未读取，不能确认新版本");
    let events: ReturnType<typeof packageEvents>;
    $("terms-warranty-duration").setAttribute("aria-invalid","false");
    try { validateWarrantyAgreement(input.warranty); events = packageEvents(termsFacts?.packages.find(row => row.id === input.packageRecordId), termsFacts?.agreements.find(row => row.id === input.basisReference),warrantyAgreementValues(input.warranty)); } catch (error) {$("terms-warranty-duration").setAttribute("aria-invalid","true");messages.push(`质保约定：${error instanceof Error ? error.message : String(error)}`);events={signing:null,delivery:null,acceptance:null,audit:null,warranty_end:null,explicit:null};}
    input.ratios.forEach((ratio,i) => {
      $(`terms-r${i+1}`).setAttribute("aria-invalid",String(check.errors.some(error => error.stage === i)));
      try { $(`terms-a${i+1}`).textContent = ratio !== null && input.bases[i] !== null ? stageAmountText(input.bases[i]!,ratio) : "待确认"; }
      catch (error) { $(`terms-a${i+1}`).textContent = "待修复";messages.push(`${STAGE_LABELS[i]}金额：${error instanceof Error ? error.message : String(error)}`); }
      $(`terms-d${i+1}`).setAttribute("aria-invalid","false");$(`terms-e${i+1}`).setAttribute("aria-invalid","false");
      const note = document.createElement("small"); note.className="muted";
      try { checkedDays(input.dueDays[i]); const due=stageDueProjection((input.events?.[i] ?? "pending") as StageTrigger,input.dueDays[i],events);note.textContent=` · 到期 ${due.dueDate ?? "待确认"}${due.pendingReason ? `（${due.pendingReason}）` : ""}`; }
      catch (error) {const message=`${STAGE_LABELS[i]}期限：${error instanceof Error ? error.message : String(error)}`;messages.push(message);$(`terms-${error instanceof Error && "code" in error && error.code === "stage_trigger" ? "e" : "d"}${i+1}`).setAttribute("aria-invalid","true");note.textContent=` · ${message}`;}
      $(`terms-a${i+1}`).append(note);
    });
    if (!input.basisReference) messages.push("确认新版本前必须选择依据合同");
    if (input.bases.some(value => value === null)) messages.push("本包件金额基数未完整填写");
    termsConfirmValid = messages.length === 0;availability();
    $("terms-feedback").textContent = messages.length ? `${[...new Set(messages)].join("；")}。可先保存草稿。` : "";
  }
  async function refreshTerms(targetPackage?: string, id = selectedDraft?.id ?? "", keepInput = false, caseProject?: string | null, purpose?: "switch" | "confirm"): Promise<void> {
    const { snapshot, linkedChanged } = await readCatalog(readLinkedWorkspace(authority, termsSources, recordSources(entity),
      recordSnapshot, termsSnapshot ? "refresh" : "fill"), purpose).catch(error => {
      if (packageScope && !snapshotAccessLost(error)) {
        invalidatePackageScope();
        if (termsSnapshot) withdrawPackageTerms();
      }
      throw error;
    });
    const scopedSourcesChanged = packageScope && termsSnapshot &&
      workspaceSourcesChanged(termsSnapshot, snapshot, ["packages", "agreements"]);
    const rejectLocation = (message: string): never => {
      withdrawStaleScopedCatalog(snapshot);
      throw new Error(message);
    };
    if (purpose === "switch" && id && !snapshot.rows.terms_drafts.some(row => row.id === id))
      rejectLocation("所选草稿已删除，原输入已保留。请更新可选资料。");
    // 条款侧仅选中包件，不选中阶段。用同一份条款快照核对将要选中的包件。
    if (caseProject !== undefined && (!caseProject || !snapshot.rows.packages.some(row => row.id === targetPackage && row.values.project === caseProject)))
      rejectLocation("案件来源包件归属已变化或无法核验，本次未定位。请重新读取总览后核对原案。");
    if (targetPackage && !snapshot.rows.packages.some(row => row.id === targetPackage)) rejectLocation("找不到来源包件，请刷新总览后重新办理。");
    if (linkedChanged) {
      const problem = packageScope && packageScopeProblem(snapshot, {scope:packageScope, row:selected});
      if (problem) invalidatePackageScope(problem);
      else {
        if (draftsInProgress.has("record")) {
          if (!scopedSourcesChanged) throw new Error("资料已变化，未保存的输入已保留。请核对资料后刷新列表。");
          invalidatePackageScope();
        } else renderRecords(snapshot, entity, {id:selected?.id});
      }
    }
    const protectSelection = scopedSourcesChanged && !targetPackage && purpose !== "switch" && keepInput;
    if (protectSelection) guardPackageTerms();
    renderTerms(snapshot, id, targetPackage, keepInput || (!termsSnapshot && keepTermsOnRefresh() && purpose !== "switch"));
  }
  function renderTerms(snapshot: OverviewWorkspaceSnapshot, id: string, targetPackage?: string, keepInput = false): void {
    const facts = snapshot.rows;
    const { standard_terms: standard, special_terms: special } = facts;
    // 重建候选会默认选中首项。未处理的原引用不得变成主动选择的空值。
    const unresolvedBasis = keepInput && !!selectedDraft && basisChoice.selectedIndex < 0;
    // 以重读前的快照核对关联。保留局部拒读期间新增的输入，不能把同 ID 的新版当作原依据。
    if (keepInput && !retainedTerms && termsSnapshot) {
      const missingSelection = [...termsRelations].some(([key, source]) => {
        const id = $<HTMLSelectElement>(key).value;
        return id && !facts[source].some(row => row.id === id);
      });
      // 依据修复不改变原草稿、包件或其归属。改选的合同仍按本次读取核对币种。
      const packageId = selectedDraft?.values.package;
      const changedDuringRepair = repairingBasis && selectedDraft && (
        selectedDraft.digest !== facts.terms_drafts.find(row => row.id === selectedDraft?.id)?.digest ||
        termsSnapshot.rows.packages.find(row => row.id === packageId)?.digest !== facts.packages.find(row => row.id === packageId)?.digest);
      if (basisBlocked || draftListBlocked || missingSelection || changedDuringRepair) hideTerms(false, true);
    }
    const retained = keepInput ? retainedTerms : undefined;
    termsProblem = historyProblem = "";
    basisBlocked = draftListBlocked = false;
    termsFacts = { packages: facts.packages, agreements: facts.agreements };
    $("terms-history").replaceChildren();
    const drafts = facts.terms_drafts;
    const packages: ReadonlyMap<unknown, AuthorityRow> = byId(facts.packages);
    const packageLabel = (row: AuthorityRow) => {
      const target = packages.get(row.values.package);
      return target ? labelRow(target) : "包件待核对";
    };
    for (const [key, rows] of [["terms-package", facts.packages], ["terms-basis", facts.agreements]] as const) {
      const select = $<HTMLSelectElement>(key);
      setOptions(select, rows.map(row => [row.id, labelRow(row)]), key === "terms-basis" ? "无依据（仅保存草稿）" : "请选择");
    }
    // 草稿名称、包件和写入时的行版本都取自开始编辑时的同一行。
    const original = keepInput ? selectedDraft : undefined;
    const latest = original && drafts.find(row => row.id === original.id);
    let conflict = "";
    if (original) {
      if (!latest) conflict = "原草稿已删除";
      else if (latest.values.package !== original.values.package) conflict = `原草稿已移至包件 ${packageLabel(latest)}`;
      else if (original.digest !== latest.digest) conflict = "原草稿已修改";
    }
    const select = $<HTMLSelectElement>("terms-draft");
    const draftChoice = (row: AuthorityRow): Choice => [row.id, `${packageLabel(row)} · 草稿 ${row.id.slice(-6)}`];
    const choices = drafts.map(row => draftChoice(original?.id === row.id ? original : row));
    if (original && !latest) choices.push(draftChoice(original));
    setOptions(select, choices, "新草稿", original?.id ?? "");
    $("terms-conflict-actions").hidden = !conflict;
    $("terms-conflict").textContent = conflict ? `${conflict}。已保留输入，保存时仍按原版本核对。` : "";
    $("terms-reload").textContent = latest ? "重载草稿" : "清除失效草稿";
    const versions: Choice[] = [];
    for (const [key, rows] of [["standard_terms", standard], ["special_terms", special]] as const)
      for (const row of rows) versions.push([`${key}:${row.id}`, `${packageLabel(row)} · ${key === "standard_terms" ? "普通" : "特殊"} ${row.id.slice(-6)}`]);
    setOptions($<HTMLSelectElement>("terms-version"), versions, "请选择具体版本", "");
    termsSnapshot = snapshot;
    if (retained && retained.matches(snapshot)) {
      renderDraft(retained.id ?? "");
      // 原特殊草稿经普通口径再切回来时，只从已核对的原行重新继承基数，再覆盖手填值。
      if (retained.stagesFromCommon) applyCommonBase();
      repairingBasis = retained.repairingBasis;
      retained.restore(termsInputs, true);
      termsInputs.forEach(trackEdit);
      termsFeedback();
    } else if (retained) {
      termsReady = false;
      termsProblem = "原草稿、关联资料或绑定已变化。请记下输入后重新选择或清除草稿。";
      $("terms-conflict-actions").hidden = false;
      $("terms-conflict").textContent = termsProblem;
      $("terms-reload").textContent = "清除失效草稿";
      hideAmounts();
    } else if (keepInput) {
      // 保存资料和修复映射后，更新候选，但不冲掉输入或替换原草稿的并发守卫。
      if (unresolvedBasis) basisChoice.selectedIndex = -1;
      termsReady = true;
      termsFeedback();
    } else renderDraft(id, targetPackage);
  }
  function renderDraft(id: string, targetPackage?: string): void {
    // 下钻定位的包件和草稿身份必须一起切换，避免确认另一包件时删掉原草稿。
    const row = termsSnapshot?.rows.terms_drafts.find(item => item.id === id && (!targetPackage || item.values.package === targetPackage));
    retainedTerms = undefined;
    stagesFromCommon = false;
    selectedDraft = row;
    $<HTMLSelectElement>("terms-draft").value = selectedDraft?.id ?? "";
    const values = row?.values ?? {};
    for (const input of termsInputs) for (const item of input.querySelectorAll("[data-unavailable]")) item.remove();
    packageChoice.value = str(values.package) ?? targetPackage ?? "";
    $<HTMLSelectElement>("terms-kind").value = values.kind === "special" ? str(values.basis_kind) ?? "staged_non_full" : "standard";
    basisChoice.value = str(values.basis_reference) ?? "";
    $<HTMLSelectElement>("terms-base-kind").value = str(values.base_kind) ?? "package_net";
    $<HTMLInputElement>("terms-total").value = str(values.total_ratio) ?? "";
    $<HTMLInputElement>("terms-warranty-duration").value=str(values.warranty_duration_value) ?? "";
    storedChoice($<HTMLSelectElement>("terms-warranty-unit"), str(values.warranty_duration_unit) ?? "");
    storedChoice($<HTMLSelectElement>("terms-warranty-start"), str(values.warranty_start_rule) ?? "");
    $<HTMLInputElement>("terms-note").value = str(values.note) ?? "";
    commonBase.value = str(values.b1) ?? "";
    for (let i = 1; i <= STAGE_NAMES.length; i++) {
      for (const key of ["r", "b", "t", "d"])
        $<HTMLInputElement>(`terms-${key}${i}`).value = str(values[`${key}${i}`]) ?? "";
      $<HTMLInputElement>(`terms-g${i}`).checked = values[`g${i}`] === true;
      storedChoice($<HTMLSelectElement>(`terms-e${i}`), str(values[`e${i}`]) ?? "pending");
    }
    termsReady = !!termsSnapshot;
    if (row && !packageChoice.value) {
      termsProblem = "原草稿的包件已不可用，请核对后重新选择草稿。";
      termsReady = false;
    }
    // 草稿依据是可修复的文本引用。找不到原合同时保留原生未选中状态，等待明确改选或清空。
    repairingBasis = termsReady && !!row && basisChoice.selectedIndex < 0;
    termsFeedback();
    termsInputs.forEach(rememberOriginal);
  }
  // 已应用的回执只结束本次保存的一侧。先解除待核验期间因拒读保留的输入，再尝试重读。
  function refreshSavedTerms(): Promise<void> {
    retainedTerms = undefined;
    setDirty("terms", false);
    termsReady = false;
    return refreshTerms();
  }
  function refreshSavedRecords(result: TransactionApplied): Promise<void> {
    const scope = packageScope;
    const keepId = scope ? result.newIds.packages?.record ?? selected?.id : undefined;
    retainedRecord = undefined;
    materials.close();
    scopedPreview = undefined;
    setDirty("record", false);
    // 即使联合刷新仅在条款侧失败，也不能重新选中写入前的记录。
    recordProblem = "资料已保存，请重新读取列表。";
    hideRecord(!!scope);
    if (scope) search.value = "";
    return refreshRecords(entity, keepTermsOnRefresh() ? "keepTerms" : "both", {id:keepId});
  }
  const saveRecord = (): void => {
    if (recordEditor !== "ready" || !recordSnapshot || $<HTMLButtonElement>("record-save").disabled) return;
    recordAttempted=true;recordFeedback();
    $("record-fields").querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    void act(async () => {
      const values = recordValues();
      for (const field of editableFields(entity)) {
        if (!field.relation) continue;
        const select = $<HTMLSelectElement>(`field-${field.key}`);
        const target = values[field.key] ?? (clearableRelation(field.key) ? null : selected?.values[field.key]);
        if (select.selectedIndex < 0 || (target && !relatedRow(field.relation.entity, target)))
          throw new Error(`${field.label}已不可用，请刷新资料并重新选择。`);
      }
      const scope = packageScope;
      const row = selected;
      let selection: ScopedPackage | undefined;
      if (scope) {
        if (!row && values.project !== scope.project.row.id) throw new Error("请重新打开当前项目的包件表单。");
        const target = relatedRow("projects", values.project);
        const destination = target && target.id !== scope.project.row.id
          ? {row:target, projection:recordSnapshot!.projections.projects} : undefined;
        selection = {scope, row, destination};
        await readScopedPackages(selection, true);
      }
      await prepare(catalogPlan(entity,values,row), refreshSavedRecords, selection);
    });
  };
  $("material-list-open").onclick = () => {
    if (entity !== "materials" || materials.active) return;
    replace(["record"], $("material-list-open"), () => {
      renderRecord();
      showMaterialList();
    }, () => materials.input);
  };
  materials.check.onclick = async () => {
    if (materials.check.disabled) return;
    const done = await act(async () => {
      materials.invalidate("正在核对工作区已有物料…");
      try {
        const {rows} = await readCatalog(readWorkspace(authority, ["materials"]));
        materials.review(rows.materials);
      } catch (error) {
        materials.invalidate("核对未完成，原文已保留。请排除读取问题后再核对。");
        throw error;
      }
    });
    if (done) materials.summary.focus();
  };
  materials.save.onclick = () => {
    if (materials.save.disabled) return;
    void act(async () => {
      try { await prepare(materials.plan(), refreshSavedRecords); }
      catch (error) {
        materials.invalidate("原文已保留，请处理提示后重新核对。");
        throw error;
      }
    });
  };
  $("record-save").onclick=saveRecord;
  // Host iframe intentionally omits allow-forms; all saves use the same business handler.
  $("record-form").addEventListener("keydown", event => {if(event.key === "Enter" && !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey && event.target instanceof HTMLInputElement){event.preventDefault();saveRecord();}});
  $("entity-select").onchange = () => {const next=$<HTMLSelectElement>("entity-select").value;$<HTMLSelectElement>("entity-select").value=entity;replace(["record"],$("entity-select"),() => refreshRecords(next));};
  $("record-new").onclick = () => {
    const scope = packageScope;
    replace(["record"], $("record-new"), async () => {
      if (!scope) { renderRecord(); return; }
      const snapshot = await readScopedPackages({scope});
      renderRecords(snapshot, "packages", {scope, newScopedPackage:true});
    }, scope ? () => $("field-code") : undefined);
  };
  $("record-cancel").onclick = () => {
    if (!packageScope) return;
    replace(["record"], $("record-cancel"), () => renderRecord(), () => $("record-new"));
  };
  $("records-refresh").onclick = () => replace(["record","terms"],$("records-refresh"),async () => {await refreshRecords(entity, "both");report("已重新查询宿主数据与并发守卫；未自动重试写入。");});
  $("terms-refresh-options").onclick = () => void act(async () => {
    if (authority.pending || authority.model?.status !== "completed") return;
    if (recordEditor !== "ready" && (!draftsInProgress.has("record") || retainedRecord)) await refreshRecords(entity, "recover");
    else await refreshTerms(undefined, selectedDraft?.id ?? "", keepTermsOnRefresh());
    report("已更新包件、合同和条款列表。未保存的输入已保留。");
  });
  $("terms-reload").onclick = () => replace(["terms"], $("terms-reload"), () => refreshTerms(undefined, termsProblem ? "" : selectedDraft?.id ?? ""));
  $("terms-draft").onchange = () => {
    const drafts = $<HTMLSelectElement>("terms-draft");
    const next = drafts.value, valid = drafts.selectedIndex >= 0;
    drafts.value = selectedDraft?.id ?? retainedTerms?.id ?? "";
    if (valid && termsSnapshot && (!next || termsSnapshot.rows.terms_drafts.some(row => row.id === next)))
      replace(["terms"], drafts, () => refreshTerms(undefined, next, false, undefined, "switch"));
  };
  termsInputs.forEach(input => {
    const edited = () => {
      if (input.disabled) return;
      trackEdit(input); setDirty("terms",true); termsFeedback();
    };
    input.addEventListener("input", edited);
    if (input instanceof HTMLSelectElement || input.type === "checkbox") input.addEventListener("change", edited);
  });
  $("terms-save").onclick = () => void act(async () => {
    if (repairingBasis && termsWritable()) await refreshTerms(undefined, selectedDraft?.id, true);
    if (!termsWritable() || !termsSnapshot) throw new Error("请先核对条款资料与依据合同。");
    const input = draftInput();
    if (!termsSnapshot.rows.packages.some(row => row.id === input.packageRecordId)) throw new Error("请先选择包件");
    if (input.basisReference && !termsSnapshot.rows.agreements.some(row => row.id === input.basisReference))
      throw new Error("依据合同已不可用，请重新读取。");
    let plan = saveTermsDraftPlan(input); const existing = selectedDraft;
    const operation = plan.operations[0];
    if (existing && operation.kind === "create") plan = {...plan, operations:[{entity:"terms_drafts",kind:"update",recordId:existing.id,expectedDigest:existing.digest,values:operation.values}]};
    await prepare(plan, refreshSavedTerms);
  });
  $("terms-confirm").onclick = () => void act(async () => {
    if (!termsWritable() || !termsConfirmValid || !termsFacts) throw new Error("请先核对条款资料。");
    await refreshTerms(undefined, selectedDraft?.id ?? "", true, undefined, "confirm");
    const facts = termsFacts;
    if (!termsWritable() || !facts || !termsConfirmValid) throw new Error("条款字段有错误或未知值，请先修复；原样草稿仍可保存");
    const input = draftInput(); const existing = selectedDraft;
    if (!existing) throw new Error("请先保存并明确选择一个条款草稿，再确认新版本");
    if (!input.packageRecordId || !input.basisReference) throw new Error("必须明确选择包件与依据合同");
    const baseKind = $<HTMLSelectElement>("terms-base-kind").value as "package_net"|"package_gross"|"explicit_basis";
    const basisAgreement = facts.agreements.find(row => row.id === input.basisReference);
    const currency = str(basisAgreement?.values.currency); if (!currency) throw new Error("依据合同币种未知，不能确认金额基数");
    const values = {...input, currency, ratios:input.ratios.map(value => value ?? ""), bases:input.bases.map(value => value ?? ""), baseKind, basisAgreementRecordId:input.basisReference, draft:{recordId:existing.id,expectedDigest:existing.digest}};
    const plan = input.kind === "standard" ? confirmStandardTermsPlan(values) : confirmSpecialTermsPlan({...values,totalRatio:input.totalRatio ?? "",basisKind:input.basisKind as "staged_non_full"|"per_stage_basis"});
    await prepare(plan, refreshSavedTerms);
  });
  $("terms-version").onchange = () => void act(async () => {
    const [key,id] = $<HTMLSelectElement>("terms-version").value.split(":");
    $("terms-history").replaceChildren();
    if (!id || !termsSnapshot || !["standard_terms","special_terms"].includes(key) ||
        !termsSnapshot.rows[key].some(row => row.id === id)) return;
    const stageKey = key === "standard_terms" ? "standard_stages" : "special_stages";
    // 历史详情不改写编辑器的推导依据。包件、合同或版本变化后不把新依据拼到旧列表上。
    const shared = ["packages", "agreements", key];
    const history = await readCatalog(readWorkspace(authority, [...shared, stageKey]));
    if (!termsSnapshot || workspaceSourcesChanged(termsSnapshot, history, shared)) {
      $<HTMLSelectElement>("terms-version").value = "";
      throw new Error("包件、合同或条款版本已变化，原输入已保留。请核对后刷新列表。");
    }
    historyProblem = "";
    const facts = history.rows;
    const heads = facts[key], stages = facts[stageKey];
    const {packages,agreements}=facts;
    const row=heads.find(item=>item.id===id);if(!row) throw new Error("所选条款版本不存在，请刷新版本列表。");
    const summary=document.createElement("p");const basis=agreements.find(item=>item.id===row.values.basis_reference);summary.textContent=`依据：${basis ? labelFor(basis) : "待确认"} · ${text(row.values.currency)} · 质保 ${text(row.values.warranty_duration_value)} ${({day:"天",month:"月",year:"年"})[String(row.values.warranty_duration_unit) as "day"|"month"|"year"] ?? ""}`;$("terms-history").append(summary);
    const packageRow = packages.find(item => item.id === row.values.package);
    const agreementRow = agreements.find(item => item.id === row.values.basis_reference);
    let observed: ReturnType<typeof packageEvents>;
    let warrantyError: string | null = null;
    try {observed=packageEvents(packageRow,agreementRow,row.values);} catch(error) {
      warrantyError=error instanceof Error ? error.message : String(error);
      const raw=packageRow?.values ?? {};observed={signing:str(agreementRow?.values.sign_date),delivery:str(raw.delivery_date),acceptance:str(raw.acceptance_date),audit:str(raw.audit_date),warranty_end:null,explicit:str(raw.explicit_start_date)};
      const warning=document.createElement("p");warning.className="error-panel";warning.textContent=`质保约定无效：${warrantyError}。原值 ${text(row.values.warranty_duration_value)} / ${text(row.values.warranty_duration_unit)} / ${text(row.values.warranty_start_rule)}。未显示推测到期，请新建修订版本。`;$("terms-history").append(warning);
    }
    for (const stage of stages.filter(item => item.values.terms === id)) {
      const p = document.createElement("p"); const base = key === "standard_terms" ? row.values.base_amount : stage.values.base_amount;
      try {
      // 持久比例是百分数文本，纯 BigInt 精确还原为领域小数。
      const percentage = String(stage.values.ratio); const [whole,fraction=""] = percentage.split("."); const ratio = `${(BigInt(whole)*100n+BigInt(fraction.padEnd(2,"0"))).toString().padStart(5,"0")}`; const domainRatio = `${ratio.slice(0,-4)}.${ratio.slice(-4)}`;
      checkedDays(str(stage.values.due_days));
      if(stage.values.trigger === "warranty_end" && warrantyError) throw new Error(warrantyError);
      const due = stageDueProjection(stage.values.trigger as StageTrigger,str(stage.values.due_days),observed);
      p.textContent = `${STAGE_LABELS[STAGE_NAMES.indexOf(stage.values.name as typeof STAGE_NAMES[number])]} · ${percentage}% × ${text(base)} = ${stageAmountText(String(base),domainRatio)} ${text(row.values.currency)}；触发 ${text(stage.values.trigger_note)}；期限 ${text(stage.values.due_days)} 天；保函替代 ${stage.values.bank_guarantee === true ? "约定是" : "约定否"}（不代表到账）；到期 ${due.dueDate ?? "待确认"} ${due.pendingReason ?? ""}`;
      } catch(error) {p.className="error-panel";p.textContent=`${text(stage.values.name)}约定无效：${error instanceof Error ? error.message : String(error)}。原比例 ${text(stage.values.ratio)}；基数 ${text(base)}；期限 ${text(stage.values.due_days)}。未推算到期，请新建修订版本。`;}
      $("terms-history").append(p);
    }
  });
  $("model-create").onclick = () => void act(async () => {await authority.configureModel("create");report("已读取宿主建模结果；请核对已完成范围并登记规则。");});
  $("model-map").onclick = () => void act(async () => {await authority.configureModel("map");report("已读取映射结果。请核对当前绑定。");});
  $("model-repair").onclick = () => void act(async () => {
    let receipt: SurfaceModelStatus | null = null;
    try { receipt = await authority.configureModel("repair"); }
    catch (error) {
      // 仅在明确修复请求返回 plugin_capability_invalid 时提示宿主源码能力；其余错误按原始信息报告，不猜测版本。
      if (error instanceof PluginCapabilityError && error.code === "plugin_capability_invalid")
        throw new Error(`宿主拒绝修复映射。请使用插件文档指定的宿主版本，其中包含 VibeTable #554 的修复能力。恢复绑定前暂停保存。原始错误：${error.message}`);
      throw error;
    }
    if (authority.model?.status === "completed" && receipt) report("修复映射已由宿主原生确认并重读权威；请重新确认保存校验后再保存。");
    else if (authority.model?.status === "stale") report("修复映射未完成，绑定仍失效；请核对诊断列表后重试，写权限保持禁用。");
    else report("宿主未确认修复映射（已取消或被阻断）；绑定未变化，写权限保持禁用，请重新确认规则。");
  });
  $("model-read").onclick = () => void act(async () => {await authority.readModel();report("");});
  $("model-status").onclick = () => void act(async () => {await authority.modelStatus();report("配置进度已更新，已完成步骤不表示全局回滚。");});
  $("rules-configure").onclick = () => void act(async () => {if (await authority.configureRules()) {if (!authority.pending) await refreshUnedited(false); report(authority.pending ? "权威规则已确认；待处理原请求可以显式查询或刷新，不会自动提交。" : "");} else report("规则确认已取消，业务保存仍禁用。");});
  /** 提交 / 重新核验失败的统一提示：恢复标识的持久化失败（RecoveryPersistenceError）与宿主对 commit 的拒绝分开陈述；
   *  Authority 已记录的本阶段提示（含宿主状态证据）直接用；否则按当前恢复阶段区分“结果未知”（submitted）与“本步未发送提交”。 */
  const commitFailure = (error: unknown, stage: CommitStage): string => error instanceof RecoveryPersistenceError || error instanceof PendingFreezeError || error instanceof PendingBudgetScopeError
    ? error.message
    : authority.notice?.stage === stage ? authority.notice.message
    : describeCommitFailure(error, stage, authority.pending?.phase === "prepared" ? "prepared" : "submitted").message;
  /** 宿主已确认 applied 但恢复标识清除失败：回执保留并照常走“已应用”流程（列表刷新），同时单独提示只能核验（Authority 仍锁定为 submitted）。 */
  const appliedWithCleanupFailure = async (error: unknown): Promise<boolean> => {
    if (!(error instanceof RecoveryPersistenceError) || error.evidence !== "applied" || !authority.applied) return false;
    await finishApplied(error.message, authority.applied);
    return true;
  };
  async function reviewTransition<T>(action: () => Promise<T>): Promise<T> {
    checkingTransaction = true;
    availability();
    try { return await action(); }
    finally { checkingTransaction = false; }
  }
  $("transaction-submit").onclick = () => void act(async () => {
    const preview = authority.preview;
    if (authority.catalogPreviewBlocked) throw new Error("原预览已失效，请核验原请求。");
    if (preview && !reportReview.canConfirm(preview)) throw new Error("请先核对原请求的待签发报表。");
    if (scopedPreview && preview) await readScopedPackages(scopedPreview, true);
    let result: TransactionApplied | null;
    try { result = await reviewTransition(() => authority.submit()); }
    catch (error) {
      if (await appliedWithCleanupFailure(error)) return;
      if (error instanceof PendingCatalogError) throw error;
      throw new Error(commitFailure(error, "submit"));
    }
    if (result) return finishApplied("保存已应用。", result);
    report(authority.pending?.phase === "prepared" ? "宿主明确拒绝或取消，尚未执行提交；同一预览和表单已保留，可显式放弃或再次确认。没有保存业务数据。" : "未获得 applied 回执；保留表单与原请求，只查询结果，不自动重提。");
  });
  $("transaction-recover").onclick = () => void act(async () => {
    const retryWriteback = authority.pending?.phase === "submitted";
    let result: TransactionStatus | null;
    try { result = await reviewTransition(() => authority.recover()); }
    catch (error) { if (await appliedWithCleanupFailure(error)) return; throw error; }
    if (result?.status === "applied") return finishApplied("原请求已应用。", result);
    // 写回重试成功（宿主对同一请求确认 prepared + 本会话未写入证据）：同一预览已恢复，可显式放弃或再次确认；不会自行重提。
    if (retryWriteback && authority.pending?.phase === "prepared") report(authority.preview ? "宿主确认原请求未提交；已恢复同一预览，可显式放弃或再次确认。没有自动提交。" : "宿主确认原请求未提交；预览已失效，可显式放弃后重新预览。没有自动提交。");
    else report(`原请求状态：${result?.status ?? "无待处理请求"}。没有自动提交。`);
  });
  $("transaction-refresh").onclick = () => void act(async () => {
    if (scopedPreview && authority.pending?.phase === "prepared" && !authority.catalogPreviewBlocked)
      await readScopedPackages(scopedPreview, true);
    let result;
    try { result = await reviewTransition(() => authority.refreshPrepared()); }
    catch (error) {
      if (await appliedWithCleanupFailure(error)) return;
      if (error instanceof PendingCatalogError) throw error;
      throw new Error(commitFailure(error, "refresh"));
    }
    if (result.status === "applied") return finishApplied("原请求已应用。", result);
    if (result.status === "prepared") verifyPreviewScope();
    if (result.status === "prepared") report(reportReview.canConfirm(result)
      ? "已显式刷新同一请求预览。请重新核对后确认保存，没有自动提交。"
      : "已显式刷新同一请求预览。请查看待签发核对，没有自动提交。");
    else report("原请求状态未知，只能查询原ID，不能重提。");
  });
  $("transaction-discard").onclick = () => void act(async () => {
    // 只有本会话预览产生的待处理事务才有表单；冷重开仅保留技术恢复标识。
    const hadForm = afterApplied !== null;
    const unavailable = authority.catalogPreviewBlocked;
    try { await reviewTransition(() => authority.discardUnsubmitted()); }
    catch (error) { throw new Error(error instanceof Error ? error.message : String(error)); }
    afterApplied = null;
    scopedPreview = undefined;
    report(unavailable ? "已放弃尚未提交预览。请先重新读取资料并核对保留的输入。" : hadForm ? "已放弃尚未提交预览；表单保留，可重新预览。" : "已放弃尚未提交预览；本会话没有原表单，可重新预览。");
  });
  const table = $<HTMLSelectElement>("extension-table");
  const field = $<HTMLSelectElement>("extension-field");
  const result = $("extension-result");
  const pages = $("extension-pages");
  option(table, "", "请先查看工作区表");
  table.disabled = true;
  let selection = 0;
  function resetValues(): void {
    selection++;
    result.replaceChildren();
    pages.hidden = true;
    pages.replaceChildren();
    $<HTMLButtonElement>("extension-query").disabled = !field.value;
  }
  function resetFields(): void {
    field.replaceChildren();
    option(field, "", "请选择具体字段");
    delete field.dataset.schema;
    field.disabled = true;
    $<HTMLButtonElement>("extension-fields-load").disabled = !table.value;
    resetValues();
  }
  table.onchange = resetFields;
  field.onchange = resetValues;
  resetFields();
  $("extension-describe").onclick = () => void act(async () => {
    table.replaceChildren();
    table.disabled = true;
    option(table, "", "请选择授权表");
    resetFields();
    const catalog = await api.data.describe({ accepts: ["vibetable.plugin-data.v2"] });
    if (!("tables" in catalog)) throw new Error("宿主未返回表目录，请重新读取。");
    for (const item of catalog.tables) option(table, item.collection, item.displayName);
    table.disabled = !catalog.tables.length;
    report("已列出当前工作区可用的表。选择字段后才能查看内容。");
  });
  $("extension-fields-load").onclick = () => void act(async () => {
    const collection = table.value;
    resetFields();
    const request = selection;
    if (!collection) throw new Error("请先选择授权表。");
    try {
      const description = await api.data.describe({ accepts: ["vibetable.plugin-data.v2"], collection });
      if (request !== selection) return;
      if (!("fields" in description) || description.collection !== collection) throw new Error("表与字段目录不匹配，请重新选择。");
      for (const item of description.fields) option(field, item.fieldId, item.displayName);
      field.dataset.schema = description.schemaRevision;
      field.disabled = false;
      report("请选择要读取的字段。");
    } catch (error) {
      if (request === selection) throw error;
    }
  });
  $("extension-query").onclick = () => void act(async () => {
    const collection = table.value, fieldId = field.value, schema = field.dataset.schema;
    if (!fieldId || !collection || !schema) throw new Error("请明确选择已授权表和字段");
    resetValues();
    const request = selection;
    try {
      const page = await readExtensionValues(api.data, collection, fieldId, schema, () => request === selection);
      if (!page) return;
      pageRows(pages, "扩展字段", page.items, visible => {
        const fragment = document.createDocumentFragment();
        for (const item of visible) {
          const p = document.createElement("p");
          p.textContent = `${text(item.id)} · ${text(item[fieldId])}`;
          fragment.append(p);
        }
        result.replaceChildren(fragment);
        result.scrollTop = 0;
      });
      report(`已读取 ${page.items.length} 条记录。`);
    } catch (error) {
      if (request !== selection) return;
      if (error instanceof ExtensionSchemaChanged) resetFields();
      throw error;
    }
  });
  availability();
  async function loadMissingLists(): Promise<void> {
    if (!recordSnapshot && !recordProblem) {
      try { await refreshRecords(); }
      catch (error) {
        // 首次项目读取被拒时，不阻断没有共同来源的条款编辑器。
        if (snapshotAccessLost(error) && !termsSnapshot && !termsProblem) await refreshTerms();
        throw error;
      }
    }
    if (!termsSnapshot && !retainedTerms) await refreshTerms();
  }
  // 初始化（恢复标识与模型并发 → 列表）落定后才能开始正式总览读取：act 在忙碌中会直接放弃，所以把这次初始化的 promise 暴露给调用方排序。
  const initialized = act(async () => {await authority.initialize();renderModel();if(authority.model?.status === "completed" && !lazyLists) await loadMissingLists();report(authority.pending ? "检测到待核验事务，请在设置核验保存结果。" : authority.model?.status === "stale" ? "检测到失效绑定，请在设置核对诊断并修复映射。" : authority.model && authority.model.status !== "completed" ? `模型${MODEL_STATUS_LABELS[authority.model.status]}，业务保存已禁用。请到设置完成模型配置。` : "已读取工作区模型。请在设置完成本次规则确认后保存。");});
  return { authority, initialized, unmountOverview: overview.unmount, openPlanning: () => draftsInProgress.has("planning") ? Promise.resolve(true) : act(planning.load), openDelivery: () => draftsInProgress.has("delivery") ? Promise.resolve(true) : act(delivery.load), openInvoicing: () => draftsInProgress.has("invoicing") ? Promise.resolve(true) : act(invoicing.load),
    // 首次打开“项目与合同”页：补读尚未加载的列表（已加载则不动，与旧宿主手动启动一致；保存后刷新仍由 finishApplied 负责）。
    openProjects: () => authority.model?.status !== "completed" || ((recordSnapshot || recordProblem) && (termsSnapshot || retainedTerms))
      ? Promise.resolve(true) : act(loadMissingLists),
    openOverview: (view: "overview" | "dashboard", sameDataset: boolean, returningToLookup = false) => {
      overview.mount($(view === "overview" ? "project-overview" : "dashboard-overview"), view);
      if (returningToLookup && !draftsInProgress.has("overview") && !authority.pending && !authority.pendingUnknown)
        return act(overview.reloadDocumentLookup);
      if (draftsInProgress.has("overview") || authority.pending || authority.model?.status !== "completed") return Promise.resolve(true);
      return sameDataset ? overview.open() : act(overview.load);
    },
    hasOverviewDraft: overview.hasDraft,
    discardOverviewDraft: overview.discard,
    openLookupDocument: async (match: DocumentMatch, origin: HTMLElement | null): Promise<HTMLElement | undefined> => {
      let heading: HTMLElement | undefined;
      await act(async () => {
        if (!overview.canLocateDocument(match, origin)) return;
        const target = match.entity === "delivery_documents" ? "delivery" : "invoicing";
        if (draftsInProgress.has(target)) {
          overview.documentBlocked("原单所在业务页有未保存输入，请先在该页处理草稿。");
          return;
        }
        try {
          const verify = (current?: OverviewWorkspaceSnapshot["rows"]) => {
            if (!current || !overview.canLocateDocument(match, origin))
              throw new Error("查单结果已失效，本次未打开。");
            documentLookup(current).verify(match);
            overview.verifyQuantitySources(origin, current);
          };
          if (target === "delivery") {
            await delivery.load(true);
            heading = delivery.locate(match.entity, match.id, null, verify);
          } else {
            await invoicing.load(true);
            heading = invoicing.locate(match.entity, match.id, verify);
          }
          if (!heading) throw new Error("原单详情无法核验，本次未打开。");
        } catch (error) {
          overview.documentFailed(error);
          if (snapshotLimit(error)) reportFailure(error);
        }
      });
      return heading;
    },
    openOverviewEntry: (entry: OverviewEntry) => act(async () => {
      if (authority.pending) throw new Error("请先在设置核对待处理事务");
      const {section, entity, recordId, packageId, expectedResult} = entry;
      // 案件来源可打开同一归属下的新版本。纠偏结果还须匹配总览已核对的那一版，
      // 用目标页刚读到的宿主并发守卫核对，避免另查一次后再选中不同的内容。
      const role = expectedResult ? "result" : entry.caseSource;
      const verifyCase = role ? (current?: OverviewWorkspaceSnapshot["rows"]) => {
        const key = FOLLOWUP_SOURCE_ENTITIES.find(name => name === entity);
        const row = key && current?.[key]?.find(item => item.id === recordId);
        if (!current || !key || !row || (expectedResult && (row.id !== expectedResult.id || !row.digest || row.digest !== expectedResult.digest))
            || caseReferenceScopeProblem(current, entry, { entity: key, id: row.id }, role))
          throw new Error((expectedResult ? "纠偏记录" : "案件来源") + "或归属已变化或无法核验，本次未定位。请重新读取总览后核对原案。");
      } : undefined;
      if (section === "invoicing" || section === "delivery" || section === "planning") {
        const target = { invoicing, delivery, planning }[section];
        try { await target.load(!!verifyCase); }
        catch (error) {
          if (snapshotAccessLost(error)) overview.documentFailed(error);
          throw error;
        }
        if (section === "invoicing") invoicing.locate(entity, recordId, verifyCase);
        else if (section === "delivery") delivery.locate(entity, recordId, packageId, verifyCase)?.focus();
        else planning.locate(entity, recordId, packageId, verifyCase);
      }
      else if (section === "reports") await reports.load();
      // 总览下钻首次进入本项目页不经 openProjects：与 openProjects 相同只补读尚未加载的另一侧（已加载 / 有草稿的一侧不动，不全量重读），
      // 且缺失侧先于目标定位读取，使目标行的选中 / 包件选择成为本次 act 的最终状态（条款读取不清记录表单，记录读取在条款选择之前）。
      else if (entity && EDITABLE_ENTITIES.some(key => key === entity)) {
        await refreshRecords(entity, "records", {checkCaseScope:!!verifyCase, allPackages:true});
        if (!termsSnapshot) await refreshTerms();
        verifyCase?.(recordSnapshot?.rows);
        const index = records.findIndex(item => item.row.id === recordId);
        const target = records[index]?.row;
        if (!target) throw new Error("找不到来源记录，请重新读取总览");
        if (search.value || index >= recordPageSize) {
          search.value = "";
          filterRecords(index);
        }
        renderRecord(target);
      } else if (packageId) {
        if (!recordSnapshot) await refreshRecords();
        await refreshTerms(packageId, undefined, false, entry.caseSource ? entry.projectId : undefined);
      }
      report(entry.reason);
    }),
    ownsDrafts, retainedDelivery,
    openReports: () => draftsInProgress.has("reports") || reports.hasUnsettledOutput() ? Promise.resolve(true) : act(reports.load),
    hasUnsettledReportOutput: reports.hasUnsettledOutput, discard: () => {
    if(authority.pending) return Promise.resolve(false);
    return act(async () => {
      // 先完成可能失败的重读，再清除其余草稿。未打开的项目页没有关联候选，不能渲染。
      const keepDelivery = retainedDelivery()?.keepOnSwitch;
      const clearRecord = draftsInProgress.has("record");
      const clearTerms = draftsInProgress.has("terms");
      const reloadTerms = clearTerms && termsSnapshot && authority.model?.status === "completed";
      if (clearRecord && recordSnapshot && reloadTerms) {
        // 用户已同时放弃两侧。共用完整的新读取，在成功前不清除任何一侧。
        await refreshRecords(entity, "both");
      } else {
        if (reloadTerms) await refreshTerms();
        else if (clearTerms && termsSnapshot) renderTerms(termsSnapshot, selectedDraft?.id ?? "");
        else if (clearTerms) {
          holdChoice("terms-draft", "");
          renderDraft("");
        }
        if (clearRecord && recordSnapshot) renderRecord();
        else if (clearRecord) {
          materials.close();
          retainedRecord = undefined;
          recordFields().forEach(input => clearControl(input));
        }
      }
      planning.clear();
      if (!keepDelivery) delivery.clear();
      invoicing.clear(); reports.clear(); overview.discard();
      setDirty("record", false); setDirty("terms", false);
    });
  }, hasPending: () => authority.pending !== null };
}
