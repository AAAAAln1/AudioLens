/**
 * 流式大文件播放：容量协商走流式分块，播放/定位/A/B 不创建整段 AudioBuffer。
 *
 * 通过注入受限 performance.memory 触发流式路径，生成 90 秒 WAV 走真实 UI。
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { encodeWav } from "../../src/core/audio/wav-encode";
import { openApp } from "./helpers";

const SR = 48000;
const SECONDS = 90;
const FRAMES = SR * SECONDS;
const FIXTURE = path.resolve("artifacts/generated/streaming-90s.wav");

test.setTimeout(900000);

/**
 * 生成或复用 90 秒双声道 WAV。
 *
 * @returns 文件路径
 */
function ensureFixture(): string {
  fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
  if (fs.existsSync(FIXTURE) && fs.statSync(FIXTURE).size > 44) {
    return FIXTURE;
  }
  const left = new Float32Array(FRAMES);
  const right = new Float32Array(FRAMES);
  for (let index = 0; index < FRAMES; index += 1) {
    const value = 0.2 * Math.sin((2 * Math.PI * 440 * index) / SR);
    left[index] = value;
    right[index] = -value;
  }
  const bytes = encodeWav([left, right], { sampleRate: SR, bitDepth: 16 });
  fs.writeFileSync(FIXTURE, bytes);
  return FIXTURE;
}

/**
 * 解析 "m:ss.s" 时间文本为秒。
 *
 * @param text 时间文本
 * @returns 秒
 */
