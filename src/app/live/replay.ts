import binary from "../../workers/live/audiolens_live.wasm?url";
import legacy from "../../workers/live/audiolens_v2_legacy.wasm?url";
import { replayVersion } from "../../core/live/replayVersion";
import type { Take } from "../../core/live/segments";
import type { VoiceOptions } from "../../core/live/voiceCopy";

interface RenderJob {
  take: Take;
  dir: FileSystemDirectoryHandle | undefined;
  tap: number;
  omit: number[];
  signal: AbortSignal;
  progress: (frames: number) => void;
  voice?: VoiceOptions;
}

export async function renderTake(job: RenderJob) {
  const { take, dir, tap, omit, signal, progress } = job;
  const version = replayVersion(take);
  if (!version) throw Error("UNSUPPORTED");
  const response = await fetch(!job.voice && version === "legacy" ? legacy : binary, { signal });
  if (!response.ok) throw Error("UNSUPPORTED");
  const bytes = await response.arrayBuffer();
  const worker = new Worker(new URL("../../workers/live/replay.worker.ts", import.meta.url), { type: "module" });
  let cancel: () => void = () => worker.terminate();
  try {
    return await new Promise<File[]>((resolve, reject) => {
      cancel = () => reject(new DOMException("取消重渲染", "AbortError"));
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      worker.onerror = () => reject(Error("INCOMPLETE_SESSION"));
      worker.onmessage = ({ data }) => {
        if (data.error) reject(Error(data.error));
        else if (data.files) resolve(data.files);
        else progress(data.frames);
      };
      worker.postMessage({ take, dir, tap, omit, bytes, voice: job.voice && { ...job.voice } }, [bytes]);
    });
  } finally {
    worker.terminate();
    signal.removeEventListener("abort", cancel);
  }
}
