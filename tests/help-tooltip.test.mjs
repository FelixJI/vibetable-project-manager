import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { installHelp } from "../plugin/src/help-tooltip.ts";

function fixture(t) {
  const dom = new JSDOM('<main><button aria-describedby="feedback">操作</button><p id="feedback">原提示</p></main>');
  const { window } = dom, doc = window.document, dispose = installHelp(doc);
  t.after(() => { dispose(); window.close(); });
  const tip = doc.querySelector('[role="tooltip"]');
  const control = doc.querySelector("button");
  control.dataset.help = "<示例> 输入 & 说明";
  const pointer = (target, type, relatedTarget, pointerType = "mouse") => {
    target.dispatchEvent(new window.PointerEvent(type, { bubbles: true, relatedTarget, pointerType }));
  };
  return { window, doc, tip, control, pointer, dispose };
}

test("说明随键盘焦点即时显示，保留原错误关联，Esc 只关闭说明且焦点不丢失", t => {
  const { window, doc, tip, control, dispose } = fixture(t);
  let received = 0;
  doc.addEventListener("keydown", () => ++received);
  control.getBoundingClientRect = () => ({ left: 1, width: 20, top: 732, bottom: 752 });
  tip.getBoundingClientRect = () => ({ width: 172, height: 64 });
  control.focus();
  assert.equal(tip.hidden, false);
  assert.equal(tip.textContent, control.dataset.help);
  assert.equal(tip.childElementCount, 0);
  assert.equal(control.getAttribute("aria-describedby"), "feedback " + tip.id);
  assert.equal(tip.style.left, "8px");
  assert.ok(parseFloat(tip.style.top) + 64 < 732);
  const escape = () => control.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(escape(), false);
  assert.equal(doc.activeElement, control);
  assert.equal(tip.hidden, true);
  assert.equal(control.getAttribute("aria-describedby"), "feedback");
  assert.equal(received, 0);
  assert.equal(escape(), true);
  assert.equal(received, 1);
  control.blur(); control.focus();
  dispose();
  assert.equal(tip.isConnected, false);
  assert.equal(control.getAttribute("aria-describedby"), "feedback");
  control.blur(); control.focus();
  assert.equal(doc.querySelector('[role="tooltip"]'), null);
});

test("鼠标在图标和说明间移动不会提前关闭，离开后消失，快速划过不残留", async t => {
  const { doc, tip, control, pointer } = fixture(t);
  const icon = doc.createElement("span");
  control.append(icon);
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  pointer(icon, "pointerover", null);
  assert.equal(tip.hidden, true);
  await wait(390);
  assert.equal(tip.hidden, false);
  pointer(icon, "pointerout", tip);
  pointer(tip, "pointerover", icon);
  await wait(200);
  assert.equal(tip.hidden, false);
  pointer(tip, "pointerout", doc.body);
  await wait(190);
  assert.equal(tip.hidden, true);
  pointer(control, "pointerover", doc.body);
  pointer(control, "pointerout", doc.body);
  await wait(380);
  assert.equal(tip.hidden, true);
});

test("后插入的说明按钮可点按，输入、切换面板、翻页替换与卸载均撤销说明", async t => {
  const { doc, window, control, tip, pointer } = fixture(t);
  const button = doc.createElement("button");
  button.dataset.helpButton = "";
  button.dataset.help = "当前统计口径";
  doc.querySelector("main").append(button);
  pointer(button, "pointerdown", null, "touch");
  button.focus();
  assert.equal(tip.hidden, true);
  pointer(button, "pointerup", null, "touch");
  button.click();
  assert.equal(tip.textContent, "当前统计口径");
  tip.dispatchEvent(new window.Event("scroll"));
  assert.equal(tip.hidden, false);
  doc.querySelector("main").dispatchEvent(new window.Event("scroll"));
  assert.equal(tip.hidden, true);
  button.click();
  button.parentElement.hidden = true;
  await Promise.resolve();
  assert.equal(tip.hidden, true);
  button.parentElement.hidden = false;
  control.focus();
  control.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(tip.hidden, true);
  button.focus();
  button.dataset.help = "另一版本";
  await Promise.resolve();
  assert.equal(tip.hidden, true);
  button.click();
  assert.equal(tip.textContent, "另一版本");
  button.remove();
  await Promise.resolve();
  assert.equal(tip.hidden, true);
  assert.equal(button.hasAttribute("aria-describedby"), false);
});
