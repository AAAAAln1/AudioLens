import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { loadFixtureAndDiagnose } from "./helpers";

function watchNativeDialogs(page: Page): string[] {
  const dialogs: string[] = [];
  // 记录并关闭原生弹窗，避免浏览器阻塞后续断言。
  page.on("dialog", async (dialog) => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    await dialog.dismiss();
  });
  return dialogs;
}

test("换歌先展示新旧文件，取消保留诊断，确认后诊断新音频", async ({ page }) => {
  const nativeDialogs = watchNativeDialogs(page);
  await loadFixtureAndDiagnose(page);
  const input = page.getByTestId("import-input");
  const next = path.resolve("tests/fixtures/input/voice.wav");
  const dialog = page.getByRole("dialog", { name: "更换当前音频？" });
  const current = page.locator(".sidebar__info dd[title]").first();
  const summary = page.locator(".diagnosis-summary");
  await expect(current).toHaveText("classroom.wav");
  const original = await summary.innerText();

  await input.setInputFiles(next);
  await expect(dialog.locator("bdi")).toHaveText(["classroom.wav", "voice.wav"]);
  await expect(dialog.getByTestId("session-cancel")).toBeFocused();
  await dialog.getByTestId("session-cancel").click();
  await expect(dialog).toBeHidden();
  await expect(current).toHaveText("classroom.wav");
  await expect(summary).toHaveText(original, { useInnerText: true });

  await input.setInputFiles(next);
  await dialog.getByRole("button", { name: "更换音频" }).click();
  await expect(dialog).toBeHidden();
  await expect(current).toHaveText("voice.wav");
  await expect(summary).toBeVisible();
  await expect(summary).not.toHaveText(original, { useInnerText: true });
  expect(nativeDialogs).toEqual([]);
});

test("窄屏可查看长文件名，点击遮罩不会换歌", async ({ page }) => {
  await loadFixtureAndDiagnose(page);
  await page.setViewportSize({ width: 320, height: 568 });
  const name = `${"乐队现场录音混音版".repeat(10)}.wav`;
  await page.getByTestId("import-input").setInputFiles({ name, mimeType: "audio/wav", buffer: Buffer.alloc(12) });
  const dialog = page.locator(".session-dialog");
  await expect(dialog.locator(".session-dialog__file bdi")).toHaveAttribute("title", name);
  await expect(dialog.getByTestId("session-confirm")).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.locator(".al-dialog-backdrop").click({ position: { x: 4, y: 4 } });
  await expect(dialog).toBeHidden();
  await expect(page.locator(".diagnosis-summary")).toBeVisible();
});

test("复位框双向循环焦点，Esc 取消归还焦点，确认后返回导入页", async ({ page }) => {
  const nativeDialogs = watchNativeDialogs(page);
  await loadFixtureAndDiagnose(page);
  const reset = page.getByTestId("reset-demo");
  const dialog = page.getByRole("dialog", { name: "复位工作台？" });
  const confirm = dialog.getByTestId("session-confirm");
  await reset.click();
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect(dialog).toContainText("classroom.wav");
  await expect(dialog.getByTestId("session-cancel")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "关闭" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(reset).toBeFocused();
  await expect(page.locator(".diagnosis-summary")).toBeVisible();

  await reset.click();
  await expect(dialog).toContainText("classroom.wav");
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("button", { name: "导入音频或视频", exact: true })).toBeVisible();
  await expect(page.locator(".diagnosis-summary")).toBeHidden();
  await expect(page.getByTitle("classroom.wav", { exact: true })).toHaveCount(0);
  expect(nativeDialogs).toEqual([]);
});
