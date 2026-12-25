import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { applyAndVerify, enterParameters, loadFixtureAndDiagnose, loadSampleAndDiagnose } from "./helpers";

// T13 补充证据。result-identity 的默认保留输入和 ui-flow 的 852×480 断言仍独立计入原回归。
const targetKey = "loudness.targetLufs";
const preserveKey = "loudness.preserveInput";
const sample = "/samples/melodic-dubstep.mp4";
const originalHash = "8128e6d8bbc9465323632c2ddfe8919008f20313ece78502f362b46594667bbb";

function sha256(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

async function download(page: Page, name: string) {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name, exact: true }).click(),
  ]);
  return readFile(await file.path());
}

function pcmEnergy(wav: Buffer) {
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
  expect(wav.toString("ascii", 8, 16)).toBe("WAVEfmt ");
  expect(wav.readUInt32LE(16)).toBe(16);
  expect(wav.readUInt16LE(20)).toBe(1);
  expect(wav.readUInt16LE(22)).toBe(2);
  expect(wav.readUInt32LE(24)).toBe(48000);
  expect(wav.readUInt16LE(34)).toBe(24);
  expect(wav.toString("ascii", 36, 40)).toBe("data");
  expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
  expect(wav.length - 44).toBe(48000 * 2 * 3);
  // 同一秒双声道夹具，逐个读取有符号小端 24 位样本。
  let energy = 0;
  for (let i = 44; i < wav.length; i += 3) energy += (wav.readIntLE(i, 3) / 8388608) ** 2;
  expect(energy).toBeGreaterThan(0);
  return energy;
}

async function render(page: Page, lufs: -16 | -24) {
  await expect(page.locator(`[data-param-key="${preserveKey}"] [role=switch]`)).not.toBeChecked();
  await expect(page.locator(`[data-param-key="${targetKey}"] [role=slider]`)).toHaveAttribute(
    "aria-valuenow",
    `${lufs}`,
  );
  await applyAndVerify(page);
  const energy = pcmEnergy(await download(page, "下载 WAV"));
  const { params } = JSON.parse((await download(page, "下载参数 JSON")).toString()) as {
    params: Record<string, unknown>;
  };
  expect(params[preserveKey]).toMatchObject({ value: false, source: lufs === -16 ? "user" : "derived" });
  expect(params[targetKey]).toMatchObject({ value: lufs, source: lufs === -16 ? "default" : "user" });
  await page.getByRole("button", { name: "返回参数" }).click();
  return { energy, params };
}

test("T13 课堂固定目标：关闭保持输入后复算能量及撤销、重做", async ({ page }, info) => {
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  const preserve = page.locator(`[data-param-key="${preserveKey}"] [role=switch]`);
  await expect(preserve).toBeChecked();
  await preserve.click();
  const first = await render(page, -16);
  const files: string[] = [];
  page.on("download", (file) => files.push(file.suggestedFilename()));
  await page.locator(`[data-param-key="${targetKey}"] [role=slider]`).press("Home");
  await page.keyboard.press("Control+e");
  await page.getByRole("button", { name: "文件", exact: true }).click();
  for (const name of ["下载 WAV", "下载参数 JSON"]) await expect(page.getByRole("menuitem", { name })).toBeDisabled();
  await page.keyboard.press("Escape");
  expect(files).toEqual([]);

  const second = await render(page, -24);
  await page.getByTestId("undo-button").click();
  const undo = await render(page, -16);
  await page.getByTestId("redo-button").click();
  const redo = await render(page, -24);
  const deltaDb = 10 * Math.log10(second.energy / first.energy);
  const undoDb = 10 * Math.log10(undo.energy / first.energy);
  const redoDb = 10 * Math.log10(redo.energy / second.energy);
  const energies = [first, second, undo, redo].map((result) => result.energy);
  await info.attach("classroom.json", {
    body: JSON.stringify({ energies, deltaDb, undoDb, redoDb }),
    contentType: "application/json",
  });
  expect(deltaDb).toBeCloseTo(-8, 1);
  expect(undo.params).toEqual(first.params);
  expect(undoDb).toBeCloseTo(0, 2);
  expect(redo.params).toEqual(second.params);
  expect(redoDb).toBeCloseTo(0, 2);
  expect(files).toHaveLength(6);
});

