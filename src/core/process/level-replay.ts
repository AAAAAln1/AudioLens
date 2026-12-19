import { isAudioSource } from "../audio/AudioSource";
import { AudioLensError } from "../errors";
import type { PassOptions } from "./product-pass";
import type { PlanInput, ProductPlan } from "./product-plan-base";

export const MAX_REPLAY_BYTES = 96 * 1024 * 1024;

/** 只保留电平段的只读输入，不保留请求、测量器、进度回调或将被转移的最终缓冲。 */
export interface LevelState {
  readonly plan: ProductPlan;
  readonly loudnessTargetOverride: number | null;
  readonly levels: { lufs: number; lra: number; tp: number } | null;
  readonly stageWarnings: ReadonlyMap<string, string[]>;
  readonly resume: PassOptions["resume"];
}

// 只放行明确在第 16 段及以后读取的参数。peak.declip 在第 1 段就参与渲染。
const LEVEL_KEYS = new Set([
  "loudness.preserveInput",
  "loudness.targetLufs",
  "loudness.targetTruePeakDbtp",
  "loudness.lraProtection",
  "peak.limiterMarginDb",
  "peak.peakIterations",
  "peak.clipMix",
  "peak.softClipKnee",
  "peak.softClipCeiling",
  "peak.clipType",
]);

/** 仅供单个处理 Worker 独占。命中也要重新核对每个声道的原始字节。 */
export class LevelReplay {
  private key: string | null = null;
  private state: LevelState | null = null;

  constructor(readonly preview: boolean) {}

  async take(input: PlanInput): Promise<LevelState | null> {
    const audio = input.input;
    let next: string | null = null;
    if (
      !isAudioSource(audio) &&
      input.collectOutput &&
      input.stageWarnings &&
      !input.onProgress &&
      !input.reference &&
      !input.automation &&
      !input.sections &&
      audio[0]?.length &&
      audio[0].byteLength * audio.length <= MAX_REPLAY_BYTES &&
      globalThis.crypto?.subtle
    ) {
      try {
        const digests = [];
        for (const channel of audio) {
          const hash = await globalThis.crypto.subtle.digest("SHA-256", channel);
          digests.push(Array.from(new Uint8Array(hash)));
        }
        const params = Object.entries(input.params).filter(([key]) => !LEVEL_KEYS.has(key));
        next = JSON.stringify(
          [digests, input.sampleRate, input.chunkSamples, input.metricsBefore, params],
          (_, value) => {
            if (typeof value !== "number") return value;
            if (Object.is(value, -0)) return "-0";
            return Number.isFinite(value) ? value : String(value);
          },
        );
      } catch {
        // 部分离线环境没有可用的摘要服务，此时退回完整处理。
      }
    }
    const cached = next && next === this.key ? this.state : null;
    this.key = next;
    this.state = null;
    return cached;
  }

  save(state: LevelState): void {
    if (this.key && state.resume?.start === 16) this.state = state;
  }
}

/** 超预算时借用最终输出区。只记录块视图，保留空块、延迟和 flush 的边界。 */
export class OutputBlocks {
  readonly blocks: Float32Array[][] = [];
  private offset = 0;

  constructor(private readonly target: Float32Array[]) {}

  get length(): number {
    return this.blocks.length;
  }

  push(chunk: Float32Array[]): void {
    const start = this.offset;
    const length = chunk[0]?.length ?? 0;
    if (!length) {
      this.blocks.push(chunk);
      return;
    }
    const end = start + length;
    if (end > this.target[0]!.length || chunk.length !== this.target.length || chunk.some((c) => c.length !== length)) {
      throw new AudioLensError("PROCESS_OUTPUT_INVALID", "电平段输入块长度或声道数异常");
    }
    this.blocks.push(
      this.target.map((channel, index) => {
        channel.set(chunk[index]!, start);
        return channel.subarray(start, end);
      }),
    );
    this.offset = end;
  }

  finish(): void {
    if (this.offset !== this.target[0]!.length)
      throw new AudioLensError("PROCESS_OUTPUT_INVALID", "电平段输入长度异常");
  }
}
