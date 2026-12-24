// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4173/"}
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  editEq,
  initialEq,
  previewEq,
  restoreSource,
  targetEdited,
  type EqState,
} from "../../../src/core/live/eqDraft";
import { eqHash, eqKey, openEqBook } from "../../../src/core/live/eqDraftStore";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import { LiveKernel, prepare } from "../../../src/core/live/kernel";
import { Transactions } from "../../../src/core/live/protocol";
import EqualizerPanel from "../../../src/ui/live/EqualizerPanel.vue";

const nominal = {
  10: [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000],
  31: [
    20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
    4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000,
  ],
};
// 独立参考：将双线性变换预畸变后的频率比代入模拟峰型滤波器幅度平方，不调用生产系数或复频响。
function gain(p: Patch, rate: number, f: number) {
  const n = p.graphic31 ? 31 : 10;
  const q = n === 31 ? 4.32 : 1.414;
  const w = Math.tan((Math.PI * f) / rate);
  return nominal[n].reduce((sum, hz, i) => {
    if (hz > 0.45 * rate) return sum;
    const ratio = w / Math.tan((Math.PI * hz) / rate);
    const d = (q * (ratio - 1 / ratio)) ** 2;
    const a = 10 ** (p[`g${n}.${i}`]! / 20);
    return sum + 10 * Math.log10((d + a) / (d + 1 / a));
  }, 0);
}
function errors(from: Patch, to: Patch, rate: number) {
  const end = Math.min(20000, 0.45 * rate);
  const set = new Set([end, ...nominal[10], ...nominal[31]]);
  for (let i = 0; 20 * 2 ** (i / 24) < end; i++) set.add(20 * 2 ** (i / 24));
  const hz = Array.from(set)
    .filter((f) => f <= end)
    .sort((a, b) => a - b);
  const db = hz.map((f) => Math.abs(gain(from, rate, f) - gain(to, rate, f)));
  const max = Math.max(...db);
  return { max, at: hz[db.indexOf(max)], rms: Math.hypot(...db) / Math.sqrt(db.length) };
}
function fixture(n: 10 | 31, shape: string) {
  const p = defaults();
  p.graphic31 = Number(n === 31);
  nominal[n].forEach((hz, i) => {
    p[`g${n}.${i}`] =
      shape === "零"
        ? 0
        : shape === "宽峰"
          ? Math.round(60 * Math.exp(-(Math.log2(hz / 1000) ** 2) / 4)) / 10
          : i % 2
            ? -12
            : 12;
  });
  return p;
}
function plan(state: EqState, rate = 48000) {
  const result = previewEq(state, rate);
  if (result.kind !== "preview") throw Error("缺少预览");
  return result;
}
function commit(s: EqState, rate = 48000) {
  const result = plan(s, rate);
  const first = result.confirm(s.current, rate);
  expect(first === null).toBe(result.max > 1);
  return first ?? result.confirm(s.current, rate)!;
}
const independentHash = (p: Patch) =>
  createHash("sha256")
    .update(JSON.stringify(Object.entries(p).sort()))
    .digest("hex");
