// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { useMeterSnapshot, type MeterSnapshotApi } from "../../../src/app/useMeterSnapshot";

/**
 * 构造固定电平的声道。
 *
 * @param level 线性幅度
 * @param length 采样数
 * @returns 声道
 */
function channels(level: number, length = 4800): Float32Array[] {
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    left[index] = index % 2 === 0 ? level : -level;
    right[index] = index % 2 === 0 ? level * 0.5 : -level * 0.5;
  }
  return [left, right];
}

/** 承载 useMeterSnapshot 的唯一宿主组件。 */
const Host = defineComponent({
  props: {
    level: { type: Number, required: true },
    playhead: { type: Number, required: true },
    empty: { type: Boolean, default: false },
  },
  setup(props, { expose }) {
    const meter = useMeterSnapshot({
      getChannels: (): readonly Float32Array[] => (props.empty ? [] : channels(props.level)),
      getSampleRate: () => 48000,
      getPlayheadSample: () => props.playhead,
    });
    expose({ meter });
    return () => h("div");
  },
}) as unknown as new () => { $props: Record<string, unknown>; meter: MeterSnapshotApi };

/**
 * 挂载宿主并返回用例接口。
 *
 * @param level 线性幅度
 * @param playhead 播放头
 * @param empty 是否空声道
 * @returns 包装器与 meter 接口
 */
function mountHost(level = 0.5, playhead = 0, empty = false) {
  const wrapper = mount(Host, { props: { level, playhead, empty } });
  return { wrapper, meter: (wrapper.vm as unknown as { meter: MeterSnapshotApi }).meter };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useMeterSnapshot", () => {
  it("立即计算一次快照并给出双声道峰值", async () => {
    const { wrapper, meter } = mountHost(0.5);
    await vi.advanceTimersByTimeAsync(50);
    const snapshot = meter.snapshot.value;
    expect(snapshot).not.toBeNull();
    expect(snapshot?.peakDb).toHaveLength(2);
    expect(snapshot?.peakDb[0]).toBeGreaterThan(-7);
    expect(snapshot?.peakDb[1]).toBeLessThan(snapshot?.peakDb[0] ?? 0);
    wrapper.unmount();
  });

  it("空声道时快照为 null", async () => {
    const { wrapper, meter } = mountHost(0.5, 0, true);
    await vi.advanceTimersByTimeAsync(50);
    expect(meter.snapshot.value).toBeNull();
    wrapper.unmount();
  });

  it("200ms 内只计算一次，节流后补算", async () => {
    const { wrapper, meter } = mountHost(0.5);
    await vi.advanceTimersByTimeAsync(10);
    const first = meter.snapshot.value;
    await wrapper.setProps({ playhead: 2400 });
    await vi.advanceTimersByTimeAsync(10);
    expect(meter.snapshot.value).toBe(first);
    await vi.advanceTimersByTimeAsync(250);
    expect(meter.snapshot.value).not.toBe(first);
    wrapper.unmount();
  });

  it("峰值保持只增不减，复位后回到静音", async () => {
    const { wrapper, meter } = mountHost(0.5);
    await vi.advanceTimersByTimeAsync(50);
    const loud = meter.peakHold.value[0] ?? -120;
    expect(loud).toBeGreaterThan(-7);
    await wrapper.setProps({ level: 0.05 });
    await vi.advanceTimersByTimeAsync(250);
    expect(meter.peakHold.value[0]).toBe(loud);
    meter.resetHold();
    expect(meter.peakHold.value).toEqual([-120, -120]);
    expect(meter.clipping.value).toBe(false);
    wrapper.unmount();
  });

  it("削波锁存直到复位", async () => {
    const { wrapper, meter } = mountHost(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(meter.clipping.value).toBe(true);
    meter.resetHold();
    expect(meter.clipping.value).toBe(false);
    wrapper.unmount();
  });

  it("refresh 立即强制更新", async () => {
    const { wrapper, meter } = mountHost(0.5);
    await vi.advanceTimersByTimeAsync(10);
    const first = meter.snapshot.value;
    await wrapper.setProps({ playhead: 2400 });
    meter.refresh();
    await vi.advanceTimersByTimeAsync(10);
    expect(meter.snapshot.value).not.toBe(first);
    wrapper.unmount();
  });
});
