import type { AuthorityRow } from "./authority.ts";
import { setOptions, type Choice } from "./select-options.ts";

export function describeMaterial(row: AuthorityRow) {
  const code = String(row.values.code ?? "");
  const name = String(row.values.name ?? "");
  const spec = String(row.values.spec ?? "");
  const unit = String(row.values.unit ?? "");
  // 原生选项会折叠连续空白。仅转义显示值，筛选和提交仍使用原始编号与记录标识。
  const displayCode = /␠|\s{2,}/u.test(code)
    ? code.replace(/[\\␠]/gu, char => "\\" + char).replace(/\s{2,}/gu, spaces => "␠".repeat(spaces.length))
    : code;
  return {
    label: [displayCode || "无编号", name || "无名称", spec || "无规格", unit || "无单位"].join(" · "),
    searchText: [code, name, spec].join("\n").toLowerCase(),
  };
}

export function bindSearchInput(input: HTMLInputElement, filter: () => void): void {
  let composing = false;
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; filter(); });
  input.addEventListener("input", event => {
    event.stopPropagation();
    if (!composing && !(event as InputEvent).isComposing) filter();
  });
  input.addEventListener("change", event => event.stopPropagation());
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter") return;
    event.stopPropagation();
    if (!composing && !event.isComposing) event.preventDefault();
  });
}

export function materialPicker(select: HTMLSelectElement, placeholder: string) {
  const document = select.ownerDocument;
  const label = select.closest("label")!;
  const wrapper = document.createElement("div");
  wrapper.className = "material-picker";
  const query = document.createElement("div");
  query.className = "material-query";
  const search = document.createElement("input");
  search.type = "search";
  search.id = select.id + "-search";
  search.autocomplete = "off";
  search.placeholder = "编号、名称或规格图号";
  search.setAttribute("aria-label", `筛选${label.textContent}`);
  search.setAttribute("aria-controls", select.id);
  const clear = document.createElement("button");
  clear.type = "button";
  clear.id = select.id + "-clear";
  clear.textContent = "清除";
  clear.setAttribute("aria-label", "清除物料筛选");
  const status = document.createElement("p");
  status.id = select.id + "-matches";
  status.className = "muted material-matches";
  status.setAttribute("role", "status");
  label.before(wrapper);
  query.append(search, clear);
  wrapper.append(query, label, status);
  select.setAttribute("aria-describedby", status.id);
  let candidates: { id: string; label: string; searchText: string }[] = [];

  function render(selected = select.value): void {
    const term = search.value.trim().toLowerCase();
    const matches = term ? candidates.filter(item => item.searchText.includes(term)) : candidates;
    const current = selected ? candidates.find(item => item.id === selected) : undefined;
    const outside = !!current && !!term && !current.searchText.includes(term);
    const choices: Choice[] = matches.map(item => [item.id, item.label]);
    if (outside) choices.unshift([current.id, current.label]);
    setOptions(select, choices, placeholder, selected);
    const count = !term ? "" : matches.length ? `匹配 ${matches.length} 条物料` : "没有匹配的物料";
    status.textContent = outside ? count + "。当前所选物料不匹配筛选。" : count;
    status.hidden = !status.textContent;
    clear.disabled = search.disabled || !search.value;
  }

  bindSearchInput(search, () => { if (!search.matches(":disabled")) render(); });
  clear.onclick = () => {
    if (clear.matches(":disabled")) return;
    search.value = "";
    render();
    search.focus();
  };
  select.addEventListener("change", () => render());
  render();

  return {
    setRows(rows: readonly AuthorityRow[], selected = select.value) {
      candidates = rows.map(row => ({ id: row.id, ...describeMaterial(row) }));
      render(selected);
    },
    setValue: render,
    reset() {
      search.value = "";
      render("");
    },
    disable(disabled: boolean) {
      search.disabled = disabled;
      clear.disabled = disabled || !search.value;
    },
  };
}
