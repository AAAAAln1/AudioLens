import { expect, test } from "@playwright/test";

for (const width of [1280, 390]) {
  test(`实时调音台在 ${width}px 可加载样片并看清助手拒绝原因`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/");
    await page.getByTestId("open-live").click();
    await page.getByTestId("live-demo").click();
    await expect(page.getByTestId("live-source")).toContainText("Melodic Dubstep");
    const panel = page.getByTestId("web-agent-panel");
    const input = panel.locator("textarea#live-agent-input");
    await panel.getByTestId("agent-templates").getByRole("button", { name: "更清晰" }).click();
    await expect(input).toHaveValue("歌声靠前一点，低音别动");
    await expect(panel.getByRole("button", { name: "调音助手设置" })).toBeVisible();
    await input.fill("打开麦克风");
    await input.press("Shift+Enter");
    await expect(input).toHaveValue("打开麦克风\n");
    await panel.getByRole("button", { name: "发送", exact: true }).click();
    await expect(input).toHaveValue("");
    await expect(panel.locator('[data-role="user"]')).toHaveText("打开麦克风");
    await expect(panel.getByTestId("web-audition")).toHaveCount(0);
    expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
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
    await input.fill("人声提高 1 dB");
    await input.press("Enter");
    await panel.getByTestId("web-audition-1").click();
    await expect(panel.getByTestId("web-keep")).toBeEnabled();
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await panel.getByTestId("web-before").click();
    await expect(panel.getByTestId("web-keep")).toBeDisabled();
    await panel.getByTestId("web-agent-clear").click();
    await page.getByTestId("agent-clear-confirm").click();
    await expect(panel.locator(".agent-messages")).toHaveCount(0);
    await expect(panel.getByTestId("web-audition")).toHaveCount(0);
  });
}
