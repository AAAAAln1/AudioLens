import { describe, expect, it } from "vitest";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import {
  loadSounds,
  removeSound,
  saveSound,
  soundForRate,
  soundKey,
  soundLimit,
  soundPatch,
  soundSafeKeys,
  type SoundStorage,
} from "../../../src/core/live/webSoundBook";

class Memory implements SoundStorage {
  data = new Map<string, string>();
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

function fixture(): Patch {
  return {
    ...defaults(),
    speech: 6,
    bass: 1,
    treble: -4,
    auto: 1,
    target: -18,
    width: 130,
    bypass: 1,
    level: -20,
    pan: 0.5,
    mute: 1,
    send0: 0,
    pre: 1,
    "g10.2": -3,
    "g31.17": 2.5,
    "p3.on": 1,
    "p3.type": 1,
    "p3.hz": 2500,
    "p3.q": 2,
    "p3.db": 4,
  };
}

describe("网页自定义音效存储", () => {
  it("保存完整安全参数、强制退出原声旁路，重新读取名称与值一致", () => {
    const storage = new Memory();
    const params = fixture();
    const { sound, sounds } = saveSound(storage, "  周末电影  ", params, ["流行"]);
    expect(sound.name).toBe("周末电影");
    expect(sound.id).toMatch(/^sound-[a-f\d-]+$/);
    expect(sounds).toHaveLength(1);
    expect(sound.patch).toEqual(soundPatch(params));
    expect(sound.patch.bypass).toBe(0);
    expect(sound.patch.speech).toBe(6);
    expect(sound.patch["g10.2"]).toBe(-3);
    expect(sound.patch["g31.17"]).toBe(2.5);
    expect(sound.patch["p3.hz"]).toBe(2500);
    for (const protectedKey of ["level", "pan", "mute", "pre", "send0", "send1", "send2", "duck"]) {
      expect(Object.hasOwn(sound.patch, protectedKey), protectedKey).toBe(false);
    }
    expect(Object.keys(sound.patch).sort()).toEqual([...soundSafeKeys].sort());
    const raw = JSON.parse(storage.getItem(soundKey)!) as Record<string, unknown>;
    expect(raw).toMatchObject({ schemaVersion: 1 });
    expect(typeof raw.checksum).toBe("string");
    const loaded = loadSounds(storage);
    expect(loaded).toEqual([sound]);
    expect(loaded[0]!.patch).not.toBe(sound.patch);
  });

  it("拒绝空名、超长名、控制字符、内置保留名与同名副本", () => {
    const storage = new Memory();
    const params = defaults();
    for (const name of ["", "   ", "一".repeat(25), "带\n换行", "带\u200b空白"]) {
      expect(() => saveSound(storage, name, params, ["流行"]), JSON.stringify(name)).toThrow("INVALID_NAME");
    }
    for (const name of ["流行", " 流行 ", "周末电影"]) {
      if (name === "周末电影") saveSound(storage, name, params, ["流行"]);
      expect(() => saveSound(storage, name, params, ["流行"]), name).toThrow("INVALID_NAME");
    }
    expect(loadSounds(storage).map((item) => item.name)).toEqual(["周末电影"]);
  });

  it("上限后拒绝继续保存，逐个移除最后一个时清理空记录", () => {
    const storage = new Memory();
    for (let i = 0; i < soundLimit; i++) saveSound(storage, `音效${i}`, defaults());
    expect(() => saveSound(storage, "超出上限", defaults())).toThrow("STORAGE_FULL");
    for (let i = 0; i < soundLimit - 1; i++) removeSound(storage, loadSounds(storage)[0]!.id);
    expect(loadSounds(storage)).toHaveLength(1);
    const last = loadSounds(storage)[0]!;
    expect(removeSound(storage, last.id)).toEqual([]);
    expect(storage.getItem(soundKey)).toBeNull();
    expect(loadSounds(storage)).toEqual([]);
  });

  it("损坏、旧版本或校验不符的记录原样保留，不被覆盖或误读", () => {
    const cases: [string, string][] = [
      ["截断 JSON", "{broken"],
      ["旧版本", JSON.stringify({ schemaVersion: 2, sounds: [], checksum: "0" })],
    ];
    for (const [label, raw] of cases) {
      const storage = new Memory();
      storage.setItem(soundKey, raw);
      expect(() => loadSounds(storage), label).toThrow();
      expect(() => saveSound(storage, "新音效", defaults()), label).toThrow();
      expect(storage.getItem(soundKey), label).toBe(raw);
    }
    const valid = new Memory();
    saveSound(valid, "原始", defaults());
    const tampered = valid.getItem(soundKey)!.replace("原始", "被改");
    expect(tampered).not.toBe(valid.getItem(soundKey));
    valid.setItem(soundKey, tampered);
    expect(() => loadSounds(valid)).toThrow("INCOMPLETE_SESSION");
    expect(() => saveSound(valid, "新音效", defaults())).toThrow("INCOMPLETE_SESSION");
    expect(valid.getItem(soundKey)).toBe(tampered);
  });

  it("移除中间记录后其余记录校验和依然有效", () => {
    const storage = new Memory();
    for (const name of ["甲", "乙", "丙"]) saveSound(storage, name, defaults());
    const middle = loadSounds(storage)[1]!;
    expect(removeSound(storage, middle.id).map((item) => item.name)).toEqual(["甲", "丙"]);
    expect(loadSounds(storage).map((item) => item.name)).toEqual(["甲", "丙"]);
  });

  it("按当前采样率收敛参数均衡频率，只返回合法且存在的键", () => {
    const patch: Patch = {
      ...soundPatch(fixture()),
      "p7.on": 1,
      "p7.hz": 20000,
      "p0.hz": 20,
      level: -30,
    };
    const adapted = soundForRate(patch, 44100);
    expect(adapted["p7.hz"]).toBe(19845);
    expect(adapted["p0.hz"]).toBe(20);
    expect(adapted["p3.hz"]).toBe(2500);
    expect(adapted["g10.2"]).toBe(-3);
    expect(Object.hasOwn(adapted, "level")).toBe(false);
    expect(soundForRate({ speech: 6 }, 48000)).toEqual({ speech: 6 });
    expect(soundForRate({ speech: Number.NaN, bass: 1.23 }, 48000)).toEqual({});
  });
});
