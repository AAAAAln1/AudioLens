import { expect, test } from "@playwright/test";

/**
 * 在页面内构造一个最小 WAV 文件。
 *
 * @param name 文件名
 * @param type MIME
 * @returns 结果
 */
async function dropFile(
  page: import("@playwright/test").Page,
  name: string,
  type: string,
  buildWav: boolean,
): Promise<boolean> {
  return page.evaluate(
    ({ fileName, mime, wav }) => {
      const sampleRate = 8000;
      const frames = 8000;
      let bytes: Uint8Array;
      if (wav) {
        const buffer = new ArrayBuffer(44 + frames * 2);
        const view = new DataView(buffer);
        const ascii = (offset: number, text: string): void => {
          for (let i = 0; i < text.length; i += 1) {
            view.setUint8(offset + i, text.charCodeAt(i));
          }
        };
        ascii(0, "RIFF");
        view.setUint32(4, 36 + frames * 2, true);
        ascii(8, "WAVE");
        ascii(12, "fmt ");
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        ascii(36, "data");
        view.setUint32(40, frames * 2, true);
        for (let i = 0; i < frames; i += 1) {
          view.setInt16(44 + i * 2, Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 440) * 8000), true);
        }
        bytes = new Uint8Array(buffer);
      } else {
        bytes = new TextEncoder().encode("not audio");
      }
      const file = new File([bytes], fileName, { type: mime });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      const root = document.querySelector('[data-testid="workspace-root"]');
      if (!root) {
        return false;
      }
      root.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }));
      const dropEvent = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer });
      const notCancelled = root.dispatchEvent(dropEvent);
      return notCancelled;
    },
    { fileName: name, mime: type, wav: buildWav },
  );
}

test("workspace-drop: 拖入音频不跳转，工作区内出现播放器", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "工作区" }).first().click();
  await expect(page.getByRole("heading", { name: "工作区" })).toBeVisible();

  const before = page.url();
  const notCancelled = await dropFile(page, "drop-test.wav", "audio/wav", true);

  expect(notCancelled).toBe(false);
  await expect(page.getByTestId("workspace-player")).toBeVisible();
  await expect(page.getByTestId("workspace-player")).toContainText("drop-test.wav");
  await expect(page.getByTestId("workspace-player-toggle")).toBeVisible();
  await expect(page.getByTestId("workspace-player-seek")).toBeVisible();
  await expect(page.getByTestId("workspace-player-volume")).toBeVisible();
  expect(page.url()).toBe(before);
});

test("workspace-drop: 导入页拖入音频同样不跳转", async ({ page }) => {
  await page.goto("/");
  const before = page.url();
  const target = page.getByTestId("workspace-drop");
  expect(await target.count()).toBe(0);

  const notCancelled = await page.evaluate(() => {
    const sampleRate = 8000;
    const frames = 8000;
    const buffer = new ArrayBuffer(44 + frames * 2);
    const view = new DataView(buffer);
    const ascii = (offset: number, text: string): void => {
      for (let i = 0; i < text.length; i += 1) {
        view.setUint8(offset + i, text.charCodeAt(i));
      }
    };
    ascii(0, "RIFF");
    view.setUint32(4, 36 + frames * 2, true);
    ascii(8, "WAVE");
    ascii(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    ascii(36, "data");
    view.setUint32(40, frames * 2, true);
    const file = new File([new Uint8Array(buffer)], "import-drop.wav", { type: "audio/wav" });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const zone = document.querySelector(".drop-zone");
    if (!zone) {
      return true;
    }
    zone.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }));
    const dropEvent = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer });
    return zone.dispatchEvent(dropEvent);
  });

  expect(notCancelled).toBe(false);
  await expect(page.getByText("import-drop.wav").first()).toBeVisible({ timeout: 30000 });
  expect(page.url()).toBe(before);
});

test("workspace-drop: 拖入非音频文件不创建播放器，列表仍更新", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "工作区" }).first().click();
  await expect(page.getByRole("heading", { name: "工作区" })).toBeVisible();

  await dropFile(page, "notes.txt", "text/plain", false);

  await expect(page.getByTestId("workspace-files")).toContainText("notes.txt");
  await expect(page.getByTestId("workspace-player")).toHaveCount(0);
});
