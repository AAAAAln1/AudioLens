// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openNativeTake } from "../../../src/app/live/nativeTake";
import { header } from "../../../src/core/live/segments";

const id = "take-abc";
const start = 9007199254740993n;
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const signal = new AbortController().signal;
const path = "tracks/mix/00000001.wav";

function fixture(capture = false, interrupted = false) {
  const files = new Map<string, File>();
  function store(name: string, data: BlobPart) {
    files.set(name, new File([data], name));
  }
  function directory(prefix: string): FileSystemDirectoryHandle {
    return {
      name: id,
      async getDirectoryHandle(name: string) {
        return directory(`${prefix}${name}/`);
      },
      async getFileHandle(name: string) {
        const entry = files.get(prefix + name);
        if (!entry) throw new DOMException("missing", "NotFoundError");
        return { getFile: async () => entry };
      },
    } as FileSystemDirectoryHandle;
  }
  function track(name: string, tap: number, raw = false) {
    const rate = raw ? 44100 : 48000;
    const parts = (raw ? [3] : [2, 1]).map((n, index) => {
      const bytes = new Uint8Array(44 + 8 * n);
      bytes.set(new Uint8Array(header(rate, n)));
      new Float32Array(bytes.buffer, 44).fill(index + 0.5);
      const journal = interrupted && index === 1;
      store(`tracks/${name}/0000000${index}.wav${journal ? ".0.part" : ""}`, bytes);
      return {
        index: journal ? 0 : index,
        frame: String(raw ? 31n : start + BigInt(index * 5)),
        sessionFrame: String(index * 2),
        n,
        bytes: bytes.length,
        committed: true,
        sha256: hash(bytes),
      };
    });
    return {
      id: name,
      tap,
      channelMap: raw ? ["M", "M"] : ["L", "R"],
      sampleRate: rate,
      epoch: 3,
      latencyFrames: tap === 5 ? 64 : 0,
      startFrame: parts[0]!.frame,
      frameCount: "3",
      segments: parts.slice(0, interrupted ? 1 : 2),
      journal: interrupted ? parts.slice(1) : [],
    };
  }
  const row = (kind: string, offset: number, session: number, data: unknown = null) =>
    JSON.stringify({ kind, data, frame: String(start + BigInt(offset)), sessionFrame: String(session) }) + "\n";
  const log = (name: string, text: string) => {
    store(`${name}.ndjson`, text + (interrupted ? "partial" : ""));
    return { bytes: Buffer.byteLength(text), sha256: hash(text) };
  };
  const events =
    row("record", 0, 0) + row("pause", 2, 2) + row("resume", 5, 2) + (interrupted ? "" : row("stop", 6, 3));
  const index = {
    format: `audiolens-native-${capture ? "source" : "pcm"}-v1`,
    replayable: false,
    id,
    rate: 48000,
    epoch: 3,
    status: interrupted ? "open" : "complete",
    failure: null,
    frames: "3",
    sourceEnd: String(start + 6n),
    missingFrames: "0",
    tracks: capture
      ? [track("aligned1", 0), track("voice", 4), track("mix", 5)]
      : ["raw1", "raw2", "raw3", "raw4", "voice", "mix"].map((name, tap) => track(name, tap)),
    ...(capture ? { source: track("raw1", 0, true) } : {}),
    events: log("events", events),
    markers: log("markers", row("marker", 3, 2, { label: "暂停" })),
  };
  function publish() {
    const text = JSON.stringify({ ...index, indexSha256: hash(JSON.stringify(index)) });
    store("session.json", text);
    store("recovery.json", text);
    const tracks = index.source ? [...index.tracks, index.source] : index.tracks;
    store(
      "checksums.json",
      JSON.stringify(tracks.map((t) => ({ id: t.id, sha256: [...t.segments, ...t.journal].map((s) => s.sha256) }))),
    );
  }
  publish();
  const dir = directory("");
  return { files, index, store, publish, dir, log, row, open: () => openNativeTake(dir, signal) };
}

