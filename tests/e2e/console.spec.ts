import { expect, test } from "@playwright/test";
import { applyAndVerify, enterParameters, loadFixtureAndDiagnose } from "./helpers";

test.setTimeout(240000);

test("console: 全流程控制台错误为 0", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.text());
    }
  });
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });

  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  await applyAndVerify(page);
  await expect(page.getByText("等响度对齐").first()).toBeVisible();
  const report = page.locator(".review-report");
  await report.locator("summary").click();
  await expect(report.locator(".spectrum-chart canvas").first()).toBeVisible();

  expect(errors).toEqual([]);
});
