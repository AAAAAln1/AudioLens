import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sampleAssetPath, sampleAudioAssetPath, sampleDisplayName } from "../../src/core/audio/samples";
import { decodeWav } from "../../src/core/audio/wav";
import { diagnose } from "../../src/core/diagnose/index";
import { measure } from "../../src/core/measure/index";

/**
 * 读取测试夹具声道。
 *
 * @param name 夹具名
 * @returns 每声道采样
 */
function fixture(name: string): Float32Array[] {
  const bytes = new Uint8Array(fs.readFileSync(path.resolve(`tests/fixtures/input/${name}.wav`)));
  return decodeWav(bytes).samples;
}

describe("预制样片", () => {
  it("promo 指向静态资源并给出展示名", () => {
    expect(sampleAssetPath("promo")).toBe("samples/audiolens-promo.mp4");
    expect(sampleDisplayName("promo")).toBe("AudioLens 宣传片.mp4");
  });

  it("melodic 为工作台内置样片，文件与预生成解码资源存在", () => {
    expect(sampleAssetPath("melodic")).toBe("samples/melodic-dubstep.mp4");
    expect(sampleAudioAssetPath("melodic")).toBe("samples/melodic-dubstep.mp3");
    expect(sampleDisplayName("melodic")).toBe("Melodic Dubstep.mp4");
    for (const name of ["melodic-dubstep.mp4", "melodic-dubstep.mp3", "melodic-dubstep.probe.json", "melodic-dubstep.poster.jpg"]) {
      expect(fs.existsSync(path.resolve(`public/samples/${name}`))).toBe(true);
    }
  });

  it("静态资源为完整原片，包含 H264 画面和 AAC 音轨", () => {
    const file = path.resolve("public/samples/audiolens-promo.mp4");
    expect(fs.existsSync(file)).toBe(true);
    const buffer = fs.readFileSync(file);
    expect(buffer.toString("ascii", 4, 8)).toBe("ftyp");
    expect(buffer.includes("avcC")).toBe(true);
    expect(buffer.includes("mp4a")).toBe(true);
    expect(createHash("sha256").update(buffer).digest("hex")).toBe(
      "29361a2dcaace67459e039836b076fef552fb3a0a8f8c39bde37d20adadcb351",
    );
  });
});

describe("测试夹具诊断触发", () => {
  it("classroom 触发 TONE_MUD", () => {
    const codes = diagnose(measure(fixture("classroom"), 48000)).findings.map((finding) => finding.code);
    expect(codes).toContain("TONE_MUD");
  });

  it("interview 触发 TONE_HARSH 与 ARTIFACT_CLIPPING", () => {
    const codes = diagnose(measure(fixture("interview"), 48000)).findings.map((finding) => finding.code);
    expect(codes).toContain("TONE_HARSH");
    expect(codes).toContain("ARTIFACT_CLIPPING");
  });

  it("voice 触发 ARTIFACT_DC", () => {
    const codes = diagnose(measure(fixture("voice"), 48000)).findings.map((finding) => finding.code);
    expect(codes).toContain("ARTIFACT_DC");
  });

  it("夹具文件存在且为 RIFF", () => {
    for (const name of ["classroom", "interview", "voice"]) {
      const file = path.resolve(`tests/fixtures/input/${name}.wav`);
      expect(fs.existsSync(file)).toBe(true);
      const header = fs.readFileSync(file).subarray(0, 4).toString("ascii");
      expect(header).toBe("RIFF");
    }
  });
});
