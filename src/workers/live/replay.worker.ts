import { rerender } from "../../core/live/replay";
import { digest, type Take } from "../../core/live/segments";
import { readState, reopen, storage } from "./store";
import { replayVersion } from "../../core/live/replayVersion";
import { voiceCopy, type VoiceOptions } from "../../core/live/voiceCopy";
import current from "../../../config/live-dsp.json";

type Job = {
  bytes: ArrayBuffer;
  take: Take;
  tap: number;
  omit: number[];
  dir?: FileSystemDirectoryHandle;
  voice?: VoiceOptions;
};
self.onmessage = async ({ data }: MessageEvent<Job>) => {
  try {
    const { bytes, take, tap, omit, dir, voice } = data;
    if (!replayVersion(take) || (await digest(bytes)) !== (voice ? current.sha256 : take.dspHash))
      throw Error("UNSUPPORTED");
    const module = await WebAssembly.compile(bytes),
      root = await storage(dir);
    if (voice) {
      if (tap !== 0 || omit.length || !(take.mask & 1)) throw Error("INVALID_PARAM");
      const raw = await reopen(root, take, 0);
      try {
        const copy = await voiceCopy(module, raw, voice, take.id, (frames) => self.postMessage({ frames }));
        self.postMessage({ files: copy.volumes() });
        copy.dispose();
      } finally {
        raw.dispose();
      }
      return;
    }
    const source = await rerender(
      take,
      module,
      {
        dry: (channel) => reopen(root, take, channel),
        state: (index) => readState(root, take, index),
        progress: (frames) => self.postMessage({ frames }),
      },
      tap,
      omit,
    );
    self.postMessage({ files: source.volumes() });
    source.dispose();
  } catch (e) {
    self.postMessage({ error: e instanceof Error ? e.message : "INCOMPLETE_SESSION" });
  }
};
