import createFFmpegCore, { type FFmpegCore } from "@ffmpeg/core";
import wasmUrl from "@ffmpeg/core/wasm?url";
import limits from "../../../config/limits.json";
import { AudioLensError } from "../errors";
import { buildExtractArgs } from "./extract";
import { parseProbe, PROBE_FIELDS } from "./ffprobe";
import { buildMuxArgs } from "./mux";
import type { FFmpegBridge, MediaInput, VideoProbe } from "./probe";

/** 一个 Worker 只处理一次导入或回封，任务结束后连同 WASM 内存一起释放。 */
export class WasmBridge implements FFmpegBridge {
  private core!: FFmpegCore;
  private report: (stage: string) => void = () => undefined;
  private phase = "";
  private percent = -1;

  async load(report?: (stage: string) => void): Promise<void> {
    if (report) this.report = report;
    try {
      // Emscripten 默认按固定文件名定位，生产包必须传入 Vite 生成的带哈希地址。
      const wasmURL = new URL(wasmUrl, import.meta.url).href;
      this.core = await createFFmpegCore({ mainScriptUrlOrBlob: `#${btoa(JSON.stringify({ wasmURL }))}` });
      this.core.setProgress(({ progress }) => {
        const percent = Math.floor(progress * 100);
        if (percent > this.percent && percent < 100) {
          this.percent = percent;
          this.report(`${this.phase} ${percent}%`);
        }
      });
    } catch {
      throw new AudioLensError("FFMPEG_MISSING", "视频组件加载失败，请刷新页面后重试");
    }
  }

  /** 使用固定虚拟路径，原文件仅以只读方式挂载。 */
  private withFile<T>(input: MediaInput, name: string, run: (path: string) => T): T {
    const fs = this.core.FS;
    if (input instanceof Uint8Array) {
      fs.writeFile(name, input);
      try {
        return run(name);
      } finally {
        fs.unlink(name);
      }
    }
    const dir = `/src-${name}`;
    fs.mkdir(dir);
    fs.mount(fs.filesystems.WORKERFS, { blobs: [{ name, data: input }] }, dir);
    try {
      return run(`${dir}/${name}`);
    } finally {
      fs.unmount(dir);
      fs.rmdir(dir);
    }
  }

  private inspect(path: string, options: string[]): string {
    const { FS } = this.core;
    // 0.12.10 的 ffprobe 成功也会返回 -1，以实际输出及错误日志判断。
    let failed = false;
    this.core.setLogger(({ type, message }) => {
      if (type === "stderr" && message && message !== "Aborted()") failed = true;
    });
    try {
      this.core.ffprobe("-v", "error", "-protocol_whitelist", "file", ...options, "-o", "report.txt", path);
      if (failed) throw new AudioLensError("DECODE_FAILED", "视频流读取失败，请检查文件是否完整");
      const text = new TextDecoder().decode(FS.readFile("report.txt"));
      FS.unlink("report.txt");
      return text;
    } finally {
      this.core.reset();
    }
  }

  async probe(input: MediaInput): Promise<VideoProbe> {
    this.report("检查视频和音轨");
    return this.withFile(input, "media", (path) => {
      const json = this.inspect(path, ["-show_entries", PROBE_FIELDS, "-of", "json"]);
      return parseProbe(json, () =>
        this.inspect(path, ["-select_streams", "V:0", "-show_entries", "packet=flags", "-of", "csv=p=0"]),
      );
    });
  }

  private run(args: string[], output: string, mux: boolean): Uint8Array {
    const { FS } = this.core;
    this.phase = mux ? "写入新音轨" : "读取音轨";
    this.percent = -1;
    this.report(this.phase);
    try {
      if (this.core.exec("-v", "error", "-xerror", ...args) !== 0) {
        if (mux) throw new AudioLensError("MUX_VERIFY_FAILED", "原画面无法直接写入 MP4，可以单独导出 WAV");
        throw new AudioLensError("EXTRACT_FAILED", "无法提取音轨，请检查视频格式或文件完整性");
      }
      const size = FS.stat(output).size;
      if (!size) throw new AudioLensError("EXTRACT_FAILED", "视频组件未生成有效文件");
      if (size > limits.maxVideoBytes) throw new AudioLensError("VIDEO_TOO_LARGE", "生成文件过大，请缩短视频");
      const result = FS.readFile(output);
      FS.unlink(output);
      return result;
    } finally {
      this.core.reset();
    }
  }

  async extract(input: MediaInput): Promise<Uint8Array> {
    return this.withFile(input, "media", (path) => this.run(buildExtractArgs(path, "track.wav"), "track.wav", false));
  }

  /** 跳过片头，黑场再尝试中段。末次不寻址，兼容单帧及没有索引的素材。 */
  poster(input: MediaInput, probe: VideoProbe): Blob | null {
    const video = probe.videoStreams[0];
    const start = Math.max(0, video?.start ?? 0);
    const duration =
      video?.duration === 0 || video?.duration === undefined ? probe.durationSamples / 48000 - start : video.duration;
    const times = new Set<number>();
    if (Number.isFinite(duration) && duration > 0.1 && video?.frameCount !== 1) {
      // 优先使用已探测到的独立帧，避免在长 GOP 中间寻址时额外解码整组参考帧。
      const rate = video?.frameRate ?? 0;
      const keys = video?.keyframeOrder ?? [];
      for (const target of [Math.min(12, duration * 0.21), duration * 0.58]) {
        const key = rate > 0 ? keys.find((n) => n > 0 && n / rate >= target) : undefined;
        times.add(start + (key && key / rate < duration ? key / rate : target));
      }
    }
    times.add(0);
    this.percent = 100;
    try {
      return this.withFile(input, "media", (path) => {
        for (const seconds of times) {
          const frame = this.readPoster(path, seconds);
          if (frame) return frame;
        }
        return null;
      });
    } catch {
      return null;
    }
  }

  private readPoster(path: string, seconds: number): Blob | null {
    const { FS } = this.core;
    const seek = seconds ? ["-ss", seconds.toFixed(3)] : [];
    const source = ["-v", "error", "-protocol_whitelist", "file", ...seek, "-i", path];
    const frame = ["-map", "0:V:0", "-frames:v", "1", "-vf"];
    const jpeg = [...frame, "scale=480:270:force_original_aspect_ratio=decrease", "-q:v", "3", "poster.jpg"];
    // 同一帧同时输出小尺寸灰度图，避免仅有角标的黑场被当作封面。
    const luma = [...frame, "scale=32:18", "-pix_fmt", "gray", "-f", "rawvideo", "poster.gray"];
    try {
      if (this.core.exec(...source, ...jpeg, ...luma) !== 0) return null;
      const pixels = FS.readFile("poster.gray");
      if (pixels.length !== 576 || pixels.filter((value) => value > 24).length < 46) return null;
      const bytes = FS.readFile("poster.jpg");
      return bytes.length ? new Blob([bytes], { type: "image/jpeg" }) : null;
    } catch {
      return null;
    } finally {
      for (const file of ["poster.jpg", "poster.gray"]) {
        try {
          FS.unlink(file);
        } catch {
          // 取帧失败时对应文件可能尚未生成。
        }
      }
      this.core.reset();
    }
  }

  async mux(video: MediaInput, audio: MediaInput): Promise<Uint8Array> {
    return this.withFile(video, "media", (v) =>
      this.withFile(audio, "audio.wav", (a) => this.run(buildMuxArgs(v, a, "new.mp4"), "new.mp4", true)),
    );
  }
}
