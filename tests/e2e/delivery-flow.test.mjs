import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { awaitPreparedRequestId, deliveryBindingsReady, logicalRows, measureDeliveryLayout, physicalFields, quantityUnits } from "./delivery-flow.mjs";

test("交付明细使用滚动后的视口及表格位置，并保留定位前的记录", async () => {
  const dom = new JSDOM("<!doctype html><table><tbody><tr><td>合成交付</td></tr></tbody></table>");
  const { window } = dom;
  try {
    const doc = window.document, root = doc.documentElement, table = doc.querySelector("table");
    Object.defineProperty(doc, "scrollingElement", { value: root });
    Object.defineProperty(root, "clientHeight", { get: () => window.innerHeight });
    window.innerHeight = 698;
    let target;
    window.scrollTo = (_, y) => { target = y; };
    // 真实冷重开曾在宿主布局变化前读到 698，下一帧的实际可用高度是 839。
    window.requestAnimationFrame = callback => queueMicrotask(() => {
      if (target !== undefined) {
        window.innerHeight = 839;
        window.scrollY = root.scrollTop = target;
      }
      callback();
    });
    table.getBoundingClientRect = () => ({ top: 720 - window.scrollY, bottom: 820 - window.scrollY });
    const { height, geometry } = await measureDeliveryLayout(table);
    assert.equal(height, 839);
    assert.equal(geometry.viewport.clientHeight, height);
    assert.equal(geometry.viewport.innerHeight, height);
    assert.equal(geometry.before.top, 720);
    assert.equal(geometry.after.top, 12);
    assert.equal(geometry.scrollTopBefore, 0);
    assert.equal(geometry.scrollTopAfter, 708);
    assert.equal(geometry.viewport.scrollTop, geometry.scrollTopAfter);
  } finally {
    window.close();
  }
});

test("delivery readback translates confirmed canonical field IDs to physical query names", () => {
  assert.deepEqual(logicalRows([{ id: "abcdefghijkl123", fld_x: "10.000", fld_y: null }], { quantity: "fld_x", net_amount: "fld_y" }, "delivery_lines"), [{ id: "abcdefghijkl123", quantity: "10.000", net_amount: null }]);
  assert.throws(() => logicalRows([{ id: "abcdefghijkl123", quantity: "10" }], { quantity: "fld_x" }, "delivery_lines"), /missing from the real query/);
});
test("delivery evidence distinguishes unknown from free and compares exact scale-3 quantities", () => {
  assert.equal(quantityUnits("10"), quantityUnits("10.000"));
  assert.equal(quantityUnits("8") + quantityUnits("2"), quantityUnits("10"));
  assert.equal(quantityUnits("0.001"), 1n);
  for (const bad of [null, "", "1e2", "1.0001", "-1"]) assert.throws(() => quantityUnits(bad));
  assert.equal(deliveryBindingsReady({ delivery_documents: { tableId: "t", fields: {} } }), false);
});

test("delivery physical schema mapping requires one confirmed canonical field for every inspected key", () => {
  const schema = { fields: [{ identity: { fieldId: "canonical-q", physicalName: "field_729" } }] };
  assert.deepEqual(physicalFields(schema, { fields: { quantity: "canonical-q" } }, ["quantity"], "delivery_lines"), { quantity: "field_729" });
  assert.throws(() => physicalFields(schema, { fields: {} }, ["quantity"], "delivery_lines"));
  assert.throws(() => physicalFields({ fields: [...schema.fields, ...schema.fields] }, { fields: { quantity: "canonical-q" } }, ["quantity"], "delivery_lines"));
});

test("awaitPreparedRequestId 等真实 prepared 信号后再读当前预览身份，不读到异步 prepare 前的空串", async () => {
  // 050f 真实运行 AC5 实证：点击保存后 #transaction-identity 在宿主 prepared 回来前是空串，
  // #transaction-submit 就绪与身份写入同一完成信号；立即读（旧脚本路径）得到 ""。
  const latePreviewFrame = (identity = "req_hot_ac5") => {
    let prepared = false;
    const ready = new Promise(resolve => setTimeout(() => { prepared = true; resolve(); }, 5));
    return { locator: selector => ({
      waitFor: async ({ state } = {}) => {
        assert.equal(selector, "#transaction-submit:not([disabled])");
        assert.equal(state, "attached");
        await ready;
      },
      textContent: async () => {
        assert.equal(selector, "#transaction-identity");
        return prepared ? identity : "";
      },
    }) };
  };
  const immediate = latePreviewFrame();
  assert.equal(await immediate.locator("#transaction-identity").textContent(), "", "旧脚本路径：未等待就读到空串");
  assert.equal(await awaitPreparedRequestId(latePreviewFrame()), "req_hot_ac5");
  await assert.rejects(() => awaitPreparedRequestId(latePreviewFrame("")), /non-empty request identity/);
});
