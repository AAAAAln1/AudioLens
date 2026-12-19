import { expect, test } from "@playwright/test";
import { applyAndVerify, enterParameters, loadFixtureAndDiagnose } from "./helpers";

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const) {
  test(`从结果返回分批挂载的参数页，保留深滚动位置（${width}）`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await loadFixtureAndDiagnose(page);
    await enterParameters(page);
    const view = page.locator(".console__view");
    const last = view.locator(".parameter-panel__rack .module-unit").nth(14).locator(".parameter-control").first();
    await expect(last).toBeAttached();
    // 先让浏览器排版底部的可见模块，避免用 content-visibility 的估算高度作为起点。
    const position = () =>
      view.evaluate(async (element) => {
        await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        return element.scrollTop;
      });
    await view.evaluate((element) => element.scrollTo(0, element.scrollHeight - element.clientHeight - 60));
    await expect(view.locator("#preset-name")).toBeInViewport();
    const target = await position();
    expect(target).toBeGreaterThan(height);
    await applyAndVerify(page);
    await page.getByRole("button", { name: "返回参数", exact: true }).click();
    await expect(last).toBeAttached();
    await expect(page.locator(".console__context-title")).toBeFocused();
    expect(await position()).toBe(target);
  });
}
