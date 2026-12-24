import { expect } from "@playwright/test";

const TRACK_IDS = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"];
const MARKERS = [613, 997, 1511];
const ACTIVE_MS = 1100;
const PAUSED_ACTIVE_MS = 900;
const CYCLES = 100;
const PAUSE_CYCLES = 50;

async function takeIds(page) {
  return page.evaluate(async () => {
    const base = await navigator.storage.getDirectory();
    let root;
    try {
      root = await base.getDirectoryHandle("AudioLens-Live");
    } catch (error) {
      if (error.name === "NotFoundError") return [];
      throw error;
    }
    const ids = [];
    for await (const name of root.keys()) if (name.startsWith("take-")) ids.push(name);
    return ids.sort();
  });
}

async function waitForNewTake(page, before) {
  await expect
    .poll(
      async () => {
        const after = await takeIds(page);
        const created = after.filter((id) => !before.includes(id));
        return created.length === 1 ? created[0] : "";
      },
      { timeout: 15000, message: "OPFS 未出现唯一新增录音工程" },
    )
    .not.toBe("");
  const after = await takeIds(page);
  const created = after.filter((id) => !before.includes(id));
  if (created.length !== 1) throw Error(`新增录音工程数量错误: ${created.length}`);
  return created[0];
}

async function waitActive(page, milliseconds) {
  await page.waitForTimeout(milliseconds);
}

async function stopRecording(page) {
  await page.getByTestId("live-record").click();
  await expect(page.getByTestId("live-wav")).toBeEnabled({ timeout: 15000 });
}

