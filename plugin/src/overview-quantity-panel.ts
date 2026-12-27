import type { InvoiceRows } from "./invoice-writes.ts";
import { buildQuantityComparison, type QuantityComparison, type QuantityPart } from "./overview-quantity.ts";
import { pageRows } from "./page-rows.ts";

const summaryColumns = ["项目 / 合同 / 包件", "物料", "单位", "币种", "正常净交付", "实票净数量", "交付减实票", "方向", "待核对原因", "操作"];
const lineColumns = ["业务", "单号 / 日期", "原行 / 行 ID", "原行数量", "整行效果", "来源或分配 ID", "本份数量效果", "计入情况", "操作"];
function table(id: string, title: string, columns: string[]) {
  return '<div class="table-scroll" tabindex="0" role="region" aria-label="' + title + '"><table class="report-table"><caption class="sr-only">' +
    title + '</caption><thead><tr>' + columns.map(name => '<th scope="col">' + name + '</th>').join("") +
    '</tr></thead><tbody id="ov-quantity-' + id + '"></tbody></table></div>';
}

export const QUANTITY_TEMPLATE = `
<details id="ov-quantity" class="detail">
  <summary>交付与实票数量核对（截至日累计）</summary>
  <p class="muted">正常交付扣除销售退回，实票按蓝红票数量效果计算。差数为交付减实票，不代表应开票或欠款。期间开始日不截断累计。</p>
  <label>查物料或单号<input id="ov-quantity-search" type="search" autocomplete="off" placeholder="物料编码、规格、单号或行 ID" aria-controls="ov-quantity-rows"></label>
  <p id="ov-quantity-state" class="muted" role="status" tabindex="-1"></p>
  <div id="ov-quantity-pages" class="page-bar" hidden></div>
  ${table("rows", "交付与实票数量核对", summaryColumns)}
  <section id="ov-quantity-detail" aria-labelledby="ov-quantity-title" hidden>
    <div class="section-heading"><h4 id="ov-quantity-title" tabindex="-1"></h4><button type="button" id="ov-quantity-back">返回核对表</button></div>
    <p class="muted">原行数量与整行效果供核对，拆分后只按本份数量效果计一次。两侧各列来源，不推定逐行配对。</p>
    <div id="ov-quantity-line-pages" class="page-bar" hidden></div>
    ${table("lines", "交付与实票来源明细", lineColumns)}
  </section>
</details>`;

export interface QuantityView {
  rows: InvoiceRows;
  selection: Parameters<typeof buildQuantityComparison>[1];
  notice: string;
  trace: (line: QuantityPart) => void;
  open: (line: QuantityPart, button: HTMLButtonElement) => void;
}

