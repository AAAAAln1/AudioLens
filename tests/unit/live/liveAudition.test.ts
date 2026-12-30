/**
 * L02/L03/L04 核心：基线并集切换、回执匹配、保留一次、还原、过期与销毁。
 */
import { describe, expect, it } from "vitest";
import {
  createLiveAudition,
  type LiveAuditionPort,
  type LiveDeviceSnapshot,
  type LiveReceiptLike,
  type LiveKeptRecord,
} from "../../../src/core/live/liveAudition";

class FakeDevice {
  snapshotValue: LiveDeviceSnapshot = {
    targetKey: "dev|main|loopback",
    epoch: 2,
    revision: 5,
    params: { speech: 2, treble: 0, width: 100 },
  };
  pending = "";
  receipt: LiveReceiptLike | null = null;
  writes: { requestId: string; patch: Record<string, number> }[] = [];
  nowMs = 0;
  private seq = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private timerSeq = 0;
  unchanged = false;
  clampTo: Record<string, number> | null = null;
  rejectNext = false;
  readonly port: LiveAuditionPort = {
    snapshot: () => (this.snapshotValue ? { ...this.snapshotValue, params: { ...this.snapshotValue.params } } : null),
    write: (patch) => {
      if (this.rejectNext) {
        this.rejectNext = false;
        return null;
      }
      this.seq += 1;
      const requestId = `local-${this.seq}`;
      this.pending = requestId;
      this.writes.push({ requestId, patch: { ...patch } });
      return requestId;
    },
    now: () => this.nowMs,
    setTimeout: (fn, ms) => {
      this.timerSeq += 1;
      this.timers.set(this.timerSeq, { at: this.nowMs + ms, fn });
      return this.timerSeq;
    },
    clearTimeout: (handle) => {
      this.timers.delete(handle);
    },
  };

  /** 推进虚拟时钟并按到期顺序执行定时器。 */
  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && id < next.id))) {
          next = { id, at: timer.at, fn: timer.fn };
        }
      }
      if (!next) break;
      this.timers.delete(next.id);
      this.nowMs = next.at;
      next.fn();
    }
    this.nowMs = target;
  }

  /** 设备应用在途写入并返回回执（不自动 reconcile）。 */
  ack(
    override: Record<string, number> = {},
    options: { status?: string; requestId?: string; revision?: number } = {},
  ): LiveReceiptLike {
    const write = this.writes.find((entry) => entry.requestId === this.pending) ?? this.writes.at(-1)!;
    const effective: Record<string, number> = {};
    for (const [key, value] of Object.entries(write.patch)) {
      effective[key] = this.clampTo && key in this.clampTo ? this.clampTo[key]! : (override[key] ?? value);
    }
    const status = options.status ?? "applied";
    const revision = options.revision ?? this.snapshotValue.revision + 1;
    const receipt: LiveReceiptLike = {
      requestId: options.requestId ?? write.requestId,
      status,
      epoch: this.snapshotValue.epoch,
      revision,
      effectiveValues: status === "applied" ? effective : {},
    };
    if (status === "applied" && !options.requestId) {
      this.snapshotValue = {
        ...this.snapshotValue,
        revision,
        params: { ...this.snapshotValue.params, ...effective },
      };
    }
    this.receipt = receipt;
    this.pending = "";
    return receipt;
  }

  /** 外部/手动修改快照。 */
  externalChange(params: Record<string, number>, bump = 1): void {
    this.snapshotValue = {
      ...this.snapshotValue,
      revision: this.snapshotValue.revision + bump,
      params: { ...this.snapshotValue.params, ...params },
    };
  }
}

function setup(
  candidates = [
    { id: "c1", patch: { speech: 4 } },
    { id: "c2", patch: { treble: -1 } },
  ],
) {
  const device = new FakeDevice();
  const kept: LiveKeptRecord[] = [];
  const restores: { ok: boolean; message: string }[] = [];
  const invalidations: string[] = [];
  const controller = createLiveAudition({
    port: device.port,
    candidates,
    onKeep: (record) => kept.push(record),
    onRestore: (ok, message) => restores.push({ ok, message }),
    onInvalidate: (reason) => invalidations.push(reason),
  });
  return { device, controller, kept, restores, invalidations };
}