// 按父盒边界遍历 ISO BMFF，避免把 mdat 内的同名字节当作元数据。
function boxes(parent: Buffer, type: string) {
  const matches: Buffer[] = [];
  for (let offset = 0; offset < parent.length; ) {
    const remaining = parent.length - offset;
    if (remaining < 8) throw Error("MP4 盒头截断");
    const size = parent.readUInt32BE(offset);
    const header = size === 1 ? 16 : 8;
    const length = size === 1 ? Number(parent.readBigUInt64BE(offset + 8)) : size || remaining;
    if (length < header || length > remaining) throw Error(`MP4 盒长度越界 ${offset}`);
    if (parent.toString("ascii", offset + 4, offset + 8) === type) {
      matches.push(parent.subarray(offset + header, offset + length));
    }
    offset += length;
  }
  return matches;
}

function box(parent: Buffer, type: string) {
  const matches = boxes(parent, type);
  if (matches.length !== 1 || !matches[0]) throw Error(`预期唯一的 MP4 ${type} 盒`);
  return matches[0];
}

function videoSize(mp4: Buffer) {
  for (const track of boxes(box(mp4, "moov"), "trak")) {
    const media = box(track, "mdia");
    if (box(media, "hdlr").toString("ascii", 8, 12) !== "vide") continue;
    // tkhd 末尾是两个 16.16 定点数，交叉核对 avc1 样本描述中的编码尺寸。
    const header = box(track, "tkhd");
    const width = header.readUInt32BE(header.length - 8) / 65536;
    const height = header.readUInt32BE(header.length - 4) / 65536;
    const descriptions = box(box(box(media, "minf"), "stbl"), "stsd");
    const avc = box(descriptions.subarray(8), "avc1");
    expect([width, height]).toEqual([avc.readUInt16BE(24), avc.readUInt16BE(26)]);
    return `${width}×${height}`;
  }
  throw Error("原片缺少视频轨");
}

test("T13 宣传片原件仍可下载并作为本地视频导入诊断", async ({ page, request }) => {
  const response = await request.get("/samples/audiolens-promo.mp4");
  expect(response.status()).toBe(200);
  const buffer = await response.body();
  expect(sha256(buffer)).toBe("29361a2dcaace67459e039836b076fef552fb3a0a8f8c39bde37d20adadcb351");
  await page.goto("/");
  await page.setInputFiles("#audiolens-file-input", { name: "AudioLens 宣传片.mp4", mimeType: "video/mp4", buffer });
  await expect(page.getByTestId("video-track")).toContainText(videoSize(buffer), { timeout: 60000 });
  await expect(page.locator(".metric-table__table tbody tr")).toHaveCount(7);
});

test("T13 内置样片原片视频轨、实际加载字节与诊断界面一致", async ({ page }, info) => {
  const path = `public${sample}`;
  const original = await readFile(path);
  const before = sha256(original);
  expect(before).toBe(originalHash);
  const size = videoSize(original);
  const [response] = await Promise.all([
    page.waitForResponse((res) => new URL(res.url()).pathname === sample && res.request().resourceType() === "fetch"),
    loadSampleAndDiagnose(page),
  ]);
  expect(response.status()).toBe(200);
  const loaded = sha256(await response.body());
  expect(loaded).toBe(before);
  await expect(page.getByText("Melodic Dubstep.mp4").first()).toBeVisible();
  const track = page.getByTestId("video-track");
  await expect(track).toBeVisible();
  await expect(track).toContainText(size);
  await expect(page.locator(".metric-table__table tbody tr")).toHaveCount(7);
  await page.getByTestId("demo-assistant").click();
  const zone = page.locator(".agent-zone");
  await expect(zone).toContainText("离线模板");
  await zone.getByTestId("agent-templates").getByText("更清晰", { exact: true }).click();
  await expect(zone.locator("textarea")).toHaveValue("让声音更清晰一点");
  await expect(zone.locator('[data-testid^="agent-transaction-"]')).toHaveCount(0);
  const after = sha256(await readFile(path));
  await info.attach("melodic.json", {
    body: JSON.stringify({ size, before, loaded, after }),
    contentType: "application/json",
  });
  expect(after).toBe(before);
});
