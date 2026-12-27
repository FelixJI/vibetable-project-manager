import assert from "node:assert/strict";
import path from "node:path";

const drawing = "合成图号";
const caption = /QA7-A.*合成配件.*合成图号.*件/;
const noMatch = "不存在的合成图号89";

export function checkMaterialSelection({page, frame, owner, expectation, settle, ids}) {
  const at = id => frame.locator("#" + id);
  const screenshot = name => page.screenshot({path:path.join(owner.runRoot, "material-search-" + name + ".png")});

  async function catalog(stage) {
    await frame.locator('[data-section="projects"]').click();
    await at("entity-select").selectOption("materials");
    await settle();
    const search = at("record-search");
    await search.fill(drawing);
    await search.press("Enter");
    const matches = at("record-list").locator("button");
    await matches.first().waitFor();
    assert.equal(await matches.count(), 1);
    assert.equal(await matches.getAttribute("data-record"), ids.material);
    const label = await matches.textContent();
    assert.match(label, caption);
    await matches.press("Enter");
    await settle();
    const raw = () => Promise.all(["code", "name", "spec", "unit"].map(key => at("field-" + key).inputValue()));
    const values = await raw();
    assert.deepEqual(values, ["QA7-A", "合成配件", drawing, "件"]);
    await search.fill(noMatch);
    assert.equal(await matches.count(), 0);
    assert.match(await at("record-count").textContent(), /当前所选物料不匹配筛选/);
    assert.deepEqual(await raw(), values);
    await search.fill("qa7-a");
    assert.equal(await matches.getAttribute("data-record"), ids.material);
    assert.equal(await at("transaction-identity").textContent(), "");
    await expectation("material-search-" + stage, {id:ids.material, label, values});
    await screenshot(stage);
    await search.fill("");
  }

  async function narrow(select, search) {
    const host = await page.evaluate(() => ({width:innerWidth, height:innerHeight, dpr:devicePixelRatio}));
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width:Math.floor(host.width / 2), height:Math.floor(host.height / 2), deviceScaleFactor:host.dpr * 2, mobile:false,
      });
      await page.waitForFunction(dpr => Math.abs(devicePixelRatio - dpr) < 0.01, host.dpr * 2);
      await select.scrollIntoViewIfNeeded();
      await search.press("Enter");
      const view = await search.evaluate(input => {
        const root = document.documentElement;
        const bounds = input.closest(".material-picker").getBoundingClientRect();
        return {width:root.clientWidth, content:root.scrollWidth, left:bounds.left, right:bounds.right,
          focused:input === document.activeElement};
      });
      assert.ok(view.width > 0 && view.width < host.width * 0.65);
      assert.ok(view.content <= view.width + 1 && view.left >= -1 && view.right <= view.width + 1);
      assert.ok(view.focused);
      await expectation("material-search-narrow", view);
      await screenshot("narrow");
    } finally {
      await cdp.send("Emulation.clearDeviceMetricsOverride");
      await cdp.detach();
    }
  }

  async function pick(id, stage) {
    const select = at(id), search = at(id + "-search");
    const before = await select.inputValue();
    await search.fill(drawing);
    await search.press("Enter");
    if (stage === "planning") await narrow(select, search);
    assert.equal(await select.inputValue(), before, "筛选和回车都不能自动选择物料");
    const options = await select.evaluate(el => [...el.options].filter(o => o.value).map(o => [o.value, o.textContent]));
    assert.deepEqual(options.map(([value]) => value), [ids.material]);
    assert.match(options[0][1], caption);
    await select.selectOption(ids.material);
    await settle();
    assert.equal(await select.inputValue(), ids.material);
    const keys = stage === "invoice" ? ["name", "unit", "spec", "quantity", "price"]
      : stage === "request" ? ["customer"] : [];
    const fields = () => Promise.all(keys.map(key => at("invoice-line-" + key).inputValue()));
    const values = await fields();
    if (stage === "invoice") assert.deepEqual(values, ["合成票面", "件", "合成票面规格", "1", "10"]);
    if (stage === "request") assert.deepEqual(values, ["QA7-MAPPED"]);
    await search.fill(noMatch);
    const status = await at(id + "-matches").textContent();
    assert.match(status, /没有匹配.*当前所选物料不匹配筛选/);
    assert.equal(await select.inputValue(), ids.material);
    await at(id + "-clear").press("Enter");
    assert.equal(await search.inputValue(), "");
    assert.equal(await search.evaluate(el => el === document.activeElement), true);
    assert.equal(await select.inputValue(), ids.material);
    assert.deepEqual(await fields(), values);
    assert.equal(await at("transaction-identity").textContent(), "");
    await expectation("material-search-" + stage, {id:ids.material, before, options, status, values});
    if (stage === "invoice") await screenshot(stage);
  }
  return {catalog, pick};
}