describe("L02 切换并集差量、保留一次", () => {
  it("1→2→1 连点：从同一基线计算完整差量，切换还原残差，仅保留最新待切版本", () => {
    const { device, controller, kept } = setup();
    expect(controller.state().phase).toBe("idle");
    expect(device.writes).toEqual([]);
    // 点试听 1：只写人声 4（基线 2 → 4）。
    expect(controller.audition("c1")).toMatchObject({ ok: true, written: true });
    expect(device.writes[0]?.patch).toEqual({ speech: 4 });
    expect(controller.state().phase).toBe("waiting");
    controller.reconcile(device.pending, device.receipt);
    device.ack();
    controller.reconcile(device.pending, device.receipt);
    expect(controller.state()).toMatchObject({ phase: "preview", activeId: "c1" });
    expect(controller.state().liveValues).toMatchObject({ speech: 4, treble: 0 });
    // 点试听 2：必须把人声还原为 2 同时写高频 -1。
    expect(controller.audition("c2")).toMatchObject({ ok: true, written: true });
    expect(device.writes[1]?.patch).toEqual({ speech: 2, treble: -1 });
    // 在途时连点回 1：只保留最新待切，不并发写入。
    expect(controller.audition("c1")).toMatchObject({ ok: true, queued: true, written: false });
    expect(controller.audition("c2")).toMatchObject({ ok: true, queued: true });
    expect(controller.audition("c1")).toMatchObject({ ok: true, queued: true });
    expect(device.writes).toHaveLength(2);
    expect(controller.state().pendingSwitchId).toBe("c1");
    // 2 的回执到达后，从实际生效值重新计算并自动切到最新的 1。
    device.ack();
    controller.reconcile(device.pending, device.receipt);
    expect(device.writes).toHaveLength(3);
    expect(device.writes[2]?.patch).toEqual({ speech: 4, treble: 0 });
    device.ack();
    controller.reconcile(device.pending, device.receipt);
    expect(controller.state()).toMatchObject({ phase: "preview", activeId: "c1" });
    expect(controller.state().liveValues).toMatchObject({ speech: 4, treble: 0 });
    // 保留当前：只记一次历史，不再下发 DSP。
    const writesBefore = device.writes.length;
    const outcome = controller.keep();
    expect(outcome.ok).toBe(true);
    expect(outcome.record).toMatchObject({
      candidateId: "c1",
      before: { speech: 2 },
      after: { speech: 4 },
      keys: ["speech"],
    });
    expect(kept).toHaveLength(1);
    expect(device.writes).toHaveLength(writesBefore);
    expect(controller.state().phase).toBe("kept");
    // 保留后不能继续临时切换，需要新一轮。
    expect(controller.audition("c2").ok).toBe(false);
    expect(controller.keep().ok).toBe(false);
  });

  it("有效值未变化不写入；同一版重听只重置过期计时", () => {
    const { device, controller } = setup([{ id: "none", patch: { speech: 2 } }]);
    const result = controller.audition("none");
    expect(result).toMatchObject({ ok: true, written: false });
    expect(device.writes).toEqual([]);
    // 试听 c1 后 30 秒再点同一版，计时重置。
    const second = setup();
    second.controller.audition("c1");
    second.device.ack();
    second.controller.reconcile(second.device.pending, second.device.receipt);
    second.device.advance(30000);
    expect(second.controller.state().warning).toBe(false);
    const again = second.controller.audition("c1");
    expect(again).toMatchObject({ ok: true, written: false });
    second.device.advance(30000);
    expect(second.controller.state().warning).toBe(false);
    second.device.advance(20000);
    expect(second.controller.state().warning).toBe(true);
  });
});

