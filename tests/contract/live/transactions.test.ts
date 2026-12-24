import { describe, expect, it, vi } from "vitest";
import { Transactions, validateGraph, type Graph } from "../../../src/core/live/protocol";
import { controls, checked } from "../../../src/core/live/parameters";

describe("F01 Live 控制契约", () => {
  it("成功回执绑定生效帧，重试不重复写入，拒绝同 ID 异文", async () => {
    const t = new Transactions("s1", 2, 48000, "mic1");
    t.revision = 17;
    const cmd = t.command({ "input.gainDb": -3 }, "test-0001");
    const send = vi.fn(async () => "9007199254740993");
    const r = await t.submit(cmd, send);
    expect(r).toEqual({
      requestId: "test-0001",
      epoch: 2,
      revision: 18,
      appliedFrame: "9007199254740993",
      status: "applied",
      effectiveValues: { "input.gainDb": -3 },
    });
    expect(await t.submit(cmd, send)).toBe(r);
    await expect(t.submit(t.command({ width: 20 }, "test-0001"), send)).rejects.toThrow("INVALID_PARAM");
    await expect(t.submit({ ...cmd, requestId: "next" }, send)).rejects.toThrow("REVISION_CONFLICT");
    expect(send).toHaveBeenCalledOnce();
  });
  it("未知版本、字段、设备、重名参数和部分越界全部拒写", async () => {
    const t = new Transactions("s1", 2, 44100),
      send = vi.fn(async () => "31");
    const a = t.command({ level: 1 }, "a"),
      before = JSON.stringify(t.values);
    for (const c of [
      { ...a, version: 2 },
      { ...a, epoch: 1 },
      { ...a, baseRevision: 3 },
      { ...a, sessionId: "x" },
      { ...a, role: "host" },
      { ...a, args: { edits: [...a.args.edits, ...a.args.edits] } },
      ...["unknown", "p0.hz", "__proto__"].map((k) => t.command({ level: 2, [k]: 20000 }, "b")),
      ...[NaN, Infinity, 12.1, 1.15].map((level) => t.command({ level }, "b")),
    ]) {
      await expect(t.submit(c as typeof a, send)).rejects.toThrow();
    }
    expect(JSON.stringify(t.values)).toBe(before);
    expect(t.revision).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
  it("并发冲突、发送中断与时钟倒退不污染快照", async () => {
    const t = new Transactions("s", 1, 48000);
    const [a, b] = await Promise.allSettled([
      t.submit(t.command({ level: -2 }, "a"), async () => "3"),
      t.submit(t.command({ level: 5 }, "b"), async () => "4"),
    ]);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("rejected");
    await expect(
      t.submit(t.command({ mute: 1 }, "c"), async () => {
        throw Error("DEVICE_LOST");
      }),
    ).rejects.toThrow("DEVICE_LOST");
    await expect(t.submit(t.command({ mute: 1 }, "d"), async () => "1")).rejects.toThrow();
    expect(t.values.mute).toBe(0);
    expect(t.values.level).toBe(-2);
  });
  it("字典 ID 唯一，检查全部量纲极值", () => {
    expect(new Set(controls.map((c) => c.id)).size).toBe(controls.length);
    for (const c of controls) {
      for (const v of [c.min, c.default, c.max]) expect(checked({ [c.id]: v }, 48000)[c.id]).toBe(v);
      for (const v of [c.min - c.step, c.max + c.step])
        expect(() => checked({ [c.id]: v }, 48000)).toThrow("INVALID_PARAM");
    }
  });
  it("验证端点唯一、前向图、内存及并行路径延迟补偿", () => {
    const g: Graph = {
      nodes: ["a", "b", "out"].map((id, i) => ({ id, channels: 2, latencyFrames: i * 10, endpoint: id, bytes: 1024 })),
      edges: [
        ["a", "out"],
        ["b", "out"],
      ],
      budgetBytes: 3072,
    };
    expect(validateGraph(g).compensation).toEqual([10, 0]);
    expect(() => validateGraph({ ...g, budgetBytes: 2048 })).toThrow("OVERLOAD");
    expect(() => validateGraph({ ...g, edges: [...g.edges, ["out", "a"]] })).toThrow("ROUTE_CYCLE");
    g.nodes[1]!.endpoint = "a";
    expect(() => validateGraph(g)).toThrow("DEVICE_BUSY");
  });
});