const wasm = new WebAssembly.Module(readFileSync("src/workers/live/audiolens_live.wasm"));
function amplitude(samples: Float32Array, w: number) {
  const c = Math.cos(w),
    sine = Math.sin(w);
  let real = 0,
    imag = 0;
  for (let j = samples.length - 1; j >= 0; j--) {
    const old = real;
    real = samples[j]! + c * old - sine * imag;
    imag = sine * old + c * imag;
  }
  return Math.hypot(real, imag);
}
describe("OUT02 数值复算和往返", () => {
  const measured = { rounds: 0, maxDeltaDb: 0, rmsDeltaDb: 0, pcmDeltaDb: 0, maxConversionDb: 0 };
  afterAll(() => {
    process.stdout.write(`OUT02 ${JSON.stringify(measured)}\n`);
  });
  for (const rate of [44100, 48000])
    for (const n of [10, 31] as const) {
      it.each(["零", "宽峰", "交替"])(`${rate} Hz ${n} 段 %s 100 轮`, (shape) => {
        let state = initialEq(fixture(n, shape));
        const hash = eqHash(state.current),
          sha = independentHash(state.current);
        for (let round = 0; round < 100; round++) {
          const preview = plan(state, rate);
          const ref = errors(state.current, preview.converted, rate);
          measured.maxDeltaDb = Math.max(measured.maxDeltaDb, Math.abs(preview.max - ref.max));
          measured.rmsDeltaDb = Math.max(measured.rmsDeltaDb, Math.abs(preview.rms - ref.rms));
          measured.maxConversionDb = Math.max(measured.maxConversionDb, ref.max);
          expect(Math.abs(preview.max - ref.max)).toBeLessThanOrEqual(0.1);
          expect(Math.abs(preview.rms - ref.rms)).toBeLessThanOrEqual(0.1);
          expect(preview.at).toBe(ref.at);
          if (shape === "零") {
            expect(preview.max).toBe(0);
            expect(Object.entries(preview.converted).every(([id, v]) => id === "graphic31" || v === 0)).toBe(true);
          }
          const first = preview.confirm(state.current, rate);
          expect(first === null).toBe(ref.max > 1);
          const target = first ?? preview.confirm(state.current, rate)!;
          expect(target.current.graphic31).toBe(Number(n === 10));
          const back = previewEq(target, rate);
          if (back.kind !== "restore") throw Error("回切重复拟合");
          state = back.next;
          expect(eqHash(state.current)).toBe(hash);
          expect(independentHash(state.current)).toBe(sha);
          measured.rounds++;
        }
      });
      it(`${rate} Hz ${n} 段与转换后的生产 WASM 冲激响应`, () => {
        const s = initialEq(fixture(n, "交替"));
        for (const p of [s.current, commit(s, rate).current]) {
          const kernel = new LiveKernel(wasm, rate);
          expect(kernel.update(prepare({ ...defaults(), ...p }, rate))).toBe(true);
          const pcm = new Float32Array(32768);
          const input = kernel.planes[0]!;
          input.fill(0);
          kernel.run(1024);
          kernel.run(1024);
          input[0] = 1 / 64;
          for (let block = 0; block < pcm.length; block += 1024) {
            expect(kernel.run(1024)).toBe(1);
            pcm.set(kernel.planes[2]!.subarray(0, 1024), block);
            input[0] = 0;
          }
          let worst = 0;
          for (let i = 0; 20 * 2 ** (i / 24) <= Math.min(18000, 0.4 * rate); i++) {
            const f = 20 * 2 ** (i / 24),
              w = (2 * Math.PI * f) / rate;
            worst = Math.max(worst, Math.abs(20 * Math.log10(64 * amplitude(pcm, w)) - gain(p, rate, f)));
          }
          expect(worst).toBeLessThanOrEqual(0.3);
          measured.pcmDeltaDb = Math.max(measured.pcmDeltaDb, worst);
        }
      });
    }
  it("拒绝、重复、改参和采样率变化使授权失效", () => {
    const s = initialEq(fixture(31, "交替"));
    const p = plan(s);
    expect(p.confirm(s.current, 48000)).toBeNull();
    p.cancel();
    expect(() => p.confirm(s.current, 48000)).toThrow("REVISION_CONFLICT");
    expect(() => plan(s).confirm(s.current, 44100)).toThrow("REVISION_CONFLICT");
    expect(() => plan(s).confirm({ ...s.current, "g31.1": 0 }, 48000)).toThrow("REVISION_CONFLICT");
    const zero = initialEq(),
      q = plan(zero);
    q.confirm(zero.current, 48000);
    expect(() => q.confirm(zero.current, 48000)).toThrow("REVISION_CONFLICT");
    expect(() => plan(s, NaN)).toThrow();
  });
  it("二次编辑可以重新拟合或恢复源，旁路独立且超限段保持", () => {
    const source = initialEq({ ...defaults(), "g31.30": 7, "g10.5": 3 });
    const converted = commit(source, 44100);
    expect(converted.current["g31.30"]).toBe(7);
    const edited = editEq(converted, { "g31.17": -12, eqOff: 1 });
    expect(targetEdited(edited)).toBe(true);
    expect(restoreSource(edited).current).toEqual({ ...source.current, eqOff: 1 });
    const kept = commit(edited, 44100);
    expect(kept.current["g10.5"]).not.toBe(3);
    expect(restoreSource(kept).current).toEqual(edited.current);
    expect(targetEdited(editEq(converted, { eqOff: 1 }))).toBe(false);
    for (const patch of [{ "g10.0": 2 }, { peOff: 1 }, { "g31.2": 13 }, { "g31.1": NaN }, { graphic31: 0 }])
      expect(() => editEq(edited, patch)).toThrow();
  });
});

