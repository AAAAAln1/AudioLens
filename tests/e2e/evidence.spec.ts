import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { applyAndVerify, enterParameters, openApp } from "./helpers";

const outputDir = path.resolve("artifacts/evidence/screenshots");
const names = ["01-import.png", "02-diagnosis.png", "03-parameters.png", "04-verify.png", "05-export.png"];
/** 追加截图（暗色控制台 / 专业模式 / Agent 待确认 / 新手引导）。 */
const extraNames = ["06-console-dark.png", "07-parameters-pro.png", "08-agent-pending.png", "09-guide-tour.png"];

/**
 * 读取 PNG 尺寸。
 *
 * @param file 文件
 * @returns 宽高
 */
function pngSize(file: string): { width: number; height: number } {
  const buffer = fs.readFileSync(file);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * 等待两帧，确保 Canvas 完成绘制。
 *
 * @param page 页面
 */
async function waitForPaint(page: import("@playwright/test").Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );
}

test.beforeAll(() => {
  fs.mkdirSync(outputDir, { recursive: true });
  for (const name of [...names, ...extraNames]) {
    const file = path.join(outputDir, name);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }
});

test("evidence: 生成 5 张 1280×720 证据截图", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openApp(page);
  await expect(page.getByRole("button", { name: "Melodic Dubstep", exact: true }).first()).toBeVisible();
  await page.screenshot({ path: path.join(outputDir, names[0] ?? ""), animations: "disabled" });

  await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await expect(page.locator(".spectrum-chart canvas")).toBeVisible();
  await waitForPaint(page);
  await page.screenshot({ path: path.join(outputDir, names[1] ?? ""), animations: "disabled" });

  await enterParameters(page);
  await expect(page.locator(".parameter-panel")).toBeVisible();
  await page.screenshot({ path: path.join(outputDir, names[2] ?? ""), animations: "disabled" });

  await applyAndVerify(page);
  await expect(page.getByText("等响度对齐").first()).toBeVisible();
  await expect(page.getByTestId("spectrogram-summary").first()).toContainText("FFT");
  await waitForPaint(page);
  await page.screenshot({ path: path.join(outputDir, names[3] ?? ""), animations: "disabled" });

  await page.locator(".export-panel").scrollIntoViewIfNeeded();
  await expect(page.getByRole("button", { name: "下载 WAV", exact: true }).first()).toBeVisible();
  await page.screenshot({ path: path.join(outputDir, names[4] ?? ""), animations: "disabled" });

  for (const name of names) {
    const file = path.join(outputDir, name);
    expect(fs.existsSync(file), `缺少截图 ${name}`).toBe(true);
    const size = pngSize(file);
    expect(size.width).toBe(1280);
    expect(size.height).toBe(720);
  }
});

test("evidence: 生成 4 张附加截图（暗色控制台 / 专业模式 / Agent 待确认 / 新手引导）", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await openApp(page, { guide: true });

  // 09：新手引导（重新开始后自动跳到诊断步骤）。
  await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await expect(page.locator('[data-testid="guide-tour"]')).toBeVisible({ timeout: 15000 });
  await page.screenshot({ path: path.join(outputDir, extraNames[3] ?? ""), animations: "disabled" });
  await page.getByTestId("guide-tour-skip").click();
  await page.getByRole("radio", { name: "波形", exact: true }).click();
  await waitForPaint(page);
  await page.screenshot({ path: path.join(outputDir, extraNames[0] ?? ""), animations: "disabled" });

  // 07：专业模式参数面板。
  await enterParameters(page);
  await page.getByRole("button", { name: "展开全部参数" }).first().click();
  await page.getByTestId("preset-gallery").scrollIntoViewIfNeeded();
  await expect(page.locator(".parameter-panel")).toBeVisible();
  await page.screenshot({ path: path.join(outputDir, extraNames[1] ?? ""), animations: "disabled" });

  // 08：Agent 待确认（执行前确认模式下提交一次修改）。
  await page.getByRole("switch", { name: "执行前确认" }).click();
  await page.locator("#agent-input").fill("让声音更清楚一点");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByTestId("agent-select-1")).toBeVisible({ timeout: 30000 });
  await page.getByTestId("agent-select-1").click();
  await expect(page.getByTestId("agent-apply-whole")).toBeEnabled();
  await expect(page.locator('[data-testid^="agent-transaction-"]')).toHaveCount(0);
  await page.screenshot({ path: path.join(outputDir, extraNames[2] ?? ""), animations: "disabled" });

  for (const name of extraNames) {
    const file = path.join(outputDir, name);
    expect(fs.existsSync(file), `缺少截图 ${name}`).toBe(true);
    const size = pngSize(file);
    expect(size.width).toBe(1280);
    expect(size.height).toBe(720);
  }
});
