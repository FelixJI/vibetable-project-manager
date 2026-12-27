/** 只限制一次渲染的行数。统计、排序、来源核对和业务计算始终使用全部数据。 */
export function pageRows<T>(
  bar: HTMLElement, label: string, rows: readonly T[],
  render: (visible: readonly T[], offset: number) => void,
  afterTurn?: () => void, { size = 150, initialIndex = 0 } = {},
): void {
  bar.replaceChildren();
  bar.hidden = rows.length <= size;
  if (bar.hidden) { render(rows, 0); return; }

  const doc = bar.ownerDocument;
  const range = doc.createElement("span");
  range.setAttribute("role", "status");
  const button = (name: string, step: number) => {
    const control = doc.createElement("button");
    control.type = "button";
    control.textContent = name;
    control.setAttribute("aria-label", label + "，" + name);
    control.onclick = () => {
      // 被新快照或撤权替换的分页条不能再调回旧行。
      if (!bar.isConnected || !bar.contains(control) || control.disabled) return;
      show(offset + step);
      afterTurn?.();
      if (control.disabled) (step < 0 ? next : previous).focus();
    };
    return control;
  };
  let offset = 0;
  const previous = button("上一页", -size), next = button("下一页", size);
  bar.append(range, previous, next);
  function show(start: number): void {
    offset = start;
    const end = Math.min(offset + size, rows.length);
    range.textContent = `${offset + 1}–${end} / ${rows.length} 条`;
    previous.disabled = start === 0;
    next.disabled = end === rows.length;
    render(rows.slice(offset, end), offset);
  }
  show(initialIndex >= 0 && initialIndex < rows.length ? Math.floor(initialIndex / size) * size : 0);
}
