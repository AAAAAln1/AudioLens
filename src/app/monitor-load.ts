import type { TransportController } from "./transport";
import { retain } from "./monitor";
interface Source {
  original: readonly Float32Array[];
  processed: readonly Float32Array[];
  sampleRate: number;
  matchGainDb: number;
  urls: { original: string; processed: string | null; totalSamples: number } | null;
}
export function createMonitorLoad(controller: TransportController, position: () => number, fail: (e: unknown) => void) {
  let source: Source | null = null,
    loaded: Source | null = null,
    loading: Source | null = null;
  let queue = Promise.resolve(false),
    release: () => void = () => {};
  function replace(next: Source | null) {
    const prev = source;
    source = next;
    controller.pause();
    if (controller.snapshot.track === "B") controller.switchTrack("A");
    if (prev?.urls) {
      queue = queue
        .then(async () => {
          await controller.detach();
          release();
          release = () => {};
          return false;
        })
        .catch((e) => {
          fail(e);
          return false;
        });
    }
  }
  function ready() {
    return !!source && loaded === source && controller.snapshot.loaded;
  }
  function ensure() {
    const job = source;
    if (!job) return Promise.resolve(false);
    if (ready()) return Promise.resolve(true);
    if (loading === job) return queue;
    loading = job;
    queue = queue
      .then(async () => {
        if (source !== job) return false;
        const head = position(),
          snapshot = controller.snapshot;
        release = retain(job.urls);
        try {
          await controller.load(job.original, job.processed, job.sampleRate, job.matchGainDb, job.urls ?? undefined);
          if (source !== job) return false;
          loaded = job;
          controller.seek(head);
          controller.setVolume(snapshot.volume);
          controller.setMuted(snapshot.muted);
          controller.setRate(snapshot.rate);
          if (snapshot.loopEnabled) controller.setLoop(true, snapshot.loopStartSample, snapshot.loopEndSample);
          return true;
        } catch (e) {
          await controller.detach();
          release();
          release = () => {};
          if (source === job) fail(e);
          return false;
        }
      })
      .catch((e) => {
        if (source === job) fail(e);
        return false;
      })
      .finally(() => {
        if (loading === job) loading = null;
      });
    return queue;
  }
  async function dispose() {
    replace(null);
    await queue;
    await controller.dispose();
    release();
  }
  return { replace, ensure, ready, dispose };
}