describe("只读原生录音", () => {
  it("六轨保留大帧号与暂停映射，跨段分卷不插静音", async () => {
    const view = await fixture().open();
    expect(view.status).toBe("complete");
    expect(view.tracks).toHaveLength(6);
    expect(view.tracks[5]).toEqual({ id: "mix", sampleRate: 48000, latencyFrames: 64, frames: "3" });
    const volumes = await view.volumes("mix", signal);
    expect(volumes).toHaveLength(1);
    const bytes = await volumes[0]!.arrayBuffer();
    expect(bytes.slice(0, 44)).toEqual(header(48000, 3));
    expect([...new Float32Array(bytes, 44)]).toEqual([0.5, 0.5, 0.5, 0.5, 1.5, 1.5]);
    await expect(view.volumes("../mix", signal)).rejects.toThrow("INVALID_PARAM");
  });
  it("源轨按独立采集率导出，不把 aligned1 当 raw1", async () => {
    const view = await fixture(true).open();
    expect(view.status).toBe("complete");
    expect(view.tracks.map((t) => t.id)).toEqual(["aligned1", "voice", "mix", "raw1"]);
    const [raw] = await view.volumes("raw1", signal);
    expect(await raw!.slice(0, 44).arrayBuffer()).toEqual(header(44100, 3));
  });
  it("秒级日志只取已提交前缀", async () => {
    const view = await fixture(true, true).open();
    expect(view.status).toBe("incomplete");
    expect((await view.volumes("voice", signal))[0]!.size).toBe(68);
  });
  it.each(["session.json", "recovery.json", "checksums.json", "fault.json"])("%s 异常仅恢复为不完整", async (name) => {
    const f = fixture();
    f.store(name, "bad");
    expect((await f.open()).status).toBe("incomplete");
  });
  it("两份索引摘要被篡改时拒绝", async () => {
    const f = fixture();
    for (const name of ["session.json", "recovery.json"])
      f.store(name, (await f.files.get(name)!.text()).replace('"epoch":3', '"epoch":4'));
    await expect(f.open()).rejects.toThrow("INCOMPLETE_SESSION");
  });
  it("未知旧版本拒绝", async () => {
    const f = fixture();
    f.index.format = "audiolens-native-pcm-v0";
    f.publish();
    await expect(f.open()).rejects.toThrow("UNSUPPORTED");
  });
  it.each([
    "tap",
    "epoch",
    "rate",
    "frame",
    "overflow",
    "session",
    "n",
    "clock",
    "journal",
    "end",
    "marker",
    "segment",
    "committed",
    "map",
    "latency",
  ])("自洽摘要仍拒绝非法 %s", async (field) => {
    const f = fixture(true);
    const t = f.index.tracks[0]!;
    const p = t.segments[0]!;
    if (field === "tap") t.tap = 1;
    if (field === "epoch") t.epoch = 1;
    if (field === "rate") t.sampleRate = 44100;
    if (field === "frame") p.frame = "01";
    if (field === "overflow") f.index.source!.startFrame = f.index.source!.segments[0]!.frame = String(2n ** 64n - 1n);
    if (field === "session") p.sessionFrame = "1";
    if (field === "n") p.n = 48000 * 60 + 1;
    if (field === "clock") for (const tr of f.index.tracks) tr.segments[1]!.frame = String(start + 4n);
    if (field === "journal") t.journal.push(p);
    if (field === "end") f.index.sourceEnd = String(start + 7n);
    if (field === "marker") f.index.markers = f.log("markers", f.row("marker", 3, 3, {}));
    if (field === "segment") p.index = 1;
    if (field === "committed") p.committed = false;
    if (field === "map") t.channelMap = ["M", "M"];
    if (field === "latency") f.index.source!.latencyFrames = 1;
    f.publish();
    await expect(f.open()).rejects.toThrow("INCOMPLETE_SESSION");
  });
  it.each(["header", "nan", "size", "digest"])("拒绝损坏音频 %s", async (mode) => {
    const f = fixture();
    const bytes = new Uint8Array(await f.files.get(path)!.arrayBuffer());
    if (mode === "header") bytes[24] = 0;
    else new DataView(bytes.buffer).setFloat32(44, mode === "nan" ? NaN : 0, true);
    f.store(path, mode === "size" ? bytes.slice(0, -1) : bytes);
    if (mode !== "digest") f.index.tracks[5]!.segments[1]!.sha256 = hash(bytes);
    f.publish();
    await expect(f.open()).rejects.toThrow("INCOMPLETE_SESSION");
  });
  it("拒绝打开后调包", async () => {
    const f = fixture();
    const view = await f.open();
    f.store(path, new Uint8Array(52));
    await expect(view.volumes("mix", signal)).rejects.toThrow("INCOMPLETE_SESSION");
  });
  it("打开和导出遵守取消", async () => {
    const f = fixture();
    const ctrl = new AbortController();
    const opening = openNativeTake(f.dir, ctrl.signal);
    ctrl.abort();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    await expect((await f.open()).volumes("raw1", ctrl.signal)).rejects.toMatchObject({ name: "AbortError" });
  });
});