const scope = { outputId: "opaque:A", channel: 0, presetId: "pop", presetVersion: "v1:1" };
const key = eqKey(scope);
enableAutoUnmount(afterEach);
beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("草稿和副本跨重载隔离，损坏、未来版本、跨键和过期写入均拒绝", () => {
  const saved = initialEq(),
    draft = commit(saved);
  const old = openEqBook(localStorage, key);
  openEqBook(localStorage, key).write({ saved, draft });
  const raw = localStorage.getItem(key)!;
  expect(JSON.parse(raw).parameterHash).toEqual({ saved: eqHash(saved.current), draft: eqHash(draft.current) });
  expect(raw + key).not.toContain(scope.outputId);
  expect(openEqBook(localStorage, key).book).toEqual({ saved, draft });
  expect(() => old.write({ draft: null, saved: null })).toThrow("REVISION_CONFLICT");
  for (const change of [{ channel: 1 }, { outputId: "opaque:B" }, { presetVersion: "v2:1" }, { presetId: "film" }]) {
    const other = eqKey({ ...scope, ...change });
    expect(openEqBook(localStorage, other).book.draft).toBeNull();
    localStorage.setItem(other, raw);
    expect(() => openEqBook(localStorage, other)).toThrow();
  }
  for (const bad of [
    "{",
    raw.replace('"schemaVersion":1', '"schemaVersion":2'),
    raw.replace('"g10.0":0', '"g10.0":1'),
    raw.replace('"eqOff":0', '"eqOff":"0"'),
  ]) {
    localStorage.setItem(key, bad);
    expect(() => openEqBook(localStorage, key)).toThrow();
    expect(localStorage.getItem(key)).toBe(bad);
  }
  expect(eqHash({ ...defaults(), version: 3, time: 99 })).toBe(eqHash(defaults()));
  expect(eqHash({ ...defaults(), graphic31: 1 })).not.toBe(eqHash(defaults()));
});

