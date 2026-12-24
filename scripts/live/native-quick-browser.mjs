import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium, expect } from "@playwright/test";
import { inventory } from "../portable-files.ts";
import { encodeWav } from "../../src/core/audio/wav-encode.ts";
import { graphic, response as responseDb } from "../../src/core/live/parameters.ts";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, read, safe, sha, write } from "./io.mjs";
import { startHost } from "./native-host.mjs";
import { defaultEngineExe } from "./native-bridge.mjs";
import { guard, id, wav } from "./native-media-browser-check.mjs";
import { watchApplied } from "./native-media-events.mjs";

const { values } = parseArgs({
  options: {
    development: { type: "boolean" },
    dist: { type: "string" },
    assembly: { type: "string" },
    browser: { type: "string" },
  },
});
const { directory, manifest, runId } = findLatestRun();
assert.equal(values.development, true);
assert.equal(manifest.status, "DEVELOPMENT");
assert.equal(manifest.candidateId, null);
assert.equal(process.version, "v22.19.0");
assert.ok(["chrome", "msedge"].includes(values.browser));
assert.ok(Boolean(values.dist?.trim()) !== Boolean(values.assembly));
let launch = startHost;
let exe = defaultEngineExe();
let dist;
if (values.assembly) {
  // 与用户相同的包内 Node、宿主和引擎。用独立 HTTP 端口，不占用用户当前的管道。
  assert.match(values.assembly, /^assembly-[a-zA-Z0-9]{6}$/);
  const assembly = safe(directory, `review/${values.assembly}`);
  const metadata = read(safe(assembly, "result.json"));
  assert.equal(metadata.status, "UNVERIFIED");
  assert.equal(metadata.checksumsHash, hash(safe(assembly, "development/checksums.json")));
  const sums = read(safe(assembly, "development/checksums.json"));
  dist = safe(assembly, "development/windows-local");
  for (const name of ["node.exe", "native-host.mjs", "audiolens-engine.exe"])
    assert.equal(hash(safe(dist, name)), sums[`windows-local/${name}`]);
  assert.equal(resolve(process.execPath).toLowerCase(), safe(dist, "node.exe").toLowerCase());
  exe = safe(dist, "audiolens-engine.exe");
  launch = (await import(pathToFileURL(safe(dist, "native-host.mjs")).href)).startHost;
} else dist = resolve(values.dist);
const folder = mkdtempSync(safe(directory, `review/native-quick-${values.browser}-`));
const start = performance.now();
const toneFile = join(folder, "audition-1000hz.wav");
const report = {
  runId,
  candidateId: null,
  official: false,
  startedUtc: now(),
  directory: basename(folder),
  browser: values.browser,
  product: sha(JSON.stringify(inventory(dist))),
  engine: hash(exe),
  assembly: values.assembly ?? null,
  scope:
    "本机快速界面与真实设备枚举，拒绝所有采集请求。仅播放项目 WAV 和合成的 1 kHz 测试音，测量主声道与节目总线。WASAPI 输出强制静音。未测试真实采集、人工审批与物理试听。",
  status: "FAIL",
  step: "init",
  processes: [],
  errors: [],
  mediaRequests: 0,
  denied: [],
  edits: [],
  signal: [],
  widths: [],
};
write(join(folder, "START.json"), report);
let host,
  browser,
  context,
  page,
  allowFile = false;
