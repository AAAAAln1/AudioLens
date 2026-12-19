import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { enterParameters, openApp } from "./helpers";

test.setTimeout(240000);

test("performance: 浏览器内存与处理吞吐达标", async ({ page }) => {
  const budget = JSON.parse(fs.readFileSync(path.resolve("config/performance-budget.json"), "utf8")) as {
    maxPeakMemoryBytes: number;
    minProcessingSamplesPerTick: number;
  };
  const session = await page.context().newCDPSession(page);
  await session.send("Performance.enable");

  await openApp(page);
  const diagnosisStart = await page.evaluate(() => performance.now());
  await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  const diagnosisEnd = await page.evaluate(() => performance.now());

  await enterParameters(page);
  const processingStart = await page.evaluate(() => performance.now());
  await page.getByRole("button", { name: "应用并生成", exact: true }).click();
  await expect(page.getByRole("heading", { name: "处理前后对比", level: 2 })).toBeVisible({ timeout: 180000 });
  const processingEnd = await page.evaluate(() => performance.now());

  const metricsResponse = (await session.send("Performance.getMetrics")) as {
    metrics: { name: string; value: number }[];
  };
  const heapMetric = metricsResponse.metrics.find((metric) => metric.name === "JSHeapUsedSize");
  const jsHeapUsedBytes = heapMetric?.value ?? 0;
  const totalSamples = 48000 * 2;
  const diagnosisTicks = Math.max(1, diagnosisEnd - diagnosisStart);
  const processingTicks = Math.max(1, processingEnd - processingStart);
  const diagnosisSamplesPerTick = totalSamples / diagnosisTicks;
  const processingSamplesPerTick = totalSamples / processingTicks;
  const pass =
    jsHeapUsedBytes <= budget.maxPeakMemoryBytes &&
    diagnosisSamplesPerTick >= budget.minProcessingSamplesPerTick &&
    processingSamplesPerTick >= budget.minProcessingSamplesPerTick;

  fs.mkdirSync(path.resolve("artifacts/perf"), { recursive: true });
  fs.writeFileSync(
    path.resolve("artifacts/perf/browser.json"),
    `${JSON.stringify(
      {
        jsHeapUsedBytes,
        diagnosisTicks,
        processingTicks,
        diagnosisSamplesPerTick,
        processingSamplesPerTick,
        pass,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  expect(jsHeapUsedBytes, `JSHeapUsedSize=${jsHeapUsedBytes}`).toBeLessThanOrEqual(budget.maxPeakMemoryBytes);
  expect(diagnosisSamplesPerTick, `诊断采样/毫秒=${diagnosisSamplesPerTick}`).toBeGreaterThanOrEqual(
    budget.minProcessingSamplesPerTick,
  );
  expect(processingSamplesPerTick, `处理采样/毫秒=${processingSamplesPerTick}`).toBeGreaterThanOrEqual(
    budget.minProcessingSamplesPerTick,
  );
  expect(pass).toBe(true);
});
