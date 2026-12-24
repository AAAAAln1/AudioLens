// @vitest-environment jsdom
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import * as client from "../../../src/app/live/nativeClient";
import { validSnapshot, type NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import { Analyzer, recommend } from "../../../src/core/live/analysis";
import { bufferPacket, CAPACITY } from "../../../src/core/live/mix";
import AlertHistory from "../../../src/ui/live/AlertHistory.vue";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";
import SignalMeters from "../../../src/ui/live/SignalMeters.vue";

enableAutoUnmount(afterEach);
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("禁止网络");
    }),
  );
  vi.stubGlobal("navigator", {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function packet(frame = 0, n = CAPACITY, mask = 1) {
  return { ...bufferPacket(), frame, n, mask };
}

describe("W 三测点与告警", () => {
  it("分离左右声道和三路测点，校验正弦 RMS、峰值、保持和频谱", () => {
    const p = packet();
    // 整周期落在 FFT 栅格上，各平面幅度依次减半。
    for (const [i, plane] of [0, 1, 12, 13, 14, 15].entries()) {
      for (let j = 0; j < CAPACITY; j++)
        p.block[plane * CAPACITY + j] = Math.cos((2 * Math.PI * (32 << i) * j) / CAPACITY) / 2 ** (i + 1);
    }
    const reading = new Analyzer(48000).push(p);
    const view = mount(SignalMeters, { props: { reading } });
    for (const [i, title] of ["输入", "处理后", "主输出"].entries()) {
      const tap = view.get(`[data-testid=meter-${i}]`);
      expect(tap.get("h3").text()).toBe(title);
      const bars = tap.findAll("i").map((b) => parseFloat(b.element.style.height));
      expect(bars).toHaveLength(32);
      expect(bars.indexOf(Math.max(...bars))).toBe(Math.floor((5 + 2 * i) * 3.2));
      expect(Math.max(...bars)).toBeCloseTo(100 - 25 * (2 * i + 1) * Math.log10(2), 1);
      for (const [j, row] of tap.findAll(".lv-meters__row").entries()) {
        const k = 2 * i + j + 1;
        const peak = (-20 * k * Math.log10(2)).toFixed(1);
        const rms = -10 * (2 * k + (k === 6 ? 0 : 1)) * Math.log10(2);
        expect(row.get("meter").attributes("aria-label")).toBe(`${title} ${j ? "R" : "L"} RMS`);
        expect(row.get("meter").element.value).toBeCloseTo(rms, 4);
        expect(row.get("output").text()).toBe(`${rms.toFixed(1)} dBFS`);
        expect(row.get("small").text()).toBe(`峰值 ${peak} · 保持 ${peak}`);
      }
    }
    expect(view.findAll("meter")).toHaveLength(6);
  });

  it("无源、其他路仍在输出、非有限处理后样本与全静音分别显示", async () => {
    const a = new Analyzer(48000);
    const view = mount(SignalMeters, { props: { reading: a.push(packet(0, 64, 0)) } });
    expect(view.findAll("p").map((p) => p.text())).toEqual(Array(3).fill("无数据"));
    const other = packet(64, 64, 2);
    other.block.fill(0.5, 14 * CAPACITY, 14 * CAPACITY + 64);
    await view.setProps({ reading: a.push(other) });
    expect(view.findAll("p")).toHaveLength(2);
    expect(view.get('[data-testid="meter-2"] output').text()).toBe("-6.0 dBFS");
    const bad = packet(128, 64);
    bad.block[13 * CAPACITY] = NaN;
    await view.setProps({ reading: a.push(bad) });
    expect(view.get('[data-testid="meter-1"] p').text()).toBe("无数据");
    expect(view.findAll("meter")).toHaveLength(4);
    expect(view.text()).not.toMatch(/NaN|Infinity/);
    await view.setProps({ reading: a.push(packet(192, 64)) });
    expect(view.findAll("output").map((el) => el.text())).toEqual(Array(6).fill("-∞ dBFS"));
    expect(view.findAll("meter").map((el) => el.element.value)).toEqual(Array(6).fill(-72));
    expect(view.findAll("i").every((el) => el.element.style.height === "0%")).toBe(true);
  });

  it("短时响度满三秒才显示，断帧后重新累计", async () => {
    const a = new Analyzer(48000);
    const p = packet(0, 2000);
    for (let j = 0; j < p.n; j++) p.block[j] = 0.5 * Math.sin((2 * Math.PI * j) / 48);
    // 2000 帧不是整周期，每包沿用绝对相位。
    for (let i = 0; i < 72; i++) {
      p.frame = i * 2000;
      p.n = i === 71 ? 1999 : 2000;
      for (let j = 0; j < p.n; j++) p.block[j] = 0.5 * Math.sin((2 * Math.PI * (p.frame + j)) / 48);
      a.push(p);
    }
    const last = packet(143999, 1);
    last.block[0] = 0.5 * Math.sin((-2 * Math.PI) / 48);
    const view = mount(SignalMeters, { props: { reading: a.push(last) } });
    expect(view.findAll("h3 small").map((el) => el.text())).toEqual(["-9.0 LUFS · 3s", "-∞ LUFS · 3s", "-∞ LUFS · 3s"]);
    await view.setProps({ reading: a.push(packet(144001, 1)) });
    expect(view.find("h3 small").exists()).toBe(false);
  });

  it("跨包第三帧才削波，过期不再活动，连续恢复后仍能精确定位", async () => {
    const a = new Analyzer(48000);
    const p = packet(48000, 2);
    p.block.fill(-1, CAPACITY, CAPACITY + 2);
    const reading = structuredClone(a.push(p));
    const history = mount(AlertHistory, { props: { reading } });
    const view = mount(SignalMeters, { props: { reading } });
    expect(history.text()).toContain("暂无警报");
    expect(view.text()).not.toContain("削波");
    const hit = packet(48002, 1);
    hit.block[CAPACITY] = 1;
    const active = structuredClone(a.push(hit));
    await view.setProps({ reading: active });
    expect(view.findAll(".lv-meters__row").map((el) => el.text().includes("削波"))).toEqual([
      false,
      true,
      false,
      false,
      false,
      false,
    ]);
    await history.setProps({ reading: active });
    expect(history.get("li").text()).toContain("活动中");
    expect(history.get("li p").text()).toContain("原始输入连续 3 帧 ≥ 0.999 · 输入无削波连续 2 秒后清除");
    await history.setProps({ reading: null });
    expect(history.text()).toContain("选定输入无数据");
    expect(history.get("li").text()).toContain("历史区间");
    for (let i = 0; i < 48; i++) a.push(packet(48003 + i * 2000, i === 47 ? 1999 : 2000));
    await history.setProps({ reading: structuredClone(a.snapshot()) });
    expect(history.get("li").text()).toContain("活动中");
    const recovered = a.push(packet(144002, 1));
    await history.setProps({ reading: recovered });
    expect(history.findAll("li")).toHaveLength(1);
    expect(history.get("li").text()).toContain("已恢复");
    expect(history.get("li span").text()).toBe("1.000 秒 · 起始帧 48000 · 结束帧 48003（不含）");
    await history.get("li button").trigger("click");
    expect(history.emitted("locate")).toEqual([["48000"]]);
  });

  it.each([0, 0.000001])("底噪功率 %s 时显示试音结果，断流后移除旧建议", async (floor) => {
    const a = new Analyzer(48000);
    const result = recommend(
      Array.from({ length: 750 }, (_, i) => ({
        speech: i >= 150,
        power: i < 150 ? floor : 0.01,
        peak: i < 150 ? Math.sqrt(floor) : 0.25,
        low: floor,
        high: floor,
      })),
    );
    const view = mount(AlertHistory, { props: { reading: { ...a.push(packet()), result } } });
    expect(view.findAll("dd").map((el) => el.text())).toEqual([
      floor ? "-60.0 dBFS / 40.0 dB" : "−∞ dBFS / 不可估计",
      "100.0% / 12.0 dB",
      floor ? "-60.0 / -60.0 dBFS / 8.0 dB" : "−∞ / −∞ dBFS / 8.0 dB",
    ]);
    a.start(0);
    a.device(CAPACITY);
    await view.setProps({ reading: a.snapshot() });
    expect(view.find("dl").exists()).toBe(false);
    expect(view.text()).toContain("设备已变化，请确认输入并从静音段重新试音");
  });

  it("无数据门面清除过期读数，错选通道与关闭都不保留旧表头", async () => {
    const reading = new Analyzer(48000).push(packet());
    const view = mount(SignalMeters, { props: { reading } });
    expect(view.findAll("meter")).toHaveLength(6);
    await view.setProps({ reading: null });
    expect(view.findAll("meter")).toHaveLength(0);
    expect(view.findAll("p").map((el) => el.text())).toEqual(["无数据", "无数据", "无数据"]);
    await view.setProps({ reading: { ...reading, selected: 1, meters: [] } });
    expect(view.findAll("meter")).toHaveLength(0);
    await view.setProps({ reading: null });
    expect(view.text()).not.toMatch(/NaN|Infinity/);
  });
});

it("N 只显示校验过的运行快照，更新重置过期时间，零值、缺失、停采分别呈现", async () => {
  vi.useFakeTimers();
  const local = client.nativeClient();
  vi.spyOn(client, "nativeClient").mockReturnValue(local);
  const view = mount(NativeConsole, { shallow: true, global: { stubs: { NativeAdvanced: false } } });
  await view.get('[data-testid="mode-native"]').trigger("click");
  const s: NativeSnapshot = {
    sessionId: "fixture",
    state: "running",
    recording: "off",
    emergency: false,
    channelId: "main",
    mode: "monitor",
    outputId: "a".repeat(64),
    inputId: "b".repeat(64),
    inputRate: 48000,
    inputChannels: 2,
    inputPeriodFrames: 480,
    rate: 48000,
    frame: "48000",
    periodFrames: 480,
    bufferFrames: 960,
    callbacks: 100,
    sequence: 1,
    revision: 1,
    epoch: 1,
    params: { bass: 0 },
    levels: [
      [0.125, 0.25, 0.5, 0.25],
      [0.1, 0, 0.1, 1],
      [0, 0, 0, 0],
    ],
  };
  async function send(snapshot: NativeSnapshot) {
    expect(validSnapshot(snapshot, "fixture")).toBe(true);
    local.snapshot.value = snapshot;
    await nextTick();
  }
  await send(s);
  expect(view.text()).toContain("输入 · RMS -12.0 dBFS · 峰值 -6.0 dBFS");
  expect(view.text()).toContain("处理后 · RMS -20.0 dBFS · 峰值 0.0 dBFS");
  expect(view.text()).toContain("节目总线 · RMS −∞ dBFS · 峰值 −∞ dBFS");
  await vi.advanceTimersByTimeAsync(499);
  await send({ ...s, sequence: 2 });
  await vi.advanceTimersByTimeAsync(499);
  expect(view.text()).toContain("RMS");
  await vi.advanceTimersByTimeAsync(1);
  expect(view.text()).not.toContain("RMS");
  expect(view.text()).toContain("无数据");
  await send({ ...s, sequence: 3 });
  local.snapshot.value = { ...s, revision: 2 };
  await nextTick();
  expect(view.text()).not.toContain("RMS");
  await send({ ...s, sequence: 4, levels: null });
  expect(view.text()).toContain("无数据");
  await send({ ...s, sequence: 5, state: "degraded" });
  expect(view.text()).toContain("当前采集已停止");
  expect(view.text()).not.toContain("RMS");
});