function parseTime(text: string): number {
  const match = /(\d+):(\d+(?:\.\d+)?)/.exec(text);
  if (!match) {
    return Number.NaN;
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

test("streaming: 大文件播放、定位与 A/B 不创建整段 AudioBuffer", async ({ page }) => {
  const fixture = ensureFixture();
  await page.addInitScript(() => {
    Object.defineProperty(performance, "memory", {
      configurable: true,
      value: {
        jsHeapSizeLimit: 128 * 1024 * 1024,
        totalJSHeapSize: 8 * 1024 * 1024,
        usedJSHeapSize: 8 * 1024 * 1024,
      },
    });
    const holder = window as unknown as { __createBufferCalls: number; __longTasks: PerformanceEntry[] };
    holder.__createBufferCalls = 0;
    holder.__longTasks = [];
    const contextProto = AudioContext.prototype as unknown as {
      createBuffer: (...args: unknown[]) => AudioBuffer;
    };
    const original = contextProto.createBuffer;
    contextProto.createBuffer = function createBuffer(...args: unknown[]): AudioBuffer {
      holder.__createBufferCalls += 1;
      return original.apply(this, args);
    };
    if (typeof PerformanceObserver !== "undefined") {
      new PerformanceObserver((list) => {
        holder.__longTasks.push(...list.getEntries());
      }).observe({ entryTypes: ["longtask"] });
    }
  });

  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));

  await openApp(page);
  const importStarted = Date.now();
  await page.locator("#audiolens-file-input").setInputFiles(fixture);
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 300000 });
  await expect(page.locator(".diagnosis-summary")).toBeVisible({ timeout: 300000 });
  const importMs = Date.now() - importStarted;
  const sidebar = await page.locator(".sidebar").innerText();
  expect(sidebar).toContain("流式分块");

  // 播放并确认时间前进（限定底部传输条，避免与验证页 A/B 播放器同名按钮冲突）。
  const transport = page.locator(".transport").first();
  await transport.getByRole("button", { name: "播放", exact: true }).click();
  await page.waitForTimeout(1200);
  await expect(transport.getByRole("button", { name: "暂停", exact: true })).toBeVisible();
  const playTimeText = (await page.locator(".transport__time").first().innerText()).trim();
  expect(parseTime(playTimeText)).toBeGreaterThan(0);
  await transport.getByRole("button", { name: "暂停", exact: true }).click();

  // 暂停后点击波形定位到约 60%。
  const stage = page.locator(".waveform__stage").first();
  const box = await stage.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    await stage.click({ position: { x: box.width * 0.6, y: box.height * 0.5 } });
  }
  await page.waitForTimeout(400);
  const playheadText = (await page.locator(".waveform__readout").first().innerText()).trim();
  const seekTimeText = (await page.locator(".transport__time").first().innerText()).trim();
  const seekSeconds = parseTime(seekTimeText);
  expect(parseTime(playheadText)).toBeGreaterThan(SECONDS * 0.45);
  expect(seekSeconds).toBeGreaterThan(SECONDS * 0.45);
  expect(seekSeconds).toBeLessThan(SECONDS * 0.75);

  // 用浏览器时间戳区分切换参数页和实际处理，避免异步送达的长任务跨阶段计数。
  const navigationStart = await page.evaluate(() => performance.now());
  await page.getByRole("button", { name: "进入参数", exact: true }).click();
  await expect(page.getByRole("heading", { name: "参数", level: 2, exact: true })).toBeVisible();
  const processStarted = await page.evaluate(() => performance.now());
  await page.getByRole("button", { name: "应用并生成", exact: true }).click();
  // 用 CSS 选择器等待处理完成：getByRole 轮询需要遍历整棵 DOM 计算可访问角色，
  // 自身会制造长任务，污染处理阶段的 longtask 观测。
  await page.waitForSelector("[data-testid='process-chain']", { timeout: 600000 });
  // 先取长任务样本，再做 getByRole 断言：后者轮询整棵 DOM 计算可访问角色，会自造长任务。
  const processEnded = await page.evaluate(() => performance.now());
  const processMs = Math.round(processEnded - processStarted);
  await expect(page.getByRole("heading", { name: "处理前后对比", level: 2 })).toBeVisible({ timeout: 600000 });

  // A/B：处理后 B 与原声 A 均激活，播放仍可用。
  const bButton = page.getByRole("radio", { name: "处理后 B", exact: true }).first();
  await expect(bButton).toBeVisible();
  await bButton.click();
  await expect(bButton).toHaveAttribute("aria-checked", "true");
  const aButton = page.getByRole("radio", { name: "原声 A", exact: true }).first();
  await aButton.click();
  await expect(aButton).toHaveAttribute("aria-checked", "true");
  await page.locator(".transport").first().getByRole("button", { name: "播放", exact: true }).click();
  await page.waitForTimeout(800);
  await expect(page.locator(".transport").first().getByRole("button", { name: "暂停", exact: true })).toBeVisible();
  await page.locator(".transport").first().getByRole("button", { name: "暂停", exact: true }).click();

  const state = await page.evaluate(() => {
    const holder = window as unknown as { __createBufferCalls: number };
    return { createBufferCalls: holder.__createBufferCalls };
  });
  const { navigationLongTasks, longTasks } = await page.evaluate(
    ({ start, apply, end }) => {
      const tasks = (window as unknown as { __longTasks: PerformanceEntry[] }).__longTasks;
      const durations = (from: number, to: number) =>
        tasks.filter((task) => task.startTime >= from && task.startTime < to).map((task) => Math.round(task.duration));
      return { navigationLongTasks: durations(start, apply), longTasks: durations(apply, end) };
    },
    { start: navigationStart, apply: processStarted, end: processEnded },
  );
  const maxLongTask = Math.max(0, ...longTasks);

  const report = {
    fixture: path.relative(process.cwd(), fixture),
    fileBytes: fs.statSync(fixture).size,
    durationSeconds: SECONDS,
    importMs,
    processMs,
    capacity: "流式分块",
    playTimeText,
    playheadText,
    seekTimeText,
    seekSeconds,
    createBufferCalls: state.createBufferCalls,
    navigationLongTasks,
    longTasks,
    maxLongTask,
    consoleErrors,
    pass:
      sidebar.includes("流式分块") &&
      Number.isFinite(seekSeconds) &&
      state.createBufferCalls === 0 &&
      maxLongTask <= 50 &&
      consoleErrors.length === 0,
  };
  fs.mkdirSync(path.resolve("artifacts/perf"), { recursive: true });
  fs.writeFileSync(
    path.resolve("artifacts/perf/streaming-playback.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );

  expect(state.createBufferCalls, "流式路径不得创建整段 AudioBuffer").toBe(0);
  expect(maxLongTask, `处理阶段长任务：${longTasks.join(",")}`).toBeLessThanOrEqual(50);
  expect(consoleErrors).toEqual([]);
  expect(report.pass).toBe(true);
});
