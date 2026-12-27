import type { SurfaceOutputReceipt, TransactionApplied } from "@vibetable/plugin-sdk";
import { setOptions, type Choice } from "./select-options.ts";
import type { Act, ConfirmDiscard, Prepare } from "./panel-actions.ts";
import type { Authority, AuthorityRow } from "./authority.ts";
import { calendarDate } from "./domain/dates.ts";
import { byId, groupBy } from "./domain/indexes.ts";
import type { PlanKind } from "./domain/plan.ts";
import { formatScaled, parseDecimal, toScaled } from "./domain/decimal.ts";
import { CURRENCIES } from "./domain/rules.ts";
import { invoiceReadEntities } from "./invoice-writes.ts";
import { budgetPackageIds, budgetScopeKey, budgetScopeOf, budgetUsesDeliveryCount, buildBudgetReport, T06_COLUMNS, validateBudgetEstimates,
  type BudgetConfiguration, type BudgetEstimate } from "./reports/budget.ts";
import { budgetEstimateScopeIssue, budgetMaterialChoices, readBudgetEstimateScope } from "./reports/budget-materials.ts";
import { readBudgetProfile, saveBudgetProfile } from "./reports/budget-storage.ts";
import { budgetMonthRange, nextBudgetMonth, nextBudgetRevision, readBudgetRolloverSource, rolloverBudgetEstimates,
  verifyBudgetRolloverSource } from "./reports/budget-rollover.ts";
import { displayMetadata, type ReportCell, type ReportRow, type ReportSection, type TemplateCode } from "./reports/dataset.ts";
import { addCells, renderReportContent, tableFor } from "./report-view.ts";
import { buildDeliveryCalendarReport, buildDeliveryNoteReport, buildDispatchListReport, deliveryReportEntities } from "./reports/delivery-reports.ts";
import { freezeEdition, readEdition, type ReportEdition } from "./reports/editions.ts";
import { checkFreezeWorkspace } from "./reports/freeze-capacity.ts";
import { buildInvoiceNoticeReport, buildPackageInvoiceReport } from "./reports/invoice-reports.ts";
import { ReportOutput } from "./reports/output.ts";
import { packagesInScope, planDirection, plansInScope, verifyPlanSelection, type PlanScope, type ReportScope, type ReportSelection } from "./reports/selection.ts";
import { openReportWorkspace, readReportWorkspace, type ReportWorkspace } from "./workspace.ts";

type Rows = Readonly<Record<string, readonly AuthorityRow[]>>;
type View = { readonly edition: ReportEdition; readonly recordId: string | null };
type FileView = { readonly edition: ReportEdition; readonly kind: "new" | "regenerated";
  /** 该文件是哪个已确认冻结版本的原件；宿主确认归档前，替换须先明确放弃。 */
  readonly originalOf?: string } | { readonly kind: "original"; readonly originalOf?: never };
type FileAction = "generate" | "regenerate" | "reopen-original";

const CATALOG = ["projects", "agreements", "packages", "package_agreement_bindings", "addresses", "delivery_documents", "delivery_series", "delivery_plan_versions", "invoice_series", "invoice_plan_versions", "invoice_requests", "standard_terms", "special_terms",
  "report_editions"] as const;
const BUDGET_STORAGE = ["budget_profiles", "budget_estimates"] as const;
/** T06 任何口径都需要的来源：项目行、客户列、包件所属项目与合同范围。 */
const BUDGET_BASE = ["projects", "parties", "packages", "package_agreement_bindings"] as const;
/** 交付链：交付预测销售价与 unitCost 同格计数（含开放剩余与计划未下达量，归月依赖计划项）；与 buildBudgetReport 的交付链缺表守卫一致。 */
const DELIVERY_CHAIN = ["delivery_documents", "delivery_lines", "delivery_sources", "delivery_series", "delivery_plan_versions",
  "delivery_plan_logical_items", "delivery_plan_items", "obligations"] as const;
/** 开票链：缺表守卫的申请/票据/计划实体，加上 invoiceFactsFromRows 申请来源（交付行）与单据索引所需的交付单据、交付行。 */
const INVOICE_CHAIN = ["invoice_requests", "invoice_request_lines", "invoice_request_sources", "actual_invoices", "actual_invoice_lines",
  "invoice_allocations", "invoice_adjustments", "invoice_series", "invoice_plan_versions", "invoice_plan_logical_items", "invoice_plan_items",
  "obligations", "delivery_documents", "delivery_lines"] as const;
const ESTIMATE_LABELS: Record<BudgetEstimate["kind"], string> = {
  unitCost: "包件物料成本单价", periodCost: "期间成本预计", periodSales: "期间销售预计",
};

const optional = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const records = (rows: Rows, entity: string) => rows[entity] ?? [];
const record = (rows: Rows, entity: string, id: string | null | undefined) => records(rows, entity).find(row => row.id === id);
const label = (row: AuthorityRow | undefined) => row
  ? [...new Set([row.values.code, row.values.name, row.values.label].map(optional).filter(Boolean))].join(" · ") || row.id : "待补";
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function difference(previous: ReportCell, next: ReportCell): ReportCell {
  if (previous === null || next === null || typeof previous === "string" || typeof next === "string") return "未知";
  const limits = { maxScale: 4, maxDigits: 128, allowNegative: true };
  const a = toScaled(parseDecimal(previous.number, limits)), b = toScaled(parseDecimal(next.number, limits));
  const scale = Math.max(a.scale, b.scale);
  const value = b.value * 10n ** BigInt(scale - b.scale) - a.value * 10n ** BigInt(scale - a.scale);
  return { number: formatScaled({ value, scale }) };
}

/**
 * T06 本次实际使用的来源，与 buildBudgetReport 的 R1/F1 同口径：交付预测依据 → 交付销售链；开票预测依据 → 开票链；
 * 交付计数链按 budgetUsesDeliveryCount 判定（本月 unitCost，或本月有包级 periodCost —— 选择范围未知时不能假定恰为已覆盖的单包，
 * 覆盖检查需要当月同范围全部计数）；只有项目级 periodCost（或无成本依据）与无依据草稿不读任何链。
 * 已保存版本的 config/inputs 须来自经版本复核的快照而非面板缓存。按种类与月份判断（不按选择范围收窄）：范围内的计数链宁多读不漏读，计划未下达量依赖计划实体。
 */
export function budgetSourceEntities(config: Pick<BudgetConfiguration, "basis" | "month">, inputs: readonly Pick<BudgetEstimate, "kind" | "month" | "package">[]): string[] {
  const usesDeliveryCount = budgetUsesDeliveryCount(config.month, inputs, null);
  const usesDelivery = config.basis === "deliveryForecast" || usesDeliveryCount;
  const usesInvoice = config.basis === "invoiceForecast";
  // 计数缺项用同一快照的物料编码与名称定位，计量仍取交付行和义务快照。
  return [...new Set([...BUDGET_BASE, ...(usesDelivery ? DELIVERY_CHAIN : []), ...(usesDeliveryCount ? ["materials"] : []), ...(usesInvoice ? INVOICE_CHAIN : [])])];
}

export function compareFrozenBudget(previous: ReportEdition, next: ReportEdition): readonly (readonly ReportCell[])[] {
  if (previous.dataset.template !== "T06" || next.dataset.template !== "T06") throw new Error("请选择两份冻结的月度销售预算");
  const a = new Map(previous.dataset.metadata), b = new Map(next.dataset.metadata);
  const filters = ["projectId", "packageId", "agreementId", "requestId", "deliveryKind"] as const;
  const metrics = ["month", "salesBasis", "taxBasis", "currency", "displayUnit"] as const;
  const documents = (selection: ReportSelection) => JSON.stringify([...(selection.deliveryDocumentIds ?? [])].sort());
  if (previous.selection.from !== next.selection.from || previous.selection.to !== next.selection.to || filters.some(field => (previous.selection[field] || null) !== (next.selection[field] || null))
    || documents(previous.selection) !== documents(next.selection)
    || metrics.some(field => !a.get(field) || a.get(field) === "null" || a.get(field) !== b.get(field)))
    throw new Error("仅可比较相同期间、业务范围、销售依据、税口径、币种和金额单位的预算");
  const byProject = (edition: ReportEdition) => {
    const result = new Map<string, ReportRow>();
    // T06 的项目汇总始终是第一节，后续核对行可多次引用同一项目。
    const [summary, ...details] = edition.dataset.sections;
    const isProjectSummary = (section: ReportSection) => section.columns.length === T06_COLUMNS.length &&
      T06_COLUMNS.every((column, index) => section.columns[index] === column);
    if (!summary || !isProjectSummary(summary) || details.some(isProjectSummary))
      throw new Error("冻结预算缺少唯一项目汇总，无法比较");
    for (const row of summary.rows) {
      const projects = row.sources.filter(source => source.entity === "projects");
      const project = projects.length === 1 ? projects[0] : undefined;
      if (!project || result.has(project.id)) throw new Error("冻结预算缺少唯一项目来源，无法比较");
      result.set(project.id, row);
    }
    return result;
  };
  const before = byProject(previous), after = byProject(next);
  return [...new Set([...before.keys(), ...after.keys()])].map(id => {
    const first = before.get(id), second = after.get(id);
    const salesA = first?.cells[4] ?? null, salesB = second?.cells[4] ?? null;
    const costA = first?.cells[5] ?? null, costB = second?.cells[5] ?? null;
    return [second?.cells[3] ?? first?.cells[3] ?? id, salesA, salesB, difference(salesA, salesB),
      costA, costB, difference(costA, costB)];
  });
}

function t02CutoffMonth(row: AuthorityRow | undefined): string {
  return row?.values.state === "frozen" && row.values.template === "T02" && typeof row.values.cutoff === "string"
    ? row.values.cutoff.slice(0, 7) : "";
}

