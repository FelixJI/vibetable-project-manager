import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

// 实际切入仪表盘后立即测量。不可先滚动、聚焦卡片或人为折叠筛选。
export async function dashboardViewport(page, frame, owner, name) {
  assert.match(name, /^dashboard-[a-z-]+$/);
  assert.equal(await frame.locator('[data-section="dashboard"]').getAttribute("aria-pressed"), "true");
  const view = await frame.locator("#ov-heading").evaluate(heading => {
    const node = selector => document.querySelector(selector);
    const root = document.documentElement;
    function position(element) {
      if (!element || !element.getClientRects().length) return { visible:false };
      const { top, bottom, left, right } = element.getBoundingClientRect();
      let x = 0, y = 0, maxX = root.clientWidth, maxY = root.clientHeight;
      for (let p = element.parentElement; p && p !== root; p = p.parentElement) {
        const b = p.getBoundingClientRect(), css = getComputedStyle(p);
        if (css.overflowX !== "visible") { x = Math.max(x, b.left); maxX = Math.min(maxX, b.right); }
        if (css.overflowY !== "visible") { y = Math.max(y, b.top); maxY = Math.min(maxY, b.bottom); }
      }
      const visible = top >= y - 1 && bottom <= maxY + 1 && left >= x - 1 && right <= maxX + 1 &&
        right > left && bottom > top && getComputedStyle(element).visibility === "visible";
      return { visible, top, bottom, left, right, text:element.innerText.trim() };
    }
    const metrics = [...document.querySelectorAll("#ov-metrics [data-metric]")].map(card => ({
      key:card.dataset.metric, state:card.dataset.state,
      label:position(card.querySelector(".ov-metric-label")),
      number:position(card.querySelector(".ov-metric-number")),
      unit:position(card.querySelector(".ov-metric-unit")),
    }));
    const controls = ["ov-project","ov-agreement","ov-package","ov-material","ov-budget","ov-period-start","ov-period-end","ov-as-of"];
    return {
      width:root.clientWidth, height:root.clientHeight, content:root.scrollWidth, theme:root.dataset.theme,
      scroll:[...document.querySelectorAll("*")].filter(el => el.scrollTop > 0).map(el => [el.id || el.tagName, el.scrollTop]),
      filter:position(node("#ov-toggle")), lookup:position(node("#ov-lookup-toggle")),
      alerts:position(node('button[aria-controls="ov-alerts-heading"]')), scope:position(node("#ov-effective-scope")),
      title:position(heading), read:node("#ov-metrics-state").textContent,
      summary:Object.fromEntries([...document.querySelectorAll("#ov-effective-scope dl > div")].map(entry =>
        [entry.querySelector("dt").innerText.trim(), entry.querySelector("dd").innerText.trim()])),
      selection:Object.fromEntries(controls.map(id => [id, node("#" + id).value])), metrics,
    };
  });
  assert.ok(view.width > 0 && view.height > 0 && view.metrics.length > 0);
  const record = { runId:owner.runId, ...view };
  await page.screenshot({ path:path.join(owner.runRoot, name + ".png") });
  await fs.writeFile(path.join(owner.runRoot, name + ".json"), JSON.stringify(record), { flag:"wx" });
  return record;
}

/** 实测整个数字、单位和有效范围，避免只判断卡片已挂到 DOM。 */
export function checkDashboardView(view, selected = false) {
  assert.ok(view.content <= view.width + 1);
  for (const label of ["filter", "lookup", "alerts", "scope"])
    assert.equal(view[label].visible, true, "首屏应能读到 " + label + "：" + JSON.stringify(view[label]));
  const card = view.metrics.find(m => m.key === "delivery.actual" && m.unit.text === "件");
  assert.ok(card && card.number.text && card.label.visible && card.number.visible && card.unit.visible,
    "首屏应能读到实际交付及单位：" + JSON.stringify(card));
  const { summary, selection } = view;
  assert.equal(summary["期间"], selection["ov-period-start"] + " 至 " + selection["ov-period-end"]);
  assert.equal(summary["截至日"], selection["ov-as-of"]);
  assert.equal(summary["预算版本"], "未选择");
  assert.equal(summary["合同"], "全部");
  if (selected) {
    assert.match(summary["项目"], /^QA7-P(?:\s|$)/);
    assert.match(summary["包件"], /^QA7-PKG(?:\s|$)/);
    assert.match(summary["物料"], /^QA7-A(?:\s|$)/);
    assert.equal(card.number.text, "3");
  } else {
    for (const key of ["ov-project", "ov-agreement", "ov-package", "ov-material", "ov-budget"])
      assert.equal(selection[key], "", key);
    for (const key of ["项目", "包件", "物料"]) assert.equal(summary[key], "全部", key);
  }
}