describe("L03 回执校验与冲突", () => {
  it("晚到、错 requestId、修订越过、缺失回执都标待核对，不重发不误报", () => {
    for (const scenario of ["late", "wrong-id", "revision-jump", "missing"] as const) {
      const { device, controller } = setup();
      controller.audition("c1");
      if (scenario === "late") {
        // 设备已应用并清空 pending，但回执还没到。
        device.snapshotValue = {
          ...device.snapshotValue,
          revision: 6,
          params: { ...device.snapshotValue.params, speech: 4 },
        };
        device.pending = "";
        device.receipt = null;
      } else if (scenario === "wrong-id") {
        const receipt = device.ack();
        device.receipt = { ...receipt, requestId: "other-request" };
      } else if (scenario === "revision-jump") {
        device.externalChange({ speech: 4 }, 1); // 修订跳到 6
        device.pending = "";
        device.receipt = {
          requestId: "local-1",
          status: "applied",
          epoch: 2,
          revision: 7,
          effectiveValues: { speech: 4 },
        };
      } else {
        device.pending = "";
        device.receipt = null;
      }
      controller.reconcile(device.pending, device.receipt);
      expect(controller.state().phase).toBe("unknown");
      expect(controller.state().flight).toBeNull();
      expect(controller.keep().ok).toBe(false);
      expect(controller.restore().ok).toBe(false);
      // 不会再发任何写入。
      const writes = device.writes.length;
      controller.reconcile(null, device.receipt);
      expect(device.writes).toHaveLength(writes);
    }
  });

  it("限幅以实际生效值为准；干净拒绝回到原状态；还原拒绝不显示已还原", () => {
    const { device, controller } = setup();
    controller.audition("c1");
    device.clampTo = { speech: 3.5 };
    device.ack();
    controller.reconcile(device.pending, device.receipt);
    expect(controller.state().phase).toBe("preview");
    expect(controller.state().liveValues["speech"]).toBe(3.5);
    expect(controller.state().message).toContain("限幅");
    expect(controller.keep().record?.after).toEqual({ speech: 3.5 });

    const rejected = setup();
    rejected.controller.audition("c1");
    rejected.device.ack({}, { status: "rejected" });
    rejected.controller.reconcile(rejected.device.pending, rejected.device.receipt);
    expect(rejected.controller.state().phase).toBe("idle");
    expect(rejected.controller.state().activeId).toBeNull();
    expect(rejected.controller.state().message).toContain("未应用");

    const restoreRejected = setup();
    restoreRejected.controller.audition("c1");
    restoreRejected.device.ack();
    restoreRejected.controller.reconcile(restoreRejected.device.pending, restoreRejected.device.receipt);
    restoreRejected.controller.restore();
    restoreRejected.device.ack({}, { status: "rejected" });
    restoreRejected.controller.reconcile(restoreRejected.device.pending, restoreRejected.device.receipt);
    expect(restoreRejected.controller.state().phase).toBe("preview");
    expect(restoreRejected.restores.at(-1)?.ok).toBe(false);
    expect(restoreRejected.controller.state().message).toContain("未执行还原");
  });

  it("手调、切设备、急停/旁路/断开都使试听失效且不覆盖、不解除静音", () => {
    const manual = setup();
    manual.controller.audition("c1");
    manual.device.ack();
    manual.controller.reconcile(manual.device.pending, manual.device.receipt);
    manual.device.externalChange({ speech: 5 }, 1);
    manual.controller.reconcile("", manual.device.receipt);
    expect(manual.controller.state().phase).toBe("invalid");
    expect(manual.controller.state().message).toContain("不会覆盖");
    expect(manual.controller.keep().ok).toBe(false);
    manual.controller.restore();
    expect(manual.device.writes).toHaveLength(1);

    const blocked = setup();
    blocked.controller.audition("c1");
    blocked.device.ack();
    blocked.controller.reconcile(blocked.device.pending, blocked.device.receipt);
    blocked.device.snapshotValue = { ...blocked.device.snapshotValue, blocked: true };
    blocked.controller.reconcile("", blocked.device.receipt);
    expect(blocked.controller.state().phase).toBe("invalid");
    expect(blocked.device.writes).toHaveLength(1);

    const switched = setup();
    switched.controller.audition("c1");
    switched.device.ack();
    switched.controller.reconcile(switched.device.pending, switched.device.receipt);
    switched.device.snapshotValue = { ...switched.device.snapshotValue, targetKey: "other-device|main" };
    switched.controller.reconcile("", switched.device.receipt);
    expect(switched.controller.state().phase).toBe("invalid");
    expect(switched.device.writes).toHaveLength(1);

    const lost = setup();
    lost.controller.audition("c1");
    lost.device.ack();
    lost.controller.reconcile(lost.device.pending, lost.device.receipt);
    // @ts-expect-error 模拟断开后无快照
    lost.device.port.snapshot = () => null;
    lost.controller.reconcile("", lost.device.receipt);
    expect(lost.controller.state().phase).toBe("unknown");
    expect(lost.device.writes).toHaveLength(1);
  });
});

