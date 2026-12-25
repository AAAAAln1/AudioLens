import path from "node:path";
import { expect, test } from "@playwright/test";
import { applyAndVerify, enterParameters, loadSampleAndDiagnose, openApp } from "./helpers";

test("ui-flow: 三栏工作台主流程可完成", async ({ page }) => {
  await openApp(page);
  await expect(page.getByText("全部在本机处理，文件不会上传。").first()).toBeVisible();
  await expect(page.getByText("WAV、MP3、M4A、MP4、MOV、MKV、WebM").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "登录", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "注册", exact: true })).toHaveCount(0);
  await expect(page.locator("#audiolens-file-input")).toHaveCount(1);

  await expect(page.getByTestId("showcase")).toBeVisible();
  await expect(page.getByRole("button", { name: "体验样片", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "导入音频或视频", exact: true })).toBeVisible();
  await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await expect(page.getByRole("navigation", { name: "工作台导航" })).toContainText("诊断");
  await expect(page.locator(".spectrum-chart canvas")).toBeVisible();
  await expect(page.locator(".metric-table__table tbody tr")).toHaveCount(7);
  await expect(page.locator(".finding-group")).toHaveCount(3);
  await expect(page.getByRole("heading", { name: "处理顺序", level: 3 })).toBeVisible();
  await expect(page.getByText("文件信息")).toBeVisible();
  await expect(page.getByText("classroom.wav").first()).toBeVisible();

  await enterParameters(page);
  await expect(page.getByRole("navigation", { name: "工作台导航" })).toContainText("参数");
  for (const key of ["loudness.targetLufs", "eq.step", "dynamics.maxBoostDb"]) {
    await expect(page.locator(`[data-param-key="${key}"]`)).toBeVisible();
  }
  await expect(page.locator('[data-param-key="deEsser.rangeDb"]')).toBeAttached();
  expect(await page.locator(".module-accordion").count()).toBeGreaterThanOrEqual(6);
  await expect(page.getByTestId("inactive-params")).toBeVisible();
  await expect(page.locator("#parameter-l3-panel")).toBeHidden();
  await expect(page.getByRole("button", { name: /轻柔|标准|明显/ })).toHaveCount(0);

  await page.getByRole("button", { name: "专家模式", exact: true }).click();
  await expect(page.locator("#parameter-l3-panel")).toBeVisible();
  await expect(page.locator('[data-param-key="eq.target"] [data-band-index]')).toHaveCount(17);
  await expect(page.locator('[data-param-key="eq.maxBoost"] [data-band-index]')).toHaveCount(17);
  await expect(page.locator('[data-param-key="eq.maxCut"] [data-band-index]')).toHaveCount(17);
  await expect(page.locator('[data-param-key="diagnosis.clippingLevel"]')).toBeVisible();
  await expect(page.locator(".parameter-panel__legend .provenance-badge")).toHaveCount(4);

  await expect(page.getByRole("button", { name: "生成参数", exact: true })).toHaveCount(0);
  await expect(page.locator("#agent-input")).toBeAttached();
  const volume = page.locator('[data-param-key="loudness.targetLufs"] [role="slider"]');
  const value = await volume.getAttribute("aria-valuenow");
  await page.getByTestId("preset-card-broadcast").click();
  await page.getByRole("radio", { name: "轻", exact: true }).click();
  await expect(page.locator(".preset-gallery__choice")).toHaveText("广播 · 轻档");
  expect(await volume.getAttribute("aria-valuenow")).toBe(value);
  await volume.press("ArrowUp");
  await expect(page.locator('[data-param-key="loudness.targetLufs"] .al-provenance-dot--user')).toBeVisible();

  await page.getByRole("button", { name: "展开全部参数" }).first().click();
  await applyAndVerify(page);
  await expect(page.getByRole("navigation", { name: "工作台导航" })).toContainText("对比导出");
  await expect(page.locator(".console__right")).toBeVisible();
  await expect(page.locator(".review-report")).toHaveAttribute("open", "");
  await expect(page.locator(".ab-player__track-button")).toHaveCount(2);
  await expect(page.getByText("等响度对齐").first()).toBeVisible();
  await expect(page.locator(".metric-table__table tbody tr")).toHaveCount(7);
  await expect(page.getByRole("heading", { name: "17 段频谱对比", level: 3 })).toBeVisible();
  await expect(page.getByRole("button", { name: "下载 WAV", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "下载参数 JSON", exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "重新诊断", exact: true }).click();
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await expect(page.getByRole("button", { name: "进入参数", exact: true })).toBeVisible();
  await page.getByTestId("reset-demo").click();
  await expect(page.getByTestId("session-cancel")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".diagnosis-summary")).toBeVisible();
  await page.getByTestId("reset-demo").click();
  await page.getByTestId("session-confirm").click();
  await expect(page.getByRole("heading", { name: "给声音升个级", level: 2 })).toBeVisible();
  await expect(page.getByRole("button", { name: "导入音频或视频", exact: true })).toBeVisible();
});

test("ui-flow: 预制 Melodic Dubstep 样片可从静态资源加载并诊断", async ({ page }) => {
  await loadSampleAndDiagnose(page);
  await expect(page.getByText("Melodic Dubstep.mp4").first()).toBeVisible();
  await expect(page.getByTestId("video-track")).toContainText("852×480");
  await expect(page.locator(".metric-table__table tbody tr")).toHaveCount(7);
  await page.getByTestId("demo-assistant").click();
  const zone = page.locator(".agent-zone");
  await expect(zone).toContainText("离线模板");
  await zone.getByTestId("agent-templates").getByText("更清晰", { exact: true }).click();
  await expect(zone.locator("textarea")).toHaveValue("让声音更清晰一点");
  await expect(zone.locator('[data-testid^="agent-transaction-"]')).toHaveCount(0);
});
