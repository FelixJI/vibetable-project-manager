/**
 * 仪表盘和项目总览共用根节点、筛选与授权快照。跟进及里程碑写入交由宿主原子确认。
 */
import type { JsonObject, SurfaceModelStatus, TransactionApplied } from "@vibetable/plugin-sdk";
import type { Act, ConfirmDiscard, Prepare } from "./panel-actions.ts";
import { ExtensionSchemaChanged, readExtensionValues } from "./extension-reader.ts";
import { setOptions, type Choice } from "./select-options.ts";
import { pageRows } from "./page-rows.ts";
import { QUANTITY_TEMPLATE, startQuantityPanel } from "./overview-quantity-panel.ts";
import { indexPackageMaterials } from "./package-materials.ts";
import { documentLookup, type DocumentMatch } from "./document-lookup.ts";
import type { Authority, AuthorityRow } from "./authority.ts";
import type { OverviewPreparation } from "./surface-lifecycle.ts";
import { MODEL_DECLARATION } from "./domain/binding.ts";
import { calendarDate } from "./domain/dates.ts";
import { DomainError } from "./domain/rules.ts";
import * as followup from "./followup-writes.ts";
import { assigneeFilter, CASE_DUE_LABELS, caseMatchesScope, caseScopeLabel, caseWorkItems, compareCases, matchCaseToIssue, type CaseWorkItem } from "./followup-workbench.ts";
import { EDITABLE_ENTITIES } from "./catalog.ts";
import {
  buildOverview, OVERVIEW_COMPLETION_SECTION, OVERVIEW_DELIVERY_TREND_SECTION, OVERVIEW_INVOICE_TREND_SECTION, OVERVIEW_QUOTA_ENTITIES,
  OVERVIEW_REQUIRED_ENTITIES, OVERVIEW_REQUEST_SECTION, type OverviewDataset, type OverviewMetricKey,
} from "./overview-metrics.ts";
import { readBudgetProfile } from "./reports/budget-storage.ts";
import { REMAINDER_BUCKETS, REMAINDER_KINDS, remainderBucketLabel, type OverviewRemainder, type OverviewRemainderItem } from "./overview-remainder.ts";
import type { ReportCell, ReportSource } from "./reports/dataset.ts";
import type { ReportSelection } from "./reports/selection.ts";
import { draftInputs } from "./panel-actions.ts";
import { readNextStep, snapshotAccessLost, verifyBinding } from "./snapshot-stage.ts";
import { readWorkspace, type OverviewReadStats, type OverviewWorkspaceSnapshot, type SourceRevision } from "./workspace.ts";
import { previewNextStep } from "./commit-outcome.ts";
import { saveGuidance } from "./save-guidance.ts";

export type OverviewView = "overview" | "dashboard";
/** AC3 可办理业务入口：面板只发出“去哪页、定位哪条记录”，由根决定如何切换与选中。 */
export interface OverviewEntry {
  readonly section: "projects" | "planning" | "delivery" | "invoicing" | "reports";
  readonly reason: string;
  readonly entity: string | null;
  readonly recordId: string | null;
  readonly projectId: string | null;
  readonly packageId: string | null;
  readonly caseSource?: "source" | "unassignedSource";
  readonly expectedResult?: AuthorityRow;
  readonly document?: DocumentMatch;
}
export type Locate = (entry: OverviewEntry, origin: HTMLElement | null) => void;
/** 当前快照：读取编号 + 完整宿主原始版本清单（不做 hash / 摘要）。 */
export interface OverviewSnapshot {
  readonly dataVersion: string;
  readonly readAt: string;
  readonly revisions: Readonly<Record<string, SourceRevision>>;
}
export interface OverviewPanel {
  readonly root: HTMLElement;
  mount(host: HTMLElement, view?: OverviewView): void;
  open(): Promise<boolean>;
  load(): Promise<void>;
  reloadDocumentLookup(): Promise<void>;
  snapshot(): OverviewSnapshot | null;
  availability(busy?: boolean): void;
  discard(): void;
  unmount(): void;
  hasDraft(): boolean;
  canLocateDocument(match: DocumentMatch, origin: HTMLElement | null): boolean;
  verifyQuantitySources(origin: HTMLElement | null, current: OverviewWorkspaceSnapshot["rows"]): void;
  documentBlocked(message: string): void;
  documentFailed(error: unknown): void;
}

/** 必须绑定的只读来源；定额 / 预算实体只有绑定时才读取（未绑定 = 列批完成度整带未知 / 无预算比较）。 */
const REQUIRED_ENTITIES: readonly string[] = [...new Set([...OVERVIEW_REQUIRED_ENTITIES, ...followup.followupReadEntities])];
const OPTIONAL_ENTITIES: readonly string[] = [...OVERVIEW_QUOTA_ENTITIES, "budget_profiles", "budget_estimates"];
/** 总览读取的实体清单：必需来源 + 已绑定的可选来源（后台预备与前台正式读取共用同一清单，复用核对才逐实体对应）。 */
export function overviewEntities(model: SurfaceModelStatus): string[] { return [...REQUIRED_ENTITIES, ...OPTIONAL_ENTITIES.filter(entity => model.bindings[entity])]; }
/** 缺少绑定的必需来源（非空即不能读取总览）。 */
export function overviewMissing(model: SurfaceModelStatus): string[] { return REQUIRED_ENTITIES.filter(entity => !model.bindings[entity]); }
const SEVERITY_ORDER: Readonly<Record<followup.FollowupSeverity, number>> = { blocking: 0, warning: 1, info: 2 };
const CASE_FILTERS = ["ov-case-assignee", "ov-case-due", "ov-case-status"] as const;
const COMPLETENESS_LABELS = { complete: "完整", partial: "部分", unknown: "未知" } as const;
const METRIC_LABELS: Readonly<Record<OverviewMetricKey, string>> = {
  "delivery.actual": "实际交付净量", "delivery.plan": "计划交付量", "delivery.pending": "待发数量",
  "delivery.completion.complete": "列批已齐套", "delivery.completion.partial": "列批部分交付",
  "delivery.completion.unstarted": "列批未执行", "delivery.completion.unknown": "列批进度未知",
  "invoice.blue": "已归属蓝字开票额", "invoice.red": "红字开票额", "invoice.net": "净开票额",
  "invoice.unassigned": "票面未分配金额", "invoice.pending": "欠开金额", "invoice.pendingQuantity": "欠开数量",
  "budget.sales": "销售预算", "budget.cost": "成本预算",
};
const SCOPE_CHOICES = {
  "ov-project": ["项目", "projectId", "projects", "code", "name"],
  "ov-agreement": ["合同", "agreementId", "agreements", "code", "name"],
  "ov-package": ["包件", "packageId", "packages", "code", "name"],
  "ov-material": ["物料", "materialId", "materials", "code", "name", "spec", "unit"],
  "ov-budget": ["预算版本", "budgetProfileId", "budget_profiles", "label", "month"],
} as const;
type ScopeChoice = keyof typeof SCOPE_CHOICES;
const SCOPE_INPUTS = Object.keys(SCOPE_CHOICES) as ScopeChoice[];
const TERMS_INLINE_LIMIT = 12;
/** 条款选项值 `<kind>:<termsId>`：kind 固定为 standard_terms / special_terms，按首个冒号拆分，记录 id 可含冒号。 */
const TERMS_SEP = ":";
const EDITOR_INPUTS = ["ov-edit-title", "ov-edit-category", "ov-edit-severity", "ov-edit-source-entity", "ov-edit-source", "ov-edit-project", "ov-edit-package",
  "ov-edit-assignee", "ov-edit-due", "ov-edit-opened", "ov-edit-outcome", "ov-edit-result-entity", "ov-edit-result", "ov-edit-closed"] as const;
/** 编辑器各模式显示的字段（label[data-ov-field]）；progress 的 status 只是只读转换说明（output），不是输入。 */
const EDITOR_FIELDS: Readonly<Record<Editor["mode"], readonly string[]>> = {
  followup: ["assignee", "due", "opened"],
  manual: ["title", "category", "severity", "source-entity", "source", "project", "package", "assignee", "due", "opened"],
  progress: ["title", "severity", "status", "assignee", "due"],
  close: ["outcome", "result-entity", "result", "closed"],
};
const EDITOR_TITLES: Readonly<Record<Editor["mode"], string>> = { followup: "跟进提醒（开案）", manual: "新增人工异常", progress: "更新案件进度", close: "关闭案件" };
/** 进度编辑器不提供状态输入：followup.progressCase 的 CaseProgress 不含 status —— open 一律进入 in_progress，in_progress 保持原状，
 *  closed 不能更新（列表不显示「更新进度」）。这里只展示该命令真实的转换；要结束案件须走「关闭」命令（处理结果必填）。 */
const progressTransition = (status: followup.FollowupStatus | null): string => {
  const labels = followup.FOLLOWUP_STATUS_LABELS;
  if (status === "open") return `${labels.open} → ${labels.in_progress}（保存即进入跟进中，不能保持待跟进；结束案件请用「关闭」）`;
  if (status === "in_progress") return `${labels.in_progress} → ${labels.in_progress}（已是跟进中，不改状态，只更新严重度 / 标题 / 责任人 / 办理责任期限）`;
  if (status === "closed") return `${labels.closed}（已关闭：不能更新进度，关闭结果不可覆盖）`;
  return "案件状态无效：保存时按案件当前状态校验";
};

const TEMPLATE = `
<div class="section-heading ov-header">
  <h2 id="ov-heading">总览</h2>
  <p id="ov-feedback" class="muted" role="status"></p>
  <button id="ov-toggle" type="button" aria-expanded="true" aria-controls="ov-filters" data-help="收起筛选区后，会继续按已选范围统计。">收起筛选</button>
  <button id="ov-lookup-toggle" type="button" aria-expanded="true" aria-controls="ov-document-lookup">收起查单</button>
  <button id="ov-refresh" type="button" class="primary" data-help="重新读取授权工作区，核对所有来源的最新版本。">刷新数据</button>
</div>
<form id="ov-filters" class="form-grid" aria-label="统计筛选" autocomplete="off" novalidate>
  <label>搜索选项<input id="ov-search" type="search" placeholder="编码、名称或物料规格" data-help="只筛选下拉候选。选中项目、合同、包件或物料后才会改变统计范围。"></label>
  <label>项目<select id="ov-project"></select></label>
  <label>合同<select id="ov-agreement" data-help="选定项目后，只列出该项目包件已绑定的合同。"></select></label>
  <label>包件<select id="ov-package"></select></label>
  <label>物料<select id="ov-material" data-help="物料候选来自当前包件范围。只有选中物料后，才按物料筛选。"></select></label>
  <label>开始日期<input id="ov-period-start" type="date" required></label>
  <label>结束日期<input id="ov-period-end" type="date" required></label>
  <label>截至日<input id="ov-as-of" type="date" required data-help="累计指标、到期提醒和待确认状态均以这一天为准。"></label>
  <label>预算版本<select id="ov-budget" data-help="选择版本后，对照该月的销售预算和成本预算。"></select></label>
  <div class="ov-actions" role="group" aria-label="快捷筛选">
    <button id="ov-current-month" type="button" data-help="统计本月，累计数据截至今天。">本月</button>
    <button id="ov-last-month" type="button" data-help="统计上月，累计数据截至上月最后一天。">上月</button>
    <button id="ov-reset" type="button" data-help="清除搜索、项目范围和预算选择，恢复本月及今天。保留条款选择和草稿。">重置</button>
  </div>
  <p id="ov-scope-state" class="muted" role="status">尚未读取</p>
  <dl id="ov-budget-detail" class="detail" hidden></dl>
</form>
<section id="ov-document-lookup" aria-labelledby="ov-document-heading">
  <h3 id="ov-document-heading">按单号查单</h3>
  <p id="ov-document-scope" class="muted">搜索整个已读取工作区的发货指令、交付单据、开票申请和真实票据。上方统计筛选不影响查单。</p>
  <div class="fields">
    <label>单号或片段<input id="ov-document-search" type="search" autocomplete="off" placeholder="输入单号或片段" aria-describedby="ov-document-scope" aria-controls="ov-document-results"></label>
    <button id="ov-document-clear" type="button">清除查单</button>
  </div>
  <p id="ov-document-state" role="status" class="muted"></p>
  <div id="ov-document-pages" class="page-bar" hidden></div>
  <ul id="ov-document-results" aria-label="查单结果" hidden></ul>
</section>
<section aria-labelledby="ov-metrics-heading">
  <div class="section-heading">
    <h3 id="ov-metrics-heading">履约指标</h3>
    <div id="ov-jump" class="ov-actions" role="group" aria-label="快速定位">
      <button type="button" aria-controls="ov-alerts-heading">待处理提醒</button>
      <button type="button" aria-controls="ov-sections-heading">明细与趋势</button>
      <button type="button" aria-controls="ov-issues-heading" data-ov-full>自动提醒</button>
      <button type="button" aria-controls="ov-cases-heading" data-ov-full>跟进案件</button>
    </div>
    <div id="ov-metric-groups" class="segments" role="group" aria-label="显示指标" hidden>
      <button type="button" data-group="all" aria-pressed="true">全部</button>
      <button type="button" data-group="business" aria-pressed="false">业务指标</button>
      <button type="button" data-group="completion" aria-pressed="false" data-help="按各自计数单位查看整列批的执行进度。">列批进度</button>
    </div>
  </div>
  <section id="ov-effective-scope" aria-labelledby="ov-effective-scope-title" hidden>
    <h4 id="ov-effective-scope-title"></h4>
    <dl id="ov-effective-scope-list"></dl>
  </section>
  <div class="ov-metrics-status">
    <p id="ov-metrics-state" class="muted" role="status">尚未读取</p>
    <button id="ov-empty-projects" type="button" hidden>前往项目与合同</button>
  </div>
  <ul id="ov-metrics" class="ov-metrics" hidden></ul>
  <details id="ov-bands" class="detail" data-ov-full><summary>指标计算说明（事实来源 / 期间 / 单位 / 用途 / 规则 / 完整性）</summary>
    <div class="table-scroll" tabindex="0" role="region" aria-label="指标计算说明"><table class="report-table"><caption class="sr-only">指标计算说明</caption><thead><tr><th scope="col">指标类别</th><th scope="col">事实来源</th><th scope="col">期间</th><th scope="col">单位</th><th scope="col">用途</th><th scope="col">规则版本</th><th scope="col">完整性</th><th scope="col">问题</th></tr></thead><tbody id="ov-band-rows"></tbody></table></div>
  </details>
</section>
<section aria-labelledby="ov-alerts-heading">
  <h3 id="ov-alerts-heading" tabindex="-1" class="section-heading">待处理提醒</h3>
  <p id="ov-alerts-state" class="muted" role="status">尚未读取</p>
  <div id="ov-alert-pages" class="page-bar" hidden></div>
  <ul id="ov-alerts" hidden></ul>
</section>
<section id="ov-trace" hidden tabindex="-1" aria-labelledby="ov-trace-title"><h3 id="ov-trace-title" class="section-heading"></h3><p id="ov-trace-note" class="muted"></p>
    <div id="ov-trace-pages" class="page-bar" hidden></div>
  <div class="table-scroll" tabindex="0" role="region" aria-label="来源追踪">
    <table class="report-table"><caption class="sr-only">来源行与读取版本</caption><thead><tr><th scope="col">实体</th><th scope="col">记录</th><th scope="col">行摘要</th><th scope="col">行 digest</th><th scope="col">读取版本（schema / data）</th></tr></thead><tbody id="ov-trace-rows"></tbody></table>
  </div>
</section>
<section id="ov-remainder" hidden tabindex="-1" aria-labelledby="ov-remainder-title">
  <div class="section-heading"><h3 id="ov-remainder-title"></h3><button type="button" id="ov-remainder-back">收起并返回</button></div>
  <p id="ov-remainder-note" class="muted"></p>
  <div id="ov-remainder-filters" class="ov-actions" role="group" aria-label="逐笔余量筛选">
    <label>归属<select id="ov-remainder-bucket"></select></label>
    <label>单位<select id="ov-remainder-unit"></select></label>
    <label>类型<select id="ov-remainder-kind"></select></label>
    <label>搜索<input id="ov-remainder-search" type="search" placeholder="物料、包件、单号或份额" data-help="在全部逐笔记录中查找，不改变上方指标。"></label>
  </div>
  <p id="ov-remainder-state" class="muted" role="status"></p>
  <div id="ov-remainder-pages" class="page-bar" hidden></div>
  <div class="table-scroll" tabindex="0" role="region" aria-label="待发逐笔余量">
    <table class="report-table"><caption class="sr-only">待发逐笔余量</caption><thead><tr><th scope="col">归属</th><th scope="col">排期日</th><th scope="col">项目 / 包件</th><th scope="col">物料</th><th scope="col">单位</th><th scope="col">列批</th><th scope="col">类型</th><th scope="col">依据</th><th scope="col">余量</th><th scope="col">操作</th></tr></thead><tbody id="ov-remainder-rows"></tbody></table>
  </div>
</section>
${QUANTITY_TEMPLATE}
<section aria-labelledby="ov-sections-heading">
  <h3 id="ov-sections-heading" tabindex="-1" class="section-heading">明细与趋势</h3>
  <p id="ov-sections-state" class="muted" role="status">尚未读取</p>
  <div id="ov-sections"></div>
</section>
<details id="ov-metadata" class="detail"><summary>统计范围与来源版本</summary>
  <dl id="ov-metadata-list"></dl>
  <p id="ov-read-details" class="muted"></p>
  <div class="table-scroll" tabindex="0" role="region" aria-label="来源版本证据"><table class="report-table"><caption class="sr-only">来源版本证据</caption><thead><tr><th scope="col">实体</th><th scope="col">授权表</th><th scope="col">schema 版本</th><th scope="col">data 版本</th></tr></thead><tbody id="ov-revision-rows"></tbody></table></div>
</details>
<section data-ov-full aria-labelledby="ov-terms-heading">
  <h3 id="ov-terms-heading" class="section-heading">条款跟进（请先选择条款版本）</h3>
  <p id="ov-terms-state" class="muted" role="status">尚未读取</p>
  <div id="ov-terms-list"></div>
</section>
<section data-ov-full aria-labelledby="ov-issues-heading">
  <h3 id="ov-issues-heading" tabindex="-1" class="section-heading">自动提醒（刷新时重新检查，每条只能跟进一次）</h3>
  <p id="ov-issues-state" class="muted" role="status">尚未读取</p>
  <div id="ov-issue-pages" class="page-bar" hidden></div>
  <ul id="ov-issue-list" hidden></ul>
</section>
<section data-ov-full aria-labelledby="ov-cases-heading">
  <h3 id="ov-cases-heading" tabindex="-1" class="section-heading">跟进案件</h3>
  <p id="ov-case-scope" class="muted"></p>
  <p id="ov-cases-state" class="ov-case-totals" role="status">尚未读取</p>
  <div id="ov-case-filters" class="ov-actions" role="group" aria-label="案件筛选">
    <label>责任人<select id="ov-case-assignee"></select></label>
    <label>办理期限<select id="ov-case-due"></select></label>
    <label>当前状态<select id="ov-case-status"></select></label>
    <button id="ov-case-reset" type="button">清除案件筛选</button>
    <button id="ov-case-new" type="button" data-help="登记需要人工跟进的问题，指定来源、责任人和办理期限。">新增人工异常</button>
  </div>
  <p id="ov-case-filter-state" class="muted" role="status"></p>
  <p id="ov-case-read-state" class="muted" role="status" hidden></p>
  <p id="ov-case-jump" class="muted" role="status" hidden></p>
  <section id="ov-case-detail" class="detail" tabindex="-1" aria-labelledby="ov-case-detail-title" hidden>
    <div class="section-heading">
      <h4 id="ov-case-detail-title"></h4>
      <button id="ov-case-detail-back" type="button">收起并返回</button>
    </div>
    <dl id="ov-case-detail-facts"></dl>
    <div id="ov-case-detail-actions" class="ov-actions"></div>
  </section>
  <div id="ov-case-pages" class="page-bar" hidden></div>
  <div class="table-scroll" tabindex="0" role="region" aria-label="跟进案件"><table id="ov-case-table" class="report-table" hidden><caption class="sr-only">跟进案件</caption><thead><tr><th scope="col">标题</th><th scope="col">类别</th><th scope="col">严重度</th><th scope="col">状态</th><th scope="col">责任人</th><th scope="col">办理期限</th><th scope="col">来源</th><th scope="col">处理结果</th><th scope="col">操作</th></tr></thead><tbody id="ov-case-list"></tbody></table></div>
</section>
<form id="ov-editor" class="detail" data-ov-full hidden novalidate>
  <h3 id="ov-editor-title" class="section-heading"></h3>
  <p id="ov-editor-note" class="muted"></p>
  <fieldset id="ov-editor-fields" class="form-grid" disabled><legend>案件输入</legend>
    <label data-ov-field="title">跟进标题<input id="ov-edit-title" maxlength="200"></label>
    <label data-ov-field="category">人工异常分类<select id="ov-edit-category"></select></label>
    <label data-ov-field="severity">严重度<select id="ov-edit-severity"></select></label>
    <label data-ov-field="status">状态转换（跟进命令不接受状态输入）<output id="ov-edit-transition"></output></label>
    <label data-ov-field="source-entity">来源实体<select id="ov-edit-source-entity"></select></label>
    <label data-ov-field="source">来源记录<select id="ov-edit-source"></select></label>
    <label data-ov-field="project">项目<select id="ov-edit-project"></select></label>
    <label data-ov-field="package">包件<select id="ov-edit-package"></select></label>
    <label data-ov-field="assignee">责任人<input id="ov-edit-assignee" maxlength="100"></label>
    <label data-ov-field="due">办理责任期限<input id="ov-edit-due" type="date"></label>
    <label data-ov-field="opened">开案日期<input id="ov-edit-opened" type="date"></label>
    <label data-ov-field="outcome">处理结果说明<input id="ov-edit-outcome" maxlength="2000"></label>
    <label data-ov-field="result-entity">纠偏结果实体（可选）<select id="ov-edit-result-entity"></select></label>
    <label data-ov-field="result">纠偏结果记录<select id="ov-edit-result"></select></label>
    <label data-ov-field="closed">关闭日期<input id="ov-edit-closed" type="date"></label>
    <p class="ov-actions"><button id="ov-edit-save" type="button" class="primary">预览事务</button><button id="ov-edit-discard" type="button" hidden>放弃草稿</button></p>
  </fieldset>
</form>
<form id="ov-milestone-form" data-ov-full autocomplete="off" novalidate>
  <fieldset id="ov-milestone-fields" class="form-grid" disabled><legend>记录包件里程碑（验收 / 审计 / 约定起算：日期与依据成对写入）</legend>
    <label>包件<select id="ov-ms-package" data-help="选择要登记里程碑的包件。已填里程碑不会随筛选转给其他包件。"></select></label>
    <label>类别<select id="ov-ms-kind"></select></label>
    <label>操作<select id="ov-ms-action"><option value="record">记录 / 更正日期与依据</option><option value="clear">清除错误日期（同时清除依据）</option></select></label>
    <label id="ov-ms-date-label">日期<input id="ov-ms-date" type="date"></label>
    <label id="ov-ms-evidence-label">依据<input id="ov-ms-evidence" maxlength="2000"></label>
    <p class="ov-actions"><button id="ov-ms-save" type="button" class="primary">预览事务</button><button id="ov-ms-discard" type="button" hidden>放弃草稿</button></p>
  </fieldset>
</form>
<section data-ov-full aria-labelledby="ov-ext-heading" class="detail">
  <h3 id="ov-ext-heading" class="section-heading">扩展字段（只读取宿主明确授权的表与字段）</h3>
  <p class="ov-actions"><button id="ov-ext-describe" type="button">查看已绑定的表</button></p>
  <div id="ov-ext-picker" class="form-grid" hidden>
    <label>授权表<select id="ov-ext-table"></select></label>
    <label>字段<select id="ov-ext-field"></select></label>
    <p class="ov-actions"><button id="ov-ext-read" type="button">读取字段值</button></p>
    <label id="ov-ext-filter-label">按字段值收窄范围<select id="ov-ext-filter"></select></label>
  </div>
  <p id="ov-ext-state" class="muted" role="status"></p>
  <div id="ov-ext-pages" class="page-bar" hidden></div>
  <div id="ov-ext-wrap" class="table-scroll" tabindex="0" role="region" aria-label="扩展字段读取结果" hidden><table class="report-table"><caption id="ov-ext-caption"></caption><thead><tr><th scope="col">记录</th><th scope="col">值</th></tr></thead><tbody id="ov-ext-rows"></tbody></table></div>
</section>
`;

