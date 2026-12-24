// 独立数字直通参考。只依赖约定的声像法则与安全层延迟，不读取内核实现。
export const delay = 32;
export const fixtureVersion = "p0-permutation24-v1";
export const seed = 20261220;

export function fixture(frames, channels) {
  const count = frames * channels;
  if (![1, 2].includes(channels) || !Number.isSafeInteger(frames) || frames < 1 || count > 2 ** 24)
    throw Error("夹具尺寸无效");
  const input = new Float32Array(count);
  // 24 位可逆置换，映射成非零奇数，左右标识不同，峰值小于 1/32 FS。
  for (let i = 0; i < count; i++) {
    let x = (i + seed) & 0xffffff;
    x = Math.imul(x ^ (x >>> 11), 0x7feb352d) & 0xffffff;
    x = Math.imul(x ^ (x >>> 12), 0x846ca68b) & 0xffffff;
    input[i] = (2 * (x ^ (x >>> 11)) - 0xffffff) / 536870912;
  }
  return input;
}

function dry(input, channels, frame, ch) {
  if (frame < 0 || frame * channels >= input.length) return 0;
  return channels === 1 ? Math.fround(input[frame] * Math.fround(1 / Math.sqrt(2))) : input[2 * frame + ch];
}

function mismatch(point, frame, channel, expected, actual) {
  const show = (x) => (Object.is(x, -0) ? "-0" : Number.isFinite(x) ? x : String(x));
  return { point, frame, channel, expected: show(expected), actual: show(actual) };
}

export function checkTaps(input, channels, start, n, planes) {
  for (let i = 0; i < n; i++) {
    for (let ch = 0; ch < 2; ch++) {
      const expected = dry(input, channels, start + i, ch);
      for (let p = ch; p < 4; p += 2) {
        const value = planes[p][i];
        if (!Number.isFinite(value) || !Object.is(expected, value))
          return mismatch(p < 2 ? "input" : "processed", start + i, ch, expected, value);
      }
    }
  }
  return null;
}

export function compareOutputs(reference, output, point) {
  for (let i = 0; i < Math.max(reference.length, output.length); i++) {
    if (!Object.is(reference[i], output[i])) return mismatch(point, i >> 1, i % 2, reference[i], output[i]);
  }
  return null;
}

export function judge(input, channels, output, metadata, tapError = null) {
  const frames = input.length / channels;
  if (!Number.isSafeInteger(frames) || frames <= 0 || ![1, 2].includes(channels)) throw Error("无效源帧");
  let firstError = tapError;
  let measuredLatencyFrames = null;
  let peak = 0,
    power = 0;
  // 延迟从非零标识实测，不能用被测方声明值移动参考窗口。末尾也逐帧检查。
  for (let i = 0; i < Math.max(output.length, (frames + delay) * 2); i++) {
    const frame = i >> 1,
      ch = i % 2;
    const value = output[i];
    const expected = frame >= frames + delay ? undefined : dry(input, channels, frame - delay, ch);
    if (Number.isFinite(value)) {
      if (measuredLatencyFrames === null && value !== 0) measuredLatencyFrames = frame;
      peak = Math.max(peak, Math.abs(value));
      power += value * value;
    }
    if ((!Number.isFinite(value) || !Object.is(expected, value)) && (!firstError || frame < firstError.frame))
      firstError = mismatch("main", frame, ch, expected, value);
  }
  for (const [point, expected, actual] of [
    ["frames", String(frames), metadata.frames],
    ["latencyFrames", delay, metadata.latencyFrames],
    ["measuredLatencyFrames", delay, measuredLatencyFrames],
    ["invalidSamples", 0, metadata.invalidSamples],
  ]) {
    if (expected !== actual) firstError ??= { point, frame: null, expected, actual };
  }
  return {
    firstError,
    measuredLatencyFrames,
    peak,
    rms: Math.sqrt(power / (frames * 2)),
    outputFrames: output.length / 2,
  };
}
