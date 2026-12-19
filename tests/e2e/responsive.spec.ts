import { expect, test } from "@playwright/test";
import { enterParameters, expectNoHorizontalScroll, loadFixtureAndDiagnose } from "./helpers";

const widths: readonly number[] = [360, 768, 1280];

for (const width of widths) {
  test(`responsive: 宽度 ${width} 无横向滚动与溢出`, async ({ page }) => {
    await page.setViewportSize({ width, height: width >= 1280 ? 720 : 900 });
    await loadFixtureAndDiagnose(page);
    await expectNoHorizontalScroll(page);
    await expect(page.getByRole("navigation", { name: "工作台导航" })).toBeVisible();
    await expect(page.locator(".spectrum-chart canvas")).toBeVisible();

    await enterParameters(page);
    await expectNoHorizontalScroll(page);
    const apply = page.getByRole("button", { name: "应用并生成", exact: true });
    await apply.scrollIntoViewIfNeeded();
    const box = await apply.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.x).toBeGreaterThanOrEqual(-1);
      expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    }
    if (width >= 1280) {
      // 控制台三区同屏：左栏 / 中央 / Agent 区。6px 分隔条轨道不计入区域列。
      const regionTracks = await page.locator(".console__body").evaluate((element) => {
        return getComputedStyle(element)
          .gridTemplateColumns.split(" ")
          .map((part) => part.trim())
          .filter((part) => part.length > 0 && part !== "6px");
      });
      expect(regionTracks).toHaveLength(3);
      await expect(page.locator(".console__left")).toBeVisible();
      await expect(page.locator(".console__right")).toBeVisible();

      // 参数机架为多列栅格（1280 下中央列约 628px，最小列宽 190px → ≥3 列）。
      const rackColumns = await page.locator(".parameter-panel__rack").evaluate((element) => {
        return getComputedStyle(element)
          .gridTemplateColumns.split(" ")
          .filter((part) => part.trim().length > 0).length;
      });
      expect(rackColumns).toBeGreaterThanOrEqual(3);
      const widths = await page
        .locator(".parameter-panel__rack>.module-unit")
        .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().width));
      expect(Math.min(...widths)).toBeGreaterThanOrEqual(280);
      await expectNoHorizontalScroll(page);
    }
  });
}
