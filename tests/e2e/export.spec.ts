import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { applyAndVerify, enterParameters, loadFixtureAndDiagnose } from "./helpers";

test("export: WAV 与参数 JSON 下载且文件头正确", async ({ page }) => {
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  await applyAndVerify(page);

  const [wavDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "下载 WAV", exact: true }).first().click(),
  ]);
  expect(wavDownload.suggestedFilename()).toBe("classroom-audiolens.wav");
  const wavPath = await wavDownload.path();
  expect(wavPath).not.toBeNull();
  const wav = fs.readFileSync(wavPath ?? "");
  expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
  expect(wav.subarray(12, 16).toString("ascii")).toBe("fmt ");
  expect(wav.subarray(36, 40).toString("ascii")).toBe("data");
  expect(wav.readUInt16LE(20)).toBe(1);
  expect(wav.readUInt16LE(22)).toBe(2);
  expect(wav.readUInt32LE(24)).toBe(48000);
  expect(wav.readUInt16LE(34)).toBe(24);
  const dataLength = wav.readUInt32LE(40);
  expect(dataLength).toBe(wav.length - 44);
  expect(dataLength % (2 * 3)).toBe(0);

  const [jsonDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "下载参数 JSON", exact: true }).first().click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toBe("classroom-params.json");
  const jsonPath = await jsonDownload.path();
  expect(jsonPath).not.toBeNull();
  const parsed = JSON.parse(fs.readFileSync(jsonPath ?? "", "utf8")) as {
    schemaVersion: number;
    name: string;
    createdBy: string;
    params: Record<string, { value: unknown; source: string; reason: string | null }>;
  };
  expect(parsed.schemaVersion).toBe(1);
  expect(parsed.name).toBe("classroom");
  expect(parsed.createdBy).toBe("user");
  const keys = Object.keys(parsed.params);
  expect(keys.length).toBeGreaterThanOrEqual(60);
  expect(keys).toEqual([...keys].sort());
  for (const entry of Object.values(parsed.params)) {
    expect(entry).toHaveProperty("value");
    expect(["default", "derived", "model", "user"]).toContain(entry.source);
    expect(entry.reason === null || typeof entry.reason === "string").toBe(true);
  }
});
