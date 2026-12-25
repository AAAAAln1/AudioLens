import { computed, getCurrentScope, onScopeDispose, ref, shallowRef, watch, type InjectionKey } from "vue";
import { AudioLensError } from "../core/errors";
import { createMuxApprovalToken, muxOutputName } from "../core/video/mux";
import type { VideoProbe } from "../core/video/probe";
import { checkVideoSize, renderSize } from "../core/video/render";
import { decodeAudioFile, type DecodedAudio } from "./audio-decode";
import type { DownloadFn } from "./download";
import type { createResultIdentity } from "./result-identity";
import { runVideoJob, prewarmVideo } from "./video-jobs";
import { demoAssetPath, isDemoFile, loadSampleBundle } from "./sample-loader";
import { fileKind } from "./workspace/types";

interface VideoSource {
  file: File;
  probe: VideoProbe;
  samples: number;
  poster?: string;
}

export function createVideoSession(identity: ReturnType<typeof createResultIdentity>, download: DownloadFn) {
  const source = shallowRef<VideoSource | null>(null);
  const progress = ref("");
  const error = ref("");
  const complete = ref(false);
  const approval = ref("");
  const exporting = ref(false);
  let active: AbortController | undefined;
  let sequence = 0;
  const outputName = computed(() => (source.value ? muxOutputName(source.value.file.name) : ""));
  const available = computed(() => !!source.value && identity.canExport.value && !exporting.value);

  function cancel() {
    approval.value = "";
    active?.abort();
    active = undefined;
    exporting.value = false;
    progress.value = "";
    error.value = "";
    complete.value = false;
  }

  function reset() {
    cancel();
    if (source.value?.poster) URL.revokeObjectURL(source.value.poster);
    source.value = null;
  }

  watch(identity.sessionId, reset, { flush: "sync" });
  watch(
    [identity.canExport, identity.paramsRevision, identity.resultId],
    () => {
      if (source.value) cancel();
    },
    { flush: "sync" },
  );
  if (getCurrentScope()) onScopeDispose(reset);

  async function decode(file: File): Promise<DecodedAudio> {
    if (fileKind(file.name) !== "video") return decodeAudioFile(file);
    checkVideoSize(file.size);
    const controller = new AbortController();
    active = controller;
    try {
      // 内置样片使用预生成的音频与探测信息，跳过 FFmpeg 内核下载与视频抽取。
      const samplePath = isDemoFile(file) ? demoAssetPath(file) : undefined;
      if (samplePath) {
        try {
          progress.value = "解码样片";
          const bundle = await loadSampleBundle(samplePath);
          if (bundle) {
            const audioFile = new File([bundle.audio], "track.mp3", { type: "audio/mpeg" });
            const decoded = await decodeAudioFile(audioFile);
            if (controller.signal.aborted) {
              decoded.source.dispose();
              throw new AudioLensError("PROCESS_ABORTED", "已取消视频导入");
            }
            if (bundle.probe.hasVideo) {
              const src: VideoSource = { file, probe: bundle.probe, samples: decoded.samplesPerChannel };
              if (bundle.poster) src.poster = URL.createObjectURL(bundle.poster);
              source.value = src;
            }
            return decoded;
          }
        } catch {
          if (controller.signal.aborted) throw new AudioLensError("PROCESS_ABORTED", "已取消视频导入");
          // 预生成资源不可用时回退到 FFmpeg 抽取。
        }
      }
      const { wav, probe, poster } = await runVideoJob(
        { type: "extract", id: ++sequence, bytes: file },
        controller.signal,
        (label) => {
          progress.value = label;
        },
      );
      const playbackFile = new File([wav], "track.wav", { type: "audio/wav" });
      const decoded = await decodeAudioFile(playbackFile);
      if (controller.signal.aborted) {
        decoded.source.dispose();
        throw new AudioLensError("PROCESS_ABORTED", "已取消视频导入");
      }
      if (probe.hasVideo) {
        const src: VideoSource = { file, probe, samples: decoded.samplesPerChannel };
        if (poster) src.poster = URL.createObjectURL(poster);
        source.value = src;
      }
      return decoded.mode === "streaming" ? { ...decoded, playbackFile } : decoded;
    } finally {
      if (active === controller) {
        active = undefined;
        progress.value = "";
      }
    }
  }

  function request() {
    if (!available.value || approval.value) return;
    error.value = "";
    complete.value = false;
    // 导出确认期间提前加载 FFmpeg 内核，缩短确认后的等待。
    prewarmVideo();
    approval.value = createMuxApprovalToken(
      String(identity.sessionId.value),
      String(identity.resultId.value),
      `${identity.paramsRevision.value}/${++sequence}`,
    );
  }

  async function approve(token: string) {
    const src = source.value;
    if (!token || approval.value !== token || !src || !available.value) return;
    approval.value = "";
    const controller = new AbortController();
    active = controller;
    exporting.value = true;
    progress.value = "准备新音轨";
    try {
      const snapshot = identity.snapshot();
      const result = snapshot.processResult;
      if (!result) throw new AudioLensError("EXPORT_FAILED", "请先重新生成");
      const job = {
        type: "mux" as const,
        id: ++sequence,
        before: src.probe,
        video: src.file,
        videoName: src.file.name,
        originalSamples: src.samples,
        targetLufs: result.metricsAfter.lufs,
        audio: snapshot.processedAudio?.blob ?? { samples: result.samples, sampleRate: result.sampleRate },
      };
      checkVideoSize(renderSize(job));
      const { output, outputName } = await runVideoJob(job, controller.signal, (label) => {
        progress.value = label;
      });
      // 异步回封期间，换片、调参、试听和重新生成都会使确认失效。
      if (controller.signal.aborted || source.value !== src || identity.snapshot() !== snapshot) return;
      download(new Blob([output], { type: "video/mp4" }), outputName);
      complete.value = true;
    } catch (cause) {
      if (!controller.signal.aborted)
        error.value = cause instanceof AudioLensError ? cause.message : "视频导出失败，请重试";
    } finally {
      if (active === controller) {
        active = undefined;
        exporting.value = false;
        progress.value = "";
      }
    }
  }

  return {
    source,
    outputName,
    available,
    progress,
    exporting,
    approval,
    complete,
    error,
    decode,
    request,
    approve,
    cancel,
  };
}

export type VideoSession = ReturnType<typeof createVideoSession>;
export const videoKey: InjectionKey<VideoSession> = Symbol("video");
