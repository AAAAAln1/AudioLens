import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, protocol, schedule } from "../../scripts/live/preset-overhead-check.mjs";

function fixture(preset = [110, 110, 110, 110, 110], direct = [100, 100, 100, 100, 100]) {
  const raw = {
    protocol: structuredClone(protocol),
    identity: { maxPresetOverheadRatio: 0.1 },
    inputHash: "a".repeat(64),
    paramsHash: "b".repeat(64),
    samples: [],
  };
  let clock = 9007199254740993n;
  for (const slot of schedule()) {
    const startNs = String(clock);
    clock += BigInt(slot.warmup ? 999999 : { direct, preset }[slot.mode][slot.round - 1]);
    raw.samples.push({
      slot,
      startNs,
      endNs: String(clock),
      inputHash: raw.inputHash,
      paramsHash: raw.paramsHash,
      outputHash: "c".repeat(64),
      resultHash: "d".repeat(64),
      sampleRate: 48000,
      frames: 192000,
    });
  }
  return raw;
}

test("两轮预热后五轮交错，边界 10% 计入预算内且仅作诊断", () => {
  const raw = fixture();
  assert.equal(raw.samples.filter((s) => s.slot.warmup).length, 4);
  assert.equal(raw.samples.map((s) => s.slot.mode[0]).join(""), "dppddppddppddp");
  const result = evaluate(raw);
  assert.equal(result.ratio, 0.1);
  assert.equal(result.exitCode, 0);
  assert.equal(result.formal, false);
});

test("两组分别取中位数，忽略预热和伪造结论，超 1 ns 失败", () => {
  const raw = fixture([111, 111, 10, 200, 1000], [50, 100, 100, 200, 1000]);
  raw.withinBudget = true;
  const result = evaluate(raw);
  assert.equal(result.directMedianNs, 100);
  assert.equal(result.presetMedianNs, 111);
  assert.equal(result.exitCode, 1);
  assert.equal(result.withinBudget, false);
});

for (const [name, change, reason] of [
  ["漏轮", (r) => r.samples.pop(), /轮数/],
  ["重复样本", (r) => (r.samples[5] = r.samples[4]), /交错/],
  ["预算变化", (r) => (r.identity.maxPresetOverheadRatio = 0.2), /预算/],
  ["替换夹具", (r) => (r.protocol.fixtureHash = ""), /夹具/],
  ["预热输入变化", (r) => (r.samples[1].inputHash = ""), /输入/],
  ["参数不等", (r) => (r.samples[4].paramsHash = ""), /参数/],
  ["输出差异", (r) => (r.samples[5].outputHash = "f".repeat(64)), /PCM/],
  ["处理结果差异", (r) => (r.samples[6].resultHash = "f".repeat(64)), /处理结果/],
  ["帧数差异", (r) => r.samples[7].frames--, /帧数/],
  ["采样率差异", (r) => (r.samples[8].sampleRate = 44100), /采样率/],
  ["零时长", (r) => (r.samples[0].endNs = r.samples[0].startNs), /计时/],
  ["重叠", (r) => (r.samples[1].startNs = r.samples[0].startNs), /计时/],
  ["非法时间", (r) => (r.samples[3].endNs = "NaN"), /时间戳/],
]) {
  test(`拒绝${name}`, () => {
    const raw = fixture();
    change(raw);
    assert.throws(() => evaluate(raw), reason);
  });
}
