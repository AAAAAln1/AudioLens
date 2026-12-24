import { list, need, record } from "./t08-contract.mjs";

// 每个窗口是独立测点的 20ms 线性均方功率、绝对峰值、VAD、低高频功率、
// 同声道连续三个样本绝对值的最小值在窗口内的最大值（跨窗保留两个样本）。
// endpoint 是脱敏稳定引用。decision 是实际 UI 事件，拒绝时 values/patch 均为 null。
const scenarios = ["clean", "soft", "noise", "clip", "noSpeech", "switch"];
const db = (power) => (power > 0 ? 10 * Math.log10(power) : null);
function median(rows) {
  const sorted = rows.map((x) => x.power).sort((a, b) => a - b);
  return (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
}

function expected(row, path) {
  const { windows } = row;
  for (const w of list(windows, path, 750)) {
    record(w, "endpoint power peak speech low high triple", path);
    need(typeof w.endpoint === "string" && w.endpoint.trim() && typeof w.speech === "boolean", path);
    need(
      [w.power, w.peak, w.low, w.high, w.triple].every((n) => Number.isFinite(n) && n >= 0),
      path,
    );
    need(w.power <= w.peak ** 2 + 1e-12 && w.triple <= w.peak && w.peak <= 1, path);
  }
  if (windows.some((x) => x.endpoint !== windows[0].endpoint)) return ["switch", "confirmAndRestart"];
  if (windows.some((x) => x.triple >= 0.999)) return ["clip", "lowerAndRetry"];
  const floor = median(windows.slice(0, 150));
  const levels = [0, 50, 100].map((i) => median(windows.slice(i, i + 50)));
  if (Math.max(...levels) >= Math.max(1e-10, Math.min(...levels)) * 10 ** 0.6) return ["noise", "stabilizeAndRetry"];
  const voice = (x) => x.speech && x.power > floor * 10 ** 0.6;
  const normal = windows.slice(150, 550).filter(voice);
  const loud = windows.slice(550);
  if (normal.length < 150 || loud.filter(voice).length < 50) return ["noSpeech", "repeatSpeech"];
  const mean = (key) => normal.reduce((sum, x) => sum + x[key], 0) / normal.length;
  const power = mean("power"),
    rms = db(power),
    peak = 20 * Math.log10(Math.max(...loud.map((x) => x.peak)));
  const noise = db(floor);
  const scenario = floor > 1e-6 ? "noise" : rms < -35 ? "soft" : "clean";
  const gain = Math.floor(10 * Math.min(9, -20 - rms, -6 - peak)) / 10;
  if (gain < -9) return [scenario, "lowerAndRetry"];
  const patch = { "input.gainDb": gain };
  if (floor > 1e-6) patch.noise = Math.min(12, Math.round(60 + noise));
  if (mean("low") > power * 0.4) Object.assign(patch, { hpfOn: 1, hpf: 80 });
  return [
    scenario,
    "preview",
    {
      noise,
      rms,
      peak,
      snr: floor > 0 ? db((power - floor) / floor) : null,
      ratio: normal.length / 400,
      low: db(mean("low")),
      high: db(mean("high")),
      dynamic: peak - rms,
      headroom: -peak,
    },
    patch,
  ];
}

function matches(actual, reference, path) {
  if (!reference) return actual === null;
  if (actual === null) return false;
  record(actual, Object.keys(reference).join(" "), path);
  return Object.entries(reference).every(([key, value]) =>
    value === null ? actual[key] === null : Number.isFinite(actual[key]) && Math.abs(value - actual[key]) <= 1e-8,
  );
}

export function auditions(rows, check) {
  const counts = new Map(scenarios.map((k) => [k, 0]));
  let correct = 0;
  for (const row of list(rows, "auditions", 60)) {
    const { id, decision } = row;
    record(row, "id scenario windows decision", id);
    record(decision, "rule action values patch", id);
    const [scenario, action, values, patch] = expected(row, id);
    need(row.scenario === scenario, id, "场景与测点不符");
    counts.set(scenario, counts.get(scenario) + 1);
    if (
      decision.rule === "live-1.1" &&
      decision.action === action &&
      matches(decision.values, values, id) &&
      matches(decision.patch, patch, id)
    )
      correct++;
  }
  for (const [name, n] of counts) need(n === 10, name, "每个试音场景需要10次");
  check("auditions.agreement", correct / 60, ">=", 1);
}
