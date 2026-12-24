import { createHash } from "node:crypto";
import { join } from "node:path";
import { check, metadata } from "./t06-disk.mjs";
import { inspectNativeTake } from "./t06-native.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const requireMedia = (ok, message) => check(ok, "media", message);
const limit = 1n << 64n;

function decimal(value) {
  requireMedia(typeof value === "string" && /^(0|[1-9]\d{0,19})$/.test(value) && BigInt(value) < limit, "媒体帧号非法");
  return BigInt(value);
}

// 按 RIFF 子块边界读取，奇数长度的填充字节不计入 PCM。
export function pcm(bytes, float, rate = 48000) {
  const stride = float ? 8 : 4;
  const tag = (i) => bytes.toString("latin1", i, i + 4);
  requireMedia(
    bytes.length >= 44 && tag(0) === "RIFF" && tag(8) === "WAVE" && bytes.readUInt32LE(4) === bytes.length - 8,
    "RIFF 长度或标记错误",
  );
  let fmt = false,
    data;
  for (let i = 12; i < bytes.length; ) {
    requireMedia(i + 8 <= bytes.length, "RIFF 子块头截断");
    const n = bytes.readUInt32LE(i + 4);
    const start = i + 8;
    const next = start + n + (n & 1);
    requireMedia(next <= bytes.length, "RIFF 子块越界");
    if (tag(i) === "fmt ") {
      requireMedia(
        !fmt &&
          n === 16 &&
          bytes.readUInt16LE(start) === (float ? 3 : 1) &&
          bytes.readUInt16LE(start + 2) === 2 &&
          bytes.readUInt32LE(start + 4) === rate &&
          bytes.readUInt32LE(start + 8) === rate * stride &&
          bytes.readUInt16LE(start + 12) === stride &&
          bytes.readUInt16LE(start + 14) === stride * 4,
        "WAV 编码、声道或采样率错误",
      );
      fmt = true;
    } else if (tag(i) === "data") {
      requireMedia(fmt && !data && n > 0 && n % stride === 0, "WAV 数据块错误");
      data = bytes.subarray(start, start + n);
    }
    i = next;
  }
  requireMedia(data, "WAV 缺少数据");
  return data;
}

function transport(data, duration, version) {
  const { state, loop } = data;
  requireMedia(Number.isSafeInteger(version) && version > 0 && typeof loop === "boolean", "播放版本或循环标志错误");
  requireMedia(["playing", "paused", "ended"].includes(state), "播放故障或状态非法");
  const position = decimal(data.position);
  requireMedia(state === "ended" ? !loop && position === duration : position < duration, "播放位置越界");
  return { state, loop, version, position };
}

function graphSnapshot(data, take, duration, at) {
  const p = data.playback;
  requireMedia(
    data.mode === "playback" &&
      data.input === null &&
      data.epoch === take.epoch &&
      data.raw1 === "decoded-stereo-graph-rate-before-effects" &&
      p?.source === "file" &&
      p.outputSuppressed === true &&
      p.error === null &&
      p.underruns === 0 &&
      p.duration === String(duration),
    "要求数字输出抑制、无故障的本地文件播放图",
  );
  const applied = decimal(p.appliedFrame);
  requireMedia(applied <= at, "播放生效帧晚于开录");
  return { ...transport(p, duration, p.version), applied };
}

// 图快照早于实际开录，且未存 cycle。只接受同版本可达位置，首块确定周期基线。
function initial(graph, clock, at, duration) {
  const delta = clock.position - graph.position;
  const distance = delta < 0n && graph.loop && clock.cycle > 0n ? delta + duration : delta;
  requireMedia(
    clock.version === graph.version &&
      clock.loop === graph.loop &&
      (graph.state === "playing"
        ? clock.state !== "paused" && distance >= 0n && distance <= at - graph.applied
        : clock.state === graph.state && delta === 0n) &&
      clock.cycle * duration + clock.position <= at,
    "首块与开录快照不一致",
  );
}

function advance(cursor, n, duration) {
  if (cursor.state !== "playing") return 0n;
  cursor.position += n;
  if (cursor.position < duration) return 0n;
  if (!cursor.loop) {
    cursor.position = duration;
    cursor.state = "ended";
    return 0n;
  }
  const wraps = cursor.position / duration;
  cursor.position %= duration;
  cursor.cycle += wraps;
  requireMedia(cursor.cycle < limit, "循环计数溢出");
  return wraps;
}

