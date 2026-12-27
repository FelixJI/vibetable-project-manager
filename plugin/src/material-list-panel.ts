import type { TransactionPreview } from "@vibetable/plugin-sdk";
import type { AuthorityRow } from "./authority.ts";
import {
  checkMaterialList, isMaterialListPlan, materialColumns, materialListPlan, materialPlanRows, type MaterialLine,
} from "./material-list.ts";

function renderTable(region: HTMLElement, rows: readonly MaterialLine[]): void {
  region.replaceChildren();
  if (!rows.length) return;
  const table = document.createElement("table");
  table.className = "material-grid";
  const header = table.createTHead().insertRow();
  for (const title of ["原行", ...materialColumns.map(([,label]) => label)]) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = title;
    header.append(th);
  }
  const body = table.createTBody();
  for (const {line, values} of rows) {
    const tr = body.insertRow();
    tr.insertCell().textContent = String(line);
    for (const [key] of materialColumns) {
      const cell = tr.insertCell();
      const value = values[key];
      const literal = value === "未填写" || value?.startsWith("“") && value.endsWith("”（原文）");
      cell.textContent = key === "spec" && literal ? `“${value}”（原文）` : value ?? "未填写";
      if (values[key] === null) cell.className = "muted";
    }
  }
  region.append(table);
  region.scrollTop = 0;
}

export function materialListEditor(panel: HTMLElement, dirty: (value: boolean) => void) {
  panel.innerHTML = `
    <label for="material-list-input">粘贴四列物料（仅新增）</label>
    <p id="material-list-hint" class="muted">按物料编号、物料名称、规格图号、计量单位的顺序粘贴，用制表符分列。规格可空，保留第 3 列。首个非空行与以上四个列名完全一致时，按表头处理。</p>
    <textarea id="material-list-input" rows="6" wrap="off" autocomplete="off" spellcheck="false" aria-describedby="material-list-hint material-list-summary" placeholder="每行一件物料，按原文核对，不计算公式"></textarea>
    <div class="fields"><button type="button" id="material-list-check" class="primary">核对清单</button>
      <p id="material-list-summary" role="status" tabindex="-1"></p>
      <button type="button" id="material-list-save" disabled>预览整批新增</button></div>
    <ul id="material-list-issues" aria-label="待修改行，选择可定位原文" hidden></ul>
    <div id="material-list-table" class="table-scroll" tabindex="0" role="region" aria-label="物料清单核对明细"></div>`;
  const input = panel.querySelector("textarea")!;
  const check = panel.querySelector<HTMLButtonElement>("#material-list-check")!;
  const save = panel.querySelector<HTMLButtonElement>("#material-list-save")!;
  const summary = panel.querySelector<HTMLElement>("#material-list-summary")!;
  const issues = panel.querySelector<HTMLElement>("#material-list-issues")!;
  const table = panel.querySelector<HTMLElement>("#material-list-table")!;
  let reviewed: {text:string; plan:ReturnType<typeof materialListPlan>} | undefined;
  function invalidate(reason = "") {
    reviewed = undefined;
    save.disabled = true;
    check.classList.add("primary");
    save.classList.remove("primary");
    summary.textContent = reason;
    input.removeAttribute("aria-invalid");
    issues.replaceChildren();
    issues.hidden = true;
    table.replaceChildren();
  }
  input.oninput = () => {
    if (panel.hidden || input.disabled) return;
    invalidate("请核对当前原文。");
    dirty(input.value !== "");
  };
  function review(existing: readonly AuthorityRow[]) {
    const text = input.value;
    const result = checkMaterialList(text, existing);
    const problems = new Map<number, string[]>();
    for (const {line, message} of result.issues) {
      const group = problems.get(line) ?? [];
      group.push(message);
      problems.set(line, group);
    }
    const passed = result.rows.filter(row => !problems.has(row.line)).length;
    const heading = result.headerLine ? `第 ${result.headerLine} 行为表头` : "无表头";
    const counts = `${heading} · 空行 ${result.blankLines} · ${passed} 行通过 · ${problems.size} 行待修改`;
    summary.textContent = result.problem || counts + (problems.size ? "。选择下方问题可定位原文。" : "");
    if (result.problem || problems.size) {
      input.setAttribute("aria-invalid", "true");
      issues.hidden = !problems.size;
      for (const [line, reasons] of problems) {
        const item = document.createElement("li"), target = document.createElement("button");
        target.type = "button";
        target.textContent = `第 ${line} 行 · ${reasons.join("，")}`;
        target.onclick = () => {
          if (input.disabled || input.value !== text) return;
          // textarea.value 已把 CRLF 规范成单个换行，按其 UTF-16 偏移选中原行。
          let start = 0;
          for (let i = 1; i < line; i++) start = text.indexOf("\n", start) + 1;
          const next = text.indexOf("\n", start);
          input.focus();
          input.setSelectionRange(start, next < 0 ? text.length : next);
        };
        item.append(target);
        issues.append(item);
      }
      return;
    }
    reviewed = {text, plan:materialListPlan(result)};
    check.classList.remove("primary");
    save.classList.add("primary");
    renderTable(table, result.rows);
  }
  return {
    input, check, save, summary, invalidate, review,
    get active() { return !panel.hidden; },
    open(text = "") { panel.hidden = false; input.value = text; invalidate(); },
    close() { panel.hidden = true; input.value = ""; invalidate(); },
    availability(editable: boolean, writable: boolean) {
      input.disabled = check.disabled = !!panel.hidden || !editable;
      save.disabled = check.disabled || !writable || !reviewed || reviewed.text !== input.value;
      for (const button of issues.querySelectorAll("button")) button.disabled = check.disabled;
    },
    plan() {
      if (!reviewed || reviewed.text !== input.value) throw new Error("请重新核对清单。");
      return reviewed.plan;
    },
  };
}

/** 设置只从本次已核实的宿主计划取值，刷新期间先撤下旧明细。 */
export function pendingMaterialList(panel: HTMLElement) {
  let shown: TransactionPreview | null = null;
  return (preview: TransactionPreview | null) => {
    if (preview === shown) return;
    shown = preview;
    panel.replaceChildren();
    panel.hidden = !preview || !isMaterialListPlan(preview.plan);
    if (!preview || panel.hidden) return;
    const title = document.createElement("h4"), region = document.createElement("div");
    title.textContent = `物料清单 · 待新增 ${preview.plan.operations.length} 条`;
    region.className = "table-scroll";
    region.tabIndex = 0;
    region.setAttribute("role", "region");
    region.setAttribute("aria-label", "本次保存将新增的物料明细");
    renderTable(region, materialPlanRows(preview.plan));
    panel.append(title, region);
  };
}
