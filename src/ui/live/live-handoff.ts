import { ref, shallowRef, watch } from "vue";
import { triggerBrowserDownload } from "../../app/download";
import type { LiveSession } from "../../app/live/session";
import { liveText as l } from "../i18n/catalog/live";

export function useLiveHandoff(
  session: LiveSession,
  visible: () => boolean,
  back: (file?: File) => Promise<void>,
  act: (fn: () => Promise<unknown>) => Promise<void>,
  message: (e: unknown) => string,
) {
  const track = ref(5);
  const volumes = shallowRef<File[]>([]),
    volume = ref(0);
  let generation = 0;
  // 切换录音、轨道或页面后，丢弃旧请求的分卷和跳转结果。
  function invalidateSelection() {
    generation++;
    volumes.value = [];
    volume.value = 0;
  }
  watch([track, () => session.saved, () => session.dir, visible], invalidateSelection);
  function fileAction(studio = false, rendered?: File) {
    return act(async () => {
      if (!studio) {
        for (const file of await session.files(track.value)) triggerBrowserDownload(file, file.name);
        return;
      }
      if (session.recording !== "off") throw Error(l.stopFirst);
      const request = generation;
      try {
        let file = rendered;
        if (!file) {
          const files = volumes.value.length ? volumes.value : await session.files(track.value);
          if (request !== generation) return;
          if (files.length > 1 && !volumes.value.length) {
            volumes.value = files;
            return;
          }
          file = files[volume.value];
        }
        if (!file) throw Error("INCOMPLETE_SESSION");
        if (!window.confirm(`${l.handoff}\n${file.name}`)) return;
        await session.close();
        if (request === generation) await back(file);
      } catch (e) {
        throw Error(`${l.handoffFailed} ${message(e)}`);
      }
    });
  }
  function leave() {
    return act(async () => {
      if (!["off", "recoverable"].includes(session.recording)) throw Error(l.stopFirst);
      if (session.mask && !window.confirm(l.leave)) return;
      const request = generation;
      await session.close();
      if (request === generation) await back();
    });
  }
  return { track, volumes, volume, invalidateSelection, fileAction, leave };
}
