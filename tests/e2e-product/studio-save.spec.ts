import { expect, test } from "@playwright/test";
import { enterParameters, loadFixtureAndDiagnose } from "../e2e/helpers";

test("工作台自定义预设跨页面重开后恢复响度，删除后不再出现", async ({ page }) => {
  const preset = page.locator(".preset-manager");
  const slider = page.locator('[data-param-key="loudness.targetLufs"]').getByRole("slider");
  const open = async () => {
    await loadFixtureAndDiagnose(page);
    await enterParameters(page);
    await expect(slider).toBeVisible();
    await expect(preset).toBeAttached();
  };
  await open();
  const original = await slider.getAttribute("aria-valuenow");
  await slider.press("ArrowDown");
  await expect(slider).not.toHaveAttribute("aria-valuenow", original!);
  const adjusted = await slider.getAttribute("aria-valuenow");
  await preset.locator("#preset-name").fill("夜间听音");
  await preset.getByRole("button", { name: "保存", exact: true }).click();
  await expect(preset.locator("select")).toHaveValue("夜间听音");
  await open();
  await expect(slider).toHaveAttribute("aria-valuenow", original!);
  await expect(preset.locator("select")).toHaveValue("夜间听音");
  await preset.getByRole("button", { name: "加载", exact: true }).click();
  await expect(slider).toHaveAttribute("aria-valuenow", adjusted!);
  await preset.getByRole("button", { name: "删除", exact: true }).click();
  await open();
  await expect(preset.locator("select")).toHaveCount(0);
});
