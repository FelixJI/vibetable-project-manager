import { setOptions } from "./select-options.ts";
import { materialPicker } from "./material-picker.ts";
import type { Act, ConfirmDiscard, Prepare } from "./panel-actions.ts";
import type { TransactionOperation, TransactionPlan } from "@vibetable/plugin-sdk";
import type { Authority, AuthorityRow } from "./authority.ts";
import { draftInputs, withdrawnDraft } from "./panel-actions.ts";
import { readNextStep, snapshotAccessLost, verifyBinding } from "./snapshot-stage.ts";
import { readWorkspace } from "./workspace.ts";
import { batchCountUnit, allocatedToOtherSeries, confirmException, confirmSource, currentQuotaUse, currentSchedule, versionSchedule, editBatch, nameFor, planningEntities, publishQuota, publishSchedule, quantity, requiredRow, suggestions, transaction, type PlanningRows, type QuotaLine, type ScheduleLine } from "./planning-writes.ts";
import { simulatePlanning } from "./planning-simulation.ts";
import { sumDecimalStrings } from "./domain/line.ts";
import type { PlanKind } from "./domain/plan.ts";
import { expandColumnRangeInput, type ColumnRangeIssue } from "./domain/columnbatch.ts";

function rangeIssue(issue: ColumnRangeIssue): string {
  switch (issue.code) {
    case "range_segment_empty": return `第 ${issue.index + 1} 段为空`;
    case "range_input_too_long": return `范围输入最多 ${issue.max} 个字符`;
    case "range_reverse": return `“${issue.segment}”的末号小于起号`;
    case "range_padding": return `“${issue.segment}”的起号和末号补零格式不同，请统一格式或分开填写`;
    case "range_too_large": return `“${issue.segment}”超过 ${issue.max} 个列号`;
    case "range_total_too_large": return `一次最多展开 ${issue.max} 个列号`;
    case "range_duplicate": return `“${issue.segment}”重复：${issue.labels.join("、")}`;
    case "range_overlap": return `“${issue.segmentA}”和“${issue.segmentB}”重叠：${issue.labels.join("、")}`;
  }
}

export function batchWritePlan(packageId: string, input: string, group: string, quotaId: string, existing: readonly AuthorityRow[], unit = ""): TransactionPlan {
  if (!packageId) throw new Error("请选择包件");
  const expansion = expandColumnRangeInput(input);
  if (!expansion.ok) throw new Error(expansion.issues.map(rangeIssue).join("；"));
  if (expansion.labels.length > 1000) throw new Error("宿主每笔事务最多建档 1000 个列批，请缩小本次范围");
  const used = new Set(existing.filter(row => row.values.package === packageId).map(row => row.values.label));
  for (const label of expansion.labels) {
    if (label.length > 32) throw new Error(`列批标签“${label}”超过 32 个字符`);
    if (used.has(label)) throw new Error(`此包件已有列批“${label}”`);
  }
  const operations: TransactionOperation[] = [];
  for (const [i, label] of expansion.labels.entries()) {
    const tempId = "batch_" + (i + 1);
    operations.push({ kind: "create", entity: "column_batches", tempId, values: { package: packageId, label, group_id: group || null, ...(unit ? { count_unit: batchCountUnit(unit) } : {}) } });
    if (quotaId) operations.push({ kind: "create", entity: "batch_quota_uses", tempId: "use_" + (i + 1),
      values: { batch: { entity: "column_batches", tempId }, quota_scheme: quotaId, seq: 1, confirmed: "1" } });
  }
  return transaction(operations);
}

