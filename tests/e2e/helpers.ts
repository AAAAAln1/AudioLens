/**
 * 端到端测试公共步骤。
 */
import path from "node:path";
import { expect, type Page } from "@playwright/test";

/** 应用标题。 */
export const APP_TITLE = "声镜 · 音频听诊台";

/** 预制样片按钮文案。 */
export const SAMPLE_LABEL = "Melodic Dubstep";

/** 打开应用选项。 */
export interface OpenAppOptions {
  /** 是否允许新手引导自动开始；默认关闭，避免气泡遮挡其它用例的点击。 */
  readonly guide?: boolean;
}

/**
 * 打开应用。
 *
 * @param page 页面
 * @param options 选项
 */
export async function openApp(page: Page, options: OpenAppOptions = {}): Promise<void> {
  if (options.guide !== true) {
    // 先写入偏好：把新手引导标记为已完成，气泡不遮挡交互（引导用例显式传 guide: true）。
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "audiolens.ui.v1",
        JSON.stringify({
          version: 1,
          mode: "simple",
          tourDone: true,
          dismissedHints: [],
          dismissedExplainers: [],
        }),
      );
    });
  }
  await page.goto("/");
  await expect(page.getByRole("heading", { name: APP_TITLE, level: 1 })).toBeVisible();
}

/**
 * 上传测试夹具并等待诊断完成。
 *
 * 夹具为 1 秒合成 WAV，与预制样片解耦，保证端到端耗时与指标断言稳定。
 *
 * @param page 页面
 * @param fixture 夹具名（tests/fixtures/input/<fixture>.wav）
 */
export async function loadFixtureAndDiagnose(
  page: Page,
  fixture = "classroom",
  options: OpenAppOptions = {},
): Promise<void> {
  await openApp(page, options);
  await page.setInputFiles("#audiolens-file-input", path.resolve(`tests/fixtures/input/${fixture}.wav`));
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await expect(page.locator(".diagnosis-summary")).toBeVisible();
}

/**
 * 加载预制样片并等待诊断完成。
 *
 * @param page 页面
 * @param sample 样片按钮名
 */
export async function loadSampleAndDiagnose(page: Page, sample = SAMPLE_LABEL): Promise<void> {
  await openApp(page);
  await page.getByRole("button", { name: sample, exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await expect(page.locator(".diagnosis-summary")).toBeVisible();
}

/**
 * 进入参数视图。
 *
 * @param page 页面
 */
export async function enterParameters(page: Page): Promise<void> {
  await page.getByRole("button", { name: "进入参数", exact: true }).click();
  await expect(page.getByRole("heading", { name: "参数", level: 2, exact: true })).toBeVisible();
}

/**
 * 应用参数并等待验证页。
 *
 * @param page 页面
 * @param format 素材对应的主导出格式
 */
export async function applyAndVerify(page: Page, format: "WAV" | "MP4" = "WAV"): Promise<void> {
  await page.getByRole("button", { name: "应用并生成", exact: true }).click();
  await expect(page.getByRole("heading", { name: "处理前后对比", level: 2 })).toBeVisible({ timeout: 180000 });
  const name = format === "MP4" ? "导出增强版 MP4" : "下载 WAV";
  await expect(page.getByRole("button", { name, exact: true }).first()).toBeVisible();
}

/**
 * 断言页面无横向滚动。
 *
 * @param page 页面
 */
export async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const root = document.documentElement;
    return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth };
  });
  expect(overflow.scrollWidth, `横向滚动：${overflow.scrollWidth} > ${overflow.clientWidth}`).toBeLessThanOrEqual(
    overflow.clientWidth + 1,
  );
}
