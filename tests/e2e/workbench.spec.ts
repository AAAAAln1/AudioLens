import path from "node:path";
import { expect, test } from "@playwright/test";
import { loadFixtureAndDiagnose, openApp } from "./helpers";

test("workbench: 分隔条键盘调整、持久化与折叠恢复", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loadFixtureAndDiagnose(page);
  const separator = page.getByRole("separator").first();
  await expect(separator).toBeVisible();
  const initial = Number(await separator.getAttribute("aria-valuenow"));
  await separator.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  const adjusted = Number(await separator.getAttribute("aria-valuenow"));
  expect(adjusted).toBeGreaterThan(initial);
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible();

  await page.reload();
  await page.getByTestId("open-studio").click();
  await expect(page.getByRole("separator").first()).toHaveAttribute("aria-valuenow", String(adjusted));

  await page.getByRole("button", { name: "视图", exact: true }).click();
  await page.getByRole("menuitem", { name: "折叠左侧栏" }).click();
  await expect(page.getByRole("button", { name: "展开左侧栏" })).toBeVisible();
  await page.getByRole("button", { name: "展开左侧栏" }).click();
  await expect(page.getByRole("separator").first()).toBeVisible();
  await page.getByRole("button", { name: "视图", exact: true }).click();
  await page.getByRole("menuitem", { name: "恢复默认布局" }).click();
  await expect(page.getByRole("separator").first()).toHaveAttribute("aria-valuenow", "260");
});

test("workbench: 波形选区、缩放与频谱图渲染", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await loadFixtureAndDiagnose(page);
  const waveform = page.locator(".waveform__stage").first();
  await expect(waveform).toBeVisible();
  const box = await waveform.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 6 });
    await page.mouse.up();
  }
  await expect(page.getByTestId("waveform-summary")).toContainText("选区");
  const beforeZoom = await page.getByTestId("waveform-summary").textContent();
  await page.getByRole("button", { name: "放大" }).click();
  await expect(page.getByTestId("waveform-summary")).not.toHaveText(beforeZoom ?? "");

  await page.getByRole("radio", { name: "频谱图", exact: true }).click();
  await expect(page.locator(".spectrogram__stage").first()).toBeVisible({ timeout: 60000 });
  await expect(page.getByTestId("spectrogram-summary").first()).toContainText("FFT", { timeout: 60000 });
  await expect(page.getByTestId("spectrogram-summary").first()).toContainText("帧");
});

test("workbench: 360/768/1280 下可视化与面板不产生横向滚动", async ({ page }) => {
  for (const width of [360, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await openApp(page);
    await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
    await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
    await expect(page.locator(".waveform__stage").first()).toBeVisible();
  }
});