describe("L04 过期、折叠与受控还原", () => {
  it("60 秒过期前 10 秒提示，到期执行一次有回执的还原，不写临时历史", () => {
    const { device, controller, kept, restores } = setup();
    controller.audition("c1");
    device.ack();
    controller.reconcile(device.pending, device.receipt);
    device.advance(49000);
    expect(controller.state().warning).toBe(false);
    device.advance(1000);
    expect(controller.state().warning).toBe(true);
    expect(controller.state().message).toContain("10 秒");
    const writesBeforeExpiry = device.writes.length;
    device.advance(10000);
    expect(device.writes).toHaveLength(writesBeforeExpiry + 1);
    expect(device.writes.at(-1)?.patch).toEqual({ speech: 2 });
    expect(controller.state().phase).toBe("waiting");
    device.ack();
    controller.reconcile(device.pending, device.receipt);
    expect(controller.state().phase).toBe("restored");
    expect(controller.state().activeId).toBeNull();
    expect(device.snapshotValue.params.speech).toBe(2);
    expect(kept).toHaveLength(0);
    expect(restores.at(-1)?.ok).toBe(true);
    // 还原后没有新的历史或额外写入。
    expect(device.writes).toHaveLength(writesBeforeExpiry + 1);
  });

  it("折叠/切模式时受控还原；在途写先对账再还原，不并发覆盖", () => {
    const preview = setup();
    preview.controller.audition("c1");
    preview.device.ack();
    preview.controller.reconcile(preview.device.pending, preview.device.receipt);
    preview.controller.dispose();
    expect(preview.device.writes.at(-1)?.patch).toEqual({ speech: 2 });
    preview.device.ack();
    preview.controller.reconcile(preview.device.pending, preview.device.receipt);
    expect(preview.controller.state().phase).toBe("restored");

    const inFlight = setup();
    inFlight.controller.audition("c1");
    inFlight.controller.dispose();
    expect(inFlight.device.writes).toHaveLength(1);
    inFlight.device.ack();
    inFlight.controller.reconcile(inFlight.device.pending, inFlight.device.receipt);
    expect(inFlight.device.writes).toHaveLength(2);
    expect(inFlight.device.writes[1]?.patch).toEqual({ speech: 2 });
    inFlight.device.ack();
    inFlight.controller.reconcile(inFlight.device.pending, inFlight.device.receipt);
    expect(inFlight.controller.state().phase).toBe("restored");
    expect(inFlight.controller.state().liveValues["speech"]).toBe(2);
  });

  it("还原只恢复仍由本次拥有的变化；冲突键不回滚他人写入", () => {
    const conflict = setup();
    conflict.controller.audition("c1");
    conflict.device.ack();
    conflict.controller.reconcile(conflict.device.pending, conflict.device.receipt);
    // 别人把 speech 改成 7（不再等于本次最后生效值 4）。
    conflict.device.externalChange({ speech: 7 }, 1);
    const outcome = conflict.controller.restore();
    expect(outcome.ok).toBe(false);
    expect(conflict.device.writes).toHaveLength(1);
    expect(conflict.controller.state().phase).toBe("unknown");
  });
});