function panel(params = defaults()) {
  const host = mount(EqualizerPanel, { props: { ...scope, params, rate: 48000, disabled: false } });
  const button = (label: string) => {
    const b = host.findAll("button").find((item) => item.text() === label);
    if (!b) throw Error(label);
    return b.trigger("click");
  };
  const emitted = () => host.emitted<[Patch]>("edit") ?? [];
  const ack = async () => {
    const patch = emitted().at(-1)![0];
    await host.setProps({ params: { ...host.props("params"), ...patch } });
    return patch;
  };
  return { host, button, emitted, ack };
}
it("取消和二次确认前不提交，拒绝预衰减不保存，回读后重载仍能直接返回", async () => {
  const p = fixture(31, "交替");
  const a = panel(p);
  await a.button("切换到 10 段");
  await a.button("确认转换");
  await a.button("取消");
  expect(a.emitted()).toHaveLength(0);
  for (let i = 0; i < 2; i++) {
    await a.button("切换到 10 段");
    await a.button("确认转换");
    expect(a.emitted()).toHaveLength(i);
    await a.button("再次确认转换");
    await a.host.setProps({ disabled: true });
    expect(localStorage.length).toBe(0);
    if (i === 1) await a.ack();
    await a.host.setProps({ disabled: false });
  }
  expect(localStorage.length).toBe(1);
  a.host.unmount();
  const b = panel();
  expect(b.emitted()).toHaveLength(0);
  await b.button("恢复未保存草稿");
  await b.ack();
  await b.button("切换到 31 段");
  await b.ack();
  expect(b.host.props("params")).toEqual(p);
  await b.button("放弃草稿");
  await b.ack();
  expect(localStorage.length).toBe(0);
  expect(b.host.props("params")).toEqual(defaults());
});
it("真实滑块、设备 A/B/A、版本隔离、独立副本、恢复和放弃", async () => {
  const a = panel({ ...defaults(), peOff: 1, "p1.db": 2 });
  const slider = () => a.host.get('[data-testid="live-g10.5"]');
  await slider().setValue("4.5");
  expect(await a.ack()).toEqual({ "g10.5": 4.5 });
  await a.button("保存用户副本");
  await slider().setValue("-3");
  await a.ack();
  await a.button("切换到 31 段");
  await a.host.setProps({ outputId: "B", params: defaults() });
  expect(a.host.text()).not.toContain("确认转换");
  await slider().setValue("7");
  await a.ack();
  await a.host.setProps({ ...scope, params: defaults() });
  expect(a.emitted()).toHaveLength(3);
  await a.button("恢复未保存草稿");
  expect(await a.ack()).toEqual({ "g10.5": -3 });
  await a.button("恢复上次保存");
  expect(await a.ack()).toEqual({ "g10.5": 4.5 });
  await a.button("恢复内置初始值");
  expect(await a.ack()).toEqual({ "g10.5": 0 });
  await a.button("放弃草稿");
  expect(await a.ack()).toEqual({ "g10.5": 4.5 });
  await a.host.setProps({ outputId: "B", presetVersion: "v1:1.5", params: defaults() });
  expect(a.host.text()).not.toContain("恢复未保存草稿");
  await a.host.setProps({ presetVersion: scope.presetVersion });
  await a.button("放弃草稿");
  expect(a.emitted()).toHaveLength(7);
  expect(localStorage.length).toBe(1);
});
it("图上拖动联动滤波曲线，取消零写入，松开只提交一次", async () => {
  const a = panel();
  const svg = a.host.get("svg");
  const circle = a.host.findAll("circle")[5]!;
  Object.assign(circle.element, { setPointerCapture: vi.fn() });
  Object.assign(svg.element, { getScreenCTM: () => ({ inverse: () => ({}) }) });
  vi.stubGlobal(
    "DOMPoint",
    class {
      constructor(
        public x: number,
        public y: number,
      ) {}
      matrixTransform() {
        return this;
      }
    },
  );
  const line = () => a.host.get("polyline").attributes("points");
  const flat = line();
  for (const last of ["pointercancel", "pointerup"]) {
    await circle.trigger("pointerdown", { button: 0, pointerId: 3 });
    await svg.trigger("pointermove", { pointerId: 3, clientY: 20 });
    expect(line()).not.toBe(flat);
    await svg.trigger("pointermove", { pointerId: 3, clientY: 52 });
    expect(a.emitted()).toHaveLength(0);
    await svg.trigger(last, { pointerId: 3 });
    if (last === "pointercancel") expect(line()).toBe(flat);
  }
  expect(a.emitted()).toEqual([[{ "g10.5": 6 }]]);
  await a.ack();
  expect(line()).not.toBe(flat);
});
it("写入失败切通道不丢草稿，重试后再加载并恢复二次编辑的源", async () => {
  const a = panel();
  await a.button("切换到 31 段");
  await a.button("确认转换");
  await a.ack();
  vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw Error("STORAGE_FULL");
  });
  await a.host.get('[data-testid="live-g31.17"]').setValue("12");
  await a.ack();
  expect(a.host.text()).toContain("重试保存");
  await a.host.setProps({ channel: 1, params: defaults() });
  expect(a.host.text()).not.toContain("重试保存");
  await a.host.setProps({ channel: 0 });
  await a.button("重试保存");
  a.host.unmount();
  const b = panel();
  await b.button("恢复未保存草稿");
  await b.ack();
  expect(b.host.props("params")["g31.17"]).toBe(12);
  await b.button("切换到 10 段");
  expect(b.host.text()).toContain("保留新编辑并转换");
  await b.button("恢复源快照");
  await b.ack();
  expect(b.host.props("params")).toEqual(defaults());
});
it("采样率变化和迟到的设备回执都不能跨绑定提交", async () => {
  const a = panel();
  await a.button("切换到 31 段");
  await a.host.setProps({ rate: 44100 });
  expect(a.host.text()).not.toContain("确认转换");
  await a.button("切换到 31 段");
  await a.button("确认转换");
  await a.host.setProps({ outputId: "B" });
  await a.ack();
  expect(localStorage.length).toBe(0);
  expect(a.host.find('[data-testid="live-g31.30"]').exists()).toBe(false);
  expect(a.host.text()).toContain("20000 Hz");
});

