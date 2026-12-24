// 参考夹具与测量不读取生产内核、预设或渲染参数。
export const vowels = [
  { id: "a", f0: 100, f1: 700, f2: 1600 },
  { id: "e", f0: 120, f1: 480, f2: 2160 },
];
export const limits = { pitchCents: 25, driftCents: 20, formantRelative: 0.08, rt60Relative: 0.15, frames: 1 };
export function vowel(rate, { f0, f1, f2 }) {
  const pcm = new Float32Array(rate + 137);
  const peak = (hz, center, width) => Math.exp(-0.5 * ((hz - center) / width) ** 2);
  for (let h = 1; h * f0 < 4500; h++) {
    const hz = f0 * h;
    const gain = 0.012 * (0.45 / h + peak(hz, f1, 110) + 0.8 * peak(hz, f2, 155) + 0.25 * peak(hz, 3700, 180));
    const step = (2 * Math.PI * hz) / rate;
    for (let i = 0; i < pcm.length; i++) pcm[i] += gain * Math.sin(step * i);
  }
  for (let i = 0; i < rate / 50; i++) {
    pcm[i] *= (i * 50) / rate;
    pcm[pcm.length - 1 - i] *= (i * 50) / rate;
  }
  return pcm;
}

function median(xs) {
  const sorted = xs.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return (sorted[mid] + sorted[(sorted.length - 1) >> 1]) / 2;
}
function vertex(left, center, right) {
  return center > (left + right) / 2 ? (0.5 * (left - right)) / (left + right - 2 * center) : 0;
}
// 固定 40–320 Hz 搜索区，不用目标音高挑选周期。短步长抽取仅用于低带宽合成夹具。
function period(frame, rate) {
  const stride = Math.floor(rate / 24000);
  const fs = rate / stride;
  const end = Math.ceil(fs / 40);
  const scores = new Float64Array(end + 2);
  const start = Math.floor(fs / 320);
  let best = 0;
  for (let lag = start - 1; lag <= end + 1; lag++) {
    let xy = 0,
      xx = 0,
      yy = 0;
    for (let i = lag * stride; i < frame.length; i += stride) {
      const x = frame[i],
        y = frame[i - lag * stride];
      xy += x * y;
      xx += x * x;
      yy += y * y;
    }
    scores[lag] = xy / Math.sqrt(xx * yy || 1);
    best = Math.max(best, scores[lag]);
  }
  for (let lag = start; lag <= end; lag++) {
    const a = scores[lag - 1],
      b = scores[lag],
      c = scores[lag + 1];
    if (b >= Math.max(0.65, best - 0.05) && b > a && b >= c)
      return { hz: fs / (lag + vertex(a, b, c)), correlation: b };
  }
  return { hz: null, correlation: best };
}

// Hann 加窗后按 5 Hz 间隔计算功率，平滑谐波梳状谱，分别在固定频带内寻峰。
function envelope(frame, rate) {
  const samples = Float64Array.from(frame, (v, i) => v * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frame.length)));
  const power = new Float64Array(681);
  for (let k = 1; k < power.length; k++) {
    const coef = 2 * Math.cos((2 * Math.PI * 5 * k) / rate);
    let a = 0,
      b = 0;
    for (let i = 0; i < samples.length; i++) {
      const next = samples[i] + coef * a - b;
      b = a;
      a = next;
    }
    // 轻微预加重（约 0.6 dB/倍频程），减小低次谐波对峰位的向下牵引。
    power[k] = (a * a + b * b - coef * a * b) * k ** 0.2;
  }
  const smooth = new Float64Array(630);
  for (let k = 40; k < smooth.length; k++)
    for (let j = -40; j <= 40; j++) smooth[k] += power[k + j] * Math.exp(-0.5 * (j / 19) ** 2);
  function peak(lo, hi) {
    let i = lo;
    for (let k = lo + 1; k <= hi; k++) if (smooth[k] > smooth[i]) i = k;
    if (i === lo || i === hi || smooth[i] <= 0) return null;
    return 5 * (i + vertex(smooth[i - 1], smooth[i], smooth[i + 1]));
  }
  return { f1: peak(50, 210), f2: peak(220, 620) };
}
export function measure(pcm, rate, formants) {
  const windows = [];
  for (let i = 2; i <= 8; i++) {
    const start = (i * rate) / 10;
    const frame = pcm.subarray(start, start + rate / 10);
    windows.push({ start, ...period(frame, rate), ...(formants ? envelope(frame, rate) : {}) });
  }
  const values = (key) => windows.map((w) => w[key]).filter(Number.isFinite);
  const center = (key) => (values(key).length >= 5 ? median(values(key)) : null);
  return { windows, f0: center("hz"), f1: center("f1"), f2: center("f2") };
}
export function pitchError(measured, expected) {
  if (!measured.f0) return null;
  return median(measured.windows.filter((w) => w.hz).map((w) => Math.abs(1200 * Math.log2(w.hz / expected))));
}

// Schroeder 双声道能量反向积分；-5 到 -35 dB 最小二乘 T30 外推。
export function decay(left, right, rate) {
  const energy = new Float64Array(left.length);
  let sum = 0;
  for (let i = left.length - 1; i >= 0; i--) {
    sum += left[i] ** 2 + right[i] ** 2;
    energy[i] = sum;
  }
  let n = 0,
    x = 0,
    y = 0,
    xx = 0,
    xy = 0,
    yy = 0,
    firstDb,
    lastDb;
  for (let i = 0; i < energy.length; i++) {
    const db = 10 * Math.log10(energy[i] / sum);
    if (!(db >= -35 && db <= -5)) continue;
    firstDb ??= db;
    lastDb = db;
    const t = i / rate;
    n++;
    x += t;
    y += db;
    xx += t * t;
    xy += t * db;
    yy += db * db;
  }
  const cov = n * xy - x * y;
  const r2 = cov ** 2 / ((n * xx - x * x) * (n * yy - y * y));
  const valid = firstDb - lastDb >= 25 && cov < 0 && r2 >= 0.95;
  return {
    rt60: valid ? (-60 * (n * xx - x * x)) / cov : null,
    r2: Number.isFinite(r2) ? r2 : null,
    n,
    firstDb,
    lastDb,
  };
}

export function check(row, name, error, limit) {
  row.checks[name] = { error, limit };
  if (!Number.isFinite(error)) row.blocked.push(name);
  else if (Math.abs(error) > limit) row.failures.push(name);
}
export function outcome(rows) {
  if (rows.some((r) => r.failures.length)) return { status: "FAIL", exitCode: 1 };
  if (!rows.length || rows.some((r) => r.blocked.length)) return { status: "BLOCKED", exitCode: 2 };
  return { status: "DIAGNOSTIC", exitCode: 0 };
}