function transition(prev, next, gap, stats) {
  const changed = next.version !== prev.version;
  requireMedia(!gap || !changed, "录制暂停期间播放版本变化，缺少生效时钟");
  requireMedia(!changed || next.version === prev.version + 1, "播放版本跳变");
  if (changed && prev.state === "ended") {
    requireMedia(
      next.state === "playing" && !next.loop && next.position === 0n && next.cycle === 0n,
      "结束再播必须从零开始",
    );
    stats.restarts++;
    return;
  }
  requireMedia(next.position === prev.position && next.cycle === prev.cycle, "播放位置或循环计数不连续");
  const action = next.state !== prev.state || next.loop !== prev.loop;
  requireMedia(
    action === changed &&
      (!changed ||
        (prev.state !== "ended" && next.state !== "ended" && (next.loop === prev.loop || next.state === prev.state))),
    "播放状态与版本变化不一致",
  );
}

// 单次只保留一个已封存段。块可跨段，图帧与去掉录制空档的会话帧分别核对。
function comparator(root, segments, source, stats) {
  let index = 0,
    offset = 0,
    raw;
  return (at, session, cursor, n) => {
    let pos = Number(cursor.position);
    for (let i = 0; i < n; i++) {
      if (!raw) {
        const part = segments[index];
        requireMedia(
          part && BigInt(part.frame) === at + BigInt(i) && BigInt(part.sessionFrame) === session + BigInt(i),
          "段起点与媒体时钟不一致",
        );
        const bytes = metadata(join(root, "tracks", "raw1", `${String(index++).padStart(8, "0")}.wav`));
        raw = pcm(bytes, true);
        requireMedia(raw.length === part.n * 8 && hash(bytes) === part.sha256, "复核期间原声段变化");
        offset = 0;
      }
      const playing = cursor.state === "playing" && pos * 4 < source.length;
      for (let channel = 0; channel < 2; channel++) {
        const expected = playing ? source.readInt16LE(pos * 4 + channel * 2) / 32768 : 0;
        const error = Math.abs(raw.readFloatLE(offset) - expected);
        if (error !== 0) requireMedia(false, `raw1 样本不符，会话帧 ${session + BigInt(i)}，声道 ${channel}`);
        stats.maxAbs = Math.max(stats.maxAbs, error);
        offset += 4;
      }
      if (offset === raw.length) raw = undefined;
      if (playing && ++pos * 4 === source.length && cursor.loop) pos = 0;
      if (!playing && cursor.state !== "paused") stats.endedFrames++;
    }
  };
}

// 仅用于定位后直接播放的循环诊断。定位将 cycle 清零，开录时可能已绕过多圈。
function loopWitness(play, duration) {
  const applied = decimal(play.appliedFrame);
  const origin = decimal(play.position);
  requireMedia(
    play.source === "file" &&
      play.state === "playing" &&
      play.loop === true &&
      play.duration === String(duration) &&
      origin < duration,
    "循环播放回执错误",
  );
  const cycles = new Set();
  let first;
  return {
    observe(graph, clock, at) {
      const absolute = origin + at - applied;
      requireMedia(
        graph.applied === applied &&
          clock.version === play.version &&
          clock.state === "playing" &&
          clock.loop &&
          clock.position === absolute % duration &&
          clock.cycle === absolute / duration,
        "落盘时钟与定位后播放回执不一致",
      );
      first ??= clock.position;
      cycles.add(String(clock.cycle));
    },
    finish(covered, stats) {
      requireMedia(stats.recordingPauses === 0 && covered > duration, "连续保存帧数必须超过一个周期");
      // stop 是右开端点，必须实际看到回绕两侧的录音块。
      requireMedia(cycles.size > 1, "录音时钟未跨循环");
      return { startFrameInSource: String(first), cycles: [...cycles] };
    },
  };
}

