import assert from "node:assert/strict";
import test from "node:test";
import { measurePluginViewport } from "./visual-viewport.mjs";

// 只模拟 CDP 尺寸变化顺序，真实布局与截图由 WPF 验收核对。
function fixture() {
  let top = { width: 759, height: 757 };
  let reserved = 302;
  const resized = [];
  const html = () => ({ clientWidth: top.width - 67, clientHeight: top.height - reserved });
  const frame = { locator: () => ({ evaluate: read => read(html()) }) };
  const page = {
    evaluate: () => top,
    setViewportSize(size) { resized.push(size); top = size; },
  };
  const read = () => ({ width: html().clientWidth, height: html().clientHeight });
  return { page, frame, resized, read, shrinkHost() { reserved = 160; } };
}

const size = { width: 1120, height: 596 };

test("视口刚达到目标，滚动取样时宿主让出 142 像素，按新尺寸重新定位", async () => {
  const { page, frame, read, shrinkHost, resized } = fixture();
  const heights = [];
  const sample = await measurePluginViewport(page, frame, size, () => {
    shrinkHost();
    heights.push(read().height);
    return read();
  });
  assert.deepEqual(sample, size);
  assert.deepEqual(heights, [738, 596]);
  assert.deepEqual(resized, [{ width: 1187, height: 898 }, { width: 1187, height: 756 }]);
});

test("宿主尺寸无法收敛时明确失败，不接受错误高度", async () => {
  const { page, resized, read } = fixture();
  const frame = { locator: () => ({ evaluate: fn => fn({ clientWidth: 1120, clientHeight: 738 }) }) };
  const resize = page.setViewportSize;
  page.setViewportSize = size => { assert.ok(resized.length < 8); resize(size); };
  await assert.rejects(measurePluginViewport(page, frame, size, read), /1120.*596.*738/);
  assert.ok(resized.length > 0);
});

test("只校准外部尺寸，不重试页面溢出或吞掉取样异常", async () => {
  const { page, frame, read } = fixture();
  let calls = 0;
  const sample = await measurePluginViewport(page, frame, { width: 692 }, () => {
    ++calls;
    return { ...read(), scrollWidth: 750 };
  });
  assert.equal(sample.scrollWidth, 750);
  assert.equal(calls, 1);
  const error = new Error("lost frame");
  await assert.rejects(measurePluginViewport(page, frame, size, () => { throw error; }), e => e === error);
});
