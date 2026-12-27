import { byId, groupBy } from "./domain/indexes.ts";
import { pageRows } from "./page-rows.ts";
import { setOptions, type Choice } from "./select-options.ts";
import { materialPicker } from "./material-picker.ts";
import type { Act, ConfirmDiscard, FocusAfterConfirm, Prepare } from "./panel-actions.ts";
import type { Authority } from "./authority.ts";
import { draftInputs, withdrawnDraft } from "./panel-actions.ts";
import { readFailureMessage, readNextStep, snapshotAccessLost, verifyBinding, WorkspaceBindingError } from "./snapshot-stage.ts";
import { readWorkspace } from "./workspace.ts";
import { invoiceEntities, invoiceReadEntities, invoiceFactsFromRows, invoiceIds, invoiceDeliverySourceKind, invoiceSourceSelection, saveInvoiceRequest, assignInvoiceRequestSources, editInvoiceRequest, saveActualInvoice, attributeInvoice, amendInvoiceAllocation, correctInvoice, requestAction, appliedInvoiceSelection, type InvoiceRows, type InvoiceWrite } from "./invoice-writes.ts";
import { emptyInvoiceFacts, invoiceAllocationScope, invoiceEffects, invoiceRequestRemainder, type InvoiceFacts, type InvoiceDirection, type InvoiceRequestLineInput, type InvoiceRequestRemainderLine, type InvoiceRequestSourceRemainder, type ActualInvoiceLineInput, type RequestSourceShare, type InvoiceAllocationShare } from "./domain/invoice.ts";
import type { InvoiceAdjustment, InvoiceRequest, InvoiceRequestLine, InvoiceRequestSource } from "./domain/invoice-model.ts";
import { invoiceDateLabel, invoiceDirectionLabel, invoicePaperLabel, invoicePaperLineLabel, invoiceTraceIndex } from "./invoice-reconciliation.ts";
import { buildInvoiceNoticeDataset } from "./domain/invoice-notice.ts";
import { computeLineAmounts, formatAmountMinor } from "./domain/money.ts";
import { compareDecimal, parseDecimal, toScaled } from "./domain/decimal.ts";
import { currencyMinorScale, PRICE_MAX_SCALE, TAX_RATE_MAX_SCALE } from "./domain/rules.ts";
import { suggestions } from "./planning-writes.ts";

class RequiredInvoiceField extends Error {
  readonly input: HTMLElement;

  constructor(input: HTMLElement) {
    super("请填写" + (input.closest("label")?.firstChild?.textContent?.trim() || input.getAttribute("aria-label") || "必填内容"));
    this.input = input;
  }
}

