import { expect, it } from "vitest";
import { Analyzer, Watcher, recommend, type Observation } from "../../../src/core/live/analysis";
import { bufferPacket, CAPACITY } from "../../../src/core/live/mix";

const kinds = ["输入过载", "无声", "掉线", "底噪", "小声", "处理削波", "缺口"];
const cases = kinds.flatMap((name, id) => Array.from({ length: 20 }, (_, i) => ({ name, id, i })));

function alarm(id: number, i: number, positive: boolean) {
  const rate = i % 2 ? 44100 : 48000;
  const start = 2 ** 32 - 12 + i;
  if ([1, 3, 4].includes(id)) {
    const w = new Watcher(rate);
    const width = rate / 50;
    const threshold = id === 1 ? -65 : id === 3 ? -54 : -35;
    const delta = (i + 1) / 1000;
    const count = id === 1 ? 500 : id === 3 ? 150 : 250;
    const level = id === 3 ? threshold + (positive ? 0 : -delta) : threshold - (positive ? delta : 0);
    for (let j = 0; j < count; j++) {
      if (w.active.has(id)) throw Error("提前触发");
      const frame = start + j * width;
      w.window(frame, frame + width, level, id === 4, -60);
    }
    return w;
  }
  const a = new Analyzer(rate);
  const p = { ...bufferPacket(), mask: 1, frame: start, n: i + 4 };
  const offset = ((id === 5 ? 12 : 0) + (i % 2)) * CAPACITY;
  if (id === 0 || id === 5) {
    p.block.fill(i % 2 ? -0.999 : 1, offset, offset + 2);
    p.block[offset + 2] = positive ? 0.999 : 0.99899;
  }
  a.push(p);
  if (id === 2 && positive) a.device(start + p.n);
  if (id === 6) a.push({ ...p, frame: start + p.n + (positive ? i + 1 : 0) });
  return a.monitor;
}

it.each(cases)("T08 $name 第 $i 组阳性与近边界阴性", ({ id, i }) => {
  expect([...alarm(id, i, true).active.keys()]).toEqual([id]);
  expect(alarm(id, i, false).history).toHaveLength(0);
});

function trial(i: number) {
  const quiet = 10 ** (-7 + i / 10);
  const make = (power: number, speech: boolean): Observation => ({
    power,
    speech,
    peak: Math.sqrt(power) * 1.4,
    low: power * 0.1,
    high: power * 0.2,
  });
  return Array.from({ length: 750 }, (_, j) => (j < 150 ? make(quiet, false) : make(j < 550 ? 0.01 : 0.09, true)));
}

it.each(Array.from({ length: 10 }, (_, i) => i))("T08 六种合成试音，第 %i 组", (i) => {
  const frames = trial(i);
  const quiet = recommend(frames);
  expect(quiet.ratio).toBe(1);
  expect(quiet.snr).toBeCloseTo(10 * Math.log10((0.01 - frames[0]!.power) / frames[0]!.power));
  const soft = trial(i);
  for (const v of soft.slice(150, 550)) {
    v.power = 0.0001;
    v.peak = 0.014;
  }
  expect(recommend(soft).patch["input.gainDb"]).toBe(1.5);
  const noisy = trial(i);
  for (const v of noisy.slice(0, 150)) v.power = 10 ** (-5 + i / 10);
  expect(recommend(noisy).patch.noise).toBeGreaterThan(0);
  const clipped = trial(i);
  clipped[250 + i]!.clipped = true;
  expect(() => recommend(clipped)).toThrow(/削波/);
  expect(() => recommend(frames.map((v) => ({ ...v, speech: false })))).toThrow(/讲话不足/);
  const a = new Analyzer(48000);
  a.start(0);
  a.push({ ...bufferPacket(), mask: 3, n: 960 + i });
  const r = a.push({ ...bufferPacket(), mask: 3, selected: 1, frame: 960 + i, n: 960 });
  expect(r.failure).toContain("切换");
  expect(r.progress).toBe(0);
  expect(r.result).toBeNull();
});

it("有效语音仅计超过参考 6 dB 的窗口，正常和提高音量各少一个窗口均失败", () => {
  const frames = trial(0);
  for (const f of [...frames.slice(300, 550), ...frames.slice(600)]) f.power = frames[0]!.power * 10 ** 0.6;
  expect(recommend(frames).ratio).toBe(150 / 400);
  for (const i of [299, 599]) {
    frames[i]!.speech = false;
    expect(() => recommend(frames)).toThrow(/讲话不足/);
    frames[i]!.speech = true;
  }
  frames[0]!.power = 0;
  for (const f of frames.slice(50, 100)) f.power = 0.0001;
  expect(() => recommend(frames)).toThrow(/环境/);
});

it("无参考不报底噪，去重不丢区间，连续恢复被新异常打断", () => {
  const w = new Watcher(48000);
  w.window(0, 144000, -40, false, null);
  expect(w.history).toHaveLength(0);
  w.update(6, true, 144000, "缺口");
  w.update(6, false, 144001, "", false, 240000);
  expect(w.active.has(6)).toBe(true);
  w.update(6, true, 240000, "第二处");
  w.update(6, false, 240002, "", false, 336002);
  expect(w.active.size).toBe(0);
  w.update(6, true, 624000, "第三处");
  expect(w.history.map((v) => [v.notify, v.end])).toEqual([
    [true, "144001"],
    [false, "240002"],
    [true, null],
  ]);
});

it("设备重新确认后才累计连续两秒，缺口打断恢复", () => {
  const a = new Analyzer(48000);
  a.device(0);
  const p = { ...bufferPacket(), mask: 1, n: 1920 };
  function send(count: number) {
    for (let i = 0; i < count; i++) {
      a.push(p);
      p.frame += p.n;
    }
    return a.monitor.active.has(2);
  }
  expect(send(51)).toBe(true);
  a.device(p.frame, true);
  expect(send(49)).toBe(true);
  p.frame++;
  expect(send(49)).toBe(true);
  expect(send(1)).toBe(false);
});