export async function openDashboardLookup(frame) {
  const button = frame.locator("#ov-lookup-toggle"), search = frame.locator("#ov-document-search");
  assert.equal(await button.getAttribute("aria-expanded"), "false");
  await button.press("Enter");
  assert.equal(await button.getAttribute("aria-expanded"), "true");
  assert.ok(await search.isVisible());
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
}

export async function verifyDashboard(page, frame, owner, hot) {
  const at = id => frame.locator("#" + id);
  const view = hot ? "light" : "dark";
  const before = await at("ov-metrics-state").textContent();
  const cards = await at("ov-metrics").innerText();
  const dash = frame.locator('[data-section="dashboard"]');
  await dash.click();
  await frame.locator('#workspace[aria-busy="false"]').waitFor({ state:"attached" });
  const first = await dashboardViewport(page, frame, owner, "dashboard-first-" + view);
  assert.equal(first.theme, view);
  assert.equal(first.read, before);
  checkDashboardView(first);

  const toggle = at("ov-toggle");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await toggle.press("Enter");
  assert.ok(await at("ov-project").isVisible());
  assert.equal(await frame.locator(":focus").getAttribute("id"), "ov-search");
  await toggle.press("Enter");
  assert.ok(await at("ov-filters").isHidden());
  assert.ok(await at("ov-effective-scope").isVisible());
  const lookup = at("ov-lookup-toggle");
  const jump = frame.locator('#ov-jump [aria-controls="ov-alerts-heading"]');
  if (hot) {
    const cdp = await page.context().newCDPSession(page);
    const host = await page.evaluate(() => ({ width:innerWidth, height:innerHeight, dpr:devicePixelRatio }));
    try {
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor:2 });
      await page.waitForFunction(() => Math.abs(window.visualViewport.scale - 2) < 0.01);
      await page.screenshot({ path:path.join(owner.runRoot, "dashboard-zoom.png") });
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor:1 });
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width:Math.floor(host.width / 2), height:Math.floor(host.height / 2),
        deviceScaleFactor:host.dpr * 2, mobile:false,
      });
      await page.waitForFunction(dpr => Math.abs(devicePixelRatio - dpr) < 0.01, host.dpr * 2);
      const narrow = await dashboardViewport(page, frame, owner, "dashboard-narrow");
      assert.ok(narrow.width <= first.width * 0.65 && narrow.content <= narrow.width + 1);
      assert.deepEqual(narrow.summary, first.summary);
      await openDashboardLookup(frame);
      await at("ov-document-search").fill("QA7-");
      assert.equal(await at("ov-document-results").locator("button[data-document-entity][data-document-id]").count(), 4);
      assert.equal(await at("ov-effective-scope").innerText(), narrow.scope.text);
      await at("ov-document-clear").press("Enter");
      await lookup.press("Enter");
      assert.equal(await lookup.getAttribute("aria-expanded"), "false");
      assert.equal(await at("ov-document-search").inputValue(), "");
      await jump.press("Enter");
      assert.equal(await frame.locator(":focus").getAttribute("id"), "ov-alerts-heading");
      await page.screenshot({ path:path.join(owner.runRoot, "dashboard-alerts.png") });
    } finally {
      await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor:1 });
      await cdp.send("Emulation.clearDeviceMetricsOverride");
      await cdp.detach();
    }
  }
  assert.equal(await at("ov-metrics-state").textContent(), before);
  assert.equal(await at("ov-metrics").innerText(), cards);
  await frame.locator('[data-section="overview"]').click();
  await frame.locator('#workspace[aria-busy="false"]').waitFor({ state:"attached" });
  assert.ok(await at("ov-project").isVisible() && await at("ov-document-search").isVisible());
  assert.equal(await at("ov-metrics-state").textContent(), before);
  assert.equal(await at("transaction-identity").textContent(), "");
}
