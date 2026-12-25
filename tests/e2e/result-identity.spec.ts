import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { decodeWav } from "../../src/core/audio/wav";
import { integratedLufs } from "../../src/core/dsp/loudness";
import { applyAndVerify, enterParameters, loadFixtureAndDiagnose } from "./helpers";

function measureWav(data: Buffer) {
  const { samples, sampleRate } = decodeWav(data);
  return integratedLufs(samples, sampleRate);
}

async function readResult(page: Page) {
  await applyAndVerify(page);
  const download = async (name: string) => {
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name, exact: true }).click(),
    ]);
    return fs.readFileSync(await file.path());
  };
  const wav = await download("下载 WAV");
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.readUInt16LE(34)).toBe(24);
  expect(wav.readUInt32LE(24)).toBe(48000);
  let energy = 0;
  for (let i = 44; i < wav.length; i += 3) energy += (wav.readIntLE(i, 3) / 8388608) ** 2;
  const json = JSON.parse((await download("下载参数 JSON")).toString()) as { params: Record<string, unknown> };
  await page.getByRole("button", { name: "返回参数" }).click();
  return {
    energy,
    lufs: measureWav(wav),
    target: json.params["loudness.targetLufs"],
    preserve: json.params["loudness.preserveInput"],
  };
}

test("同一文件的四个导出时机均核对真实样本、来源和版本", async ({ page }) => {
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  const first = await readResult(page);
  expect(first.target).toMatchObject({ value: -16, source: "default" });
  expect(first.preserve).toMatchObject({ value: true, source: "default" });
  // 课堂原声高于默认目标，保持输入时首份导出以原声响度为准。
  const inputLufs = measureWav(fs.readFileSync("tests/fixtures/input/classroom.wav"));
  expect(inputLufs).toBeGreaterThan(-16);
  expect(first.lufs).toBeCloseTo(inputLufs, 1);
  const files: string[] = [];
  page.on("download", (file) => files.push(file.suggestedFilename()));
  await page.locator('[data-param-key="loudness.targetLufs"] [role=slider]').press("Home");
  await page.keyboard.press("Control+e");
  await page.getByRole("button", { name: "文件", exact: true }).click();
  for (const name of ["下载 WAV", "下载参数 JSON"]) await expect(page.getByRole("menuitem", { name })).toBeDisabled();
  await page.keyboard.press("Escape");
  expect(files).toEqual([]);
  const second = await readResult(page);
  expect(second.target).toMatchObject({ value: -24, source: "user" });
  expect(second.preserve).toMatchObject({ value: false, source: "derived" });
  expect(second.lufs).toBeCloseTo(-24, 1);
  expect(10 * Math.log10(second.energy / first.energy)).toBeCloseTo(-24 - inputLufs, 1);
  await page.getByTestId("undo-button").click();
  const undo = await readResult(page);
  expect(undo.target).toEqual(first.target);
  expect(undo.preserve).toEqual(first.preserve);
  expect(10 * Math.log10(undo.energy / first.energy)).toBeCloseTo(0, 2);
  await page.getByTestId("redo-button").click();
  const third = await readResult(page);
  expect(third.target).toEqual(second.target);
  expect(10 * Math.log10(third.energy / second.energy)).toBeCloseTo(0, 2);
  expect(third.preserve).toEqual(second.preserve);
  expect(files).toHaveLength(6);
});

test("重复试听与正式生成都进入结果页，试听始终不能导出", async ({ page }) => {
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  const back = page.getByRole("button", { name: "返回参数" });
  const wav = page.getByRole("button", { name: "下载 WAV", exact: true }).first();
  for (let i = 0; i < 2; i += 1) {
    await page.getByRole("button", { name: "试听这组参数", exact: true }).click();
    await expect(page.locator(".verdict__warning")).toBeVisible();
    await expect(wav).toBeDisabled();
    await back.click();
  }
  await applyAndVerify(page);
  await expect(wav).toBeEnabled();
  await back.click();
  await applyAndVerify(page);
  await expect(wav).toBeEnabled();
});