function frozenDeliverySummary({ dataset, selection }: ReportEdition): string | null {
  const requested = selection.deliveryDocumentIds;
  if (!Array.isArray(requested) || requested.length !== dataset.sections.length) return null;
  const remaining = new Set(requested), numbers: string[] = [];
  // T02 1.0.0 每个分区的标题是冻存单号，分区内各行必须指向同一个已选源单。
  for (const section of dataset.sections) {
    const documentId = section.rows[0]?.sources.find(source => source.entity === "delivery_documents")?.id;
    if (!section.title.trim() || !documentId || !remaining.delete(documentId) || section.rows.some(row => {
      const sources = row.sources.filter(source => source.entity === "delivery_documents");
      return sources.length !== 1 || sources[0].id !== documentId;
    })) return null;
    numbers.push(JSON.stringify(section.title));
  }
  const from = calendarDate(selection.from), to = calendarDate(selection.to);
  if (from > to) return null;
  return "冻结单号（" + numbers.length + " 张） " + numbers.join("、") + " · 期间 " + from + " 至 " + to;
}

export function startReports(panel: HTMLElement, authority: Authority, act: Act, prepare: Prepare,
  changed: (dirty: boolean) => void, confirmDiscard: ConfirmDiscard) {
  const doc = panel.ownerDocument;
  const node = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById("report-" + id) as T;
  const input = (id: string) => node<HTMLInputElement | HTMLSelectElement>(id);
  const select = (id: string) => node<HTMLSelectElement>(id);
  const value = (id: string) => input(id).value;
  const template = () => value("template") as TemplateCode;
  const output = new ReportOutput(authority.api);
  let rows: Rows = {};
  let loadedFor: Authority["model"] = null;
  let busy = false;
  let view: View | null = null;
  let file: FileView | null = null;
  let dirty = false;
  let draftInputs: BudgetEstimate[] = [];
  type Rollover = { readonly source: ReturnType<typeof readBudgetRolloverSource>; readonly month: string };
  let rollover: Rollover | null = null;
  let rolloverError = "";
  type EstimateScope = Awaited<ReturnType<typeof readBudgetEstimateScope>>;
  let rolloverScope: EstimateScope | null = null;
  let rolloverScopeNotice = "";
  const rolloverConfirm = node<HTMLInputElement>("budget-rollover-confirm");
  let estimateId: string | null = null;
  let estimateSelectionEdited = false;
  let estimateAmount: { amount: string; currency: string; byUnit: boolean } | null = null;
  let estimateRead = 0;
  let estimateScope: Awaited<ReturnType<typeof readBudgetEstimateScope>> | null = null;
  let estimateScopeError = "";
  let estimateScopeLoading = false;
  const draftScopeIssues = new Map<string, string>();
  let activeProfile = "", profileError = "", budgetReadError = "";
  const budgetProblem = () => budgetReadError || profileError;
  const warranty = new Map<string, string>();
  const selectedPlans: Record<PlanKind, string> = { delivery: "", invoice: "" };
  const knownArchived = new Set<string>();
  const frozenDeliveryLabels = new Map<string, string>();
  const readingFrozenDeliveryLabels = "正在读取当月发货单的封存数据…";
  let frozenDeliveryRequest = 0;
  const localDay = new Date();
  const month = String(localDay.getFullYear()) + "-" + String(localDay.getMonth() + 1).padStart(2, "0");
  input("period-start").value = month + "-01";
  input("period-end").value = month + "-" + new Date(localDay.getFullYear(), localDay.getMonth() + 1, 0).getDate();
  input("as-of").value = month + "-" + String(localDay.getDate()).padStart(2, "0");
  setOptions(select("budget-currency"), Object.keys(CURRENCIES).map(currency => [currency, currency]), "待确认");

  function status(detail: string, error = false): void {
    node("feedback").textContent = detail;
    node("feedback").classList.toggle("error-panel", error);
    node("feedback").setAttribute("role", error ? "alert" : "status");
  }
  function mark(value: boolean): void {
    dirty = value;
    changed(value);
  }

  const rowChoices = (facts: readonly AuthorityRow[], describe: (row: AuthorityRow) => string = label): Choice[] =>
    facts.map(row => [row.id, describe(row)]);
  const reportScope = (): ReportScope => ({
    projectId: value("project") || undefined, agreementId: value("agreement") || undefined, packageId: value("package") || undefined,
  });
  const editionRow = () => record(rows, "report_editions", value("edition"));

  function renderWarranty(): void {
    const target = node("warranty");
    target.replaceChildren();
    if (template() !== "T05") return;
    const termsByPackage = (entity: string) => groupBy(records(rows, entity), row => optional(row.values.package));
    const sources = [
      [termsByPackage("standard_terms"), "standard", "普通条款"],
      [termsByPackage("special_terms"), "special", "特殊条款"],
    ] as const;
    const fragment = doc.createDocumentFragment();
    for (const pkg of packagesInScope(rows, reportScope())) {
      const wrap = doc.createElement("label");
      wrap.textContent = label(pkg);
      const field = doc.createElement("select");
      field.id = "report-warranty-" + pkg.id;
      const options: Choice[] = [];
      for (const [byPackage, kind, title] of sources) {
        for (const terms of byPackage.get(pkg.id) ?? [])
          options.push([kind + "/" + terms.id, title + " · " + (optional(terms.values.note) ?? terms.id)]);
      }
      if (!reference(field, options, "请选择明确约定", "质保约定", warranty.get(pkg.id) ?? ""))
        target.closest("details")!.open = true;
      field.onchange = () => {
        warranty.set(pkg.id, field.value);
        markInvalid(field, false);
        invalidate();
      };
      wrap.append(field);
      fragment.append(wrap);
    }
    target.append(fragment);
  }

  function reportCutoff(config?: BudgetConfiguration): string {
    const cutoff = config ? config.cutoff : value("budget-cutoff");
    return template() === "T06" && cutoff ? cutoff : value("as-of");
  }

  function renderPlanChoices(): void {
    const direction = template() === "T06" && budgetProblem() ? null : planDirection(template(), value("budget-basis"));
    const field = select("plan");
    field.closest("label")!.hidden = !direction;
    if (!direction) {
      setOptions(field, [], "系列当前版本", "");
      markInvalid(field, false);
      return;
    }
    node("plan-label").textContent = direction === "invoice" ? "开票计划版本" : "交付计划版本";
    const versions = plansInScope(rows, { ...reportScope(), asOf: reportCutoff() }, direction);
    reference(field, versions.map(({ version, series }) => [version.id, label(series) + " v" + version.values.version]),
      "系列当前版本", "计划版本", selectedPlans[direction]);
  }

  function checkedPlan(snapshot: Rows, scope: PlanScope, config?: BudgetConfiguration): string | undefined {
    const displayed = planDirection(template(), value("budget-basis"));
    const actual = planDirection(template(), config ? config.basis : null);
    const selected = actual ? selectedPlans[actual] : "";
    if (displayed !== actual && (selected || (displayed && selectedPlans[displayed])))
      throw new Error("所选预算版本的销售依据已变化，请刷新选择项并核对计划版本。");
    if (!actual || !selected) return undefined;
    verifyPlanSelection(rows, snapshot, scope, actual, selected);
    return selected;
  }

  function renderDocuments(): void {
    const field = select("delivery-documents");
    const kind = value("delivery-kind");
    const choices = rowChoices(records(rows, "delivery_documents").filter(row =>
      kind === "actual" ? row.values.phase === "delivery_confirmed" : kind === "instruction" && String(row.values.phase).startsWith("instruction_")), row =>
      [row.values.document_no, row.values.date].filter(Boolean).join(" · "));
    const available = new Set(choices.map(([id]) => id));
    const missing = [...field.selectedOptions].filter(option => !available.has(option.value));
    for (const option of missing) {
      const name = option.textContent?.replace(/^已失效 · /, "") || option.value;
      choices.push([option.value, "已失效 · " + name]);
    }
    setOptions(field, choices);
    markInvalid(field, missing.length > 0);
  }

  function renderChoices(): void {
    reference(select("project"), rowChoices(records(rows, "projects")), "全部项目", "项目");
    reference(select("agreement"), rowChoices(records(rows, "agreements")), "全部合同", "合同");
    reference(select("package"), rowChoices(packagesInScope(rows, { ...reportScope(), packageId: undefined })), "全部包件", "包件");
    reference(select("request"), rowChoices(records(rows, "invoice_requests"), row =>
      [row.values.request_no, row.values.date, row.values.status].filter(Boolean).join(" · ")), "请选择来源申请", "开票申请");
    renderDocuments();
    renderPlanChoices();
    const bindings = records(rows, "package_agreement_bindings").filter(binding => binding.values.package === value("package") && binding.values.state === "bound");
    const current = bindings.length === 1 ? record(rows, "agreements", optional(bindings[0].values.agreement)) : undefined;
    const customer = optional(current?.values.customer);
    const addresses = customer ? records(rows, "addresses").filter(address => address.values.party === customer) : [];
    reference(select("address"), rowChoices(addresses, row =>
      [row.values.label, row.values.region, row.values.detail].filter(Boolean).join(" · ") || row.id), "请选择本次地址", "收货地址");
    renderWarranty();
    renderBudgetProfiles();
    renderEditionChoices();
    renderEstimateChoices();
  }

  function renderEditionChoices(): void {
    const choices = rowChoices(records(rows, "report_editions").filter(row => row.values.state === "frozen"), row =>
      [row.values.template, row.values.title, frozenDeliveryLabels.get(row.id), row.values.cutoff, row.values.data_version].filter(Boolean).join(" · "));
    setOptions(select("edition"), choices, "请选择冻结版本");
    setOptions(select("compare-with"), choices.filter(([id]) => id !== value("edition") && record(rows, "report_editions", id)?.values.template === "T06"), "请选择基准预算");
    const row = editionRow();
    const month = t02CutoffMonth(row);
    node("load-edition-documents").textContent = month ? "核对 " + month + " 冻结单号" : "核对冻结单号";
    const documents = node("edition-documents");
    const summary = row ? frozenDeliveryLabels.get(row.id) : undefined;
    documents.textContent = row && summary ? summary + " · 截至日 " + row.values.cutoff + " · 数据版本 " + row.values.data_version : "";
    documents.hidden = !documents.textContent;
    node("edition-state").textContent = row ? knownArchived.has(row.id) ? "已确认归档，可重印原文件。"
      : file?.originalOf === row.id ? "冻结数据已保存。当前文件是该版本尚未归档的原件：可归档，替换前须明确放弃。"
      : "冻结数据已保存。可按本版本查询归档原件。" : "";
  }

  function renderTemplate(): void {
    for (const field of panel.querySelectorAll<HTMLElement>("[data-report-template]"))
      field.hidden = !field.dataset.reportTemplate!.split(" ").includes(template());
    node("as-of-label").hidden = template() === "T06";
  }

  function availability(nextBusy = busy): void {
    busy = nextBusy;
    const available = loadedFor === authority.model && authority.model?.status === "completed";
    const blocked = busy || authority.pending !== null || output.waitingForSave;
    const canWork = available && !blocked;
    if (!available) clearFrozenDeliveryLabels();
    node<HTMLButtonElement>("refresh").disabled = blocked || authority.model?.status !== "completed";
    const filters = node<HTMLFieldSetElement>("filters");
    filters.disabled = !canWork;
    const invalidScope = [...filters.querySelectorAll('select[aria-invalid="true"]')].some(field =>
      !field.closest("[data-report-template][hidden], #report-budget"));
    node("scope-warning").hidden = !invalidScope;
    node<HTMLButtonElement>("preview").disabled = !canWork || invalidScope || (template() === "T06" && !!budgetProblem());
    node<HTMLFieldSetElement>("history").disabled = !canWork;
    select("budget-profile").disabled = !!budgetReadError;
    node<HTMLFieldSetElement>("budget-editor").disabled = !!activeProfile || !!budgetReadError;
    node<HTMLButtonElement>("budget-revise").disabled = !activeProfile || !!budgetProblem();
    node<HTMLButtonElement>("budget-next-month").disabled = !canWork || !activeProfile || !!budgetProblem();
    node<HTMLButtonElement>("budget-rollover-cancel").disabled = !canWork;
    node<HTMLButtonElement>("budget-save").disabled = !authority.ready || !!activeProfile || !!budgetProblem();
    const row = editionRow();
    const currentNew = view?.recordId === null ? view.edition : null;
    node<HTMLButtonElement>("load-edition-documents").disabled = !canWork || !t02CutoffMonth(row);
    node<HTMLButtonElement>("view-edition").disabled = !row;
    node<HTMLButtonElement>("compare").disabled = row?.values.template !== "T06" || !value("compare-with");
    node<HTMLButtonElement>("reopen-original").disabled = !row;
    node<HTMLButtonElement>("regenerate").disabled = !row;
    node<HTMLButtonElement>("archive").disabled = !authority.ready || !row || knownArchived.has(row.id) || file?.kind !== "new" || output.artifactId !== row.values.artifact_id;
    node<HTMLButtonElement>("generate").disabled = !canWork || !currentNew;
    node<HTMLButtonElement>("save-file").disabled = !canWork || !file;
    node<HTMLButtonElement>("save-status").disabled = busy || !output.waitingForSave;
    node<HTMLButtonElement>("freeze").disabled = !canWork || !authority.ready || !currentNew || !!currentNew.dataset.issues.length
      || file?.kind !== "new" || currentNew !== file.edition;
  }

  async function load(): Promise<void> {
    clearFrozenDeliveryLabels();
    // 目录刷新可能改变可选范围。即便刷新失败也须重新核对未冻结的预览。
    invalidate();
    resetEstimateScope();
    if (authority.model?.status !== "completed") {
      loadedFor = null;
      status("请在设置完成模型配置，再打开报表与模板。");
      return;
    }
    if (CATALOG.some(entity => !authority.model?.bindings[entity])) {
      loadedFor = null;
      status("报表来源尚未完整绑定，请在设置完成兼容模型升级。");
      return;
    }
    // 公共目录先读、最后核验，让预算两表的完整读取区间落在其中。
    // 预算解码或版本核验失败时整组停用，不复用上次预算，也不拼接部分候选。
    const model = authority.model;
    const catalog = openReportWorkspace(authority);
    await catalog.read(CATALOG);
    // 公共目录中的物料名称只用于显示旧预计。物料来源由预计编辑器单独核对。
    let materials: Rows = {};
    try { materials = (await readReportWorkspace(authority, ["materials"])).rows; }
    catch { /* 缺少名称时，历史预计仍保留原物料 ID。 */ }
    let budgets: Rows = {}, unavailable = "";
    try { budgets = (await readReportWorkspace(authority, BUDGET_STORAGE)).rows; }
    catch (error) { unavailable = "预算目录暂不可用，请刷新选择项。" + message(error); }
    await catalog.verify();
    rows = { ...catalog.rows, ...materials, ...budgets };
    budgetReadError = unavailable;
    loadedFor = model;
    refreshSelectedBudget();
    refreshRolloverCatalog();
    renderChoices();
    status("");
    if (rollover && !rolloverError) {
      const draft = rollover;
      try {
        const current = await readCurrentRolloverScope(openReportWorkspace(authority), draft);
        publishRolloverScope(draft, current);
      } catch (error) {
        status(message(error), true);
      }
    }
    if (template() === "T06" && !activeProfile && !budgetProblem()) await refreshEstimateScope(true);
  }

  function invalidate(): void {
    if (view?.recordId === null) {
      view = null;
      node("preview-panel").hidden = true;
      status("筛选已变更，请重新预览新版。");
    }
    availability();
  }

  function reportSelection(dataVersion: string, snapshot: Rows, config?: BudgetConfiguration): ReportSelection {
    const scope = reportScope();
    const asOf = calendarDate(reportCutoff(config));
    const from = calendarDate(value("period-start")), to = calendarDate(value("period-end"));
    if (from > to) throw new Error("期间起始不能晚于期间结束");
    const kind = value("delivery-kind");
    const warrantyTerms: Record<string, { kind: "standard" | "special"; id: string }> = {};
    if (template() === "T05") for (const pkg of packagesInScope(rows, scope)) {
      const pick = warranty.get(pkg.id);
      if (!pick) continue;
      const [type, id] = pick.split("/");
      if ((type === "standard" || type === "special") && record(rows, type + "_terms", id)?.values.package === pkg.id)
        warrantyTerms[pkg.id] = { kind: type, id };
    }
    const code = template();
    return {
      from, to, asOf, dataVersion,
      ...scope,
      requestId: code === "T01" ? value("request") || undefined : undefined,
      deliveryKind: code === "T02" && (kind === "actual" || kind === "instruction") ? kind : undefined,
      deliveryDocumentIds: code === "T02" ? [...select("delivery-documents").selectedOptions].map(option => option.value) : undefined,
      planVersionId: checkedPlan(snapshot, { ...scope, asOf }, config),
      shippingAddressId: code === "T04" ? value("address") || undefined : undefined,
      warrantyTerms: code === "T05" ? warrantyTerms : undefined,
    };
  }

  function renderPreview(next: View): void {
    view = next;
    const data = next.edition.dataset;
    const content = node("preview-content");
    content.replaceChildren();
    const heading = doc.createElement("h3");
    heading.textContent = data.title + (next.recordId ? " · 冻结数据" : data.issues.length ? " · 缺项草稿" : " · 新版预览");
    const version = doc.createElement("p");
    version.className = "muted";
    version.textContent = "模板 " + data.templateVersion + " · 数据版本 " + data.dataVersion;
    content.append(heading, version);
    renderReportContent(content, data);
    node("preview-panel").hidden = false;
  }

  /** T06 一致快照：已保存版本先读 budget_profiles / budget_estimates，按该经版本复核的口径与预计决定链路；草稿按会话口径决定。各阶段共用版本证据。 */
  async function budgetSnapshot() {
    const workspace = openReportWorkspace(authority);
    if (activeProfile) await workspace.read(BUDGET_STORAGE);
    const current = rollover ? await verifyRolloverReview(workspace, rollover) : null;
    const budget = activeProfile ? savedBudget(workspace.rows, activeProfile) : { config: budgetDraft(), inputs: reviewedDraftInputs() };
    await workspace.read(budgetSourceEntities(budget.config, budget.inputs));
    // 单价链已经读物料；仅人工销售的物料级预计需要为核对表补读其标签。
    if (!workspace.rows.materials && budget.config.basis === "manualEstimate") {
      const scope = reportScope();
      const packages = budgetPackageIds(workspace.rows, scope, reportCutoff(budget.config));
      const hasMaterialSales = budget.inputs.some(input => input.kind === "periodSales" && input.month === budget.config.month
        && input.material !== null && (!scope.projectId || scope.projectId === input.project)
        && (packages === null || (input.package !== null && packages.has(input.package))));
      if (hasMaterialSales) await workspace.read(["materials"]);
    }
    if (current?.verify) await current.verify();
    else await workspace.verify();
    return { rows: workspace.rows, revisions: workspace.revisions, budget };
  }

  async function preview(): Promise<void> {
    // 本次读取失败时不能沿用旧预览生成或冻结新版，已生成文件仍可单独保存。
    invalidate();
    status("正在读取报表来源…");
    const code = template();
    if (code === "T06") checkEstimateEditor();
    const read = code === "T01" || code === "T05" ? [...invoiceReadEntities, "parties", "standard_terms", "standard_stages", "special_terms", "special_stages"]
      : deliveryReportEntities;
    const snapshot = code === "T06" ? await budgetSnapshot() : { ...await readReportWorkspace(authority, read), budget: null };
    const budget = snapshot.budget;
    const selection = reportSelection(crypto.randomUUID(), snapshot.rows, budget?.config);
    const builders = { T01: buildInvoiceNoticeReport, T02: buildDeliveryNoteReport, T03: buildDeliveryCalendarReport,
      T04: buildDispatchListReport, T05: buildPackageInvoiceReport };
    const data = code === "T06" && budget ? buildBudgetReport(snapshot.rows, selection, budget.config, budget.inputs)
      : code !== "T06" ? builders[code](snapshot.rows, selection) : null;
    if (!data) throw new Error("预算口径未就绪，请重新选择版本。");
    const missing = budget && !activeProfile ? ["预算配置与预计须经宿主确认，当前为会话草稿"] : [];
    renderPreview({ edition: { dataset: missing.length ? { ...data, issues: [...data.issues, ...missing] } : data,
      selection, revisions: snapshot.revisions }, recordId: null });
    status(data.issues.length || missing.length ? "预览已更新，缺项请见报表。" : "预览已更新，可生成 XLSX 新版。");
    node("preview-panel").focus();
  }


  // 失效关联不能回落到占位项。空包件、空物料在期间预计中代表更大的合法范围。
  function markInvalid(field: HTMLSelectElement, invalid: boolean): void {
    if (invalid) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
  }

  function reference(field: HTMLSelectElement, choices: readonly Choice[], placeholder: string, name: string, selected = field.value): boolean {
    const missing = !!selected && !choices.some(([id]) => id === selected);
    setOptions(field, missing ? [...choices, [selected, "原选" + name + "已失效，请重选"]] : choices, placeholder, selected);
    field.selectedOptions[0].disabled = missing;
    markInvalid(field, missing);
    return !missing;
  }

  function renderBudgetProfiles(): void {
    const choices = rowChoices(records(rows, "budget_profiles"), row =>
      [row.values.month, row.values.label, row.values.version_key].filter(Boolean).join(" · "));
    if (budgetReadError && activeProfile) choices.push([activeProfile, "已选版本（待读取）"]);
    reference(select("budget-profile"), choices, "未保存草稿", "预算版本", activeProfile);
    const issue = budgetProblem();
    if (issue) markInvalid(select("budget-profile"), true);
    node("budget-error").hidden = !issue;
    node("budget-error").textContent = issue;
    node("budget-editor").hidden = !!issue && !!activeProfile;
    renderBudgetRollover();
  }

  function renderRolloverSummary(): void {
    if (!rollover) return;
    const { source, month } = rollover;
    node("budget-rollover-summary").textContent = "来源 " + source.config.month + " · " + source.config.label
      + " · " + source.config.versionKey + " → 目标 " + month + " · 来源 " + source.inputs.length + " 条，草稿 " + draftInputs.length + " 条";
  }

  function renderBudgetRollover(): void {
    for (const id of ["budget-rollover", "budget-rollover-basis-label", "budget-rollover-confirm-label", "budget-rollover-cancel"])
      node(id).hidden = !rollover;
    node<HTMLInputElement>("budget-month").readOnly = !!rollover;
    node<HTMLInputElement>("budget-revision").readOnly = !!rollover;
    node<HTMLInputElement>("estimate-basis").placeholder = rollover ? "留空使用整批新依据" : "";
    const sourcePanel = node("budget-rollover-source");
    const sourceRows = node("budget-rollover-source-rows");
    const notice = node("budget-rollover-error");
    notice.hidden = !rolloverError && !rolloverScopeNotice;
    notice.textContent = rolloverError || rolloverScopeNotice;
    sourcePanel.hidden = !!rolloverError;
    if (!rollover || rolloverError) {
      sourceRows.replaceChildren();
      node("budget-rollover-source-config").textContent = "";
      if (!rollover) node("budget-rollover-summary").textContent = "";
      else renderRolloverSummary();
      return;
    }
    renderRolloverSummary();
    const config = rollover.source.config;
    const metadata = [
      ["salesBasis", config.basis], ["taxBasis", config.taxBasis], ["currency", config.currency],
      ["displayUnit", config.displayUnit], ["cutoff", config.cutoff],
    ] as const;
    node("budget-rollover-source-config").textContent = metadata.map(([key, value]) => displayMetadata([key, value ?? "null"]).join(" ")).join(" · ");
    renderEstimateTable(sourceRows, rollover.source.inputs, false);
  }

  function usesMaterial(kind: string, pkg: string | null): boolean {
    return kind === "unitCost" || (kind === "periodSales" && !!pkg);
  }

  function renderEstimateChoices(item?: BudgetEstimate): void {
    const project = item ? item.project ?? "" : value("estimate-project");
    const pkg = item ? item.package ?? "" : value("estimate-package");
    const material = item ? item.material ?? "" : value("estimate-material");
    const byUnit = value("estimate-kind") === "unitCost";
    const current = estimateScope?.rows ?? (rollover ? rolloverScope?.rows ?? {} : rows);
    const packages = records(current, "packages").filter(row => !!project && row.values.project === project);
    const choices = estimateScope ? budgetMaterialChoices(estimateScope.rows, project, pkg) : [];
    const materialChoices: Choice[] = choices.map(({ row, draft, confirmed }) =>
      [row.id, label(row) + "（" + [draft && "包件物料草稿", confirmed && "确认义务"].filter(Boolean).join("、") + "）"]);
    reference(select("estimate-project"), rowChoices(records(current, "projects")), "请选择项目", "项目", project);
    reference(select("estimate-package"), rowChoices(packages), byUnit ? "请选择包件" : "整个项目", "包件", pkg);
    // 临时切换类型只隐藏物料。保留原 ID，直到用户明确重选。
    reference(select("estimate-material"), materialChoices, byUnit ? "请选择物料" : "整个包件", "物料", material);
    renderEstimateEntryState();
  }

  function estimateAmountUnit(byUnit: boolean, currency: string): string {
    return (currency || "所选币种") + (byUnit ? " 主单位" : " 最小单位整数");
  }

  function estimateAmountIssue(): string {
    if (!estimateAmount) return "";
    if (estimateAmount.byUnit === (value("estimate-kind") === "unitCost")
      && (!estimateAmount.currency || estimateAmount.currency === value("budget-currency"))) return "";
    return "原数值按 " + estimateAmountUnit(estimateAmount.byUnit, estimateAmount.currency)
      + "录入。请切回原口径，或按当前币种和单位重新输入数值。";
  }

  function renderEstimateEntryState(): void {
    const kind = value("estimate-kind"), pkg = value("estimate-package");
    const byUnit = kind === "unitCost", showMaterial = usesMaterial(kind, pkg);
    const needsScope = showMaterial && !!value("estimate-project") && !!pkg;
    const checking = needsScope && estimateScopeLoading;
    const scopeIssue = needsScope ? estimateScopeError || estimateScope?.sourceError || "" : "";
    const valid = !select("estimate-project").hasAttribute("aria-invalid") && !select("estimate-package").hasAttribute("aria-invalid")
      && (!showMaterial || !select("estimate-material").hasAttribute("aria-invalid"));
    const amountUnit = estimateAmountUnit(byUnit, value("budget-currency"));
    const amountIssue = estimateAmountIssue();
    node("estimate-material-label").hidden = !showMaterial;
    node("estimate-amount-label").querySelector("span")!.textContent = (byUnit ? "成本单价" : "期间预计") + "（" + amountUnit + "）";
    node<HTMLInputElement>("estimate-amount").inputMode = byUnit ? "decimal" : "numeric";
    const scopeWarning = checking ? "正在读取当前包件物料依据。"
      : scopeIssue || (valid ? "" : "原选范围已失效。请刷新选择项后重选标记项，再加入或更新预计。");
    node("estimate-warning").textContent = [scopeWarning, amountIssue].filter(Boolean).join(" ");
    node("estimate-warning").hidden = !scopeWarning && !amountIssue;
    node<HTMLButtonElement>("estimate-add").disabled = !valid || checking || (byUnit && !value("estimate-material")) || !!amountIssue;
    updateEstimateCancel();
  }

  function resetEstimateScope(reuse = false): void {
    ++estimateRead;
    if (!reuse) estimateScope = null;
    estimateScopeError = "";
    estimateScopeLoading = false;
    renderEstimateChoices();
  }

  function setDraftScopeIssues(current: Rows, sourceError: string): void {
    draftScopeIssues.clear();
    if (rollover && !rolloverScope) {
      renderEstimates(draftInputs);
      return;
    }
    for (const item of draftInputs) {
      const issue = budgetEstimateScopeIssue(rolloverScope?.rows ?? current, item, rolloverScope?.sourceError ?? sourceError);
      if (issue) draftScopeIssues.set(item.id, issue);
    }
    renderEstimates(draftInputs);
  }

  function needsEstimateScope(reviewDraft: boolean): boolean {
    const pkg = value("estimate-package");
    const editorNeedsMaterial = !!value("estimate-project") && !!pkg && usesMaterial(value("estimate-kind"), pkg);
    return editorNeedsMaterial || (reviewDraft && draftInputs.some(item => !!item.material));
  }

  function onEstimateScopeChange(reviewDraft: boolean, reuse = false): void {
    if (needsEstimateScope(reviewDraft)) {
      void act(async () => { await refreshEstimateScope(reviewDraft, reuse); });
      return;
    }
    // 无需宿主读取时同步重绘，不让空事务把新切入模板的预览暂时锁住。
    resetEstimateScope(reuse);
    if (reviewDraft) setDraftScopeIssues(rows, "");
  }

  async function refreshEstimateScope(reviewDraft = false, reuse = false): Promise<boolean> {
    const request = ++estimateRead, model = authority.model;
    const needed = needsEstimateScope(reviewDraft);
    const previous = reuse ? estimateScope : null;
    estimateScope = needed ? null : previous;
    estimateScopeError = "";
    estimateScopeLoading = needed;
    renderEstimateChoices();
    if (!needed) {
      if (reviewDraft) setDraftScopeIssues(rows, "");
      return true;
    }
    const isCurrent = () => request === estimateRead && model === authority.model;
    try {
      // 同一范围切换类型或物料时先核对版本，版本不一致才重新读取。
      let current = null;
      if (previous?.verify) {
        try { await previous.verify(); current = previous; }
        catch { /* 复核失败时重新读取，旧候选保持隐藏。 */ }
      }
      if (!isCurrent()) return false;
      current ??= await readBudgetEstimateScope(authority);
      if (!isCurrent()) return false;
      estimateScope = current;
      if (reviewDraft) setDraftScopeIssues(current.rows, current.sourceError);
    } catch (error) {
      if (!isCurrent()) return false;
      estimateScopeError = "包件物料依据暂不可用，请刷新选择项，或在设置核对来源绑定。" + message(error);
      if (reviewDraft && !rollover) {
        for (const item of draftInputs) if (item.material) draftScopeIssues.set(item.id, estimateScopeError);
        renderEstimates(draftInputs);
      }
    } finally {
      if (isCurrent()) {
        estimateScopeLoading = false;
        renderEstimateChoices();
      }
    }
    return isCurrent();
  }

  function budgetDraft(): BudgetConfiguration {
    const revision = value("budget-revision");
    return {
      id: "budget-draft", digest: null, state: "draft", versionKey: "budget-" + (value("budget-month") || "pending") + "-r" + (revision || "pending"),
      label: optional(value("budget-label")) ?? "预算口径草稿",
      basis: optional(value("budget-basis")) as BudgetConfiguration["basis"], taxBasis: optional(value("budget-tax")) as BudgetConfiguration["taxBasis"],
      currency: optional(value("budget-currency")), displayUnit: optional(value("budget-unit")) as BudgetConfiguration["displayUnit"],
      month: optional(value("budget-month")), cutoff: optional(value("budget-cutoff")),
    };
  }

  function savedBudget(sourceRows: Rows, id: string) {
    const saved = record(sourceRows, "budget_profiles", id);
    if (!saved) throw new Error("所选预算版本已无法读取，请刷新后重选");
    return { ...readBudgetProfile(saved, records(sourceRows, "budget_estimates")), revision: Number(saved.values.revision) };
  }

  function refreshSelectedBudget(): void {
    profileError = "";
    // 草稿保留输入和编辑中的行，仅用本次核验过的目录更新表格与操作名称。
    if (!activeProfile) return renderEstimates(draftInputs);
    if (budgetReadError) return renderEstimates([]);
    // 预算版本内容损坏不应阻断其他模板更新目录。保留原选择，隐藏旧值，待刷新或重选。
    let profile;
    try { profile = savedBudget(rows, activeProfile); }
    catch (error) {
      profileError = "所选预算版本暂不可用，请刷新或改选其他版本。" + message(error);
      renderEstimates([]);
      return;
    }
    writeBudgetFields(profile.config, profile.revision);
    renderEstimates(profile.inputs);
  }

  function setMonthRange(value: string): void {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return;
    const { from, to } = budgetMonthRange(value);
    input("period-start").value = from;
    input("period-end").value = to;
  }

  function pendingEstimate(): boolean {
    return !activeProfile && (estimateId !== null || estimateSelectionEdited || !!value("estimate-amount").trim() || !!value("estimate-basis").trim());
  }
  function updateEstimateCancel(): void {
    node("estimate-cancel").hidden = !pendingEstimate() && node("estimate-warning").hidden;
  }

  function changeEstimate(item: BudgetEstimate, action: "edit" | "remove", origin: HTMLButtonElement, apply: () => void | Promise<void>): void {
    const removing = action === "remove";
    if (!pendingEstimate() || (removing && item.id !== estimateId)) {
      void apply();
      return;
    }
    confirmDiscard(async () => { await apply(); return true; }, origin, {
      label: "未更新的预计", cancel: "保留本行输入", confirm: removing ? "放弃并移除" : "放弃并编辑",
      text: removing ? "移除本行将同时丢弃未更新的范围、预计金额和依据。是否继续？"
        : "本行预计尚未加入或更新。继续编辑所选预计将丢弃本行输入。是否继续？",
    });
  }

  function renderEstimates(estimates: readonly BudgetEstimate[]): void {
    renderEstimateTable(node("estimates"), estimates, !activeProfile);
    renderRolloverSummary();
  }

  function estimateScopeDetails(current: Rows) {
    const projects = byId(records(current, "projects")), packages = byId(records(current, "packages")), materials = byId(records(current, "materials"));
    return (item: BudgetEstimate) => {
      const material = item.material ? materials.get(item.material) : undefined;
      return {
        project: item.project && (projects.has(item.project) ? label(projects.get(item.project)) : rollover ? item.project : "待补"),
        package: item.package && (packages.has(item.package) ? label(packages.get(item.package)) : rollover ? item.package : "待补"),
        material: item.material && (material ? label(material) : item.material),
        unit: optional(material?.values.unit),
      };
    };
  }

  function renderEstimateTable(target: HTMLElement, estimates: readonly BudgetEstimate[], editable: boolean): void {
    target.replaceChildren();
    target.hidden = !estimates.length;
    if (!estimates.length) return;
    const table = tableFor(["类型", "项目 / 包件 / 物料", "月份", "币种", "数值单位", "精确数值", "依据", ...(editable ? ["操作"] : [])], doc);
    const body = table.createTBody();
    const current = rollover ? rolloverScope?.rows ?? {} : editable && estimateScope ? estimateScope.rows : rows;
    const details = estimateScopeDetails(current);
    for (const item of estimates) {
      const tr = body.insertRow();
      const displayed = details(item);
      const scope = [displayed.project, displayed.package, displayed.material].filter(Boolean).join(" / ");
      const amount = item.unitCost ?? item.periodMinor;
      const issue = editable && draftScopeIssues.get(item.id);
      const byUnit = item.kind === "unitCost";
      const materialUnit = displayed.unit;
      const unit = estimateAmountUnit(byUnit, item.currency) + (byUnit ? " / 同格计量单位" : "");
      const scopeText = materialUnit ? scope + "（物料当前单位 " + materialUnit + "）" : scope;
      addCells(tr, [ESTIMATE_LABELS[item.kind], issue ? scopeText + " · " + issue : scopeText, item.month, item.currency, unit,
        amount === null ? null : { number: amount }, item.basis ?? (editable && rollover ? "整批新依据" : null)]);
      if (!editable) continue;
      const controls = tr.insertCell();
      const edit = doc.createElement("button");
      const remove = doc.createElement("button");
      edit.type = remove.type = "button";
      edit.textContent = "编辑";
      remove.textContent = "移除";
      edit.setAttribute("aria-label", "编辑 " + scope + " " + ESTIMATE_LABELS[item.kind]);
      remove.setAttribute("aria-label", "移除 " + scope + " " + ESTIMATE_LABELS[item.kind]);
      edit.onclick = () => changeEstimate(item, "edit", edit, async () => {
        estimateId = item.id;
        input("estimate-kind").value = item.kind;
        estimateScope = null;
        input("estimate-amount").value = amount ?? "";
        input("estimate-basis").value = item.basis ?? "";
        estimateAmount = amount === null ? null : { amount, currency: item.currency, byUnit: item.kind === "unitCost" };
        renderEstimateChoices(item);
        node("estimate-add").textContent = "更新预计";
        mark(true);
        await act(async () => { await refreshEstimateScope(); });
        input("estimate-amount").focus();
      });
      remove.onclick = () => changeEstimate(item, "remove", remove, () => {
        draftInputs = draftInputs.filter(estimate => estimate.id !== item.id);
        if (rollover) rolloverConfirm.checked = false;
        draftScopeIssues.delete(item.id);
        if (estimateId === item.id) clearEstimate();
        renderEstimates(draftInputs);
        mark(true);
        invalidate();
      });
      controls.append(edit, remove);
    }
    target.append(table);
  }

  function clearEstimate(keepSelection = false): void {
    estimateId = null;
    estimateSelectionEdited = false;
    estimateAmount = null;
    input("estimate-amount").value = "";
    input("estimate-basis").value = "";
    if (!keepSelection) {
      select("estimate-kind").selectedIndex = 0;
      for (const key of ["estimate-project", "estimate-package", "estimate-material"]) select(key).value = "";
      resetEstimateScope();
    } else renderEstimateEntryState();
    node("estimate-add").textContent = "加入预计";
    node("estimate-cancel").hidden = true;
  }

  function estimateFromEditor(): BudgetEstimate {
    const { id, month, currency } = budgetDraft();
    if (!month || !currency) throw new Error("请先选择预算月份和币种");
    const amountIssue = estimateAmountIssue();
    if (amountIssue) throw new Error(amountIssue);
    const kind = value("estimate-kind") as BudgetEstimate["kind"];
    const project = optional(value("estimate-project")), pkg = optional(value("estimate-package"));
    const material = usesMaterial(kind, pkg) ? optional(value("estimate-material")) : null;
    const amount = optional(value("estimate-amount")), basis = optional(value("estimate-basis"));
    if (!amount || (!basis && !rollover)) throw new Error(rollover ? "请输入预计数值" : "请输入预计数值和依据");
    const scope = budgetScopeKey(budgetScopeOf({ project, package: pkg, material }));
    return { id: estimateId ?? crypto.randomUUID(), digest: null, profile: id, kind, scopeKey: scope, month, currency,
      unitCost: kind === "unitCost" ? amount : null, periodMinor: kind === "unitCost" ? null : amount, basis, project, package: pkg, material };
  }

  function writeBudgetFields(config: BudgetConfiguration, revision: number): void {
    input("budget-label").value = config.label;
    input("budget-revision").value = String(revision);
    input("budget-basis").value = config.basis ?? "";
    input("budget-tax").value = config.taxBasis ?? "";
    input("budget-currency").value = config.currency ?? "";
    input("budget-unit").value = config.displayUnit ?? "";
    input("budget-month").value = config.month ?? "";
    input("budget-cutoff").value = config.cutoff ?? "";
  }

  function clearRollover(): void {
    rollover = null;
    rolloverError = "";
    rolloverScope = null;
    rolloverScopeNotice = "";
    input("budget-rollover-basis").value = "";
    rolloverConfirm.checked = false;
    node<HTMLDetailsElement>("budget-rollover-source").open = false;
  }

  function clear(): void {
    clearRollover();
    activeProfile = "";
    profileError = "";
    renderBudgetProfiles();
    draftInputs = [];
    draftScopeIssues.clear();
    for (const key of ["label", "revision", "basis", "tax", "currency", "unit", "month", "cutoff"]) input("budget-" + key).value = "";
    clearEstimate();
    renderEstimates(draftInputs);
    renderPlanChoices();
    mark(false);
    invalidate();
  }

  function selectBudget(id: string, revise = false, sourceRows = rows): void {
    if (!id) return clear();
    const { config, inputs, revision } = savedBudget(sourceRows, id);
    clearRollover();
    activeProfile = revise ? "" : id;
    profileError = "";
    renderBudgetProfiles();
    const latest = Math.max(0, ...records(sourceRows, "budget_profiles").filter(row => row.values.month === config.month).map(row => Number(row.values.revision) || 0));
    writeBudgetFields(config, revise ? latest + 1 : revision);
    renderPlanChoices();
    if (config.month) setMonthRange(config.month);
    draftInputs = revise ? inputs.map(item => ({ ...item, digest: null, profile: "budget-draft" })) : [];
    draftScopeIssues.clear();
    clearEstimate();
    renderEstimates(revise ? draftInputs : inputs);
    mark(revise);
    invalidate();
  }

  async function reviseBudget(): Promise<void> {
    const current = await readReportWorkspace(authority, BUDGET_STORAGE);
    selectBudget(activeProfile, true, current.rows);
    await refreshEstimateScope(true);
  }

  function rolloverRevision(current: Rows, draft: Rollover): number {
    verifyBudgetRolloverSource(current, draft.source);
    return nextBudgetRevision(records(current, "budget_profiles"), draft.month);
  }

  function refreshRolloverCatalog(): void {
    if (!rollover) return;
    rolloverError = budgetReadError;
    if (!rolloverError) {
      try {
        const revision = String(rolloverRevision(rows, rollover));
        if (revision !== value("budget-revision")) rolloverConfirm.checked = false;
        input("budget-revision").value = revision;
      } catch (error) {
        rolloverError = message(error);
      }
    }
    if (rolloverError) dropRolloverScope("");
  }

  function checkRolloverCatalog(current: Rows, draft: Rollover): void {
    if (rolloverRevision(current, draft) !== Number(value("budget-revision")))
      throw new Error("目标月已有新版本或版本已变化，请刷新选择项并重新核对修订序号");
  }

  function readDraftEstimateScope(workspace: ReportWorkspace, source: readonly BudgetEstimate[], estimates: readonly BudgetEstimate[]) {
    const materialInputs = [...source, ...estimates].filter(item => !!item.material);
    return readBudgetEstimateScope(authority, workspace, () => !!materialInputs.length,
      current => materialInputs.some(item => !!budgetEstimateScopeIssue(current, item)));
  }

  function checkRolloverScopes(current: EstimateScope, estimates: readonly BudgetEstimate[],
    label: string): void {
    for (const item of estimates) {
      const issue = budgetEstimateScopeIssue(current.rows, item, current.sourceError);
      if (issue) throw new Error(label + "的范围待核对。" + issue);
    }
  }

  function dropRolloverScope(notice: string): void {
    rolloverScope = null;
    rolloverScopeNotice = notice;
    rolloverConfirm.checked = false;
    renderBudgetRollover();
    setDraftScopeIssues({}, notice);
    renderEstimateChoices();
    invalidate();
  }

  async function readCurrentRolloverScope(workspace: ReportWorkspace, draft: Rollover,
    inputs: readonly BudgetEstimate[] = draftInputs): Promise<EstimateScope> {
    try {
      return await readDraftEstimateScope(workspace, draft.source.inputs, inputs);
    } catch (error) {
      const notice = "下月预算范围资料暂不可读取，请刷新后重新核对。" + message(error);
      dropRolloverScope(notice);
      throw new Error(notice);
    }
  }

  function publishRolloverScope(draft: Rollover, current: EstimateScope): boolean {
    const previous = rolloverScope;
    const currentDetails = estimateScopeDetails(current.rows);
    const priorDetails = estimateScopeDetails(previous?.rows ?? {});
    const changed = !previous || [...draft.source.inputs, ...draftInputs].some(item =>
      JSON.stringify(currentDetails(item)) !== JSON.stringify(priorDetails(item))
      || budgetEstimateScopeIssue(current.rows, item, current.sourceError) !== budgetEstimateScopeIssue(previous.rows, item, previous.sourceError));
    rolloverScope = current;
    if (changed) {
      rolloverConfirm.checked = false;
      rolloverScopeNotice = "预算范围资料已更新，请重新核对来源与下月预计。";
      invalidate();
    }
    renderBudgetRollover();
    setDraftScopeIssues(current.rows, current.sourceError);
    renderEstimateChoices();
    return changed;
  }

  async function verifyRolloverReview(workspace: ReportWorkspace, draft: Rollover): Promise<EstimateScope> {
    try {
      await workspace.read(BUDGET_STORAGE);
    } catch (error) {
      const notice = "来源预算暂不可读取，请刷新后重新核对。" + message(error);
      dropRolloverScope(notice);
      throw new Error(notice);
    }
    try {
      checkRolloverCatalog(workspace.rows, draft);
    } catch (error) {
      rolloverConfirm.checked = false;
      invalidate();
      throw error;
    }
    const current = await readCurrentRolloverScope(workspace, draft);
    const changed = publishRolloverScope(draft, current);
    checkRolloverScopes(current, draft.source.inputs, "来源预算");
    checkRolloverScopes(current, draftInputs, "下月预计");
    if (changed) throw new Error(rolloverScopeNotice);
    return current;
  }

  function reviewedDraftInputs(): readonly BudgetEstimate[] {
    if (!rollover) return draftInputs;
    const { month } = rollover;
    const currency = value("budget-currency");
    if (value("budget-month") !== month)
      throw new Error("下月草稿须保留目标月，请取消后重新选择来源预算");
    if (draftInputs.some(item => item.month !== month || item.currency !== currency))
      throw new Error("各条预计须与本次预算月份和币种一致");
    const batchBasis = optional(value("budget-rollover-basis"));
    if (!batchBasis && draftInputs.some(item => !item.basis?.trim()))
      throw new Error("请输入整批新依据，或为所有预计填写本月的新依据");
    if (!rolloverConfirm.checked)
      throw new Error("请先核对并确认目标月份、口径、事实截至日及本月预计");
    if (!optional(value("budget-cutoff"))) throw new Error("请填写新预算的事实截至日");
    return draftInputs.map(item => item.basis ? item : { ...item, basis: batchBasis });
  }

  async function startBudgetRollover(): Promise<void> {
    const id = activeProfile;
    const source = readBudgetRolloverSource(rows, id);
    const month = nextBudgetMonth(source.config.month);
    const draft = { source, month };
    const workspace = openReportWorkspace(authority);
    await workspace.read(BUDGET_STORAGE);
    const revision = rolloverRevision(workspace.rows, draft);
    const current = await readDraftEstimateScope(workspace, source.inputs, []);
    checkRolloverScopes(current, source.inputs, "来源预算");
    if (activeProfile !== id) throw new Error("所选预算已变化，请重新选择起草来源");

    rollover = draft;
    rolloverScope = current;
    activeProfile = "";
    profileError = "";
    draftInputs = rolloverBudgetEstimates(source, month, "budget-draft");
    draftScopeIssues.clear();
    writeBudgetFields({ ...source.config, label: "", month, cutoff: null }, revision);
    setMonthRange(month);
    clearEstimate();
    renderBudgetProfiles();
    renderEstimates(draftInputs);
    renderPlanChoices();
    mark(true);
    invalidate();
    input("budget-label").focus();
  }

  async function discardBudgetRollover(draft: Rollover): Promise<void> {
    if (rollover !== draft || authority.pending !== null || output.waitingForSave) return;
    clear();
    const current = await readReportWorkspace(authority, BUDGET_STORAGE).catch(error => {
      rows = { ...rows, budget_profiles: [], budget_estimates: [] };
      budgetReadError = "预算目录暂不可用，请刷新选择项。" + message(error);
      renderBudgetProfiles();
      status("已取消下月草稿，来源预算暂不可读取。" + message(error), true);
      return null;
    });
    if (!current) return;
    rows = { ...rows, ...current.rows };
    budgetReadError = "";
    try {
      selectBudget(draft.source.config.id);
      status("已取消下月草稿并返回来源预算。");
    } catch (error) {
      renderBudgetProfiles();
      status("已取消下月草稿，来源预算暂不可读取。" + message(error), true);
    }
  }

  function checkEstimateEditor(): void {
    if (pendingEstimate())
      throw new Error(estimateAmountIssue() || "成本或期间预计有未加入的编辑，请先加入、更新或取消本行");
  }

  function appliedRecord(result: TransactionApplied, entity: string): string {
    const tableId = authority.model?.bindings[entity]?.tableId;
    const entry = result.receipt.rows.find(row => row.tableId === tableId && row.operation === "insert");
    if (!entry) throw new Error("提交回执未包含 " + entity + " 新记录");
    return entry.recordId;
  }

  async function saveBudget(): Promise<void> {
    checkEstimateEditor();
    const config = budgetDraft();
    if (!optional(value("budget-label")) || !config.basis || !config.taxBasis || !config.currency || !config.displayUnit || !config.month || !config.cutoff)
      throw new Error("请补齐预算版本说明、销售依据、税口径、币种、金额单位、月份和事实截至日");
    const revision = Number(value("budget-revision"));
    const workspace = openReportWorkspace(authority);
    const reviewedScope = rollover ? await verifyRolloverReview(workspace, rollover) : null;
    const estimates = reviewedDraftInputs();
    if (estimates.some(item => item.month !== config.month || item.currency !== config.currency)) throw new Error("各条预计须与本次预算月份和币种一致");
    if (!reviewedScope) await workspace.read(BUDGET_STORAGE);
    const current = reviewedScope ?? await readDraftEstimateScope(workspace, [], estimates);
    setDraftScopeIssues(current.rows, current.sourceError);
    const plan = saveBudgetProfile(config, revision, estimates, current.rows, current.sourceError);
    await prepare(plan, async result => {
      // applied 已确定新版本。即使随后目录不可读，也不能继续提交原草稿。
      activeProfile = appliedRecord(result, "budget_profiles");
      clearRollover();
      draftInputs = [];
      draftScopeIssues.clear();
      clearEstimate();
      mark(false);
      const reload = "预算已保存，请刷新选择项读取已保存版本。";
      profileError = reload;
      renderBudgetProfiles();
      renderEstimates([]);
      await load();
      status(budgetProblem() ? reload : "预算配置及全部预计已保存，可预览此确认版本。");
    });
    status("配置与预计的事务预览已就绪。请到设置确认保存。");
  }

  async function readFrozen(id: string): Promise<View> {
    const snapshot = await readReportWorkspace(authority, ["report_editions", "report_parts"]);
    const row = record(snapshot.rows, "report_editions", id);
    if (!row || row.values.state !== "frozen") throw new Error("请选择可读取的冻结版本");
    return { edition: await readEdition(row, records(snapshot.rows, "report_parts")), recordId: row.id };
  }

  function cancelFrozenDeliveryRead(): void {
    ++frozenDeliveryRequest;
    if (node("feedback").textContent === readingFrozenDeliveryLabels) status("");
  }

  function clearFrozenDeliveryLabels(): void {
    cancelFrozenDeliveryRead();
    if (!frozenDeliveryLabels.size) return;
    frozenDeliveryLabels.clear();
    renderEditionChoices();
  }

  async function loadFrozenDeliveryLabels(): Promise<void> {
    const selected = editionRow(), month = t02CutoffMonth(selected), model = authority.model;
    if (!selected || !month || model !== loadedFor) return;
    clearFrozenDeliveryLabels();
    const request = frozenDeliveryRequest;
    const current = () => authority.model === model && request === frozenDeliveryRequest && value("edition") === selected.id;
    const monthRows = (source: Rows) => records(source, "report_editions").filter(row => t02CutoffMonth(row) === month);
    const shown = byId(monthRows(rows));
    status(readingFrozenDeliveryLabels);
    try {
      const snapshot = openReportWorkspace(authority);
      await snapshot.read(["report_editions"]);
      if (!current()) return;
      const candidates = monthRows(snapshot.rows);
      if (candidates.length !== shown.size || candidates.some(row => row.digest !== shown.get(row.id)?.digest))
        throw new Error("冻结版本目录已变更，请刷新选择项后重新核对。");
      await snapshot.read(["report_parts"]);
      if (!current()) return;
      await snapshot.verify();
      if (!current()) return;
      const parts = groupBy(records(snapshot.rows, "report_parts"), row => typeof row.values.edition === "string" ? row.values.edition : null);
      const labels = new Map<string, string>();
      let verified = 0;
      for (const row of candidates) {
        let summary: string | null = null;
        try {
          if (row.values.template_version === "1.0.0") summary = frozenDeliverySummary(await readEdition(row, parts.get(row.id) ?? []));
        } catch { /* 单版分段不可读时，保留可操作的版本选项。 */ }
        if (!current()) return;
        if (summary !== null) verified += 1;
        labels.set(row.id, summary ?? "冻结单号不可用");
      }
      for (const [id, summary] of labels) frozenDeliveryLabels.set(id, summary);
      renderEditionChoices();
      status(month + " 冻结单号已核对 " + verified + " / " + candidates.length + " 版。");
    } catch (error) {
      if (current()) throw error;
    }
  }

  async function refreshEditions(): Promise<void> {
    clearFrozenDeliveryLabels();
    const snapshot = await readReportWorkspace(authority, ["report_editions"]);
    rows = { ...rows, report_editions: snapshot.rows.report_editions };
    renderEditionChoices();
  }

  function verifyFrozenTarget(id: string, model: Authority["model"]): void {
    if (authority.model !== model || value("edition") !== id) throw new Error("冻结版本选择已变更，请重新选择");
  }

  async function showFrozen(): Promise<void> {
    const id = value("edition"), model = authority.model;
    const next = await readFrozen(id);
    verifyFrozenTarget(id, model);
    renderPreview(next);
    status("已读取冻结数据和签发时来源版本。");
    node("preview-panel").focus();
  }

  async function compare(): Promise<void> {
    const baseline = value("compare-with"), candidate = value("edition"), model = authority.model;
    if (!candidate || !baseline || candidate === baseline) throw new Error("请选择两个不同的冻结预算版本");
    const snapshot = await readReportWorkspace(authority, ["report_editions", "report_parts"]);
    const parts = records(snapshot.rows, "report_parts");
    const read = (id: string) => {
      const row = record(snapshot.rows, "report_editions", id);
      if (!row || row.values.state !== "frozen") throw new Error("预算比较须使用可读取的冻结版本");
      return readEdition(row, parts);
    };
    const [before, after] = await Promise.all([read(baseline), read(candidate)]);
    verifyFrozenTarget(candidate, model);
    if (value("compare-with") !== baseline) throw new Error("基准版本选择已变更，请重新选择");
    const result = compareFrozenBudget(before, after);
    const table = tableFor(["项目", "基准销售", "本版销售", "销售变化", "基准成本", "本版成本", "成本变化"], doc);
    const body = table.createTBody();
    for (const cols of result) addCells(body.insertRow(), cols);
    const target = node("comparison");
    target.replaceChildren(table);
    target.hidden = false;
    target.focus();
  }

  function fileState(detail: string): void {
    node("file-state").textContent = detail;
  }

  async function createFile(kind: "new" | "regenerated"): Promise<void> {
    const id = value("edition"), model = authority.model;
    const target = kind === "new" ? view : await readFrozen(id);
    if (!target || (kind === "new" && target.recordId !== null)) throw new Error("请先预览新版");
    if (kind === "regenerated") verifyFrozenTarget(id, model);
    await output.generate(target.edition.dataset);
    file = { kind, edition: target.edition };
    renderEditionChoices();
    if (kind === "regenerated") renderPreview(target);
    fileState(kind === "regenerated" ? "已从冻结数据重新生成文件。"
      : target.edition.dataset.issues.length ? "已生成 XLSX 草稿，可保存。"
      : "已生成 XLSX 新版，可保存或预览冻结。");
  }

  function describeReceipt(receipt: SurfaceOutputReceipt): void {
    if (receipt.state === "pending") fileState("保存结果待核对。请查询原保存请求。");
    else if (receipt.state === "cancelled") fileState("宿主已取消保存。当前文件可再次保存。");
    else if (receipt.state === "failed") fileState("宿主未能保存文件" + (receipt.error ? "（" + receipt.error.code + "）" : "") + "。");
    else {
      const description = file?.kind === "original" ? "归档原件" : file?.kind === "regenerated" ? "从冻结数据重新生成的文件" : "文件";
      fileState(description + "已保存 · " + receipt.displayName);
    }
  }

  async function saveFile(track = false): Promise<void> {
    try { describeReceipt(await (track ? output.status() : output.save())); }
    catch (error) {
      if (!output.waitingForSave) throw error;
      fileState("保存结果未知。保留原保存请求，请查询原请求状态。");
    }
  }

  async function freeze(): Promise<void> {
    const artifact = output.artifactId;
    if (!view || view.recordId !== null || !artifact || file?.kind !== "new" || file.edition !== view.edition)
      throw new Error("请先生成当前预览的新版文件");
    const edition = view.edition, source = file, model = authority.model;
    status("正在核对工作区记录和历史版本的占用，请稍候。");
    const plan = await freezeEdition(edition, artifact);
    try { await checkFreezeWorkspace(authority, plan); }
    catch (error) { throw new Error("签发容量核对未通过，当前文件仍可保存。" + message(error)); }
    if (authority.model !== model || view?.edition !== edition || view.recordId !== null || file !== source
      || output.artifactId !== artifact || output.waitingForSave || authority.pending !== null || !authority.ready)
      throw new Error("冻结目标已变更，请核对当前新版文件后重试");
    await prepare(plan, async result => {
      const id = appliedRecord(result, "report_editions");
      // 保护标识先于可能失败的历史刷新：冻结事务已应用，当前原件即受保护。
      file = { kind: "new", edition, originalOf: id };
      renderPreview({ edition, recordId: id });
      await refreshEditions();
      select("edition").value = id;
      renderEditionChoices();
      fileState("冻结版本已保存。可将当前原件归档到该版本。");
    });
    status("已核对本插件的当前占用，后续写入仍由宿主按实际情况校验。");
    fileState("冻结事务已预览。请到设置确认保存。");
  }

  async function archive(): Promise<void> {
    const id = value("edition");
    await refreshEditions();
    const fresh = record(rows, "report_editions", id);
    const binding = authority.model?.bindings.report_editions;
    if (!fresh || fresh.values.state !== "frozen" || !binding || file?.kind !== "new" || fresh.values.artifact_id !== output.artifactId)
      throw new Error("请选择当前原始文件对应的冻结记录");
    if (knownArchived.has(id)) return;
    const outcome = await output.archive(fresh, binding).catch(error => {
      fileState("归档结果待核对。可按该版本查询归档原件。");
      throw error;
    });
    if (outcome.status !== "succeeded") {
      fileState("宿主未确认归档，可再次预览。");
      return;
    }
    knownArchived.add(id);
    renderEditionChoices();
    fileState("原文件已归档，可重印原文件。");
  }

  async function reopenOriginal(): Promise<void> {
    const id = value("edition"), model = authority.model;
    const snapshot = await readReportWorkspace(authority, ["report_editions", "report_parts"]);
    const row = record(snapshot.rows, "report_editions", id);
    if (!row || row.values.state !== "frozen") throw new Error("无法读取该冻结版本的原件标识");
    // 原件与预览必须来自同一版。只在冻结内容不可解码时允许单独重印，不能吞掉宿主读取失败。
    let next: View | null = null, detail = "";
    try { next = { edition: await readEdition(row, records(snapshot.rows, "report_parts")), recordId: id }; }
    catch (error) { detail = message(error); }
    verifyFrozenTarget(id, model);
    try { await output.reopen(row); }
    catch (error) {
      const hint = next ? "可从冻结数据另行生成文件。" : detail;
      throw new Error("宿主未能打开原件。" + hint + " " + message(error));
    }
    knownArchived.add(id);
    file = { kind: "original" };
    renderEditionChoices();
    if (next) renderPreview(next);
    else {
      view = null;
      node("preview-panel").hidden = true;
      status("已打开归档原件。冻结数据预览不可用。" + detail, true);
    }
    fileState("已打开归档原件。使用「保存当前文件」取得原文件供重印。");
  }

  const perform = (operation: () => Promise<void> | void) => act(async () => {
    try { await operation(); }
    catch (error) { status(message(error), true); }
    finally { availability(); }
  });
  const run = (operation: () => Promise<void> | void) => () => void perform(operation);

  function onFileAction(id: FileAction, operation: () => Promise<void>): void {
    const button = node<HTMLButtonElement>(id);
    const target = () => id === "generate" ? view?.edition : editionRow()?.id;
    button.onclick = () => {
      const original = file, selected = target();
      if (original?.kind !== "new" || !original.originalOf || knownArchived.has(original.originalOf) || output.waitingForSave ||
          (id === "reopen-original" && selected === original.originalOf)) {
        void perform(operation);
        return;
      }
      if (!selected) return;
      const data = original.edition.dataset;
      const editionLabel = select("edition").selectedOptions[0]?.textContent ?? "";
      const description = typeof selected !== "string" ? "生成新版「" + selected.dataset.title + "」"
        : id === "regenerate" ? "从冻结版本「" + editionLabel + "」重新生成文件" : "打开冻结版本「" + editionLabel + "」的归档原件";
      let used = false;
      confirmDiscard(() => perform(async () => {
        if (used || file !== original || target() !== selected) throw new Error("原件或替换目标已变更，默认保留。请重新选择。");
        used = true;
        await operation();
      }), button, {
        label: "放弃未归档原件", cancel: "保留原件", confirm: "放弃原件并继续",
        text: "当前文件是已确认冻结、尚未归档的原件：" + data.template + " " + data.title + " · 数据版本 " + data.dataVersion + "。"
          + description + "会释放这份原件。可先归档原件；放弃后仍可从冻结数据重新生成文件。",
      });
    };
  }
  for (const [id, action] of [
    ["refresh", load], ["preview", preview], ["save-file", () => saveFile()],
    ["save-status", () => saveFile(true)], ["freeze", freeze], ["view-edition", showFrozen], ["compare", compare],
    ["load-edition-documents", loadFrozenDeliveryLabels],
    ["archive", archive], ["budget-save", saveBudget],
    ["budget-revise", reviseBudget], ["budget-next-month", startBudgetRollover], ["estimate-cancel", clearEstimate],
    ["estimate-add", async () => {
      const entry = estimateFromEditor();
      if (entry.material && !rollover) {
        if (!await refreshEstimateScope()) return;
        const issue = estimateScopeError || budgetEstimateScopeIssue(estimateScope?.rows ?? {}, entry, estimateScope?.sourceError);
        if (issue) throw new Error(issue);
      }
      const next = estimateId === null ? [...draftInputs, entry]
        : draftInputs.map(item => item.id === estimateId ? entry : item);
      validateBudgetEstimates(next);
      if (next.some(item => item.id !== entry.id && item.kind === entry.kind && item.month === entry.month && item.scopeKey === entry.scopeKey))
        throw new Error("该月份和覆盖范围已有同类预计，请编辑原行");
      if (rollover) {
        const draft = rollover;
        const current = await readCurrentRolloverScope(openReportWorkspace(authority), draft, next);
        publishRolloverScope(draft, current);
        checkRolloverScopes(current, [entry], "本次预计");
        rolloverConfirm.checked = false;
      }
      draftInputs = next;
      draftScopeIssues.delete(entry.id);
      clearEstimate(true);
      renderEstimates(draftInputs);
      mark(true);
      invalidate();
    }],
  ] as const) node<HTMLButtonElement>(id).onclick = run(action);
  const rolloverCancel = node<HTMLButtonElement>("budget-rollover-cancel");
  rolloverCancel.onclick = () => {
    const draft = rollover;
    if (!draft || authority.pending !== null || output.waitingForSave) return;
    confirmDiscard(() => perform(() => discardBudgetRollover(draft)), rolloverCancel, {
      label: "取消下月草稿", cancel: "保留下月草稿", confirm: "放弃下月草稿",
      text: "取消将丢弃本次下月草稿、整批新依据和未加入的编辑。是否返回来源预算？",
    });
  };
  onFileAction("generate", () => createFile("new"));
  onFileAction("regenerate", () => createFile("regenerated"));
  onFileAction("reopen-original", reopenOriginal);
  for (const filter of ["project", "agreement", "package"] as const) input(filter).onchange = () => {
    input("address").value = "";
    renderChoices();
    invalidate();
  };
  input("delivery-kind").onchange = () => {
    select("delivery-documents").selectedIndex = -1;
    renderDocuments();
    invalidate();
  };
  input("delivery-documents").onchange = () => { renderDocuments(); invalidate(); };
  select("plan").onchange = () => {
    const direction = planDirection(template(), value("budget-basis"));
    if (direction) selectedPlans[direction] = value("plan");
    markInvalid(select("plan"), false);
    invalidate();
  };
  for (const key of ["request", "address"]) select(key).onchange = () => {
    markInvalid(select(key), false);
    invalidate();
  };
  for (const filter of ["period-start", "period-end"]) input(filter).onchange = invalidate;
  input("template").onchange = () => {
    renderTemplate(); renderPlanChoices(); renderWarranty(); invalidate();
    if (template() === "T06" && !activeProfile && !budgetProblem()) onEstimateScopeChange(true);
    else resetEstimateScope();
  };
  for (const key of ["budget-basis", "budget-cutoff", "as-of"]) input(key).onchange = () => { renderPlanChoices(); invalidate(); };
  input("budget-profile").onchange = () => {
    const id = value("budget-profile");
    select("budget-profile").value = activeProfile;
    const action = async () => { selectBudget(id); };
    if (dirty) confirmDiscard(() => act(action), select("budget-profile"));
    else void act(action);
  };
  node("budget-editor").addEventListener("input", event => {
    if (rollover && event.target !== rolloverConfirm) rolloverConfirm.checked = false;
    if (event.target === rolloverConfirm && rolloverConfirm.checked && rolloverScope) {
      rolloverScopeNotice = "";
      renderBudgetRollover();
    }
    if (event.target === input("budget-month")) setMonthRange(value("budget-month"));
    if (event.target === input("estimate-amount")) {
      const amount = optional(value("estimate-amount"));
      if (amount === null) estimateAmount = null;
      else if (amount !== estimateAmount?.amount)
        estimateAmount = { amount, currency: value("budget-currency"), byUnit: value("estimate-kind") === "unitCost" };
      renderEstimateEntryState();
    } else if (event.target === input("budget-currency")) {
      const currency = value("budget-currency");
      if (estimateAmount && !estimateAmount.currency && currency) estimateAmount = { ...estimateAmount, currency };
      renderEstimateEntryState();
    } else updateEstimateCancel();
    mark(true);
    invalidate();
  });
  for (const key of ["estimate-kind", "estimate-project", "estimate-package", "estimate-material"]) input(key).onchange = () => {
    estimateSelectionEdited = true;
    const reuse = key === "estimate-kind" || key === "estimate-material";
    onEstimateScopeChange(false, reuse);
  };
  for (const key of ["edition", "compare-with"]) input(key).onchange = () => {
    if (key === "edition") cancelFrozenDeliveryRead();
    node("comparison").hidden = true;
    renderEditionChoices();
    availability();
  };
  renderTemplate();
  availability();
  return { load, clear, availability, hasUnsettledOutput: () => output.waitingForSave };
}
