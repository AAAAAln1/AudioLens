import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { enterParameters, loadFixtureAndDiagnose, openApp } from "./helpers";

test.setTimeout(240000);

/**
 * 通过「视图」菜单切换明暗主题。
 *
 * @param page 页面
 */
async function toggleTheme(page: Page): Promise<void> {
  await page.getByRole("button", { name: "视图", exact: true }).click();
  await page.getByRole("menuitem", { name: "切换明暗主题", exact: true }).click();
}

test("dark-console: 暗色默认、五区域可见且折叠后状态保留", async ({ page }) => {
  await openApp(page);

  // 默认暗色。
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByTestId("open-studio").click();

  // 五个区域：菜单条 / 左栏 / 中央 / Agent 区 / 传输条容器（无音频时传输条不渲染）。
  await expect(page.locator(".console__menu")).toBeVisible();
  await expect(page.locator(".console__left")).toBeVisible();
  await expect(page.locator("#main-content")).toBeVisible();
  await expect(page.locator(".console__right")).toBeVisible();
  await expect(page.locator(".agent-zone")).toHaveCount(1);

  // 折叠 Agent 区后实例仍在 DOM，展开后恢复可见。
  await page.getByTestId("agent-toggle").click();
  await expect(page.locator(".console__right")).toBeHidden();
  await expect(page.locator(".agent-zone")).toHaveCount(1);
  await page.getByTestId("agent-toggle").click();
  await expect(page.locator(".console__right")).toBeVisible();

  // 暗色下 axe 无 serious / critical。
  const darkScan = await new AxeBuilder({ page }).analyze();
  expect(darkScan.violations.filter((item) => item.impact === "serious" || item.impact === "critical")).toEqual([]);

  // 切到浅色后 axe 仍通过，且主题写回 dataset。
  await toggleTheme(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const lightScan = await new AxeBuilder({ page }).analyze();
  expect(lightScan.violations.filter((item) => item.impact === "serious" || item.impact === "critical")).toEqual([]);
  await toggleTheme(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("dark-console: 参数视图暗色与浅色都可访问", async ({ page }) => {
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);

  await expect(page.locator(".parameter-panel")).toBeVisible();
  const darkScan = await new AxeBuilder({ page }).analyze();
  expect(darkScan.violations.filter((item) => item.impact === "serious" || item.impact === "critical")).toEqual([]);

  await toggleTheme(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const lightScan = await new AxeBuilder({ page }).analyze();
  expect(lightScan.violations.filter((item) => item.impact === "serious" || item.impact === "critical")).toEqual([]);
});