export function startQuantityPanel(root: HTMLDetailsElement) {
  const doc = root.ownerDocument;
  const get = (name: string) => root.querySelector<HTMLElement>("#ov-quantity-" + name)!;
  const search = get("search") as HTMLInputElement, state = get("state");
  const rows = get("rows"), pages = get("pages"), lines = get("lines"), linePages = get("line-pages");
  const detail = get("detail"), title = get("title");
  let source: QuantityView | undefined, data: QuantityComparison[] | undefined;
  let key = "", chosen = "", page = 0, linePage = 0, blocked = "", busy = false, lastOrigin = "";
  const origin = (item: QuantityComparison, part: QuantityPart) =>
    JSON.stringify([item.key, part.side, part.documentId, part.lineId, part.shareId]);
  const available = (button: HTMLButtonElement) =>
    !!source && !busy && root.open && root.isConnected && !button.closest("[hidden]") && root.contains(button);
  const query = () => search.value.trim().toLocaleLowerCase();
  const matches = (line: QuantityPart, needle: string) => [line.number, line.lineId, line.documentId, line.shareId]
    .some(value => value?.toLocaleLowerCase().includes(needle));
  function cell(tr: HTMLTableRowElement, text: string | null, name?: string) {
    const td = tr.insertCell();
    td.textContent = text ?? "未知";
    td.dataset.label = (tr.dataset.side ? lineColumns : summaryColumns)[td.cellIndex];
    if (name) td.dataset.quantity = name;
    return td;
  }
  function action(label: string, description: string, run: (control: HTMLButtonElement) => void) {
    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-label", label + " · " + description);
    button.onclick = () => { if (available(button)) run(button); };
    return button;
  }
  function resetDetail() {
    title.textContent = "";
    detail.hidden = true;
    lines.replaceChildren(); linePages.replaceChildren(); linePages.hidden = true;
  }
  function showDetail(item: QuantityComparison) {
    detail.hidden = false;
    title.textContent = [item.material, item.unit, item.currency, item.condition, item.scope].filter(Boolean).join(" · ");
    // 原单返回时，新增或删除其他行可能改变页码，先按业务行和分配身份找回原入口。
    const position = lastOrigin ? item.lines.findIndex(part => origin(item, part) === lastOrigin) : -1;
    lastOrigin = "";
    pageRows(linePages, "核对来源", item.lines, (parts, offset) => {
      linePage = offset;
      lines.replaceChildren(...parts.map(part => {
        const tr = doc.createElement("tr");
        tr.dataset.side = part.side;
        if (part.lineId) tr.dataset.id = part.lineId;
        cell(tr, part.kind);
        cell(tr, (part.number || "缺单号") + " · " + (part.date ?? "日期待核对") + " · " + part.documentId);
        cell(tr, part.lineId ? "第 " + part.order + " 行 · " + part.lineId : part.side === "invoice" ? "票面行缺失" : "交付行缺失");
        cell(tr, part.original === null ? null : part.original + " " + (part.unit ?? "单位未注明")); cell(tr, part.effect);
        cell(tr, part.shareId ?? "无分配");
        cell(tr, part.quantity);
        cell(tr, part.reason ? "未计入 · " + part.reason : "已计入");
        const actions = cell(tr, "");
        const label = part.kind + " " + part.number + " · " + (part.lineId || part.documentId) + (part.shareId ? " · " + part.shareId : "");
        if (part.number) {
          const open = action("打开原单", label, button => {
            lastOrigin = origin(item, part);
            source!.open(part, button);
          });
          open.dataset.documentEntity = part.side === "delivery" ? "delivery_documents" : "actual_invoices";
          open.dataset.documentId = part.documentId;
          open.dataset.quantityOrigin = origin(item, part);
          actions.append(open);
        }
        const trace = action("查看来源", label, () => source!.trace(part));
        trace.dataset.ovAction = "source";
        actions.append(trace);
        return tr;
      }));
      lines.closest(".table-scroll")!.scrollTop = 0;
    }, undefined, { initialIndex: position >= 0 ? position : linePage });
  }
  function render() {
    if (!source || !root.open) return;
    const { selection, rows: snapshot, notice } = source;
    const needle = query();
    data ??= buildQuantityComparison(snapshot, selection);
    const list = needle ? data.filter(row => row.material.toLocaleLowerCase().includes(needle) || row.lines.some(line => matches(line, needle))) : data;
    state.textContent = notice + "截至 " + selection.asOf + "，当前范围 " + data.length + " 组，显示 " + list.length +
      " 组。搜索只筛核对组。待核对行显示已知小计，未知部分不参与相减。";
    const selected = list.findIndex(row => row.key === chosen);
    if (selected < 0) { chosen = ""; resetDetail(); }
    pageRows(pages, "交付与实票数量核对", list, (visible, offset) => {
      page = offset;
      rows.replaceChildren(...visible.map(item => {
        const tr = doc.createElement("tr");
        tr.dataset.package = item.packageId ?? "";
        tr.dataset.material = item.materialId ?? "";
        cell(tr, item.scope);
        cell(tr, [item.material, item.condition].filter(Boolean).join(" · "));
        cell(tr, item.unit, "unit"); cell(tr, item.currency, "currency");
        cell(tr, item.delivery, "delivery"); cell(tr, item.invoice, "invoice"); cell(tr, item.difference, "difference");
        cell(tr, item.direction, "direction");
        cell(tr, item.reasons.length > 3 ? item.reasons.slice(0, 3).join("。") + "。其余原因见明细" : item.reasons.join("。") || "—");
        const actions = cell(tr, "");
        if (!item.lines.length) actions.textContent = item.reasons.length ? "请核对单列来源" : "截至日无实际记录";
        else {
          const control = action("核对明细", item.material + " · " + item.scope, () => {
            chosen = item.key;
            linePage = needle ? Math.max(0, item.lines.findIndex(line => matches(line, needle))) : 0;
            showDetail(item); title.focus();
          });
          control.setAttribute("aria-controls", detail.id);
          control.dataset.group = item.key;
          actions.append(control);
        }
        return tr;
      }));
      rows.closest(".table-scroll")!.scrollTop = 0;
    }, () => { chosen = ""; resetDetail(); }, { initialIndex: selected >= 0 ? selected : page });
    if (selected >= 0) showDetail(list[selected]);
  }
  get("back").onclick = () => {
    const target = Array.from(rows.querySelectorAll("button")).find(button => button.dataset.group === chosen);
    chosen = ""; resetDetail(); (target ?? search).focus();
  };
  root.addEventListener("toggle", () => { if (root.open) render(); });
  search.addEventListener("input", () => { chosen = ""; page = 0; render(); });

  return (next: QuantityView | undefined, problem: string, working: boolean, retain = false) => {
    busy = working;
    search.disabled = busy || !next;
    rows.inert = lines.inert = pages.inert = linePages.inert = busy;
    const nextKey = JSON.stringify(next?.selection ?? null);
    const reread = next?.rows !== source?.rows && (!source || !next ||
      Object.keys(source.rows).length !== Object.keys(next.rows).length ||
      Object.entries(source.rows).some(([table, old]) => next.rows[table] !== old));
    const changed = reread || nextKey !== key || next?.notice !== source?.notice || blocked !== problem;
    source = next;
    if (!changed) return;
    if (next && key !== nextKey) { chosen = ""; page = 0; }
    if (next || !retain) key = nextKey;
    blocked = problem; data = undefined;
    rows.replaceChildren(); pages.replaceChildren(); pages.hidden = true; resetDetail();
    state.textContent = problem;
    if (!next && !retain) { chosen = ""; lastOrigin = ""; page = 0; }
    render();
  };
}