async function inspectTake(page, id, paused) {
  return page.evaluate(
    async ({ id: takeId, expectedMarkers, expectedTrackIds, paused: hasPause }) => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("AudioLens-Live");
      const dir = await root.getDirectoryHandle(takeId);
      const read = async (base, name) => (await base.getFileHandle(name)).getFile();
      const text = async (base, name) => (await read(base, name)).text();
      const session = JSON.parse(await text(dir, "session.json"));
      const eventText = await text(dir, "events.ndjson");
      const markerText = await text(dir, "markers.ndjson");
      const events = eventText
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const markers = markerText
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      const checksums = JSON.parse(await text(dir, "checksums.json"));
      const tracksDir = await dir.getDirectoryHandle("tracks");
      const digest = async (bytes) =>
        Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
      const fail = (message) => {
        throw Error(`${takeId}: ${message}`);
      };
      const boundaries = events.filter((event) => event.kind !== "patch" && event.kind !== "emergency");
      const expectedKinds = hasPause ? ["record", "pause", "record", "stop"] : ["record", "stop"];
      if (session.id !== takeId) fail("session.id 与目录不一致");
      const namesOnDisk = [];
      for await (const name of tracksDir.keys()) namesOnDisk.push(name);
      if (
        session.tracks.length !== expectedTrackIds.length ||
        checksums.length !== expectedTrackIds.length ||
        namesOnDisk.sort().join() !== [...expectedTrackIds].sort().join()
      )
        fail("六轨数量或名称错误");
      if (session.status !== "complete") fail(`状态不是 complete: ${session.status}`);
      if (session.gaps.length) fail("存在音频 gap");
      if (JSON.stringify(events) !== JSON.stringify(session.events)) fail("events.ndjson 与 session.events 不一致");
      if (boundaries.map((event) => event.kind).join(",") !== expectedKinds.join(",")) fail("事件边界错误");
      if (events.some((event) => event.channel !== -1 && event.kind !== "patch")) fail("边界事件通道错误");
      for (let index = 1; index < events.length; index++) {
        if (BigInt(events[index].frame) < BigInt(events[index - 1].frame)) fail("事件帧号倒退");
      }
      if (!boundaries.every((event) => /^\d+$/.test(event.frame))) fail("事件帧号无效");
      for (const [index, event] of events.entries()) {
        if (event.kind !== "record") continue;
        const snapshot = await read(dir, `state-${index}.bin`);
        if (!snapshot.size || (await digest(await snapshot.arrayBuffer())) !== event.stateHash)
          fail("录制边界状态散列错误");
      }

      const intervals = [];
      for (let index = 0; index < boundaries.length; index += 1) {
        if (boundaries[index].kind !== "record") continue;
        const end = boundaries[index + 1];
        if (!end || !["pause", "stop"].includes(end.kind)) fail("录制区间缺少结束事件");
        const start = BigInt(boundaries[index].frame);
        const finish = BigInt(end.frame);
        if (finish <= start) fail("录制区间没有有效帧");
        intervals.push({ start, end: finish });
      }
      const expectedFrames = intervals.reduce((sum, interval) => sum + interval.end - interval.start, 0n);
      if (expectedFrames !== BigInt(session.frames)) fail("区间帧总数与 session.frames 不一致");

      const tracks = [];
      for (const [tap, track] of session.tracks.entries()) {
        if (track.id !== expectedTrackIds[tap]) fail(`轨道 ${tap} ID 错误`);
        if (track.tap !== tap) fail(`轨道 ${track.id} tap 错误`);
        if (track.sampleRate !== session.rate || track.channelMap?.join(",") !== "L,R")
          fail(`轨道 ${track.id} 格式索引错误`);
        if (track.startFrame !== boundaries[0].frame || BigInt(track.frameCount) !== expectedFrames)
          fail(`轨道 ${track.id} 首帧或累计帧数错误`);
        if (track.journal?.length) fail(`轨道 ${track.id} 存在未提交 journal`);
        if (checksums[tap]?.id !== track.id || checksums[tap].sha256.length !== track.segments.length)
          fail(`轨道 ${track.id} checksums 索引错误`);

        const trackDir = await tracksDir.getDirectoryHandle(track.id);
        const names = [];
        for await (const name of trackDir.keys()) names.push(name);
        names.sort();
        if (names.length !== track.segments.length) fail(`轨道 ${track.id} 有残留临时文件或缺段`);

        let sessionFrame = 0n;
        let segmentFrame = intervals[0].start;
        let intervalIndex = 0;
        const segments = [];
        for (const [index, name] of names.entries()) {
          const file = await read(trackDir, name);
          const bytes = await file.arrayBuffer();
          const header = new DataView(bytes);
          const segment = track.segments[index];
          const frames = (bytes.byteLength - 44) / 8;
          if (!segment || segment.index !== index) fail(`轨道 ${track.id} 缺少段索引 ${index}`);
          if (name !== `${String(index).padStart(8, "0")}.wav`) fail(`轨道 ${track.id} 段文件名错误`);
          if (
            header.getUint32(0) !== 0x52494646 ||
            header.getUint32(8) !== 0x57415645 ||
            header.getUint32(12) !== 0x666d7420 ||
            header.getUint32(16, true) !== 16 ||
            header.getUint16(20, true) !== 3 ||
            header.getUint16(22, true) !== 2 ||
            header.getUint32(24, true) !== session.rate ||
            header.getUint32(28, true) !== session.rate * 8 ||
            header.getUint16(32, true) !== 8 ||
            header.getUint16(34, true) !== 32 ||
            header.getUint32(36) !== 0x64617461 ||
            header.getUint32(4, true) + 8 !== file.size ||
            header.getUint32(40, true) + 44 !== file.size ||
            !Number.isInteger(frames) ||
            segment.n !== frames ||
            segment.bytes !== file.size ||
            segment.committed !== true
          )
            fail(`轨道 ${track.id} 段 ${index} WAV 长度或头损坏`);
          const sha256 = await digest(bytes);
          if (sha256 !== segment.sha256 || sha256 !== checksums[tap].sha256[index])
            fail(`轨道 ${track.id} 段 ${index} SHA 不一致`);
          if (BigInt(segment.sessionFrame) !== sessionFrame || BigInt(segment.frame) !== segmentFrame)
            fail(`轨道 ${track.id} 段 ${index} 帧起点错误`);

          const interval = intervals[intervalIndex];
          if (!interval) fail(`轨道 ${track.id} 段 ${index} 超出录制区间`);
          const remaining = interval.end - segmentFrame;
          if (BigInt(frames) > remaining) fail(`轨道 ${track.id} 段 ${index} 跨越暂停或停止边界`);
          const view = new DataView(bytes);
          const sampleCount = Math.min(session.rate, frames);
          const start = Math.floor((frames - sampleCount) / 2);
          const amplitude = (hz, channel) => {
            let real = 0;
            let imaginary = 0;
            for (let sample = 0; sample < sampleCount; sample += 1) {
              const value = view.getFloat32(44 + (start + sample) * 8 + channel * 4, true);
              const angle = (2 * Math.PI * hz * sample) / session.rate;
              real += value * Math.cos(angle);
              imaginary += value * Math.sin(angle);
            }
            return (2 * Math.hypot(real, imaginary)) / sampleCount;
          };
          const levels = expectedMarkers.map((hz) => [amplitude(hz, 0), amplitude(hz, 1)]);
          if (levels.flat().some((v) => !Number.isFinite(v))) fail("非有限的标记幅度");
          segments.push({
            index,
            frames,
            bytes: file.size,
            sha256,
            frame: segment.frame,
            sessionFrame: segment.sessionFrame,
            levels,
          });
          sessionFrame += BigInt(frames);
          segmentFrame += BigInt(frames);
          if (segmentFrame === interval.end) {
            intervalIndex += 1;
            if (intervalIndex < intervals.length) segmentFrame = intervals[intervalIndex].start;
          }
        }
        if (sessionFrame !== expectedFrames || intervalIndex !== intervals.length)
          fail(`轨道 ${track.id} 段帧总数不完整`);
        tracks.push({ id: track.id, tap, segments });
      }

      for (const track of tracks) {
        for (const segment of track.segments) {
          for (const [markerIndex, levels] of segment.levels.entries()) {
            const label = `${track.id}/${segment.index} ${expectedMarkers[markerIndex]} Hz`;
            for (const level of levels) {
              if (track.tap === markerIndex + 1) {
                if (Math.abs(level - 900 / 32768) >= 0.005)
                  fail(`${label} 标记幅值 ${level} 超差，首帧 ${segment.frame}`);
              } else if (track.tap === 5) {
                if (level <= 0.008) fail(`${label} 混音缺少标记`);
              } else if (level >= (track.tap === 0 || track.tap === 4 ? 0.012 : 0.001)) {
                fail(`${label} 标记泄漏到其他干轨`);
              }
            }
          }
        }
      }
      return {
        id: takeId,
        rate: session.rate,
        frames: session.frames,
        events,
        markerRecords: markers.length,
        segments: tracks[0].segments.length,
        tracks,
      };
    },
    { id, expectedMarkers: MARKERS, expectedTrackIds: TRACK_IDS, paused },
  );
}

