import { T06_EVIDENCE_TITLE } from "./reports/budget-evidence.ts";
import { displayMetadata, type ReportCell, type ReportDataset, type ReportRow, type ReportSection } from "./reports/dataset.ts";

export const cellText = (cell: ReportCell) => cell === null ? "—" : typeof cell === "string" ? cell : cell.number;

export function tableFor(columns: readonly string[], doc: Document): HTMLTableElement {
  const table = doc.createElement("table");
  table.className = "terms-table report-table";
  const tr = table.createTHead().insertRow();
  for (const column of columns) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = column;
    tr.append(th);
  }
  return table;
}

export function addCells(tr: HTMLTableRowElement, cells: readonly ReportCell[]): void {
  for (const cell of cells) {
    const td = tr.insertCell();
    td.textContent = cellText(cell);
    if (cell !== null && typeof cell !== "string") td.dataset.number = "";
  }
}

/** 原报表与签发核对共用单元格、合计和来源展示。 */
export function renderReportContent(content: HTMLElement, data: ReportDataset, deferred = false): void {
  const doc = content.ownerDocument;
  const metadata = doc.createElement("div");
  metadata.className = "detail";
  const list = doc.createElement("dl");
  for (const [key, raw] of data.metadata.map(displayMetadata)) {
    const name = doc.createElement("dt"), value = doc.createElement("dd");
    name.textContent = key;
    value.textContent = raw;
    list.append(name, value);
  }
  metadata.append(list);
  content.append(metadata);
  if (data.issues.length) {
    const issues = doc.createElement("ul");
    issues.className = "notice-panel";
    for (const issue of data.issues) {
      const item = doc.createElement("li");
      item.textContent = issue;
      issues.append(item);
    }
    content.append(issues);
  }
  for (const section of data.sections) {
    if (deferred) {
      disclose(content, section.title + "（" + section.rows.length + " 行明细）", body => renderSection(body, section, true));
    } else renderSection(content, section, false);
  }
  for (const text of [...data.notes, ...(data.signatures.length ? [data.signatures.map(role => role + " __________").join("　")] : [])]) {
    const note = doc.createElement("p");
    note.textContent = text;
    content.append(note);
  }
}

export function disclose(parent: HTMLElement, label: string, render: (body: HTMLElement) => void): void {
  const doc = parent.ownerDocument;
  const details = doc.createElement("details");
  const summary = doc.createElement("summary");
  summary.textContent = label;
  details.append(summary);
  details.addEventListener("toggle", () => {
    if (!details.open || !details.isConnected || details.childElementCount !== 1) return;
    const body = doc.createElement("div");
    render(body);
    details.append(body);
  });
  parent.append(details);
}

function pageControls(parent: HTMLElement, total: number, size: number, draw: (start: number, end: number) => void): void {
  const doc = parent.ownerDocument;
  const controls = doc.createElement("div");
  controls.className = "fields report-review-pages";
  const previous = doc.createElement("button"), next = doc.createElement("button");
  previous.type = next.type = "button";
  previous.textContent = "上一页";
  next.textContent = "下一页";
  const position = doc.createElement("span");
  position.setAttribute("role", "status");
  let start = 0;
  const render = () => {
    const end = Math.min(start + size, total);
    previous.disabled = start === 0;
    next.disabled = end === total;
    position.textContent = "第 " + (start + 1) + "–" + end + " 行 / 共 " + total + " 行";
    draw(start, end);
  };
  previous.onclick = () => { start -= size; render(); if (previous.disabled) next.focus(); };
  next.onclick = () => { start += size; render(); if (next.disabled) previous.focus(); };
  controls.append(previous, next, position);
  parent.append(controls);
  render();
}

function renderSection(content: HTMLElement, section: ReportSection, deferred: boolean): void {
  const doc = content.ownerDocument;
  const container = doc.createElement("div");
  container.className = "table-scroll";
  container.tabIndex = 0;
  container.setAttribute("role", "region");
  container.setAttribute("aria-label", section.title);
  const table = tableFor([...section.columns, "来源"], doc);
  table.createCaption().textContent = section.title;
  const append = (body: HTMLTableSectionElement, rows: readonly ReportRow[]) => {
    for (const row of rows) {
      const line = body.insertRow();
      addCells(line, row.cells);
      if (section.title === T06_EVIDENCE_TITLE) {
        for (const cell of Array.from(line.cells)) if (!("number" in cell.dataset)) cell.style.whiteSpace = "pre-wrap";
      }
      const origin = line.insertCell();
      if (row.sources.length === 0) continue;
      const label = "查看来源（" + row.sources.length + "）";
      const renderSources = (target: HTMLElement) => {
        const items = doc.createElement("ul");
        const draw = (start: number, end: number) => {
          items.replaceChildren();
          for (const source of row.sources.slice(start, end)) {
            const item = doc.createElement("li");
            item.textContent = source.entity + " / " + source.id + " · " + source.digest;
            items.append(item);
          }
        };
        if (deferred && row.sources.length > 50) pageControls(target, row.sources.length, 50, draw);
        else draw(0, row.sources.length);
        target.append(items);
      };
      if (deferred) disclose(origin, label, renderSources);
      else {
        const details = doc.createElement("details");
        const summary = doc.createElement("summary");
        summary.textContent = label;
        details.append(summary);
        renderSources(details);
        origin.append(details);
      }
    }
  };
  const body = table.createTBody();
  if (deferred && section.rows.length > 50) pageControls(content, section.rows.length, 50, (start, end) => {
    body.replaceChildren();
    append(body, section.rows.slice(start, end));
  });
  else append(body, section.rows);
  if (section.totals?.length) append(table.createTFoot(), section.totals);
  container.append(table);
  content.append(container);
}
