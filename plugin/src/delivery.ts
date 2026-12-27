/**
 * 交付 UI：复用既有「交付」入口与宿主主题/密度 tokens；不新增顶层导航。
 * 沿 manager 的 prepare/afterApplied/availability/change/confirmDiscard 模式接入：
 * 所有保存先经原子事务预览（设置页确认保存），applied 后先标已应用再刷新，刷新失败不引导重复登记。
 * 交付实体未绑定或原生规则未确认时阻断业务保存。
 */
import type { TransactionApplied, TransactionPlan } from "@vibetable/plugin-sdk";
import type { Act, ConfirmDiscard, Prepare } from "./panel-actions.ts";
import { byId, groupBy, groupByOrder } from "./domain/indexes.ts";
import { pageRows } from "./page-rows.ts";
import { setOptions, type Choice } from "./select-options.ts";
import { materialPicker } from "./material-picker.ts";
import { CURRENCIES, DomainError, QUANTITY_MAX_SCALE } from "./domain/rules.ts";
import { compareDecimal, parseDecimal } from "./domain/decimal.ts";
import type { Authority, AuthorityRow } from "./authority.ts";
import { readWorkspace } from "./workspace.ts";
import { DELIVERY_PHASE_LABELS as PHASE_LABELS } from "./document-lookup.ts";
import { draftInputs, withdrawnDraft } from "./panel-actions.ts";
import { readFailureMessage, readNextStep, snapshotAccessLost, verifyBinding } from "./snapshot-stage.ts";
import {
  capturePackageAgreement, deliveryPackageScope, closeInstruction, confirmEditedDeliveryDraft, currentPlanItems, deliveryFactsFromRows, deliveryReadEntities, authorityDeliveryIds, canonicalDeliveryIds,
  effectiveSourceLinks, instructionScopeIssue, issueEditedInstruction, registerDelivery, saveDeliveryDraft, transferInstruction,
  updateDeliveryDraft, quantitiesEqualPrecise, type DeliveryRows, type LineDraftInput,
} from "./delivery-writes.ts";
import {
  buildDeliveryLine, confirmedProjectTotals, mergeDeliveryLines, openInstructionSources, purposeProjection, splitDeliveryLine,
  type DeliveryDocument, type DeliveryFacts, type DeliveryLine, type DeliverySource, type InstructionSourceStatus,
} from "./domain/delivery.ts";
import { authorityRefs, ids, type DeliveryDocumentId, type DeliverySourceId, type LineId } from "./domain/ids.ts";
import { formatAmountMinor } from "./domain/money.ts";
import { readLinePurpose, readTaxBasis, sumDecimalStrings, type LinePurpose, type TaxBasis } from "./domain/line.ts";

