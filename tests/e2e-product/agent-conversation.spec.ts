import { expect, test } from "@playwright/test";
import { loadFixtureAndDiagnose } from "../e2e/helpers";
import { commitPreview, expectEdmExecution, observeIsolation } from "./agent-audition";

test("窄屏对话跟随新回复，展开后参数与轨迹不横向溢出", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loadFixtureAndDiagnose(page);
  await page.getByTestId("agent-fab").click();
  const input = page.locator("#agent-input");
  const host = page.locator(".agent-zone__scroll");
  const check = await observeIsolation(page);
  await input.fill("增强电音底鼓");
  await input.press("Enter");
  await expect(host.getByTestId("agent-select-1")).toBeEnabled();
  expect(await host.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await commitPreview(page, check);
  await expectEdmExecution(page);
  await expect(host.locator(".agent-txn")).toBeVisible();
  await expect(host.locator(".agent-tools > summary")).toBeVisible();
  await expect(page.locator(".agent-stage")).toHaveCount(0);
  await expect.poll(() => host.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  for (const selector of [".agent-txn__details", ".agent-tools"]) {
    const details = host.locator(selector);
    await expect(details).toHaveJSProperty("open", false);
    await details.locator("summary").click();
    await expect(details).toHaveJSProperty("open", true);
    expect(await host.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await input.fill("技能列表");
  await input.press("Enter");
  await expect(host.locator('[data-role="agent"]').last()).toContainText("编码余量与采样间峰值");
  await expect(host.locator(".agent-tools")).toHaveJSProperty("open", false);
  await expect.poll(() => host.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
});
