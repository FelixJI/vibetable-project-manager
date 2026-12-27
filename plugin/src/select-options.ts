export type Choice = readonly [id: string, label: string];

/** 按业务标识延续选择。没有指定 selected 时保留所有仍有效的选项，包括多选。 */
export function setOptions(select: HTMLSelectElement, choices: readonly Choice[], placeholder?: string, selected?: string): void {
  const entries: readonly Choice[] = placeholder ? [["", placeholder], ...choices] : choices;
  const current = select.options;
  const same = entries.length === current.length && entries.every(([id, label], index) => {
    const item = current[index]!;
    return item.value === id && item.textContent === label;
  });
  if (!same) {
    const kept = selected === undefined ? new Set([...select.selectedOptions].map(item => item.value)) : null;
    const fragment = select.ownerDocument.createDocumentFragment();
    for (const [id, label] of entries) {
      const option = select.ownerDocument.createElement("option");
      option.value = id;
      option.textContent = label;
      if (kept?.has(id)) option.selected = true;
      fragment.append(option);
    }
    select.replaceChildren(fragment);
  }
  if (selected !== undefined && select.value !== selected) {
    select.value = selected;
    if (select.selectedIndex < 0 && placeholder) select.value = "";
  }
}
