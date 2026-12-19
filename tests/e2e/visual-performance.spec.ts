/**
 * 可视化首帧性能：波形 ≤200ms、频谱图 ≤300ms（从组件挂载到首帧绘制完成）。
 *
 * 通过性能标记读取真实时延，结果写入 artifacts/perf/visual.json。
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { openApp } from "./helpers";

test.setTimeout(180000);

/**
 * 读取两个标记的时间差。
 *
 * @param page 页面
 * @param mount 挂载标记名
 * @param frame 首帧标记名
 * @returns 毫秒差
 */
async function markDelta(page: import("@playwright/test").Page, mount: string, frame: string): Promise<number> {
  const times = await page.evaluate(
    ([mountName, frameName]) => {
      const marks = performance.getEntriesByType("mark");
      const mountMark = marks.find((entry) => entry.name === mountName);
      const frameMark = marks.find((entry) => entry.name === frameName);
      return { mount: mountMark?.startTime ?? Number.NaN, frame: frameMark?.startTime ?? Number.NaN };
    },
    [mount, frame] as const,
  );
  return times.frame - times.mount;
}

test("visual: 波形与频谱图首帧满足阈值", async ({ page }) => {
  await openApp(page);
  await page.evaluate(() => performance.clearMarks());

  await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await page.waitForFunction(
    () => performance.getEntriesByName("audiolens:waveform-first-frame").length > 0,
    undefined,
    {
      timeout: 60000,
    },
  );
  const waveformMs = await markDelta(page, "audiolens:waveform-mount", "audiolens:waveform-first-frame");
  expect(waveformMs, `波形首帧 ${waveformMs.toFixed(1)}ms`).toBeGreaterThan(0);
  expect(waveformMs).toBeLessThanOrEqual(200);

  // 复合模式默认同时渲染波形与频谱图；先切到「波形」卸载频谱图，再切回「频谱图」重新计时。
  await page.getByRole("radio", { name: "波形", exact: true }).click();
  await page.evaluate(() => performance.clearMarks());
  await page.getByRole("radio", { name: "频谱图", exact: true }).click();
  await page.waitForFunction(
    () => performance.getEntriesByName("audiolens:spectrogram-first-frame").length > 0,
    undefined,
    { timeout: 60000 },
  );
  const spectrogramMs = await markDelta(page, "audiolens:spectrogram-mount", "audiolens:spectrogram-first-frame");
  expect(spectrogramMs, `频谱图首帧 ${spectrogramMs.toFixed(1)}ms`).toBeGreaterThan(0);
  expect(spectrogramMs).toBeLessThanOrEqual(300);

  const report = {
    waveformMs: Number(waveformMs.toFixed(1)),
    spectrogramMs: Number(spectrogramMs.toFixed(1)),
    thresholds: { waveformMs: 200, spectrogramMs: 300 },
    pass: waveformMs <= 200 && spectrogramMs <= 300,
  };
  fs.mkdirSync(path.resolve("artifacts/perf"), { recursive: true });
  fs.writeFileSync(path.resolve("artifacts/perf/visual.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  expect(report.pass).toBe(true);
});
