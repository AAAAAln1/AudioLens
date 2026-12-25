import type { Reading } from "../../../src/core/live/analysis";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import type { Receipt, Snapshot } from "../../../src/core/live/protocol";

/** 测试用媒体元素：记录播放状态与进度，不产生真实音频。 */
export class FakeMedia {
  paused = false;
  currentTime = 3;
  duration = 296;
  loop = true;
  play = async () => {
    this.paused = false;
  };
  pause = () => {
    this.paused = true;
  };
}

/** 模拟浏览器引擎会话，供网页体验版客户端测试快照与回执流程。 */
export class LiveSession {
  static failLoad = false;
  sessionId = "web-session";
  rate = 48000;
  state = "running";
  epoch = 2;
  revision = 0;
  recording = "off";
  emergency = false;
  mask = 1;
  selected = 0;
  error = "";
  params: Patch = defaults();
  reading: Reading | null = null;
  current: { media: FakeMedia } = { media: new FakeMedia() };
  graph = { context: { resume: async () => undefined } };
  listening = -1;
  loaded: string[] = [];
  listeners = new Set<() => void>();
  constructor() {
    sessions.push(this);
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  notify() {
    this.listeners.forEach((fn) => fn());
  }
  getSnapshot(): Snapshot {
    return {
      state: this.state as Snapshot["state"],
      recording: "off",
      emergency: this.emergency,
      epoch: this.epoch,
      revision: this.revision,
      params: { ...this.params },
      sessionId: this.sessionId,
    };
  }
  async open() {}
  async load(kind: string) {
    if (LiveSession.failLoad) throw Error("UNSUPPORTED");
    this.loaded.push(kind);
    this.state = "running";
    this.notify();
  }
  async monitor(index: number) {
    this.listening = index;
  }
  async applyWithId(patch: Patch, requestId: string, source: string, remember: boolean): Promise<Receipt> {
    void source;
    void remember;
    this.params = { ...this.params, ...patch };
    this.revision += 1;
    this.notify();
    return {
      status: "applied",
      requestId,
      epoch: this.epoch,
      revision: this.revision,
      appliedFrame: "9600",
      effectiveValues: { ...patch },
    };
  }
  async panic(on: boolean) {
    this.emergency = on;
    this.notify();
  }
  async close() {
    this.state = "idle";
    this.notify();
  }
}

/** 本次测试创建的全部模拟会话。 */
export const sessions: LiveSession[] = [];

/** 重置模拟会话状态与失败注入。 */
export function resetSessions() {
  sessions.length = 0;
  LiveSession.failLoad = false;
}
