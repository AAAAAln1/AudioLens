import { expect, test, type Page } from "@playwright/test";
import { expectNoHorizontalScroll, loadFixtureAndDiagnose, openApp } from "./helpers";

async function review(page: Page) {
  await loadFixtureAndDiagnose(page);
  await page.getByTestId("diagnosis-enhance").click();
  await expect(page.locator(".ab-player__play")).toBeVisible({ timeout: 30000 });
}

test("试听、波形、报告和常驻播放键随可见区域切换", async ({ page }) => {
  await review(page);
  await expect(page.locator('.sidebar__nav [aria-current="page"]')).toContainText("对比导出");
  await expect(page.locator(".console__right")).toBeHidden();
  await expect(page.locator(".transport__play")).toBeHidden();
  const toggle = page.locator(".print-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".waveform__key--common")).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  const tools = page.locator(".audio-workbench__toolbar");
  await tools.getByRole("radio", { name: "频谱图", exact: true }).click();
  await expect(toggle).toBeHidden();
  await tools.getByRole("radio", { name: "复合", exact: true }).click();
  await expect(toggle).toBeVisible();
  await page.locator(".ab-player__track-button").last().click();
  await page.locator(".ab-player__play").click();
  await expect(page.locator(".ab-player__play")).toHaveText("暂停");
  await page.locator(".ab-player__play").click();
  await expect(page.locator(".ab-player__play")).toHaveText("对比试听");
  const report = page.locator(".review-report");
  await expect(report.locator(".metric-table__table")).toBeHidden();
  await report.locator("summary").click();
  await expect(report.locator(".metric-table__table tbody tr")).toHaveCount(7);
  await expect(report.locator(".spectrum-chart tbody tr")).toHaveCount(17);
  await page.locator(".view--verify .view__actions").scrollIntoViewIfNeeded();
  await expect(page.locator(".transport__play")).toBeVisible();
  await expect(page.locator('.transport__tracks [aria-checked="true"]')).toContainText("处理后");
  await page.getByTestId("agent-toggle").click();
  await expect(page.locator("#agent-input")).toBeVisible();
});

test("设置切换主题，结果和换歌确认在各尺寸下不横向溢出", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await review(page);
  await page.locator(".menu-settings").click();
  await page.getByRole("button", { name: "切换为浅色主题" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.keyboard.press("Escape");
  await expect(page.locator(".settings-dialog")).toBeHidden();
  for (const [width, height] of [
    [320, 568],
    [390, 844],
    [768, 1024],
    [1024, 768],
    [1280, 720],
    [1440, 900],
    [1920, 1080],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expectNoHorizontalScroll(page);
    for (const selector of [".console__view", ".verify-console", ".audio-workbench__toolbar", ".ab-player__controls"]) {
      await expect
        .poll(() => page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth), {
          message: `${width} ${selector}`,
        })
        .toBeLessThanOrEqual(1);
    }
    await page.locator(".ab-player__play").click({ trial: true });
    await page.locator(".export-panel__buttons button").first().click({ trial: true });
    await page.getByTestId("import-input").setInputFiles("tests/fixtures/input/interview.wav");
    await expect(page.getByTestId("session-confirm")).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("session-cancel")).toBeFocused();
    expect(await page.locator(".session-dialog").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
      1,
    );
    await page.keyboard.press("Escape");
    await expect(page.locator(".ab-player__play")).toBeVisible();
  }
});

test("处理中可用 Esc 取消，关闭遮罩后可以再次增强", async ({ page }) => {
  await openApp(page);
  await page.getByRole("button", { name: "体验样片", exact: true }).click();
  const enhance = page.getByTestId("diagnosis-enhance");
  await enhance.click({ timeout: 30000 });
  await expect(page.locator(".progress-overlay__panel")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator(".progress-overlay__cancel")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".progress-overlay")).toBeHidden();
  const retry = page.getByTestId("preset-apply-general-enhance");
  await expect(retry).toBeEnabled();
  await retry.click();
  await page.locator(".progress-overlay__cancel").click();
  await expect(page.locator(".progress-overlay")).toBeHidden();
  await expect(retry).toBeEnabled();
});
