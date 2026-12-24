import { expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hash } from "./io.mjs";

/** 录音重新打开后从同一个工程生成八份副本，核实真实下载字节，不播放音频。 */
export async function checkVoice(page, out, project) {
  const panel = page.getByTestId("voice-copy");
  const field = (name) => panel.getByTestId(`voice-${name}`);
  await panel.locator("summary").click();
  const results = [];
  const raw = project.exports.find((track) => track.id === "raw1");
  for (const name of ["broadcast", "bright", "robot", "phone", "radio", "tape", "reverb", "stage"]) {
    await field("preset").selectOption(name);
    const latency = name === "broadcast" ? (project.rate === 96000 ? 4128 : 2080) : 32;
    await expect(field("delay")).toContainText(`${latency} 帧`);
    await field("render").click();
    await expect(field("save")).toBeVisible({ timeout: 60000 });
    await expect(panel.locator("audio")).toHaveJSProperty("paused", true);
    const [download] = await Promise.all([page.waitForEvent("download"), field("save").click()]);
    expect(download.suggestedFilename()).toBe(`${project.id}-${name}-001.wav`);
    const path = join(out, `voice-${name}.wav`);
    await download.saveAs(path);
    const data = readFileSync(path);
    expect(data.toString("ascii", 0, 4)).toBe("RIFF");
    expect(data.readUInt32LE(40) + 44).toBe(data.length);
    expect(data.readUInt32LE(24)).toBe(project.rate);
    expect(data.readUInt16LE(20)).toBe(3);
    expect(data.readUInt16LE(22)).toBe(2);
    const frames = (data.length - 44) / 8;
    const tail = frames - Number(project.actualFrames);
    if (["reverb", "stage"].includes(name)) expect(tail).toBeGreaterThan(0);
    else expect(tail).toBe(0);
    let peak = 0;
    for (let i = 44; i < data.length; i += 4) peak = Math.max(peak, Math.abs(data.readFloatLE(i)));
    expect(peak).toBeGreaterThan(1e-5);
    expect(peak).toBeLessThanOrEqual(10 ** (-0.9 / 20));
    const sha256 = hash(path);
    expect(sha256).not.toBe(raw.sha256);
    results.push({ name, latency, frames, tail, peak, sha256 });
  }
  expect(new Set(results.map((r) => r.sha256)).size).toBe(8);
  await panel.locator("summary").click();
  return results;
}
