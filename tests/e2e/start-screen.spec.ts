import path from "node:path";
import { expect, test } from "@playwright/test";
import { expectNoHorizontalScroll, openApp } from "./helpers";

test("新手路径可用键盘导入、一键增强、切换 A/B 并下载 WAV", async ({ page }) => {
  await openApp(page);
  const pick = page.getByRole("button", { name: "导入音频或视频", exact: true });
  await pick.focus();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), pick.press("Enter")]);
  await chooser.setFiles(path.resolve("tests/fixtures/input/classroom.wav"));
  const summary = page.locator(".diagnosis-summary");
  await expect(summary).toBeInViewport();
  await expect(page.locator(".diagnosis-stage .diagnosis-summary")).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".view--diagnosis .diagnosis-summary")).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator(".diagnosis-stage .diagnosis-summary")).toBeInViewport();
  await expect(summary).toHaveCount(1);
  await expect(page.locator(".track-preview__hint")).toBeVisible();
  const group = page.locator(".finding-group").first();
  await expect(group.locator("li")).toHaveCount(2);
  await group.getByRole("button").click();
  expect(await group.locator("li").count()).toBeGreaterThan(2);
  await group.getByRole("button").click();
  await expect(group.locator("li")).toHaveCount(2);
  await expect(page.locator(".console__right")).toBeHidden();
  await page.getByTestId("agent-toggle").click();
  await expect(page.locator("#agent-input")).toBeVisible();
  await page.getByTestId("diagnosis-enhance").click();
  const tracks = page.locator(".ab-player__track-button");
  await expect(tracks).toHaveCount(2);
  await expect(page.locator("#agent-input")).toBeVisible();
  await expect(page.locator(".track-preview")).toHaveCount(0);
  for (const index of [0, 1]) {
    await tracks.nth(index).click();
    await expect(tracks.nth(index)).toHaveAttribute("aria-pressed", "true");
  }
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "下载 WAV", exact: true }).first().click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.wav$/i);
  expect(await download.failure()).toBeNull();
});

test("专业工作台导入后保留三栏布局", async ({ page }) => {
  await openApp(page);
  await page.getByTestId("open-studio").click();
  await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
  await expect(page.getByTestId("diagnosis-enhance")).toBeInViewport();
  await expect(page.locator(".console__left")).toBeVisible();
  await expect(page.locator(".console__right")).toBeVisible();
  await expect(page.locator(".waveform__stage").first()).toBeVisible();
});

test("新手诊断概览与详情共用实测区间，引导不覆盖信号", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openApp(page, { guide: true });
  await page.getByRole("button", { name: "体验样片", exact: true }).click();
  const guide = page.getByTestId("guide-tour");
  await expect(guide).toBeInViewport({ timeout: 60000 });
  await expect(page.locator(".diagnosis-stage .guide-tour")).toHaveCount(1);
  await expect(guide.getByRole("button", { name: "调音助手 → 更清晰 → 发送" })).toBeInViewport();
  await expect(page.locator(".waveform__stage")).toBeInViewport();
  await page.getByRole("radio", { name: "复合", exact: true }).click();
  const flag = page.locator(".spectrogram__flag");
  await expect(flag).toContainText("150–400 Hz");
  await expect(page.locator(".spectrogram__flag-range")).toBeInViewport();
  await flag.click();
  await expect(page.locator(".spectrogram__flag-range")).toHaveCount(0);
  await flag.press("Enter");
  await expect(flag).toHaveAttribute("aria-pressed", "true");
  const report = page.locator(".diagnosis-link");
  await expect(report).toBeInViewport();
  await report.click();
  await expect(page.locator(".spectrum-chart__window")).toBeInViewport();
  await expect(page.locator(".spectrum-panel .spectrum-chart__band")).toHaveText("150–400 Hz");
  const probe = page.getByRole("slider", { name: "与参考值的偏差" });
  await probe.press("End");
  await expect(probe).toHaveAttribute("aria-valuetext", /9000–20000 Hz/);
  await page.getByRole("button", { name: "展开概览" }).click();
  await expect(page.locator(".waveform__stage")).toBeInViewport();
  await page.getByRole("button", { name: "详情", exact: true }).click();
  await expect(page.getByTestId("capacity-label")).toBeVisible();
  await page.getByRole("button", { name: "样片、预设与处理链" }).click();
  await expect(page.locator(".sidebar__modules")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".view--diagnosis .guide-tour")).toBeVisible();
  await expect(page.getByTestId("diagnosis-enhance")).toBeInViewport();
  await page.getByRole("button", { name: "进入参数", exact: true }).click();
  await expect(guide).toHaveCount(0);
});

test("移动端菜单能关闭、恢复焦点并打开批量工作区", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  const more = page.locator(".start-menu__more");
  const work = page.getByRole("button", { name: "批量工作区" });
  await more.click();
  await expect(work).toBeInViewport();
  await work.press("Escape");
  await expect(more).toBeFocused();
  await expect(work).toBeHidden();
  await more.click();
  await page.locator(".stage-title").click();
  await expect(work).toBeHidden();
  await more.press("Enter");
  await work.click();
  await expect(page.getByTestId("workspace-root")).toBeVisible();
});

test("首屏尺寸、减少动态效果、工作台及工作区往返", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openApp(page);
  for (const [width, height] of [
    [320, 568],
    [360, 800],
    [390, 844],
    [768, 1024],
    [1280, 720],
    [1920, 1080],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expectNoHorizontalScroll(page);
    await expect(page.locator(".stage-key--select")).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".stage-key--demo")).toBeInViewport({ ratio: 1 });
    expect(await page.locator(".console__view").evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
  }
  await expect(page.locator(".stage-title__slice")).toHaveCSS("animation-iteration-count", "1");
  await page.getByTestId("open-studio").click();
  await expect(page.getByRole("heading", { name: "导入音频或视频", level: 2 })).toBeVisible();
  await expect(page.getByTestId("showcase").getByRole("button", { name: "Melodic Dubstep" })).toBeVisible();
  await page.getByRole("button", { name: "返回首页" }).click();
  await page.getByRole("button", { name: "批量工作区" }).click();
  await expect(page.getByTestId("workspace-root")).toBeVisible();
  await page.getByRole("button", { name: "返回首页" }).click();
  await expect(page.locator(".stage-key--select")).toBeFocused();
});