const byId = (name) => id(page, name);
const button = (name) => page.getByRole("button", { name, exact: true });
async function response(path, action, expected = 200) {
  const [result] = await Promise.all([page.waitForResponse(host.origin + "/api/live/v1/" + path), action()]);
  if (result.status() !== expected) {
    report.httpStatus = result.status();
    throw Error("HTTP_STATUS");
  }
  return result;
}
async function layout(width) {
  await page.setViewportSize({ width, height: 850 });
  const size = await byId("native-console").evaluate((el) => ({ inner: el.clientWidth, total: el.scrollWidth }));
  report.widths.push({ step: report.step, width, ...size });
  assert.ok(size.total <= size.inner + 1, "PAGE_OVERFLOW");
}
async function check() {
  report.step = "launch";
  host = await launch({
    dist,
    quick: true,
    suppressPlayback: true,
    // 产品宿主对隔离测试另外强制禁止回环和麦克风启动。审批夹具只放行一次文件播放。
    async approve(code, signal, recovering, route) {
      if (route) {
        report.denied.push({
          kind: route.kind,
          second: !!route.outputId,
          microphone: !!route.micId,
          gain: route.micGainDb,
        });
        return false;
      }
      const file = allowFile;
      allowFile = false;
      return file && !signal.aborted && !recovering && /^[A-F0-9]{8}$/.test(code) && page.url() === host.origin + "/";
    },
    chooseMedia: async () => (report.step === "wav" ? wav : report.step === "tone" ? toneFile : null),
    observe: ({ kind, pid }) => report.processes.push({ kind, pid }),
  });
  browser = await chromium.launch({
    channel: values.browser,
    headless: true,
    args: ["--mute-audio", "--disable-background-networking"],
  });
  report.version = browser.version();
  context = await browser.newContext({ permissions: [], serviceWorkers: "block" });
  await guard(context, host.origin, report);
  page = await context.newPage();
  const applied = watchApplied(page, host.origin, report.errors);
  report.step = "sources";
  await response("sources", () => page.goto(host.origin + "/"));
  await expect(byId("system-sources")).toBeVisible();
  await expect(byId("system-start")).toBeEnabled();
  await expect(byId("system-mic")).toHaveValue("");
  await expect(byId("system-output")).toHaveValue("");
  await expect(byId("system-start")).toHaveText("只分析，不试听");
  await expect(byId("system-sources")).toContainText("耳机里听不到 EQ 的变化");
  await expect(byId("native-challenge")).toHaveCount(0);
  assert.ok(!(await byId("native-console").innerText()).includes("终端"));
  const selected = await byId("system-source").inputValue();
  assert.match(selected, /^[a-f0-9]{64}$/);
  const choices = async (name) =>
    byId(name)
      .locator('option:enabled:not([value=""])')
      .evaluateAll((opts) => opts.map((o) => o.value));
  const outputs = await choices("system-output"),
    mics = await choices("system-mic");
  report.alternateOutputs = outputs.length;
  report.availableMicrophones = mics.length;
  assert.ok(!outputs.includes(selected));
  if (outputs.length) {
    const help = byId("system-route-help");
    await help.locator("summary").click();
    await expect(help.locator("ol")).toBeVisible();
    await expect(byId("system-source")).toHaveValue(selected);
    await expect(byId("system-output")).toHaveValue("");
  }
  for (const width of [390, 1366]) await layout(width);
  report.step = "deny";
  await response("authorize", () => byId("system-start").click(), 403);
  await expect(byId("system-start")).toBeEnabled();
  assert.equal(host.pid, undefined);
  assert.deepEqual(report.denied[0], { kind: "loopback", second: false, microphone: false, gain: 0 });
  if (outputs.length && mics.length) {
    await byId("system-output").selectOption(outputs[0]);
    await expect(byId("system-start")).toHaveText("开始实时试听");
    await expect(byId("system-sources")).toContainText("处理后的声音将送到");
    await byId("system-mic").selectOption(mics[0]);
    await page.getByRole("slider", { name: "麦克风增益" }).press("ArrowLeft");
    await response("authorize", () => byId("system-start").click(), 403);
    await expect(byId("system-start")).toBeEnabled();
    assert.deepEqual(report.denied[1], { kind: "loopback", second: true, microphone: true, gain: -0.5 });
  }
  assert.equal(host.pid, undefined);
  assert.deepEqual(report.processes, []);
  report.step = "file";
  await button("本地文件").click();
  allowFile = true;
  await response("authorize", () => byId("system-start").click());
  await expect(byId("system-equalizer")).toBeVisible();
  await expect(page.locator('input[data-testid^="system-eq-g10."]')).toHaveCount(10);
  await expect(byId("native-media-file")).toBeEnabled();
  assert.equal(report.processes.length, 1);
  assert.equal(report.processes[0].kind, "ready");
  assert.equal(report.processes[0].pid, host.pid);
  report.step = "wav";
  const opened = await response("commands", () => byId("native-media-file").click());
  assert.equal(opened.request().postDataJSON().operation, "loadMedia");
  const read = async () => {
    // 回执到达时，上一轮轮询可能还在途中。只检查回执之后发起的第一条读请求，不能跳过失败快照。
    const request = await page.waitForRequest(host.origin + "/api/live/v1/sessions/*");
    const response = await request.response();
    assert.equal(response?.status(), 200);
    const snapshot = await response.json();
    assert.equal(snapshot.playback.outputSuppressed, true);
    assert.equal(snapshot.inputId, null);
    assert.equal(snapshot.recording, "off");
    assert.equal(snapshot.playback.underruns, 0);
    return snapshot;
  };
  await expect(byId("native-media-state")).toHaveText("播放中");
  const running = await read();
  assert.equal(running.mode, "playback");
  assert.equal(running.playback.source, "file");
  assert.equal(running.playback.duration, "480000");
  report.step = "edit";
  for (const width of [390, 1366]) await layout(width);
  const slider = byId("system-eq-g10.4");
  const band = byId("system-eq-g10.5");
  await expect(byId("system-eq-silent")).toBeVisible();
  await expect(byId("system-eq-audible")).toHaveCount(0);
  // 回执只证明参数生效。用已知电平另测设备提交前的处理声与节目声，始终禁止物理出声。
  async function measureTone(label, from, revision, target) {
    let s;
    await expect
      .poll(
        async () => {
          s = await read();
          assert.equal(s.revision, revision);
          assert.equal(s.playback.version, running.playback.version + 1);
          assert.equal(s.playback.state, "playing");
          assert.equal(s.playback.appliedFrame, report.tone.appliedFrame);
          assert.equal(s.playback.duration, report.tone.duration);
          return !!s.levels && BigInt(s.frame) >= BigInt(from) + BigInt(Math.ceil(s.rate / 5));
        },
        { timeout: 3500, intervals: [75, 100] },
      )
      .toBe(true);
    const [input, processed, program] = s.levels.map((row) => row.slice(0, 2));
    const gain = (row) => row.map((v, i) => 20 * Math.log10(v / input[i]));
    const readings = {
      label,
      revision,
      frame: s.frame,
      input,
      targetDb: target,
      processedDb: gain(processed),
      programDb: gain(program),
    };
    report.signal.push(readings);
    assert.ok(input.every((v) => v > 0.017 && v < 0.026));
    for (const db of [...readings.processedDb, ...readings.programDb]) assert.ok(Math.abs(db - target) <= 0.3);
  }
  async function lowerBand() {
    await band.scrollIntoViewIfNeeded();
    const box = await band.boundingBox();
    assert.ok(box && box.height > box.width);
    const x = box.x + box.width / 2;
    await page.mouse.move(x, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, box.y + box.height - 1, { steps: 9 });
    await expect(band).toHaveValue("-12");
    await page.mouse.up();
  }
  async function edit(action) {
    await expect(slider).toBeEnabled();
    const result = await response("commands", action, 202);
    const request = result.request().postDataJSON();
    assert.equal(request.operation, "applyTransaction");
    const event = await applied(request.requestId);
    const effective = event.payload.effectiveValues;
    assert.deepEqual(effective, Object.fromEntries(request.args.edits.map(({ param, value }) => [param, value])));
    assert.equal(event.revision, request.baseRevision + 1);
    const snapshot = await read();
    if (snapshot.revision !== event.revision)
      report.revisionMismatch = { expected: event.revision, actual: snapshot.revision };
    assert.equal(snapshot.revision, event.revision);
    assert.ok(BigInt(snapshot.frame) >= BigInt(event.frame));
    for (const [key, value] of Object.entries(effective)) assert.equal(snapshot.params[key], value);
    report.edits.push({ revision: event.revision, frame: event.frame, effective });
    return event;
  }
  const bypass = () => byId("system-eq-bypass").click();
  await edit(() => slider.press("ArrowUp"));
  await edit(() => byId("system-eq-flat").click());
  await edit(bypass);
  const flat = await edit(bypass);

  // 同一播放会话中换成低幅定频信号，保留原始素材和先前的事务版本。
  report.step = "tone";
  const sampleRate = 48000;
  const tone = Float32Array.from({ length: sampleRate * 16 }, (_, i) => Math.sin((2 * Math.PI * i) / 48) / 32);
  const bytes = encodeWav([tone, tone], { sampleRate, bitDepth: 16 });
  writeFileSync(toneFile, bytes, { flag: "wx" });
  const loaded = await response("commands", () => byId("native-media-file").click());
  const command = loaded.request().postDataJSON();
  assert.equal(command.operation, "loadMedia");
  assert.equal(command.args.source, "file");
  assert.equal(command.args.playbackVersion, running.playback.version);
  const receipt = await loaded.json();
  assert.equal(receipt.status, "applied");
  assert.equal(receipt.requestId, command.requestId);
  assert.equal(receipt.epoch, running.epoch);
  assert.equal(receipt.revision, flat.revision);
  const playback = receipt.effectiveValues.playback;
  assert.equal(playback.version, running.playback.version + 1);
  assert.equal(playback.appliedFrame, receipt.appliedFrame);
  assert.ok(BigInt(playback.appliedFrame) >= BigInt(flat.frame));
  assert.equal(playback.outputSuppressed, true);
  assert.equal(playback.duration, String(running.rate * 16));
  report.tone = { sha256: hash(toneFile), appliedFrame: playback.appliedFrame, duration: playback.duration };
  await measureTone("flat", playback.appliedFrame, flat.revision, 0);
  for (const [action, label, target] of [
    [lowerBand, "drag", -12],
    [bypass, "bypass", 0],
    [bypass, "restore", -12],
  ]) {
    report.step = label;
    const event = await edit(action);
    await measureTone(label, event.frame, event.revision, target);
  }
  assert.ok(report.edits[0].effective["g10.4"] > 0);
  assert.equal(report.edits[1].effective["g10.4"], 0);
  assert.equal(report.edits[2].effective.bypass, 1);
  assert.deepEqual(
    report.edits.slice(3).map((edit) => edit.effective),
    [{ bypass: 0 }, { "g10.5": -12 }, { bypass: 1 }, { bypass: 0 }],
  );
  await expect(band).toHaveValue("-12");
  await expect(byId("system-eq-cut")).toHaveCount(0);
  report.step = "cut";
  const resetBands = () => byId("system-eq-flat").click();
  await edit(resetBands);
  const cut = await edit(() => byId("system-eq-cut").click());
  const patch = { "g10.5": -12, "g10.6": -12, "g10.7": -12, "g10.8": -12, "g10.9": -12 };
  assert.deepEqual(cut.payload.effectiveValues, patch);
  // 相邻频段叠加，按独立的双二阶频响计算目标，不能把单段增益当成总衰减。
  const expected = responseDb(graphic(patch, running.rate, 10), 1000, running.rate);
  assert.ok(expected <= -12);
  await measureTone("cut", cut.frame, cut.revision, expected);
  const reset = await edit(resetBands);
  assert.deepEqual(reset.payload.effectiveValues, Object.fromEntries(Object.keys(patch).map((key) => [key, 0])));
  await measureTone("reset", reset.frame, reset.revision, 0);
  report.step = "emergency";
  await response("emergency", () => byId("native-emergency").click());
  await expect(slider).toBeDisabled();
  await expect(byId("native-emergency")).toHaveAttribute("aria-pressed", "true");
  report.step = "stop";
  const stopped = await response("stop", () => byId("system-stop").click());
  assert.deepEqual(await stopped.json(), { state: "idle" });
  await expect(byId("system-start")).toBeEnabled();
  assert.equal(host.pid, undefined);
  assert.deepEqual(
    report.processes.map((p) => p.kind),
    ["ready", "exit"],
  );
  report.step = "studio";
  await byId("live-back").click();
  await expect(byId("open-live").first()).toBeVisible();
  await byId("open-live").first().click();
  await expect(byId("system-start")).toBeEnabled();
  await expect(byId("system-mic")).toHaveValue("");
  assert.equal(host.pid, undefined);
  assert.equal(report.mediaRequests, 0);
  assert.deepEqual(report.errors, []);
}
try {
  await check();
  report.step = "complete";
  report.status = "DIAGNOSTIC";
} catch (error) {
  report.error = error.name;
  report.line = error.stack?.match(/native-quick-browser\.mjs:(\d+)/)?.[1];
  // 不把设备名、授权响应、页面文本或 HTTP 内容写入证据。
  report.locator = error.message?.match(/getByTestId\('[\w.-]+'\)/)?.[0];
  process.exitCode = 1;
} finally {
  for (const item of [host, context, browser]) {
    try {
      await item?.close();
    } catch {
      report.status = "FAIL";
      process.exitCode = 1;
    }
  }
  report.exitCode = process.exitCode ?? 0;
  report.elapsedMonotonicMs = performance.now() - start;
  report.endedUtc = now();
  write(join(folder, "result.json"), report);
  print(report);
}
