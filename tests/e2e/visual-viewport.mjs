// WebView2 的顶层视口和插件 iframe 不同步。校准后宿主仍可能在滚动时重新布局。
// measure 只可定位并读取几何信息。业务操作、截图及内容断言始终留在重试之外。
export async function measurePluginViewport(page, frame, { width, height }, measure) {
  const fits = box => box.width === width && (height === undefined || box.height === height);
  const root = frame.locator("html");
  const maxAdjustments = 8;
  for (let attempt = 0; ; attempt++) {
    let box = await root.evaluate(el => ({ width: el.clientWidth, height: el.clientHeight }));
    if (fits(box)) {
      box = await measure();
      if (fits(box)) return box;
    }
    if (attempt === maxAdjustments) {
      throw new Error(`插件视口未稳定，目标 ${width}×${height ?? "自适应"}，实际 ${box.width}×${box.height}`);
    }
    const top = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await page.setViewportSize({
      width: Math.max(width, top.width + width - box.width),
      height: height === undefined ? 1000 : Math.max(height, top.height + height - box.height),
    });
  }
}