export function startPlanning(panel: HTMLElement, authority: Authority,
  act: Act,
  prepare: Prepare,
  changed: (dirty: boolean) => void,
  confirmDiscard: ConfirmDiscard,
) {
  const document = panel.ownerDocument;
  const node = <T extends HTMLElement>(id: string): T => panel.querySelector<T>("#" + id)!;
  const field = (id: string) => node<HTMLInputElement | HTMLSelectElement>(id);
  const value = (id: string) => field(id).value;
  const set = (id: string, text: string) => { field(id).value = text; };
  const view = () => value("planning-view");
  const pkg = () => value("planning-package");
  const direction = (): PlanKind => view() === "invoice" ? "invoice" : "delivery";
  const editor = () => ["delivery", "invoice"].includes(view()) ? "schedule" : view();
  const feedback = node("planning-feedback");
  const fields = node<HTMLFieldSetElement>("planning-fields");
  const sourceMaterial = materialPicker(node("source-material"), "请选择物料");
  let data: PlanningRows = {};
  let loaded = false, busy = false, dirty = false, revokedDraft = false, readSequence = 0;
  const inputs = draftInputs(panel);
  let quotaLines: QuotaLine[] = [], schedule: ScheduleLine[] = [];
  const savedQuantities = new WeakSet<QuotaLine | ScheduleLine>(), savedDates = new WeakSet<ScheduleLine>();
  let nextGroup = 0, chosenUse = "", chosenException = "", suggestedMaterial = "", suggestedSource = "";

  function message(text: string, error = false) {
    feedback.textContent = text;
    feedback.classList.toggle("error-panel", error);
  }
  function local(action: () => void) {
    try { message(""); action(); } catch (error) { message(error instanceof Error ? error.message : String(error), true); }
  }
  function options(id: string, label: string, rows: readonly AuthorityRow[], describe = nameFor, selected = "") {
    setOptions(node<HTMLSelectElement>(id), rows.map(row => [row.id, describe(row)]), label, selected);
  }
  const rows = (key: string) => data[key] ?? [];
  const inPackage = (key: string) => rows(key).filter(r => r.values.package === pkg());
  const materialName = (id: unknown) => { const m = rows("materials").find(r => r.id === id); return m ? nameFor(m) : String(id ?? ""); };
  const batchLabel = (r: AuthorityRow) => String(r.values.label);
  const batchName = (id: unknown) => rows("column_batches").find(b => b.id === id)?.values.label ?? "—";
  const quotaName = (r: AuthorityRow) => nameFor(r) + " · v" + r.values.version;
  const draftSummary = (r: AuthorityRow) => [materialName(r.values.material), r.values.note, r.values.quantity ?? "数量待确认"].filter(v => v != null && v !== "").join(" · ");
  const draftName = (r: AuthorityRow) => draftSummary(r) + (inPackage("package_materials").some(other => other.id !== r.id && draftSummary(other) === draftSummary(r)) ? " · " + r.id : "");
  const sourceSummary = (r: AuthorityRow) => {
    const price = rows("price_versions").find(p => p.id === r.values.price_version);
    return [materialName(r.values.material), r.values.draft_source ? "" : r.values.source_key, r.values.basis_note, r.values.quantity + " " + r.values.unit,
      price ? [price.values.code, price.values.name, price.values.version == null ? "" : "v" + price.values.version].filter(Boolean).join(" · ") : "", sourceCurrency(r)].filter(Boolean).join(" · ");
  };
  const sourceName = (r: AuthorityRow) => sourceSummary(r) + (inPackage("obligations").some(other => other.id !== r.id && sourceSummary(other) === sourceSummary(r)) ? " · " + r.id : "");
  const sourceCurrency = (r: AuthorityRow) => r.values.price_version
    ? requiredRow(rows("price_versions"), String(r.values.price_version), "来源的冻结价格版本").values.currency : r.values.unpriced_currency;
  const useName = (useId: unknown) => {
    const use = rows("batch_quota_uses").find(r => r.id === useId);
    const scheme = rows("quota_schemes").find(r => r.id === use?.values.quota_scheme);
    return scheme ? quotaName(scheme) + " · 选用 #" + use!.values.seq : "—";
  };
  const basisName = (line: ScheduleLine) => line.exception
    ? "已确认例外 · " + requiredRow(rows("obligation_exceptions"), line.exception, "计划的例外依据").values.reason
    : line.use ? "定额 · " + useName(line.use) : "直接安排";
  const scheduleBasis = (line: ScheduleLine) => line.batch ? batchName(line.batch) + " · " + basisName(line) : basisName(line);
  function table(id: string) { const body = node<HTMLTableSectionElement>(id); body.replaceChildren(); return body; }
  function row(body: HTMLTableSectionElement, values: unknown[]) {
    const tr = body.insertRow();
    for (const text of values) tr.insertCell().textContent = String(text ?? "—");
    return tr;
  }
  const locked = () => busy || !!authority.pending || authority.pendingUnknown;
  const canEdit = () => loaded && !revokedDraft && !locked();
  // 固定控件跨重读复用，须在 local 清空提示之前拦住失效事件。
  const edit = (action: () => void) => () => { if (canEdit()) local(action); };
  function button(label: string, action: () => void) {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label;
    b.onclick = () => { if (canEdit() && panel.contains(b)) local(action); };
    return b;
  }
  function availability() {
    fields.disabled = locked() || revokedDraft || (!loaded && editor() !== "simulation");
    node<HTMLSelectElement>("planning-view").disabled = locked() || dirty;
    node<HTMLSelectElement>("planning-package").disabled = dirty || !canEdit();
    node<HTMLButtonElement>("planning-reset").hidden = !dirty;
    node<HTMLButtonElement>("planning-reset").disabled = locked();
    for (const b of panel.querySelectorAll<HTMLButtonElement>("[data-write]")) b.disabled = !authority.ready || !canEdit();
    for (const id of ["batch-edit", "quota-existing", "schedule-series", "source-draft"]) field(id).disabled = dirty;
    field("batch-range").disabled = !!value("batch-edit");
    node<HTMLInputElement>("schedule-code").readOnly = !!value("schedule-series");
    node<HTMLInputElement>("source-code").readOnly = !!value("source-draft");
    field("source-material").disabled = !!value("source-draft");
    sourceMaterial.disable(field("source-material").disabled);
    if (editor() === "batch") batchPreview();
  }
  function mark(on = true) { dirty = on; changed(on); availability(); }
  function batchPreview() {
    const out = node("batch-preview"), input = field("batch-range");
    out.textContent = ""; input.removeAttribute("aria-invalid");
    const submit = node<HTMLButtonElement>("batch-create");
    submit.disabled = true;
    if (!loaded || revokedDraft) return;
    const edit = value("batch-edit");
    if (!edit && !input.value.trim()) return;
    try {
      if (edit) editBatch(data, pkg(), edit, value("batch-group"), value("batch-quota"), value("batch-unit"));
      else {
        batchWritePlan(pkg(), input.value, value("batch-group"), value("batch-quota"), rows("column_batches"), value("batch-unit"));
        out.textContent = expandColumnRangeInput(input.value).labels.join("、");
      }
      submit.disabled = !authority.ready || !canEdit();
    } catch (error) {
      if (!edit || dirty) out.textContent = error instanceof Error ? error.message : String(error);
      if (!edit) input.setAttribute("aria-invalid", "true");
    }
  }
  function selectBatch() {
    const batch = inPackage("column_batches").find(b => b.id === value("batch-edit"));
    set("batch-range", batch ? String(batch.values.label) : "");
    inputs.prefillChoice("batch-unit", String(batch?.values.count_unit ?? ""));
    set("batch-group", String(batch?.values.group_id ?? ""));
    set("batch-quota", batch ? String(currentQuotaUse(data, batch.id)?.values.quota_scheme ?? "") : "");
    const history = table("batch-use-history");
    const uses = rows("batch_quota_uses").filter(u => u.values.batch === batch?.id).sort((a, b) => Number(b.values.seq) - Number(a.values.seq));
    for (const u of uses) row(history, [u.values.seq, useName(u.id)]);
    node("batch-history").hidden = !uses.length;
    availability();
  }
  function batches() {
    options("batch-edit", "新建列批", inPackage("column_batches"), batchLabel);
    options("batch-quota", "暂不选用", rows("quota_schemes"), quotaName);
    const body = table("batch-list");
    for (const b of inPackage("column_batches")) row(body, [b.values.label, b.values.group_id, useName(currentQuotaUse(data, b.id)?.id), b.values.count_unit ?? "未指定"]);
    selectBatch();
  }
  function quotaTable() {
    const body = table("quota-lines");
    quotaLines.forEach((line, index) => row(body, [materialName(line.material), line.quantity]).insertCell().append(
      button("移除", () => { quotaLines.splice(index, 1); quotaTable(); mark(); })));
  }
  function quotaSelected() {
    const q = rows("quota_schemes").find(r => r.id === value("quota-existing"));
    set("quota-code", String(q?.values.code ?? "")); set("quota-name", String(q?.values.name ?? ""));
    quotaLines = q ? rows("quota_items").filter(r => r.values.scheme === q.id).map(r => ({ material: String(r.values.material), quantity: String(r.values.unit_quantity) })) : [];
    for (const line of quotaLines) savedQuantities.add(line);
    quotaTable();
  }
  function priceOptions() {
    const binding = rows("package_agreement_bindings").find(b => b.values.package === pkg());
    options("source-price", "未指定价格", rows("price_versions").filter(r => binding && r.values.agreement === binding.values.agreement && r.values.currency === value("source-currency")),
      r => String(r.values.code ?? "价格") + " · v" + r.values.version + " · " + r.values.currency, value("source-price"));
  }
  function sourceUnit() {
    node("source-unit").textContent = String(rows("materials").find(m => m.id === value("source-material"))?.values.unit ?? "—");
  }
  function selectDraft() {
    const draft = inPackage("package_materials").find(r => r.id === value("source-draft"));
    set("source-code", draft ? draftName(draft) : ""); sourceMaterial.setValue(String(draft?.values.material ?? ""));
    set("source-quantity", String(draft?.values.quantity ?? "")); set("source-note", String(draft?.values.note ?? ""));
    const price = rows("price_versions").find(p => p.id === draft?.values.price_version);
    inputs.prefillChoice("source-currency", String(price?.values.currency ?? "")); priceOptions(); set("source-price", price?.id ?? "");
    sourceUnit(); availability();
  }
  function exceptionSources() {
    options("exception-source", "独立列批例外", inPackage("obligations").filter(o => o.values.material === value("exception-material")), sourceName);
  }
  function sourceOptions(selected = "") {
    const allowed = inPackage("obligations").filter(o => (!suggestedMaterial || o.values.material === suggestedMaterial) && (!suggestedSource || o.id === suggestedSource));
    options("schedule-obligation", "请选择确认来源", allowed, sourceName, selected || (suggestedMaterial && allowed.length === 1 ? allowed[0].id : ""));
  }
  function capacity() {
    const source = rows("obligations").find(r => r.id === value("schedule-obligation"));
    const output = node("schedule-capacity"); output.textContent = "";
    if (!source) return;
    const other = allocatedToOtherSeries(data, direction(), pkg(), value("schedule-series"), source.id);
    const staged = schedule.filter(l => l.obligation === source.id).map(l => quantity(l.quantity));
    const own = staged.length ? sumDecimalStrings(staged) : "0";
    const available = sumDecimalStrings([String(source.values.quantity), "-" + other, "-" + own]);
    output.textContent = "确认 " + source.values.quantity + " · 其他生效系列 " + other + " · 本版草稿 " + own + " · 未安排 " + available + " " + source.values.unit;
  }
  function renderSuggestions() {
    const body = table("suggestion-lines");
    const selected = [...panel.querySelectorAll<HTMLInputElement>("#suggestion-batches input:checked")].map(i => i.value);
    for (const group of suggestions(data, pkg(), selected)) {
      if (!group.items.length) row(body, [group.batch.values.label, "—", "—", "未选用定额且无例外", ""]);
      for (const i of group.items) {
        const exception = i.basis === "exception" ? rows("obligation_exceptions").find(e => e.values.column_batch === group.batch.id && e.values.material === i.materialId) : undefined;
        const tr = row(body, [group.batch.values.label, materialName(i.materialId), i.suggestedQuantity, exception ? "已确认例外 · " + exception.values.reason : quotaName(group.scheme!)]);
        tr.insertCell().append(button("采用", () => {
          suggestedMaterial = i.materialId;
          suggestedSource = String(exception?.values.obligation ?? "");
          chosenException = exception?.id ?? "";
          chosenUse = i.basis === "scheme" ? group.use!.id : "";
          sourceOptions(); set("schedule-batch", group.batch.id); inputs.prefillText("schedule-quantity", i.suggestedQuantity);
          mark(); capacity(); field("schedule-obligation").focus();
        }));
      }
    }
  }
  function editCell(tr: HTMLTableRowElement, label: string, initial: string, type: string, update: (v: string) => void) {
    const input = document.createElement("input"); input.setAttribute("aria-label", label); input.type = type; input.value = initial;
    if (type === "text") input.inputMode = "decimal";
    input.oninput = () => { if (canEdit() && panel.contains(input)) { update(input.value); mark(); } };
    tr.insertCell().append(input);
  }
  // 重建表格会丢掉行内的拆分输入。结构变更与发布共用同一个守卫。
  function requireResolvedSplit() {
    const open = node("schedule-lines").querySelector<HTMLInputElement>("[data-split-editor] input");
    if (!open) return;
    open.focus();
    throw new Error("请先确定拆分或取消本次拆分，再调整计划行或预览发布。");
  }
  function splitLine(index: number, tr: HTMLTableRowElement) {
    requireResolvedSplit();
    const controls = document.createElement("div"); controls.className = "fields";
    controls.dataset.splitEditor = "";
    const q = document.createElement("input"), date = document.createElement("input");
    q.inputMode = "decimal"; q.placeholder = "移出数量"; q.setAttribute("aria-label", "移出数量");
    date.type = "date"; date.setAttribute("aria-label", "移至日期");
    const line = schedule[index];
    controls.append(q, date, button("确定拆分", () => {
      const move = quantity(q.value);
      const left = sumDecimalStrings([quantity(line.quantity), "-" + move]);
      if (left.startsWith("-") || left === "0" || !date.value) throw new Error("请填写小于原计划量的拆分量及新日期");
      const siblings = schedule.filter(l => line.logical ? l.logical === line.logical : l.draftGroup === line.draftGroup);
      const saved = line.logical ? rows(direction() + "_plan_items").filter(i => i.values.logical_item === line.logical).map(i => Number(i.values.share)) : [];
      const share = Math.max(0, ...saved, ...siblings.map(l => l.share)) + 1;
      savedQuantities.delete(line);
      line.quantity = left; schedule.splice(index + 1, 0, { ...line, share, quantity: move, date: date.value });
      scheduleTable(); mark();
    }), button("取消", () => { controls.remove(); tr.querySelector("button")?.focus(); }));
    tr.lastElementChild!.append(controls); q.focus();
  }
  function scheduleTable() {
    const body = table("schedule-lines");
    schedule.forEach((line, index) => {
      const source = requiredRow(rows("obligations"), line.obligation, "计划行来源");
      const tr = row(body, [sourceName(source), scheduleBasis(line)]);
      editCell(tr, "计划行数量", line.quantity, "text", v => { line.quantity = v; savedQuantities.delete(line); local(capacity); });
      editCell(tr, "计划行日期", line.date, "date", v => { line.date = v; savedDates.delete(line); });
      tr.insertCell().append(button("拆分", () => splitLine(index, tr)),
        button("移除", () => { requireResolvedSplit(); schedule.splice(index, 1); scheduleTable(); mark(); }));
    });
    capacity();
  }
  function history() {
    const body = table("history-lines");
    const version = value("history-version");
    if (!version) return;
    for (const i of versionSchedule(data, direction(), version)) {
      const source = requiredRow(rows("obligations"), i.obligation, "历史计划来源");
      row(body, [sourceName(source), scheduleBasis(i), i.quantity, i.date || "待排期"]);
    }
  }
  function seriesSelected() {
    const d = direction();
    const s = inPackage(d + "_series").find(r => r.id === value("schedule-series"));
    set("schedule-code", String(s?.values.code ?? ""));
    schedule = s ? currentSchedule(data, d, s) : [];
    for (const line of schedule) { savedQuantities.add(line); savedDates.add(line); }
    const versions = s ? rows(d + "_plan_versions").filter(v => v.values.series === s.id).sort((a, b) => Number(b.values.version) - Number(a.values.version)) : [];
    options("history-version", "选择历史版本", versions, r => "v" + r.values.version + (s?.values.current_version === r.id ? " · 当前生效" : " · 历史"), String(s?.values.current_version ?? ""));
    history(); scheduleTable(); availability();
  }
  function show() {
    if (revokedDraft) { message(withdrawnDraft, true); return; }
    const active = editor();
    if (loaded || active === "simulation") message("");
    const needsPackage = active !== "quota" && active !== "simulation";
    // 首次编辑会锁定归属。依赖包件的任务先选包件，避免输入后无法补选。
    const choosePackage = needsPackage && !pkg();
    node("planning-package-label").hidden = !needsPackage;
    node<HTMLSelectElement>("planning-package").required = needsPackage;
    for (const section of panel.querySelectorAll<HTMLElement>("[data-editor]"))
      section.hidden = choosePackage || section.dataset.editor !== active;
    availability();
    if (!loaded) return;
    if (choosePackage) {
      message(rows("packages").length
        ? "请先选择包件。编辑期间将锁定包件，保存或放弃草稿后可更换。"
        : "暂无可选包件。请先到「项目与合同」新建包件，保存后返回此页。");
      return;
    }
    switch (active) {
      case "batch": batches(); break;
      case "quota":
        options("quota-existing", "新建方案", rows("quota_schemes"), quotaName);
        options("quota-material", "请选择物料", rows("materials")); quotaSelected(); break;
      case "source": {
        sourceMaterial.setRows(rows("materials"), "");
        options("source-draft", "直接确认", inPackage("package_materials"), draftName);
        selectDraft();
        const body = table("source-list");
        for (const o of inPackage("obligations")) row(body, [materialName(o.values.material), sourceName(o), String(o.values.quantity) + " " + o.values.unit, sourceCurrency(o), o.values.basis_note]);
        break;
      }
      case "exception": {
        options("exception-batch", "请选择列批", inPackage("column_batches"), batchLabel);
        options("exception-material", "请选择物料", rows("materials")); exceptionSources();
        const body = table("exception-list");
        for (const e of inPackage("obligation_exceptions")) row(body, [batchName(e.values.column_batch), materialName(e.values.material), e.values.unit_quantity, e.values.reason]);
        break;
      }
      case "schedule": {
        options("schedule-series", "新建计划系列", inPackage(direction() + "_series"));
        options("schedule-batch", "直接安排物料", inPackage("column_batches"), batchLabel);
        suggestedMaterial = ""; suggestedSource = ""; chosenUse = ""; chosenException = ""; sourceOptions();
        const list = node("suggestion-batches"); list.replaceChildren();
        for (const b of inPackage("column_batches")) {
          const label = document.createElement("label"), check = document.createElement("input");
          check.type = "checkbox"; check.value = b.id;
          check.onchange = () => { if (canEdit() && list.contains(check)) local(renderSuggestions); };
          label.append(check, " " + b.values.label); list.append(label);
        }
        renderSuggestions(); seriesSelected(); break;
      }
    }
  }
  function clear() {
    sourceMaterial.reset();
    for (const input of panel.querySelectorAll<HTMLInputElement>("[data-editor]:not([data-editor=simulation]) input")) {
      if (input.type === "checkbox") input.checked = false; else input.value = "";
    }
    inputs.reset();
    revokedDraft = false;
    table("quota-lines"); table("schedule-lines");
    quotaLines = []; schedule = []; mark(false); local(show);
  }
  function revoke(error?: unknown) {
    ++readSequence;
    data = {}; loaded = false; revokedDraft = dirty;
    chosenUse = chosenException = suggestedMaterial = suggestedSource = "";
    options("planning-package", "请选择包件", []);
    for (const section of fields.querySelectorAll<HTMLElement>("[data-editor]:not([data-editor=simulation])")) {
      // 明细中的新行和拆分值已由用户加入，按行保留。只有固定表头需要区分手填与回填。
      for (const form of section.querySelectorAll<HTMLElement>(".form-grid, .fields:not([data-split-editor])")) inputs.removePrefills(form);
      for (const select of section.querySelectorAll("select:not(#source-currency,#batch-unit,#source-material)")) select.replaceChildren();
      for (const body of section.querySelectorAll("tbody")) {
        if (dirty && !section.hidden && body.id === "schedule-lines") {
          for (const tr of body.rows) {
            const line = schedule[tr.sectionRowIndex];
            if (savedQuantities.has(line)) tr.cells[2].querySelector("input")!.value = "";
            if (savedDates.has(line)) tr.cells[3].querySelector("input")!.value = "";
            tr.cells[0].textContent = "来源待核对";
            tr.cells[1].textContent = "";
            tr.querySelectorAll("button").forEach(control => control.remove());
          }
        } else if (dirty && !section.hidden && body.id === "quota-lines") {
          for (const tr of body.rows) {
            if (savedQuantities.has(quotaLines[tr.sectionRowIndex])) tr.cells[1].textContent = "";
            tr.cells[0].textContent = "物料待核对";
            tr.cells[2].replaceChildren();
          }
        } else body.replaceChildren();
      }
    }
    sourceMaterial.setRows([], "");
    for (const id of ["suggestion-batches", "schedule-capacity", "source-unit", "batch-preview"]) node(id).replaceChildren();
    node("batch-history").hidden = true;
    if (!dirty) { quotaLines = []; schedule = []; }
    if (error) message([error instanceof Error ? error.message : String(error), readNextStep(error), dirty ? withdrawnDraft : "切换页面后返回物料计划重试。"].join(" "), true);
    availability();
  }
  async function load(fromCase = false) {
    const read = ++readSequence, model = authority.model;
    if (fromCase && !dirty) {
      set("planning-package", "");
      set("schedule-series", "");
      set("quota-existing", "");
    }
    loaded = false; availability();
    if (model?.status !== "completed" || !model.bindings.column_batches) {
      revoke();
      if (editor() !== "simulation") message("请在设置中完成物料计划模型绑定");
      return;
    }
    let result: Record<string, readonly AuthorityRow[]>;
    try {
      ({ rows: result } = await readWorkspace(authority, planningEntities));
      if (read !== readSequence) return;
      verifyBinding(authority.model, model);
    } catch (error) {
      if (read !== readSequence) return;
      if (snapshotAccessLost(error)) revoke(error);
      throw error;
    }
    const byLabel = new Intl.Collator("zh-CN", { numeric: true });
    result.column_batches = [...result.column_batches].sort((a, b) => {
      const first = batchLabel(a), second = batchLabel(b);
      return byLabel.compare(first, second) || first.length - second.length;
    });
    const selected = pkg();
    const storedSeries = value("schedule-series"), storedQuota = value("quota-existing");
    data = result; loaded = true;
    options("planning-package", "请选择包件", rows("packages"), nameFor, selected);
    show();
    if (editor() === "schedule" && storedSeries && inPackage(direction() + "_series").some(r => r.id === storedSeries)) { set("schedule-series", storedSeries); seriesSelected(); }
    if (editor() === "quota" && storedQuota && rows("quota_schemes").some(r => r.id === storedQuota)) { set("quota-existing", storedQuota); quotaSelected(); }
  }
  function save(id: string, make: () => TransactionPlan) {
    node<HTMLButtonElement>(id).onclick = () => {
      if (!canEdit() || !authority.ready) return;
      local(() => {
        if (id === "quota-publish" && value("quota-quantity")) throw new Error("尚有未加入方案的数量，请加入或清空后发布");
        if (id === "schedule-publish") {
          requireResolvedSplit();
          if (value("schedule-quantity") || value("schedule-date")) throw new Error("尚有未加入计划的安排，请加入或清空后发布");
        }
        const plan = make();
        mark();
        const seriesId = value("schedule-series");
        void act(async () => prepare(plan, async receipt => {
          clear(); await load();
          if (id === "schedule-publish") {
            set("schedule-series", seriesId || receipt.newIds[direction() + "_series"]?.series || "");
            seriesSelected();
          } else if (id === "quota-publish") {
            set("quota-existing", receipt.newIds.quota_schemes?.scheme || ""); quotaSelected();
          }
        }));
      });
    };
  }
  node("planning-view").onchange = () => {
    if (dirty || locked()) return;
    // 尚未取得工作区数据时只切换面板，保留拒读提示并允许合成试算。
    if (loaded) local(show); else show();
  };
  const pick = (action: () => void) => () => { if (!dirty && canEdit()) local(action); };
  node("planning-package").onchange = pick(show);
  node("planning-reset").onclick = () => {
    if (!dirty || locked()) return;
    const read = readSequence;
    confirmDiscard(async () => {
      if (read !== readSequence || !dirty || locked()) return false;
      clear();
      return true;
    }, node("planning-reset"));
  };
  node("batch-edit").onchange = pick(selectBatch);
  node("batch-editor").onkeydown = event => {
    if (!canEdit()) return;
    if (event.key === "Enter" && !event.isComposing && !event.ctrlKey && !event.altKey && !event.metaKey && event.target instanceof document.defaultView!.HTMLInputElement) {
      event.preventDefault();
      node<HTMLButtonElement>("batch-create").click();
    }
  };
  node("quota-existing").onchange = pick(quotaSelected);
  node("source-draft").onchange = pick(selectDraft);
  node("source-material").onchange = () => { if (canEdit()) sourceUnit(); };
  node("source-currency").onchange = () => { if (canEdit()) priceOptions(); };
  node("exception-material").onchange = () => { if (canEdit()) exceptionSources(); };
  node("schedule-series").onchange = pick(seriesSelected);
  node("history-version").onchange = edit(history);
  node("schedule-obligation").onchange = edit(capacity);
  node("schedule-batch").onchange = () => {
    if (!canEdit()) return;
    chosenUse = ""; chosenException = ""; suggestedMaterial = ""; suggestedSource = ""; sourceOptions(value("schedule-obligation"));
  };
  const pickers = new Set(["batch-edit", "quota-existing", "source-draft", "schedule-series", "history-version"]);
  fields.addEventListener("input", event => {
    const target = event.target as HTMLElement;
    if (!canEdit() || target.closest("[data-editor=simulation], #suggestion-batches") || pickers.has(target.id)) return;
    mark();
  });
  node("quota-add").onclick = edit(() => {
    const material = requiredRow(rows("materials"), value("quota-material"), "物料");
    if (quotaLines.some(l => l.material === material.id)) throw new Error("该物料已在方案中");
    quotaLines.push({ material: material.id, quantity: quantity(value("quota-quantity"), true) });
    set("quota-quantity", ""); quotaTable(); mark();
  });
  node("schedule-add").onclick = edit(() => {
    requireResolvedSplit();
    const obl = requiredRow(inPackage("obligations"), value("schedule-obligation"), "确认来源");
    if ((suggestedMaterial && obl.values.material !== suggestedMaterial) || (suggestedSource && obl.id !== suggestedSource)) throw new Error("确认来源与所选建议不一致");
    schedule.push({ obligation: obl.id, quantity: quantity(value("schedule-quantity")), date: value("schedule-date"), batch: value("schedule-batch"),
      use: chosenUse, exception: chosenException, logical: "", draftGroup: "g" + (++nextGroup), share: 1 });
    chosenUse = ""; chosenException = ""; suggestedMaterial = ""; suggestedSource = ""; sourceOptions();
    set("schedule-quantity", ""); set("schedule-batch", ""); set("schedule-date", ""); scheduleTable(); mark();
  });
  save("batch-create", () => value("batch-edit")
    ? editBatch(data, pkg(), value("batch-edit"), value("batch-group"), value("batch-quota"), value("batch-unit"))
    : batchWritePlan(pkg(), value("batch-range"), value("batch-group"), value("batch-quota"), rows("column_batches"), value("batch-unit")));
  save("quota-publish", () => publishQuota(data, value("quota-code"), value("quota-name"), quotaLines));
  save("source-confirm", () => confirmSource(data, pkg(), { material: value("source-material"), draft: value("source-draft"), sourceKey: value("source-code"),
    quantity: value("source-quantity"), currency: value("source-currency"), price: value("source-price"), note: value("source-note") }));
  save("exception-confirm", () => confirmException(data, pkg(), value("exception-batch"), value("exception-material"), value("exception-source"), value("exception-quantity"), value("exception-reason")));
  save("schedule-publish", () => publishSchedule(data, direction(), pkg(), value("schedule-series"), value("schedule-code"), schedule));
  node("sim-run").onclick = () => {
    if (locked() || revokedDraft || editor() !== "simulation") return;
    node("sim-result").textContent = "";
    local(() => {
      const r = simulatePlanning(value("sim-direction") as PlanKind, value("sim-confirmed"), value("sim-plan"), value("sim-accepted"), value("sim-executed"), value("sim-old-date"), value("sim-new-date"), value("sim-action"));
      node("sim-result").textContent = "已执行 " + r.executedQuantity + " · 有效承接余量 " + r.openCommittedQuantity + " · 本计划未承接 " + r.activeUnacceptedQuantity
        + " · 全局未安排 " + r.availableQuantity + "。排期：" + r.schedule[0].parts.map(p => p.planDate + " × " + p.quantity).join("，");
    });
  };
  show();
  function locate(entity: string | null, id: string | null, packageId: string | null, verifyCase?: (rows?: PlanningRows) => void) {
    verifyCase?.(loaded && !dirty ? data : undefined);
    if (!loaded || dirty) return;
    const record = entity && id ? rows(entity).find(row => row.id === id) : undefined;
    const family = entity?.startsWith("invoice_") ? "invoice" : "delivery";
    const version = entity === family + "_plan_versions" ? record :
      rows(family + "_plan_versions").find(row => row.id === record?.values.plan_version);
    const series = entity === family + "_series" ? record :
      rows(family + "_series").find(row => row.id === (record?.values.series ?? version?.values.series));
    const batch = entity === "batch_quota_uses" ? rows("column_batches").find(row => row.id === record?.values.batch) : undefined;
    const owner = record?.values.package ?? batch?.values.package ?? series?.values.package ?? packageId;
    if (typeof owner === "string") set("planning-package", owner);
    const views: Record<string,string> = { obligations: "source", package_materials: "source", column_batches: "batch",
      batch_quota_uses: "batch", quota_items: "quota", quota_schemes: "quota", obligation_exceptions: "exception" };
    set("planning-view", views[entity ?? ""] ?? family);
    show();
    if (!record || !id) return;
    if (entity === "column_batches" || entity === "batch_quota_uses") { set("batch-edit", String(record.values.batch ?? id)); selectBatch(); }
    if (entity === "quota_items" || entity === "quota_schemes") { set("quota-existing", String(record.values.scheme ?? id)); quotaSelected(); }
    if (entity === "obligations") { sourceMaterial.setValue(String(record.values.material)); sourceUnit(); }
    if (entity === "package_materials") { set("source-draft", id); selectDraft(); }
    if (entity === "obligation_exceptions") {
      set("exception-batch", String(record.values.column_batch)); set("exception-material", String(record.values.material)); exceptionSources();
      set("exception-source", String(record.values.obligation ?? ""));
    }
    if (entity?.startsWith(family + "_") && series) {
      set("schedule-series", series.id);
      seriesSelected();
      // 历史来源只定位只读版本，安排编辑器仍从当前生效版本出发。
      if (version && version.id !== value("history-version")) {
        set("history-version", version.id);
        history();
      }
    }
  }
  return { load, locate, revoke, clear, availability(value: boolean) { busy = value; availability(); } };
}
