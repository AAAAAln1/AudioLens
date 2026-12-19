import { expect, test } from "@playwright/test";
import { enterParameters, loadFixtureAndDiagnose } from "./helpers";

test.setTimeout(240000);

test("full-flow: 八步完整流程与零错误", async ({ page, baseURL }) => {
  const appOrigin = new URL(baseURL!).origin;
  const consoleErrors: string[] = [];
  const externalRequests: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });
  page.on("pageerror", (error) => {
    consoleErrors.push(error.message);
  });
  page.on("request", (request) => {
    const url = request.url();
    if (url.startsWith("blob:") || url.startsWith("data:")) {
      return;
    }
    if (new URL(url).origin !== appOrigin) {
      externalRequests.push(url);
    }
  });

  await loadFixtureAndDiagnose(page);
  for (const title of ["可修复", "不可逆损伤", "暂不支持"]) {
    await expect(page.locator(".finding-group__title").filter({ hasText: title })).toBeVisible();
  }

  await enterParameters(page);
  // 数值控件为旋钮：点击读数进入数值编辑，输入后回车提交。
  const control = page.locator('[data-param-key="loudness.targetLufs"]');
  const editValue = async (value: string): Promise<void> => {
    await control.locator(".al-knob__value").click();
    const input = control.locator(".al-knob__input");
    await input.fill(value);
    await input.press("Enter");
  };
  await editValue("-15");
  await expect(control.locator(".al-provenance-dot--user")).toBeVisible();
  await editValue("-16");
  await expect(control.locator(".al-knob__value")).toContainText("16");
  await expect(control.locator(".al-provenance-dot--user")).toBeVisible();

  await page.getByRole("button", { name: "应用并生成", exact: true }).click();
  await expect(page.getByRole("heading", { name: "处理前后对比", level: 2 })).toBeVisible({ timeout: 180000 });
  await expect(page.getByTestId("process-chain")).toContainText("19");
  await expect(page.getByText("等响度对齐").first()).toBeVisible();
  await expect(page.locator(".metric-table__table tbody tr")).toHaveCount(7);

  const [wavDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "下载 WAV", exact: true }).first().click(),
  ]);
  expect(wavDownload.suggestedFilename()).toBe("classroom-audiolens.wav");
  const [jsonDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "下载参数 JSON", exact: true }).first().click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toBe("classroom-params.json");

  expect(consoleErrors).toEqual([]);
  expect(externalRequests).toEqual([]);
});
