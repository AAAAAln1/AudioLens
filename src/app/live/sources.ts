import { sampleAudioAssetPath, sampleDisplayName } from "../../core/audio/samples";
import { loadSampleAsset } from "../sample-loader";
import { runVideoJob } from "../video-jobs";
import type { WebGraph } from "./graph";

export type SourceKind = "demo" | "file" | "mic" | "tab";
/** 保留点击手势，在异步开图前请求共享。任何准备错误都必须释放迟到的流。 */
export async function prepareSource(kind: SourceKind, open: () => Promise<void>) {
  if (kind !== "tab") {
    await open();
    return null;
  }
  if (!navigator.mediaDevices?.getDisplayMedia) throw Error("UNSUPPORTED");
  const display = navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: "browser" },
    audio: { suppressLocalAudioPlayback: true },
  } as DisplayMediaStreamOptions);
  try {
    const [stream] = await Promise.all([display, open()]);
    return stream;
  } catch (error) {
    void display.then(
      (s) => s.getTracks().forEach((t) => t.stop()),
      () => undefined,
    );
    throw error;
  }
}
let job = 60000;
export function errorName(e: unknown) {
  if (e instanceof DOMException)
    return (
      (
        {
          NotAllowedError: "PERMISSION_DENIED",
          NotFoundError: "DEVICE_LOST",
          NotReadableError: "DEVICE_BUSY",
          OverconstrainedError: "UNSUPPORTED",
          QuotaExceededError: "STORAGE_FULL",
        } as Record<string, string>
      )[e.name] ?? "UNSUPPORTED"
    );
  return e instanceof Error ? e.message : "UNSUPPORTED";
}
export class Input {
  stream?: MediaStream;
  media?: HTMLAudioElement;
  settings: MediaTrackSettings = {};
  name = "";
  details = "";
  private url = "";
  private node?: AudioNode;
  readonly gain: GainNode;
  private cancelled = false;
  private abort = new AbortController();
  constructor(
    readonly graph: WebGraph,
    readonly kind: SourceKind,
    readonly ended: () => void,
  ) {
    this.gain = graph.context.createGain();
    this.gain.gain.value = 0;
  }
  async open(file?: File, device?: string, display?: MediaStream | null) {
    const ctx = this.graph.context;
    if (this.kind === "mic" || this.kind === "tab") {
      const devices = navigator.mediaDevices;
      if (!devices || (this.kind === "mic" && !devices.getUserMedia)) {
        display?.getTracks().forEach((t) => t.stop());
        throw Error("UNSUPPORTED");
      }
      const raw = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
      const stream =
        this.kind === "mic"
          ? await devices.getUserMedia({
              audio: { ...raw, ...(device ? { deviceId: { exact: device } } : {}) },
              video: false,
            })
          : display;
      if (!stream) throw Error("UNSUPPORTED");
      this.stream = stream;
      const track = stream.getAudioTracks()[0],
        video = stream.getVideoTracks()[0];
      if (
        !track ||
        track.readyState === "ended" ||
        this.cancelled ||
        (this.kind === "tab" && video?.getSettings().displaySurface !== "browser")
      ) {
        this.close();
        if (this.kind === "mic") throw Error("DEVICE_LOST");
        throw Error("请选择浏览器标签页并勾选共享音频");
      }
      this.settings = track.getSettings();
      this.name = track.label || "浏览器授权设备";
      const flag = (v?: boolean) => (v === true ? "开启" : v === false ? "关闭" : "不可观测");
      this.details = `${this.settings.sampleRate ?? "未知"} Hz · ${this.settings.channelCount ?? "未知"} 声道 · 自动增益 ${flag(this.settings.autoGainControl)} · 降噪 ${flag(this.settings.noiseSuppression)} · 回声消除 ${flag(this.settings.echoCancellation)}`;
      if (this.kind === "tab")
        this.details += (this.settings as MediaTrackSettings & { suppressLocalAudioPlayback?: boolean })
          .suppressLocalAudioPlayback
          ? " · 原声抑制已确认"
          : " · 原声抑制未确认，开启监听可能出现重音";
      for (const t of stream.getTracks()) t.onended = this.ended;
      // 不连接视频轨道，不创建屏幕预览、不保存图像。
      this.node = ctx.createMediaStreamSource(new MediaStream([track]));
    } else {
      // 网页演示音源使用 Melodic Dubstep 的预提取音频（mp3），浏览器原生播放，无需 FFmpeg。
      const asset =
        this.kind === "demo"
          ? await loadSampleAsset(
              sampleAudioAssetPath("melodic"),
              sampleDisplayName("melodic").replace(/\.mp4$/i, ".mp3"),
            )
          : file;
      if (!asset || this.cancelled) throw Error("INVALID_PARAM");
      this.name = asset.name;
      const media = new Audio();
      this.media = media;
      media.loop = true;
      media.preload = "auto";
      const load = async (blob: Blob) => {
        if (this.cancelled) throw Error("DEVICE_LOST");
        if (this.url) URL.revokeObjectURL(this.url);
        this.url = URL.createObjectURL(blob);
        await new Promise<void>((resolve, reject) => {
          const finish = (error?: string) => {
            clearTimeout(timer);
            this.abort.signal.removeEventListener("abort", cancel);
            media.onerror = media.onloadeddata = null;
            if (error) reject(Error(error));
            else resolve();
          };
          const cancel = () => finish("DEVICE_LOST");
          const timer = setTimeout(() => finish("UNSUPPORTED"), 15000);
          this.abort.signal.addEventListener("abort", cancel, { once: true });
          media.onloadeddata = () => finish();
          media.onerror = () => finish("UNSUPPORTED");
          try {
            media.src = this.url;
          } catch {
            finish("UNSUPPORTED");
          }
        });
      };
      try {
        await load(asset);
      } catch (e) {
        if (!asset.type.startsWith("video/") || this.cancelled) throw e;
        const { wav } = await runVideoJob(
          { id: ++job, type: "extract", bytes: asset },
          this.abort.signal,
          () => undefined,
        );
        await load(new Blob([wav], { type: "audio/wav" }));
      }
      this.node = ctx.createMediaElementSource(media);
      this.details =
        this.kind === "demo" ? "模拟系统音源 · 浏览器本地播放与实时处理" : "本地文件 · 浏览器解码后的首个 PCM";
    }
    this.node.connect(this.gain);
  }
  fade(value: number) {
    const t = this.graph.context.currentTime;
    this.gain.gain.cancelScheduledValues(t);
    this.gain.gain.setValueAtTime(this.gain.gain.value, t);
    this.gain.gain.linearRampToValueAtTime(value, t + 0.02);
  }
  close() {
    this.cancelled = true;
    this.abort.abort();
    this.node?.disconnect();
    this.gain.disconnect();
    for (const t of this.stream?.getTracks() ?? []) {
      t.onended = null;
      t.stop();
    }
    if (this.media) {
      this.media.pause();
      this.media.removeAttribute("src");
      this.media.load();
    }
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = "";
  }
}
