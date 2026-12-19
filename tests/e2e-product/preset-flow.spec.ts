import { expect, test } from "@playwright/test";
import { enterParameters, loadFixtureAndDiagnose } from "../e2e/helpers";

test("展开全部参数后预设库仍在手动参数上方，保留选中的预设", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 980 });
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  const gallery = page.getByTestId("preset-gallery");
  const card = page.getByTestId("preset-card-podcast");
  await card.click();
  await page.getByRole("button", { name: "展开全部参数" }).first().click();
  await expect(page.locator(".parameter-view")).toHaveAttribute("data-mode", "pro");
  await gallery.scrollIntoViewIfNeeded();
  for (const width of [1920, 1280, 390]) {
    await page.setViewportSize({ width, height: width === 1280 ? 720 : 980 });
    // 检查真实布局，避免只验证 DOM 顺序而漏掉 CSS 排序。
    await expect(gallery.locator(".preset-gallery__heading").first()).toBeInViewport({ ratio: 0.99 });
    const presets = await gallery.boundingBox();
    const panel = await page.locator(".parameter-panel").boundingBox();
    expect(presets!.y + presets!.height).toBeLessThanOrEqual(panel!.y);
    await expect(card).toHaveAttribute("aria-pressed", "true");
  }
});

test("整体音量手调与重置切换模式，采访增强后不降响度", async ({ page }) => {
  await loadFixtureAndDiagnose(page, "interview");
  await enterParameters(page);
  const control = page.locator('[data-param-key="loudness.targetLufs"]');
  const preserve = control.getByRole("switch", { name: "保持原响度" });
  await expect(preserve).toBeChecked();
  await preserve.click();
  await expect(preserve).not.toBeChecked();
  await preserve.click();
  await expect(preserve).toBeChecked();
  await control.getByRole("slider").press("ArrowDown");
  await expect(preserve).not.toBeChecked();
  await control.locator(".parameter-control__footer button").click();
  await expect(preserve).toBeChecked();
  await page.getByTestId("preset-card-interview").click();
  await page.getByTestId("preset-apply-general-enhance").click();
  const row = page.locator(".metric-table__table tbody tr").filter({ hasText: "综合响度" }).last();
  await expect(row.locator("td")).toHaveCount(4, { timeout: 60000 });
  const cells = (await row.locator("td").allTextContents()).map((s) => Number.parseFloat(s.replace("−", "-")));
  expect(cells[1]!).toBeGreaterThanOrEqual(cells[0]! - 0.05);
});

test("preset: 一键增强应用、强度切换、指标与撤销", async ({ page }) => {
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  await expect(page.getByTestId("preset-gallery")).toBeVisible();
  await expect(page.getByTestId("preset-card-general-enhance")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("preset-card-podcast").click();
  await page.getByRole("radio", { name: "强", exact: true }).click();
  await expect(page.getByTestId("preset-result")).toHaveCount(0);
  await page.getByTestId("preset-apply-general-enhance").click();
  await expect(page.getByText("指标变化").first()).toBeVisible({ timeout: 60000 });
  await expect(page.getByText("处理前后对比").first()).toBeVisible();
  await page.getByRole("button", { name: "返回参数", exact: true }).click();
  await expect(page.getByTestId("preset-result")).toContainText("「播客」· 强档");
  await expect(page.getByTestId("preset-card-podcast")).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("radio", { name: "轻", exact: true }).click();
  await expect(page.locator(".preset-gallery__choice")).toHaveText("播客 · 轻档");
  await expect(page.getByTestId("preset-result")).toContainText("「播客」· 强档");
  await page.getByTestId("preset-undo").click();
  await expect(page.getByText("已撤销内置预设").first()).toBeVisible();
});

for (const name of ["现场还原", "电音专属"]) {
  test(`${name}标准档可生成结果并撤销`, async ({ page }) => {
    await loadFixtureAndDiagnose(page);
    await enterParameters(page);
    const gallery = page.getByTestId("preset-gallery");
    const card = gallery.getByRole("button", { name, exact: true });
    await card.click();
    await gallery.getByRole("radio", { name: "标准", exact: true }).click();
    await gallery.getByRole("button", { name: "一键增强" }).click();
    await expect(page.getByText("指标变化").first()).toBeVisible({ timeout: 60000 });
    await page.getByRole("button", { name: "返回参数", exact: true }).click();
    await expect(page.getByTestId("preset-result")).toContainText(`「${name}」· 标准档`);
    await expect(card).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("preset-undo").click();
    await expect(page.getByText("已撤销内置预设").first()).toBeVisible();
  });
}

test("预设区左右排列，短屏和手机上的关键按钮可完整点击", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  const gallery = page.getByTestId("preset-gallery");
  const enhance = gallery.getByRole("button", { name: "一键增强" });
  const preview = page.getByRole("button", { name: "试听这组参数", exact: true });
  const apply = page.getByRole("button", { name: "应用并生成", exact: true });
  await expect(enhance).toBeInViewport({ ratio: 1 });
  expect(
    await gallery.evaluate((el) => {
      const bank = el.querySelector(".preset-gallery__bank")?.getBoundingClientRect();
      const intensity = el.querySelector(".preset-gallery__intensity")?.getBoundingClientRect();
      return bank && intensity && bank.right < intensity.left && bank.top === intensity.top;
    }),
  ).toBe(true);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: width === 1280 ? 720 : 844 });
    const cards = gallery.locator(".preset-gallery__card");
    await expect(cards).toHaveCount(12);
    for (const name of ["现场还原", "电音专属"]) {
      const card = gallery.getByRole("button", { name, exact: true });
      await card.click();
      await expect(card).toHaveAttribute("aria-pressed", "true");
      await expect(gallery.locator(".preset-gallery__choice")).toContainText(name);
    }
    expect(await cards.evaluateAll((nodes) => nodes.every((el) => el.scrollWidth <= el.clientWidth))).toBe(true);
    await enhance.scrollIntoViewIfNeeded();
    for (const target of [enhance, preview, apply]) {
      await expect(target).toBeInViewport({ ratio: 0.99 });
      expect(await target.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    }
    expect(await gallery.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});