export function startDelivery(panel: HTMLElement, authority: Authority,
  act: Act,
  prepare: Prepare,
  changed: (dirty: boolean) => void,
  confirmDiscard: ConfirmDiscard,
) {
  const document = panel.ownerDocument;
  const node = <T extends HTMLElement>(id: string): T => panel.querySelector<T>("#" + id)!;
  const field = (id: string) => node<HTMLInputElement | HTMLSelectElement>(id);
  const value = (id: string) => field(id).value;
  const feedback = node("delivery-feedback");
  const fields = node<HTMLFieldSetElement>("delivery-fields");
  const lineMaterial = materialPicker(node("line-material"), "请选择物料");
  const PURPOSES = [["normal", "正常"], ["gift", "赠品"], ["afterSales", "免费售后"], ["repairRecycle", "返修回收"], ["salesReturn", "销售退回"]] as const;
  interface EditSource { recordId?: string; obligation: string; planItem: string; columnBatch: string; instructionSource: string; quantity: string }
  interface EditLine {
    recordId?: string; key: string; material: string; purpose: LinePurpose; quantity: string; unitPrice: string; currency: string;
    /** 只记录本次手工添加的行属性。不含物料、包件、价格版本或原单引用。 */
    entered?: Pick<EditLine, "purpose" | "unitPrice" | "currency" | "taxBasis" | "taxRate">;
    taxBasis: TaxBasis; taxRate: string; packageId: string; project: string; originalLine: string;
    priceVersion: string; priceNote: string; sources: EditSource[]; scopePackages?: readonly string[];
    unit?: string;
  }
  let data: DeliveryRows = {};
  let facts: DeliveryFacts = { documents: [], lines: [], sources: [] };
  let loaded = false, blocked = false, busy = false, dirty = false;
  let readSequence = 0;
  let revokedDraft: "editor" | "unadded" | null = null;
  const inputs = draftInputs(panel);
  const unaddedLineFields = ["line-quantity", "line-price", "line-rate"];
  const unaddedAmounts = [...unaddedLineFields, "source-quantity-filter"];
  const dateLabels = { "document-date": "单据日期", "issue-date": "下达日期", "actual-date": "实际交付日期" };
  const unaddedFields = [...unaddedAmounts, ...Object.keys(dateLabels)];
  function pendingLabel() {
    const labels = [];
    if (unaddedAmounts.some(id => inputs.entered(field(id)))) labels.push("未加入的量价或来源数量");
    for (const [id, label] of Object.entries(dateLabels))
      if (inputs.entered(field(id))) labels.push("未提交的" + label);
    return labels.join("、");
  }
  const reviewNotice = () => revokedDraft === "unadded"
    ? `${pendingLabel()}已保留，不能随原单保存。请先记录输入，再选择「放弃编辑」。`
    : withdrawnDraft;
  let loadedModel: Authority["model"] = null;
  let detailFacts: DeliveryFacts | null = null;
  let dirtyEditor = false;
  let registration: { agreementId: string | null } | null = null;
  const instructionBases = new Map<string, string>();
  let instructionBindings = "";
  let lines: EditLine[] = [];
  const editedQuantities = new WeakSet<EditLine | EditSource>();
  // 以编辑行和来源自身为键。重建表格时复用未确认的输入，移除或重排来源不串行。
  const splitDrafts = new WeakMap<EditLine, {
    quantity: HTMLInputElement; other: HTMLInputElement; moves: WeakMap<EditSource, HTMLInputElement>;
  }>();
  const mergeSelection = new WeakSet<EditLine>();
  let selectedLine = "";
  let editingDraft: DeliveryDocumentId | "" = "";
  // 已接受的编辑类型独立于下拉框。只在空白新单切换、载入草稿或按指令登记时确定。
  const modeSelect = node<HTMLSelectElement>("delivery-mode");
  let mode: "instruction" | "register" = "instruction";
  const draftPhase = () => mode === "instruction" ? "instruction_draft" as const : "delivery_draft" as const;
  const modeFixed = () => !!editingDraft || !!registration || dirtyEditor;
  /** 编辑器最近一次与权威事实对齐时的草稿内容快照：脏编辑器重读后据此识别“他处已改”。 */
  let draftBase = "";
  /** 非空 = 编辑中的草稿已不能按原身份保存（被删除 / 阶段变化 / 他处改动）；保存入口拒绝并提示，输入不丢。 */
  let draftBlocked = "";
  const removedLineIds = new Set<string>(), removedSourceIds = new Set<string>();
  let nextKey = 0;

  const rows = (key: string) => data[key] ?? [];
  const pkg = () => value("delivery-package");
  function message(text: string, error = false) {
    feedback.textContent = text;
    feedback.classList.toggle("error-panel", error);
  }
  function local(action: () => void, focusError = false) {
    try { message(""); action(); }
    catch (error) {
      message(error instanceof Error ? error.message : String(error), true);
      if (focusError) feedback.focus();
    }
  }
  function mark(on = true) {
    dirty = on;
    dirtyEditor = on && value("delivery-view") === "editor";
    changed(on);
    availability();
  }
  const nameFor = (r: AuthorityRow) => [r.values.code, r.values.name, r.values.label].filter(v => typeof v === "string" && v !== "").join(" · ") || r.id;
  function planChoice(id: string, quantity: unknown, date: unknown): Choice {
    return [id, `计划 ${quantity ?? "—"}${date ? " · " + date : ""} · ${id.slice(-6)}`];
  }
  function buildLookups(records: DeliveryRows, snapshot: DeliveryFacts) {
    const materials = byId(records.materials ?? []), plans = byId(records.delivery_plan_items ?? []);
    const documents = byId(snapshot.documents);
    const materialName = (id: unknown) => {
      const material = typeof id === "string" ? materials.get(id) : undefined;
      return material ? nameFor(material) : String(id ?? "");
    };
    const originals: Choice[] = snapshot.lines
      .filter(line => line.purpose === "normal" && documents.get(line.documentId)?.phase === "delivery_confirmed")
      .map(line => [line.id, `${materialName(line.materialId)} · ${line.quantity} · ${line.documentId.slice(-6)}`]);
    const planChoices: Choice[] = currentPlanItems(records)
      .filter(item => item.current).map(item => planChoice(item.id, item.quantity, plans.get(item.id)?.values.plan_date));
    const open = openInstructionSources(snapshot);
    return {
      materials, materialName, documents, originals, planChoices, open,
      originalIds: new Set(originals.map(([id]) => id)),
      openById: new Map(open.map(item => [item.source.id as string, item])),
      projects: byId(records.projects ?? []), packages: byId(records.packages ?? []),
      packageBindings: groupBy(records.package_agreement_bindings ?? [], row => row.values.package),
      obligations: byId(records.obligations ?? []), batches: byId(records.column_batches ?? []),
      plans, logicalItems: byId(records.delivery_plan_logical_items ?? []),
      documentRows: byId(records.delivery_documents ?? []), sources: byId(snapshot.sources),
      lines: byId(snapshot.lines), linesByDocument: groupByOrder(snapshot.lines, line => line.documentId),
      sourcesByLine: groupByOrder(snapshot.sources, source => source.ownerLineId),
      sorted: [...snapshot.documents].sort((a, b) => b.date.localeCompare(a.date)),
    };
  }
  let lookup = buildLookups(data, facts);
  const materialName = (id: unknown) => lookup.materialName(id);
  const batchLabel = (id: string) => String(lookup.batches.get(id)?.values.label ?? id);
  function sourcePackage(source: Pick<DeliverySource, "obligationId">): string {
    const id = lookup.obligations.get(source.obligationId)?.values.package;
    return typeof id === "string" ? id : "";
  }
  function planBatch(source: Pick<DeliverySource, "obligationId" | "planItemId">): string | null {
    const plan = lookup.plans.get(source.planItemId ?? "");
    const logicalId = plan?.values.logical_item;
    const logical = typeof logicalId === "string" ? lookup.logicalItems.get(logicalId) : undefined;
    const inheritedBatch = logical?.values.column_batch;
    const batch = typeof inheritedBatch === "string" ? lookup.batches.get(inheritedBatch) : undefined;
    return batch && (plan?.values.obligation ?? logical?.values.obligation) === source.obligationId && batch.values.package === sourcePackage(source)
      ? batch.id
      : null;
  }
  function sourceBatchText(source: Pick<DeliverySource, "obligationId" | "columnBatchId" | "planItemId">): string {
    const id = source.columnBatchId ?? planBatch(source);
    return id ? "列批 " + batchLabel(id) : "未指定列批";
  }
  function sourceBatchPlaceholder(source: DeliverySource | undefined): string {
    const batch = source && !source.columnBatchId ? planBatch(source) : null;
    return batch ? "随计划 · " + batchLabel(batch) : "未指定列批";
  }
  function sourcePosition(line: DeliveryLine, source: DeliverySource): string {
    return `第 ${line.order} 行 · 来源 ${source.order}`;
  }
  function packageText(id: string): string {
    const pack = lookup.packages.get(id);
    return pack ? "包件 " + nameFor(pack) : "包件待核对";
  }
  function instructionChoice(status: InstructionSourceStatus): Choice {
    const line = lookup.lines.get(status.lineId)!;
    const source = status.source;
    const doc = lookup.documents.get(status.documentId)!;
    return [source.id, [
      sourceBatchText(source), `指令 ${doc.documentNo}`, sourcePosition(line, source), packageText(sourcePackage(source)),
      materialName(line.materialId), `已执行 ${status.executedQuantity} · 余量 ${status.remainingQuantity} ${line.unit}`,
    ].join(" · ")];
  }
  let instructionChoices: Choice[] = [];
  const obligationName = (r: AuthorityRow) => [materialName(r.values.material), r.values.source_key, `${r.values.quantity} ${r.values.unit ?? ""}`].filter(Boolean).join(" · ");
  function table(id: string) { const body = node<HTMLTableSectionElement>(id); body.replaceChildren(); return body; }
  function row(body: HTMLTableSectionElement, values: unknown[]) {
    const tr = body.insertRow();
    for (const text of values) tr.insertCell().textContent = String(text ?? "—");
    return tr;
  }
  function tableHead(columns: readonly string[]) {
    const head = document.createElement("thead"), tr = head.insertRow();
    for (const label of columns) {
      const th = document.createElement("th");
      th.scope = "col"; th.textContent = label;
      tr.append(th);
    }
    return head;
  }
  function draftHeader(id: string, title: string, columns: readonly string[]) {
    const target = node(id).closest("table")!, original = target.tHead!, caption = target.caption!;
    const originalTitle = caption.textContent;
    return (review: boolean) => {
      if (review === (target.tHead !== original)) return;
      target.tHead = review ? tableHead(columns) : original;
      caption.textContent = review ? title : originalTitle;
    };
  }
  const lineHeader = draftHeader("delivery-lines", "待核对的交付明细", ["明细", "用途", "数量", "单价", "币种", "价税口径", "税率", "拆出数量", "保留数量"]);
  const sourceHeader = draftHeader("source-lines", "待核对的来源分配", ["明细", "来源序号", "数量", "随拆出行数量"]);
  function reviewHeaders(review: boolean) {
    lineHeader(review);
    sourceHeader(review);
    const editor = fields.querySelector<HTMLElement>('[data-editor="editor"]')!;
    editor.querySelector("h3")!.textContent = review ? "各行待核对的来源分配" : "选中行的来源分配";
    for (const hint of editor.querySelectorAll<HTMLElement>(".empty-state")) hint.hidden = review;
  }
  function button(label: string, action: () => void, available: () => boolean = () => true) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label;
    b.onclick = () => { if (panel.contains(b) && canEdit() && available()) local(action); };
    return b;
  }
  function options(id: string, label: string, entries: readonly Choice[], selected = "") {
    setOptions(node<HTMLSelectElement>(id), entries, label, selected);
  }

  // ---- 可用性与阻断 ------------------------------------------------------
  const locked = () => busy || !!authority.pending || authority.pendingUnknown;
  const currentRead = () => loaded && !blocked && !revokedDraft && authority.model === loadedModel;
  const canEdit = () => currentRead() && !locked();
  const edit = (action: () => void) => () => { if (canEdit()) local(action); };
  const currentDetail = () => currentRead() && detailFacts === facts && value("delivery-view") === "documents";
  function availability() {
    const isLocked = locked();
    fields.disabled = isLocked || !currentRead();
    node<HTMLSelectElement>("delivery-view").disabled = isLocked || dirty;
    modeSelect.disabled = isLocked || !currentRead() || modeFixed();
    node("delivery-mode-hint").hidden = !currentRead() || !modeFixed() || value("delivery-view") !== "editor";
    node<HTMLSelectElement>("delivery-package").disabled = isLocked || !currentRead();
    node<HTMLButtonElement>("delivery-reset").hidden = !dirty && !editingDraft && !lines.length;
    node<HTMLButtonElement>("delivery-reset").disabled = isLocked;
    for (const b of panel.querySelectorAll<HTMLButtonElement>("[data-write]")) b.disabled = !authority.ready || !currentRead() || isLocked;
    const detailLocked = isLocked || !currentDetail();
    for (const b of panel.querySelectorAll<HTMLButtonElement>("[data-detail-action]")) {
      b.disabled = detailLocked || (b.hasAttribute("data-write") && !authority.ready);
    }
    for (const input of node("document-detail").querySelectorAll<HTMLInputElement>("input")) input.disabled = detailLocked;
    if (!authority.pending) node("delivery-registration-preview").hidden = true;
  }
  function editLineInput(): LineDraftInput {
    const purpose = readLinePurpose(value("line-purpose"));
    return {
      packageId: pkg() || null, material: value("line-material"), purpose,
      quantity: value("line-quantity"), unitPrice: value("line-price") || null, currency: value("line-currency"),
      taxBasis: readTaxBasis(value("line-tax")), taxRate: value("line-rate") || null,
      originalLine: purpose === "salesReturn" ? value("line-original") || null : null,
      sources: [],
    };
  }
  function carriedPackages(line: EditLine): readonly string[] | undefined {
    const linked = line.sources.filter(source => source.instructionSource);
    if (!linked.length) return line.scopePackages;
    return [...new Set([...(line.scopePackages ?? []), ...linked.map(source => sourcePackage({ obligationId: source.obligation })).filter(Boolean)])];
  }
  function toInput(): LineDraftInput[] {
    if (lines.some(line => splitDrafts.has(line))) throw new Error("请先确定拆行或取消拆分，再合并或预览保存。");
    return lines.map(line => ({
      recordId: line.recordId, packageId: line.packageId || null, scopePackages: carriedPackages(line), project: line.project || null, material: line.material, purpose: line.purpose,
      expectedUnit: line.purpose === "salesReturn" ? undefined : line.unit,
      quantity: line.quantity, unitPrice: line.unitPrice || null, currency: line.currency,
      taxBasis: line.taxBasis, taxRate: line.taxRate || null,
      originalLine: line.originalLine || null, priceVersion: line.priceVersion || null, priceNote: line.priceNote || null,
      sources: line.sources.map(source => ({
        recordId: source.recordId, obligation: source.obligation, planItem: source.planItem || null, columnBatch: source.columnBatch || null,
        instructionSource: source.instructionSource || null, quantity: source.quantity,
      })),
    }));
  }

  // ---- 行/来源编辑 -------------------------------------------------------
  const obligationEntries = (packageId: string): Choice[] => rows("obligations").filter(o => !packageId || o.values.package === packageId).map(o => [o.id, obligationName(o)]);
  const batchEntries = (packageId: string) => rows("column_batches").filter(batch => !packageId || batch.values.package === packageId).map(batch => [batch.id, batchLabel(batch.id)] as [string, string]);
  function sourceOptions(select: HTMLSelectElement, entries: readonly Choice[], placeholder: string, selected: string) {
    const missing = selected && !entries.some(([id]) => id === selected);
    setOptions(select, missing ? [...entries, [selected, `原关联待核对 · ${selected}`]] : entries, placeholder, selected);
  }
  function sourceEditors() {
    const line = lines.find(item => item.key === selectedLine);
    const body = table("source-lines");
    if (!line) return;
    // 顶部包件用于新行和添加来源。已有来源属于原业务行，不能随顶部候选一起消失。
    let obligations: Choice[] | undefined;
    let batches: Choice[] | undefined;
    line.sources.forEach((source, index) => {
      const tr = row(body, []);
      const cells = [tr.insertCell(), tr.insertCell(), tr.insertCell(), tr.insertCell(), tr.insertCell()];
      const obligation = document.createElement("select"); obligation.setAttribute("aria-label", `来源${index + 1}确认义务`); cells[0].append(obligation);
      const planItem = document.createElement("select"); planItem.setAttribute("aria-label", `来源${index + 1}计划项`); cells[1].append(planItem);
      const instruction = document.createElement("select"); instruction.setAttribute("aria-label", `来源${index + 1}承接指令源`); cells[2].append(instruction);
      const batch = document.createElement("select"); batch.setAttribute("aria-label", `来源${index + 1}归属列批`); cells[3].append(batch);
      const quantity = document.createElement("input"); quantity.inputMode = "decimal"; cells[4].append(quantity);
      quantity.value = source.quantity;
      quantity.setAttribute("aria-label", "来源数量");
      const renderAssociations = () => {
        const linked = !!source.instructionSource;
        obligation.disabled = planItem.disabled = batch.disabled = linked;
        if (linked) {
          // 锁定项与实际写入使用同一继承规则，不改动草稿里原本缺省的输入。
          const inherited = lookup.sources.get(source.instructionSource);
          const { planItemId, columnBatchId } = effectiveSourceLinks({
            planItem: source.planItem || null, columnBatch: source.columnBatch || null,
          }, inherited);
          const obligationRow = lookup.obligations.get(source.obligation);
          const planRow = lookup.plans.get(planItemId ?? "");
          const plan = planRow ? planChoice(planRow.id, planRow.values.quantity, planRow.values.plan_date)
            : [planItemId ?? "", planItemId ?? "直接安排（无计划项）"] as const;
          setOptions(obligation, [[source.obligation, obligationRow ? obligationName(obligationRow) : source.obligation]]);
          setOptions(planItem, [plan]);
          const batchText = columnBatchId ? batchLabel(columnBatchId) : sourceBatchPlaceholder(inherited);
          setOptions(batch, [[columnBatchId ?? "", batchText]]);
        } else {
          sourceOptions(obligation, obligations ??= obligationEntries(line.packageId), "确认来源（义务）", source.obligation);
          sourceOptions(planItem, lookup.planChoices, "直接安排（无计划项）", source.planItem);
          sourceOptions(batch, batches ??= batchEntries(line.packageId), "未指定列批", source.columnBatch);
        }
      };
      const renderInstructionChoices = (expanded: boolean) => {
        const current = lookup.openById.get(source.instructionSource);
        const selected = current ? [instructionChoice(current)] : [];
        const includeMissing = current?.remainingQuantity === "0" ? selected : [];
        const choices = expanded || !source.instructionSource ? [...instructionChoices, ...includeMissing] : selected;
        sourceOptions(instruction, choices, "不承接指令", source.instructionSource);
      };
      renderAssociations();
      renderInstructionChoices(false);
      const active = () => canEdit() && panel.contains(tr);
      instruction.onfocus = () => { if (active()) renderInstructionChoices(true); };
      instruction.onblur = () => { if (active()) renderInstructionChoices(false); };
      obligation.onchange = () => { if (active()) { source.obligation = obligation.value; mark(); } };
      planItem.onchange = () => { if (active()) { source.planItem = planItem.value; mark(); } };
      batch.onchange = () => { if (active()) { source.columnBatch = batch.value; mark(); } };
      instruction.onchange = () => active() && local(() => {
        source.instructionSource = instruction.value;
        const inherited = lookup.openById.get(instruction.value)?.source;
        if (inherited) {
          source.obligation = inherited.obligationId;
          source.planItem = inherited.planItemId ?? "";
          source.columnBatch = inherited.columnBatchId ?? "";
        }
        renderAssociations();
        syncInstructionLinks();
        mark();
      });
      quantity.oninput = () => {
        if (!active()) return;
        editedQuantities.add(source); source.quantity = quantity.value; mark(); refreshAllocation(line);
      };
      tr.insertCell().append(button("移除", () => { if (source.recordId) removedSourceIds.add(source.recordId); line.sources.splice(index, 1); renderSources(); mark(); }));
    });
  }
  function renderSources() { syncInstructionLinks(); sourceEditors(); lineTable(); unallocated(); }
  /** 中间输入（"" / "1."）不是 0：求和失败返回 null，展示用占位而不是把它按 0 计算；保存路径仍由领域校验拒绝。 */
  function safeSum(values: readonly string[]): string | null {
    try { return sumDecimalStrings(values); }
    catch (error) { if (error instanceof DomainError) return null; throw error; }
  }
  const allocatedOf = (line: EditLine) => line.sources.length ? safeSum(line.sources.map(s => s.quantity)) : "0";
  const allocatedText = (line: EditLine) => allocatedOf(line) ?? "—";
  /** 来源数量改动后只刷新该行「已分配」格与未分配提示，不重建来源输入（保留焦点与光标）。 */
  function refreshAllocation(line: EditLine) {
    const tr = node<HTMLTableSectionElement>("delivery-lines").querySelector<HTMLTableRowElement>(`tr[data-key="${line.key}"]`);
    if (tr) tr.cells[4].textContent = allocatedText(line);
    unallocated();
  }
  function unallocated() {
    const output = node("delivery-unallocated");
    const notes: string[] = [];
    for (const line of lines) {
      const allocated = allocatedOf(line);
      const rest = allocated === null ? null : safeSum([line.quantity, "-" + allocated]);
      if (rest === null) { notes.push(`${materialName(line.material)} 数量未填完整，未分配待定`); continue; }
      if (rest !== "0" && !rest.startsWith("-")) notes.push(`${materialName(line.material)} 未分配 ${rest}`);
      if (rest.startsWith("-")) notes.push(`${materialName(line.material)} 来源分配超过行数量，请调整`);
    }
    output.textContent = notes.length ? notes.join("；") + "。未分配残余会完整保存并标为待核对，不会截断。" : "";
  }
  function lineTable() {
    const body = table("delivery-lines");
    for (const line of lines) {
      const allocated = allocatedText(line);
      const tr = row(body, [materialName(line.material), purposeLabel(line.purpose) + (line.purpose === "salesReturn" && !line.originalLine ? " · 待补全原交付明细" : ""), "", line.unitPrice || "未知价格", allocated]);
      tr.dataset.key = line.key;
      if (line.purpose === "salesReturn") {
        const original = document.createElement("select");
        original.setAttribute("aria-label", "本行退回原交付明细");
        const current = lookup.lines.get(line.originalLine);
        const entries: Choice[] = [...lookup.originals];
        if (current && !lookup.originalIds.has(current.id)) entries.push([current.id, `${materialName(current.materialId)} · 原关联待核对`]);
        setOptions(original, entries, "待补全原交付明细", line.originalLine);
        original.onchange = () => {
          if (!canEdit() || !panel.contains(original)) return;
          line.originalLine = original.value;
          const target = lookup.lines.get(original.value);
          if (target) { line.packageId = target.packageId ?? ""; line.project = target.projectId ?? ""; }
          renderSources(); mark();
        };
        tr.cells[1].append(original);
      }
      // 确认时可修改数量：行内数量可编辑，重新分配来源时同步呈现未分配残余。
      const quantityCell = tr.cells[2];
      const quantityInput = document.createElement("input");
      quantityInput.inputMode = "decimal";
      quantityInput.value = line.quantity;
      quantityInput.setAttribute("aria-label", "行数量");
      quantityInput.oninput = () => {
        if (!canEdit() || !panel.contains(quantityInput)) return;
        editedQuantities.add(line); line.quantity = quantityInput.value; unallocated(); mark();
      };
      quantityCell.append(quantityInput);
      if (line.unit && line.purpose !== "salesReturn") quantityCell.append(" " + line.unit);
      const pick = document.createElement("td");
      const radio = document.createElement("input");
      radio.type = "radio"; radio.name = "line-pick"; radio.checked = line.key === selectedLine;
      radio.setAttribute("aria-label", "选择行编辑来源");
      radio.onchange = () => {
        if (canEdit() && panel.contains(radio)) local(() => { selectedLine = line.key; renderSources(); });
      };
      pick.append(radio); tr.append(pick);
      const check = document.createElement("td");
      const merge = document.createElement("input");
      merge.type = "checkbox"; merge.className = "merge-pick"; merge.value = line.key;
      merge.setAttribute("aria-label", "选择合并行");
      merge.checked = mergeSelection.has(line);
      merge.onchange = () => {
        if (!canEdit() || !panel.contains(merge)) return;
        if (merge.checked) mergeSelection.add(line); else mergeSelection.delete(line);
      };
      check.append(merge); tr.append(check);
      tr.append(cellButton("拆分", () => splitUi(line, tr, true)), cellButton("移除", () => {
        if (splitDrafts.has(line)) throw new Error("请先取消拆分，再移除这条明细。");
        if (line.recordId) removedLineIds.add(line.recordId);
        lines = lines.filter(item => item !== line);
        if (selectedLine === line.key) selectedLine = "";
        renderSources(); mark();
      }));
      if (splitDrafts.has(line)) splitUi(line, tr, false);
    }
  }
  const purposeLabel = (purpose: string) => PURPOSES.find(([value]) => value === purpose)?.[1] ?? purpose;
  function cellButton(label: string, action: () => void) {
    const td = document.createElement("td"); td.append(button(label, action)); return td;
  }
  function splitUi(line: EditLine, tr: HTMLTableRowElement, focus: boolean) {
    if (line.recordId || line.sources.some(source => source.recordId)) throw new Error("已保存明细不能在此拆分，以保留用户扩展和原行引用；未保存明细仍可拆分。");
    const controls = document.createElement("div");
    controls.className = "fields";
    let draft = splitDrafts.get(line);
    if (!draft) {
      const amount = (label: string) => {
        const input = document.createElement("input");
        input.inputMode = "decimal"; input.placeholder = label; input.setAttribute("aria-label", label);
        return input;
      };
      draft = { quantity: amount("拆出数量"), other: amount("保留数量"), moves: new WeakMap() };
      splitDrafts.set(line, draft);
    }
    const { quantity, other, moves } = draft;
    if (tr.contains(quantity)) { quantity.focus(); return; }
    controls.append(quantity, other);
    // 未指定的来源默认全部留在保留行，按来源逐一校验守恒。
    const sourceMoves = line.sources.map((source, index) => {
      let input = moves.get(source);
      if (!input) {
        input = document.createElement("input");
        input.inputMode = "decimal"; input.value = "0";
        moves.set(source, input);
      }
      input.setAttribute("aria-label", `来源${index + 1}随拆出行数量`);
      controls.append(input);
      return input;
    });
    controls.append(button("确定拆行", () => {
      const [kept, moved] = [other.value, quantity.value];
      if (!kept || !moved) throw new Error("请填写保留与拆出数量");
      const editLine = line;
      const domainLine = domainLineOf(editLine, SPLIT_LINE_ID, 1);
      const domainSources = editLine.sources.map((source, index) => domainSourceOf(source, ids.deliverySource(`dls__edit_${index}`), SPLIT_LINE_ID, index + 1));
      let sourceSeq = 0;
      const keptId = ids.line("ln__kept"), movedId = ids.line("ln__moved");
      const split = splitDeliveryLine(
        editingFacts([domainLine], domainSources, null), EDITING_DOCUMENT_ID, domainLine.id,
        [
          { quantity: kept, sources: editLine.sources.map((source, index) => ({ sourceId: domainSources[index].id, quantity: sumDecimalStrings([source.quantity, "-" + (sourceMoves[index].value || "0")]) })).filter(share => !quantitiesEqualPrecise(share.quantity, "0")) },
          { quantity: moved, sources: domainSources.map((domainSource, index) => ({ sourceId: domainSource.id, quantity: sourceMoves[index].value || "0" })).filter(share => !quantitiesEqualPrecise(share.quantity, "0")) },
        ],
        [keptId, movedId], () => ids.deliverySource(`dls__new_${++sourceSeq}`));
      const toEditSource = (source: DeliverySource): EditSource => ({
        obligation: source.obligationId, planItem: source.planItemId ?? "", columnBatch: source.columnBatchId ?? "",
        instructionSource: source.instructionSourceId ?? "", quantity: source.quantity,
      });
      const toEditLine = (id: LineId): EditLine => ({
        ...editLine, key: "k" + (++nextKey), quantity: split.lines.find(item => item.id === id)!.quantity,
        sources: split.sources.filter(source => source.ownerLineId === id).map(toEditSource),
      });
      const index = lines.indexOf(editLine);
      const keptLine = toEditLine(keptId);
      const movedLine = toEditLine(movedId);
      lines.splice(index, 1, keptLine, movedLine);
      selectedLine = keptLine.key;
      renderSources(); mark();
    }), button("取消", () => {
      splitDrafts.delete(line);
      controls.remove();
      tr.querySelector("button")?.focus();
    }));
    tr.lastElementChild!.append(controls);
    if (focus) quantity.focus();
  }
  function projectOfLine(line: EditLine): string {
    if (line.project) return line.project;
    const id = line.packageId || pkg();
    const project = String(lookup.packages.get(id)?.values.project ?? "");
    if (!project) throw new Error("行缺少项目快照：请先选择包件或明确项目");
    return project;
  }
  // ---- 编辑器 ↔ 领域对象的唯一构造（拆行与合行共用，不再各写一份） ----------------
  /** 编辑中草稿的合成身份：只供领域校验 / 拆合计算，不写回宿主。 */
  const EDITING_DOCUMENT_ID = ids.deliveryDocument("dld__editing");
  const SPLIT_LINE_ID = ids.line("ln__split");
  function editingFacts(editLines: readonly DeliveryLine[], editSources: readonly DeliverySource[], agreementId: string | null): DeliveryFacts {
    return {
      documents: [{ id: EDITING_DOCUMENT_ID, phase: "instruction_draft", documentNo: "编辑中", date: "2026-01-01", agreementId, note: null, closedDate: null, closedReason: null, transferredTo: null }],
      lines: editLines, sources: editSources,
    };
  }
  function domainLineOf(line: EditLine, id: LineId, order: number): DeliveryLine {
    return buildDeliveryLine({
      id, documentId: EDITING_DOCUMENT_ID, order, packageId: line.packageId || null, projectId: projectOfLine(line),
      materialId: authorityRefs.material(line.material), unit: line.unit ?? String(lookup.materials.get(line.material)?.values.unit ?? "件"),
      purpose: line.purpose, quantity: line.quantity, priceVersionId: authorityRefs.priceVersion(line.priceVersion || null),
      priceNote: line.priceNote || null, unitPrice: line.unitPrice || null, currency: line.currency,
      taxBasis: line.taxBasis, taxRate: line.taxRate || null, originalLineId: line.originalLine ? ids.line(line.originalLine) : null,
    });
  }
  function domainSourceOf(source: EditSource, id: DeliverySourceId, ownerLineId: LineId, order: number): DeliverySource {
    return {
      id, ownerLineId, order, obligationId: source.obligation, planItemId: source.planItem || null, columnBatchId: source.columnBatch || null,
      instructionSourceId: source.instructionSource ? ids.deliverySource(source.instructionSource) : null, transferredFrom: null,
      quantity: source.quantity, netAmount: null, taxAmount: null, grossAmount: null,
    };
  }
  function renderEditors() {
    // 包件变化时，保留尚未加入行的有效物料和量价选择。
    // 已应用草稿重读后，未加入行的量价仍需配合原用途、币种和计价口径。宿主引用须重新选择。
    const keepFormat = dirty || (editingDraft && unaddedLineFields.some(id => inputs.entered(field(id))));
    lineMaterial.setRows(rows("materials"), dirty ? value("line-material") : "");
    options("line-purpose", "请选择用途", PURPOSES, keepFormat ? value("line-purpose") : "normal");
    purposeFields();
    // 币种/价税口径有自然默认值：不提供与真实选项重名的空值占位，避免按 label 选择时落入空币种被拒。
    const currency = node<HTMLSelectElement>("line-currency");
    setOptions(currency, Object.keys(CURRENCIES).map(code => [code, code]));
    if (!keepFormat || !currency.value) currency.value = "CNY";
    const tax = node<HTMLSelectElement>("line-tax");
    setOptions(tax, [["exclusive", "无税单价"], ["inclusive", "含税单价"]]);
    if (!keepFormat || !tax.value) tax.value = "exclusive";
    options("line-original", "请选择原已确认交付明细", lookup.originals, dirty ? value("line-original") : "");
    options("source-obligation-filter", "请选择确认来源", obligationEntries(pkg()));
    options("source-batch-filter", "未指定列批", batchEntries(pkg()));
    options("source-plan-filter", "直接安排（无计划项）", lookup.planChoices);
    options("source-instruction-filter", "不承接指令", instructionChoices);
    field("source-batch-filter").disabled = false;
    renderSources();
  }

  // ---- 单据列表 ----------------------------------------------------------
  function detailButton(label: string, render: () => HTMLElement) {
    const listedFacts = facts;
    const available = () => canEdit() && listedFacts === facts && control.isConnected && value("delivery-view") === "documents";
    const control = button(label, () => {
      if (!dirty || dirtyEditor) return render().focus();
      confirmDiscard(async (focusAfter = target => target.focus()) => {
        if (!available()) return false;
        mark(false);
        focusAfter(render());
        return true;
      }, control);
    }, available);
    return control;
  }
  function detailAction(label: string, action: () => void, needsWrite = false) {
    const control = button(label, action, () =>
      !locked() && currentDetail() && control.isConnected && (!needsWrite || authority.ready));
    control.dataset.detailAction = "";
    if (needsWrite) control.dataset.write = "";
    return control;
  }
  function clearDetail() {
    detailFacts = null;
    node("document-detail").replaceChildren();
  }
  function documentRows(initialIndex = 0) {
    pageRows(node("delivery-pages"), "交付单据", lookup.sorted, visible => {
      const body = table("document-list");
      for (const doc of visible) {
        const tr = row(body, [doc.documentNo, PHASE_LABELS[doc.phase], doc.date, lookup.linesByDocument.get(doc.id)?.length ?? 0]);
        const actions = tr.insertCell();
        actions.append(detailButton(doc.phase.endsWith("_draft") ? "编辑草稿" : "查看", () => showDocument(doc.id)));
        if (doc.phase === "instruction_open") {
          actions.append(detailButton("转移余量", () => transferUi(doc)), detailButton("关闭指令", () => closeUi(doc)));
        }
      }
      body.closest(".table-scroll")!.scrollTop = 0;
    }, undefined, { initialIndex });
  }
  function documentsView() {
    node("delivery-empty").hidden = facts.documents.length > 0;
    documentRows();
    const groups = groupBy(facts.lines, line => JSON.stringify([
      line.materialId, line.unit, line.currency, line.priceVersionId, line.priceNote, line.unitPrice, line.taxBasis, line.taxRate,
    ]));
    node("delivery-projection").textContent = [...groups.values()].map(lines => {
      const documents = [...new Set(lines.map(line => lookup.documents.get(line.documentId)!))];
      const scoped = { ...facts, documents, lines }, projection = purposeProjection(scoped), first = lines[0]!;
      const purposes = projection.perPurpose.filter(item => item.quantity !== "0").map(item => `${purposeLabel(item.purpose)} ${item.quantity}`).join(" · ");
      const projects = confirmedProjectTotals(scoped).map(item => `${lookup.projects.get(item.projectId ?? "")?.values.code ?? item.projectId} ${item.quantity}`).join("、");
      return `${materialName(first.materialId)} · ${first.unit} · ${first.currency} · 单价 ${first.unitPrice ?? "未知"}：${purposes}${purposes ? "；" : ""}正常净交付 ${projection.normalNetQuantity}${projects ? "；项目正常净交付 " + projects : ""}`;
    }).join("。") || "正常净交付 0（尚无交付行）";
    const choices = lookup.open.map(instructionChoice);
    instructionChoices = choices.filter(([id]) => lookup.openById.get(id)?.remainingQuantity !== "0");
    setOptions(node<HTMLSelectElement>("delivery-open"), choices);
    const action = node("delivery-open-action");
    if (!choices.length) action.textContent = "暂无开放指令来源";
    else action.replaceChildren(detailButton("查看所选指令", () => {
      const selected = lookup.openById.get(value("delivery-open"));
      if (!selected) throw new Error("请先选择开放指令来源");
      return revealDocument(selected.documentId, selected.source.id);
    }));
  }
  /** 最小单位整数 → 按币种的展示金额；null（未知）与 0（免费）语义不同，不互换。 */
  function moneyText(value: string | null, currency: string): string {
    return value === null ? "—" : `${formatAmountMinor(BigInt(value), currency)} ${currency}`;
  }
  // 使用行的历史项目归属，不随包件重绑改读当前项目。
  function projectLabel(projectId: string | null): string {
    if (projectId === null) return "—";
    const project = lookup.projects.get(projectId);
    return project ? nameFor(project) : `未知项目 ${projectId}`;
  }
  function showDocument(id: DeliveryDocumentId) {
    const doc = lookup.documents.get(id);
    if (!doc) throw new Error("单据不存在，请刷新列表");
    const detail = node("document-detail");
    detail.replaceChildren();
    detailFacts = facts;
    const head = document.createElement("h3");
    head.tabIndex = -1;
    head.textContent = `${doc.documentNo} · ${PHASE_LABELS[doc.phase] ?? doc.phase} · ${doc.date}${doc.closedDate ? ` · 关闭 ${doc.closedDate}（${doc.closedReason ?? ""}）` : ""}`;
    detail.append(head);
    const ownLines = lookup.linesByDocument.get(id) ?? [];
    if (doc.phase === "instruction_open") showRegistration(detail, doc, ownLines);
    const linesBody = document.createElement("tbody");
    for (const line of ownLines) {
      row(linesBody, [line.order, materialName(line.materialId), purposeLabel(line.purpose), line.quantity, line.unitPrice ?? "未知价格", moneyText(line.netAmount, line.currency), projectLabel(line.projectId),
        line.originalLineId ? `退回 ${String(line.originalLineId).slice(-6)}` : line.purpose === "salesReturn" ? "待补全原交付明细" : ""]);
      // 来源子行逐列与表头对应：序号列=来源序号、物料列=义务物料；用途/单价/项目为行级事实不重复；义务/计划/列批/承接追溯归关联列。
      for (const source of lookup.sourcesByLine.get(line.id) ?? []) {
        const obligation = lookup.obligations.get(source.obligationId);
        const batch = sourceBatchText(source);
        const traces = [
          `义务 ${String(obligation?.values.source_key ?? source.obligationId.slice(-6))}`,
          source.planItemId ? `计划 ${String(source.planItemId).slice(-6)}` : "",
          batch !== "未指定列批" ? batch : "",
          source.instructionSourceId ? instructionTrace(source.instructionSourceId) : "",
          source.transferredFrom ? `转移承接 ${String(source.transferredFrom).slice(-6)}` : "",
        ].filter(Boolean).join(" · ");
        row(linesBody, [`来源 ${source.order}`, materialName(obligation?.values.material), "", source.quantity, "", moneyText(source.netAmount, line.currency), "", traces]);
      }
    }
    const tableNode = document.createElement("table");
    tableNode.className = "terms-table";
    const caption = document.createElement("caption");
    caption.className = "sr-only";
    caption.textContent = `${doc.documentNo} 明细与来源分配`;
    const thead = tableHead(["序号", "物料", "用途", "数量", "单价", "净额", "项目", "关联"]);
    tableNode.append(caption, thead, linesBody);
    // 表自身滚动：可聚焦命名 region，不把宽表溢出转嫁到页面根。
    const wrap = document.createElement("div");
    wrap.className = "table-scroll"; wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", `${doc.documentNo} 明细与来源分配`);
    wrap.append(tableNode);
    detail.append(wrap);
    if (doc.phase === "instruction_draft" || doc.phase === "delivery_draft") {
      detail.append(detailAction("载入草稿编辑", () => loadDraftEditor(doc)));
    }
    availability();
    return head;
  }
  function instructionTrace(sourceId: DeliverySourceId): string {
    const source = lookup.sources.get(sourceId)!;
    const line = lookup.lines.get(source.ownerLineId)!;
    const doc = lookup.documents.get(line.documentId)!;
    return `承接 ${doc.documentNo} · ${sourcePosition(line, source)}`;
  }

  // ---- 从开放指令带入登记 ------------------------------------------------
  function registrationIssue(doc: DeliveryDocument, line: DeliveryLine, source: DeliverySource): string {
    if (line.purpose === "salesReturn") return "销售退回需要核对原交付明细，请手工登记。";
    const packageId = sourcePackage(source);
    const projectId = lookup.packages.get(packageId)?.values.project;
    const known = line.projectId && lookup.projects.has(line.projectId);
    return instructionScopeIssue(doc, line, known ? projectId : null, lookup.packageBindings.get(packageId) ?? []);
  }
  function instructionState(id: string): string {
    const status = lookup.openById.get(id);
    if (!status) return "";
    const doc = lookup.documents.get(status.documentId)!;
    const line = lookup.lines.get(status.lineId)!;
    const head = lookup.documentRows.get(canonicalDeliveryIds.document(doc.id))!;
    const pkg = sourcePackage(status.source);
    const contracts = (lookup.packageBindings.get(pkg) ?? []).map(binding => [binding.id, binding.values.agreement]);
    return JSON.stringify([doc, head.digest, head.values.source_revision, status, line, pkg,
      lookup.packages.get(pkg)?.values.project, lookup.projects.has(line.projectId ?? ""), contracts, sourceBatchText(status.source)]);
  }
  function bindingState(): string {
    if (!loadedModel) return "";
    const bindings = deliveryReadEntities.map(entity => {
      const binding = loadedModel!.bindings[entity];
      return [binding?.tableId, Object.entries(binding?.fields ?? {}).sort()];
    });
    return JSON.stringify(bindings);
  }
  function resetRegistration() {
    registration = null;
    instructionBases.clear();
    instructionBindings = "";
    node("delivery-registration-origin").hidden = true;
  }
  /** 基线跟随实际承接关系。重绘、拆合及回执后重读时，仍在使用的来源不得换用新版本。 */
  function syncInstructionLinks() {
    const linked = lines.filter(line => line.sources.some(source => source.instructionSource));
    const references = linked.flatMap(line => line.sources.map(source => source.instructionSource).filter(Boolean));
    const ids = new Set(references);
    for (const id of instructionBases.keys()) if (!ids.has(id)) instructionBases.delete(id);
    if (!instructionBases.size) instructionBindings = ids.size ? bindingState() : "";
    const names = new Set<string>();
    for (const id of ids) {
      if (!instructionBases.has(id)) instructionBases.set(id, instructionState(id));
      const source = lookup.sources.get(id);
      const line = source && lookup.lines.get(source.ownerLineId);
      const doc = line && lookup.documents.get(line.documentId);
      names.add(doc?.documentNo ?? "原指令待核对");
    }
    const origin = node("delivery-registration-origin");
    origin.hidden = !registration && !ids.size;
    origin.textContent = ids.size
      ? `当前承接 ${[...names].join("、")}，${linked.length} 行、${references.length} 个来源。填写本次单号和实际交付日期后，核对下方明细。`
      : registration ? "已解除所有指令来源，本次登记不扣指令余量。" : "";
  }
  const registrationNotice = () => instructionBases.size && (instructionBindings !== bindingState() ||
    [...instructionBases].some(([id, state]) => instructionState(id) !== state))
    ? "原指令、来源余量或包件归属已变化。当前输入已保留，请放弃本次编辑后从最新详情重新起草。"
    : "";

  function registrationQuantityError(quantity: string, remaining: string, unit: string): string {
    const limits = { maxScale: QUANTITY_MAX_SCALE };
    try {
      const parsed = parseDecimal(quantity, limits);
      if (parsed.digits === "0") return "请填大于 0 的数量，或留空跳过。";
      if (compareDecimal(parsed, parseDecimal(remaining, limits)) > 0)
        return `本次实发量超过余量 ${remaining} ${unit}。`;
      return "";
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return `请输入正数，最多 ${QUANTITY_MAX_SCALE} 位小数。`;
    }
  }
  function showRegistration(detail: HTMLElement, doc: DeliveryDocument, ownLines: readonly DeliveryLine[]) {
    const section = document.createElement("section");
    section.id = "instruction-registration";
    section.setAttribute("aria-labelledby", "instruction-registration-heading");
    const heading = document.createElement("h4");
    heading.id = "instruction-registration-heading";
    heading.textContent = "按指令登记";
    section.append(heading);
    const entries: { status: InstructionSourceStatus; input: HTMLInputElement; error: HTMLElement }[] = [];
    const editorOccupied = !!editingDraft || lines.length > 0 || dirtyEditor;
    if (editorOccupied) {
      const note = document.createElement("p");
      note.textContent = "交付编辑器已有内容。请先完成保存或放弃当前编辑，再从这张指令起草。";
      section.append(note);
    }
    const list = document.createElement("div");
    list.className = "instruction-sources";
    for (const line of ownLines) {
      const ownSources = lookup.sourcesByLine.get(line.id) ?? [];
      for (const source of ownSources) {
        const status = lookup.openById.get(source.id)!;
        const position = sourcePosition(line, source);
        const caption = `${position} · ${sourceBatchText(source)}`;
        const item = document.createElement("div");
        item.className = "instruction-source";
        const identity = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = caption;
        const obligation = lookup.obligations.get(source.obligationId);
        const meta = document.createElement("div");
        meta.className = "muted";
        meta.textContent = [
          packageText(sourcePackage(source)), materialName(line.materialId),
          `义务 ${obligation?.values.source_key || source.obligationId}`,
        ].join(" · ");
        const balance = document.createElement("div");
        balance.id = `instruction-balance-${line.order}-${source.order}`;
        balance.textContent = `已执行 ${status.executedQuantity} ${line.unit} · 余量 ${status.remainingQuantity} ${line.unit}`;
        identity.append(title, meta, balance);
        item.append(identity);
        const issue = status.remainingQuantity === "0" ? "余量已执行完。" : registrationIssue(doc, line, source);
        if (issue) {
          const note = document.createElement("div");
          note.className = "muted";
          note.textContent = issue;
          item.append(note);
        } else if (!editorOccupied) {
          const label = document.createElement("label");
          const input = document.createElement("input");
          const error = document.createElement("span");
          error.className = "field-feedback";
          error.id = `instruction-quantity-error-${line.order}-${source.order}`;
          input.inputMode = "decimal";
          input.dataset.instructionSource = source.id;
          input.setAttribute("aria-label", `本次实发量 · ${caption}`);
          input.setAttribute("aria-describedby", `${balance.id} ${error.id}`);
          input.oninput = () => {
            if (locked() || !currentDetail() || !input.isConnected) return;
            error.textContent = "";
            input.removeAttribute("aria-invalid");
            mark(entries.some(entry => entry.input.value.trim() !== ""));
          };
          label.append("本次实发量", input, error);
          item.append(label);
          entries.push({ status, input, error });
        }
        list.append(item);
      }
      const unallocated = ownSources.length
        ? sumDecimalStrings([line.quantity, ...ownSources.map(source => "-" + source.quantity)])
        : line.quantity;
      if (unallocated !== "0") {
        const note = document.createElement("p");
        note.className = "muted";
        note.textContent = `第 ${line.order} 行有 ${unallocated} ${line.unit} 未分配来源，不会带入登记。需要登记这部分时请核对后手工填写。`;
        list.append(note);
      }
    }
    if (!entries.length) {
      section.append(list);
      detail.append(section);
      return;
    }
    const actions = document.createElement("div");
    actions.className = "fields";
    const help = document.createElement("span");
    help.className = "muted";
    help.textContent = "填写本次实发量，留空跳过。批量填写仅用于当前可登记的来源。";
    const fillAll = detailAction("填入全部余量", () => {
      for (const { status, input, error } of entries) {
        inputs.prefillText(input, status.remainingQuantity);
        input.removeAttribute("aria-invalid");
        error.textContent = "";
      }
      mark();
    }, true);
    fillAll.id = "instruction-fill-remaining";
    actions.append(fillAll, help);
    const carry = detailAction("带入交付登记", () => {
      if (editingDraft || lines.length || dirtyEditor)
        throw new Error("交付编辑器已有内容，请先保存或放弃当前编辑后再起草。");
      const selected = new Map<DeliverySourceId, string>();
      let firstInvalid: HTMLInputElement | undefined;
      for (const { status, input, error } of entries) {
        const quantity = input.value.trim();
        const unit = lookup.lines.get(status.lineId)!.unit;
        error.textContent = quantity ? registrationQuantityError(quantity, status.remainingQuantity, unit) : "";
        if (error.textContent) {
          input.setAttribute("aria-invalid", "true");
          firstInvalid ??= input;
        } else {
          input.removeAttribute("aria-invalid");
          if (quantity) selected.set(status.source.id, quantity);
        }
      }
      if (firstInvalid) {
        firstInvalid.focus();
        throw new Error("请更正标出的实发量，再带入交付登记。");
      }
      if (!selected.size) throw new Error("请至少填写一项本次实发量。");
      startRegistration(doc, ownLines, selected);
    }, true);
    carry.id = "instruction-start-registration";
    carry.className = "primary";
    section.append(actions, list, carry);
    detail.append(section);
  }
  function startRegistration(doc: DeliveryDocument, ownLines: readonly DeliveryLine[], selected: ReadonlyMap<DeliverySourceId, string>) {
    for (const id of selected.keys()) {
      const status = lookup.openById.get(id);
      if (!status || status.documentId !== doc.id || registrationIssue(doc, lookup.lines.get(status.lineId)!, status.source))
        throw new Error("指令来源或包件归属已变化，请重新读取指令。");
    }
    const imported = ownLines.flatMap(line => {
      const ownSources = (lookup.sourcesByLine.get(line.id) ?? []).filter(source => selected.has(source.id));
      if (!ownSources.length) return [];
      const sources = ownSources.map(source => editSourceOf(source, source.id, selected.get(source.id)!));
      const quantity = sumDecimalStrings(sources.map(source => source.quantity));
      parseDecimal(quantity, { maxScale: QUANTITY_MAX_SCALE });
      return [{ ...editLineOf(line, sources), quantity }];
    });
    clearPayload();
    clearDetail();
    registration = { agreementId: doc.agreementId };
    lines = imported;
    selectedLine = lines[0]!.key;
    mode = "register";
    field("delivery-view").value = "editor";
    const packages = [...new Set(imported.flatMap(line => carriedPackages(line) ?? []))];
    field("delivery-package").value = packages.length === 1 ? packages[0]! : "";
    show();
    mark();
    field("document-no").focus();
  }
  /** 载入草稿到编辑器：行 / 来源 / 表头按权威事实重建并记下同步基线；进入即为脏（沿用既有约定）。 */
  function loadDraftEditor(doc: DeliveryDocument) {
    clearPayload();
    editingDraft = doc.id;
    draftBlocked = "";
    syncDraftEditor(doc);
    clearDetail();
    draftBase = draftSnapshot(doc);
    show(); mark();
  }
  function editSourceOf(source: DeliverySource, instructionSource = source.instructionSourceId ?? "", quantity = source.quantity): EditSource {
    return {
      obligation: source.obligationId, planItem: source.planItemId ?? "", columnBatch: source.columnBatchId ?? "",
      instructionSource, quantity,
    };
  }
  function editLineOf(line: DeliveryLine, sources: EditSource[]): EditLine {
    return {
      key: "k" + (++nextKey), material: line.materialId, unit: line.unit, purpose: line.purpose, quantity: line.quantity,
      unitPrice: line.unitPrice ?? "", currency: line.currency, taxBasis: line.taxBasis, taxRate: line.taxRate ?? "",
      packageId: line.packageId ?? "", project: line.projectId ?? "", originalLine: line.originalLineId ?? "",
      priceVersion: line.priceVersionId ?? "", priceNote: line.priceNote ?? "", sources,
    };
  }
  /** 按权威事实重建编辑器的行、来源与表头；选中行按记录身份保持。 */
  function syncDraftEditor(doc: DeliveryDocument) {
    const selectedRecordId = lines.find(line => line.key === selectedLine)?.recordId;
    removedLineIds.clear(); removedSourceIds.clear();
    lines = (lookup.linesByDocument.get(doc.id) ?? []).map(line => ({
      ...editLineOf(line, (lookup.sourcesByLine.get(line.id) ?? []).map(source => ({
        ...editSourceOf(source), recordId: canonicalDeliveryIds.source(source.id),
      }))),
      recordId: canonicalDeliveryIds.line(line.id),
    }));
    node<HTMLSelectElement>("delivery-view").value = "editor";
    mode = doc.phase === "instruction_draft" ? "instruction" : "register";
    inputs.prefillChoice("delivery-mode", mode, "instruction");
    // 保存后继续编辑和重新打开都从同一份权威草稿开始，即使回填文字与上次手填相同。
    inputs.prefillText("document-no", doc.documentNo);
    // 同一草稿重读时，下达日期等未进入请求的手填值优先于回填的默认日期。
    for (const id of Object.keys(dateLabels)) {
      if (inputs.entered(field(id))) continue;
      const applicable = id === "actual-date" ? doc.phase === "delivery_draft" : doc.phase === "instruction_draft";
      inputs.prefillText(id, applicable ? doc.date : "");
    }
    const packages = [...new Set(lines.map(line => line.packageId).filter(Boolean))];
    node<HTMLSelectElement>("delivery-package").value = packages.length === 1 ? packages[0]! : "";
    selectedLine = lines.find(line => line.recordId !== undefined && line.recordId === selectedRecordId)?.key ?? lines[0]?.key ?? "";
  }
  /** 只比较当前单据按业务顺序还原的头、行与来源。 */
  function draftSnapshot(doc: DeliveryDocument): string {
    const own = lookup.linesByDocument.get(doc.id) ?? [];
    return JSON.stringify([doc, own, own.flatMap(line => lookup.sourcesByLine.get(line.id) ?? [])]);
  }
  /** 重读后让编辑器与最新事实对齐（消除“新 digest + 旧内容”）。
   * 草稿已删除 / 阶段已变：未脏则退出编辑；有未保存输入则保留但阻断保存。
   * 仍是草稿：未脏则按事实重建（所见即最新，下次保存不会用旧数量覆盖他处改动）；有未保存输入则保留，
   * 仅当他处已改同一草稿时阻断保存并提示。返回需要在 show() 之后展示的提示。 */
  function reconcileDraftEditor(): string {
    draftBlocked = "";
    const doc = facts.documents.find(item => item.id === editingDraft);
    if (!doc || doc.phase !== draftPhase()) {
      const gone = doc ? `已变为「${PHASE_LABELS[doc.phase] ?? doc.phase}」` : "已被删除";
      if (!dirty) {
        detachAppliedDraft();
        return `编辑中的草稿${gone}，已退出草稿编辑。${revokedDraft ? reviewNotice() : "请到「单据与余量」重新查看。"}`;
      }
      draftBlocked = `编辑中的草稿${gone}，不能再按原身份保存；当前输入已保留，需要的内容请先记录，再点「放弃编辑」退出。`;
      return draftBlocked;
    }
    if (!dirty) { syncDraftEditor(doc); draftBase = draftSnapshot(doc); return ""; }
    if (draftSnapshot(doc) !== draftBase) {
      draftBlocked = "编辑中的草稿已被他处修改；为避免用旧内容覆盖他人改动，已阻止保存。需要的内容请先记录，再点「放弃编辑」后重新载入草稿。";
      return draftBlocked;
    }
    return "";
  }
  function instructionDetail(doc: DeliveryDocument, action: string) {
    const detail = node("document-detail");
    const title = document.createElement("h4");
    title.textContent = `${action} · ${doc.documentNo} · ${doc.date}`;
    detail.replaceChildren(title);
    detailFacts = facts;
    return detail;
  }
  function transferUi(doc: DeliveryDocument) {
    const detail = instructionDetail(doc, "转移余量");
    const no = document.createElement("input"); no.placeholder = "新指令编号"; no.id = "transfer-no"; no.setAttribute("aria-label", no.placeholder);
    const date = document.createElement("input"); date.type = "date"; date.id = "transfer-date"; date.setAttribute("aria-label", "转移日期");
    detail.append(no, date, detailAction("预览转移余量", () => {
      if (!no.value.trim() || !date.value) throw new Error("请填写新指令编号与日期");
      const plan = transferInstruction(data, facts, doc.id, { documentNo: no.value.trim(), date: date.value });
      void act(async () => prepare(plan, async () => { mark(false); await load(); }));
    }, true));
    availability();
    return no;
  }
  function closeUi(doc: DeliveryDocument) {
    const detail = instructionDetail(doc, "关闭指令");
    const date = document.createElement("input"); date.type = "date"; date.id = "close-date"; date.setAttribute("aria-label", "关闭日期");
    const reason = document.createElement("input"); reason.placeholder = "关闭理由"; reason.id = "close-reason"; reason.setAttribute("aria-label", reason.placeholder);
    detail.append(date, reason, detailAction("预览关闭指令", () => {
      if (!date.value || !reason.value.trim()) throw new Error("请填写关闭日期与理由");
      const plan = closeInstruction(data, facts, doc.id, date.value, reason.value);
      void act(async () => prepare(plan, async () => { mark(false); await load(); }));
    }, true));
    availability();
    return date;
  }

  // ---- 视图切换与保存 ----------------------------------------------------
  function showMode() {
    modeSelect.value = mode;
    node("delivery-mode-label").hidden = value("delivery-view") !== "editor" || !!revokedDraft;
    node("delivery-confirm").textContent = mode === "instruction" ? "预览下达" : "预览登记";
    // 撤权或原单失效时只展示手填的日期，不再用回填的类型提示下达或登记。
    node("delivery-confirm").hidden = !!revokedDraft;
    node("document-date-label").hidden = revokedDraft ? !value("document-date") : mode === "register";
    node("issue-date-label").hidden = revokedDraft ? !value("issue-date") : mode === "register";
    node("actual-date-label").hidden = revokedDraft ? !value("actual-date") : mode === "instruction";
  }
  function show() {
    message("");
    for (const section of panel.querySelectorAll<HTMLElement>("[data-editor]")) section.hidden = section.dataset.editor !== value("delivery-view");
    showMode();
    availability();
    if (!currentRead()) return;
    renderEditors();
  }
  function clear() {
    clearPayload(); nextKey = 0;
    clearDetail();
    for (const input of panel.querySelectorAll<HTMLInputElement>("[data-editor] input")) {
      if (input.type === "checkbox" || input.type === "radio") input.checked = false;
      else if (!["delivery-package"].includes(input.id)) input.value = "";
    }
    mark(false); local(show);
  }
  // 退出已应用单据时撤下其身份和来源，只留下未进入本次请求的手填原文和对应口径。
  function detachAppliedDraft() {
    const pending = new Map<string, string>();
    for (const id of unaddedFields) {
      const raw = inputs.entered(field(id));
      if (raw) pending.set(id, raw);
    }
    clearPayload(unaddedLineFields.some(id => pending.has(id)));
    if (pending.size) {
      field("delivery-package").value = "";
      for (const id of ["source-obligation-filter", "source-plan-filter", "source-batch-filter", "source-instruction-filter"])
        field(id).value = "";
      for (const [id, raw] of pending) inputs.prefillText(id, raw, pending);
      revokedDraft = "unadded";
      reviewHeaders(true);
    }
    mark(pending.size > 0);
  }
  function revoke(error?: unknown) {
    ++readSequence;
    loaded = false; loadedModel = detailFacts = null;
    data = {}; facts = { documents: [], lines: [], sources: [] };
    lookup = buildLookups(data, facts); instructionChoices = [];
    if (!dirty) {
      if (editingDraft && value("delivery-view") === "editor") detachAppliedDraft();
      else clearPayload();
    }
    if (dirtyEditor) revokedDraft ??= "editor";
    inputs.removePrefills(node("delivery-mode-label"));
    mode = modeSelect.value === "register" ? "register" : "instruction";
    for (const form of fields.querySelectorAll<HTMLElement>('[data-editor="editor"] .form-grid')) inputs.removePrefills(form);
    // 详情里可能有本次实发量、转移编号或关闭理由。只保留输入，不沿用旧标题、来源与按钮。
    const detail = node("document-detail");
    // 先按原输入顺序编号，再移除批量带入的余量。已明确带入编辑器的分配在下方按行保留。
    const amounts = detail.querySelectorAll<HTMLInputElement>("[data-instruction-source]");
    amounts.forEach((input, index) => {
      input.value = inputs.entered(input) ?? "";
      input.oninput = null;
      input.removeAttribute("data-instruction-source");
      input.removeAttribute("aria-describedby");
      input.title = "未核对的实发量 " + (index + 1);
      input.setAttribute("aria-label", input.title);
    });
    const retained = [...detail.querySelectorAll<HTMLInputElement>("input")].filter(input => input.value);
    for (const input of retained) input.disabled = true;
    detail.replaceChildren(...retained);
    if (amounts.length && !retained.length && dirty && !dirtyEditor) mark(false);
    for (const id of ["delivery-projection", "document-list", "delivery-open", "delivery-open-action", "delivery-pages",
      "delivery-registration-origin", "delivery-registration-preview-lines", "delivery-unallocated"])
      node(id).replaceChildren();
    node("delivery-empty").hidden = node("delivery-pages").hidden = node("delivery-registration-preview").hidden = true;
    options("delivery-package", "请选择包件", []);
    lineMaterial.setRows([], "");
    for (const id of ["line-original", "source-obligation-filter", "source-plan-filter", "source-batch-filter", "source-instruction-filter"])
      node(id).replaceChildren();
    // 两张表用当前明细行号对照，不把原单的量价或来源引用用作草稿。
    const body = table("delivery-lines"), sources = table("source-lines");
    const enteredQuantity = (item: EditLine | EditSource) => !item.recordId || editedQuantities.has(item);
    if (dirtyEditor) reviewHeaders(true);
    if (dirtyEditor) for (const [index, line] of lines.entries()) {
      const label = `第 ${index + 1} 行`, entered = line.entered;
      const tr = row(body, [label, entered ? purposeLabel(entered.purpose) : "", "",
        entered ? entered.unitPrice || "未填" : "", entered?.currency ?? "",
        entered ? (entered.taxBasis === "inclusive" ? "含税" : "无税") : "", entered ? entered.taxRate || "未填" : "", "", ""]);
      const quantity = document.createElement("input");
      quantity.setAttribute("aria-label", "行数量");
      if (enteredQuantity(line)) quantity.value = line.quantity;
      tr.cells[2].append(quantity);
      const split = splitDrafts.get(line);
      if (split) {
        tr.cells[7].append(split.quantity);
        tr.cells[8].append(split.other);
      }
      for (const [position, source] of line.sources.entries()) {
        if (!enteredQuantity(source)) continue;
        const entry = row(sources, [label, position + 1, source.quantity, ""]);
        const move = split?.moves.get(source);
        if (move) entry.cells[3].append(move);
      }
    }
    showMode();
    if (error) message([error instanceof Error ? error.message : String(error), readNextStep(error), dirty ? reviewNotice() : "切换页面后返回交付重试。"].join(" "), true);
    availability();
  }
  async function load(forLocate = false) {
    if (forLocate && !dirty) field("delivery-package").value = "";
    const read = ++readSequence;
    const model = authority.model;
    loaded = false; blocked = false;
    // 脏详情在重读时只保留输入供核对。旧控件须作废，不能用新快照发起事务。
    const keepDetail = dirty && !dirtyEditor && !!detailFacts;
    if (keepDetail) detailFacts = null;
    else if (!dirty || dirtyEditor) clearDetail();
    availability();
    node("delivery-empty").hidden = true;
    if (model?.status !== "completed" || !model.bindings.delivery_documents) {
      blocked = true;
      revoke();
      show();
      message("交付实体尚未纳入本工作区模型，请在设置中升级并确认模型绑定和保存规则。" + (revokedDraft ? reviewNotice() : ""));
      return;
    }
    let result: DeliveryRows;
    try {
      ({ rows: result } = await readWorkspace(authority, deliveryReadEntities));
      if (read !== readSequence) return;
      verifyBinding(authority.model, model);
    } catch (error) {
      if (read !== readSequence) return;
      if (snapshotAccessLost(error)) revoke(error);
      throw error;
    }
    const next = deliveryFactsFromRows(result);
    lookup = buildLookups(result, next);
    data = result;
    facts = next;
    documentsView();
    loadedModel = model;
    loaded = true;
    options("delivery-package", "请选择包件", rows("packages").map(p => [p.id, nameFor(p)] as [string, string]), pkg());
    // 编辑中的草稿与最新事实对齐（提示须在 show() 之后，因为 show() 会清空消息）。
    const draftNotice = revokedDraft ? reviewNotice() : editingDraft ? reconcileDraftEditor() : "";
    const notice = draftNotice || registrationNotice() || (dirty && !dirtyEditor
      ? "已重新读取；此前的详情输入仍可查看。请放弃旧输入后重新打开单据。"
      : "");
    show();
    if (notice) message(notice, true);
  }
  function currentInput() {
    if (modeSelect.value !== mode) {
      showMode();
      throw new Error("编辑模式与当前单据不符，已恢复原模式。请核对日期后再预览。");
    }
    const otherDate = mode === "register" ? value("document-date") || value("issue-date") : value("actual-date");
    if (otherDate) throw new Error("发现与当前编辑模式不符的日期，请先记录输入，再放弃编辑并重新载入。");
    const date = mode === "register" ? value("actual-date") : value("document-date");
    if (!date) throw new Error(mode === "register" ? "请填写实际交付日期" : "请填写单据日期");
    const draft = lookup.documents.get(editingDraft), inputLines = toInput();
    const originalAgreement = registration
      ? registration.agreementId
      : draft?.agreementId ?? agreementOfPackage();
    const agreement = capturePackageAgreement(data, inputLines, originalAgreement);
    if (registration && agreement !== originalAgreement) throw new Error("本次明细合同与指令快照不一致，请核对包件归属。");
    return {
      documentNo: value("document-no"), date, note: draft?.note ?? null,
      agreement, lines: inputLines,
      removedLineIds: [...removedLineIds], removedSourceIds: [...removedSourceIds],
      phase: draftPhase(),
    };
  }
  function agreementOfPackage(): string | null {
    const binding = rows("package_agreement_bindings").find(b => b.values.package === pkg());
    return binding ? String(binding.values.agreement ?? "") || null : null;
  }
  function save(kind: "draft" | "confirm") {
    node<HTMLButtonElement>(kind === "draft" ? "delivery-save-draft" : "delivery-confirm").onclick = () => {
      if (!canEdit() || !authority.ready || value("delivery-view") !== "editor") return;
      local(() => {
        // 不把旧编辑内容与重读后的新并发守卫拼成另一份请求。
        const notice = draftBlocked || registrationNotice();
        if (notice) throw new Error(notice);
        const input = currentInput();
        if (!lines.length) throw new Error("请至少添加一条交付明细");
        let plan: TransactionPlan;
        if (kind === "draft") {
          plan = editingDraft
            ? updateDeliveryDraft(data, facts, editingDraft, input)
            : saveDeliveryDraft(data, facts, input);
        } else if (input.phase === "instruction_draft") {
          if (!editingDraft) throw new Error("请先保存指令草稿，再从「单据与余量」下达指令；不会为直接交付造指令");
          const date = value("issue-date");
          if (!date) throw new Error("请填写下达日期");
          plan = issueEditedInstruction(data, facts, editingDraft, input, date);
        } else {
          const actualDate = value("actual-date");
          if (!actualDate) throw new Error("请填写实际交付日期");
          // 编辑中的草稿与确认同一原子事务：所见数量即确认数量（不会用旧 facts 提交 10）。
          plan = editingDraft
            ? confirmEditedDeliveryDraft(data, facts, editingDraft, input, actualDate)
            : registerDelivery(data, facts, { ...input, phase: "delivery_confirmed" as const });
        }
        // 一次只写一个日期。预览时就区分手填、已保存和本次将提交的日期，
        // 避免原请求待核验期间撤权后再依赖已失效的草稿或回填值。
        const submittedDate = kind === "confirm" && input.phase === "instruction_draft" ? value("issue-date") : input.date;
        const pendingDates = new Map<string, string>();
        for (const id of Object.keys(dateLabels)) {
          const raw = inputs.entered(field(id));
          if (!raw || raw === submittedDate) continue;
          if (id === "document-date" && raw === lookup.documents.get(editingDraft)?.date) continue;
          pendingDates.set(id, raw);
        }
        void act(async () => {
          await prepare(plan, receipt => afterSave(kind, receipt, pendingDates));
          if ((registration || instructionBases.size) && authority.pending) showRegistrationPreview(plan);
        });
      }, true);
    };
  }
  function showRegistrationPreview(plan: TransactionPlan) {
    const writes = plan.operations.filter(op => op.kind === "create" || op.kind === "update");
    const sources = groupBy(writes.filter(op => op.entity === "delivery_sources"), op => {
      const owner = op.values.owner_line;
      if (typeof owner === "string") return owner;
      return owner && typeof owner === "object" && "tempId" in owner ? String(owner.tempId) : null;
    });
    const list = node("delivery-registration-preview-lines");
    list.replaceChildren();
    const head = writes.find(op => op.entity === "delivery_documents" &&
      (op.values.phase === "delivery_draft" || op.values.phase === "delivery_confirmed"));
    if (!head) return;
    for (const op of writes.filter(op => op.entity === "delivery_lines")) {
      const v = op.values;
      const owner = v.document;
      const belongs = head.kind === "update" ? owner === head.recordId
        : owner && typeof owner === "object" && "tempId" in owner && owner.tempId === head.tempId;
      if (!belongs) continue;
      const item = document.createElement("li");
      const currency = String(v.currency);
      const net = moneyText(typeof v.net_amount === "string" ? v.net_amount : null, currency);
      const price = v.unit_price == null ? "单价未知" : `${v.tax_basis === "inclusive" ? "含税" : "无税"}单价 ${v.unit_price} ${currency}`;
      const version = typeof v.price_version === "string" ? rows("price_versions").find(row => row.id === v.price_version) : undefined;
      item.textContent = [
        `第 ${v.order} 行`, materialName(v.material), purposeLabel(String(v.purpose)), `${v.quantity} ${v.unit}`, price,
        v.tax_rate == null ? "" : `税率 ${v.tax_rate}`,
        v.price_version == null ? "" : `价格版本 ${version ? nameFor(version) : v.price_version}`, v.price_note,
        `净额 ${net}`,
      ].filter(Boolean).join(" · ");
      const shares = document.createElement("ul");
      for (const { values: source } of sources.get(op.kind === "create" ? op.tempId : op.recordId) ?? []) {
        const split = document.createElement("li");
        const batch = sourceBatchText({
          obligationId: String(source.obligation),
          planItemId: typeof source.plan_item === "string" ? source.plan_item : null,
          columnBatchId: typeof source.column_batch === "string" ? source.column_batch : null,
        });
        const trace = typeof source.instruction_source === "string"
          ? instructionTrace(authorityDeliveryIds.source(source.instruction_source))
          : `来源 ${source.order}`;
        split.textContent = `${trace} · ${batch} · ${source.quantity} ${v.unit} · 净额 ${moneyText(typeof source.net_amount === "string" ? source.net_amount : null, currency)}`;
        shares.append(split);
      }
      if (shares.childElementCount) item.append(shares);
      list.append(item);
    }
    const preview = node("delivery-registration-preview");
    preview.hidden = false;
    preview.focus();
  }
  function applyDraftIds({ newIds }: TransactionApplied) {
    try {
      const documentId = newIds.delivery_documents?.document;
      if (documentId) editingDraft = authorityDeliveryIds.document(documentId);
      if (!editingDraft) return false;
      for (const [index, line] of lines.entries()) {
        line.recordId ??= newIds.delivery_lines?.["line_" + index];
        if (!line.recordId) return false;
        authorityDeliveryIds.line(line.recordId);
        for (const [sourceIndex, source] of line.sources.entries()) {
          source.recordId ??= newIds.delivery_sources?.["source_" + index + "_" + sourceIndex];
          if (!source.recordId) return false;
          authorityDeliveryIds.source(source.recordId);
        }
      }
      return true;
    } catch (error) {
      if (error instanceof DomainError && error.code === "id_format") return false;
      throw error;
    }
  }
  async function afterSave(kind: "draft" | "confirm", receipt: TransactionApplied, pendingDates: ReadonlyMap<string, string>) {
    // 回执应用前仍保留全部手填内容。仅从此刻起把本次保存的日期当作回填。
    for (const id of Object.keys(dateLabels)) inputs.prefillText(id, pendingDates.get(id) ?? value(id), pendingDates);
    if (kind === "confirm" || revokedDraft) {
      // 已确认或待核验期间已撤权，均不能再拿原身份编辑或提交。
      detachAppliedDraft();
      clearDetail();
      show();
    } else if (!applyDraftIds(receipt)) {
      detachAppliedDraft(); show();
      message("草稿已应用，但回执缺少可用的记录身份。请重新读取并载入草稿编辑，不要重复保存。" + (revokedDraft ? reviewNotice() : ""), true);
      return;
    } else {
      removedLineIds.clear(); removedSourceIds.clear();
      mark(false);
    }
    try { await load(); } catch (error) {
      const next = revokedDraft ? reviewNotice() : hasUnadded() ? `${pendingLabel()}已保留，也可以选择「放弃编辑」。` : "";
      message(`保存已应用（请求 ${receipt.requestId.slice(-8)}），但刷新列表失败：${readFailureMessage(error)}。请切换页面后返回交付重新读取，不要重复登记。${next}`, true);
    }
  }
  function clearPayload(keepFormat = false) {
    if (revokedDraft) reviewHeaders(false);
    revokedDraft = null;
    inputs.reset();
    lines = []; selectedLine = ""; editingDraft = ""; draftBase = ""; draftBlocked = "";
    // 已确认的内容必须同步从界面撤下，下一次读取可能中断，不能依赖重绘来清稿。
    table("delivery-lines"); table("source-lines");
    node("delivery-unallocated").replaceChildren();
    node("delivery-registration-origin").replaceChildren();
    resetRegistration();
    node("delivery-registration-preview").hidden = true;
    node("delivery-registration-preview-lines").replaceChildren();
    removedLineIds.clear(); removedSourceIds.clear();
    lineMaterial.reset();
    for (const id of ["document-no", "line-original", ...unaddedFields])
      field(id).value = "";
    if (!keepFormat) {
      field("line-purpose").value = "normal";
      field("line-currency").value = "CNY";
      field("line-tax").value = "exclusive";
    }
  }
  function purposeFields() {
    const returning = value("line-purpose") === "salesReturn";
    node("line-original-label").hidden = !returning;
    if (!returning) field("line-original").value = "";
  }
  node("source-instruction-filter").onchange = () => {
    if (!canEdit()) return;
    const inherited = lookup.openById.get(value("source-instruction-filter"))?.source;
    const batch = field("source-batch-filter");
    options("source-batch-filter", sourceBatchPlaceholder(inherited), batchEntries(inherited ? sourcePackage(inherited) : pkg()), inherited?.columnBatchId ?? "");
    batch.disabled = !!inherited;
  };
  const hasUnadded = () => !!editingDraft && unaddedFields.some(id => inputs.entered(field(id)));
  function resetEditor(origin: HTMLElement, leave = false) {
    const read = readSequence, model = authority.model, draft = editingDraft, pending = !dirty && hasUnadded();
    const reset = async (focusAfter = (target: HTMLElement) => target.focus()) => {
      if (read !== readSequence || model !== authority.model || locked()) return false;
      if (pending && (dirty || editingDraft !== draft || !hasUnadded())) return false;
      if (leave) field("delivery-view").value = "documents";
      clear();
      if (value("delivery-view") === "editor" && !modeSelect.disabled) focusAfter(modeSelect);
      return true;
    };
    if (dirty || pending) confirmDiscard(reset, origin); else void reset();
  }
  node("delivery-view").onchange = () => {
    if (dirty || !canEdit()) {
      field("delivery-view").value = panel.querySelector<HTMLElement>('[data-editor="editor"]')!.hidden ? "documents" : "editor";
      return;
    }
    if (value("delivery-view") === "documents" && hasUnadded()) {
      field("delivery-view").value = "editor";
      resetEditor(node("delivery-view"), true);
      return;
    }
    local(show);
  };
  modeSelect.onchange = () => {
    if (!canEdit() || modeFixed() || value("delivery-view") !== "editor") {
      modeSelect.value = mode;
      return;
    }
    mode = modeSelect.value === "register" ? "register" : "instruction";
    local(show);
  };
  node("line-purpose").onchange = () => { if (canEdit()) purposeFields(); };
  node("delivery-package").onchange = edit(show);
  node("delivery-reset").onclick = () => {
    if (locked() || (!dirty && !currentRead() && !hasUnadded())) return;
    resetEditor(node("delivery-reset"));
  };
  fields.addEventListener("input", event => {
    const target = event.target as HTMLElement;
    if (!canEdit() || target.closest("[data-editor][hidden], label[hidden]") || target.hasAttribute("data-instruction-source")) return;
    if (target.closest('[data-editor="editor"]') || (currentDetail() && target.closest("#document-detail"))) mark();
  });
  node("line-add").onclick = edit(() => {
    const input = editLineInput();
    if (!input.material) throw new Error("请选择物料");
    const entered = { purpose: input.purpose, unitPrice: input.unitPrice ?? "", currency: input.currency ?? "CNY",
      taxBasis: input.taxBasis ?? "exclusive", taxRate: input.taxRate ?? "" };
    lines.push({ key: "k" + (++nextKey), ...entered, entered, material: input.material, quantity: input.quantity,
      packageId: pkg(), project: "", originalLine: input.originalLine ?? "", priceVersion: "", priceNote: "", sources: [] });
    inputs.prefillText("line-quantity", "");
    inputs.prefillText("line-price", "");
    // 税率原文已随本行保留。输入框沿用的默认值不再代表下一行的手输。
    inputs.prefillText("line-rate", entered.taxRate);
    selectedLine = lines[lines.length - 1].key;
    renderSources(); mark();
  });
  node("source-add").onclick = edit(() => {
    const line = lines.find(item => item.key === selectedLine);
    if (!line) throw new Error("请先选择要分配来源的行");
    const instruction = value("source-instruction-filter");
    const inherited = lookup.openById.get(instruction)?.source;
    if (instruction && !inherited) throw new Error("原指令源不可用，请重新选择");
    const obligation = inherited?.obligationId ?? value("source-obligation-filter");
    if (!obligation) throw new Error("请选择确认来源或指令源");
    line.sources.push({ obligation, planItem: inherited ? inherited.planItemId ?? "" : value("source-plan-filter"), columnBatch: inherited ? inherited.columnBatchId ?? "" : value("source-batch-filter"), instructionSource: instruction, quantity: value("source-quantity-filter") });
    inputs.prefillText("source-quantity-filter", "");
    renderSources(); mark();
  });
  node("delivery-merge").onclick = edit(() => {
    const picked = [...panel.querySelectorAll<HTMLInputElement>("input.merge-pick:checked")].map(input => input.value);
    if (picked.length < 2) throw new Error("请至少勾选两行合并");
    // UI 层显式合行：领域校验兼容性（含项目快照/包件/退回关联）后重建行列表，来源随行合并。
    const targets = picked.map(key => lines.find(line => line.key === key)!).filter(Boolean);
    if (targets.some(line => line.recordId || line.sources.some(source => source.recordId))) throw new Error("已保存明细不能在此合并，以保留用户扩展和原行引用；未保存明细仍可合并。");
    // 核对全部原包件和来源合同后才允许领域合行清空 package。
    const inputs = toInput();
    const targetInputs = targets.map(target => inputs[lines.indexOf(target)]);
    const mergeAgreement = capturePackageAgreement(data, targetInputs, facts.documents.find(document => document.id === editingDraft)?.agreementId ?? agreementOfPackage());
    const scopePackages = [...new Set(targetInputs.flatMap(input => deliveryPackageScope(data, input)))];
    const domainLines = targets.map((target, index) => domainLineOf(target, ids.line(`ln__edit_${target.key}`), index + 1));
    const mergedId = ids.line("ln__merged");
    const draft = mergeDeliveryLines(editingFacts(domainLines, [], mergeAgreement), EDITING_DOCUMENT_ID, domainLines.map(line => line.id), mergedId);
    const merged = draft.lines.find(line => line.id === mergedId)!;
    const packagesDiffer = targets.some(target => (target.packageId || "") !== (targets[0].packageId || ""));
    const mergedLine: EditLine = {
      key: "k" + (++nextKey), material: String(merged.materialId), unit: merged.unit, purpose: merged.purpose, quantity: merged.quantity,
      // 领域已校验用途和价税一致，保留手工行原始文本，不从首行推断。
      entered: targets.find(target => target.entered)?.entered,
      unitPrice: merged.unitPrice ?? "", currency: merged.currency, taxBasis: merged.taxBasis, taxRate: merged.taxRate ?? "",
      // 跨包件合行：行不再属于单一包件（package 置空），项目快照保留；来源各自保留义务/包件追溯。
      packageId: packagesDiffer ? "" : targets[0].packageId, project: String(merged.projectId ?? ""), originalLine: targets[0].originalLine,
      priceVersion: targets[0].priceVersion, priceNote: targets[0].priceNote,
      sources: targets.flatMap(target => target.sources), scopePackages,
    };
    const firstIndex = lines.indexOf(targets[0]);
    lines = lines.filter(line => !targets.includes(line));
    lines.splice(firstIndex, 0, mergedLine);
    selectedLine = mergedLine.key;
    renderSources(); mark();
    message("已合并所选行；金额按整行规则重算，请在预览中核对合计变化。");
  });
  save("draft"); save("confirm");
  show();
  function revealDocument(target: DeliveryDocumentId, sourceId?: DeliverySourceId) {
    if (!node("delivery-pages").hidden) documentRows(lookup.sorted.findIndex(item => item.id === target));
    const heading = showDocument(target);
    if (!sourceId) return heading;
    const inputs = node("document-detail").querySelectorAll<HTMLInputElement>("input[data-instruction-source]");
    return Array.from(inputs).find(input => input.dataset.instructionSource === sourceId && !input.disabled) ?? heading;
  }
  function locate(entity: string | null, id: string | null, packageId: string | null,
    verifyResult?: (rows?: DeliveryRows) => void) {
    const available = currentRead() && !authority.pending && !authority.pendingUnknown && !dirty;
    if (revokedDraft === "unadded" || (available && hasUnadded())) {
      // 总览直接定位没有核验回调，也需要让调用方知道本次未能打开原单。
      const notice = `交付编辑器有${pendingLabel()}，本次未定位。请先处理输入或选择「放弃编辑」。`;
      // 定位方接收失败原因，编辑器仍保留原草稿失效或拒读的具体提示。
      if (!revokedDraft) message(notice, true);
      throw new Error(notice);
    }
    verifyResult?.(available ? data : undefined);
    if (!available) return;
    if (packageId) field("delivery-package").value = packageId;
    field("delivery-view").value = "documents";
    show();
    const source = entity === "delivery_sources" ? rows(entity).find(row => row.id === id) : undefined;
    const line = rows("delivery_lines").find(row => row.id === (source?.values.owner_line ?? id));
    const documentId = entity === "delivery_documents" ? id : line?.values.document;
    if (typeof documentId === "string") return revealDocument(authorityDeliveryIds.document(documentId));
  }
  // 已应用的原单仍可重读。未进入事务的输入也可能已和原单分离，只供核对。
  function retainedInput() {
    return revokedDraft === "unadded" || (!dirty && editingDraft) ? pendingLabel() : "";
  }
  return { load, locate, revoke, clear, retainedInput, availability(value: boolean) { busy = value; availability(); } };
}
