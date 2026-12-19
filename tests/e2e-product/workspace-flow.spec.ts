import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

test("workspace: 回退文件输入、统计与目录入口", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "工作区" }).first().click();
  await expect(page.getByRole("heading", { name: "工作区" })).toBeVisible();
  const classroom = path.join(process.cwd(), "tests/fixtures/input/classroom.wav");
  const interview = path.join(process.cwd(), "tests/fixtures/input/interview.wav");
  await page.locator('[data-testid="workspace-file-input"]').setInputFiles([classroom, interview]);
  await expect(page.locator('[data-testid="workspace-files"]')).toContainText("classroom.wav", { timeout: 10000 });
  await expect(page.locator('[data-testid="workspace-files"]')).toContainText("interview.wav");
  await expect(page.locator('[data-testid="workspace-stats"]')).toContainText("2 个文件");
  await expect(page.locator('[data-testid="workspace-directory-input"]')).toHaveCount(1);
  await page.getByRole("button", { name: "创建输出目录" }).click();
  await expect(page.getByText("回退路径不支持创建输出目录")).toBeVisible();
});

test("workspace: 原文件未被覆盖", async ({ page }) => {
  const classroom = path.join(process.cwd(), "tests/fixtures/input/classroom.wav");
  const before = createHash("sha256").update(fs.readFileSync(classroom)).digest("hex");
  await page.goto("/");
  await page.getByRole("button", { name: "工作区" }).first().click();
  await page.locator('[data-testid="workspace-file-input"]').setInputFiles([classroom]);
  await expect(page.locator('[data-testid="workspace-files"]')).toContainText("classroom.wav", { timeout: 10000 });
  const after = createHash("sha256").update(fs.readFileSync(classroom)).digest("hex");
  expect(after).toBe(before);
});

test("workspace: 批量处理并逐文件下载，汇总真实结果", async ({ page }) => {
  const classroom = path.join(process.cwd(), "tests/fixtures/input/classroom.wav");
  const interview = path.join(process.cwd(), "tests/fixtures/input/interview.wav");
  const downloads: string[] = [];
  page.on("download", (download) => {
    downloads.push(download.suggestedFilename());
  });
  await page.goto("/");
  await page.getByRole("button", { name: "工作区" }).first().click();
  await page.locator('[data-testid="workspace-file-input"]').setInputFiles([classroom, interview]);
  await expect(page.locator('[data-testid="workspace-files"]')).toContainText("classroom.wav", { timeout: 10000 });
  await page.getByTestId("workspace-start").click();
  await expect(page.getByTestId("workspace-summary")).toContainText("批量处理完成", { timeout: 180000 });
  await expect(page.getByTestId("workspace-summary")).toContainText("2 / 2");
  await expect.poll(() => downloads.length, { timeout: 30000 }).toBe(2);
  expect(downloads).toContain("classroom-audiolens.wav");
  expect(downloads).toContain("interview-audiolens.wav");
});
