import { spawnSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { applyAndVerify, enterParameters, loadFixtureAndDiagnose } from "./helpers";

test.setTimeout(240000);

test("error-path: 不支持格式显示 UNSUPPORTED_FORMAT", async ({ page }) => {
  await page.goto("/");
  await page.locator("#audiolens-file-input").setInputFiles({
    name: "note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("not audio"),
  });
  await expect(page.getByRole("alert")).toContainText("UNSUPPORTED_FORMAT");
  await expect(page.getByRole("alert")).toContainText("不支持的文件格式");
});

test("error-path: 损坏 WAV 显示 DECODE_FAILED", async ({ page }) => {
  await page.goto("/");
  await page.locator("#audiolens-file-input").setInputFiles({
    name: "broken.wav",
    mimeType: "audio/wav",
    buffer: Buffer.alloc(4096, 7),
  });
  await expect(page.getByRole("alert")).toContainText("DECODE_FAILED");
});

test("error-path: 参数非法时控件拒绝并禁用生成", async ({ page }) => {
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  // 数值控件自带钳制，单值越界不可达；改用交叉约束：preview 模式下 eq.iterations 必须 ≤ 1。
  // 宿主拒绝非法状态（参数保持不变）并显示错误、禁用生成。
  await page.getByRole("button", { name: "专家模式", exact: true }).click();
  await expect(page.locator("#parameter-l3-panel")).toBeVisible();
  const mode = page.locator('[data-param-key="global.processingMode"]');
  await mode.getByRole("radio", { name: "预览", exact: true }).click();
  await expect(page.locator(".parameter-panel__error")).toContainText("参数不合法");
  await expect(page.getByRole("button", { name: "应用并生成", exact: true })).toBeDisabled();

  // 合法编辑清除错误：把迭代轮数从 2 降到 1。
  await page.locator('[data-param-key="eq.iterations"] button[aria-label^="减小"]').click();
  await expect(page.locator(".parameter-panel__error")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "应用并生成", exact: true })).toBeEnabled();
});

test("error-path: LLM 不可用降级模板且参数可用", () => {
  const tsxCli = path.resolve("node_modules/tsx/dist/cli.mjs");
  const runner = path.resolve("tests/e2e/fixtures/llm-fallback-runner.ts");
  const executed = spawnSync(process.execPath, [tsxCli, runner], { encoding: "utf8" });
  expect(executed.status, executed.stderr).toBe(0);
  const parsed = JSON.parse(executed.stdout) as { mode: string; warnings: string[]; valid: boolean };
  expect(parsed.mode).toBe("template");
  expect(parsed.warnings).toContain("LLM_UNAVAILABLE");
  expect(parsed.valid).toBe(true);
});

test("error-path: 处理中取消返回 ready 且无残留状态", async ({ page }) => {
  // 使用 10 秒夹具，给真实点击留出窗口，避免短音频在遮罩入场时已经完成。
  await loadFixtureAndDiagnose(page, "mud-bump");
  await enterParameters(page);
  await page.getByRole("button", { name: "应用并生成", exact: true }).click();
  await expect(page.locator(".progress-overlay__cancel")).toBeVisible({ timeout: 30000 });
  await page.locator(".progress-overlay__cancel").click();
  await expect(page.getByRole("heading", { name: "参数", level: 2, exact: true })).toBeVisible();
  await expect(page.locator(".progress-overlay")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "应用并生成", exact: true })).toBeEnabled();
  await expect(page.locator(".view--verify")).toHaveCount(0);
  await applyAndVerify(page);
});

test("error-path: 导出失败显示 EXPORT_FAILED", async ({ page }) => {
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  await applyAndVerify(page);
  await page.evaluate(() => {
    URL.createObjectURL = () => {
      throw new Error("createObjectURL failed");
    };
  });
  await page.getByRole("button", { name: "下载 WAV", exact: true }).first().click();
  await expect(page.getByRole("alert")).toContainText("EXPORT_FAILED");
  await expect(page.getByRole("alert")).toContainText("导出失败");
});
