import Ajv from "ajv";
import { describe, expect, it, vi } from "vitest";
import { Transactions, type Command } from "../../../src/core/live/protocol";
import samples from "../../../contracts/live/samples.v1.json";
import commandSchema from "../../../contracts/live/command.schema.json";
import appliedSchema from "../../../contracts/live/applied.schema.json";
import prepareSchema from "../../../contracts/live/prepare.schema.json";
import eventSchema from "../../../contracts/live/event.schema.json";
import cases from "./parity.json";

// 项目锁定的 Ajv 6 支持这里使用的公共关键字，跳过 2020-12 元模式加载。
const ajv = new Ajv({ validateSchema: false });
const command = ajv.compile(commandSchema);
const applied = ajv.compile(appliedSchema);
const accepted = ajv.compile(prepareSchema);
const event = ajv.compile(eventSchema);
const base = samples.prepare.request as Command;
const max = Number.MAX_SAFE_INTEGER;
function store() {
  const tx = new Transactions("s1", 2, 48000, "mic1");
  tx.revision = 17;
  return tx;
}

describe("F01 双端事务边界", () => {
  it("无效格式和编辑优先于过期冲突，拒写不改变快照", async () => {
    const tx = store();
    const before = { ...tx.values };
    const send = vi.fn(async () => "0");
    for (const patch of cases.invalid) {
      const raw = { ...base, ...patch };
      expect(command(raw), JSON.stringify(patch)).toBe(false);
      await expect(tx.submit(raw as Command, send)).rejects.toThrow("INVALID_PARAM");
    }
    for (const edit of cases.invalidEdits) {
      const raw = { ...base, baseRevision: 16, args: { edits: [...base.args.edits, edit] } };
      await expect(tx.submit(raw, send)).rejects.toThrow("INVALID_PARAM");
    }
    for (const patch of cases.conflicts) {
      const raw = { ...base, ...patch };
      expect(command(raw)).toBe(true);
      await expect(tx.submit(raw, send)).rejects.toThrow("REVISION_CONFLICT");
    }
    expect(tx.values).toEqual(before);
    expect(tx.revision).toBe(17);
    expect(send).not.toHaveBeenCalled();
    await tx.submit(base, send);
  });

  it("重排字段和正负零共享发送、失败与最终回执", async () => {
    const tx = store();
    const first = tx.command({ "input.gainDb": -0 }, base.requestId);
    const retry = cases.retry as Command;
    const send = vi.fn<() => Promise<string>>().mockRejectedValueOnce(Error("DEVICE_LOST")).mockResolvedValue("3");
    const failed = await Promise.allSettled([tx.submit(first, send), tx.submit(retry, send)]);
    for (const result of failed) expect(result).toMatchObject({ status: "rejected", reason: Error("DEVICE_LOST") });
    expect(send).toHaveBeenCalledOnce();
    expect(tx.revision).toBe(17);
    const pending = tx.submit(first, send);
    const same = tx.submit(retry, send);
    const changed = tx.submit({ ...first, epoch: 3 }, send);
    const other = tx.submit({ ...first, requestId: "next" }, send);
    await Promise.all([
      expect(changed).rejects.toThrow("INVALID_PARAM"),
      expect(other).rejects.toThrow("REVISION_CONFLICT"),
    ]);
    const receipt = await pending;
    expect(await same).toBe(receipt);
    expect(await tx.submit(retry, send)).toBe(receipt);
    expect(receipt.effectiveValues["input.gainDb"]).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(tx.revision).toBe(18);
  });

  it("帧必须为规范 u64 字符串，失败后原 ID 可重试", async () => {
    const tx = store();
    const before = { ...tx.values };
    for (const frame of [...cases.invalidFrames, ...cases.frames]) {
      const valid = typeof frame === "string" && cases.frames.includes(frame);
      expect(applied({ ...samples.apply.response, appliedFrame: frame }), String(frame)).toBe(valid);
      expect(event({ sequence: 1, epoch: 2, revision: 18, kind: "state", payload: {}, frame })).toBe(valid);
      const result = tx.submit(tx.command({ mute: 1 }, `r${tx.revision}`), async () => frame as string);
      if (valid) expect((await result).appliedFrame).toBe(frame);
      else {
        await expect(result).rejects.toThrow("INVALID_PARAM");
        expect(tx.values).toEqual(before);
        expect(tx.revision).toBe(17);
      }
    }
    const next = tx.command({ mute: 0 }, "next");
    await expect(tx.submit(next, async () => "1")).rejects.toThrow("REVISION_CONFLICT");
    expect(tx.values.mute).toBe(1);
    await tx.submit(next, async () => "18446744073709551615");
  });

  it("按码点统计 ID，最大 revision 可以重放但不能递增", async () => {
    const session = "𠮷".repeat(128),
      channel = "𠮷".repeat(80);
    expect(() => new Transactions(session + "x", max, 48000)).toThrow("INVALID_PARAM");
    expect(() => new Transactions(session, max, 48000, channel + "x")).toThrow("INVALID_PARAM");
    expect(() => new Transactions(session, max + 1, 48000)).toThrow("INVALID_PARAM");
    const tx = new Transactions(session, max, 48000, channel);
    tx.revision = max - 1;
    const cmd = tx.command({ mute: 1 }, "a".repeat(80));
    expect(command(cmd)).toBe(true);
    const send = vi.fn(async () => "1");
    const receipt = await tx.submit(cmd, send);
    expect(receipt.revision).toBe(max);
    expect(await tx.submit(cmd, send)).toBe(receipt);
    await expect(tx.submit(tx.command({ mute: 0 }, "next"), send)).rejects.toThrow("REVISION_CONFLICT");
    expect(send).toHaveBeenCalledOnce();
  });

  it("两种回执拒绝错误状态、越界、未知字段和未知参数", () => {
    for (const [validate, receipt] of [
      [accepted, samples.prepare.response],
      [applied, samples.apply.response],
    ] as const) {
      expect(validate({ ...receipt, epoch: max })).toBe(true);
      for (const patch of [
        { extra: true },
        { epoch: max + 1 },
        { requestId: "!" },
        { status: "other" },
        { effectiveValues: { missing: 1 } },
      ])
        expect(validate({ ...receipt, ...patch })).toBe(false);
    }
  });
});