/** 工作区事实由 Authority 读取；本地仅保留尚未提交的编辑内容。 */
export function startInvoicing(panel: HTMLElement, authority: Authority, act: Act, prepare: Prepare<"invoicing">, changed: (dirty: boolean) => void, confirmDiscard: ConfirmDiscard) {
  const document = panel.ownerDocument;
  panel.innerHTML = `<div class="section-heading"><h2>开票</h2><button type="button" id="invoice-discard" hidden>放弃编辑</button></div>
 <div class="fields"><label>查看<select id="invoice-view" data-help="开票申请和实际票据分别保存。请先保存或放弃编辑，再切换视图。"><option value="requests">开票申请</option><option value="actual">真实票据</option></select></label><button type="button" id="invoice-refresh" data-help="重新读取申请、票据与对应来源。">刷新列表</button><button type="button" id="invoice-new" class="primary" data-help="按当前视图新增申请或登记一张实际票据。" data-invoice-write>新增申请</button></div>
 <p id="invoice-feedback" role="status" aria-live="polite"></p>
 <p id="invoice-empty" class="empty-state" role="status" hidden></p>
 <div id="invoice-pages" class="page-bar" hidden></div>
 <div id="invoice-list-wrap" class="table-scroll" tabindex="0" role="region" aria-label="开票列表"><table class="terms-table"><caption class="sr-only">申请与真实票据独立保存</caption><thead><tr><th scope="col">单号</th><th scope="col">日期</th><th scope="col">方向</th><th scope="col">状态</th><th scope="col">行数</th><th scope="col">操作</th></tr></thead><tbody id="invoice-list"></tbody></table></div>
 <div id="invoice-detail" class="detail"></div>
 <fieldset id="invoice-editor" hidden><legend id="invoice-editor-title">开票申请</legend>
 <div id="invoice-head-fields" class="form-grid"><label>单号<input id="invoice-number"></label><label id="invoice-code-label">票据代码<input id="invoice-code" placeholder="无代码留空"></label><label>日期<input id="invoice-date" type="date"></label><label>方向<select id="invoice-direction" data-help="蓝字与红字分开登记。红字需要关联对应的原始票据或申请。"><option value="blue">蓝票</option><option value="red">红票</option></select></label><label>币种<select id="invoice-currency"><option>CNY</option><option>USD</option><option>EUR</option><option>JPY</option></select></label><label>合同<select id="invoice-agreement"></select></label><label>包件<select id="invoice-package"></select></label><label id="invoice-original-label">原蓝票<select id="invoice-original"></select></label><label id="invoice-convention-label">票面金额录入<select id="invoice-convention"><option value="signed">按票面正负号</option><option value="magnitude">金额为正数，红票记负效果</option></select></label><label id="invoice-customer-label">客户代码快照<input id="invoice-customer"></label></div>
 <h3>真实计价行</h3><div id="invoice-batch-editor" class="form-grid"><label>列/批（按固定定额版本展开）<select id="invoice-batches" multiple></select></label><button type="button" id="invoice-batch-expand" data-help="按所选列批的定额版本展开物料行，再核对每一行的数量和价格。">展开所选列/批</button></div><div id="invoice-line-fields" class="form-grid"><label>内部物料（可未映射）<select id="invoice-line-material"></select></label><label>票面/通知名称<input id="invoice-line-name"></label><label>单位<input id="invoice-line-unit"></label><label id="invoice-line-spec-label">票面规格<input id="invoice-line-spec"></label><label id="invoice-line-customer-label">客户物料代码<input id="invoice-line-customer" data-help="根据合同和物料匹配客户编码。手工更改后，系统将保留填写的编码。"></label><label id="invoice-line-basis-label">申请类型<select id="invoice-line-basis"><option value="quantity">数量型申请</option><option value="amount">金额型折让申请</option></select></label><label>数量<input id="invoice-line-quantity" inputmode="decimal"></label><label>单价<input id="invoice-line-price" data-help="单价最多 4 位小数，请核对计税口径。" inputmode="decimal" placeholder="未知留空，免费为0"></label><label id="invoice-line-inclusive-label">已确认含税单价<input id="invoice-line-inclusive" inputmode="decimal"></label><label>税率<input id="invoice-line-rate" data-help="按小数录入，13% 填 0.13。" inputmode="decimal" placeholder="如0.13"></label><label id="invoice-line-tax-label">价格口径<select id="invoice-line-tax"><option value="exclusive">无税价</option><option value="inclusive">含税价</option></select></label><label id="invoice-line-kind-label">红票原因（红票时生效）<select id="invoice-line-kind"><option value="">待核对</option><option value="physicalReturn">数量红冲</option><option value="priceDiscount">价格折让</option></select></label><label data-actual-amount>票面净额<input id="invoice-line-net" inputmode="decimal"></label><label data-actual-amount>票面税额<input id="invoice-line-tax-amount" inputmode="decimal"></label><label data-actual-amount>票面总额<input id="invoice-line-gross" inputmode="decimal"></label></div>
 <div class="fields"><button type="button" id="invoice-line-add" data-help="将当前字段加入明细，提交前仍可修改。">添加行</button><button type="button" id="invoice-line-update" data-help="替换选中的计价行，其他行保持不变。" hidden>更新选中行</button><button type="button" id="invoice-lines-merge" data-help="合并前会核对物料、单位和计价条件。">合并所选行</button><button type="button" id="invoice-line-split" data-help="先填要拆出的数量，再从选中的明细拆分。">按所填数量拆出</button></div>
 <div class="table-scroll" tabindex="0" role="region" aria-label="开票编辑明细"><table class="terms-table"><caption class="sr-only">编辑开票明细</caption><thead><tr><th scope="col">选择</th><th scope="col">名称</th><th scope="col">数量/单位</th><th scope="col">价格</th><th scope="col">净/税/总额</th><th scope="col">操作</th></tr></thead><tbody id="invoice-edit-lines"></tbody></table></div>
 <section id="invoice-source-editor"><h3>选中通知行的来源</h3><div class="form-grid"><label>来源类型<select id="invoice-source-kind"><option value="obligation">商业义务</option><option value="planItem">开票计划项</option><option value="columnBatch">列/批</option><option value="invoice">真实票据行</option><option value="application">申请行</option><option value="delivery">实际交付行</option><option value="instructionLine">发货指令行</option><option value="originalBlue">原蓝归属（红申请）</option></select></label><label>明确来源<select id="invoice-source-target" data-help="按来源类型选择具体行。实际交付行与发货指令行分开列出。"></select></label><label>确认商业义务<select id="invoice-source-obligation"></select></label><label>来源数量/金额分配权重<input id="invoice-source-quantity" inputmode="decimal" aria-describedby="invoice-source-hint"></label></div><p class="muted" id="invoice-source-hint">加入后可沿用上次的数量或权重。重新填写后，请点击「加入来源」或清空输入。</p><button type="button" id="invoice-source-add" data-help="为选中行增加来源分配，来源不重新计价。">加入来源</button><ul id="invoice-edit-sources"></ul></section>
 <p id="invoice-notice" class="muted"></p><label>确认/更正依据<input id="invoice-evidence"></label><div class="fields"><button type="button" id="invoice-save-draft" data-help="保存申请草稿，不会产生实际票据。" data-invoice-write>预览保存申请草稿</button><button type="button" id="invoice-save" data-help="预览本次变更，在设置确认后才提交。" data-invoice-write class="primary">预览保存</button></div></fieldset>
 <fieldset id="invoice-allocation" hidden><legend>选中实际行的内部归属</legend><p id="invoice-allocation-scope" class="muted" hidden></p><div class="form-grid"><label>目标类型<select id="invoice-owner-kind"><option value="requestSource">申请来源</option><option value="obligation">商业义务</option><option value="planItem">开票计划项</option><option value="columnBatch">列/批</option><option value="project">明确项目</option></select></label><label>明确归属<select id="invoice-owner-target" aria-describedby="invoice-owner-selection"></select></label><label>原蓝内部归属<select id="invoice-anchor"></select></label><label>本次执行数量<input id="invoice-covered-quantity" inputmode="decimal"></label><label>本次净额<input id="invoice-covered-net" inputmode="decimal"></label><label>本次税额<input id="invoice-covered-tax" inputmode="decimal"></label><label>本次总额<input id="invoice-covered-gross" inputmode="decimal"></label><label>金额兑现依据<input id="invoice-fulfill-evidence"></label></div><p id="invoice-owner-selection" class="muted invoice-selection" hidden></p><label id="invoice-allocation-evidence-label" hidden>更正归属依据<input id="invoice-allocation-evidence"></label><button type="button" id="invoice-allocate" data-help="核对实际票面行与业务来源之间的归属，保留原票面金额。" data-invoice-write>预览本次归属</button><button type="button" id="invoice-remove" data-help="只移除选中的归属，保留原票据。" data-invoice-write hidden>预览移除归属</button></fieldset>
 <fieldset id="invoice-disposition" hidden><legend>明确处置申请余量</legend><div class="form-grid"><label>处置<select id="invoice-action"><option value="closeRemaining">关闭来源剩余</option><option value="closeQuantity">关闭来源指定数量</option><option value="closeRequest">关闭整个申请</option><option value="cancelRequest">永久取消申请</option></select></label><label>申请来源<select id="invoice-action-source" aria-describedby="invoice-action-selection"></select></label><label>关闭数量<input id="invoice-action-quantity" inputmode="decimal"></label><label>处置日期<input id="invoice-action-date" type="date"></label><label>明确依据<input id="invoice-action-evidence"></label></div><p id="invoice-action-selection" class="muted invoice-selection" hidden></p><button type="button" id="invoice-action-save" data-help="预览本次申请余量处置，核对数量和依据。" data-invoice-write>预览处置</button></fieldset>`;
  const node = <T extends HTMLElement>(id: string) => panel.querySelector<T>("#" + id)!;
  const field = (id: string) => node<HTMLInputElement | HTMLSelectElement>(id);
  const value = (id: string) => field(id).value;
  const lineMaterial = materialPicker(node("invoice-line-material"), "未映射");
  let data: InvoiceRows = {}, facts: InvoiceFacts = emptyInvoiceFacts(), loaded = false, busy = false, dirty = false, selected = "", selectedActualLine = "", editing = "", counter = 0;
  type EditLine = {
    key: string;
    actual: ActualInvoiceLineInput | null;
    request: InvoiceRequestLineInput | null;
    sources: RequestSourceShare[];
    /** 通知行客户码由系统按物料+合同自动解析（选物料自动带码、取消物料即清空、定额展开行），随票头合同切换重解；重开草稿时在编辑初始化一次性判定：
     *  空码或恰等于原合同范围唯一映射的已保存码视为自动带入，其余（手填、未映射、原合同未知）为人工码；用户显式手填后恒为 false，不再按合同重判。票面行为 false。 */
    autoCode: boolean;
    fromMerge?: boolean;
  };
  let lines: EditLine[] = [], picked = "", editingAllocation = "", sourceOnly = false;
  let appliedLineInputs: string[] = [];
  // 当前行输入的客户码是否由系统管理（选物料自动解析、取消物料即清空、随合同切换重解）；用户手填后为 false。
  let lineCustomerAuto = false;
  // 当前客户码对应的票头合同：仅实际切换时才重解（仅打开、合同未变化不提示）。
  let agreementResolved = "";
  let shownView: "requests" | "actual" = "requests";
  const actual = () => shownView === "actual";
  function setView(view: typeof shownView) {
    field("invoice-view").value = shownView = view;
  }
  type TraceOrigin = { requestId: string; sourceId: string; invoiceId: string; allocationId: string };
  let traceOrigin: TraceOrigin | undefined;
  let snapshotRevision = 0, revokedDraft = false;
  const inputs = draftInputs(panel);
  let withdrawalReason = "";
  // 只保留用户录入的行字段。重绘或移除其他行后仍跟随本行，不按表格位置恢复。
  const editedLines = new WeakMap<EditLine, Map<string, string>>();
  function enteredLineFields() {
    const values = new Map<string, string>();
    if (sourceOnly) return values;
    for (const input of node("invoice-line-fields").querySelectorAll<HTMLInputElement | HTMLSelectElement>("input:not(#invoice-line-material-search), select:not(#invoice-line-material)")) {
      // 金额型与数量型共用控件。隐藏的三金额不是数量型申请行的手填金额。
      if (input.closest("label[hidden]")) continue;
      const entered = inputs.entered(input);
      if (entered !== undefined) values.set(input.id, entered);
    }
    return values;
  }
  const rows = (key: string) => data[key] ?? [];
  let blueAnchors: Choice[] = [];
  let sourceLabels = new WeakMap<RequestSourceShare, string>();
  const labels = new Map<string, ReadonlyMap<string, string>>();
  function indexEffects() {
    const lines = invoiceEffects(facts).lines;
    return { byInvoice: groupBy(lines, line => line.invoiceId), byLine: new Map(lines.map(line => [line.lineId, line])) };
  }
  let effectIndex: ReturnType<typeof indexEffects> | undefined;
  const effects = () => effectIndex ??= indexEffects();
  function name(key: string, id: unknown): string {
    if (typeof id !== "string") return String(id ?? "");
    let index = labels.get(key);
    if (!index) {
      index = new Map(rows(key).map(row => [row.id, [row.values.code, row.values.name, row.values.label, row.values.source_key]
        .filter(part => typeof part === "string" && part !== "").join(" · ") || row.id]));
      labels.set(key, index);
    }
    return index.get(id) ?? id;
  }
  let traceIndex: ReturnType<typeof invoiceTraceIndex> | undefined;
  const trace = () => traceIndex ??= invoiceTraceIndex(facts, data, name);
  const remainders = new Map<string, ReturnType<typeof invoiceRequestRemainder>>();
  function remainderOf(requestId: string) {
    let remainder = remainders.get(requestId);
    if (!remainder) {
      remainder = invoiceRequestRemainder(facts, requestId);
      remainders.set(requestId, remainder);
    }
    return remainder;
  }
  const locked = () => busy || !!authority.pending || authority.pendingUnknown || authority.model?.status !== "completed";
  const mayNavigate = () => loaded && !revokedDraft && !locked();
  function message(text: string, error = false) { node("invoice-feedback").textContent = text; node("invoice-feedback").classList.toggle("error-panel", error); }
  function mark(on = true) { dirty = on; changed(on); availability(); }
  function run(action: () => void) {
    if (!mayNavigate()) return;
    try {
      message("");
      action();
    }
    catch (error) {
      message(error instanceof Error ? error.message : String(error), true);
      if (error instanceof RequiredInvoiceField) error.input.focus();
    }
  }
  async function preview(action: () => Promise<void>) {
    if (!mayNavigate() || !authority.ready) return;
    let invalid: RequiredInvoiceField | undefined;
    await act(async () => {
      try {
        await action();
      } catch (error) {
        if (error instanceof RequiredInvoiceField) invalid = error;
        throw error;
      }
    });
    // manager.act 会禁用表单，须等它恢复可编辑后聚焦。
    invalid?.input.focus();
  }
  function options(id: string, entries: readonly Choice[], placeholder = "请选择", keep?: string) {
    setOptions(node<HTMLSelectElement>(id), entries, placeholder, keep);
  }
  function need(id: string) {
    const input = field(id);
    input.removeAttribute("aria-invalid");
    if (!input.value.trim()) {
      input.setAttribute("aria-invalid", "true");
      throw new RequiredInvoiceField(input);
    }
    return input.value;
  }
  const money = (amount: string | null, currency: string) => amount === null ? "未知" : formatAmountMinor(BigInt(amount), currency) + " " + currency;
  function minor(input: string, currency = value("invoice-currency")): string { const number = toScaled(parseDecimal(input, { maxScale: currencyMinorScale(currency), allowNegative: true })); return (number.value * 10n ** BigInt(currencyMinorScale(currency) - number.scale)).toString(); }
  function calculate(quantity: string, unitPrice: string, taxRate: string, currency: string, taxBasis: "exclusive" | "inclusive") {
    return computeLineAmounts({ quantity, unitPrice, taxRate, currency, taxBasis }, {
      quantity: toScaled(parseDecimal(quantity, { maxScale: 3, allowNegative: false })), unitPrice: toScaled(parseDecimal(unitPrice, { maxScale: 4, allowNegative: false })), taxRate: toScaled(parseDecimal(taxRate, { maxScale: 4, allowNegative: false }))
    });
  }
  function sameDecimal(first: string | null, second: string | null, maxScale: number) {
    return first === null || second === null ? first === second
      : compareDecimal(parseDecimal(first, { maxScale }), parseDecimal(second, { maxScale })) === 0;
  }
  const effect = (input: string, red: boolean) => red && !input.startsWith("-") && BigInt(minor(input)) !== 0n ? "-" + minor(input) : minor(input);
  function availability() {
    const disabled = locked() || revokedDraft;
    node<HTMLFieldSetElement>("invoice-editor").disabled = disabled || !loaded;
    node<HTMLFieldSetElement>("invoice-allocation").disabled = disabled || !loaded;
    node<HTMLFieldSetElement>("invoice-disposition").disabled = disabled || !loaded;
    node<HTMLSelectElement>("invoice-view").disabled = disabled || dirty || !loaded;
    node("invoice-pages").inert = disabled || !loaded;
    node<HTMLButtonElement>("invoice-refresh").disabled = busy || !!authority.pending || authority.pendingUnknown;
    for (const button of panel.querySelectorAll<HTMLButtonElement>("[data-invoice-write]"))
      button.disabled = disabled || !loaded || !authority.ready;
    node<HTMLButtonElement>("invoice-discard").hidden = !dirty && !lines.length;
    node<HTMLButtonElement>("invoice-discard").disabled = locked();
    for (const id of ["invoice-direction", "invoice-currency", "invoice-agreement", "invoice-package"])
      field(id).disabled = disabled || (actual() && editing !== "") || (id === "invoice-currency" && lines.length > 0);
    for (const button of panel.querySelectorAll<HTMLButtonElement>("#invoice-list button,#invoice-detail button"))
      button.disabled = disabled || !loaded;
  }
  function clearDisposition() {
    field("invoice-action").value = "closeRemaining";
    for (const id of ["invoice-action-source", "invoice-action-quantity", "invoice-action-date", "invoice-action-evidence"])
      field(id).value = "";
    for (const input of node("invoice-disposition").querySelectorAll("[aria-invalid]"))
      input.removeAttribute("aria-invalid");
    dispositionSelection();
  }
  function clear() {
    if (revokedDraft) message(loaded ? "" : withdrawalReason, !loaded);
    inputs.reset();
    lineMaterial.reset();
    revokedDraft = false;
    lines = [];
    picked = "";
    editing = "";
    selectedActualLine = "";
    editingAllocation = "";
    sourceOnly = false;
    lineCustomerAuto = false;
    // 合同、包件和币种作为下一份新单的录入上下文保留。
    for (const id of ["invoice-number", "invoice-code", "invoice-date", "invoice-customer", "invoice-evidence", "invoice-original",
      "invoice-line-name", "invoice-line-unit", "invoice-line-quantity", "invoice-line-price", "invoice-line-rate", "invoice-line-customer", "invoice-line-inclusive", "invoice-line-spec", "invoice-line-net", "invoice-line-tax-amount", "invoice-line-gross", "invoice-line-kind",
      "invoice-source-target", "invoice-source-obligation", "invoice-source-quantity"])
      field(id).value = "";
    field("invoice-line-tax").value = "exclusive";
    field("invoice-line-basis").value = "quantity";
    field("invoice-direction").value = "blue";
    field("invoice-convention").value = "signed";
    field("invoice-source-kind").value = "obligation";
    appliedLineInputs = lineInputValues();
    sourceOptions();
    node<HTMLSelectElement>("invoice-batches").selectedIndex = -1;
    clearDisposition();
    for (const id of ["invoice-editor", "invoice-allocation", "invoice-disposition"]) {
      node(id).hidden = true;
    }
    for (const input of panel.querySelectorAll("#invoice-editor [aria-invalid], #invoice-allocation [aria-invalid]"))
      input.removeAttribute("aria-invalid");
    node("invoice-edit-lines").replaceChildren();
    renderSources();
    mark(false);
    agreementResolved = value("invoice-agreement");
  }
  function replace(action: (focusAfter?: FocusAfterConfirm) => void, origin: HTMLElement) {
    const revision = snapshotRevision;
    const active = () => mayNavigate() && panel.contains(origin) && !origin.closest("[hidden]") && revision === snapshotRevision;
    if (!active()) return;
    if (dirty) {
      confirmDiscard(focusAfter => {
        if (!active()) return Promise.resolve(false);
        clear();
        run(() => action(focusAfter));
        return Promise.resolve(true);
      }, origin);
    } else {
      run(action);
    }
  }
  function requestWrite(input: Parameters<typeof saveInvoiceRequest>[2], sources: NonNullable<Parameters<typeof saveInvoiceRequest>[3]>) { return editing ? editInvoiceRequest(data, facts, input, sources, input.status === "confirmed" ? need("invoice-evidence") : value("invoice-evidence")) : saveInvoiceRequest(data, facts, input, sources); }
  function beginRequestEdit(id: string) { const request = facts.requests.find(r => r.id === id)!; clear(); editing = id; node("invoice-editor").hidden = false; node("invoice-editor-title").textContent = "编辑申请草稿并确认"; field("invoice-number").value = request.requestNo; field("invoice-date").value = request.date; inputs.prefillChoice("invoice-direction", request.direction, "blue"); inputs.prefillChoice("invoice-currency", request.currency, "CNY"); field("invoice-agreement").value = request.agreementId?.slice(4) ?? ""; agreementResolved = field("invoice-agreement").value; field("invoice-package").value = request.packageId?.slice(4) ?? ""; field("invoice-customer").value = request.customerCode ?? ""; lines = request.lineIds.map(lineId => facts.requestLines.find(l => l.id === lineId)!).map(line => ({ key: "saved_" + line.id, request: line, actual: null, sources: [], autoCode: savedCodeAuto(line, request) })); mode(); renderLines(); mark(); }
  /** 重开草稿编辑初始化时一次性判定已保存客户码来源（不持久化）：空码或恰等于原合同范围唯一映射的码视为系统自动带入——随合同切换重解、取消物料即清空；
   *  其余（手填、未映射、原合同未知）为人工码，不随合同改写、取消物料时保留；此后只随用户显式手填/更新变化，避免同一行已手填后每次切合同重新误判。 */
  function savedCodeAuto(line: InvoiceFacts["requestLines"][number], request: InvoiceFacts["requests"][number]): boolean {
    if (line.customerMaterialCode === null)
      return true;
    if (line.materialId === null || !request.agreementId)
      return false;
    return materialCustomerCode(line.materialId.slice(4), request.agreementId.slice(4)) === line.customerMaterialCode;
  }
  function selectOptions() {
    const choices = (key: string): Choice[] => rows(key).map(row => [row.id, name(key, row.id)]);
    options("invoice-agreement", choices("agreements"), "合同未知");
    options("invoice-package", choices("packages"), "不指定包件");
    lineMaterial.setRows(rows("materials"));
    const blue = new Map(facts.invoices.filter(invoice => invoice.direction === "blue").map(invoice => [invoice.id, invoice]));
    options("invoice-original", [...blue.values()].map(invoice => [invoice.id, invoice.invoiceNo]), "原蓝未齐");
    blueAnchors = [];
    for (const allocation of facts.allocations) {
      const original = blue.get(allocation.invoiceId);
      if (original) blueAnchors.push([allocation.id, `${original.invoiceNo} · ${money(allocation.grossAmount, original.currency)}`]);
    }
    options("invoice-anchor", blueAnchors, "请选择原蓝归属");
    options("invoice-source-obligation", choices("obligations"), "需正常占用时明确选择");
    const pkg = value("invoice-package");
    options("invoice-batches", rows("column_batches").filter(row => !pkg || row.values.package === pkg)
      .map(row => [row.id, name("column_batches", row.id)]));
    sourceOptions();
  }
  function revoke(error: unknown) {
    ++snapshotRevision;
    loaded = false;
    data = {}; facts = emptyInvoiceFacts();
    labels.clear(); remainders.clear(); effectIndex = traceIndex = traceOrigin = undefined;
    selected = selectedActualLine = editingAllocation = agreementResolved = "";
    revokedDraft = dirty;
    if (!dirty) clear();
    const current = enteredLineFields();
    inputs.removePrefills(panel);
    // 尚未更新到行上的输入独立保留，不覆盖下方已加入的行。
    for (const input of node("invoice-line-fields").querySelectorAll<HTMLInputElement>("input:not(#invoice-line-material-search)"))
      input.value = current.get(input.id) ?? "";
    node("invoice-editor-title").textContent = dirty ? "未核对的编辑内容" : "开票申请";
    sourceLabels = new WeakMap();
    for (const id of ["invoice-list", "invoice-pages", "invoice-detail", "invoice-notice", "invoice-action-selection",
      "invoice-allocation-scope", "invoice-owner-selection", "invoice-action-source", "invoice-owner-target"])
      node(id).replaceChildren();
    node("invoice-pages").hidden = node("invoice-empty").hidden = true;
    selectOptions();
    // 已加入的手输行和分配数量也属于草稿。去掉宿主带入的票面与所有行操作。
    const body = node<HTMLTableSectionElement>("invoice-edit-lines");
    body.replaceChildren();
    const sources = node("invoice-edit-sources");
    sources.replaceChildren();
    for (const [index, line] of lines.entries()) {
      const values = editedLines.get(line);
      if (values?.size) {
        // 只列本次编辑过的字段。保留名称和空值，避免把税率当成单价或把留空当成零。
        const show = (labels: Record<string, string>) => Object.entries(labels).flatMap(([key, label]) => {
          const id = "invoice-line-" + key, entered = values.get(id);
          if (entered === undefined) return [];
          const control = field(id);
          const text = "options" in control ? [...control.options].find(option => option.value === entered)?.textContent : entered;
          return [label + " " + (text || "未填")];
        }).join(" / ");
        cellRow(body, [index + 1, show({ name: "名称", spec: "规格", customer: "客户物料代码" }),
          show({ quantity: "数量", unit: "单位" }),
          show({ price: "单价", inclusive: "已确认含税单价", rate: "税率", basis: "申请类型", tax: "价格口径", kind: "红票原因" }),
          show({ net: "净额", "tax-amount": "税额", gross: "总额" })]);
      }
      for (const source of line.sources) {
        const item = document.createElement("li");
        item.textContent = "第 " + (index + 1) + " 行，" + (source.quantity === undefined ? "权重 " + source.weight : "分配数量 " + source.quantity);
        sources.append(item);
      }
    }
    withdrawalReason = [error instanceof Error ? error.message : String(error), readNextStep(error)].join(" ");
    message(dirty ? withdrawalReason + " " + withdrawnDraft : withdrawalReason, true);
    availability();
  }
  async function load(forLocate = false) {
    // 定位核验前，不能让 renderList 恢复上一次选中的详情。
    if (forLocate && !dirty) {
      selected = "";
      node("invoice-detail").replaceChildren();
      clear();
    }
    const revision = ++snapshotRevision;
    traceOrigin = undefined;
    loaded = false;
    node("invoice-empty").hidden = true;
    availability();
    try {
      const model = authority.model;
      if (model?.status !== "completed" || invoiceEntities.some(entity => !model.bindings[entity]))
        throw new WorkspaceBindingError("请先升级开票模型并确认保存校验，再办理开票。");
      const { rows: staged } = await readWorkspace(authority, invoiceReadEntities);
      if (revision !== snapshotRevision) return;
      verifyBinding(authority.model, model);
      const nextFacts = invoiceFactsFromRows(staged);
      data = staged;
      labels.clear();
      effectIndex = undefined;
      traceIndex = undefined;
      remainders.clear();
      facts = nextFacts;
      if (sourceOnly && !dirty) clear();
      loaded = true;
      selectOptions();
      renderList();
      message(revokedDraft ? withdrawnDraft : "", revokedDraft);
    }
    catch (error) {
      if (revision !== snapshotRevision) return;
      loaded = false;
      if (snapshotAccessLost(error)) revoke(error);
      else message(readFailureMessage(error), true);
      throw error;
    }
    finally {
      availability();
    }
  }
  function cellRow(body: HTMLTableSectionElement, values: readonly unknown[]) {
    const row = body.insertRow();
    for (const item of values)
      row.insertCell().textContent = String(item ?? "—");
    return row;
  }
  function button(label: string, action: () => void) { const button = document.createElement("button"); button.type = "button"; button.textContent = label; button.onclick = () => { if (mayNavigate() && panel.contains(button)) run(action); }; return button; }
  function replacementButton(label: string, action: (focusAfter?: FocusAfterConfirm) => void) {
    const control = document.createElement("button");
    control.type = "button";
    control.textContent = label;
    control.onclick = () => replace(action, control);
    return control;
  }
  function focusTrace(target: HTMLElement | null | undefined, focusAfter?: FocusAfterConfirm) {
    if (!target) return;
    target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    if (focusAfter) focusAfter(target);
    else target.focus({ preventScroll: true });
  }
  function openTrace(view: typeof shownView, id: string, focus: (detail: HTMLElement) => HTMLElement | undefined | null, focusAfter?: FocusAfterConfirm) {
    clear();
    setView(view);
    selected = id;
    renderList();
    focusTrace(focus(node("invoice-detail")), focusAfter);
  }
  function tracePaper(origin: TraceOrigin, focusAfter?: FocusAfterConfirm) {
    traceOrigin = origin;
    openTrace("actual", origin.invoiceId, detail => Array.from(detail.querySelectorAll<HTMLElement>("[data-allocation-id]"))
      .find(row => row.dataset.allocationId === origin.allocationId), focusAfter);
  }
  function traceRequest(requestId: string, sourceId: string, allocationId: string, focusAfter?: FocusAfterConfirm) {
    traceOrigin = undefined;
    openTrace("requests", requestId, detail =>
      Array.from(detail.querySelectorAll<HTMLButtonElement>("[data-open-allocation]")).find(control => control.dataset.openAllocation === allocationId) ??
      Array.from(detail.querySelectorAll<HTMLElement>("[data-source-heading]")).find(heading => heading.dataset.sourceHeading === sourceId), focusAfter);
  }
  function renderList() {
    const isActual = actual();
    const documents: readonly (InvoiceFacts["requests"][number] | InvoiceFacts["invoices"][number])[] =
      isActual ? facts.invoices : facts.requests;
    node<HTMLButtonElement>("invoice-new").textContent = isActual ? "登记真实票据" : "新增申请";
    const empty = node("invoice-empty");
    empty.hidden = documents.length > 0 || !loaded;
    empty.textContent = isActual ? "暂无真实票据。收到票据后，选择「登记真实票据」。" : "暂无开票申请。选择「新增申请」开始录入。";
    const body = node<HTMLTableSectionElement>("invoice-list");
    const initialIndex = selected ? documents.findIndex(item => item.id === selected) : 0;
    if (initialIndex < 0) {
      selected = "";
      node("invoice-detail").replaceChildren();
      clearDisposition();
      node("invoice-allocation").hidden = true;
    }
    pageRows(node("invoice-pages"), "开票列表", documents, visible => {
      body.replaceChildren();
      for (const entry of visible) {
        const direction = entry.direction === "blue" ? "蓝" : "红";
        let status: string;
        if ("invoiceNo" in entry) {
          const lines = effects().byInvoice.get(entry.id) ?? [];
          const complete = lines.every(line =>
            parseDecimal(line.remainingQuantityEffect, { maxScale: 3, allowNegative: true }).digits === "0" &&
            [line.remainingNetAmount, line.remainingTaxAmount, line.remainingGrossAmount].every(amount => BigInt(amount) === 0n));
          const hasProject = lines.some(line => line.hasProjectAllocation);
          const unassigned = lines.some(line => line.hasUnassignedProjectAllocation);
          status = hasProject ? (complete && !unassigned ? "已全部归属" : "部分归属")
            : unassigned ? "待核对 · 未归属项目" : "待核对 · 未归属";
        } else {
          status = { draft: "草稿", confirmed: "已确认", closed: "已关闭", cancelled: "已取消" }[entry.status];
        }
        const number = "invoiceNo" in entry ? entry.invoiceNo : entry.requestNo;
        const row = cellRow(body, [number, entry.date, direction, status, entry.lineIds.length]);
        const view = replacementButton("查看", () => {
          if (traceOrigin?.invoiceId !== entry.id) traceOrigin = undefined;
          show(entry.id);
        });
        view.disabled = !mayNavigate();
        row.insertCell().append(view);
      }
      node("invoice-list-wrap").scrollTop = 0;
    }, undefined, { initialIndex });
    const revision = snapshotRevision;
    for (const control of node("invoice-pages").querySelectorAll<HTMLButtonElement>("button")) {
      const turn = control.onclick;
      control.onclick = event => {
        if (mayNavigate() && panel.contains(control) && !control.closest("[hidden]") && revision === snapshotRevision) turn?.call(control, event);
      };
    }
    if (selected) show(selected);
  }
  function show(id: string) {
    if (selected !== id) {
      if (sourceOnly) clear();
      clearDisposition();
    }
    selected = id;
    selectedActualLine = "";
    node("invoice-allocation").hidden = true;
    const detail = node("invoice-detail");
    detail.replaceChildren();
    const heading = document.createElement("p");
    heading.className = "invoice-document-heading";
    heading.tabIndex = -1;
    const header = document.createDocumentFragment();
    header.append(heading);
    const table = document.createElement("table");
    table.className = "terms-table";
    const caption = table.createCaption();
    caption.textContent = actual() ? "真实票面与归属差额" : "申请行、未执行范围与差异";
    const head = table.createTHead().insertRow();
    for (const label of ["名称", "数量/单位", "净额", "税额", "总额", "剩余/差异", "操作"]) {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = label;
      head.append(th);
    }
    const body = table.createTBody();
    if (actual()) {
      const invoice = facts.invoices.find(i => i.id === id);
      if (!invoice)
        return;
      heading.textContent = `${invoice.invoiceNo} · ${invoiceDateLabel(invoice.date)} · ${invoice.currency}`;
      const lineEffects = effects().byLine;
      const index = trace();
      const paper = document.createElement("p");
      paper.className = "muted invoice-paper-identity";
      const original = index.invoices.get(invoice.originalInvoiceId ?? "");
      paper.textContent = [invoiceDirectionLabel(invoice.direction),
        invoice.invoiceCode ? "代码 " + invoice.invoiceCode : "",
        invoice.direction === "red" ? "原蓝票 " + (original ? invoicePaperLabel(original) : "待核对") : ""
      ].filter(Boolean).join(" · ");
      header.append(paper);
      const back = traceOrigin;
      if (back?.invoiceId === invoice.id) {
        header.append(replacementButton("返回原申请来源", focusAfter => traceRequest(back.requestId, back.sourceId, back.allocationId, focusAfter)));
      }
      for (const lineId of invoice.lineIds) {
        const line = index.invoiceLines.get(lineId);
        const projected = lineEffects.get(lineId);
        if (!line || !projected) throw new Error("票面明细不完整，请刷新列表后核对原始票据。");
        const allocations = index.allocationsByLine.get(line.id) ?? [];
        const row = cellRow(body, [
          line.faceName, `${line.quantity} ${line.faceUnit ?? "单位未知"}`, money(line.netAmount, invoice.currency), money(line.taxAmount, invoice.currency), money(line.grossAmount, invoice.currency), `未分摊 ${money(projected.remainingGrossAmount, invoice.currency)} · 未归属项目 ${money(projected.unassignedProjectGrossAmount, invoice.currency)}`
        ]);
        row.dataset.lineOrder = String(line.order);
        row.insertCell().append(replacementButton("分配此行", () => openAllocation(line.id)));
        for (const allocation of allocations) {
          const owner = allocation.owner;
          const scope = invoiceAllocationScope(facts, allocation);
          const source = owner.kind === "requestSource" ? index.sources.get(owner.requestSourceId) : undefined;
          const sourceLine = source && index.requestLines.get(source.requestLineId);
          const sourceRequest = sourceLine && index.requests.get(sourceLine.requestId);
          const label = source ? index.sourceLabel(source) : owner.kind === "project" ? name("projects", owner.projectId.slice(4))
            : owner.kind === "obligation" ? name("obligations", owner.obligationId.slice(4))
            : owner.kind === "planItem" ? index.planLabel(owner.planItemId.slice(4), owner.planVersionId.slice(4))
            : owner.kind === "columnBatch" ? name("column_batches", owner.columnBatchId.slice(4)) : "申请来源待核对";
          const row = cellRow(body, [
            "↳ " + label,
            sourceLine?.basis === "amount" ? "金额型" : allocation.quantityEffect,
            money(allocation.netAmount, invoice.currency), money(allocation.taxAmount, invoice.currency), money(allocation.grossAmount, invoice.currency),
            [scope.projectId ? name("projects", scope.projectId.slice(4)) : "未归项目",
              scope.packageId ? name("packages", scope.packageId.slice(4)) : "",
              scope.obligationId ? name("obligations", scope.obligationId.slice(4)) : ""].filter(Boolean).join(" · ")
          ]);
          row.dataset.allocationId = allocation.id;
          row.tabIndex = -1;
          const actions = row.insertCell();
          actions.append(replacementButton("更正归属", () => openAllocation(line.id, allocation.id)));
          if (source && sourceRequest && sourceRequest.status !== "draft" && back?.allocationId !== allocation.id) {
            const link = replacementButton("查看申请来源", focusAfter => traceRequest(sourceRequest.id, source.id, allocation.id, focusAfter));
            link.setAttribute("aria-label", "查看申请来源 " + index.sourceLabel(source));
            actions.append(link);
          }
        }
      }
      detail.append(replacementButton("有依据更正", () => beginCorrection(invoice.id)));
      const corrections = index.invoiceEvents.get(invoice.id) ?? [];
      if (corrections.length)
        detail.append(eventList("票据与归属更正依据", corrections, invoice.currency));
      node("invoice-disposition").hidden = true;
    }
    else {
      const index = trace();
      const request = index.requests.get(id);
      if (!request)
        return;
      const terminated = request.status === "closed" ? "关闭" : request.status === "cancelled" ? "取消" : "";
      const termination = terminated ? facts.adjustments.find((adjustment): adjustment is Extract<InvoiceAdjustment, { type: "closeRequest" | "cancelRequest" }> => (adjustment.type === "closeRequest" || adjustment.type === "cancelRequest") && adjustment.requestId === request.id) : undefined;
      heading.textContent = `${request.requestNo} · ${invoiceDateLabel(request.date)} · ${request.currency}${terminated ? ` · 整单已${terminated}，余量不再办理${termination ? `（依据 ${termination.evidence}${termination.date ? " · " + termination.date : ""}）` : ""}` : ""}`;
      if (request.status === "draft")
        detail.append(replacementButton("继续编辑", () => beginRequestEdit(id)));
      if (request.status === "confirmed" && facts.requestLines.some(line => line.requestId === id && !facts.requestSources.some(source => source.requestLineId === line.id)))
        detail.append(replacementButton("补充来源", () => beginSources(id)));
      const remainder = remainderOf(id);
      const choices: Choice[] = [];
      for (const lineId of request.lineIds) {
        const line = index.requestLines.get(lineId)!;
        const rest = remainder.lines.find(r => r.lineId === line.id)!;
        const remaining = terminated
          ? terminatedRemaining(rest, line.basis, request.currency, `整单已${terminated}`)
          : line.basis === "amount"
            ? `剩余金额 净 ${money(rest.remainingNetAmount, request.currency)} / 税 ${money(rest.remainingTaxAmount, request.currency)} / 总 ${money(rest.remainingGrossAmount, request.currency)}；金额分差 ${money(rest.amountDifferenceGross, request.currency)}`
            : `剩余 ${line.quantity === null ? "未知" : rest.remainingQuantity}；金额分差 ${money(rest.amountDifferenceGross, request.currency)}`;
        cellRow(body, [
          line.materialName, line.basis === "amount" ? "金额型" : `${line.quantity ?? "未知"} ${line.materialUnit}`, money(line.expectedNetAmount, request.currency), money(line.expectedTaxAmount, request.currency), money(line.expectedGrossAmount, request.currency), remaining
        ]);
        for (const sourceRest of rest.sources) {
          const source = index.sources.get(sourceRest.sourceId)!;
          cellRow(body, [
            "↳ " + index.sourceReference(source), line.basis === "amount" ? "金额型" : source.quantity,
            money(source.netAmount, request.currency), money(source.taxAmount, request.currency), money(source.grossAmount, request.currency),
            index.sourceScope(source), ""
          ]);
          choices.push([source.id, sourceChoice(source, line, request, sourceRest)]);
        }
      }
      node("invoice-disposition").hidden = request.status !== "confirmed";
      options("invoice-action-source", request.status === "confirmed" ? choices : []);
      dispositionSelection();
      detail.append(requestTrace(request, remainder));
    }
    const scroll = document.createElement("div");
    scroll.className = "table-scroll";
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", caption.textContent);
    scroll.append(table);
    detail.prepend(header, scroll);
    availability();
  }

  function triplet(net: string | null, tax: string | null, gross: string | null, currency: string) {
    return "净 " + money(net, currency) + " / 税 " + money(tax, currency) + " / 总 " + money(gross, currency);
  }
  function amounts(fact: { netAmount: string; taxAmount: string; grossAmount: string }, currency: string) {
    return triplet(fact.netAmount, fact.taxAmount, fact.grossAmount, currency);
  }
  function sourceRange(source: InvoiceRequestSourceRemainder, line: InvoiceRequestLine, currency: string) {
    if (line.basis === "quantity") return source.remainingQuantity + " " + line.materialUnit;
    return source.amountBalance ? money(source.amountBalance.remaining.grossAmount, currency) : "金额未知";
  }
  function sourceChoice(source: InvoiceRequestSource, line: InvoiceRequestLine, request: InvoiceRequest, rest: InvoiceRequestSourceRemainder) {
    const label = trace().sourceLabel(source);
    if (request.status === "closed" || request.status === "cancelled")
      return label + " · 整单已终止";
    const used = line.basis === "quantity" ? "已执行 " + rest.executedQuantity + " " + line.materialUnit
      : rest.amountBalance ? "已兑现 " + money(rest.amountBalance.fulfilled.grossAmount, request.currency) : "已兑现金额未知";
    return label + " · " + used + (rest.closedRemaining ? " · 来源剩余已关闭" : " · 可办 " + sourceRange(rest, line, request.currency));
  }
  function selectionLabel(selectId: string, labelId: string) {
    const select = node<HTMLSelectElement>(selectId);
    const hint = node(labelId);
    hint.hidden = !select.value;
    hint.textContent = select.value ? select.selectedOptions[0]?.label ?? "" : "";
  }
  function dispositionSelection() {
    selectionLabel("invoice-action-source", "invoice-action-selection");
  }
  function metrics(entries: ReadonlyArray<readonly [string, string]>) {
    const list = document.createElement("dl");
    list.className = "invoice-reconciliation-metrics";
    for (const [label, value] of entries) {
      const term = document.createElement("dt");
      const definition = document.createElement("dd");
      term.textContent = label;
      definition.textContent = value;
      list.append(term, definition);
    }
    return list;
  }

  function eventList(label: string, events: readonly InvoiceAdjustment[], currency: string, line?: InvoiceRequestLine) {
    const section = document.createElement("section");
    section.className = "invoice-evidence";
    const heading = document.createElement(line ? "h6" : "h4");
    heading.textContent = label;
    const list = document.createElement("ul");
    const index = trace();
    const titles = {
      closeQuantity: "关闭指定数量", closeRemaining: "关闭来源剩余", fulfillAmount: "明确兑现",
      confirmRequest: "确认申请", closeRequest: "整单关闭", cancelRequest: "整单取消", correctInvoice: "更正票据或归属",
    };
    for (const event of events) {
      const row = document.createElement("li");
      const parts: string[] = [titles[event.type], invoiceDateLabel(event.date)];
      if ("quantity" in event && line?.basis === "quantity")
        parts.push(event.quantity + " " + line.materialUnit);
      if (event.type === "fulfillAmount" || event.type === "closeRemaining")
        parts.push(amounts(event, currency));
      if (event.type === "fulfillAmount") {
        const allocation = index.allocations.get(event.allocationId);
        const invoice = index.invoices.get(allocation?.invoiceId ?? "");
        const face = index.invoiceLines.get(allocation?.lineId ?? "");
        if (invoice && face)
          parts.push(invoicePaperLabel(invoice), invoicePaperLineLabel(face));
        parts.push("归属记录 " + event.allocationId.slice(4));
      }
      const name = document.createElement("strong");
      name.textContent = parts.join(" · ");
      row.append(name, "　依据 " + event.evidence);
      list.append(row);
    }
    section.append(heading, list);
    return section;
  }

  function requestTrace(request: InvoiceRequest, remainder: ReturnType<typeof invoiceRequestRemainder>) {
    const section = document.createElement("section");
    section.className = "invoice-reconciliation";
    const title = document.createElement("h3");
    title.textContent = "申请行对账";
    const context = document.createElement("p");
    context.className = "muted";
    context.textContent = invoiceDirectionLabel(request.direction) + "申请 · " +
      (request.status === "draft" ? "草稿待确认。列表依据当前全量记录。" :
        "当前全量记录。按截至日口径核对欠开，请在「项目总览」选择截至日。金额分差用于核对，办理范围以余量和状态为准。") +
      (request.direction === "red" ? "申请范围、归属合计和分差按红字幅值列示，单笔票据归属显示带符号效果。" : "");
    section.append(title, context);
    const index = trace();
    const events = index.requestEvents.get(request.id);
    if (events?.length)
      section.append(eventList("申请依据", events, request.currency));
    const terminated = request.status === "closed" || request.status === "cancelled";
    const rangeLabel = request.status === "draft" ? "待确认范围" : terminated ? "终止未处理" : "当前可办";
    const currency = request.currency;
    for (const lineId of request.lineIds) {
      const line = index.requestLines.get(lineId)!;
      const rest = remainder.lines.find(candidate => candidate.lineId === lineId)!;
      const lineCard = document.createElement("article");
      lineCard.className = "invoice-reconciliation-line";
      const heading = document.createElement("h4");
      heading.textContent = "第 " + line.order + " 行 " + line.materialName +
        (line.basis === "amount" ? " · 金额型" : " · 数量型");
      const executed = triplet(rest.executedNetAmount, rest.executedTaxAmount, rest.executedGrossAmount, currency);
      const available = triplet(rest.remainingNetAmount, rest.remainingTaxAmount, rest.remainingGrossAmount, currency);
      const consumed = triplet(rest.consumedNetAmount, rest.consumedTaxAmount, rest.consumedGrossAmount, currency);
      const difference = triplet(rest.amountDifferenceNet, rest.amountDifferenceTax, rest.amountDifferenceGross, currency);
      const lineRangeLabel = !terminated && rest.sources.some(source => source.closedRemaining &&
        (line.basis === "quantity" ? source.remainingQuantity !== "0" : source.amountBalance?.remaining.grossAmount !== "0"))
        ? "行级剩余（含已关闭来源）"
        : request.status === "confirmed" && !rest.sources.length ? "行级剩余（待补来源）" : rangeLabel;
      const entries: [string, string][] = line.basis === "amount" ? [
        ["实际归属", executed],
        ["明确兑现", triplet(rest.fulfilledNetAmount, rest.fulfilledTaxAmount, rest.fulfilledGrossAmount, currency)],
        ["来源关闭", triplet(rest.closedNetAmount, rest.closedTaxAmount, rest.closedGrossAmount, currency)],
        [lineRangeLabel, available],
        ["金额分差（兑现＋关闭−实际归属）", difference],
      ] : [
        ["已执行", rest.executedQuantity + " " + line.materialUnit + " · " + executed],
        ["来源关闭", rest.closedQuantity + " " + line.materialUnit],
        [lineRangeLabel, (line.quantity === null ? "数量未知" : rest.remainingQuantity + " " + line.materialUnit) + " · " + available],
        ["按执行和关闭计算的金额", consumed],
        ["金额分差（计算金额−实际归属）", difference],
      ];
      lineCard.append(heading, metrics(entries));
      if (!rest.sources.length) {
        const empty = document.createElement("p");
        empty.className = "muted";
        empty.textContent = "本行尚无已分配来源。";
        lineCard.append(empty);
      }
      for (const sourceRest of rest.sources) {
        const source = index.sources.get(sourceRest.sourceId)!;
        lineCard.append(sourceTrace(request, line, source, sourceRest, rangeLabel));
      }
      section.append(lineCard);
    }
    return section;
  }

  function sourceTrace(request: InvoiceRequest, line: InvoiceRequestLine, source: InvoiceRequestSource, rest: InvoiceRequestSourceRemainder, rangeLabel: string) {
    const index = trace();
    const currency = request.currency;
    const detail = document.createElement("section");
    detail.className = "invoice-reconciliation-source";
    const heading = document.createElement("h5");
    heading.textContent = index.sourceReference(source);
    heading.dataset.sourceHeading = source.id;
    heading.tabIndex = -1;
    const scope = document.createElement("p");
    scope.className = "muted";
    scope.textContent = index.sourceScope(source) + " · 来源记录 " + source.id.slice(3);
    const balance = rest.amountBalance;
    const availableLabel = rest.closedRemaining && rangeLabel === "当前可办" ? "关闭后余量" : rangeLabel;
    const entries: [string, string][] = line.basis === "quantity" ? [
      ["已执行", rest.executedQuantity + " " + line.materialUnit],
      ["来源关闭", rest.closedQuantity + " " + line.materialUnit],
      [availableLabel, sourceRange(rest, line, currency)],
    ] : [
      ["明确兑现", balance ? amounts(balance.fulfilled, currency) : "未知"],
      ["来源关闭", balance ? amounts(balance.closed, currency) : "未知"],
      [availableLabel, balance ? amounts(balance.remaining, currency) : "未知"],
    ];
    detail.append(heading, scope, metrics(entries));
    if (availableLabel === "关闭后余量") {
      const notice = document.createElement("p");
      notice.className = "muted";
      notice.textContent = "来源已关闭，当前不可办理新增归属。" +
        (line.basis === "quantity" && rest.remainingQuantity !== "0"
          ? "如需关闭更正后的余量，请选择“关闭来源指定数量”。" : "");
      detail.append(notice);
    }

    const list = document.createElement("ul");
    list.className = "invoice-trace-list";
    for (const { allocation } of index.allocationsBySource.get(source.id) ?? []) {
      const invoice = index.invoices.get(allocation.invoiceId);
      const face = index.invoiceLines.get(allocation.lineId);
      if (request.status === "draft" || allocation.owner.kind !== "requestSource" || allocation.owner.requestId !== request.id ||
          invoice?.direction !== request.direction || face?.invoiceId !== invoice.id) continue;
      const item = document.createElement("li");
      item.dataset.traceAllocation = allocation.id;
      const identity = document.createElement("strong");
      identity.textContent = invoicePaperLabel(invoice) + " · " + invoicePaperLineLabel(face);
      const allocated = document.createElement("p");
      allocated.textContent = "本次归属 " + (line.basis === "quantity" ? allocation.quantityEffect + " " + line.materialUnit + " · " : "") +
        amounts(allocation, invoice.currency);
      const belongs = document.createElement("p");
      belongs.className = "muted";
      const scope = invoiceAllocationScope(facts, allocation);
      belongs.textContent = [scope.projectId ? name("projects", scope.projectId.slice(4)) : "未归项目",
        scope.packageId ? name("packages", scope.packageId.slice(4)) : "包件未知",
        scope.obligationId ? name("obligations", scope.obligationId.slice(4)) : "商业义务未知",
        "归属记录 " + allocation.id.slice(4)].join(" · ");
      const link = replacementButton("查看票据", focusAfter => tracePaper({
        requestId: request.id, sourceId: source.id, invoiceId: invoice.id, allocationId: allocation.id,
      }, focusAfter));
      link.dataset.openAllocation = allocation.id;
      link.setAttribute("aria-label", "查看票据 " + identity.textContent + " · 归属记录 " + allocation.id.slice(4));
      item.append(identity, allocated, belongs, link);
      list.append(item);
    }
    if (list.childElementCount) {
      const heading = document.createElement("h6");
      heading.textContent = "实际归属票据";
      detail.append(heading, list);
    } else {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "暂无同向实际归属。";
      detail.append(empty);
    }
    const events = index.sourceEvents.get(source.id);
    if (events?.length)
      detail.append(eventList("来源处置依据", events, currency, line));
    return detail;
  }

  function begin() {
    clear();
    node("invoice-editor").hidden = false;
    node("invoice-editor-title").textContent = actual() ? "登记真实票据" : "开票申请";
    mode();
    notice();
    mark();
  }
  function openAllocation(lineId: string, allocationId = "") {
    selectedActualLine = lineId;
    editingAllocation = allocationId;
    node("invoice-allocation").hidden = false;
    const invoice = facts.invoices.find(i => i.id === facts.invoiceLines.find(l => l.id === lineId)?.invoiceId);
    if (!invoice)
      throw new Error("票据行不存在，请刷新");
    inputs.prefillChoice("invoice-currency", invoice.currency, "CNY");
    const allocation = facts.allocations.find(a => a.id === allocationId);
    const scope = allocation ? invoiceAllocationScope(facts, allocation) : null;
    const scopeLabel = node("invoice-allocation-scope");
    scopeLabel.hidden = scope === null;
    scopeLabel.textContent = scope === null ? "" : "当前归属 " + [
      scope.projectId ? name("projects", scope.projectId.slice(4)) : "未归项目",
      scope.packageId ? name("packages", scope.packageId.slice(4)) : "",
      scope.obligationId ? name("obligations", scope.obligationId.slice(4)) : "",
    ].filter(Boolean).join(" · ");
    inputs.prefillChoice("invoice-owner-kind", allocation?.owner.kind ?? "requestSource", "requestSource");
    field("invoice-owner-target").value = "";
    ownerOptions();
    for (const id of ["invoice-covered-quantity", "invoice-covered-net", "invoice-covered-tax", "invoice-covered-gross", "invoice-anchor", "invoice-fulfill-evidence", "invoice-allocation-evidence"])
      field(id).value = "";
    if (allocation) {
      const owner = allocation.owner;
      field("invoice-owner-target").value = owner.kind === "requestSource" ? owner.requestSourceId : owner.kind === "planItem" ? owner.planItemId.slice(4) : owner.kind === "columnBatch" ? owner.columnBatchId.slice(4) : owner.kind === "obligation" ? owner.obligationId.slice(4) : owner.projectId.slice(4);
      field("invoice-anchor").value = allocation.originalBlueAllocationId ?? "";
      field("invoice-covered-quantity").value = allocation.quantityEffect;
      const currency = facts.invoices.find(i => i.id === allocation.invoiceId)!.currency;
      field("invoice-covered-net").value = formatAmountMinor(BigInt(allocation.netAmount), currency);
      field("invoice-covered-tax").value = formatAmountMinor(BigInt(allocation.taxAmount), currency);
      field("invoice-covered-gross").value = formatAmountMinor(BigInt(allocation.grossAmount), currency);
    }
    field("invoice-allocation-evidence").value = "";
    node("invoice-allocation-evidence-label").hidden = !allocation;
    node("invoice-remove").hidden = !allocation;
    node("invoice-allocate").textContent = allocation ? "预览更正归属" : "预览本次归属";
    allocationMode();
    availability();
  }
  function beginSources(id: string) {
    const request = facts.requests.find(request => request.id === id);
    if (!request || request.status !== "confirmed")
      throw new Error("请选择已确认申请");
    clear();
    editing = id;
    sourceOnly = true;
    node("invoice-editor").hidden = false;
    node("invoice-editor-title").textContent = `补充来源 · ${request.requestNo}`;
    lines = request.lineIds.map(lineId => facts.requestLines.find(l => l.id === lineId)!).filter(line => !facts.requestSources.some(source => source.requestLineId === line.id)).map(line => ({ key: "source_" + line.id, request: line, actual: null, sources: [], autoCode: false }));
    inputs.prefillChoice("invoice-source-kind", request.direction === "red" ? "originalBlue" : "obligation", "obligation");
    sourceOptions();
    mode();
    renderLines();
    availability();
  }
  function allocationMode() {
    const line = facts.invoiceLines.find(l => l.id === selectedActualLine);
    if (!line)
      return;
    const invoice = facts.invoices.find(i => i.id === line.invoiceId)!;
    const zero = line.redKind === "priceDiscount" || toScaled(parseDecimal(line.quantity, { maxScale: 3, allowNegative: true })).value === 0n;
    for (const id of ["invoice-covered-net", "invoice-covered-tax", "invoice-covered-gross"])
      field(id).closest<HTMLElement>("label")!.hidden = !zero;
    field("invoice-covered-quantity").closest<HTMLElement>("label")!.hidden = zero;
    field("invoice-anchor").closest<HTMLElement>("label")!.hidden = invoice.direction !== "red";
    const source = value("invoice-owner-kind") === "requestSource" ? facts.requestSources.find(s => s.id === value("invoice-owner-target")) : null;
    const amount = source && facts.requestLines.find(l => l.id === source.requestLineId)?.basis === "amount";
    field("invoice-fulfill-evidence").closest<HTMLElement>("label")!.hidden = !amount || !!editingAllocation;
    if (source && invoice.direction === "red")
      field("invoice-anchor").value = source.originalBlueAllocationId ?? "";
    selectionLabel("invoice-owner-target", "invoice-owner-selection");
  }
  function mode() {
    for (const id of ["invoice-code-label", "invoice-original-label", "invoice-convention-label", "invoice-line-spec-label", "invoice-line-kind-label"])
      node(id).hidden = !actual();
    for (const id of ["invoice-customer-label", "invoice-line-customer-label", "invoice-line-inclusive-label", "invoice-line-tax-label", "invoice-source-editor"])
      node(id).hidden = actual();
    node("invoice-line-basis-label").hidden = actual();
    node("invoice-batch-editor").hidden = actual();
    for (const label of panel.querySelectorAll<HTMLElement>("[data-actual-amount]"))
      label.hidden = !actual() && value("invoice-line-basis") !== "amount";
    node("invoice-save-draft").hidden = actual() || sourceOnly;
    field("invoice-evidence").closest<HTMLElement>("label")!.hidden = !editing || sourceOnly;
    node("invoice-save").textContent = sourceOnly ? "预览保存来源" : actual() ? (editing ? "预览更正票据" : "预览登记原票") : "预览确认申请";
    node("invoice-head-fields").hidden = sourceOnly;
    node("invoice-line-fields").hidden = sourceOnly;
    node("invoice-batch-editor").hidden = sourceOnly || actual();
    for (const id of ["invoice-line-add", "invoice-lines-merge", "invoice-line-split"])
      node(id).hidden = sourceOnly;
    node("invoice-line-update").hidden = sourceOnly || !picked;
  }
  function lineInputValues() {
    return Array.from(node("invoice-line-fields").querySelectorAll<HTMLInputElement | HTMLSelectElement>("input:not(#invoice-line-material-search), select"), input => input.value);
  }
  function lineInputIndex(id: string) {
    return Array.from(node("invoice-line-fields").querySelectorAll("input:not(#invoice-line-material-search), select")).indexOf(field(id));
  }
  function lineInputsChanged(except?: string) {
    const skip = except ? lineInputIndex(except) : -1;
    const selectedLine = lines.find(line => line.key === picked);
    return !!(selectedLine?.request && selectedLine.autoCode !== lineCustomerAuto)
      || lineInputValues().some((input, index) => index !== skip && input !== appliedLineInputs[index]);
  }
  /** 行输入有未应用改动时阻断确认、草稿、快捷键与切换行：不默默保存旧行，也不覆盖当前输入；补充来源路径不涉及行输入。 */
  function lineInputsApplied() {
    if (sourceOnly || !lineInputsChanged())
      return true;
    const subject = actual() ? "票面行" : "通知行";
    const action = picked ? "invoice-line-update" : "invoice-line-add";
    message(picked ? `${subject}有未应用的修改，请先点击「更新选中行」。` : `${subject}有未添加的内容，请先点击「添加行」。`, true);
    node(action).focus();
    return false;
  }
  /** 物料客户码：合同特定码优先，同客户全局码兜底；缺失或冲突（多个候选）返回 null。 */
  function materialCustomerCode(materialId: string, agreementId: string) {
    const agreement = rows("agreements").find(row => row.id === agreementId);
    if (!agreement)
      return null;
    const scoped = rows("customer_material_codes").filter(row => row.values.material === materialId && row.values.party === agreement.values.customer && row.values.agreement === agreementId);
    const global = rows("customer_global_codes").filter(row => row.values.material === materialId && row.values.party === agreement.values.customer);
    const known = [...new Set((scoped.length ? scoped : global).flatMap(row => typeof row.values.code === "string" && row.values.code ? [row.values.code] : []))];
    return known.length === 1 ? known[0] : null;
  }
  /** 票头合同实际变化时重解客户码；仅打开、合同未变化、补充来源与真实票不动。
   *  自动带入的行（本次选物料、定额展开、重开草稿时已判定为自动带入或空码）按新合同重解；人工码（手填、未映射、原合同未知，来源在草稿初始化时一次判定）
   *  保留并提示复核，当前行已手填的输入也不改写。新合同下缺失或冲突置空待补（确认阻断、草稿可存）。 */
  function resolveCustomerCodes() {
    const agreement = value("invoice-agreement");
    if (agreement === agreementResolved)
      return;
    agreementResolved = agreement;
    const resolve = (materialId: string | null, agreementId: string) => materialId === null || !agreementId ? null : materialCustomerCode(materialId.slice(4), agreementId);
    let updated = 0, missing = 0, kept = 0;
    const manualPending = !lineCustomerAuto && lines.some(line => line.key === picked && line.autoCode);
    // 基线跟随已加入的通知行；当前输入可以保留尚未应用的手填值。
    const setAppliedCustomerCode = (code: string | null) => {
      const index = lineInputIndex("invoice-line-customer");
      appliedLineInputs = appliedLineInputs.map((input, at) => at === index ? code ?? "" : input);
    };
    for (const line of lines) {
      const r = line.request;
      if (!r)
        continue;
      // 人工码不随合同改写，只提示复核。
      if (!line.autoCode) {
        if (r.customerMaterialCode !== null)
          kept++;
        continue;
      }
      const code = resolve(r.materialId, agreement);
      if (code === r.customerMaterialCode)
        continue;
      // 只有自动带入且仍选中同一物料的输入才跟随已加入的行变化。
      if (picked === line.key) {
        setAppliedCustomerCode(code);
        if (lineCustomerAuto && value("invoice-line-material") === r.materialId?.slice(4))
          inputs.prefillText("invoice-line-customer", code ?? "");
      }
      editedLines.get(line)?.delete("invoice-line-customer");
      line.request = { ...r, customerMaterialCode: code };
      code === null ? missing++ : updated++;
    }
    // 尚未加入（或当前行未被重解）的自动码输入随合同同步重解。
    if (lineCustomerAuto) {
      const code = resolve(value("invoice-line-material") ? invoiceIds.material(value("invoice-line-material")) : null, agreement);
      if (code !== (value("invoice-line-customer") || null)) {
        inputs.prefillText("invoice-line-customer", code ?? "");
        if (!picked)
          setAppliedCustomerCode(code);
        code === null ? missing++ : updated++;
      }
    }
    const parts = [updated ? `${updated} 处按新合同更新` : "", missing ? `${missing} 处在新合同下缺失或冲突，已置空待补` : "", kept ? `${kept} 行手填、未映射或原合同未知的客户码未改动，请确认仍适用于新合同` : "", manualPending ? "当前行的客户码输入为手填，未改动；点击「更新选中行」后以手填为准" : ""].filter(Boolean);
    if (updated || missing)
      renderLines();
    if (parts.length)
      message(`票头合同已切换${updated || missing ? "，已重解客户码" : ""}：${parts.join("；")}。`);
  }
  /** 整单关闭/取消后的余量是终止未执行历史而非当前可办理量：不计入已执行，保留账本差异与来源快照。
   *  金额型 consumedGrossAmount 含 fulfillAmount + closeRemaining，不能标为已兑现：按来源兑现额与来源关闭金额分别呈现，余额标为终止时未处理。 */
  function terminatedRemaining(rest: InvoiceRequestRemainderLine, basis: "quantity" | "amount", currency: string, label: string) {
    const closed = rest.closedQuantity === "0" ? "" : ` · 已关闭 ${rest.closedQuantity}`;
    return basis === "amount"
      ? `${label} · 当前可办金额 ${money("0", currency)} · 按来源兑现 ${money(rest.fulfilledGrossAmount, currency)} · 来源关闭金额 ${money(rest.closedGrossAmount, currency)} · 终止未处理余额 净 ${money(rest.remainingNetAmount, currency)} / 税 ${money(rest.remainingTaxAmount, currency)} / 总 ${money(rest.remainingGrossAmount, currency)}；金额分差 ${money(rest.amountDifferenceGross, currency)}（兑现+关闭−实际归属）`
      : `${label} · 当前可办 0 · 已执行 ${rest.executedQuantity}${closed} · 终止未执行 ${rest.remainingQuantity}（不计入已执行）；金额分差 ${money(rest.amountDifferenceGross, currency)}`;
  }
  function inputLine(old?: EditLine): EditLine {
    const basis = value("invoice-line-basis") === "amount" ? "amount" : "quantity";
    const currency = value("invoice-currency"), material = value("invoice-line-material") ? invoiceIds.material(value("invoice-line-material")) : null, quantity = need("invoice-line-quantity"), name = need("invoice-line-name"), unit = value("invoice-line-unit"), price = value("invoice-line-price") || null, rate = value("invoice-line-rate") || null, key = old?.key ?? "line_" + (++counter);
    if (actual()) {
      const redKind = value("invoice-line-kind");
      if (redKind !== "" && redKind !== "physicalReturn" && redKind !== "priceDiscount")
        throw new Error("请选择红票原因");
      return {
        key, request: null, sources: [], actual: {
          id: old?.actual?.id ?? invoiceIds.actualLine("new_" + counter), order: 1, faceName: name, faceSpec: value("invoice-line-spec") || null, faceUnit: unit || null, materialId: material, redKind: redKind || null, quantity, unitPrice: price, taxRate: rate, netAmount: minor(need("invoice-line-net"), currency), taxAmount: minor(need("invoice-line-tax-amount"), currency), grossAmount: minor(need("invoice-line-gross"), currency)
        },
        autoCode: false
      };
    }
    if (!unit)
      need("invoice-line-unit");
    const taxBasis = value("invoice-line-tax") === "inclusive" ? "inclusive" : "exclusive";
    const hasAmount = ["invoice-line-net", "invoice-line-tax-amount", "invoice-line-gross"].some(id => value(id).trim() !== "");
    const amount = basis === "amount" ? (hasAmount ? {
      net: BigInt(minor(need("invoice-line-net"))), tax: BigInt(minor(need("invoice-line-tax-amount"))), gross: BigInt(minor(need("invoice-line-gross")))
    } : null) : price !== null && rate !== null ? calculate(quantity, price, rate, currency, taxBasis) : null;
    return {
      key, actual: null, sources: old?.sources ?? [], autoCode: lineCustomerAuto, fromMerge: old?.fromMerge, request: {
        id: old?.request?.id ?? invoiceIds.requestLine("new_" + counter), order: 1, basis, quantity: basis === "amount" ? "0" : quantity, expectedNetAmount: amount?.net.toString() ?? null, expectedTaxAmount: amount?.tax.toString() ?? null, expectedGrossAmount: amount?.gross.toString() ?? null, currency, materialId: material, customerMaterialCode: value("invoice-line-customer") || null, materialName: name, materialUnit: unit, priceSnapshot: { taxBasis, unitPrice: price, inclusiveUnitPrice: value("invoice-line-inclusive") || null, taxRate: rate }
      }
    };
  }
  function renderLines() {
    const body = node<HTMLTableSectionElement>("invoice-edit-lines");
    body.replaceChildren();
    lines.forEach((line, index) => {
      const item = line.actual ?? line.request!;
      const currency = line.actual ? value("invoice-currency") : line.request!.currency;
      const amounts = line.actual ? [line.actual.netAmount, line.actual.taxAmount, line.actual.grossAmount] : [line.request!.expectedNetAmount, line.request!.expectedTaxAmount, line.request!.expectedGrossAmount];
      const request = line.request;
      const name = line.actual?.faceName ?? request?.materialName;
      const showCode = line.fromMerge && request?.basis === "quantity" && (request.materialId !== null || request.customerMaterialCode !== null);
      const displayName = showCode ? `${name} · 客户物料代码 ${request.customerMaterialCode ?? "待补"}` : name;
      const row = cellRow(body, [
        "", displayName, `${item.quantity} ${line.actual?.faceUnit ?? request?.materialUnit ?? ""}`, line.actual?.unitPrice ?? request?.priceSnapshot.unitPrice ?? "未知", amounts.map(amount => money(amount, currency)).join("/")
      ]);
      const check = document.createElement("input");
      check.type = "checkbox";
      check.value = line.key;
      check.className = "invoice-merge-pick";
      check.setAttribute("aria-label", `合并第${index + 1}行 ${line.actual?.faceName ?? line.request?.materialName ?? ""}`.trim());
      check.hidden = sourceOnly;
      row.cells[0].append(check);
      const actions = row.insertCell();
      actions.append(button(sourceOnly ? "选择行" : "编辑行", () => edit(line.key)));
      if (!sourceOnly)
        actions.append(button("移除", () => {
          lines = lines.filter(l => l !== line);
          if (picked === line.key) {
            picked = "";
            appliedLineInputs = lineInputValues();
            mode();
          }
          renderLines();
          mark();
        }));
    });
    renderSources();
    notice();
  }
  function edit(key: string) {
    if (lineInputsApplied())
      fillLineEditor(key);
  }
  function fillLineEditor(key: string) {
    picked = key;
    const line = lines.find(l => l.key === key)!;
    lineCustomerAuto = line.autoCode;
    const r = line.request, a = line.actual;
    lineMaterial.setValue((a?.materialId ?? r?.materialId)?.slice(4) ?? "");
    const entered = editedLines.get(line);
    inputs.prefillText("invoice-line-name", a?.faceName ?? r?.materialName ?? "", entered);
    inputs.prefillText("invoice-line-unit", a?.faceUnit ?? r?.materialUnit ?? "", entered);
    inputs.prefillText("invoice-line-quantity", a?.quantity ?? r?.quantity ?? "", entered);
    inputs.prefillText("invoice-line-price", a?.unitPrice ?? r?.priceSnapshot.unitPrice ?? "", entered);
    inputs.prefillText("invoice-line-rate", a?.taxRate ?? r?.priceSnapshot.taxRate ?? "", entered);
    inputs.prefillText("invoice-line-customer", r?.customerMaterialCode ?? "", entered);
    inputs.prefillText("invoice-line-inclusive", r?.priceSnapshot.inclusiveUnitPrice ?? "", entered);
    inputs.prefillText("invoice-line-spec", a?.faceSpec ?? "", entered);
    inputs.prefillChoice("invoice-line-kind", a?.redKind ?? "", "", entered);
    if (r) {
      inputs.prefillChoice("invoice-line-tax", r.priceSnapshot.taxBasis, "exclusive", entered);
      inputs.prefillChoice("invoice-line-basis", r.basis, "quantity", entered);
    }
    for (const [id, amount] of [["invoice-line-net", a?.netAmount ?? r?.expectedNetAmount], ["invoice-line-tax-amount", a?.taxAmount ?? r?.expectedTaxAmount], ["invoice-line-gross", a?.grossAmount ?? r?.expectedGrossAmount]] as const)
      inputs.prefillText(id, amount == null ? "" : formatAmountMinor(BigInt(amount), value("invoice-currency")), entered);
    appliedLineInputs = lineInputValues();
    mode();
    renderSources();
    field("invoice-line-name").focus();
  }
  function notice() {
    if (actual()) {
      node("invoice-notice").textContent = "票面按原金额保存，未归属部分留待核对。";
      return;
    }
    try {
      const dataset = buildInvoiceNoticeDataset(lines.filter(l => l.request?.basis === "quantity").map((l, index) => {
        const r = l.request!;
        return {
          id: r.id, order: index + 1, materialName: r.materialName, customerMaterialCode: r.customerMaterialCode, unit: r.materialUnit, currency: r.currency, quantity: r.quantity ?? "0", unitPrice: r.priceSnapshot.unitPrice, taxBasis: r.priceSnapshot.taxBasis, taxRate: r.priceSnapshot.taxRate, netAmount: r.expectedNetAmount, taxAmount: r.expectedTaxAmount, grossAmount: r.expectedGrossAmount, inclusiveUnitPrice: r.priceSnapshot.inclusiveUnitPrice
        };
      }));
      node("invoice-notice").textContent = `${dataset.priceTitle ?? "通知"} · ${dataset.rows.flatMap(r => r.issues.map(i => i.detail)).join("；") || "快照完整，可确认"}`;
    }
    catch (error) {
      node("invoice-notice").textContent = String(error);
    }
  }
  function sourceOptions() {
    const kind = value("invoice-source-kind");
    const entries: Choice[] = [];
    if (kind === "originalBlue") entries.push(...blueAnchors);
    else if (kind === "invoice") {
      const docs = byId(facts.invoices);
      for (const line of facts.invoiceLines) entries.push([line.id, [docs.get(line.invoiceId)?.invoiceNo, line.faceName].filter(Boolean).join(" · ")]);
    } else if (kind === "application") {
      const docs = byId(facts.requests);
      for (const line of facts.requestLines) entries.push([line.id, [docs.get(line.requestId)?.requestNo, line.materialName].filter(Boolean).join(" · ")]);
    } else if (kind === "delivery" || kind === "instructionLine") {
      const documents = byId(rows("delivery_documents"));
      for (const line of rows("delivery_lines")) {
        const header = documents.get(String(line.values.document));
        if (!header || invoiceDeliverySourceKind(header.values.phase) !== kind) continue;
        entries.push([line.id, [header.values.document_no || header.id, name("materials", line.values.material), line.values.quantity].filter(Boolean).join(" · ")]);
      }
    } else {
      const entity = kind === "planItem" ? "invoice_plan_items" : kind === "columnBatch" ? "column_batches" : "obligations";
      for (const row of rows(entity)) {
        entries.push([row.id, kind === "planItem" ? trace().planLabel(row.id) : name(entity, row.id)]);
      }
    }
    options("invoice-source-target", entries);
  }
  function renderSources() {
    const list = node("invoice-edit-sources");
    list.replaceChildren();
    const line = lines.find(l => l.key === picked);
    if (!line) return;
    line.sources.forEach((source, index) => {
      const li = document.createElement("li");
      const amount = source.quantity === undefined ? "权重 " + source.weight : "数量 " + source.quantity;
      li.textContent = (sourceLabels.get(source) ?? "已选来源") + " · " + amount + " ";
      li.append(button("移除来源", () => { line.sources.splice(index, 1); renderSources(); mark(); }));
      list.append(li);
    });
  }
  function ownerOptions() {
    const kind = value("invoice-owner-kind");
    if (kind === "requestSource") {
      const index = trace();
      const face = index.invoiceLines.get(selectedActualLine);
      const invoice = face && index.invoices.get(face.invoiceId);
      const editingOwner = index.allocations.get(editingAllocation)?.owner;
      const choices: Choice[] = [];
      for (const source of facts.requestSources) {
        const line = index.requestLines.get(source.requestLineId);
        const request = line && index.requests.get(line.requestId);
        const isExisting = editingOwner?.kind === "requestSource" && editingOwner.requestSourceId === source.id;
        if (!request || !line || (!isExisting && (request.status !== "confirmed" || request.direction !== invoice?.direction))) continue;
        const rest = remainderOf(request.id).lines.find(candidate => candidate.lineId === line.id)?.sources.find(candidate => candidate.sourceId === source.id);
        if (rest && (!rest.closedRemaining || isExisting)) choices.push([source.id, sourceChoice(source, line, request, rest)]);
      }
      options("invoice-owner-target", choices);
    } else {
      const entity = kind === "project" ? "projects" : kind === "planItem" ? "invoice_plan_items" : kind === "columnBatch" ? "column_batches" : "obligations";
      options("invoice-owner-target", rows(entity).map(row => [row.id, kind === "planItem" ? trace().planLabel(row.id) : name(entity, row.id)]));
    }
  }
  async function submit(write: InvoiceWrite) {
    await prepare(write.plan, async (result) => {
      clear();
      const id = appliedInvoiceSelection(write, result);
      selected = actual() ? invoiceIds.invoice(id) : invoiceIds.request(id);
      message("已保存，正在重新读取。");
      await load();
      return "invoicing";
    });
    message("预览已就绪，请到设置确认保存；输入已保留。");
    availability();
  }
  function save(draft: boolean) {
    if (!mayNavigate() || !lineInputsApplied())
      return;
    const sourceQuantity = field("invoice-source-quantity");
    if (!actual() && inputs.entered(sourceQuantity)) {
      message("来源数量或分配权重尚未加入，请先点击「加入来源」或清空输入。", true);
      sourceQuantity.focus();
      return;
    }
    return preview(async () => {
      if (sourceOnly) {
        if (!editing || editing !== selected) throw new Error("申请已切换，请重新选择要补充来源的申请。");
        await submit(assignInvoiceRequestSources(data, facts, editing, lines.filter(line => line.sources.length).map(line => ({ requestId: editing, lineId: line.request!.id, shares: line.sources }))));
        return;
      }
      if (!lines.length)
        throw new Error("请至少添加一个真实行");
      const currency = value("invoice-currency");
      const direction: InvoiceDirection = value("invoice-direction") === "red" ? "red" : "blue";
      if (actual()) {
        const faceDirection = editing ? facts.invoices.find(invoice => invoice.id === editing)!.direction : direction;
        const faceLines = lines.map((line, index) => {
          const face = line.actual!;
          return { ...face, order: index + 1, redKind: faceDirection === "red" ? face.redKind : null };
        });
        const input = {
          id: editing || invoiceIds.invoice("new"), direction: faceDirection, invoiceNo: need("invoice-number"), invoiceCode: value("invoice-code") || null, date: need("invoice-date"), currency, signConvention: value("invoice-convention") === "magnitude" ? "magnitude" as const : "signed" as const, originalInvoiceId: value("invoice-original") || null, agreementId: value("invoice-agreement") ? invoiceIds.agreement(value("invoice-agreement")) : null, packageId: value("invoice-package") ? invoiceIds.package(value("invoice-package")) : null, lines: faceLines
        };
        await submit(editing ? correctInvoice(data, facts, { ...input, invoiceId: editing, id: "evt_new", invoiceDate: input.date, date: null, evidence: need("invoice-evidence") }) : saveActualInvoice(data, facts, input));
        return;
      }
      const requestId = editing || invoiceIds.request("new_" + (++counter));
      const requestLines = lines.map((line, index) => {
        const r = line.request!;
        const amounts = r.basis === "quantity" && r.priceSnapshot.unitPrice !== null && r.priceSnapshot.taxRate !== null ? calculate(r.quantity ?? "0", r.priceSnapshot.unitPrice, r.priceSnapshot.taxRate, r.currency, r.priceSnapshot.taxBasis) : null;
        return {
          ...r, order: index + 1, expectedNetAmount: draft ? null : amounts?.net.toString() ?? r.expectedNetAmount, expectedTaxAmount: draft ? null : amounts?.tax.toString() ?? r.expectedTaxAmount, expectedGrossAmount: draft ? null : amounts?.gross.toString() ?? r.expectedGrossAmount
        };
      });
      if (!draft) {
        const notice = buildInvoiceNoticeDataset(requestLines.filter(r => r.basis === "quantity").map(r => ({
          id: r.id, order: r.order, materialName: r.materialName, customerMaterialCode: r.customerMaterialCode, unit: r.materialUnit, currency: r.currency, quantity: r.quantity ?? "0", unitPrice: r.priceSnapshot.unitPrice, taxBasis: r.priceSnapshot.taxBasis, taxRate: r.priceSnapshot.taxRate, netAmount: r.expectedNetAmount, taxAmount: r.expectedTaxAmount, grossAmount: r.expectedGrossAmount, inclusiveUnitPrice: r.priceSnapshot.inclusiveUnitPrice
        })));
        if (notice.rows.some(row => row.issues.length))
          throw new Error("通知快照缺少客户码、价格或税率依据，请保存草稿或补齐后确认");
      }
      if (draft && lines.some(line => line.sources.length))
        throw new Error("草稿金额未知，不能保存来源占用；请先补齐通知快照并确认");
      await submit(requestWrite({
        id: requestId, direction, requestNo: need("invoice-number"), date: need("invoice-date"), currency, projectId: null, packageId: value("invoice-package") ? invoiceIds.package(value("invoice-package")) : null, agreementId: value("invoice-agreement") ? invoiceIds.agreement(value("invoice-agreement")) : null, customerCode: value("invoice-customer") || null, status: draft ? "draft" : "confirmed", lines: requestLines
      }, lines.filter(line => line.sources.length).map(line => ({ requestId, lineId: line.request!.id, shares: line.sources }))));
    });
  }
  function beginCorrection(id: string) { const invoice = facts.invoices.find(i => i.id === id)!; clear(); editing = id; node("invoice-editor").hidden = false; node("invoice-editor-title").textContent = "有依据更正真实票据"; field("invoice-number").value = invoice.invoiceNo; field("invoice-code").value = invoice.invoiceCode ?? ""; field("invoice-date").value = invoice.date; inputs.prefillChoice("invoice-direction", invoice.direction, "blue"); inputs.prefillChoice("invoice-currency", invoice.currency, "CNY"); inputs.prefillChoice("invoice-convention", invoice.signConvention, "signed"); field("invoice-original").value = invoice.originalInvoiceId ?? ""; field("invoice-agreement").value = invoice.agreementId?.slice(4) ?? ""; field("invoice-package").value = invoice.packageId?.slice(4) ?? ""; lines = invoice.lineIds.map(lineId => facts.invoiceLines.find(l => l.id === lineId)!).map(line => ({ key: "saved_" + line.id, actual: line, request: null, sources: [], autoCode: false })); mode(); renderLines(); mark(); }
  node("invoice-new").onclick = () => replace(begin, node("invoice-new"));
  node("invoice-refresh").onclick = () => {
    if (busy || authority.pending || authority.pendingUnknown) return;
    let revision = snapshotRevision;
    const refresh = async () => {
      if (revision !== snapshotRevision || busy || authority.pending || authority.pendingUnknown) return false;
      let refreshed = false;
      await act(async () => {
        const request = load();
        const read = snapshotRevision;
        try { await request; }
        catch (error) {
          // 本次读取暂时失败可在同一确认中重试，撤权或另一次重读则使确认失效。
          if (!snapshotAccessLost(error)) revision = read;
          throw error;
        }
        if (read !== snapshotRevision) return;
        clear();
        refreshed = true;
      });
      return refreshed;
    };
    if (dirty)
      confirmDiscard(refresh, node("invoice-refresh"));
    else
      void refresh();
  };
  node("invoice-discard").onclick = () => {
    if (locked()) return;
    const revision = snapshotRevision;
    if (dirty)
      confirmDiscard(async () => {
        if (revision !== snapshotRevision || !dirty || locked()) return false;
        clear();
        return true;
      }, node("invoice-discard"));
    else
      clear();
  };
  field("invoice-view").onchange = () => {
    const next = value("invoice-view");
    if (!mayNavigate() || dirty || (next !== "requests" && next !== "actual")) {
      setView(shownView);
      return;
    }
    if (shownView === next) return;
    clear();
    setView(next);
    selected = "";
    traceOrigin = undefined;
    node("invoice-detail").replaceChildren();
    renderList();
  };
  field("invoice-source-kind").onchange = () => { if (mayNavigate()) sourceOptions(); };
  field("invoice-owner-kind").onchange = () => { if (mayNavigate()) { ownerOptions(); allocationMode(); } };
  field("invoice-owner-target").onchange = () => { if (mayNavigate()) allocationMode(); };
  field("invoice-action-source").onchange = () => { if (mayNavigate()) dispositionSelection(); };
  field("invoice-line-material").onchange = () => run(() => {
    const material = rows("materials").find(r => r.id === value("invoice-line-material"));
    // 真实票据的原票面名称/单位/数量是原件事实：选择或取消内部物料映射只改映射，一律不改写票面（留空也不由内部物料带入）。
    if (actual()) {
      mark();
      return;
    }
    if (material) {
      inputs.prefillText("invoice-line-name", String(material.values.name ?? ""));
      inputs.prefillText("invoice-line-unit", String(material.values.unit ?? ""));
      inputs.prefillText("invoice-line-customer", (value("invoice-agreement") ? materialCustomerCode(material.id, value("invoice-agreement")) : null) ?? "");
      lineCustomerAuto = true;
    }
    else {
      // 取消物料选择：旧物料自动带入的客户码不属于未映射行，清空待补（无码不能正式确认，可存草稿）；手填码保留可直接录码。
      if (lineCustomerAuto) {
        inputs.prefillText("invoice-line-customer", "");
        message("已取消物料选择：原物料自动带入的客户码已清空；未映射行请手工填写客户码（留空不能正式确认，可存草稿）。");
      }
      else
        message("已取消物料选择：手填客户码已保留，可按未映射行直接录码。");
    }
    mark();
  });
  node("invoice-line-add").onclick = () => run(() => {
    const line = inputLine();
    editedLines.set(line, enteredLineFields());
    lines.push(line);
    picked = line.key;
    appliedLineInputs = lineInputValues();
    mode();
    renderLines();
    mark();
  });
  node("invoice-line-update").onclick = () => run(() => {
    const previous = lines.find(line => line.key === picked);
    if (!previous)
      throw new Error("请先选择需要更新的行");
    const line = inputLine(previous);
    editedLines.set(line, enteredLineFields());
    lines = lines.map(old => old === previous ? line : old);
    appliedLineInputs = lineInputValues();
    renderLines();
    mark();
  });
  node("invoice-source-add").onclick = () => run(() => {
    const line = lines.find(l => l.key === picked);
    if (!line?.request)
      throw new Error("请先选择通知行");
    const kind = value("invoice-source-kind"), target = need("invoice-source-target"), quantity = need("invoice-source-quantity"), id = "rs_new_" + (++counter);
    let share: RequestSourceShare = { id, quantity, ...invoiceSourceSelection(data, kind, target) };
    if (line.request.basis === "amount") {
      const weight = Number(quantity);
      if (!Number.isSafeInteger(weight) || weight <= 0)
        throw new Error("金额型来源权重必须为正整数");
      share = { ...share, quantity: undefined, weight };
    }
    const obligation = value("invoice-source-obligation");
    if (obligation) {
      const obligationId = invoiceIds.obligation(obligation);
      if (share.obligationId && share.obligationId !== obligationId)
        throw new Error("确认商业义务与所选来源不一致，请重新选择");
      share = { ...share, obligationId };
    }
    const selectedLabel = (key: string) => node<HTMLSelectElement>(key).selectedOptions[0]?.textContent;
    sourceLabels.set(share, [selectedLabel("invoice-source-kind"), selectedLabel("invoice-source-target")].filter(Boolean).join(" · "));
    line.sources.push(share);
    // 成功加入后保留原值供连续分配。再次手填即使同文，也属于尚未加入的输入。
    inputs.prefillText("invoice-source-quantity", quantity);
    renderSources();
    mark();
  });
  node("invoice-lines-merge").onclick = () => run(() => {
    if (actual())
      throw new Error("真实票面行请按原件保留，可逐行编辑，不自动合并");
    const selected = [...panel.querySelectorAll<HTMLInputElement>(".invoice-merge-pick:checked")].map(input => lines.find(line => line.key === input.value)!);
    if (selected.length < 2)
      throw new Error("请勾选至少两行");
    if (selected.some(line => facts.requestLines.some(saved => saved.id === line.request?.id)))
      throw new Error("已保存申请行不能合并，请保留原行编辑；新建行可在保存前合并");
    if (selected.some(line => line.request?.basis !== "quantity"))
      throw new Error("只合并数量型申请行；金额型申请请保留原行");
    const mergingPicked = selected.some(line => line.key === picked);
    if (mergingPicked && lineInputsChanged())
      throw new Error("请先更新当前编辑行，再合并所选行");
    const first = selected[0].request!;
    const snapshot = first.priceSnapshot;
    if (selected.some(line => {
      const request = line.request!;
      const price = request.priceSnapshot;
      return line.sources.length || request.materialId !== first.materialId || request.materialUnit !== first.materialUnit
        || request.customerMaterialCode !== first.customerMaterialCode || price.taxBasis !== snapshot.taxBasis
        || !sameDecimal(price.unitPrice, snapshot.unitPrice, PRICE_MAX_SCALE)
        || !sameDecimal(price.inclusiveUnitPrice, snapshot.inclusiveUnitPrice, PRICE_MAX_SCALE)
        || !sameDecimal(price.taxRate, snapshot.taxRate, TAX_RATE_MAX_SCALE);
    }))
      throw new Error("只合并物料、单位、客户码、价税依据相同且尚未分配来源的行");
    if (first.materialId === null && selected.some(line => line.request!.materialName !== first.materialName))
      throw new Error("名称不同的未映射物料不能合并。请先确认内部物料。");
    const scaled = selected.map(l => toScaled(parseDecimal(l.request!.quantity!, { maxScale: 3, allowNegative: false })));
    const total = scaled.reduce((sum, q) => sum + q.value * 10n ** BigInt(3 - q.scale), 0n);
    const quantity = (total / 1000n).toString() + "." + (total % 1000n).toString().padStart(3, "0");
    const amount = first.priceSnapshot.unitPrice !== null && first.priceSnapshot.taxRate !== null ? calculate(quantity, first.priceSnapshot.unitPrice, first.priceSnapshot.taxRate, first.currency, first.priceSnapshot.taxBasis) : null;
    const merged = {
      ...selected[0],
      autoCode: selected.every(line => line.autoCode),
      fromMerge: true,
      request: {
        ...first, quantity, expectedNetAmount: amount?.net.toString() ?? null, expectedTaxAmount: amount?.tax.toString() ?? null, expectedGrossAmount: amount?.gross.toString() ?? null
      }
    };
    lines = lines.filter(line => !selected.includes(line));
    // 兼容性校验已确认单位、客户码和价税依据一致，手填字段可能来自任一行。
    // 同一内部物料可以有不同名称，合并后只保留与结果名称相符的输入。
    const entered = new Map<string, string>();
    for (const item of selected) {
      for (const [id, raw] of editedLines.get(item) ?? []) {
        if (id === "invoice-line-name" && item.request!.materialName !== first.materialName) continue;
        if (!entered.has(id)) entered.set(id, raw);
      }
    }
    editedLines.set(merged, entered.set("invoice-line-quantity", quantity));
    lines.push(merged);
    if (mergingPicked)
      fillLineEditor(merged.key);
    renderLines();
    mark();
  });
  field("invoice-line-basis").onchange = () => {
    if (!mayNavigate()) return;
    if (value("invoice-line-basis") === "amount")
      inputs.prefillText("invoice-line-quantity", "0");
    mode();
    mark();
  };
  field("invoice-package").onchange = () => { if (mayNavigate()) { selectOptions(); mark(); } };
  field("invoice-agreement").onchange = () => run(() => {
    if (!actual() && !sourceOnly)
      resolveCustomerCodes();
    mark();
  });
  // 用户亲手输入客户码后不再随合同改写。
  field("invoice-line-customer").addEventListener("input", () => { lineCustomerAuto = false; });
  node("invoice-save-draft").onclick = () => void save(true);
  node("invoice-save").onclick = () => void save(false);
  node("invoice-action-save").onclick = () => void preview(async () => {
    const type = value("invoice-action");
    if (type !== "closeQuantity" && type !== "closeRemaining" && type !== "closeRequest" && type !== "cancelRequest")
      throw new Error("未知处置");
    await submit(requestAction(data, facts, type, type === "closeRequest" || type === "cancelRequest" ? selected : need("invoice-action-source"), need("invoice-action-evidence"), value("invoice-action-date") || null, value("invoice-action-quantity") || "0"));
  });
  node("invoice-allocate").onclick = () => void preview(async () => {
    const invoice = facts.invoices.find(i => i.id === selected);
    if (!invoice || !selectedActualLine)
      throw new Error("请先选择真实票据行");
    const kind = value("invoice-owner-kind"), target = need("invoice-owner-target"), red = invoice.direction === "red";
    let share: InvoiceAllocationShare;
    const common = { id: "ial_new", originalBlueAllocationId: red ? value("invoice-anchor") || undefined : undefined };
    if (kind === "requestSource") {
      const source = facts.requestSources.find(s => s.id === target)!;
      const request = facts.requestLines.find(l => l.id === source.requestLineId)!;
      share = {
        ...common, owner: { kind, requestId: request.requestId, requestSourceId: source.id }, obligationId: source.obligationId, projectId: source.projectId, packageId: source.packageId, agreementId: source.agreementId, originalBlueAllocationId: red ? source.originalBlueAllocationId ?? undefined : undefined
      };
    }
    else if (kind === "obligation")
      share = { ...common, owner: { kind, obligationId: invoiceIds.obligation(target) }, obligationId: invoiceIds.obligation(target) };
    else if (kind === "planItem") {
      const item = rows("invoice_plan_items").find(r => r.id === target)!;
      share = {
        ...common, owner: { kind, planVersionId: invoiceIds.planVersion(String(item.values.plan_version)), planItemId: invoiceIds.planItem(target) }, obligationId: invoiceIds.obligation(String(item.values.obligation))
      };
    }
    else if (kind === "columnBatch")
      share = { ...common, owner: { kind, columnBatchId: invoiceIds.batch(target) } };
    else if (kind === "project")
      share = { ...common, owner: { kind, projectId: invoiceIds.project(target) }, projectId: invoiceIds.project(target) };
    else
      throw new Error("请选择明确归属");
    const line = facts.invoiceLines.find(l => l.id === selectedActualLine)!;
    const zero = line.redKind === "priceDiscount" || BigInt(toScaled(parseDecimal(line.quantity, { maxScale: 3, allowNegative: true })).value) === 0n;
    share = zero ? {
      ...share, netAmount: effect(need("invoice-covered-net"), red), taxAmount: effect(need("invoice-covered-tax"), red), grossAmount: effect(need("invoice-covered-gross"), red)
    } : {
      ...share, quantity: red && !value("invoice-covered-quantity").startsWith("-") ? "-" + need("invoice-covered-quantity") : need("invoice-covered-quantity")
    };
    const source = share.owner.kind === "requestSource" ? facts.requestSources.find(s => s.id === target) : null;
    const amount = source && facts.requestLines.find(l => l.id === source.requestLineId)?.basis === "amount";
    const fulfillments = amount && !editingAllocation ? [
      {
        id: "evt_new", requestSourceId: source.id, allocationId: share.id, netAmount: minor(need("invoice-covered-net")), taxAmount: minor(need("invoice-covered-tax")), grossAmount: minor(need("invoice-covered-gross")), evidence: need("invoice-fulfill-evidence")
      }
    ] : [];
    await submit(editingAllocation ? amendInvoiceAllocation(data, facts, { id: "evt_new", allocationId: editingAllocation, replacement: share, evidence: need("invoice-allocation-evidence") }) : attributeInvoice(data, facts, { invoiceId: invoice.id, lineId: line.id, shares: [share], fulfillments }));
  });
  panel.addEventListener("input", event => {
    if ((event.target as HTMLElement).closest("#invoice-editor,#invoice-allocation,#invoice-disposition"))
      mark();
  });
  node("invoice-remove").onclick = () => void preview(async () => { if (!editingAllocation)
    throw new Error("请先选择已保存归属"); await submit(amendInvoiceAllocation(data, facts, { id: "evt_new", allocationId: editingAllocation, replacement: null, evidence: need("invoice-allocation-evidence") })); });
  panel.addEventListener("keydown", event => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !node("invoice-editor").hidden) {
      event.preventDefault();
      if (!node<HTMLButtonElement>("invoice-save").disabled)
        void save(false);
    }
  });
  node("invoice-line-split").onclick = () => run(() => {
    const line = lines.find(line => line.key === picked);
    if (!line?.request || line.request.basis !== "quantity")
      throw new Error("请选择数量型申请行；真实票据按原件逐行录入");
    if (facts.requestLines.some(saved => saved.id === line.request?.id))
      throw new Error("已保存申请行不能拆分，请保留原行编辑；新建行可在保存前拆分");
    if (line.sources.length)
      throw new Error("拆行前请明确调整来源，不自动重新计价来源");
    if (lineInputsChanged("invoice-line-quantity"))
      throw new Error("通知行有未应用的其他修改，请先点击「更新选中行」，再按所填数量拆分");
    const scaled = (q: string) => { const n = toScaled(parseDecimal(q, { maxScale: 3, allowNegative: false })); return n.value * 10n ** BigInt(3 - n.scale); };
    const total = scaled(line.request.quantity!), part = scaled(need("invoice-line-quantity"));
    if (part <= 0n || part >= total)
      throw new Error("拆出数量须大于零且小于原行数量");
    const print = (q: bigint) => (q / 1000n).toString() + "." + (q % 1000n).toString().padStart(3, "0");
    const make = (q: bigint, key: string): EditLine => {
      const r = line.request!;
      const quantity = print(q);
      const amount = r.priceSnapshot.unitPrice !== null && r.priceSnapshot.taxRate !== null ? calculate(quantity, r.priceSnapshot.unitPrice, r.priceSnapshot.taxRate, r.currency, r.priceSnapshot.taxBasis) : null;
      return {
        key, actual: null, sources: [], autoCode: line.autoCode, fromMerge: line.fromMerge, request: {
          ...r, id: invoiceIds.requestLine("new_" + (++counter)), quantity, expectedNetAmount: amount?.net.toString() ?? null, expectedTaxAmount: amount?.tax.toString() ?? null, expectedGrossAmount: amount?.gross.toString() ?? null
        }
      };
    };
    const index = lines.indexOf(line);
    const parts = [make(part, "split_" + (++counter)), make(total - part, "split_" + (++counter))];
    for (const item of parts) editedLines.set(item, new Map(editedLines.get(line)).set("invoice-line-quantity", item.request!.quantity!));
    lines.splice(index, 1, ...parts);
    picked = "";
    // 所填数量已被拆分消费：当前输入成为新行草稿，不留假待办。
    appliedLineInputs = lineInputValues();
    mode();
    renderLines();
    mark();
  });
  node("invoice-batch-expand").onclick = () => run(() => {
    if (actual())
      throw new Error("真实票面不由定额自动展开");
    const pkg = need("invoice-package");
    const batches = [...node<HTMLSelectElement>("invoice-batches").selectedOptions].map(option => option.value).filter(Boolean);
    if (!batches.length)
      throw new Error("请选择列/批");
    const expanded = suggestions(data, pkg, batches);
    const agreement = value("invoice-agreement");
    let resolved = 0;
    const next: EditLine[] = [];
    for (const group of expanded)
      for (const item of group.items) {
        const material = rows("materials").find(row => row.id === item.materialId);
        if (!material)
          throw new Error("定额物料尚未映射");
        // 展开行的物料为自动映射，客户码同样按当前合同自动解析并随后续合同切换重解；缺失留空待补。
        const code = agreement ? materialCustomerCode(item.materialId, agreement) : null;
        if (code !== null)
          resolved++;
        next.push({
          key: "batch_" + (++counter), actual: null, sources: [], autoCode: true, request: {
            id: invoiceIds.requestLine("new_" + counter), order: 1, basis: "quantity", quantity: item.suggestedQuantity, expectedNetAmount: null, expectedTaxAmount: null, expectedGrossAmount: null, currency: value("invoice-currency"), materialId: invoiceIds.material(item.materialId), customerMaterialCode: code, materialName: String(material.values.name ?? ""), materialUnit: String(material.values.unit ?? ""), priceSnapshot: { taxBasis: "exclusive", unitPrice: null, inclusiveUnitPrice: null, taxRate: null }
          }
        });
      }
    if (!next.length)
      throw new Error("所选列/批缺少已确认定额，不能猜测物料数量");
    lines.push(...next);
    renderLines();
    mark();
    message(`已按明确选用的定额版本展开 ${next.length} 行物料${agreement ? `，${resolved} 行按当前合同自动解析客户码${next.length - resolved ? `、${next.length - resolved} 行缺失待补` : ""}` : "，合同未知未解析客户码"}。请核对客户码、价格税率，并逐行明确来源；未补齐可保存草稿。`);
  });
  mode();
  availability();
  function locate(entity: string | null, id: string | null, verifyResult?: (rows?: InvoiceRows) => void) {
    const available = loaded && !dirty && !authority.pending && !authority.pendingUnknown;
    verifyResult?.(available ? data : undefined);
    if (!available || !entity || !id) return;
    const ref = (table: string, key: string | null, field: string) => {
      const value = rows(table).find(row => row.id === key)?.values[field];
      return typeof value === "string" ? value : null;
    };
    // 来源链（申请来源行与来源级处置共用）：invoice_request_sources.request_line → invoice_request_lines.request 回到所属申请。
    const source = entity === "invoice_request_sources" ? id : entity === "invoice_adjustments" ? ref(entity, id, "request_source") : null;
    const viaSource = source === null ? null : ref("invoice_request_lines", ref("invoice_request_sources", source, "request_line"), "request");
    // 处置事件按已写出的外键导航，头外键优先：correctInvoice → 票据；confirm/close/cancelRequest → 申请；
    // closeQuantity/closeRemaining/fulfillAmount 正式写出时只有 request_source（无头外键），经来源链回到所属申请。
    const request = entity === "invoice_requests" ? id : entity === "invoice_adjustments" ? ref(entity, id, "request") ?? viaSource
      : entity === "invoice_request_sources" ? viaSource : entity === "invoice_request_lines" ? ref(entity, id, "request") : null;
    const invoice = entity === "actual_invoices" ? id : entity === "actual_invoice_lines" || entity === "invoice_allocations" ? ref(entity, id, "invoice")
      : entity === "invoice_adjustments" ? ref(entity, id, "actual_invoice") : null;
    if (invoice || request) {
      const target = invoice ? invoiceIds.invoice(invoice) : invoiceIds.request(request!);
      if (!(invoice ? facts.invoices : facts.requests).some(item => item.id === target))
        throw new Error("找不到来源单据，请重新读取总览");
      clear();
      traceOrigin = undefined;
      setView(invoice ? "actual" : "requests");
      selected = target;
      renderList();
      return node("invoice-detail").querySelector<HTMLElement>(".invoice-document-heading") ?? undefined;
    }
  }
  return { load, locate, revoke, clear, availability(value: boolean) { busy = value; availability(); }, hasDraft: () => dirty };
}
