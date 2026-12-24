import { STATE_WORDS } from "./kernel";
import type { Mixer } from "./mix";

const STRIDE = 64 + 8;
const BASE = 7 * STATE_WORDS;
export const MIX_WORDS = BASE + 4 * STRIDE + 1;

/** 仅用于开始/恢复录制。清除取点前排队的 PCM，不改变参数平滑、滤波器或最终静音状态。 */
export function capture(mix: Mixer, out: Float64Array) {
  if (out.length !== MIX_WORDS) return false;
  for (let i = 0; i < 4; i++) {
    const s = mix.strips[i]!,
      at = BASE + i * STRIDE;
    // 只清理写入工程的历史。实时耳机与节目总线继续读取各自原来的前瞻和推前延迟。
    if (!s.dsp.startRecording(out, i * STATE_WORDS)) {
      mix.endRecording();
      return false;
    }
    s.recording = true;
    s.preRoll = s.delay.length / 2;
    out.fill(0, at, at + 64);
    out.set(s.sends, at + 64);
    out[at + 67] = s.position;
    out[at + 68] = s.duck;
    out[at + 69] = s.hold;
    out[at + 70] = s.average;
    out[at + 71] = s.gain;
  }
  const recording = mix.buses[2]!;
  recording.emergency(!mix.muted);
  recording.emergency(mix.muted);
  if (!recording.capture(out, 6 * STATE_WORDS)) {
    mix.endRecording();
    return false;
  }
  // 重放只读取录音总线。保留 v2 固定布局，不持久化节目和耳机总线的历史样本。
  for (let i = 4; i < 6; i++) out.copyWithin(i * STATE_WORDS, 6 * STATE_WORDS, BASE);
  out[MIX_WORDS - 1] = Number(mix.muted);
  return true;
}

/** 只在离线重放实例加载。失败时丢弃该实例，绝不写入实时图。 */
export function restore(mix: Mixer, state: Float64Array) {
  if (state.length !== MIX_WORDS || state.some((v) => !Number.isFinite(v)) || ![0, 1].includes(state[MIX_WORDS - 1]!))
    throw Error("INCOMPLETE_SESSION");
  for (let i = 0; i < 4; i++) {
    const s = mix.strips[i]!,
      at = BASE + i * STRIDE;
    s.dsp.restore(state, i * STATE_WORDS);
    s.delay.set(state.subarray(at, at + 64));
    for (let b = 0; b < 3; b++) s.sends[b] = state[at + 64 + b]!;
    s.position = state[at + 67]!;
    s.duck = state[at + 68]!;
    s.hold = state[at + 69]!;
    s.average = state[at + 70]!;
    s.gain = state[at + 71]!;
    if (
      !Number.isInteger(s.position) ||
      s.position < 0 ||
      s.position >= 64 ||
      s.position % 2 ||
      s.duck < 0 ||
      s.duck > 1 ||
      s.average < 0 ||
      s.gain < 0 ||
      s.gain > 2 ||
      !Number.isInteger(s.hold) ||
      s.hold < 0 ||
      s.hold > 192001 ||
      s.sends.some((g) => g < 0 || g > 1)
    )
      throw Error("INCOMPLETE_SESSION");
  }
  for (let i = 0; i < 3; i++) mix.buses[i]!.restore(state, (4 + i) * STATE_WORDS);
  mix.muted = Boolean(state[MIX_WORDS - 1]);
}
