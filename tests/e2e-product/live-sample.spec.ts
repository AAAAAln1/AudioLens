import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
  test(`实时调音台在 ${width}px 可加载样片并看清助手拒绝原因`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/");
    await page.getByTestId("open-live").click();
    await page.getByTestId("live-demo").click();
    await expect(page.getByTestId("live-source")).toContainText("Melodic Dubstep");
    await page.locator("#lv-agent form input").fill("打开麦克风");
    await page.locator("#lv-agent form button").click();
    const alert = page.getByTestId("live").getByRole("alert").filter({ hasText: "请仅描述当前音源" });
    await expect(alert).toBeInViewport({ ratio: 1 });
    // 元素在视口内也可能被顶部插画或吸顶导航盖住。
    await expect
      .poll(() =>
        alert.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return hit && node.contains(hit) ? "可见" : hit?.className;
        }),
      )
      .toBe("可见");
  });
}