async function recordOne(page, paused) {
  const before = await takeIds(page);
  const recordButton = page.getByTestId("live-record");
  const pauseButton = () => page.getByRole("button", { name: /暂停录制|继续录制/, exact: true });

  await expect(recordButton).toBeEnabled();
  await recordButton.click();
  await expect(page.getByRole("button", { name: "暂停录制", exact: true })).toBeEnabled({ timeout: 15000 });
  await waitActive(page, ACTIVE_MS);
  if (paused) {
    await pauseButton().click();
    await expect(page.getByRole("button", { name: "继续录制", exact: true })).toBeEnabled({ timeout: 5000 });
    const pausedTime = await page.getByTestId("record-time").innerText();
    await page.waitForTimeout(100);
    expect(await page.getByTestId("record-time").innerText()).toBe(pausedTime);
    await page.getByRole("button", { name: "继续录制", exact: true }).click();
    await expect(page.getByRole("button", { name: "暂停录制", exact: true })).toBeEnabled({ timeout: 5000 });
    await waitActive(page, PAUSED_ACTIVE_MS);
  }
  await stopRecording(page);
  const id = await waitForNewTake(page, before);
  return inspectTake(page, id, paused);
}

/**
 * 在已经完成 Live 页面准备的真实 Playwright 页面上执行 T06 的开始/停止循环。
 * 页面必须已经拒绝麦克风、加载演示音源、配置六轨并完成版本 5 的 UI 操作。
 * @param {import("@playwright/test").Page} page 已准备好的 Live 页面
 * @param {Function} progress 逐轮保留独立校验结果，避免中断时丢失前缀
 */
export async function recordCycles(page, progress) {
  if (!page || typeof page.getByTestId !== "function") throw Error("recordCycles 需要 Playwright Page");
  await expect(page.getByTestId("live")).toBeVisible();
  await expect(page.getByTestId("live-source")).toContainText("宣传片");
  const loop = page.getByRole("button", { name: "循环", exact: true });
  if ((await loop.getAttribute("aria-pressed")) !== "true") await loop.click();

  const ids = new Set();
  let frames = 0n,
    segments = 0;
  for (let index = 0; index < CYCLES; index++) {
    const paused = index < PAUSE_CYCLES;
    const start = performance.now();
    const summary = await recordOne(page, paused);
    if (ids.has(summary.id)) throw Error("工程 ID 重复");
    ids.add(summary.id);
    frames += BigInt(summary.frames);
    segments += summary.tracks.reduce((n, track) => n + track.segments.length, 0);
    await progress?.({ cycle: index + 1, paused, elapsedMonotonicMs: performance.now() - start, ...summary });
  }
  expect(new Set(await takeIds(page))).toEqual(ids);
  return { cycles: ids.size, pausedCycles: PAUSE_CYCLES, frames: String(frames), segments };
}
