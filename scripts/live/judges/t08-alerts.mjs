import { frame, list, need, record } from "./t08-contract.mjs";

// 每例独立重置。刺激从帧 0 开始，按类别采集指定测点。紧接着记录连续 100 个
// 20ms 正常窗口。observations 是 UI 首见和活动列表移除时间（单调毫秒，相对帧 0）。
// 通知去重不能代替 UI 观测。阴性若误报，也必须提供完整恢复记录。
const kinds = ["inputClip", "silence", "device", "noise", "quietVoice", "chainClip", "interruption"];
const ratio = 10 ** 0.6;

function condition(kind, x, rate, path, recovery) {
  if (kind.endsWith("Clip")) {
    record(x, "tap pcm", path);
    need(x.tap === (kind === "inputClip" ? "firstPCM" : "preSafety"), path);
    const pcm = list(x.pcm, path, recovery ? rate / 50 : 3);
    let run = 0,
      hit = false;
    for (const sample of pcm) {
      need(Number.isFinite(sample), path);
      run = Math.abs(sample) >= 0.999 ? run + 1 : 0;
      if (run >= 3) hit = true;
    }
    if (!recovery && !hit)
      need(
        pcm.slice(0, 2).every((v) => Math.abs(v) >= 0.999),
        path,
        "非临界削波阴性",
      );
    return hit;
  }
  if (kind === "device") {
    record(x, "event readFrames", path);
    need(["lost", "changed", "none"].includes(x.event) && [0, rate / 50].includes(x.readFrames), path);
    if (!recovery) need(x.event !== "none" || x.readFrames === 0, path, "缺少设备事件或读流失败");
    return x.event === "lost" || x.readFrames === 0;
  }
  if (kind === "interruption") {
    record(x, "expected received discontinuity underruns", path);
    const gap = frame(x.received, path) - frame(x.expected, path);
    need(
      gap >= 0n && typeof x.discontinuity === "boolean" && Number.isSafeInteger(x.underruns) && x.underruns >= 0,
      path,
    );
    return gap > 0n || x.discontinuity || x.underruns > 0;
  }
  record(x, "power speech baseline state", path);
  need(Number.isFinite(x.power) && x.power >= 0 && typeof x.speech === "boolean", path);
  need(x.baseline === null || (Number.isFinite(x.baseline) && x.baseline > 0), path);
  need(["running", "paused", "muted", "off"].includes(x.state), path);
  if (recovery) need(x.state === "running", path);
  if (kind === "silence") return x.state === "running" && x.power < 10 ** -6.5;
  if (kind === "noise") return x.baseline !== null && !x.speech && x.power >= x.baseline * ratio;
  return x.speech && (x.baseline === null || x.power > x.baseline * ratio) && x.power < 10 ** -3.5;
}

export function alerts(rows, rate, check) {
  list(rows, "alerts", 280);
  const stats = new Map(
    kinds.map((k) => [
      k,
      { positive: 0, negative: 0, tp: 0, fp: 0, gaps: 0, missedCritical: 0, latency: 0, recoveryErrors: 0 },
    ]),
  );
  for (const row of rows) {
    const { id, kind, stimulus, recovery, observations, confirmedMs } = row;
    record(row, "id kind stimulus recovery observations confirmedMs", id);
    const s = stats.get(kind);
    need(s, id);
    const windows = { silence: 500, noise: 150, quietVoice: 250 }[kind] ?? 1;
    const end = windows > 1 ? windows * 20 : kind.endsWith("Clip") ? 3000 / rate : 0;
    const hits = list(stimulus, id, windows).map((x, i) => condition(kind, x, rate, `${id}.stimulus.${i}`, false));
    const positive = hits.every(Boolean);
    // 持续型阴性只差最后一个窗口。整段静音豁免或缺基线不能抵扣临界样本。
    if (windows > 1 && !positive) {
      need(hits.slice(0, -1).every(Boolean), id, "非近边界阴性");
    }
    if (kind === "noise" || kind === "quietVoice")
      need(
        stimulus.every((x) => x.baseline === stimulus[0].baseline),
        id,
        "刺激期间基线改变",
      );
    const device = kind === "device" && positive;
    need(device ? Number.isFinite(confirmedMs) && confirmedMs >= 0 : confirmedMs === null, `${id}.confirmedMs`);
    // 阴性末窗已恢复，误报清除不能额外宽限 20ms。
    const start = device ? confirmedMs : windows > 1 && !positive ? end - 20 : end;
    let previous = stimulus.at(-1);
    for (const x of list(recovery, `${id}.recovery`, 100)) {
      need(!condition(kind, x, rate, `${id}.recovery`, true), id, "恢复未连续满两秒");
      if (kind.endsWith("Clip")) {
        const edge = [...previous.pcm.slice(-2), ...x.pcm.slice(0, 2)];
        for (const i of [0, 1])
          need(
            edge.slice(i, i + 3).some((v) => Math.abs(v) < 0.999),
            id,
            "跨窗口持续削波",
          );
      }
      if (kind === "interruption") {
        const next = frame(previous.received, id) + BigInt(rate / 50);
        need(frame(x.expected, id) === next, id, "恢复序号不连续");
      }
      if (kind === "noise" || kind === "quietVoice") need(x.baseline === stimulus[0].baseline, id, "恢复期间基线改变");
      previous = x;
    }
    const gap = kind === "interruption" && stimulus[0].expected !== stimulus[0].received;
    if (gap) s.gaps++;
    if (positive) s.positive++;
    else s.negative++;
    list(observations, id, observations?.length ? 1 : 0);
    if (!observations.length) {
      if (gap || device) s.missedCritical++;
      continue;
    }
    const event = observations[0];
    record(event, "kind visibleMs clearedMs", id);
    need(
      event.kind === kind &&
        Number.isFinite(event.visibleMs) &&
        event.visibleMs >= 0 &&
        Number.isFinite(event.clearedMs) &&
        event.clearedMs >= event.visibleMs,
      id,
    );
    if (positive) {
      need(event.visibleMs >= end, id, "早于触发窗口");
      s.tp++;
      s.latency = Math.max(s.latency, event.visibleMs - end);
    } else s.fp++;
    if (event.clearedMs !== start + 2000) s.recoveryErrors++;
  }
  for (const [kind, s] of stats) {
    need(s.positive === 20 && s.negative === 20, kind, "需各20例阳性和临界阴性");
    if (kind === "interruption") need(s.gaps > 0, kind, "缺少序号缺口");
    check(`${kind}.recall`, s.tp / 20, ">=", 0.95);
    check(`${kind}.precision`, s.tp / (s.tp + s.fp || 1), ">=", 0.95);
    check(`${kind}.missedCritical`, s.missedCritical);
    check(`${kind}.visibleMs`, s.latency, "<=", 500);
    check(`${kind}.recoveryErrors`, s.recoveryErrors);
  }
  return Object.fromEntries(stats);
}
