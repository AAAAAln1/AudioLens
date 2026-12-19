import { expect, test, type Page } from "@playwright/test";
import { loadFixtureAndDiagnose, openApp } from "./helpers";

test.setTimeout(240000);

/**
 * 读取界面偏好。
 *
 * @param page 页面
 * @returns 偏好对象；不存在时为 null
 */
async function readPrefs(page: Page): Promise<Record<string, unknown> | null> {
  return page.evaluate(() => {
    const raw = window.localStorage.getItem("audiolens.ui.v1");
    return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
  });
}

test("guide-tour: 首次导入后自动开始，可逐步前进、后退与跳过", async ({ page }) => {
  await openApp(page, { guide: true });
  await expect(page.locator('[data-testid="guide-tour"]')).toHaveCount(0);

  await loadFixtureAndDiagnose(page, "classroom", { guide: true });

  const tour = page.locator('[data-testid="guide-tour"]');
  await expect(tour).toBeVisible({ timeout: 15000 });
  await expect(tour).toContainText(/新手引导 [12]\/7/);

  // 目标高亮生效。
  await expect(page.locator(".guide-target").first()).toHaveCount(1);

  const next = page.getByTestId("guide-tour-next"),
    prev = page.getByTestId("guide-tour-prev");
  await prev.click();
  await expect(tour).toContainText("1/7");
  for (const i of [2, 3, 4, 5]) {
    await next.click();
    await expect(tour).toContainText(i + "/7");
    await expect(page.locator(".guide-target")).toHaveCount(1);
  }
  await next.click();
  await expect(tour).toContainText("应用并生成");
  await expect(page.locator(".ab-player__tracks")).toHaveCount(0);
  await page.getByRole("button", { name: "应用并生成", exact: true }).click();
  await expect(page.locator(".ab-player__tracks.guide-target")).toBeVisible();
  await expect(tour).toContainText("6/7");
  await next.click();
  await expect(tour).toContainText("7/7");
  await expect(tour).toContainText("自动模式");
  await prev.click();
  await expect(tour).toContainText("6/7");
  await next.click();
  await next.click();
  await expect(tour).toHaveCount(0);
  await expect(page.locator(".guide-target")).toHaveCount(0);

  const prefs = await readPrefs(page);
  expect(prefs?.["tourDone"]).toBe(true);
});

test("guide-tour: 完成后不再自动开始，可从左栏重新开始", async ({ page }) => {
  await openApp(page);
  await loadFixtureAndDiagnose(page);

  // 已完成状态下不再自动弹出。
  await page.waitForTimeout(1500);
  await expect(page.locator('[data-testid="guide-tour"]')).toHaveCount(0);

  // 左栏页脚「新手引导」可重看（导入视图锚点缺失，仍会跳到诊断步骤）。
  await page.getByTestId("sidebar-tour").click();
  await expect(page.locator('[data-testid="guide-tour"]')).toBeVisible();
  await expect(page.locator('[data-testid="guide-tour"]')).toContainText("新手引导 2/7");
  await page.getByTestId("guide-tour-skip").click();
  await expect(page.locator('[data-testid="guide-tour"]')).toHaveCount(0);
});