for (const rate of [44100, 48000])
  for (const n of [10, 31] as const) {
    it(`面板 ${rate} Hz ${n} 段事务与生产 WASM 对数扫频`, async () => {
      const tx = new Transactions("eq-session", 1, rate, "input1");
      tx.values = fixture(n, "交替");
      const original = eqHash(tx.values);
      const kernel = new LiveKernel(wasm, rate);
      expect(kernel.update(prepare(tx.values, rate))).toBe(true);
      const events: Patch[] = [];
      const host = mount(EqualizerPanel, {
        props: {
          ...scope,
          params: tx.values,
          rate,
          disabled: false,
          onEdit: async (p: Patch) => {
            await tx.submit(tx.command(p, `eq-${events.length}`), async (next, edits) => {
              if (!kernel.update(prepare(next, rate))) throw Error("INVALID_PARAM");
              events.push(edits);
              return String(events.length * 1024);
            });
            await host.setProps({ params: tx.values });
          },
        },
      });
      const click = async (label: string) => {
        await host
          .findAll("button")
          .find((b) => b.text() === label)!
          .trigger("click");
        await flushPromises();
      };
      const label = `切换到 ${n === 10 ? 31 : 10} 段`;
      await click(label);
      await click("确认转换");
      await click("取消");
      await click(label);
      await click("确认转换");
      expect(tx.revision).toBe(0);
      expect(eqHash(tx.values)).toBe(original);
      expect(events).toHaveLength(0);
      await click("再次确认转换");
      expect(tx.revision).toBe(1);
      expect(events).toHaveLength(1);
      // 先预热，扫频后再送入静音以保留低频滤波尾音。逐点复算输出/输入幅值比。
      const end = Math.min(18000, rate * 0.4),
        length = 65536;
      const slope = Math.log(end / 20) / length;
      const input = new Float32Array(length + 65536),
        output = new Float32Array(input.length);
      for (let i = 0; i < length; i++)
        input[i] = 0.01 * Math.sin((40 * Math.PI * Math.expm1(i * slope)) / (rate * slope));
      kernel.run(1024);
      kernel.run(1024);
      for (let i = 0; i < input.length; i += 1024) {
        kernel.planes[0]!.set(input.subarray(i, i + 1024));
        expect(kernel.run(1024)).toBe(1);
        output.set(kernel.planes[2]!.subarray(0, 1024), i);
      }
      let worst = 0;
      for (let i = 0; i <= Math.ceil(24 * Math.log2(end / 20)); i++) {
        const f = Math.min(end, 20 * 2 ** (i / 24)),
          w = (2 * Math.PI * f) / rate;
        const db = 20 * Math.log10(amplitude(output, w) / amplitude(input, w));
        worst = Math.max(worst, Math.abs(db - gain(tx.values, rate, f)));
      }
      process.stdout.write(`OUT02 sweep ${JSON.stringify({ rate, n, worst })}\n`);
      expect(worst).toBeLessThanOrEqual(0.3);
      await click(`切换到 ${n} 段`);
      expect(tx.revision).toBe(2);
      expect(eqHash(tx.values)).toBe(original);
    });
  }
