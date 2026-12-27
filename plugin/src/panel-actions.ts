import type { TransactionApplied, TransactionPlan } from "@vibetable/plugin-sdk";

export type Section = "dashboard" | "overview" | "projects" | "planning" | "delivery" | "invoicing" | "reports" | "settings";

/** 宿主管理器为各业务面板提供的操作边界。只有确认应用后的回调可以请求切换页面。 */
export type Act = (action: () => Promise<void>) => Promise<boolean>;
export type Prepare<Destination extends void | "invoicing" = void> = (
  plan: TransactionPlan, after: (result: TransactionApplied) => Promise<Destination>,
) => Promise<void>;
export interface ConfirmNotice {
  readonly label: string;
  readonly text: string;
  readonly confirm: string;
  readonly cancel: string;
}
/** 工作区在确认中不可聚焦。业务动作可指定成功后要接着操作的控件。 */
export type FocusAfterConfirm = (target: HTMLElement) => void;
export type ConfirmDiscard = (action: (focusAfter?: FocusAfterConfirm) => Promise<boolean>, origin: HTMLElement | null, notice?: ConfirmNotice) => void;

/** 表单同时含宿主回填和手输值。撤权时只让仍是用户输入的字段留在原控件中。 */
export function draftInputs(panel: HTMLElement) {
  let edits = new WeakMap<HTMLInputElement | HTMLSelectElement, string>();
  // 固定选项可能随表单保留到下一单。即使前后值相同，也以最后一次赋值的来源为准。
  const choices = new Map<HTMLSelectElement, string>();
  function remember(event: Event) {
    const input = event.target as HTMLInputElement | HTMLSelectElement;
    if (input.tagName === "SELECT") choices.delete(input as HTMLSelectElement);
    else if (input.tagName !== "INPUT" || event.type !== "input") return;
    edits.set(input, input.value);
  }
  panel.addEventListener("input", remember);
  panel.addEventListener("change", remember);
  return {
    reset() { edits = new WeakMap(); },
    entered(input: HTMLInputElement | HTMLSelectElement) { return edits.get(input); },
    // 共用输入框切行时，显示值可以是格式化金额，手填原文只取本行记录。
    prefillText(target: string | HTMLInputElement, value: string, entered?: ReadonlyMap<string, string>) {
      const input = typeof target === "string" ? panel.querySelector<HTMLInputElement>("#" + target)! : target;
      input.value = value;
      const raw = entered?.get(input.id);
      if (raw === undefined) edits.delete(input);
      else edits.set(input, raw);
    },
    prefillChoice(id: string, value: string, fallback = "", entered?: ReadonlyMap<string, string>) {
      const select = panel.querySelector<HTMLSelectElement>("#" + id)!;
      select.value = value;
      if (entered?.has(id)) {
        // 重新选中本次编辑过的行，用户手选值仍属于该行。
        choices.delete(select);
        edits.set(select, entered.get(id)!);
      } else {
        edits.delete(select);
        choices.set(select, fallback);
      }
    },
    removePrefills(scope: HTMLElement) {
      for (const [select, fallback] of choices) {
        if (!scope.contains(select)) continue;
        select.value = fallback;
        choices.delete(select);
      }
      for (const input of scope.querySelectorAll<HTMLInputElement>("input:not([type=checkbox],[type=radio])"))
        if (edits.get(input) !== input.value) input.value = "";
    },
  };
}

export const withdrawnDraft = "输入已保留，原来源无法核对，不能保存。请记录修改后放弃编辑，重新选择来源。";