function inspectEvents(bytes, take, duration, compare, stats, witness) {
  let start, graph, cursor, block, gapStart;
  let active = false,
    gap = false;
  let covered = 0n,
    skipped = 0n,
    loops = 0n;
  for (let offset = 0; offset < bytes.length; ) {
    const end = bytes.indexOf(10, offset);
    requireMedia(end > offset, "事件行截断");
    const { kind, frame, sessionFrame, data } = JSON.parse(bytes.toString("utf8", offset, end));
    offset = end + 1;
    const at = decimal(frame);
    const session = decimal(sessionFrame);
    if (kind === "record") {
      start = at;
      active = true;
      continue;
    }
    if (kind === "graph") {
      requireMedia(!graph && at === start, "重复或错位的播放图");
      graph = graphSnapshot(data, take, duration, at);
      continue;
    }
    requireMedia(graph, "缺少初始播放图");
    if (kind === "patch" || kind === "emergency") continue;
    requireMedia(["clock", "pause", "resume", "stop"].includes(kind), "不支持设备变化或异常事件");
    if (block) {
      const n = at - block.at;
      requireMedia(n > 0n && n <= 2048n, "媒体块为空或超过原生块上限");
      compare(block.at, covered, cursor, Number(n));
      if (cursor.state === "paused") stats.pausedFrames += Number(n);
      loops += advance(cursor, n, duration);
      covered += n;
      block = undefined;
    }
    requireMedia(session === covered, "有效区间缺少媒体时钟");
    if (kind === "pause") {
      gapStart = at;
      active = false;
      stats.recordingPauses++;
    } else if (kind === "resume" || kind === "stop") {
      if (!active) {
        skipped += at - gapStart;
        gap = true;
        if (cursor && kind === "resume") loops += advance(cursor, at - gapStart, duration);
      }
      active = kind === "resume";
    } else {
      requireMedia(active && Object.keys(data).length === 5, "录制暂停中出现时钟或时钟字段错误");
      const next = { ...transport(data, duration, data.playbackVersion), cycle: decimal(data.cycle) };
      if (cursor) transition(cursor, next, gap, stats);
      else {
        requireMedia(at === start, "开录首块缺失，无法建立媒体位置");
        initial(graph, next, at, duration);
      }
      witness?.observe(graph, next, at);
      if (next.state === "paused" && cursor?.state !== "paused") stats.pauses++;
      cursor = next;
      gap = false;
      block = { at };
      stats.blocks++;
    }
  }
  requireMedia(
    String(covered) === take.frames && start + covered + skipped === BigInt(take.sourceEnd),
    "时间线覆盖不完整",
  );
  return {
    ...witness?.finish(covered, stats),
    startFrame: String(start),
    endFrame: take.sourceEnd,
    coveredFrames: String(covered),
    skippedFrames: String(skipped),
    loops: String(loops),
  };
}

/** 只读数字开发诊断，精确核对解码干轨，不判定 T06 或 OUT08 通过。 */
export function inspectMediaAlignment(takeDir, wavPath, loopPlay) {
  const disk = inspectNativeTake(takeDir);
  requireMedia(disk.format === "audiolens-native-pcm-v1" && disk.rate === 48000, "要求 48 kHz 六轨原生录音");
  const index = metadata(join(takeDir, "session.json"));
  const take = JSON.parse(index);
  const events = metadata(join(takeDir, "events.ndjson"));
  requireMedia(hash(events) === take.events.sha256 && take.frames === disk.frames, "复核期间索引或事件变化");
  const wav = metadata(wavPath);
  const source = pcm(wav, false);
  const segments = take.tracks[0].segments;
  const stats = { blocks: 0, maxAbs: 0, pauses: 0, pausedFrames: 0, endedFrames: 0, recordingPauses: 0, restarts: 0 };
  const compare = comparator(takeDir, segments, source, stats);
  const duration = BigInt(source.length / 4);
  const witness = loopPlay === undefined ? undefined : loopWitness(loopPlay, duration);
  const timeline = inspectEvents(events, take, duration, compare, stats, witness);
  return {
    scope: "development-only",
    frames: take.frames,
    samples: Number(take.frames) * 2,
    segments: segments.length,
    ...stats,
    ...timeline,
    sourceSha256: hash(wav),
    raw1PcmSha256: disk.tracks[0].pcm,
    eventsSha256: take.events.sha256,
    sessionSha256: hash(index),
  };
}