class InvalidField extends Error {
  readonly input: HTMLElement;
  constructor(input: HTMLElement, message: string) { super(message); this.input = input; }
}
interface Editor {
  readonly mode: "followup" | "manual" | "progress" | "close";
  readonly issue: followup.FollowupIssue | null;
  readonly caseId: string | null;
  readonly caseDigest: string | null;
  readonly caseKey: string;
  readonly result: followup.CaseReference | null;
  readonly note: string;
}

export function startOverview(host: HTMLElement, authority: Authority, act: Act, prepare: Prepare,
  changed: (dirty: boolean) => void, confirmDiscard: ConfirmDiscard,
  locate?: Locate, reportApplied?: (message: string, state: "info" | "loading" | "error") => void, preparation?: OverviewPreparation): OverviewPanel {
  const locateCallback = locate ?? null;
  const doc = host.ownerDocument;
  const root = doc.createElement("section");
  root.id = "overview";
  root.dataset.ovRoot = "";
  root.dataset.view = "overview";
  root.setAttribute("aria-labelledby", "ov-heading");
  root.innerHTML = TEMPLATE;
  host.append(root);
  // 模板节点在两个入口之间整体移动，查找控件无需反复扫描明细表。
  const controls = new Map(Array.from(root.querySelectorAll<HTMLElement>("[id]"), item => [item.id, item]));
  function node<T extends HTMLElement = HTMLElement>(id: string): T {
    const item = controls.get(id);
    if (!item) throw new Error(`找不到总览控件 ${id}`);
    return item as T;
  }
  const input = (id: string) => node<HTMLInputElement | HTMLSelectElement>(id);
  const select = (id: string) => node<HTMLSelectElement>(id);
  const button = (id: string) => node<HTMLButtonElement>(id);
  const value = (id: string) => input(id).value;
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K];
  function el(tag: string, className?: string, text?: string): HTMLElement {
    const element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }
  const text = (raw: unknown): string | null => { const trimmed = typeof raw === "string" ? raw.trim() : raw == null ? "" : String(raw).trim(); return trimmed ? trimmed : null; };
  const describe = (row: AuthorityRow, ...fields: string[]) => fields.map(name => text(row.values[name])).filter((item): item is string => item !== null).join(" / ") || row.id;
  const entityLabels = new Map(MODEL_DECLARATION.entities.map(item => [item.key, item.label]));
  const entityLabel = (entity: string) => entityLabels.get(entity) ?? (entity === "followup_cases" ? "跟进案件" : entity);
  const localDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const today = () => localDate(new Date());
  const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  const nextStep = (error: unknown) => {
    const code = errorCode(error);
    // 预览阶段的目录码只用于给出下一步（预览从不写入业务数据，不存在“是否已写入”的误报）；总览编辑器草稿由 drafts 保留，可以说明输入已保留。
    return error instanceof DomainError ? "输入已保留；请按提示修正后重新预览。" : previewNextStep(code);
  };
  /** 预览失败的原信息 + 下一步；带宿主拒绝码时一并显示，便于定位（不把预览 / 刷新阶段错误当成 commit 的“未写入”证据）。 */
  const writeFailure = (error: unknown) => { const code = errorCode(error); return `${typeof code === "string" && code ? `（${code}）` : ""}${message(error)} ${nextStep(error)}`; };
  const ZERO = /^-?0+(?:\.0+)?$/;
  const NO_SCOPE: { readonly projectId: string | null; readonly packageId: string | null } = { projectId: null, packageId: null };
  const isZero = (raw: string) => ZERO.test(raw);
  const dash = (raw: string | null) => raw ?? "—";

  // ── 状态 ───────────────────────────────────────────────────────────────────────────────────
  let rows: Readonly<Record<string, readonly AuthorityRow[]>> = {};
  let revisions: Readonly<Record<string, SourceRevision>> = {};
  /** 上轮各来源实际请求的投影与同事务核对得到的完整版本向量：无变化刷新据此复用行（绑定或映射变化即不复用）。 */
  let projections: OverviewWorkspaceSnapshot["projections"] = {};
  let vectors: OverviewWorkspaceSnapshot["vectors"] = {};
  let dataset: OverviewDataset | null = null;
  let board: followup.FollowupBoard | null = null;
  /** 最近一次成功计算所用的输入：行容器引用 + 输入指纹（inputsKey），以及同一组输入下得到的范围判定。无变化刷新只在两者都与当前一致时复用计算结果与 DOM。 */
  let computed: { rows: Readonly<Record<string, readonly AuthorityRow[]>>; inputs: string; termsKey: string; metricScope: boolean;
    scopeLabels: readonly (readonly [string, string])[] } | null = null;
  let loaded = false, busy = false, stale = false, dataVersion = "", readAt = "", readCount = 0, computeError = "", snapshotValue: OverviewSnapshot | null = null;
  let refreshFailed = false, readSequence = 0;
  /** #596 后台预备：只在首次正式打开时作为「上轮快照」交给读取层核对复用；读取成功、模型未完成、撤权 / 绑定失效或卸载后丢弃（瞬态失败保留供重试）。 */
  let prepared: OverviewPreparation | undefined = preparation;
  let cachedModel: Authority["model"] = null;
  let appliedRefresh: { message: string; affectedCollections: ReadonlySet<string>; warning: string } | null = null;
  let view: OverviewView = "overview";
  const disclosures = { overview: { filters: true, lookup: true }, dashboard: { filters: false, lookup: false } };
  let editor: Editor | null = null;
  let milestoneBase: AuthorityRow | undefined;
  let extensionRequest = 0;
  let extensionModel = authority.model;
  let checkingExtensionFields = false;
  let extensionRows: readonly JsonObject[] = [];
  const drafts = new Set<"editor" | "milestone">();
  const editorInputs = draftInputs(node("ov-editor"));
  const terms = new Map<string, followup.TermsSelection>();
  const metricNodes = new Map<string, HTMLElement>(), alertNodes = new Map<string, HTMLElement>(), issueNodes = new Map<string, HTMLElement>();
  const caseNodes = new Map<string, HTMLElement>(), bandNodes = new Map<string, HTMLElement>(), sectionNodes = new Map<string, HTMLElement>();
  const sectionRowNodes = new Map<string, Map<string, HTMLElement>>(), termsNodes = new Map<string, HTMLElement>();
  const revisionNodes = new Map<string, HTMLElement>(), traceNodes = new Map<string, HTMLElement>(), extRowNodes = new Map<string, HTMLElement>();
  const remainderNodes = new Map<string, HTMLElement>();
  const itemOfRow = new WeakMap<Element, OverviewRemainderItem>();
  const records = (entity: string): readonly AuthorityRow[] => rows[entity] ?? [];
  const projectionIsCurrent = () => dataset?.dataVersion === dataVersion;
  // 刷新失败时仍展示上次计算结果及其版本，但不再允许对过期范围下钻。
  const canInspect = () => loaded && !stale && !refreshFailed && projectionIsCurrent();

  const quantityPanel = startQuantityPanel(node<HTMLDetailsElement>("ov-quantity"));
  type QuantityRead = Pick<OverviewWorkspaceSnapshot, "rows" | "revisions">;
  // 宿主完整核验成功，但旧统计严格拒绝缺日期等输入。仅核对区可看本次原行，绝不混用旧版本。
  let rejectedRead: (QuantityRead & { model: Authority["model"] }) | undefined;
  const documentOf = new WeakMap<HTMLElement, DocumentMatch>();
  const quantityEvidence = new WeakMap<HTMLElement, readonly ReportSource[]>();
  function verifyQuantitySources(origin: HTMLElement | null, current: OverviewWorkspaceSnapshot["rows"]): void {
    const expected = origin && quantityEvidence.get(origin);
    if (expected?.some(ref => !ref.digest || current[ref.entity]?.find(record => record.id === ref.id)?.digest !== ref.digest))
      throw new Error("数量归属依据已变化或无法核验，本次未打开。");
  }
  let documentFailure = "", documentPageIndex = 0, returningToLookup = false;
  let documentIndex: { rows: typeof rows; lookup: ReturnType<typeof documentLookup> } | undefined;
  let renderedLookup: { rows: typeof rows | null; query: string; problem: string } | undefined;
  function documentProblem(): string {
    if (authority.pending || authority.pendingUnknown) return "请先在设置核验待处理的保存结果。";
    if (returningToLookup) return "正在核对工作区数据。";
    if (documentFailure) return documentFailure;
    if (refreshFailed) return "上次读取失败，请刷新数据后查单。";
    if (!loaded || cachedModel !== authority.model) return "请先从宿主读取工作区数据。";
    return "";
  }
  function canLocateDocument(match: DocumentMatch, origin: HTMLElement | null): boolean {
    return !!origin && documentOf.get(origin) === match && origin.isConnected && root.contains(origin)
      && !origin.closest("[hidden]") && (origin.dataset.quantityOrigin
        ? node<HTMLDetailsElement>("ov-quantity").open && !quantityProblem()
        : !documentProblem());
  }
  function documentFailed(error: unknown): void {
    const detail = message(error);
    if (snapshotAccessLost(error)) {
      documentFailure = detail + " " + readNextStep(error);
      clearSnapshot();
      status(detail + " 已清除总览旧数据。 " + readNextStep(error), true);
      return;
    }
    documentFailure = detail + " 请刷新数据后重新核对。";
    renderDocumentLookup();
  }
  function quantityProblem(): string {
    if (documentFailure || returningToLookup || authority.pending || authority.pendingUnknown) return documentProblem();
    if (authority.model?.status !== "completed") return "请先完成模型配置。";
    if (rejectedRead && rejectedRead.model === authority.model) return "";
    return documentProblem() || (!canInspect() ? "请修正筛选，重新核对数量。" : "");
  }
  function renderQuantity(): void {
    const problem = quantityProblem();
    if (problem) { quantityPanel(undefined, problem, busy, returningToLookup); return; }
    const read = rejectedRead ?? { rows, revisions };
    let asOf: string;
    try { asOf = calendarDate(value("ov-as-of")); }
    catch { quantityPanel(undefined, "请填写有效截至日。", busy); return; }
    quantityPanel({
      rows: read.rows, selection: { asOf, projectId: value("ov-project"), agreementId: value("ov-agreement"),
        packageId: value("ov-package"), materialId: value("ov-material") },
      notice: rejectedRead ? "其他统计未通过校验。此处单独核对本次读取的原始行。 " : "",
      trace: line => showTrace(line.kind + " · " + line.number + " · " + line.lineId, line.sources, read),
      open: (line, action) => {
        const lookup = documentIndex?.rows === read.rows ? documentIndex.lookup : documentLookup(read.rows);
        documentIndex = { rows: read.rows, lookup };
        const match = lookup.search(line.number).find(item => item.id === line.documentId && item.entity === action.dataset.documentEntity);
        if (!match || !locateCallback) { status("当前无法定位原单，请查看来源行。", true); return; }
        documentOf.set(action, match);
        quantityEvidence.set(action, line.sources);
        if (!canLocateDocument(match, action)) return;
        locateCallback({ section: line.side === "delivery" ? "delivery" : "invoicing", reason: "核对数量原单",
          entity: match.entity, recordId: match.id, projectId: null, packageId: null, document: match }, action);
      },
    }, "", busy);
  }
  function renderDocumentLookup(): void {
    renderQuantity();
    const query = value("ov-document-search").trim();
    const problem = documentProblem(), available = problem || !query ? null : rows;
    const list = node("ov-document-results"), pages = node("ov-document-pages");
    if (renderedLookup?.rows !== available || renderedLookup.query !== query || renderedLookup.problem !== problem) {
      if (renderedLookup?.query !== query) documentPageIndex = 0;
      renderedLookup = { rows: available, query, problem };
      let matches: readonly DocumentMatch[] = [];
      if (available) {
        if (documentIndex?.rows !== available) documentIndex = { rows: available, lookup: documentLookup(available) };
        matches = documentIndex.lookup.search(query);
      } else if (problem) documentIndex = undefined;
      node("ov-document-state").textContent = problem || (!query ? "输入单号或片段开始查单。"
        : matches.length ? `找到 ${matches.length} 笔单据，完整单号命中优先。` : "没有找到匹配的单据。");
      list.hidden = !matches.length;
      pageRows(pages, "查单结果", matches, (visible, offset) => {
        if (matches.length) documentPageIndex = offset;
        list.replaceChildren(...visible.map(match => {
          const item = el("li");
          const heading = el("strong", undefined, `${match.kind} · ${match.number}`);
          const detail = el("p", "muted", `${match.date} · ${match.state} · ${match.evidence}`);
          const action = el("button", undefined, "打开原单");
          const key = el("small", "muted", `记录 ID ${match.id}`);
          action.type = "button";
          action.dataset.documentEntity = match.entity;
          action.dataset.documentId = match.id;
          action.setAttribute("aria-label", `打开${match.kind} ${match.number} · ${match.date} · ${match.state} · 记录 ID ${match.id}`);
          action.disabled = busy;
          documentOf.set(action, match);
          action.onclick = () => {
            if (busy || !canLocateDocument(match, action)) return;
            if (!locateCallback) { status("当前无法打开原单，请手动切换至业务页核对。", true); return; }
            locateCallback({ section: match.entity === "delivery_documents" ? "delivery" : "invoicing", reason: "打开查单原单",
              entity: match.entity, recordId: match.id, projectId: null, packageId: null, document: match }, action);
          };
          const body = el("div");
          body.append(heading, detail, key);
          if (match.deliveryDraft) body.append(el("p", "muted", "打开可核对草稿。选择「载入草稿编辑」后才会进入编辑。"));
          item.append(body, action);
          return item;
        }));
      }, undefined, { initialIndex: documentPageIndex });
      for (const control of pages.querySelectorAll<HTMLButtonElement>("button")) {
        const turn = control.onclick;
        control.onclick = event => {
          if (!busy && !documentProblem() && pages.contains(control) && control.isConnected && !root.closest("[hidden]"))
            turn?.call(control, event);
        };
      }
    }
    node<HTMLInputElement>("ov-document-search").disabled = busy;
    button("ov-document-clear").disabled = busy || !value("ov-document-search");
    for (const action of list.querySelectorAll<HTMLButtonElement>("button")) {
      if (action.disabled !== busy) action.disabled = busy;
    }
    pages.inert = busy;
  }
  async function reloadDocumentLookup(): Promise<void> {
    returningToLookup = true;
    clearTrace();
    renderDocumentLookup();
    try { await load(); }
    finally { returningToLookup = false; renderDocumentLookup(); }
  }

  function status(message: string, error = false): void {
    const feedback = node("ov-feedback");
    feedback.textContent = message;
    feedback.setAttribute("role", error ? "alert" : "status");
  }
  function mark(scope: "editor" | "milestone", on: boolean): void {
    if (on) drafts.add(scope); else drafts.delete(scope);
    if (scope === "editor") button("ov-edit-discard").hidden = !drafts.has("editor"); else button("ov-ms-discard").hidden = !drafts.has("milestone");
    changed(drafts.size > 0);
  }
  /** 键控复用：已有节点只更新内容与位置，不重建（刷新后焦点 / 展开状态保持）。 */
  function reconcile<T>(container: HTMLElement, tag: string, items: readonly T[], nodes: Map<string, HTMLElement>, keyOf: (item: T, index: number) => string,
    build: (element: HTMLElement) => void, update: (element: HTMLElement, item: T, index: number) => void): void {
    const seen = new Set<string>();
    let cursor: Node | null = container.firstChild;
    items.forEach((item, index) => {
      const key = keyOf(item, index);
      seen.add(key);
      let element = nodes.get(key);
      if (!element) { element = doc.createElement(tag); nodes.set(key, element); build(element); }
      update(element, item, index);
      if (cursor !== element) container.insertBefore(element, cursor);
      cursor = element.nextSibling;
    });
    while (cursor) {
      const staleNode: Node = cursor;
      cursor = cursor.nextSibling;
      container.removeChild(staleNode);
    }
    if (seen.size !== nodes.size) {
      for (const key of nodes.keys()) if (!seen.has(key)) nodes.delete(key);
    }
  }
  const cellText = (cell: ReportCell | undefined) => cell == null ? "—" : typeof cell === "string" ? cell : cell.number;

  // ── 筛选级联（项目 → 合同 → 包件 → 物料）：有效业务范围只由明确选择决定；搜索只筛下拉候选 ────────
  let materialCache: { sources: readonly (readonly AuthorityRow[] | undefined)[]; links: ReturnType<typeof indexPackageMaterials> } | undefined;
  function packageMaterials(rows: QuantityRead["rows"]) {
    const sources = [rows.projects, rows.packages, rows.materials, rows.package_materials, rows.obligations];
    const cached = materialCache;
    if (cached && sources.every((source, index) => source === cached.sources[index])) return cached.links;
    const links = indexPackageMaterials(rows);
    materialCache = { sources, links };
    return links;
  }
  /** 有效业务范围：只按已选项目 / 合同 / 包件逐级级联，不含搜索（指标、提醒 / 案件、条款、里程碑包件都以它为准）。
   *  子级已选值不在父级范围内时按未选处理：改父项 / 来源刷新后的同一次重绘就得到一致候选，再由 setOptions 清空该下拉。 */
  let scopeCache: { rows: typeof rows; project: string; agreement: string; pkg: string; current: ReturnType<typeof makeScope> } | undefined;
  function scope(data = rows) {
    const project = value("ov-project"), agreement = value("ov-agreement"), pkg = value("ov-package");
    if (scopeCache?.rows === data && scopeCache.project === project && scopeCache.agreement === agreement && scopeCache.pkg === pkg) return scopeCache.current;
    const current = makeScope({ project, agreement, pkg }, data);
    scopeCache = { rows: data, project, agreement, pkg, current };
    return current;
  }
  function makeScope(picked: { project: string; agreement: string; pkg: string }, data: typeof rows) {
    const records = (name: string) => data[name] ?? [];
    const bound = records("package_agreement_bindings").filter(row => row.values.state === "bound");
    // 合同和包件的索引按当前父级选择生成。
    const project = records("projects").some(row => row.id === picked.project) ? picked.project : "";
    const projectPackages = records("packages").filter(row => !project || row.values.project === project);
    const projectPackageIds = new Set<unknown>(projectPackages.map(row => row.id));
    const boundAgreements = new Set(bound.filter(row => projectPackageIds.has(row.values.package)).map(row => row.values.agreement));
    const agreements = records("agreements").filter(row => !project || boundAgreements.has(row.id));
    const agreement = agreements.some(row => row.id === picked.agreement) ? picked.agreement : "";
    const boundPackages = new Set(bound.filter(row => row.values.agreement === agreement).map(row => row.values.package));
    const packages = agreement ? projectPackages.filter(row => boundPackages.has(row.id)) : projectPackages;
    const packageIds = new Set<unknown>(packages.map(row => row.id));
    const pkg = packages.some(row => row.id === picked.pkg) ? picked.pkg : "";
    // 包件下拉保留可切换的包件，物料则只取当前已选包件或父级范围中的有效关系。
    const materialLinks = packageMaterials(data), materialIds = new Set<string>();
    for (const id of pkg ? [pkg] : packages.map(row => row.id)) {
      for (const material of materialLinks.get(id)?.keys() ?? []) materialIds.add(material);
    }
    const materials = records("materials").filter(row => materialIds.has(row.id));
    return { project, agreement, pkg, agreements, packages, materials, packageIds, boundPackages, boundAgreements, materialLinks, records };
  }
  /** 下拉候选：在有效范围内按搜索命中收窄，并沿归属级联（项目名命中 → 其包件及物料；物料命中 → 其包件 → 其合同）。 */
  function candidates(current: ReturnType<typeof scope>) {
    const { records } = current;
    const needle = value("ov-search").trim().toLocaleLowerCase();
    if (!needle) return { projects: records("projects"), agreements: current.agreements, packages: current.packages, materials: current.materials };
    const hit = (row: AuthorityRow, fields: string[]) => fields.some(name => (text(row.values[name]) ?? "").toLocaleLowerCase().includes(needle));
    const bound = records("package_agreement_bindings").filter(row => row.values.state === "bound");
    const projects = records("projects").filter(row => hit(row, ["code", "name"]));
    const projectHit = new Set(projects.map(row => row.id));
    const materialHit = new Set(records("materials").filter(row => hit(row, ["code", "name", "spec", "internal_code"])).map(row => row.id));
    const linkedMaterials = new Set<string>();
    const packages = current.packages.filter(row => {
      const projectMatch = projectHit.has(String(row.values.project));
      let materialMatch = false;
      for (const material of current.materialLinks.get(row.id)?.keys() ?? []) {
        if (projectMatch) linkedMaterials.add(material);
        if (materialHit.has(material)) materialMatch = true;
      }
      return projectMatch || materialMatch || hit(row, ["code", "name"]);
    });
    const packageHits = new Set<unknown>(packages.map(row => row.id));
    const agreementHits = new Set(bound.filter(binding => packageHits.has(binding.values.package)).map(binding => binding.values.agreement));
    const agreements = current.agreements.filter(row => hit(row, ["code", "name", "customer"])
      || agreementHits.has(row.id));
    const materials = current.materials.filter(row => materialHit.has(row.id) || linkedMaterials.has(row.id));
    return { projects, agreements, packages, materials };
  }
  /** 自动提醒沿当前包件和合同归属筛选。无包件的合同级提醒按来源的明确合同判断。 */
  function issueInScope(current: ReturnType<typeof scope>, projectId: string | null, packageId: string | null, source: followup.CaseReference | null): boolean {
    if (current.pkg) return packageId === current.pkg;
    if (!current.agreement && !current.project) return true;
    if (packageId !== null) return current.packageIds.has(packageId);
    const agreementId = followup.followupAgreement(rows, source);
    if (current.agreement) return agreementId === current.agreement && (!current.project || projectId === null || projectId === current.project);
    if (projectId !== null) return projectId === current.project;
    return agreementId !== null && current.boundAgreements.has(agreementId);
  }
  // 重名判定使用已授权的完整实体列表，搜索收窄候选时同一记录的标签保持不变。
  const scopeChoiceCache = new Map<ScopeChoice, { rows: readonly AuthorityRow[]; labels: ReadonlyMap<string, string> }>();
  function scopeChoiceLabels(id: ScopeChoice, source = records): ReadonlyMap<string, string> {
    const [, , entity, ...fields] = SCOPE_CHOICES[id], all = source(entity);
    let labels = scopeChoiceCache.get(id);
    if (labels?.rows !== all) {
      const counts = new Map<string, number>();
      const entries = all.map(row => {
        const label = describe(row, ...fields);
        counts.set(label, (counts.get(label) ?? 0) + 1);
        return [row.id, label] as const;
      });
      labels = { rows: all, labels: new Map(entries.map(([key, label]) => [key,
        label === "全部" || counts.get(label)! > 1 ? `${label} · 记录 ID ${key}` : label])) };
      scopeChoiceCache.set(id, labels);
    }
    return labels.labels;
  }
  function scopeChoices(id: ScopeChoice, candidates: readonly AuthorityRow[], source = records): readonly Choice[] {
    const labels = scopeChoiceLabels(id, source);
    return candidates.map(row => [row.id, labels.get(row.id) ?? row.id]);
  }
  /** 搜索保留范围内的已选项。刷新来源时也保留有草稿的原选包件，供用户核对。 */
  function renderChoices(hierarchyChanged = false): void {
    // 聚合拒算时，仅数量核对与这些筛选候选使用本次完整读取。其他统计保持失效，编辑器仍禁用。
    const read = rejectedRead?.model === authority.model && authority.model?.status === "completed" ? rejectedRead : undefined;
    const current = scope(read?.rows), shown = candidates(current);
    const retainSelected = (id: string, within: readonly AuthorityRow[], hits: readonly AuthorityRow[]): readonly AuthorityRow[] => {
      const chosen = value(id);
      const kept = chosen && !hits.some(row => row.id === chosen) ? within.find(row => row.id === chosen) : undefined;
      return kept ? [...hits, kept] : hits;
    };
    const projects = scopeChoices("ov-project", retainSelected("ov-project", current.records("projects"), shown.projects), current.records);
    const agreements = scopeChoices("ov-agreement", retainSelected("ov-agreement", current.agreements, shown.agreements), current.records);
    const packages = scopeChoices("ov-package", retainSelected("ov-package", current.packages, shown.packages), current.records);
    const materials = scopeChoices("ov-material", retainSelected("ov-material", current.materials, shown.materials), current.records);
    setOptions(select("ov-project"), projects, "全部");
    setOptions(select("ov-agreement"), agreements, "全部");
    setOptions(select("ov-package"), packages, "全部");
    setOptions(select("ov-material"), materials, "全部");
    const milestone = select("ov-ms-package"), prior = milestone.value;
    const milestoneChoices = read ? [] : scopeChoices("ov-package", retainSelected("ov-ms-package", current.packages, shown.packages));
    // 只选过包件时，显式切换上级会清除不匹配的候选。录入过里程碑后保留原目标，避免把内容转给其他包件。
    const editing = value("ov-ms-kind") || value("ov-ms-date") || value("ov-ms-evidence") || value("ov-ms-action") === "clear";
    const keepDraft = drafts.has("milestone") && (!hierarchyChanged || editing) && prior && !milestoneChoices.some(([id]) => id === prior);
    setOptions(milestone, keepDraft ? [...milestoneChoices, [prior, "原选包件（不在当前范围）"]] : milestoneChoices, "请选择包件");
    node("ov-scope-state").textContent = !loaded && !read ? "尚未读取"
      : `${read ? "仅数量核对 · " : ""}${value("ov-search").trim() ? "搜索后候选" : "范围内"} ${projects.length} 个项目、${agreements.length} 个合同、${packages.length} 个包件、${materials.length} 种物料（下拉候选，含保留的已选项）${value("ov-search").trim() ? "。搜索只收窄下拉选项，选中后才改变统计范围。" : ""}`;
  }
  function buildSelection(): ReportSelection {
    const current = scope();
    const date = (id: string, label: string) => { try { return calendarDate(value(id)); } catch { throw new InvalidField(input(id), `请填写${label}`); } };
    const from = date("ov-period-start", "开始日期"), to = date("ov-period-end", "结束日期");
    if (from > to) throw new InvalidField(input("ov-period-end"), "结束日期不能早于开始日期");
    return {
      from, to, asOf: date("ov-as-of", "截至日"), dataVersion,
      ...(current.project ? { projectId: current.project } : {}), ...(current.agreement ? { agreementId: current.agreement } : {}),
      ...(current.pkg ? { packageId: current.pkg } : {}),
    };
  }
  function budgetOptions(): { budget?: ReturnType<typeof readBudgetProfile> } {
    setOptions(select("ov-budget"), scopeChoices("ov-budget", records("budget_profiles")), "未选择");
    const chosen = value("ov-budget"), detail = node("ov-budget-detail");
    detail.hidden = true;
    detail.replaceChildren();
    if (!chosen) return {};
    const head = records("budget_profiles").find(row => row.id === chosen);
    if (!head) throw new InvalidField(input("ov-budget"), "预算版本已不在来源中，请刷新后重新选择");
    const profile = readBudgetProfile(head, records("budget_estimates"));
    const fragment = doc.createDocumentFragment();
    for (const [term, content] of [["版本", profile.config.label], ["修订号", head.values.revision], ["月份", profile.config.month], ["币种", profile.config.currency], ["税基", profile.config.taxBasis], ["估算行数", profile.inputs.length]] as const) {
      fragment.append(el("dt", undefined, term), el("dd", undefined, dash(text(content))));
    }
    detail.replaceChildren(fragment);
    detail.hidden = false;
    return { budget: profile };
  }
  /** 计算输入指纹：给定同一组行，四个级联筛选、三个日期、预算版本与条款选择唯一决定 buildOverview / followupBoard 的全部输入
   *  （搜索只收窄下拉候选，不参与计算）。日期在此取原始值：上轮计算成功即证明这组值有效，无效值不会走到复用比较。 */
  const selectedTermsKey = () => JSON.stringify([...terms].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const inputsKey = (termsKey = selectedTermsKey()): string => JSON.stringify([value("ov-project"), value("ov-agreement"), value("ov-package"), value("ov-material"),
    value("ov-period-start"), value("ov-period-end"), value("ov-as-of"), value("ov-budget"), termsKey]);
  function compute(): void {
    if (!node("ov-trace").hidden) clearTrace();
    clearRemainder();
    if (!loaded || refreshFailed) {
      if (!value("ov-budget")) budgetOptions();
      renderQuantity();
      return;
    }
    for (const id of ["ov-period-start", "ov-period-end", "ov-as-of", "ov-budget"]) input(id).removeAttribute("aria-invalid");
    try {
      const termsKey = selectedTermsKey();
      // 日期不合法时指标仍保留上次结果，但预算详情必须跟随当前选择。
      const { budget } = budgetOptions();
      const selection = buildSelection();
      const material = value("ov-material");
      const nextDataset = buildOverview(rows, selection, { ...(material ? { materialId: material } : {}), ...(budget ? { budget } : {}) });
      // 跟进看板与指标共用已验证的截至日：阶段到期 / 待确认按筛选截至日判定；录入操作的默认日期仍用今天
      // 项目范围只过滤既有看板。更换快照、截至日或条款版本时才重算跟进事实。
      const nextBoard = computed?.rows === rows && board?.today === selection.asOf && computed.termsKey === termsKey
        ? board : followup.followupBoard(rows, selection.asOf, Object.fromEntries(terms));
      if (stale) status("筛选已更新，当前来源版本 " + dataVersion + "。");
      dataset = nextDataset; board = nextBoard; stale = false; computeError = "";
      // 用投影实际采用的身份和日期生成摘要，控件的候选搜索与未通过校验的输入都不会覆盖它。
      const scopeLabels: (readonly [string, string])[] = SCOPE_INPUTS.map(inputId => {
        const [label, dimension] = SCOPE_CHOICES[inputId], id = nextDataset.selection[dimension];
        return [label, id ? scopeChoiceLabels(inputId).get(id) ?? id : inputId === "ov-budget" ? "未选择" : "全部"];
      });
      scopeLabels.push(["期间", `${selection.from} 至 ${selection.to}`], ["截至日", selection.asOf]);
      computed = { rows, inputs: inputsKey(termsKey), termsKey, metricScope: hasMetricScope(), scopeLabels };
    } catch (error) {
      stale = true;
      computeError = error instanceof InvalidField ? "" : message(error);
      status(message(error) + (computed ? " 当前显示上一次计算结果。" : " 暂无可用的计算结果。"), true);
      if (error instanceof InvalidField) { expandFilters(true); error.input.setAttribute("aria-invalid", "true"); error.input.focus(); }
    }
    renderAll(); availability();
  }
  function clearSnapshot(): void {
    ++readSequence;
    rejectedRead = undefined;
    materialCache = undefined; scopeCache = undefined; scopeChoiceCache.clear();
    rows = {}; revisions = {}; projections = {}; vectors = {}; dataset = null; board = null; computed = null; snapshotValue = null; cachedModel = null;
    prepared = undefined;
    node("ov-read-details").textContent = "";
    loaded = false; stale = false; refreshFailed = false; computeError = "";
    select("ov-case-assignee").value = "";
    terms.clear();
    select("ov-remainder-unit").replaceChildren();
    budgetOptions();
    milestoneBase = undefined;
    select("ov-ms-package").value = "";
    // 撤下案件来源与原版本，用户填写的文字仍可查阅，不能把旧稿提交给新快照。
    editor = null;
    editorInputs.removePrefills(node("ov-editor"));
    if (!drafts.has("editor")) node("ov-editor").hidden = true;
    else node("ov-editor-title").textContent = "输入已保留，来源无法核对。请记录修改后放弃草稿，重新打开。";
    node("ov-edit-transition").textContent = "";
    for (const id of ["ov-edit-project", "ov-edit-package", "ov-edit-source-entity", "ov-edit-source", "ov-edit-result-entity", "ov-edit-result"])
      select(id).replaceChildren();
    clearTrace(); clearRemainder(); resetExtensionPicker();
    renderChoices(); renderAll(); availability();
  }
  function appliedStatus(detail: string, state: "info" | "loading" | "error"): void {
    const receipt = appliedRefresh;
    if (!receipt) return;
    const summary = [receipt.message, detail, receipt.warning].filter(Boolean).join(" ");
    status(summary, state === "error");
    reportApplied?.(["保存已应用。", detail, receipt.warning].filter(Boolean).join(" "), state);
  }
  function loadFailure(detail: string): void {
    if (appliedRefresh) appliedStatus("总览刷新失败。 " + detail, "error");
    else status(detail, true);
  }
  /** 无变化证明：本轮来源集合与上轮相同，且每个来源的行与版本对象都是上轮同一引用。读取层只在该来源的授权表 / 投影未变、
   *  不在受影响范围、宿主版本回复完整且版本与完整向量都一致时才返回上轮对象；任一来源被重读或集合增减都返回 false。 */
  function sameSources(previous: Pick<OverviewWorkspaceSnapshot, "rows" | "revisions">, snapshot: OverviewWorkspaceSnapshot): boolean {
    const entities = Object.keys(snapshot.rows);
    if (entities.length !== Object.keys(previous.rows).length) return false;
    return entities.every(entity => snapshot.rows[entity] === previous.rows[entity] && snapshot.revisions[entity] === previous.revisions[entity]);
  }
  /** 读取成功的收尾（完整路径与无变化快路径共用）：推进读取序号、发布快照、缓存模型并写读取详情。 */
  function publishRead(stats: OverviewReadStats): void {
    readCount += 1;
    snapshotValue = Object.freeze({ dataVersion, readAt, revisions: Object.freeze({ ...revisions }) });
    cachedModel = authority.model;
    documentFailure = "";
    renderDocumentLookup();
    node("ov-read-details").textContent = dataVersion + "：完整读取 " + stats.fullReads + " 个来源，版本复用 " + stats.reused + " 个，批量核验 " + stats.batches + " 次，逐表核验 " + stats.fallbackQueries + " 次。";
  }
  const readStatus = () => `第 ${readCount} 次读取：${Object.keys(revisions).length} 个来源`;
  /** 显式刷新：读取全部已绑定来源并核对版本；成功后 revisions / dataVersion 一起更新。 */
  async function load(): Promise<void> {
    const read = ++readSequence;
    rejectedRead = undefined;
    appliedStatus("正在刷新总览…", "loading");
    const model = authority.model;
    if (model?.status !== "completed") {
      clearSnapshot();
      if (appliedRefresh) loadFailure("请在设置完成模型配置。");
      else status("请在设置完成模型配置后打开总览。");
      return;
    }
    const missing = overviewMissing(model);
    if (missing.length) {
      clearSnapshot(); loadFailure("总览来源尚未完整绑定（" + missing.map(entityLabel).join("、") + "），请在设置完成兼容模型升级。"); return;
    }
    try {
      const previous = { rows, revisions, projections, vectors, readAt, dataVersion, loaded };
      // #596 后台预备：有界受控交接——预备已落定就用它的快照当「上轮」，还在读则最多等 PREWARM_HANDOFF_MS（半途打开时正在读的快照通常很快读完），
      // 超时取消预备（宿主停止读取并释放句柄），由本次正式读取自己完整读取，不会无期限等待，也不会并行重复读取或复用失效结果。
      // 然后先一次 data.versions 核对当前绑定投影与完整版本向量，逐来源决定复用或重读；读取编号 / 时间是本次正式核对的真实值。
      const preparation = appliedRefresh ? undefined : prepared;
      const preloaded = preparation ? await preparation.settle() : null;
      // 等待期间预备已被丢弃（撤权 / 模型变化清空快照，或表面已卸载）：本次读取不再继续，正式读取留给下一次打开。
      if (read !== readSequence || prepared !== preparation) return;
      // 尚无已发布快照（首次打开 / 撤权后清空）时没有可复用的行：不传上轮，快照路径首开只做一次 openSnapshot，不先探版本。
      const snapshot = await readWorkspace(authority, overviewEntities(model),
        preloaded ?? (cachedModel === model && loaded ? previous : undefined), appliedRefresh?.affectedCollections);
      if (read !== readSequence) return;
      prepared = undefined;
      verifyBinding(authority.model, model);
      // 无变化快路径（只读刷新，非保存后刷新）：上轮显示仍有效；来源集合与上轮相同且每个来源的行 / 版本对象都是上轮同一引用
      //（sameSources）；计算输入与上轮成功计算时一致（inputsKey）。满足时不重算、不重建指标 / 提醒 / 案件 / 条款 DOM，
      // 只推进读取序号、时间与版本文字。来源追踪与完整路径同一语义：刷新成功即失效（旧追踪对应旧读取序号）。
      if (appliedRefresh === null && !stale && !refreshFailed && !computeError && dataset !== null && computed !== null && computed.rows === rows && projectionIsCurrent()
        && sameSources(previous, snapshot) && computed.inputs === inputsKey()) {
        rows = snapshot.rows; revisions = snapshot.revisions; projections = snapshot.projections; vectors = snapshot.vectors;
        computed.rows = rows;
        dataVersion = `read-${readCount + 1}`; readAt = new Date().toISOString();
        dataset = { ...dataset, dataVersion, metadata: dataset.metadata.map(entry => entry[0] === "数据版本" ? [entry[0], dataVersion] as const : entry) };
        clearTrace(); clearRemainder();
        publishRead(snapshot.stats);
        renderMetadataList(); renderMetricsState(computed.metricScope); status(readStatus());
        // 可操作性不变：忙碌态、模型状态、待处理事务与投影有效性在只读刷新内都未变，act 收尾会按忙碌态恢复按钮。
        return;
      }
      rows = snapshot.rows; revisions = snapshot.revisions; projections = snapshot.projections; vectors = snapshot.vectors;
      dataVersion = `read-${readCount + 1}`; readAt = new Date().toISOString();
      loaded = true; refreshFailed = false;
      renderChoices(); compute();
      if (stale && computeError) {
        documentFailure = "";
        rejectedRead = { rows, revisions, model };
        rows = previous.rows; revisions = previous.revisions; projections = previous.projections; vectors = previous.vectors;
        readAt = previous.readAt; dataVersion = previous.dataVersion; loaded = previous.loaded;
        refreshFailed = true; renderChoices(); renderAll(); availability();
        if (appliedRefresh) loadFailure(computeError + " 请修正来源后重新刷新。");
        return;
      }
      clearTrace(); clearRemainder();
      publishRead(snapshot.stats);
      if (appliedRefresh) {
        appliedStatus(stale ? "已读取最新来源。请修正标红的筛选后查看列表。" : "总览已刷新。", appliedRefresh.warning ? "error" : "info");
        appliedRefresh = null;
      } else if (!stale) status(readStatus());
    } catch (error) {
      if (read !== readSequence) return;
      if (snapshotAccessLost(error)) clearSnapshot();
      else if (loaded) { stale = true; refreshFailed = true; computeError = message(error); clearTrace(); clearRemainder(); renderAll(); }
      else if (refreshFailed) { clearTrace(); renderChoices(); } // 首次拒算后重读中断，已无可供核对的快照。
      availability(); loadFailure(message(error) + " " + readNextStep(error));
    }
  }

  // ── 渲染：全部来自 buildOverview / followupBoard 的真实返回值；键控复用，不重建节点 ────────────
  function renderAll(): void {
    const current = scope(), metricScope = computed?.metricScope ?? false;
    renderEffectiveScope();
    renderMetadata(); renderMetrics(metricScope); renderBands(); renderAlerts(); renderSections(); renderTerms(current); renderIssues(current); renderCases(current); renderMetricsState(metricScope);
  }
  function renderEffectiveScope(): void {
    const summary = node("ov-effective-scope");
    summary.hidden = computed === null;
    summary.toggleAttribute("data-stale", stale && computed !== null);
    updateText(node("ov-effective-scope-title"), computed ? stale ? "上次计算范围" : "统计范围" : "");
    const entries = computed?.scopeLabels.map(([label, content]) => {
      const entry = el("div");
      entry.append(el("dt", undefined, label), el("dd", undefined, content));
      return entry;
    }) ?? [];
    node("ov-effective-scope-list").replaceChildren(...entries);
  }
  function renderMetricsState(metricScope: boolean): void {
    const narrowed = SCOPE_INPUTS.some(id => value(id));
    button("ov-empty-projects").toggleAttribute("hidden", !loaded || stale || metricScope || narrowed);
    node("ov-metrics-state").textContent = !loaded ? "尚未读取。选择“刷新数据”读取工作区指标。"
      : stale ? !computed ? "暂无可用的计算结果。请按上面的提示核对后重试。"
        : computeError ? `来源数据无法计算：${computeError}；显示上一次计算结果，请刷新或修正来源。`
        : projectionIsCurrent() ? "筛选无效，显示上一次计算结果；请修正标红的筛选。"
        : "筛选无效，显示上一次计算结果；请修正标红的筛选后查看最新来源和明细。"
      : !metricScope ? narrowed
        ? "当前筛选范围暂无可统计的数据。请调整筛选条件，空白不代表数值为零。"
        : "暂无可统计的数据。请在「项目与合同」补充项目和包件，保存后返回这里刷新。"
      : `读取 ${dataVersion}（${readAt}）；点击“查看来源”可核对原始记录和版本。`;
  }
  function renderMetadata(): void { renderMetadataList(); renderRevisionRows(); }
  function renderMetadataList(): void {
    const list = node("ov-metadata-list"), fragment = doc.createDocumentFragment();
    for (const [term, content] of dataset?.metadata ?? []) fragment.append(el("dt", undefined, term), el("dd", undefined, content));
    for (const note of dataset?.notes ?? []) fragment.append(el("dt", undefined, "说明"), el("dd", undefined, note));
    list.replaceChildren(fragment);
  }
  function renderRevisionRows(): void {
    reconcile(node("ov-revision-rows"), "tr", projectionIsCurrent() ? Object.keys(revisions).sort() : [], revisionNodes, entity => entity,
      element => { for (let index = 0; index < 4; index += 1) element.append(el("td")); },
      (element, entity) => {
        const revision = revisions[entity]!;
        element.dataset.entity = entity; element.dataset.schema = revision.schemaRevision; element.dataset.revision = String(revision.dataRevision);
        const cells = element.children;
        cells[0]!.textContent = entityLabel(entity); cells[1]!.textContent = revision.collection;
        cells[2]!.textContent = revision.schemaRevision; cells[3]!.textContent = String(revision.dataRevision);
      });
  }
  function clearTrace(): void {
    node("ov-trace").hidden = true;
    node("ov-trace-title").textContent = "";
    node("ov-trace-note").textContent = "";
    node("ov-trace-rows").replaceChildren();
    const pages = node("ov-trace-pages");
    if (pages.childElementCount) { pages.replaceChildren(); pages.hidden = true; }
    traceNodes.clear();
  }
  function showTrace(title: string, sources: readonly ReportSource[], quantityRead?: QuantityRead): void {
    if (quantityRead ? quantityProblem() : !canInspect()) return;
    node("ov-trace-title").textContent = title;
    node("ov-trace-note").textContent = sources.length ? "" : "暂无来源记录，无法确定数值。";
    const recordsByEntity = new Map<string, Map<string, AuthorityRow>>();
    pageRows(node("ov-trace-pages"), "来源追踪", sources, visible => reconcile(node("ov-trace-rows"), "tr", visible, traceNodes, source => JSON.stringify([source.entity, source.id, source.digest]),
      element => { for (let index = 0; index < 5; index += 1) element.append(el("td")); },
      (element, source) => {
        const revision = (quantityRead?.revisions ?? revisions)[source.entity] ?? null;
        let index = recordsByEntity.get(source.entity);
        if (!index) {
          index = new Map(((quantityRead?.rows ?? rows)[source.entity] ?? []).map(row => [row.id, row]));
          recordsByEntity.set(source.entity, index);
        }
        const row = index.get(source.id);
        element.dataset.entity = source.entity; element.dataset.id = source.id; element.dataset.digest = source.digest;
        element.dataset.schema = revision?.schemaRevision ?? ""; element.dataset.revision = revision ? String(revision.dataRevision) : "";
        const cells = element.children;
        cells[0]!.textContent = entityLabel(source.entity); cells[1]!.textContent = source.id;
        cells[2]!.textContent = row ? describe(row, "code", "name", "document_no", "request_no", "invoice_no", "number") : "（行不在当前快照）";
        cells[3]!.textContent = source.digest; cells[4]!.textContent = revision ? `${revision.schemaRevision} / ${revision.dataRevision}` : "未读取";
      }), () => { node("ov-trace-rows").closest(".table-scroll")!.scrollTop = 0; });
    node("ov-trace").hidden = false;
    node("ov-trace-rows").closest(".table-scroll")!.scrollTop = 0;
    node("ov-trace").focus();
  }
  let remainderOrigin: HTMLElement | null = null;
  function clearRemainder(): void {
    remainderOrigin = null;
    const section = node("ov-remainder");
    if (section.hidden) return;
    section.hidden = true;
    node("ov-remainder-title").textContent = ""; node("ov-remainder-note").textContent = ""; node("ov-remainder-state").textContent = "";
    node("ov-remainder-rows").replaceChildren(); remainderNodes.clear();
    const pages = node("ov-remainder-pages");
    if (pages.childElementCount) { pages.replaceChildren(); pages.hidden = true; }
    select("ov-remainder-unit").value = "";
    select("ov-remainder-bucket").value = ""; select("ov-remainder-kind").value = ""; input("ov-remainder-search").value = "";
  }
  /** 来源行标签（项目 / 包件 / 物料 / 列批）：按当前快照逐实体建索引，不在逐笔循环里反复扫描。 */
  function remainderLabels() {
    const indexes = new Map<string, Map<string, string>>();
    return (entity: string, id: string | null, empty = "—"): string => {
      if (id === null) return empty;
      let index = indexes.get(entity);
      if (!index) {
        const fields = entity === "column_batches" ? ["label"] : entity === "materials" ? ["code", "name", "spec"] : ["code", "name"];
        index = new Map(records(entity).map(row => [row.id, describe(row, ...fields)]));
        indexes.set(entity, index);
      }
      return index.get(id) ?? `${id}（不在当前快照）`;
    };
  }
  /** 总量取自同单位指标。未排期已经计入，不在总量以外再加一次。 */
  function remainderSummary(remainder: OverviewRemainder, unit: string, value: string): string {
    const totals = remainder.totals.filter(total => total.unit === unit);
    const unscheduled = totals.find(total => total.bucket === "unscheduled");
    const current = `本期 ${value} ${unit}` + (unscheduled ? `（含未排期 ${unscheduled.quantity} ${unit}）` : "");
    const prior = totals.filter(total => total.bucket === "prior")
      .map(total => `${remainderBucketLabel(total.bucket, total.overdue)} ${total.quantity} ${unit}`);
    return [current, ...prior].join("，");
  }
  const remainderSearchText = (item: OverviewRemainderItem, label: ReturnType<typeof remainderLabels>): string => {
    const row = item.row;
    return [row.date ?? "", row.quantity, row.unit, item.basis, label("projects", row.projectId, ""), label("packages", row.packageId, ""),
      label("materials", row.materialId, ""), label("column_batches", row.columnBatchId, "")].join(" ").toLocaleLowerCase();
  };
  function remainderItems(): readonly OverviewRemainderItem[] {
    const items = dataset?.remainder.items ?? [];
    const bucket = value("ov-remainder-bucket"), kind = value("ov-remainder-kind"), unit = value("ov-remainder-unit");
    const needle = value("ov-remainder-search").trim().toLocaleLowerCase();
    const label = remainderLabels();
    return items.filter(item => (!bucket || item.bucket === bucket) && (!kind || item.row.kind === kind)
      && (!unit || item.row.unit === unit) && (!needle || remainderSearchText(item, label).includes(needle)));
  }
  function openRemainder(focusKey: string | null, origin: HTMLElement, unit = ""): void {
    if (!canInspect() || !dataset) return;
    const { remainder, selection, period, metrics } = dataset, label = remainderLabels();
    const pending = metrics.filter(metric => metric.key === "delivery.pending" && metric.value !== null);
    const units: Choice[] = pending.map(metric => [metric.unit, metric.unit]);
    setOptions(select("ov-remainder-unit"), units, "所有单位", units.length > 1 ? unit : "");
    select("ov-remainder-unit").parentElement!.hidden = units.length < 2;
    select("ov-remainder-bucket").value = ""; select("ov-remainder-kind").value = ""; input("ov-remainder-search").value = "";
    const index = focusKey ? remainder.items.findIndex(item => item.key === focusKey) : 0;
    if (index < 0) { status("该笔余量不在当前结果中，请刷新后重试。"); origin.focus(); return; }
    remainderOrigin = origin;
    node("ov-remainder-title").textContent = "待发逐笔余量";
    const scope = [label("projects", selection.projectId, ""), label("agreements", selection.agreementId, ""),
      label("packages", selection.packageId, ""), label("materials", selection.materialId, "")].filter(Boolean);
    const summary = pending.map(metric => remainderSummary(remainder, metric.unit, metric.value!)).join("；");
    node("ov-remainder-note").textContent = `截至 ${period.asOf} · 期间 ${period.from} 至 ${period.to} · ${scope.join(" · ") || "全部范围"}。`
      + (summary ? `合计：${summary}。` : "") + "期前余量不计入本期待发与 T04。"
      + (remainder.issues.length ? ` 计算限制：${remainder.issues.join("；")}` : "");
    node("ov-remainder").hidden = false;
    renderRemainder(index);
    const target = focusKey ? remainderNodes.get(focusKey) : node("ov-remainder");
    target?.focus();
    target?.scrollIntoView?.({ block: focusKey ? "center" : "start" });
  }
  function renderRemainder(initialIndex = 0): void {
    if (node("ov-remainder").hidden || !canInspect()) return;
    const items = remainderItems(), total = dataset?.remainder.items.length ?? 0, label = remainderLabels();
    node("ov-remainder-state").textContent = (items.length === total ? `共 ${items.length} 笔。` : `筛选后 ${items.length} / ${total} 笔。`)
      + (items.length ? "" : total ? " 没有匹配的记录。" : " 当前范围没有待发余量。");
    pageRows(node("ov-remainder-pages"), "逐笔余量", items, visible => reconcile(node("ov-remainder-rows"), "tr", visible, remainderNodes, item => item.key,
      element => {
        for (const label of ["归属", "排期日", "项目 / 包件", "物料", "单位", "列批", "类型", "依据", "余量"]) {
          const cell = el("td"); cell.dataset.label = label; element.append(cell);
        }
        const actions = el("td", "ov-actions"), source = el("button", undefined, "来源"), locate = locateButton("去办理");
        source.type = "button"; source.dataset.ovAction = "source";
        actions.append(source, locate); element.append(actions);
        element.tabIndex = -1;
      },
      (element, item) => {
        itemOfRow.set(element, item);
        const row = item.row, cells = element.children;
        element.dataset.bucket = item.bucket; element.dataset.overdue = String(item.overdue);
        setCell(cells[0] as HTMLElement, item.bucket === "current" && item.overdue ? "本期逾期" : remainderBucketLabel(item.bucket, item.overdue));
        setCell(cells[1] as HTMLElement, row.date ?? "未排期");
        setCell(cells[2] as HTMLElement, `${label("projects", row.projectId, "未归属项目")} · ${label("packages", row.packageId, "未归属包件")}`);
        setCell(cells[3] as HTMLElement, label("materials", row.materialId, row.materialId));
        setCell(cells[4] as HTMLElement, row.unit);
        setCell(cells[5] as HTMLElement, label("column_batches", row.columnBatchId));
        setCell(cells[6] as HTMLElement, REMAINDER_KINDS[row.kind]);
        setCell(cells[7] as HTMLElement, item.basis);
        setCell(cells[8] as HTMLElement, { number: row.quantity });
        const actions = cells[9]!, source = actions.children[0] as HTMLButtonElement, locate = actions.children[1] as HTMLButtonElement;
        updateText(source, `来源（${row.sources.length}）`); source.disabled = !canInspect();
        locate.hidden = !item.target; locate.disabled = !canInspect();
        if (item.target) { const entry = entryFor("", item.target, NO_SCOPE); locate.dataset.ovSection = entry.section; updateText(locate, `去办理：${ENTRY_SECTIONS[entry.section]}`); }
      }), () => availability(), { initialIndex });
  }
  function openSection(title: string, origin: HTMLElement | null): void {
    if (!canInspect()) return;
    const details = sectionNodes.get(title) ?? null;
    if (!details) { status(`明细表“${title}”不在当前结果中。`); return; }
    if (view === "dashboard" && details.hasAttribute("data-ov-full")) {
      status(`“${title}”在总览入口显示；仪表盘只显示趋势 / 完成度 / 申请剩余。`);
      if (origin) origin.focus();
      return;
    }
    (details as HTMLDetailsElement).open = true;
    details.focus();
    details.scrollIntoView?.({ block: "start" });
  }
  function hasMetricScope(current = scope()): boolean {
    return current.packages.length > 0 || !!dataset?.metrics.some(metric =>
      metric.sources.length > 0 || (metric.value !== null && !isZero(metric.value)));
  }
  const groupControls = [...node("ov-metric-groups").querySelectorAll<HTMLButtonElement>("button")];
  let metricGroup = "all";
  function displayMetrics(group: string): void {
    const hasBusiness = (dataset?.metrics ?? []).some(metric => metric.band !== "delivery.completion");
    const picker = node("ov-metric-groups");
    picker.hidden = node("ov-metrics").hidden || !hasBusiness;
    metricGroup = hasBusiness ? group : "all";
    for (const control of groupControls) control.setAttribute("aria-pressed", String(control.dataset.group === metricGroup));
    for (const item of metricNodes.values()) item.hidden = metricGroup !== "all" && metricGroup !== item.dataset.group;
  }
  for (const control of groupControls) control.onclick = () => displayMetrics(control.dataset.group!);

  function renderMetrics(metricScope: boolean): void {
    const list = node("ov-metrics"), empty = !metricScope;
    list.dataset.state = !loaded ? "unread" : stale ? "stale" : empty || !dataset?.metrics.length ? "empty" : "ready";
    const metrics = [...(dataset?.metrics ?? [])].sort((a, b) => Number(a.band === "delivery.completion") - Number(b.band === "delivery.completion"));
    reconcile(list, "li", metrics, metricNodes, metric => `${metric.key}|${metric.unit}`,
      element => {
        const heading = el("div", "ov-metric-heading"), info = el("button", "info-button", "i");
        info.type = "button"; info.dataset.helpButton = "";
        heading.append(el("span", "ov-metric-label"), info);
        element.append(heading, el("div", "ov-metric-value"), el("p", "ov-metric-scope muted"));
        const actions = el("p", "ov-actions"), trace = el("button", undefined, "查看来源"), drill = el("button"), remainder = el("button", undefined, "逐笔核对");
        trace.type = "button"; trace.dataset.ovAction = "trace"; drill.type = "button"; drill.dataset.ovAction = "drill";
        remainder.type = "button"; remainder.dataset.ovAction = "remainder"; remainder.hidden = true;
        actions.append(trace, remainder, drill);
        element.append(actions);
        element.addEventListener("click", event => {
          const target = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-ov-action]");
          if (!target || target.disabled || !root.contains(target)) return;
          const metric = (dataset?.metrics ?? []).find(item => item.key === element.dataset.metric && item.unit === element.dataset.unit);
          if (!metric) return;
          if (target.dataset.ovAction === "trace") showTrace(`指标“${metric.label}”（${metric.unit}）的来源行`, metric.sources);
          else if (target.dataset.ovAction === "remainder") openRemainder(null, target, metric.unit);
          else if (metric.drilldown) openSection(metric.drilldown, target);
        });
      },
      (element, metric) => {
        const band = dataset?.bands.find(item => item.key === metric.band) ?? null;
        element.dataset.metric = metric.key; element.dataset.unit = metric.unit;
        element.dataset.state = !loaded ? "unread" : stale ? "stale" : empty ? "empty" : metric.value === null ? "unknown" : isZero(metric.value) ? "zero" : "value";
        const valueNode = element.querySelector(".ov-metric-value")!;
        valueNode.replaceChildren(el("span", "ov-metric-number", empty ? "无数据" : dash(metric.value)), doc.createTextNode(" "), el("span", "ov-metric-unit", metric.unit));
        element.dataset.group = metric.band === "delivery.completion" ? "completion" : "business";
        const label = METRIC_LABELS[metric.key], info = element.querySelector<HTMLButtonElement>(".info-button")!;
        updateText(element.querySelector(".ov-metric-label")!, label);
        const period = band?.period.basis === "cumulative" ? "截至日累计" : "期间";
        const scopeText = band ? `${period} · ${COMPLETENESS_LABELS[band.completeness]}${band.issues.length ? " · " + band.issues.length + " 项提示" : ""}` : "";
        updateText(element.querySelector(".ov-metric-scope")!, scopeText);
        info.setAttribute("aria-label", label + "，查看统计口径");
        info.dataset.help = [metric.label, scopeText, metric.key === "invoice.net" ? "包括已归属票额和票面未分配金额，红字按负数计入。" : band?.purpose, ...(band?.issues ?? [])].filter(Boolean).join("\n");
        const trace = element.querySelector<HTMLButtonElement>("button[data-ov-action='trace']")!;
        trace.textContent = `查看来源（${metric.sources.length}）`; trace.disabled = !canInspect() || metric.sources.length === 0;
        const drill = element.querySelector<HTMLButtonElement>("button[data-ov-action='drill']")!;
        trace.dataset.help = metric.sources.length ? "查看" + label + "对应的原始记录与读取版本。" : "当前范围没有关联的来源记录。";
        drill.dataset.help = "展开对应明细，保留当前统计筛选。";
        drill.disabled = !canInspect();
        drill.hidden = !dataset?.sections.some(section => section.title === metric.drilldown && section.rows.length > 0);
        drill.textContent = metric.drilldown ? `查看${metric.drilldown}` : "";
        const remainderButton = element.querySelector<HTMLButtonElement>("button[data-ov-action='remainder']")!;
        remainderButton.hidden = metric.key !== "delivery.pending" || metric.value === null || empty;
        if (metric.key === "delivery.pending" && metric.value !== null && dataset) {
          updateText(remainderButton, `逐笔核对：${remainderSummary(dataset.remainder, metric.unit, metric.value)}`);
          remainderButton.dataset.help = "按排期和单位核对每笔余量。未排期计入本期，期前余量单列。";
        }
        remainderButton.disabled = !canInspect();
      });
    list.hidden = !loaded || empty || !dataset?.metrics.length;
    displayMetrics(metricGroup);
    node("ov-bands").hidden = list.hidden;
  }
  function renderBands(): void {
    reconcile(node("ov-band-rows"), "tr", dataset?.bands ?? [], bandNodes, band => band.key,
      element => { for (let index = 0; index < 8; index += 1) element.append(el("td")); },
      (element, band) => {
        element.dataset.band = band.key; element.dataset.completeness = band.completeness;
        const cells = element.children;
        cells[0]!.textContent = band.label; cells[1]!.textContent = band.factSource;
        const planned = band.key === "delivery.plan" || band.key === "delivery.pending";
        const cutoff = planned ? `计划期间，执行截至 ${band.period.asOf}` : `实际截至 ${band.period.asOf}`;
        cells[2]!.textContent = band.period.basis === "cumulative" ? `截至 ${band.period.asOf} 累计` : `${band.period.from} 至 ${band.period.to}（${cutoff}）`;
        cells[3]!.textContent = band.unit; cells[4]!.textContent = band.purpose; cells[5]!.textContent = band.rulesVersion;
        cells[6]!.textContent = COMPLETENESS_LABELS[band.completeness]; cells[7]!.textContent = band.issues.join("；") || "—";
      });
  }
  function updateText(element: Element, content: string): void {
    if (element.textContent !== content) element.textContent = content;
  }
  const alertForRow = new WeakMap<Element, OverviewDataset["alerts"][number]>();
  function renderAlerts(): void {
    const list = node("ov-alerts"), alerts = dataset?.alerts ?? [];
    pageRows(node("ov-alert-pages"), "待处理提醒", alerts, visible => reconcile(list, "li", visible, alertNodes,
      (alert, index) => JSON.stringify([alert.key, alert.source?.entity, alert.source?.id, index]),
      element => {
        element.append(el("strong"), doc.createTextNode(" "), el("span", "ov-alert-detail"), el("p", "muted"));
        const trace = el("button", undefined, "查看来源"); trace.type = "button"; trace.dataset.ovAction = "trace";
        const actions = el("p", "ov-actions"); actions.append(trace); element.append(actions);
      },
      (element, alert) => {
        alertForRow.set(element, alert);
        element.dataset.alert = alert.key;
        updateText(element.querySelector("strong")!, alert.label);
        updateText(element.querySelector(".ov-alert-detail")!, alert.detail);
        updateText(element.querySelector("p.muted")!, `建议：${alert.action}`);
        const trace = element.querySelector<HTMLButtonElement>("button[data-ov-action='trace']")!;
        trace.hidden = !alert.source;
        let entryButton = element.querySelector<HTMLButtonElement>("button[data-ov-action='locate']");
        if (!entryButton) { entryButton = locateButton(""); element.querySelector(".ov-actions")!.append(entryButton); }
        let itemButton = element.querySelector<HTMLButtonElement>("button[data-ov-action='item']");
        if (!itemButton && alert.remainderKey) {
          itemButton = el("button", undefined, "逐笔核对"); itemButton.type = "button";
          itemButton.dataset.ovAction = "item"; entryButton.before(itemButton);
        }
        if (itemButton) itemButton.hidden = !alert.remainderKey;
        entryButton.hidden = !!alert.remainderKey && !alert.source;
        const entry = entryFor(`${alert.label}：${alert.detail}`, alert.source, alert.scope ?? NO_SCOPE, categoryFallback(alert.key));
        entryButton.dataset.ovSection = entry.section; updateText(entryButton, `去办理：${ENTRY_SECTIONS[entry.section]}`);
      }), () => { list.scrollTop = 0; availability(); });
    list.hidden = !loaded || alerts.length === 0;
    node("ov-alerts-state").textContent = !loaded ? "尚未读取" : alerts.length ? `${alerts.length} 条待处理提醒（逾期 / 缺价 / 未确认 / 未对账 / 未分配 / 未就绪）` : "当前范围暂无待处理提醒。";
  }
  function sectionFamily(title: string): string {
    if (title === OVERVIEW_COMPLETION_SECTION) return "completion";
    if (title === OVERVIEW_REQUEST_SECTION) return "request";
    if (title === OVERVIEW_DELIVERY_TREND_SECTION || title === OVERVIEW_INVOICE_TREND_SECTION) return "trend";
    return "drilldown";
  }
  function setCell(cell: HTMLElement, value: ReportCell | undefined): void {
    const content = cellText(value);
    if (cell.textContent !== content) cell.textContent = content;
    const number = value !== null && typeof value === "object" ? value.number : undefined;
    if (number !== cell.dataset.number) {
      if (number === undefined) delete cell.dataset.number;
      else cell.dataset.number = number;
    }
    const state = value == null ? "unknown" : content === "" ? "empty" : "value";
    if (state !== cell.dataset.state) cell.dataset.state = state;
  }
  function renderSections(): void {
    const container = node("ov-sections"), sections = dataset?.sections ?? [];
    const rowNodesFor = (title: string) => { let map = sectionRowNodes.get(title); if (!map) { map = new Map(); sectionRowNodes.set(title, map); } return map; };
    reconcile(container, "details", sections, sectionNodes, section => section.title,
      element => {
        const details = element as HTMLDetailsElement;
        details.append(el("summary"), el("div", "page-bar"));
        const wrap = el("div", "table-scroll"); wrap.tabIndex = 0; wrap.setAttribute("role", "region");
        const table = el("table", "report-table"); table.append(el("caption", "sr-only"), el("thead"), el("tbody"), el("tfoot"));
        wrap.append(table); details.append(wrap);
        details.addEventListener("click", event => {
          const target = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-ov-action='trace-row']");
          if (!target || !root.contains(target)) return;
          const section = (dataset?.sections ?? []).find(item => item.title === details.dataset.ovSection);
          const index = Number(target.closest("tr")!.dataset.rowIndex);
          if (section && section.rows[index]) showTrace(`“${section.title}”第 ${index + 1} 行的来源行`, section.rows[index].sources);
        });
      },
      (element, section) => {
        const details = element as HTMLDetailsElement, family = sectionFamily(section.title);
        if (details.dataset.ovFamily !== family) {
          details.dataset.ovFamily = family; details.open = family === "trend"; details.toggleAttribute("data-ov-full", family === "drilldown");
        }
        details.dataset.ovSection = section.title; details.tabIndex = -1;
        details.hidden = section.rows.length === 0;
        details.querySelector("summary")!.textContent = section.title;
        const wrap = details.querySelector<HTMLElement>(".table-scroll")!; wrap.setAttribute("aria-label", section.title);
        const table = details.querySelector("table")!; table.querySelector("caption")!.textContent = section.title;
        const columns = section.columns.join("|") + (section.repeatColumns ? "#" + String(section.repeatColumns) : "");
        if (details.dataset.columns !== columns) {
          details.dataset.columns = columns;
          const head = el("tr");
          for (const column of section.columns) { const th = el("th", undefined, column); th.scope = "col"; head.append(th); }
          const th = el("th", undefined, "来源"); th.scope = "col"; head.append(th);
          table.querySelector("thead")!.replaceChildren(head);
        }
        pageRows(details.querySelector<HTMLElement>(".page-bar")!, section.title, section.rows, (visible, offset) =>
          reconcile(table.querySelector("tbody")!, "tr", visible, rowNodesFor(section.title), (_row, index) => String(index),
          () => {},
          (rowElement, row, index) => {
            rowElement.dataset.rowIndex = String(offset + index);
            while (rowElement.children.length < section.columns.length + 1) rowElement.append(el("td"));
            while (rowElement.children.length > section.columns.length + 1) rowElement.removeChild(rowElement.lastChild!);
            const cells = rowElement.children;
            section.columns.forEach((_column, index) => setCell(cells[index] as HTMLElement, row.cells[index]));
            const actionCell = cells[section.columns.length]!;
            let trace = actionCell.querySelector("button");
            if (!row.sources.length) { trace?.remove(); return; }
            if (!trace) {
              trace = el("button"); trace.type = "button"; trace.dataset.ovAction = "trace-row";
              actionCell.append(trace);
            }
            updateText(trace, `来源（${row.sources.length}）`);
            trace.disabled = !canInspect();
          }), () => { wrap.scrollTop = 0; });
        table.querySelector("tfoot")!.replaceChildren(...(section.totals ?? []).map(total => {
          const footRow = el("tr");
          total.cells.forEach(cell => { const td = el("td"); setCell(td, cell); footRow.append(td); });
          return footRow;
        }));
        for (const title of [...sectionRowNodes.keys()]) if (!sections.some(item => item.title === title)) sectionRowNodes.delete(title);
      });
    renderSectionState();
  }
  function renderSectionState(): void {
    const container = node("ov-sections");
    const tableCount = (dataset?.sections ?? []).filter(section =>
      section.rows.length > 0 && (view !== "dashboard" || sectionFamily(section.title) !== "drilldown")).length;
    container.hidden = !loaded || !tableCount;
    node("ov-sections-state").textContent = !loaded ? "尚未读取" : tableCount
      ? `共 ${tableCount} 张表。点击标题展开，点击行尾的“来源”可查看原始记录和版本。`
      : "当前范围暂无明细或趋势数据。";
  }
  /** 保函替代阶段：金额只是名义参考，不是回款；无论逾期 / 缺日期 / 约定无效都始终标明。 */
  const NOMINAL_NOTE = "名义（保函替代，不产生回款）";
  function stageState(stage: followup.StageFollowup): string {
    const nominal = stage.bankGuarantee || stage.nominal ? `；${NOMINAL_NOTE}` : "";
    if (stage.invalid) return `约定无效：${stage.invalid}${nominal}`;
    if (stage.overdue === true) return `已逾期${nominal}`;
    if (stage.dueDate === null) return `待确认${stage.pendingReason ? "：" + stage.pendingReason : ""}${nominal}`;
    return nominal ? NOMINAL_NOTE : "正常";
  }
  function milestoneText(fact: followup.MilestoneFact): string {
    if (fact.date === null) return "未记录";
    if (fact.missingEvidence) return `${fact.date}（缺依据）`;
    return [fact.pendingReason ?? fact.date, fact.evidence].filter(Boolean).join(" · ");
  }
  function renderTerms(current: ReturnType<typeof scope>): void {
    const container = node("ov-terms-list");
    const inline = current.pkg ? current.packages.filter(row => row.id === current.pkg) : current.packages.length <= TERMS_INLINE_LIMIT ? current.packages : [];
    reconcile(container, "article", inline, termsNodes, row => row.id,
      element => {
        element.className = "ov-package";
        const label = el("label", "ov-terms-label"); label.append(el("span"), doc.createElement("select"));
        const wrap = el("div", "table-scroll"); wrap.tabIndex = 0; wrap.setAttribute("role", "region");
        element.append(el("h4"), label, el("p", "ov-terms-note muted"), wrap, el("dl", "ov-milestones detail"));
        const selectElement = label.querySelector("select")!;
        selectElement.addEventListener("change", () => {
          if (!root.contains(selectElement) || !canInspect()) return;
          const separator = selectElement.value.indexOf(TERMS_SEP), kind = separator > 0 ? selectElement.value.slice(0, separator) : "", termsId = separator > 0 ? selectElement.value.slice(separator + 1) : "";
          if (kind && termsId) terms.set(element.dataset.ovPackage!, { kind: kind as followup.TermsKind, termsId }); else terms.delete(element.dataset.ovPackage!);
          compute();
        });
      },
      (element, row) => {
        const id = row.id, available = followup.availableTerms(rows, id), chosen = terms.get(id) ?? null;
        element.dataset.ovPackage = id;
        element.querySelector("h4")!.textContent = describe(row, "code", "name");
        const label = element.querySelector("label")!, selectElement = label.querySelector("select")!;
        selectElement.dataset.ovTerms = id;
        label.querySelector("span")!.textContent = available.length ? "条款版本（没有默认最新，请明确选择）" : "条款版本（本包件没有可用条款）";
        const previous = chosen ? `${chosen.kind}${TERMS_SEP}${chosen.termsId}` : selectElement.value;
        setOptions(selectElement, available.map(version => [`${version.kind}${TERMS_SEP}${version.id}`,
          `${version.kind === "standard_terms" ? "标准条款" : "特殊条款"} ${version.id} · ${version.currency ?? "币种未知"} · 总比例 ${version.totalRatio ?? "未知"}% · ${version.stageCount} 阶${version.note ? " · " + version.note : ""}`]),
        available.length ? "请选择条款版本（不默认最新）" : "无可用条款版本");
        if (previous && Array.from(selectElement.options).some(option => option.value === previous)) selectElement.value = previous;
        if (chosen && !available.some(version => version.id === chosen.termsId && version.kind === chosen.kind)) terms.delete(id);
        const entry = board?.packages.find(item => item.packageId === id) ?? null;
        element.querySelector(".ov-terms-note")!.textContent = entry?.termsPendingReason ?? (entry?.terms ? `已选 ${entry.terms.kind === "standard_terms" ? "标准条款" : "特殊条款"} ${entry.terms.termsId}` : "未选择条款版本：不推算阶段到期 / 质保。");
        const wrap = element.querySelector<HTMLElement>(".table-scroll")!;
        wrap.setAttribute("aria-label", `${describe(row, "code", "name")} 条款阶段`);
        let table = wrap.querySelector("table");
        if (!table) {
          table = el("table", "report-table ov-stage-table"); table.append(el("caption"), el("thead"), el("tbody"));
          const head = el("tr"); for (const column of ["阶段", "比例 %", "触发", "期限（天）", "到期日", "金额", "状态"]) { const th = el("th", undefined, column); th.scope = "col"; head.append(th); }
          table.querySelector("thead")!.append(head); wrap.append(table);
        }
        table.querySelector("caption")!.textContent = chosen ? `条款阶段（${chosen.kind === "standard_terms" ? "标准条款" : "特殊条款"} ${chosen.termsId}）` : "条款阶段：尚未选择条款版本";
        const body = table.querySelector("tbody")!;
        const stages = entry?.stages ?? [];
        body.replaceChildren(...stages.map(stage => {
          const nominal = stage.bankGuarantee || stage.nominal;
          const tr = el("tr"); tr.dataset.stage = stage.stageId; tr.dataset.state = stageState(stage); tr.dataset.nominal = String(nominal);
          const cells = [stage.label, dash(stage.ratioPercent), stage.triggerLabel + (stage.triggerNote ? "（" + stage.triggerNote + "）" : ""), dash(stage.dueDays), dash(stage.dueDate), dash(stage.amount) + (nominal ? "（名义，不计回款）" : ""), stageState(stage)];
          cells.forEach((content, index) => { const td = el("td", undefined, content); if (index === 1 || index === 3 || index === 5) td.dataset.number = content; tr.append(td); });
          return tr;
        }));
        if (!stages.length) { const tr = el("tr"); const td = el("td", "muted", chosen ? "所选条款没有阶段行" : "请先明确选择条款版本"); tr.append(td); body.append(tr); }
        const milestones = entry?.milestones ?? null;
        const facts: [string, string][] = milestones ? [
          ["签订", [milestones.signing.date, milestones.signing.pendingReason ??
            (milestones.signing.boundDate ? `绑定日期 ${milestones.signing.boundDate}` : null)].filter(Boolean).join(" · ")],
          ["验收", milestoneText(milestones.acceptance)],
          ["审计", milestoneText(milestones.audit)],
          ["约定起算", milestoneText(milestones.explicitStart)],
          ["真实交付", milestones.delivery.date ? `${milestones.delivery.date}（${milestones.delivery.documents.length} 张已确认交付单）${milestones.delivery.mismatch ? " · 记录副本不一致" : ""}`
            : `${milestones.delivery.pendingReason ?? "未记录"}${milestones.delivery.recordedDate ? "（记录副本 " + milestones.delivery.recordedDate + " 不可用作事实）" : ""}`],
          ["质保起算", dash(entry?.warranty?.startDate ?? null)],
          ["质保到期", entry?.warrantyInvalid ? "约定无效：" + entry.warrantyInvalid : entry?.warranty ? entry.warranty.dueDate ?? "待确认：" + (entry.warranty.pendingReason ?? "缺起算事实") : "未选择条款版本"],
        ] : [];
        const dl = element.querySelector("dl")!, fragment = doc.createDocumentFragment();
        for (const [term, content] of facts) fragment.append(el("dt", undefined, term), el("dd", undefined, content));
        dl.replaceChildren(fragment);
      });
    container.hidden = !loaded;
    node("ov-terms-state").textContent = !loaded ? "尚未读取" : inline.length
      ? `${inline.length} 个包件；阶段到期 / 质保只在明确选择条款版本后推算`
      : current.packages.length ? `范围内有 ${current.packages.length} 个包件，超过内联上限 ${TERMS_INLINE_LIMIT}；请用项目 / 合同 / 包件筛选收窄后选择条款版本` : "范围内没有包件";
  }
  let workbenchBoard: followup.FollowupBoard | null = null;
  let workbenchCases: CaseWorkItem[] = [];
  let caseById = new Map<string, CaseWorkItem>();
  let casePageIndex = 0;
  let caseScopeKey = "";
  let activeCaseId: string | null = null;
  let caseDetailOrigin: HTMLElement | null = null;
  const followupSnapshotIsCurrent = () => canInspect() && authority.model === cachedModel && authority.model?.status === "completed";
  const followupIsPending = () => authority.pending !== null || authority.pendingUnknown;
  const canUseFollowup = () => followupSnapshotIsCurrent() && !busy && !followupIsPending();
  function workbench(): readonly CaseWorkItem[] {
    if (workbenchBoard === board) return workbenchCases;
    workbenchBoard = board;
    workbenchCases = board ? caseWorkItems(board, rows).sort(compareCases) : [];
    caseById = new Map(workbenchCases.map(item => [item.item.id, item]));
    return workbenchCases;
  }
  function followupButton(action: string, label: string): HTMLButtonElement {
    const control = el("button", undefined, label);
    control.type = "button";
    control.dataset.ovAction = action;
    return control;
  }
  function traceReference(label: string, ref: followup.CaseReference): void {
    const matches = records(ref.entity).filter(row => row.id === ref.id);
    if (matches.length !== 1) { status(`${label}无法定位：${entityLabel(ref.entity)} ${ref.id}。请刷新数据。`, true); return; }
    showTrace(label, [{ entity: ref.entity, id: ref.id, digest: matches[0]!.digest }]);
  }
  function renderIssues(current: ReturnType<typeof scope>): void {
    workbench();
    const list = node("ov-issue-list");
    const issues = (board?.issues ?? []).filter(issue => issueInScope(current, issue.projectId, issue.packageId, issue.source))
      .slice().sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.caseKey.localeCompare(b.caseKey));
    pageRows(node("ov-issue-pages"), "自动提醒", issues, visible => reconcile(list, "li", visible, issueNodes, issue => issue.caseKey,
      element => {
        element.append(el("strong"), doc.createTextNode(" "), el("span", "ov-issue-detail"), el("p", "muted ov-issue-meta"));
        const actions = el("p", "ov-actions");
        for (const [action, label] of [["followup", "跟进此提醒"], ["case", "查看原案件"], ["locate", ""], ["source", "查看来源"]] as const)
          actions.append(followupButton(action, label));
        element.append(actions);
      },
      (element, issue) => {
        const association = matchCaseToIssue(issue, board!, caseById);
        const followed = association.item !== null;
        element.dataset.caseKey = issue.caseKey; element.dataset.severity = issue.severity; element.dataset.followed = followed ? "true" : "false";
        updateText(element.querySelector("strong")!, issue.title);
        updateText(element.querySelector(".ov-issue-detail")!, issue.detail);
        updateText(element.querySelector(".ov-issue-meta")!, `${followup.FOLLOWUP_CATEGORY_LABELS[issue.category]} · ${followup.FOLLOWUP_SEVERITY_LABELS[issue.severity]} · 到期 ${issue.dueDate ?? "未知"} · 来源 ${entityLabel(issue.source.entity)} ${issue.source.id}`
          + (association.problem ? ` · ${association.problem}，待核验。请到原项目核对案件范围与记录。`
            : followed ? ` · 已跟进（${association.item?.item.values.statusLabel ?? "状态待核验"}）` : " · 尚未跟进"));
        const follow = element.querySelector<HTMLButtonElement>("[data-ov-action='followup']")!;
        follow.hidden = followed || !!association.problem; follow.disabled = follow.hidden;
        element.querySelector<HTMLButtonElement>("[data-ov-action='case']")!.hidden = !followed;
        element.querySelector<HTMLButtonElement>("[data-ov-action='source']")!.hidden = !!association.problem;
        const entry = issueEntry(issue), entryButton = element.querySelector<HTMLButtonElement>("[data-ov-action='locate']")!;
        entryButton.dataset.ovSection = entry.section; updateText(entryButton, `去办理：${ENTRY_SECTIONS[entry.section]}`);
        entryButton.hidden = !!association.problem;
      }), () => { list.scrollTop = 0; availability(); });
    list.hidden = issues.length === 0;
    node("ov-issues-state").textContent = !loaded ? "尚未读取" : issues.length ? `${issues.length} 条自动提醒（阻断 → 警告 → 提示），阶段到期 / 待确认按截至日 ${board?.today ?? "—"} 判定；每条提醒只能跟进一次。` : `截至日 ${board?.today ?? "—"} 范围内暂无自动提醒。`;
  }

  const scopeLabel = (entity: string, id: string | null, empty: string) =>
    caseScopeLabel(records(entity).find(row => row.id === id), id, empty);
  function caseOwnership(workItem: CaseWorkItem): string {
    const { projectId, packageId } = workItem.item.values;
    const original = scopeLabel("projects", projectId, "未保存");
    if (packageId === null) return `原项目 ${original}`;
    const pkg = scopeLabel("packages", packageId, "未分配");
    const current = scopeLabel("projects", workItem.currentProjectId, "待核验");
    return `包件 ${pkg} · 原项目 ${original} · 包件当前项目 ${current}${workItem.ownershipProblem ? ` · ${workItem.ownershipProblem}` : ""}`;
  }
  function caseDueText({ item, due }: CaseWorkItem): string {
    if (due === "closed" || due === "unverified") return item.values.dueDate ?? "未填";
    return [item.values.dueDate, CASE_DUE_LABELS[due]].filter(Boolean).join(" · ");
  }
  function referenceText(ref: followup.CaseReference): string {
    return `${entityLabel(ref.entity)} ${ref.id}`;
  }
  function exactResultSection(workItem: CaseWorkItem): OverviewEntry["section"] | null {
    const { values } = workItem.item, ref = values.result;
    if (!ref) return null;
    return ref.entity === "delivery_documents" ? "delivery"
      : ref.entity === "invoice_requests" || ref.entity === "actual_invoices" ? "invoicing"
      : EDITABLE_ENTITIES.some(entity => entity === ref.entity) ? "projects" : null;
  }
  function exactResultEntry(workItem: CaseWorkItem): OverviewEntry | null {
    const { values } = workItem.item, ref = values.result;
    const section = exactResultSection(workItem);
    if (section === null || ref === null) return null;
    const expectedResult = records(ref.entity).find(row => row.id === ref.id);
    if (!expectedResult) return null;
    return { section, reason: `纠偏结果：${referenceText(ref)}`, entity: ref.entity, recordId: ref.id,
      projectId: values.projectId ?? workItem.currentProjectId, packageId: values.packageId, expectedResult };
  }
  function caseOutcome(workItem: CaseWorkItem): string {
    const { resultProblem } = workItem;
    const { result, outcome, closedDate, status } = workItem.item.values;
    const problem = resultProblem ?? workItem.ownershipProblem ?? workItem.keyProblem;
    const parts = [outcome ?? (status === "closed" ? "关闭反馈待补" : ""), closedDate ? `关闭于 ${closedDate}` : ""];
    if (result) parts.push(`纠偏结果 ${referenceText(result)}${problem ? ` · 待核验（${problem}）`
      : exactResultSection(workItem) ? "" : " · 可查看记录，办理页无法精确定位"}`);
    else if (resultProblem) parts.push(resultProblem);
    return parts.filter(Boolean).join(" · ") || "—";
  }

  function clearCaseFilters(): void {
    for (const id of CASE_FILTERS) select(id).value = "";
  }
  function showCaseJump(message: string): void {
    const notice = node("ov-case-jump");
    notice.textContent = message;
    notice.hidden = !message;
  }
  function changeCaseFilters(): void {
    casePageIndex = 0; activeCaseId = null; showCaseJump("");
    renderCases(scope()); availability();
  }

  const CASE_ACTIONS = [["progress", "更新进度"], ["close", "关闭"], ["locate", ""], ["source", "查看来源"],
    ["result", "定位纠偏结果"], ["result-record", "查看纠偏记录"]] as const;
  const CASE_COLUMNS = ["标题", "类别", "严重度", "状态", "责任人", "办理期限", "来源", "处理结果"] as const;
  function updateCaseActions(container: HTMLElement, workItem: CaseWorkItem): void {
    const { item, ownershipProblem, keyProblem } = workItem;
    const { values } = item;
    const uncertain = !!(ownershipProblem || keyProblem);
    const open = values.status === "open" || values.status === "in_progress";
    const sourceAvailable = !uncertain && values.source !== null && item.sourceReachable === true && !item.sourceProblem;
    const resultAvailable = !uncertain && values.result !== null && item.resultReachable === true && !workItem.resultProblem;
    const entry = caseEntry(item);
    const controls = (action: string) => container.querySelector<HTMLButtonElement>(`[data-ov-action="${action}"]`)!;
    controls("progress").hidden = controls("close").hidden = uncertain || !open;
    controls("source").hidden = controls("locate").hidden = !sourceAvailable;
    controls("locate").dataset.ovSection = entry.section;
    updateText(controls("locate"), `去办理：${ENTRY_SECTIONS[entry.section]}`);
    controls("result").hidden = !resultAvailable || exactResultSection(workItem) === null;
    controls("result-record").hidden = !resultAvailable;
  }
  function renderCaseDetail(workItem: CaseWorkItem | null): void {
    const detail = node("ov-case-detail"), facts = node("ov-case-detail-facts"), actions = node("ov-case-detail-actions");
    detail.hidden = workItem === null;
    if (!workItem) {
      caseDetailOrigin = null;
      node("ov-case-detail-title").textContent = "";
      delete detail.dataset.case; facts.replaceChildren(); actions.replaceChildren();
      return;
    }
    const { item, ownershipProblem, keyProblem } = workItem, { values } = item;
    detail.dataset.case = item.id;
    updateText(node("ov-case-detail-title"), values.title ?? "未填写案件标题");
    const currentIssue = board?.issues.find(issue => issue.caseKey === values.caseKey && matchCaseToIssue(issue, board!, caseById).item?.item.id === item.id);
    const reason = [values.categoryLabel, currentIssue?.detail].filter(Boolean).join(" · ") || "类别待核验";
    const problems = [...new Set([ownershipProblem, keyProblem, ...item.issues].filter(Boolean))].join("；");
    const content = [
      ["案件", values.caseKey ? `${item.id} · ${values.caseKey}` : item.id],
      ["当前状态", `${values.statusLabel ?? "状态待核验"} · ${values.severityLabel ?? "严重度待核验"}`],
      ["责任人", values.assignee ?? "未分配"],
      ["办理期限", caseDueText(workItem) + `（参考日 ${board?.today ?? "—"}）`],
      ["开案日期", values.openedDate ?? "待补"],
      ["归属", caseOwnership(workItem)],
      ["原因", reason],
      ["触发来源", values.source ? referenceText(values.source) : "无来源记录"],
      ["办理反馈", caseOutcome(workItem)],
    ];
    if (problems) content.push(["待核验", problems]);
    facts.replaceChildren(...content.flatMap(([label, value]) => [el("dt", undefined, label), el("dd", undefined, value)]));
    if (!actions.childElementCount) actions.append(...CASE_ACTIONS.map(([action, label]) => followupButton(action, label)));
    updateCaseActions(actions, workItem);
  }
  function focusCase(workItem: CaseWorkItem, origin: HTMLElement): void {
    activeCaseId = workItem.item.id; caseDetailOrigin = origin;
    renderCaseDetail(workItem);
    availability();
    const detail = node("ov-case-detail");
    detail.focus();
    detail.scrollIntoView?.({ block: "start" });
  }
  function revealOriginalCase(workItem: CaseWorkItem, origin: HTMLElement): void {
    const current = scope();
    if (!caseMatchesScope(workItem, current, rows)) {
      status("原案件不在当前项目、合同或包件范围。请调整上方业务范围后核对。", true);
      return;
    }
    const filtered = !caseMatchesFilters(workItem);
    const previousPage = casePageIndex;
    if (filtered) clearCaseFilters();
    renderCases(current, workItem.item.id);
    const page = previousPage !== casePageIndex ? `已切换案件列表页（当前从第 ${casePageIndex + 1} 条开始）。` : "";
    showCaseJump(`${filtered ? "已清除责任人、期限和状态的案件筛选。" : ""}${page}已定位原案件 ${workItem.item.id}，当前业务范围保留。`);
    focusCase(workItem, origin);
  }
  function caseMatchesFilters(workItem: CaseWorkItem): boolean {
    const { values } = workItem.item;
    const assignee = value("ov-case-assignee"), due = value("ov-case-due"), status = value("ov-case-status");
    return (!assignee || assignee === assigneeFilter(values.assignee)) && (!due || due === workItem.due)
      && (!status || status === (values.status ?? "unknown"));
  }
  function renderCases(current: ReturnType<typeof scope>, targetId?: string): void {
    const scoped = workbench().filter(item => caseMatchesScope(item, current, rows));
    const scopeKey = JSON.stringify([current.project, current.agreement, current.pkg, board?.today]);
    if (scopeKey !== caseScopeKey) {
      caseScopeKey = scopeKey; casePageIndex = 0; activeCaseId = null; showCaseJump("");
    }
    const assignees = [...new Set(scoped.map(({ item }) => item.values.assignee).filter((name): name is string => name !== null))]
      .sort((a, b) => a.localeCompare(b, "zh-CN")).map((name): Choice => [assigneeFilter(name), name]);
    const selected = value("ov-case-assignee");
    if (selected.startsWith("person:") && !assignees.some(([id]) => id === selected)) assignees.push([selected, `${selected.slice(7)}（当前范围无案件）`]);
    setOptions(select("ov-case-assignee"), [["unassigned", "未分配"], ...assignees], "全部责任人");
    const cases = scoped.filter(caseMatchesFilters);
    const counts = { open: 0, closed: 0, unknown: 0, overdue: 0, today: 0, missing: 0, invalid: 0, ownership: 0, keys: 0 };
    for (const workItem of scoped) {
      const state = workItem.item.values.status;
      if (state === "closed") counts.closed += 1;
      else {
        if (state === null) counts.unknown += 1;
        else counts.open += 1;
        if (workItem.due === "missing" || workItem.due === "invalid") counts[workItem.due] += 1;
        else if (workItem.due === "overdue" || workItem.due === "today") counts[workItem.due] += 1;
      }
      if (workItem.ownershipProblem) counts.ownership += 1;
      if (workItem.keyProblem) counts.keys += 1;
    }
    const project = scopeLabel("projects", current.project || null, "全部项目");
    const agreement = scopeLabel("agreements", current.agreement || null, "全部合同");
    const pkg = scopeLabel("packages", current.pkg || null, "全部包件");
    updateText(node("ov-case-scope"), board ? `${project} · ${agreement} · ${pkg} · 参考日 ${board.today}。期限按参考日比较，当前状态取本次读取。期间和物料筛选不限制案件。` : "");
    updateText(node("ov-cases-state"), loaded
      ? `业务范围共 ${scoped.length} 案 · 未结 ${counts.open} · 逾期 ${counts.overdue} · 当天到期 ${counts.today} · 待补期限 ${counts.missing} · 已关闭 ${counts.closed}`
        + (counts.invalid ? ` · 期限无效 ${counts.invalid}` : "") + (counts.unknown ? ` · 状态待核验 ${counts.unknown}` : "")
        + (counts.ownership ? ` · 归属待核验 ${counts.ownership}` : "") + (counts.keys ? ` · 案件键待核验 ${counts.keys}` : "")
      : "尚未读取");
    updateText(node("ov-case-filter-state"), !loaded ? "" : scoped.length === 0 ? "当前业务范围暂无跟进案件。"
      : cases.length === 0 ? "没有案件符合已选条件，可清除案件筛选。" : `案件筛选命中 ${cases.length} / ${scoped.length} 案。`);
    const targetIndex = targetId ? cases.findIndex(item => item.item.id === targetId) : -1;
    const initialIndex = targetIndex >= 0 ? targetIndex : casePageIndex < cases.length ? casePageIndex : 0;
    const body = node("ov-case-list");
    const table = node("ov-case-table");
    pageRows(node("ov-case-pages"), "跟进案件", cases, (visible, offset) => {
      casePageIndex = offset;
      if (!visible.some(item => item.item.id === activeCaseId)) activeCaseId = null;
      reconcile(body, "tr", visible, caseNodes, ({ item }) => item.id,
        element => {
          for (const label of CASE_COLUMNS) {
            const cell = el("td"); cell.dataset.label = label; element.append(cell);
          }
          const title = followupButton("case", "");
          title.className = "ov-case-title";
          element.children[0]!.append(title);
          const actionCell = el("td"), actions = el("div", "ov-actions");
          actionCell.dataset.label = "操作";
          actions.append(...CASE_ACTIONS.map(([action, label]) => followupButton(action, label)));
          actionCell.append(actions); element.append(actionCell);
        },
        (element, workItem) => {
          const { item, ownershipProblem, keyProblem } = workItem, { values } = item;
          const cells = element.children;
          element.dataset.case = item.id; element.dataset.status = values.status ?? "unknown";
          element.dataset.due = workItem.due; element.dataset.unverified = String(!!(ownershipProblem || keyProblem));
          const title = values.title ?? "未填写案件标题";
          updateText(cells[0]!.firstElementChild!, title);
          cells[0]!.firstElementChild!.setAttribute("aria-label", `查看案件 ${title}（${item.id}）`);
          const integrity = [values.statusLabel ?? "状态待核验", ownershipProblem || keyProblem ? caseOwnership(workItem) : "", keyProblem].filter(Boolean).join(" · ");
          const source = [values.source ? referenceText(values.source) : "无来源记录", item.sourceProblem].filter(Boolean).join(" · ");
          const contents = [values.categoryLabel ?? "类别待核验", values.severityLabel ?? "严重度待核验",
            integrity, values.assignee ?? "未分配", caseDueText(workItem), source, caseOutcome(workItem)];
          contents.forEach((content, index) => updateText(cells[index + 1]!, content));
          updateCaseActions(cells[8] as HTMLElement, workItem);
        });
      renderCaseDetail(activeCaseId ? caseById.get(activeCaseId) ?? null : null);
    }, () => { table.parentElement!.scrollTop = 0; showCaseJump(""); availability(); }, { initialIndex });
    table.hidden = cases.length === 0;
  }

  node("ov-issue-list").addEventListener("click", event => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-ov-action]");
    if (!target || target.disabled || target.hidden || !canUseFollowup() || !board) return;
    const issue = board.issues.find(item => item.caseKey === (target.closest("li") as HTMLElement | null)?.dataset.caseKey);
    if (!issue) return;
    const association = matchCaseToIssue(issue, board, caseById);
    if (association.problem) return;
    if (target.dataset.ovAction === "followup" && !association.item) openEditor("followup", issue, target);
    else if (target.dataset.ovAction === "case" && association.item) revealOriginalCase(association.item, target);
    else if (target.dataset.ovAction === "locate") requestLocate(association.item ? sourceEntry(issueEntry(issue), issue.source) : issueEntry(issue), target);
    else if (target.dataset.ovAction === "source") traceReference(`提醒“${issue.title}”的来源行`, issue.source);
  });

  function handleCaseAction(event: MouseEvent): void {
    const control = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-ov-action]");
    if (!control || control.disabled || control.hidden || !canUseFollowup()) return;
    const id = control.closest<HTMLElement>("[data-case]")?.dataset.case;
    const workItem = id ? caseById.get(id) : null;
    if (!workItem || !caseMatchesScope(workItem, scope(), rows) || !caseMatchesFilters(workItem)) return;
    const { item, ownershipProblem, keyProblem } = workItem;
    const { values } = item;
    const action = control.dataset.ovAction;
    if (action === "case") { showCaseJump(""); focusCase(workItem, control); return; }
    if (ownershipProblem || keyProblem) return;
    if (action === "progress" || action === "close") {
      if (values.status === "open" || values.status === "in_progress") openEditor(action, item, control);
    } else if ((action === "source" || action === "locate") && values.source && item.sourceReachable && !item.sourceProblem) {
      if (action === "locate") requestLocate(sourceEntry({ ...caseEntry(item), projectId: values.projectId ?? workItem.currentProjectId }, values.source), control);
      else traceReference(`案件“${values.title ?? item.id}”的来源行`, values.source);
    } else if (values.result && item.resultReachable && !workItem.resultProblem) {
      if (action === "result-record") traceReference(`案件“${values.title ?? item.id}”的纠偏记录`, values.result);
      else if (action === "result") {
        const entry = exactResultEntry(workItem);
        if (entry) requestLocate(entry, control);
      }
    }
  }
  node("ov-case-list").addEventListener("click", handleCaseAction);
  node("ov-case-detail").addEventListener("click", handleCaseAction);
  button("ov-case-detail-back").onclick = () => {
    const origin = caseDetailOrigin;
    activeCaseId = null;
    renderCaseDetail(null);
    showCaseJump("");
    if (origin?.isConnected) origin.focus(); else node("ov-cases-heading").focus();
  };

  // ── AC3：定位可办理业务入口。面板只发出“去哪页、定位哪条记录”，由根（app.ts switchSection + 各页面选择控件）切换 ──
  const ENTRY_SECTIONS: Readonly<Record<OverviewEntry["section"], string>> = { planning: "物料计划", delivery: "交付", invoicing: "开票", projects: "项目与合同", reports: "报表与模板" };
  const ENTRY_ENTITIES: Readonly<Record<Exclude<OverviewEntry["section"], "reports">, readonly string[]>> = {
    // 物料计划页管理：交付 / 开票计划（开票计划也在计划页编制）、商业义务 / 例外、列批次、额度方案与额度项、包件物料与价格版本
    planning: ["delivery_series", "delivery_plan_versions", "delivery_plan_logical_items", "delivery_plan_items",
      "invoice_series", "invoice_plan_versions", "invoice_plan_logical_items", "invoice_plan_items",
      "obligations", "obligation_exceptions", "column_batches", "quota_schemes", "quota_items", "batch_quota_uses", "package_materials"],
    delivery: ["delivery_documents", "delivery_lines", "delivery_sources"],
    invoicing: ["invoice_requests", "invoice_request_lines", "invoice_request_sources", "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments"],
    projects: ["projects", "price_versions", "agreements", "package_agreement_bindings", "packages", "materials", "standard_terms", "special_terms", "standard_stages", "special_stages"],
  };
  function entryFor(reason: string, source: { readonly entity: string; readonly id: string } | null, scope: { readonly projectId: string | null; readonly packageId: string | null },
    fallback: OverviewEntry["section"] = "projects"): OverviewEntry {
    const entity = source?.entity ?? null;
    let section = fallback;
    for (const candidate of ["planning", "delivery", "invoicing", "projects"] as const) if (entity !== null && ENTRY_ENTITIES[candidate].includes(entity)) { section = candidate; break; }
    return { section, reason, entity, recordId: source?.id ?? null, projectId: scope.projectId, packageId: scope.packageId };
  }
  const categoryFallback = (category: string | null): OverviewEntry["section"] => {
    if (category === "price_missing" || category === "delivery_mismatch" || category === "missingPrice" || category === "overdue") return "delivery";
    if (category === "verification_pending" || category === "allocation_pending" || category === "unreconciled" || category === "unassigned") return "invoicing";
    if (category === "unconfirmed") return "planning";
    return "projects";
  };
  function sourceEntry(entry: OverviewEntry, source: followup.CaseReference): OverviewEntry {
    return { ...entry, caseSource: followup.isUnassignedSource(rows, source) ? "unassignedSource" : "source" };
  }
  function requestLocate(entry: OverviewEntry, origin: HTMLElement | null): void {
    if (!canInspect()) return;
    const label = ENTRY_SECTIONS[entry.section];
    if (!locateCallback) { status(`未接入页面定位回调（locate）：请手动切换到「${label}」处理：${entry.reason}`); return; }
    status(`已请求定位到「${label}」：${entry.reason}`);
    locateCallback(entry, origin);
  }
  function locateButton(label: string): HTMLButtonElement {
    const element = el("button", undefined, label); element.type = "button"; element.dataset.ovAction = "locate"; return element;
  }
  const issueEntry = (issue: followup.FollowupIssue): OverviewEntry => entryFor(issue.title, issue.source, { projectId: issue.projectId, packageId: issue.packageId }, categoryFallback(issue.category));
  const caseEntry = (item: followup.FollowupCase): OverviewEntry => entryFor(item.values.title ?? item.id, item.values.source, { projectId: item.values.projectId, packageId: item.values.packageId }, categoryFallback(item.values.category));

  // ── 案件编辑器：跟进提醒 / 人工异常（真实分类 + 可选真实来源）/ 更新进度 / 关闭 ──────────────────
  const need = (id: string, label: string): string => { const trimmed = text(value(id)); if (trimmed === null) throw new InvalidField(input(id), `请填写${label}`); return trimmed; };
  const needDate = (id: string, label: string): string => { try { return calendarDate(need(id, label)); } catch { throw new InvalidField(input(id), `${label}须为有效日历日（YYYY-MM-DD）`); } };
  const optionalDate = (id: string, label: string): string | null => (value(id) ? needDate(id, label) : null);
  const sourceRecords = (entity: string): readonly AuthorityRow[] => records(entity);
  function resetEditor(): void {
    editorInputs.reset();
    editor = null;
    for (const id of EDITOR_INPUTS) { input(id).value = ""; input(id).removeAttribute("aria-invalid"); }
    node("ov-editor").hidden = true; delete node("ov-editor").dataset.mode;
    node("ov-editor-title").textContent = "";
    mark("editor", false); availability();
  }
  function ensureChoice(target: HTMLSelectElement, id: string, label: string): void {
    if (!id || Array.from(target.options).some(option => option.value === id)) return;
    const option = doc.createElement("option"); option.value = id; option.textContent = label; target.append(option);
  }
  function fillSourceRecords(): void {
    const entity = value("ov-edit-source-entity");
    setOptions(select("ov-edit-source"), entity ? sourceRecords(entity).map(row => [row.id, describe(row, "code", "name", "document_no", "request_no", "invoice_no", "number")]) : [], entity ? "请选择来源记录" : "请先选择来源实体");
  }
  function fillResultRecords(): void {
    const entity = value("ov-edit-result-entity"), current = editor?.result ?? null;
    setOptions(select("ov-edit-result"), entity ? sourceRecords(entity).map(row => [row.id, describe(row, "code", "name", "document_no", "request_no", "invoice_no", "number")]) : [], entity ? "请选择纠偏结果记录" : "无（不登记纠偏结果）");
    if (current && current.entity === entity) select("ov-edit-result").value = current.id;
  }
  /** 选了来源记录：按来源归属预填项目 / 包件（来源是单据级时留给领域校验并提示）。 */
  function applySourceScope(): void {
    const entity = value("ov-edit-source-entity"), id = value("ov-edit-source");
    if (!entity || !id) return;
    try {
      const scopeOfSource = followup.followupScope(rows, { entity: entity as followup.FollowupSourceEntity, id });
      if (scopeOfSource.kind === "row") {
        const project = scopeOfSource.projectId, pkg = scopeOfSource.packageId;
        if (project) { ensureChoice(select("ov-edit-project"), project, describe(records("projects").find(row => row.id === project) ?? { id: project, digest: "", values: {} }, "code", "name")); select("ov-edit-project").value = project; }
        if (pkg) { ensureChoice(select("ov-edit-package"), pkg, describe(records("packages").find(row => row.id === pkg) ?? { id: pkg, digest: "", values: {} }, "code", "name")); select("ov-edit-package").value = pkg; }
        status("已按来源记录归属预填项目 / 包件。");
      } else if (scopeOfSource.kind === "unverifiable") status(`来源归属无法核验：${scopeOfSource.reason}`, true);
      else status("来源为合同 / 单据级记录：请确认案件项目 / 包件与其一致，保存时会校验。");
    } catch (error) { status(message(error) + " " + nextStep(error), true); }
  }
  function sameFollowupIssue(a: followup.FollowupIssue, b: followup.FollowupIssue): boolean {
    return a.caseKey === b.caseKey && a.category === b.category && a.projectId === b.projectId && a.packageId === b.packageId
      && a.source.entity === b.source.entity && a.source.id === b.source.id && a.dueDate === b.dueDate
      && a.title === b.title && a.detail === b.detail && a.severity === b.severity;
  }
  function openEditor(mode: Editor["mode"], payload: followup.FollowupIssue | followup.FollowupCase | null, origin: HTMLElement | null): void {
    if (drafts.has("editor") && origin) {
      const openedBoard = board;
      confirmDiscard(async () => {
        if (!canUseFollowup() || board !== openedBoard || !origin.isConnected) {
          status("案件范围或来源已变化。草稿已保留，请重新选择要办理的案件。", true);
          return false;
        }
        resetEditor();
        openEditor(mode, payload, origin);
        return true;
      }, origin);
      return;
    }
    editorInputs.reset();
    for (const id of EDITOR_INPUTS) { input(id).value = ""; input(id).removeAttribute("aria-invalid"); }
    const issue = payload && !("values" in payload) ? payload : null;
    const item = payload && "values" in payload ? payload : null;
    editor = { mode, issue, caseId: item?.id ?? null, caseKey: issue?.caseKey ?? item?.values.caseKey ?? (mode === "manual" ? "manual:" + crypto.randomUUID() : ""),
      caseDigest: item ? records("followup_cases").find(row => row.id === item.id)?.digest ?? null : null,
      result: item?.values.result ?? null,
      note: issue ? `跟进提醒：${issue.title}（案件键 ${issue.caseKey}；只写案件行，不改来源）`
        : item ? `案件 ${item.id} · ${item.values.statusLabel ?? ""}；来源身份在跟进中 / 已关闭后冻结`
        : "人工异常：分类、来源实体 + 来源记录、责任人、办理责任期限均为必填；选择来源记录后按来源归属预填项目 / 包件（可改，保存时校验一致性）。" };
    const form = node("ov-editor"), visible = EDITOR_FIELDS[mode];
    form.hidden = false; form.dataset.mode = mode;
    for (const label of form.querySelectorAll<HTMLElement>("label[data-ov-field]")) label.hidden = !visible.includes(label.dataset.ovField ?? "");
    node("ov-editor-title").textContent = EDITOR_TITLES[mode];
    setOptions(select("ov-edit-category"), followup.FOLLOWUP_MANUAL_CATEGORIES.map(category => [category, followup.FOLLOWUP_CATEGORY_LABELS[category]]), "请选择分类");
    setOptions(select("ov-edit-severity"), followup.FOLLOWUP_SEVERITIES.map(severity => [severity, followup.FOLLOWUP_SEVERITY_LABELS[severity]]), "");
    editorInputs.prefillChoice("ov-edit-severity", issue?.severity ?? item?.values.severity ?? "warning");
    node("ov-edit-transition").textContent = item ? progressTransition(item.values.status) : "";
    setOptions(select("ov-edit-project"), records("projects").map(row => [row.id, describe(row, "code", "name")]), "请选择项目（可选）");
    setOptions(select("ov-edit-package"), records("packages").map(row => [row.id, describe(row, "code", "name")]), "请选择包件（可选）");
    setOptions(select("ov-edit-source-entity"), followup.FOLLOWUP_SOURCE_ENTITIES.filter(entity => sourceRecords(entity).length > 0).map(entity => [entity, entityLabel(entity)]), "请选择来源实体");
    setOptions(select("ov-edit-result-entity"), followup.FOLLOWUP_SOURCE_ENTITIES.filter(entity => sourceRecords(entity).length > 0).map(entity => [entity, entityLabel(entity)]), "无（不登记纠偏结果）");
    const current = scope(), setWith = (id: string, id2: string, label: string) => { ensureChoice(select(id), id2, label); select(id).value = id2; };
    if (mode === "manual") { select("ov-edit-project").value = current.project; select("ov-edit-package").value = current.pkg; input("ov-edit-opened").value = today(); }
    if (item) {
      setWith("ov-edit-project", item.values.projectId ?? "", item.values.projectId ?? "");
      setWith("ov-edit-package", item.values.packageId ?? "", item.values.packageId ?? "");
      input("ov-edit-title").value = item.values.title ?? ""; input("ov-edit-assignee").value = item.values.assignee ?? ""; input("ov-edit-due").value = item.values.dueDate ?? "";
      if (item.values.source) { select("ov-edit-source-entity").value = item.values.source.entity; fillSourceRecords(); select("ov-edit-source").value = item.values.source.id; }
      if (mode === "close") { input("ov-edit-closed").value = today(); select("ov-edit-result-entity").value = item.values.result?.entity ?? ""; fillResultRecords(); }
    }
    if (issue) { input("ov-edit-opened").value = today(); input("ov-edit-due").value = issue.dueDate ?? ""; }
    fillSourceRecords();
    mark("editor", false); availability();
    const first = form.querySelector<HTMLElement>(`label[data-ov-field="${visible[0]}"] input, label[data-ov-field="${visible[0]}"] select`);
    first?.focus();
    form.scrollIntoView?.({ block: "start" });
  }
  async function refreshAfterSave(kind: "editor" | "milestone", write: followup.FollowupWrite, applied: TransactionApplied): Promise<void> {
    let warning = "";
    try { followup.appliedFollowupSelection(write, applied); }
    catch (error) { warning = message(error); }
    const affectedCollections = new Set([...applied.receipt.rows.map(row => row.tableId), ...Object.keys(applied.receipt.revisions)]);
    appliedRefresh = { message: kind === "editor" ? "案件已保存。" : "包件里程碑已保存。", affectedCollections, warning };
    stale = true; refreshFailed = true;
    if (kind === "editor") resetEditor(); else resetMilestone();
    await load();
  }
  async function saveEditor(): Promise<void> {
    const current = editor;
    if (!current || !followupSnapshotIsCurrent() || followupIsPending()) return;
    for (const id of EDITOR_INPUTS) input(id).removeAttribute("aria-invalid");
    try {
      if (current.caseId && (!current.caseDigest || records("followup_cases").find(row => row.id === current.caseId)?.digest !== current.caseDigest)) {
        status("案件已变化或被移除。输入已保留，请先记录修改，再放弃编辑并重新打开案件。", true);
        return;
      }
      const currentCase = current.caseId ? caseById.get(current.caseId) : null;
      if (currentCase?.ownershipProblem || currentCase?.keyProblem) {
        status("案件归属或案件键待核验。输入已保留，请核对当前案件后再试。", true);
        return;
      }
      const assignee = text(value("ov-edit-assignee")), dueDate = optionalDate("ov-edit-due", "办理责任期限");
      const severity = value("ov-edit-severity") as followup.FollowupSeverity;
      let write: followup.FollowupWrite;
      if (current.mode === "followup") {
        const issue = board?.issues.find(item => item.caseKey === current.caseKey) ?? null;
        if (!issue || !current.issue || !sameFollowupIssue(issue, current.issue) || board?.caseByKey.has(issue.caseKey)
          || board?.ambiguousCaseKeys.has(issue.caseKey))
          throw new Error("原提醒已变化或已有案件，请刷新并重新打开原提醒。");
        write = followup.followUpIssue(rows, issue, { assignee, dueDate, openedDate: needDate("ov-edit-opened", "开案日期") });
      } else if (current.mode === "manual") {
        const category = value("ov-edit-category");
        if (!(followup.FOLLOWUP_MANUAL_CATEGORIES as readonly string[]).includes(category)) throw new InvalidField(input("ov-edit-category"), "请选择人工异常分类");
        const title = need("ov-edit-title", "跟进标题");
        const sourceEntity = value("ov-edit-source-entity"), sourceId = value("ov-edit-source");
        if (!sourceEntity) throw new InvalidField(input("ov-edit-source-entity"), "请选择来源实体");
        if (!sourceId) throw new InvalidField(input("ov-edit-source"), "请选择来源记录");
        const manualAssignee = need("ov-edit-assignee", "责任人"), due = needDate("ov-edit-due", "办理责任期限"), opened = needDate("ov-edit-opened", "开案日期");
        write = followup.openCase(rows, {
          caseKey: current.caseKey, category: category as followup.ManualCategory, severity, title, assignee: manualAssignee, dueDate: due,
          projectId: value("ov-edit-project") || null, packageId: value("ov-edit-package") || null,
          source: { entity: sourceEntity as followup.FollowupSourceEntity, id: sourceId }, openedDate: opened,
        });
      } else if (current.mode === "progress") {
        write = followup.progressCase(rows, current.caseId ?? "", { severity, title: need("ov-edit-title", "跟进标题"), assignee, dueDate });
      } else {
        const entity = value("ov-edit-result-entity"), resultId = value("ov-edit-result");
        if (entity && !resultId) throw new InvalidField(input("ov-edit-result"), "已选择纠偏结果实体，请选择记录");
        write = followup.closeCase(rows, current.caseId ?? "", {
          outcome: need("ov-edit-outcome", "处理结果说明"), result: entity && resultId ? { entity: entity as followup.FollowupSourceEntity, id: resultId } : null, closedDate: needDate("ov-edit-closed", "关闭日期"),
        });
      }
      await prepare(write.plan, applied => refreshAfterSave("editor", write, applied));
      availability();
      status("事务预览已就绪。请到设置确认保存；确认后此处自动更新，输入已保留。");
    } catch (error) {
      status(writeFailure(error), true);
      if (error instanceof InvalidField) { error.input.setAttribute("aria-invalid", "true"); error.input.focus(); }
    }
  }

  // ── 里程碑：日期 + 依据成对写入 ─────────────────────────────────────────────────────────────
  const MILESTONE_LABELS: Readonly<Record<followup.MilestoneKind, string>> = { acceptance: "验收", audit: "审计", explicit_start: "约定起算" };
  function resetMilestone(): void {
    milestoneBase = undefined;
    for (const id of ["ov-ms-package", "ov-ms-kind", "ov-ms-date", "ov-ms-evidence"]) { input(id).value = ""; input(id).removeAttribute("aria-invalid"); }
    input("ov-ms-action").value = "record"; input("ov-ms-date").disabled = false; input("ov-ms-evidence").disabled = false;
    mark("milestone", false); availability();
  }
  async function saveMilestone(): Promise<void> {
    if (!loaded || stale) return;
    for (const id of ["ov-ms-package", "ov-ms-kind", "ov-ms-date", "ov-ms-evidence"]) input(id).removeAttribute("aria-invalid");
    try {
      const kind = value("ov-ms-kind");
      if (!(followup.MILESTONE_KINDS as readonly string[]).includes(kind)) throw new InvalidField(input("ov-ms-kind"), "请选择里程碑类别");
      const clearing = value("ov-ms-action") === "clear";
      const packageId = need("ov-ms-package", "包件");
      const target = scope().packages.find(row => row.id === packageId);
      if (!target) throw new InvalidField(input("ov-ms-package"), "原选包件已不在当前范围，请重新选择");
      if (!milestoneBase || milestoneBase.id !== target.id || milestoneBase.digest !== target.digest) {
        status("包件已变化。输入已保留，请先核对最新里程碑，清空包件选择后重新选择。", true);
        return;
      }
      const write = followup.recordMilestone(rows, { kind: kind as followup.MilestoneKind, packageId, date: clearing ? null : needDate("ov-ms-date", "日期"), evidence: clearing ? null : need("ov-ms-evidence", "依据") });
      await prepare(write.plan, applied => refreshAfterSave("milestone", write, applied));
      availability();
      status("事务预览已就绪。请到设置确认保存；确认后此处自动更新，输入已保留。");
    } catch (error) {
      status(writeFailure(error), true);
      if (error instanceof InvalidField) { error.input.setAttribute("aria-invalid", "true"); error.input.focus(); }
    }
  }

  // ── 扩展字段：只读取宿主明确授权的表与字段；游标由 SDK pages 释放；版本须跨页一致 ───────────────
  function extensionAvailability(checking = checkingExtensionFields): void {
    checkingExtensionFields = checking;
    const blocked = busy || authority.pending !== null || authority.model?.status !== "completed";
    button("ov-ext-describe").disabled = blocked;
    button("ov-ext-read").disabled = blocked || checking;
    select("ov-ext-field").disabled = checking;
    select("ov-ext-filter").disabled = checking;
  }

  function clearExtensionRows(): void {
    extensionRows = [];
    extRowNodes.clear();
    node("ov-ext-pages").hidden = true;
    node("ov-ext-pages").replaceChildren();
    node("ov-ext-rows").replaceChildren();
    node("ov-ext-caption").textContent = "";
    node("ov-ext-wrap").hidden = true;
    node("ov-ext-filter-label").hidden = true;
    setOptions(select("ov-ext-filter"), [], "全部值");
  }

  function clearExtensionFields(): void {
    clearExtensionRows();
    setOptions(select("ov-ext-field"), [], "请先选择表");
    delete select("ov-ext-field").dataset.schema;
  }

  function resetExtensionPicker(): void {
    ++extensionRequest;
    extensionModel = authority.model;
    extensionAvailability(false);
    clearExtensionFields();
    setOptions(select("ov-ext-table"), [], "请选择授权表");
    node("ov-ext-picker").hidden = true;
    node("ov-ext-state").textContent = "";
  }

  function extensionIsCurrent(request = extensionRequest): boolean {
    if (extensionModel !== authority.model) resetExtensionPicker();
    return request === extensionRequest;
  }

  function extensionError(request: number, error: unknown): void {
    if (!extensionIsCurrent(request)) return;
    const code = errorCode(error);
    if (code === "plugin_read_denied" || code === "plugin_model_binding_stale" || code === "plugin_cursor_stale") resetExtensionPicker();
    node("ov-ext-state").textContent = message(error) + " " + readNextStep(error);
  }

  async function describeTables(): Promise<void> {
    resetExtensionPicker();
    const request = extensionRequest;
    const state = node("ov-ext-state");
    try {
      const catalog = await authority.api.data.describe({ accepts: ["vibetable.plugin-data.v2"] });
      if (!extensionIsCurrent(request)) return;
      if (!("tables" in catalog)) throw new Error("宿主未返回表目录");
      const bindings = authority.model?.bindings ?? {};
      const mapped = catalog.tables.filter(table => Object.values(bindings).some(binding => binding.tableId === table.collection));
      setOptions(select("ov-ext-table"), mapped.map(table => [table.collection, `${table.displayName}（${table.collection}）`]), "请选择授权表");
      node("ov-ext-picker").hidden = false;
      state.textContent = mapped.length ? `工作区可用表共 ${catalog.tables.length} 张，其中 ${mapped.length} 张已绑定到模型实体；未绑定的表不在列表中。` : "当前没有可用的已绑定表。";
    } catch (error) { extensionError(request, error); }
  }
  async function describeFields(previousSchema?: string): Promise<void> {
    if (!extensionIsCurrent()) return;
    const collection = value("ov-ext-table"), state = node("ov-ext-state");
    const request = ++extensionRequest;
    if (previousSchema === undefined) clearExtensionFields();
    state.textContent = collection ? "正在读取字段目录…" : "请选择授权表。";
    extensionAvailability(Boolean(collection));
    if (!collection) return;
    try {
      const description = await authority.api.data.describe({ accepts: ["vibetable.plugin-data.v2"], collection });
      if (!extensionIsCurrent(request)) return;
      if (!("fields" in description)) throw new Error("宿主未返回表字段描述");
      if (previousSchema !== undefined) {
        if (description.schemaRevision === previousSchema && description.fields.some(field => field.fieldId === value("ov-ext-field"))) {
          state.textContent = "读取期间来源已变化，字段目录仍有效，请重新读取。";
          return;
        }
        clearExtensionFields();
      }
      setOptions(select("ov-ext-field"), description.fields.map(field => [field.fieldId, `${field.displayName}（${field.fieldId} · ${field.resultType}${field.readonly ? " · 只读" : ""}）`]), "请选择字段");
      select("ov-ext-field").dataset.schema = description.schemaRevision;
      state.textContent = `${collection}：${description.fields.length} 个字段（schema ${description.schemaRevision}）。`
        + (previousSchema === undefined ? "" : "字段目录已更新，请重新选择字段。");
    } catch (error) {
      if (!extensionIsCurrent(request)) return;
      clearExtensionFields();
      select("ov-ext-table").value = "";
      extensionError(request, error);
    } finally {
      if (extensionIsCurrent(request)) extensionAvailability(false);
    }
  }
  function renderExtensionRows(items: readonly JsonObject[], fieldId: string, filter: string): void {
    const shown = filter ? items.filter(item => JSON.stringify(text(item[fieldId])) === filter) : items;
    pageRows(node("ov-ext-pages"), "扩展字段", shown, visible => reconcile(node("ov-ext-rows"), "tr", visible, extRowNodes, item => String(item.id),
      element => { element.append(el("td"), el("td")); },
      (element, item) => {
        element.dataset.id = String(item.id);
        const cells = element.children;
        cells[0]!.textContent = String(item.id);
        const cell = cells[1] as HTMLElement, key = text(item[fieldId]);
        cell.dataset.state = key === null ? "unknown" : "value";
        if (key === null) {
          const marker = el("em");
          marker.textContent = "空值";
          cell.replaceChildren(marker);
        } else cell.textContent = key;
      }), () => { node("ov-ext-wrap").scrollTop = 0; });
    node("ov-ext-wrap").scrollTop = 0;
    node("ov-ext-wrap").hidden = shown.length === 0;
    node("ov-ext-state").textContent = shown.length ? `显示 ${shown.length} / ${items.length} 条。` : "没有匹配的记录。";
  }
  async function readExtension(): Promise<void> {
    if (!extensionIsCurrent()) return;
    const collection = value("ov-ext-table"), fieldId = value("ov-ext-field"), state = node("ov-ext-state");
    if (!collection || !fieldId) { state.textContent = "请先选择授权表与字段。"; return; }
    const request = ++extensionRequest;
    state.textContent = "正在读取…";
    const schema = select("ov-ext-field").dataset.schema ?? "";
    try {
      const result = await readExtensionValues(authority.api.data, collection, fieldId, schema, () => extensionIsCurrent(request));
      if (!result) return;
      const { items, revision } = result;
      const counts = new Map<string | null, number>();
      for (const item of items) {
        const key = text(item[fieldId]);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      extensionRows = items;
      node("ov-ext-caption").textContent = `${collection}.${fieldId}：${items.length} 条（schema ${schema} / data ${revision ?? "—"}）`;
      const keys = [...counts.keys()].filter((key): key is string => key !== null).sort();
      const filters: (readonly [string, string])[] = keys.map(key => [JSON.stringify(key), "「" + key + "」（" + counts.get(key) + "）"]);
      if (counts.has(null)) filters.push([JSON.stringify(null), "空值（" + counts.get(null) + "）"]);
      setOptions(select("ov-ext-filter"), filters, "全部值");
      node("ov-ext-filter-label").hidden = counts.size < 2;
      renderExtensionRows(items, fieldId, value("ov-ext-filter"));
      state.textContent = `已读取 ${items.length} 条记录的 ${fieldId}（data ${revision ?? "—"}）；读取游标已释放。`;
    } catch (error) {
      if (!extensionIsCurrent(request)) return;
      if (error instanceof ExtensionSchemaChanged) {
        clearExtensionFields();
        select("ov-ext-table").value = "";
      }
      // 宿主可能直接拒绝续页，游标失效本身不能区分数据变更和字段目录变更。
      if (errorCode(error) === "query.cursor_stale") await describeFields(schema);
      else extensionError(request, error);
    }
  }

  // ── 可用性 / 生命周期 ───────────────────────────────────────────────────────────────────────
  function availability(nextBusy = busy): void {
    busy = nextBusy;
    if (rejectedRead && (rejectedRead.model !== authority.model || authority.model?.status !== "completed")) {
      clearSnapshot(); return;
    }
    renderDocumentLookup();
    if (extensionModel !== authority.model) resetExtensionPicker();
    const completed = authority.model?.status === "completed", blocked = busy || authority.pending !== null;
    button("ov-refresh").disabled = blocked || !completed;
    button("ov-lookup-toggle").disabled = busy;
    button("ov-empty-projects").disabled = blocked || !completed;
    extensionAvailability();
    node<HTMLFieldSetElement>("ov-editor-fields").disabled = !completed || !loaded || stale || blocked;
    button("ov-edit-save").disabled = editor === null;
    node<HTMLFieldSetElement>("ov-milestone-fields").disabled = !completed || !loaded || stale || blocked;
    const caseUsable = canUseFollowup();
    button("ov-case-new").disabled = !caseUsable;
    const caseReadState = node("ov-case-read-state");
    const caseReadMessage = !loaded ? "" : followupIsPending() ? "请先在设置核对待处理事务。"
      : !followupSnapshotIsCurrent() ? "当前案件结果已过期，修正筛选或刷新数据后可核对记录。" : "";
    updateText(caseReadState, caseReadMessage);
    if (caseReadState.hidden !== !caseReadMessage) caseReadState.hidden = !caseReadMessage;
    for (const element of root.querySelectorAll<HTMLButtonElement>("#ov-issue-list button, #ov-case-list button, #ov-case-detail button")) {
      const disabled = !!element.hidden || !caseUsable;
      if (element.disabled !== disabled) element.disabled = disabled;
    }
    for (const element of root.querySelectorAll<HTMLButtonElement>("#ov-alerts button, #ov-remainder-rows button")) {
      if (element.hidden) continue;
      const readOnly = element.dataset.ovAction === "source" || element.dataset.ovAction === "locate";
      const disabled = readOnly ? !canInspect() : !completed || !loaded || stale || blocked;
      if (element.disabled !== disabled) element.disabled = disabled;
    }
    node("ov-editor-note").textContent = editor === null ? "" : pendingNotice() ?? editor.note;
  }
  /** 待处理事务对编辑器的说明：已应用待清理 → 只能核验；宿主明确拒绝 / 重新核验未完成 → 下一步；冷重开待核验 → 先核验；结果未知 → 只允许查询原请求。
   *  只有总览编辑器草稿仍在（drafts）时才说“编辑器输入已保留”。 */
  function pendingNotice(): string | null {
    return saveGuidance(authority, drafts.has("editor"))?.editor ?? null;
  }
  function mount(next: HTMLElement, nextView: OverviewView = view): void {
    view = nextView;
    root.dataset.view = nextView;
    const { filters, lookup } = disclosures[view];
    expandFilters(filters);
    expandLookup(lookup);
    if (loaded) renderSectionState();
    node("ov-heading").textContent = nextView === "dashboard" ? "仪表盘" : "总览";
    if (root.parentNode !== next) next.append(root);
    // 从设置回到总览：上次提交 / 重新核验被宿主明确拒绝或重新核验未完成时，把带下一步的提示显示在总览状态区（全局 blocked-write 同步显示）。
    if (authority.notice && authority.pending?.phase === "prepared") status(pendingNotice() ?? authority.notice.message, true);
  }
  async function open(): Promise<boolean> {
    if (drafts.size > 0 || authority.pending !== null || loaded) return true;
    return act(load);
  }
  function discard(): void { resetEditor(); resetMilestone(); availability(); }
  function unmount(): void { ++readSequence; prepared = undefined; resetExtensionPicker(); root.remove(); }
  function snapshot(): OverviewSnapshot | null { return snapshotValue; }

  // ── 事件 ───────────────────────────────────────────────────────────────────────────────────
  function setMonth(offset: 0 | -1): void {
    const now = new Date();
    const end = localDate(new Date(now.getFullYear(), now.getMonth() + offset + 1, 0));
    input("ov-period-start").value = localDate(new Date(now.getFullYear(), now.getMonth() + offset, 1));
    input("ov-period-end").value = end;
    input("ov-as-of").value = offset === 0 ? localDate(now) : end;
  }
  function setDisclosure(id: string, panelId: string, expanded: boolean, caption: string): void {
    node(panelId).hidden = !expanded;
    const trigger = button(id);
    trigger.setAttribute("aria-expanded", String(expanded));
    updateText(trigger, caption);
  }
  function expandFilters(expanded: boolean): void {
    disclosures[view].filters = expanded;
    setDisclosure("ov-toggle", "ov-filters", expanded, expanded ? "收起筛选" : "展开筛选");
  }
  function expandLookup(expanded: boolean): void {
    disclosures[view].lookup = expanded;
    setDisclosure("ov-lookup-toggle", "ov-document-lookup", expanded, expanded ? "收起查单" : "按单号查单");
  }
  for (const control of node("ov-jump").querySelectorAll("button")) {
    const heading = node(control.getAttribute("aria-controls")!);
    control.onclick = () => {
      heading.focus();
      heading.scrollIntoView?.({ block: "start" });
    };
  }
  button("ov-toggle").onclick = () => {
    const expanded = !disclosures[view].filters;
    expandFilters(expanded);
    node(expanded ? "ov-search" : "ov-toggle").focus();
  };
  button("ov-lookup-toggle").onclick = () => {
    const expanded = !disclosures[view].lookup;
    expandLookup(expanded);
    node(expanded ? "ov-document-search" : "ov-lookup-toggle").focus();
  };
  button("ov-empty-projects").onclick = () => doc.querySelector<HTMLButtonElement>('#nav [data-section="projects"]')?.click();
  node("ov-document-search").addEventListener("input", renderDocumentLookup);
  button("ov-document-clear").onclick = () => {
    const search = node<HTMLInputElement>("ov-document-search");
    search.value = "";
    renderDocumentLookup();
    search.focus();
  };
  setMonth(0);
  node("ov-filters").addEventListener("submit", event => event.preventDefault());
  button("ov-current-month").onclick = () => { setMonth(0); compute(); };
  button("ov-last-month").onclick = () => { setMonth(-1); compute(); };
  const hierarchy = ["ov-project", "ov-agreement", "ov-package", "ov-material"];
  button("ov-reset").onclick = () => {
    input("ov-search").value = "";
    for (const id of [...hierarchy, "ov-budget"]) select(id).value = "";
    setMonth(0);
    renderChoices(); compute();
  };
  for (const id of hierarchy) select(id).addEventListener("change", () => { renderChoices(true); compute(); });
  // 搜索只重绘下拉候选：不改任何已选值，因此不重算指标 / 提醒 / 案件 / 条款。
  input("ov-search").addEventListener("input", () => renderChoices());
  setOptions(select("ov-remainder-bucket"), Object.entries(REMAINDER_BUCKETS), "全部归属");
  setOptions(select("ov-remainder-kind"), Object.entries(REMAINDER_KINDS), "全部类型");
  for (const id of ["ov-remainder-bucket", "ov-remainder-kind", "ov-remainder-unit"])
    select(id).addEventListener("change", () => renderRemainder());
  input("ov-remainder-search").addEventListener("input", () => renderRemainder());
  button("ov-remainder-back").onclick = () => {
    const origin = remainderOrigin;
    clearRemainder();
    origin?.focus();
  };
  // 仅接收当前表体冒泡的事件，翻页、换范围或刷新前的旧节点不能再次定位。
  node("ov-remainder-rows").addEventListener("click", event => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-ov-action]");
    if (!target || target.disabled || !canInspect()) return;
    const item = itemOfRow.get(target.closest("tr")!);
    if (!item) return;
    const { row } = item;
    if (target.dataset.ovAction === "source") showTrace(`待发余量“${item.basis}”的来源行`, row.sources);
    else if (item.target) requestLocate(entryFor(`待发余量：${item.basis}，余 ${row.quantity} ${row.unit}`,
      item.target, { projectId: row.projectId, packageId: row.packageId }), target);
  });
  for (const id of ["ov-period-start", "ov-period-end", "ov-as-of"]) input(id).addEventListener("change", () => compute());
  select("ov-budget").addEventListener("change", () => compute());
  button("ov-refresh").addEventListener("click", () => void act(load));
  // 提醒列表：查看来源 / 去办理（监听只挂一次，刷新复用节点不会重复触发）
  node("ov-alerts").addEventListener("click", event => {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-ov-action]");
    if (!target) return;
    const item = target.closest("li")!;
    const alert = alertForRow.get(item);
    if (!alert) return;
    if (target.dataset.ovAction === "trace" && alert.source) showTrace(`提醒“${alert.label}”的来源行`, alert.sources ?? [alert.source]);
    else if (target.dataset.ovAction === "item" && alert.remainderKey) openRemainder(alert.remainderKey, target);
    else if (target.dataset.ovAction === "locate") requestLocate(entryFor(`${alert.label}：${alert.detail}`, alert.source, alert.scope ?? NO_SCOPE, categoryFallback(alert.key)), target);
  });
  setOptions(select("ov-case-due"), Object.entries(CASE_DUE_LABELS), "全部期限");
  setOptions(select("ov-case-status"), [...Object.entries(followup.FOLLOWUP_STATUS_LABELS), ["unknown", "状态待核验"]], "全部状态");
  for (const id of CASE_FILTERS) select(id).addEventListener("change", changeCaseFilters);
  button("ov-case-reset").onclick = () => { clearCaseFilters(); changeCaseFilters(); };
  button("ov-case-new").addEventListener("click", event => {
    if (canUseFollowup() && !button("ov-case-new").disabled) openEditor("manual", null, event.currentTarget as HTMLElement);
  });
  setOptions(select("ov-ms-kind"), followup.MILESTONE_KINDS.map(kind => [kind, MILESTONE_LABELS[kind]]), "请选择类别");
  select("ov-ms-action").addEventListener("change", () => {
    const clearing = value("ov-ms-action") === "clear";
    input("ov-ms-date").disabled = clearing; input("ov-ms-evidence").disabled = clearing;
    if (clearing) { input("ov-ms-date").value = ""; input("ov-ms-evidence").value = ""; }
  });
  for (const eventName of ["input", "change"] as const) {
    node("ov-milestone-form").addEventListener(eventName, event => {
      if (event.target === select("ov-ms-package")) {
        const id = value("ov-ms-package");
        if (id !== milestoneBase?.id) milestoneBase = records("packages").find(row => row.id === id);
      }
      mark("milestone", true);
    });
    node("ov-editor").addEventListener(eventName, () => mark("editor", true));
  }
  function bindPreview(form: HTMLElement, preview: HTMLButtonElement, save: () => Promise<void>): void {
    preview.addEventListener("click", async () => {
      if (await act(save)) form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    });
    form.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      if ((event.target as HTMLElement).tagName !== "INPUT") return;
      event.preventDefault();
      preview.click();
    });
    form.addEventListener("submit", event => { event.preventDefault(); preview.click(); });
  }
  bindPreview(node("ov-editor"), button("ov-edit-save"), saveEditor);
  bindPreview(node("ov-milestone-form"), button("ov-ms-save"), saveMilestone);
  function bindDiscard(origin: HTMLButtonElement, scope: "editor" | "milestone", reset: () => void) {
    origin.addEventListener("click", () => {
      const read = readSequence;
      confirmDiscard(async () => {
        if (read !== readSequence || busy || followupIsPending() || !drafts.has(scope)) return false;
        reset();
        return true;
      }, origin);
    });
  }
  bindDiscard(button("ov-edit-discard"), "editor", resetEditor);
  bindDiscard(button("ov-ms-discard"), "milestone", resetMilestone);
  select("ov-edit-source-entity").addEventListener("change", () => { fillSourceRecords(); });
  select("ov-edit-source").addEventListener("change", () => applySourceScope());
  select("ov-edit-result-entity").addEventListener("change", () => fillResultRecords());
  button("ov-ext-describe").addEventListener("click", () => void describeTables());
  select("ov-ext-table").addEventListener("change", () => void describeFields());
  select("ov-ext-field").addEventListener("change", () => {
    ++extensionRequest;
    clearExtensionRows();
    node("ov-ext-state").textContent = value("ov-ext-field") ? "点击「读取字段值」查看记录。" : "请选择字段。";
  });
  button("ov-ext-read").addEventListener("click", () => void readExtension());
  select("ov-ext-filter").addEventListener("change", () => {
    if (!extensionIsCurrent() || !value("ov-ext-field")) return;
    renderExtensionRows(extensionRows, value("ov-ext-field"), value("ov-ext-filter"));
    void readExtension();
  });
  renderChoices(); availability();
  return { root, mount, open, load, reloadDocumentLookup, snapshot, availability, discard, unmount, hasDraft: () => drafts.size > 0,
    canLocateDocument, verifyQuantitySources, documentBlocked: text => status(text, true), documentFailed };
}
