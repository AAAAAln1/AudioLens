import { expect, it } from "vitest";
import { Analyzer } from "../../../src/core/live/analysis";
import { bufferPacket, CAPACITY } from "../../../src/core/live/mix";

const rate = 48000;
function packet(frame = 0, n = 960) {
  return { ...bufferPacket(), frame, n, mask: 1 };
}

it("首包前启动试音，缺少选中通道时不计静音", () => {
  const a = new Analyzer(rate);
  a.start(0);
  expect(a.push(packet()).progress).toBe(1);
  expect(a.push({ ...packet(960), mask: 2 }).meters[0]).toBeUndefined();
});

it("连续静音恰好十秒报警，有声恰好两秒恢复", () => {
  const a = new Analyzer(rate);
  const p = packet(0, 1920);
  const send = () => {
    const reading = a.push(p);
    p.frame += p.n;
    return reading.alerts.map((v) => v.id);
  };
  for (let i = 1; i < 250; i++) expect(send()).not.toContain(1);
  expect(send()).toContain(1);
  p.block.fill(0.1, CAPACITY, CAPACITY + p.n);
  for (let i = 1; i < 50; i++) expect(send()).toContain(1);
  expect(send()).not.toContain(1);
  expect(a.monitor.history[0]).toMatchObject({ frame: "0", end: "480000" });
});

it("缺一帧不能跨包拼出削波，缺口定位第一丢失帧", () => {
  const a = new Analyzer(rate);
  const p = packet(27, 2);
  p.block.fill(1, 0, 2);
  a.push(p);
  const r = a.push({ ...p, frame: 30, n: 1 });
  expect(r.alerts.map((v) => v.id)).toEqual([6]);
  expect(r.alerts[0]?.frame).toBe("29");
});

it("连续削波按首帧定位，跨包且左右声道分开", () => {
  const a = new Analyzer(rate);
  const p = packet(120, 7);
  p.block.fill(-0.999, 5, 7);
  p.block[CAPACITY + 6] = 1;
  a.push(p);
  p.block[0] = 1;
  expect(a.push({ ...p, frame: 127, n: 1 }).alerts[0]?.frame).toBe("125");
});

it.each([44100, 48000])("%i Hz 变长块完整 15 秒，重录、取消及无基线", (fs) => {
  const a = new Analyzer(fs);
  const p = packet();
  a.start(0);
  const chunks = [2048, 513, 1701, 127];
  let i = 0;
  const send = (total: number) => {
    while (p.frame < total) {
      p.n = Math.min(total - p.frame, chunks[i++ % chunks.length]!);
      for (let j = 0; j < p.n; j++) {
        const t = (p.frame + j) / fs;
        p.block[CAPACITY + j] = t < 3 ? 0 : (t < 11 ? 0.14 : 0.4) * Math.sin(400 * Math.PI * t);
      }
      a.push(p);
      p.frame += p.n;
    }
    return a.snapshot();
  };
  expect(send(fs * 3 - 1).progress).toBe(149);
  expect(send(fs * 3).progress).toBe(150);
  expect(send(fs * 11).progress).toBe(550);
  expect(send(fs * 15 - 1).progress).toBe(749);
  const done = send(fs * 15);
  expect(done.result).toMatchObject({ ratio: 1, noise: null, snr: null });
  expect(done.result?.peak).toBeCloseTo(-7.96, 2);
  a.start(2);
  expect(a.snapshot().progress).toBe(550);
  a.start(1);
  expect(a.snapshot().progress).toBe(150);
  a.start(-1);
  expect(a.snapshot()).toMatchObject({ progress: -1, result: null });
});

it("暂停、主动静音与监测关闭不计时，无效样本不污染表头", () => {
  const a = new Analyzer(rate);
  a.start(0);
  const p = packet();
  for (const field of ["paused", "muted", "monitoring"] as const) {
    a[field] = field !== "monitoring";
    expect(a.push(p).progress).toBe(0);
    a[field] = field === "monitoring";
    p.frame += p.n;
  }
  p.block[0] = NaN;
  expect(a.push(p).meters[0]).toBeUndefined();
  const r = a.push(packet(p.frame + p.n));
  expect(r.meters[0]?.channels[0]).toMatchObject({ signal: "silence", levelDb: null });
  expect(r.failure).toContain("无效");
});

it("显式欠载与累计跳帧合并，试音不会接续旧窗口", () => {
  const a = new Analyzer(rate);
  a.start(0);
  a.push(packet(0, 959));
  a.gap(959, 11);
  const r = a.push({ ...packet(970, 1), skipped: 11 });
  expect(r.failure).toContain("中断");
  expect(r.progress).toBe(0);
  expect(r.recent).toHaveLength(1);
  expect(r.recent[0]).toMatchObject({ frame: "959", end: "970" });
});

it("重复包不倒退时钟，不进入试音或累计恢复时间", () => {
  const a = new Analyzer(rate);
  a.start(0);
  a.push(packet(500));
  const r = a.push(packet(500, 100));
  expect(r.frame).toBe(1460);
  expect(r.alerts[0]?.evidence).toContain("倒序");
  expect(r.progress).toBe(0);
  expect(a.push(packet(1460)).recent).toHaveLength(1);
});
