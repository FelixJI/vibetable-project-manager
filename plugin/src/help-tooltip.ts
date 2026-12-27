/** 单个悬浮说明服务静态控件和动态表格。只接受文本，不改变控件原有的提示/错误关联。 */
export function installHelp(doc: Document): () => void {
  const win = doc.defaultView!;
  const tip = doc.createElement("div");
  tip.id = "control-help";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  doc.body.append(tip);
  const events = new win.AbortController();
  const { signal } = events;
  let owner: HTMLElement | null = null;
  let timer: number | undefined;
  let mouseDown = false;
  const trigger = (node: EventTarget | null) => node instanceof win.Element
    ? node.closest<HTMLElement>("[data-help]") : null;
  const cancel = () => { win.clearTimeout(timer); timer = undefined; };
  const observer = new win.MutationObserver(() => {
    if (owner && (!owner.isConnected || owner.closest("[hidden], [inert]") || owner.dataset.help !== tip.textContent)) hide();
  });

  function hide(): void {
    cancel();
    if (!owner) return;
    observer.disconnect();
    const ids = (owner.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(id => id && id !== tip.id);
    if (ids.length) owner.setAttribute("aria-describedby", ids.join(" "));
    else owner.removeAttribute("aria-describedby");
    owner = null;
    tip.hidden = true;
    tip.textContent = "";
  }
  function show(control: HTMLElement): void {
    hide();
    if (!control.isConnected || control.closest("[hidden], [inert]") || !control.dataset.help) return;
    owner = control;
    tip.textContent = control.dataset.help;
    control.setAttribute("aria-describedby", [control.getAttribute("aria-describedby"), tip.id].filter(Boolean).join(" "));
    tip.hidden = false;
    const anchor = control.getBoundingClientRect();
    const { width, height } = tip.getBoundingClientRect();
    const clamp = (value: number, max: number) => Math.max(8, Math.min(value, max - 8));
    const above = win.innerHeight - anchor.bottom < height + 14 && anchor.top > win.innerHeight - anchor.bottom;
    tip.style.left = clamp(anchor.left + (anchor.width - width) / 2, win.innerWidth - width) + "px";
    tip.style.top = clamp(above ? anchor.top - height - 6 : anchor.bottom + 6, win.innerHeight - height) + "px";
    // 只在展示期间观察，翻页、切换面板和异步替换记录时清理已失效的说明。
    observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "inert", "data-help"] });
  }
  doc.addEventListener("pointerover", event => {
    if (event.pointerType === "touch") return;
    if (event.target === tip) { cancel(); return; }
    const next = trigger(event.target);
    if (!next || next === trigger(event.relatedTarget)) return;
    cancel();
    if (next !== owner) timer = win.setTimeout(() => show(next), 350);
  }, { signal });
  doc.addEventListener("pointerout", event => {
    const from = trigger(event.target);
    if (!from && event.target !== tip) return;
    if (event.relatedTarget === tip || (from && from === trigger(event.relatedTarget))) return;
    cancel();
    if (owner && doc.activeElement !== owner) timer = win.setTimeout(hide, 160);
  }, { signal });
  doc.addEventListener("focusin", event => {
    const next = trigger(event.target);
    if (next && !mouseDown) show(next);
    else hide();
  }, { signal });
  doc.addEventListener("focusout", event => { if (event.target === owner) hide(); }, { signal });
  doc.addEventListener("pointerdown", event => {
    mouseDown = true;
    const next = trigger(event.target);
    if (event.target !== tip && !(next === owner && next?.hasAttribute("data-help-button"))) hide();
  }, { signal, capture: true });
  doc.addEventListener("click", event => {
    const next = trigger(event.target);
    if (!next?.hasAttribute("data-help-button")) return;
    if (owner === next && event.detail > 0) hide();
    else show(next);
  }, { signal });
  for (const name of ["pointerup", "pointercancel"] as const)
    doc.addEventListener(name, () => { mouseDown = false; }, { signal, capture: true });
  doc.addEventListener("keydown", event => {
    mouseDown = false;
    if (event.key === "Escape" && owner) {
      event.preventDefault();
      event.stopPropagation();
      hide();
    } else if (!["Tab", "Control", "Shift", "Alt", "Meta"].includes(event.key)) hide();
  }, { signal, capture: true });
  doc.addEventListener("input", hide, { signal });
  doc.addEventListener("scroll", event => { if (event.target !== tip) hide(); }, { signal, capture: true });
  win.addEventListener("resize", hide, { signal });
  win.addEventListener("blur", () => { mouseDown = false; hide(); }, { signal });
  return () => { events.abort(); hide(); tip.remove(); };
}
