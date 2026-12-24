import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { parameterReceipt, watchApplied } from "./native-media-events.mjs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, expect } from "@playwright/test";
import { validMediaReceipt } from "../../src/app/live/nativeMedia.ts";
import { frame, validPlayback } from "../../src/app/live/nativeProtocol.ts";
import { inventory } from "../portable-files.ts";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, root, safe, sha, write } from "./io.mjs";
import { startHost } from "./native-host.mjs";
import { validateMediaCommand } from "./native-media.mjs";
import { fixture, guard, id, inspect, wav } from "./native-media-browser-check.mjs";
import { checkReceipt } from "./resident-record-check.mjs";

const media = (page, name) => id(page, `native-media-${name}`);
const gain = (page) => id(page, "live-input.gainDb");
const labels = { empty: "未加载", playing: "播放中", paused: "已暂停" };
const sources = { none: "未选择", demo: "宣传片音轨", file: "本地文件" };

// 不把已经超时的 Promise 当成操作失败。关闭失败单列，避免浏览器的实际错误被忽略。
async function bounded(promise, ms, label = "step") {
  let timer;
  const expire = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error(`TIMEOUT:${label}`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, expire]);
  } finally {
    clearTimeout(timer);
  }
}

async function exercise(context, host, approvals, report) {
  const { origin } = host;
  const a = await context.newPage();
  const b = await context.newPage();
  const pages = [a, b];
  const evidence = [];
  const listeners = pages.map((page) => watchApplied(page, origin, report.errors));
  for (const page of pages) page.on("dialog", (dialog) => void dialog.dismiss());
  let initial;

  // 只观察页面自身的 HTTP 交互。自动轮询也会产生快照，后续按版本及帧号核实。
  async function observe(page, route, action, statuses = [200]) {
    assert.equal(page.url(), origin + "/");
    assert.equal(report.mediaRequests, 0);
    assert.deepEqual(report.errors, []);
    const [response] = await Promise.all([
      page.waitForResponse(`${origin}/api/live/v1/${route}`),
      bounded(action(), 15000, `action-${route}`),
    ]);
    if (!statuses.includes(response.status())) {
      report.httpStatus = response.status();
      if (route === "commands") {
        const reason = (await response.json()).reasonCode;
        if (typeof reason === "string" && /^[A-Z_]{1,32}$/.test(reason)) report.reasonCode = reason;
      }
      throw Error("HTTP_STATUS");
    }
    return response;
  }

  async function snapshot(page) {
    const response = await observe(page, "sessions/*", () =>
      page.getByRole("button", { name: "刷新状态", exact: true }).click(),
    );
    const s = await response.json();
    assert.equal(host.pid, report.pid);
    assert.equal(s.state, "running");
    assert.equal(s.inputId, null);
    assert.equal(s.canRecord, true);
    assert.equal(s.playback?.outputSuppressed, true);
    assert.ok(validPlayback(s.playback) && frame(s.frame) && Number.isSafeInteger(s.callbacks));
    assert.equal(s.mode, s.playback.source === "none" ? "silence" : "playback");
    assert.equal(s.playback.error, null);
    assert.equal(s.playback.underruns, 0);
    assert.ok([44100, 48000, 96000].includes(s.rate));
    initial ??= s;
    for (const key of ["sessionId", "epoch", "rate", "outputId"]) assert.equal(s[key], initial[key]);
    return s;
  }

  async function command(page, before, operation, action) {
    const run = () => observe(page, "commands", action, operation === "applyTransaction" ? [200, 202] : [200]);
    const response = operation === "startRecording" ? await approvals.click(page, origin, operation, run) : await run();
    const request = response.request().postDataJSON();
    assert.equal(request.operation, operation);
    assert.equal(request.sessionId, before.sessionId);
    assert.equal(request.baseRevision, before.revision);
    report.step = `respond-${operation}`;
    report.httpStatus = response.status();
    const status = response.status();
    // 202 accepted 只代表接收排队，正文不参与生效判定；真实生效由双页面 applied 事件确认。
    const body = status === 202 ? undefined : await bounded(response.json(), 5000, `body-${operation}`);
    let receipt = body;
    if (operation === "applyTransaction") {
      report.step = `applied-${before.playback.source}`;
      report.debug = { operation, status, requestId: request.requestId, before: before.sequence };
      receipt = await parameterReceipt(listeners, request, before, status, body);
      report.parameters.push({
        status,
        revision: receipt.revision,
        frame: receipt.appliedFrame,
        pages: listeners.length,
      });
    }
    assert.equal(receipt.status, "applied");
    assert.equal(receipt.requestId, request.requestId);
    assert.equal(receipt.epoch, before.epoch);
    assert.ok(frame(receipt.appliedFrame) && BigInt(receipt.appliedFrame) >= BigInt(before.frame));
    return { request, receipt };
  }

  async function display(source, state, loop) {
    for (const page of pages) {
      await expect(media(page, "state")).toHaveText(labels[state]);
      await expect(id(page, "native-media")).toContainText(`声音来源 · ${sources[source]}`);
      await expect(media(page, "loop")).toHaveAttribute("aria-pressed", String(loop));
    }
  }

  async function transport(page, button, operation, args = {}) {
    report.step = `media-${button}`;
    const control = media(page, button);
    await expect(control).toBeEnabled();
    // loadMedia 自带播放效果，和 playMedia 一样必须在点击前拿到本轮隔离快照。
    const before = await snapshot(page);
    assert.equal(before.emergency, false);
    assert.equal(before.recording, "off");
    assert.equal(before.playback.outputSuppressed, true);
    const { request, receipt } = await command(page, before, operation, () =>
      button === "seek" ? control.fill(args.position) : control.click(),
    );
    validateMediaCommand(request);
    assert.deepEqual(request.args, { playbackVersion: before.playback.version, ...args });
    assert.ok(validMediaReceipt(receipt, request, before));
    const p = receipt.effectiveValues.playback;
    assert.equal(p.outputSuppressed, true);
    report.transport.push({ button, page: page === a ? "A" : "B", ...p });
    await display(p.source, p.state, p.loop);
    const after = await snapshot(page === a ? b : a);
    for (const key of ["state", "source", "version", "duration", "loop", "appliedFrame"]) {
      assert.equal(after.playback[key], p[key]);
    }
    if (p.state !== "playing") assert.equal(after.playback.position, p.position);
    assert.ok(BigInt(after.frame) >= BigInt(p.appliedFrame));
    return after;
  }

  async function advance(page, before, seconds) {
    let next;
    await expect
      .poll(
        async () => {
          next = await snapshot(page);
          return BigInt(next.frame) - BigInt(before.frame) >= BigInt(Math.ceil(seconds * before.rate));
        },
        { timeout: 8000 },
      )
      .toBe(true);
    assert.ok(next.callbacks > before.callbacks);
    assert.equal(next.playback.version, before.playback.version);
    assert.equal(next.playback.state, before.playback.state);
    return next;
  }

  async function record(page, active) {
    const action = active ? "startRecording" : "stopRecording";
    const before = await snapshot(page);
    assert.equal(before.playback.state, "playing");
    const { request, receipt } = await command(page, before, action, () => id(page, `native-${action}`).click());
    for (const p of pages) {
      await expect(id(p, active ? "native-stopRecording" : "native-startRecording")).toBeEnabled();
      for (const name of ["seek", "unload", "demo", "file"]) {
        if (active) await expect(media(p, name)).toBeDisabled();
        else await expect(media(p, name)).toBeEnabled();
      }
    }
    const after = await snapshot(page);
    checkReceipt(before, after, receipt, request.requestId, active ? "active" : "off");
    const { frames, takeId } = receipt.effectiveValues;
    report.receipts.push({ action, frame: receipt.appliedFrame, frames });
    return { after, at: receipt.appliedFrame, frames, takeId };
  }

  async function take(source, value) {
    report.step = `start-${source}`;
    const { after, at: start, takeId } = await record(a, true);
    assert.equal(after.playback.source, source);
    const before = await advance(b, after, 1.1);
    assert.ok(BigInt(before.recordingInfo.frames) > 0n);
    report.step = `edit-${source}`;
    assert.notEqual(before.params["input.gainDb"], value);
    const control = b.getByTestId("live-input.gainDb");
    await expect(control).toHaveCount(1);
    await expect(control).toBeEnabled();
    report.step = `submit-${source}`;
    const { receipt } = await command(b, before, "applyTransaction", () =>
      control.fill(String(value), { timeout: 5000 }),
    );
    assert.equal(receipt.revision, before.revision + 1);
    assert.deepEqual(receipt.effectiveValues, { "input.gainDb": value });
    for (const p of pages) await expect(gain(p)).toHaveValue(String(value));
    const edited = await snapshot(a);
    assert.equal(edited.revision, receipt.revision);
    assert.equal(edited.params["input.gainDb"], value);
    assert.equal(edited.recordingVersion, after.recordingVersion);
    const patch = receipt.appliedFrame;
    assert.ok(BigInt(edited.frame) >= BigInt(patch));
    report.receipts.push({ action: "applyTransaction", frame: patch, revision: edited.revision, gain: value });
    const live = await advance(a, edited, 1.1);
    assert.ok(BigInt(live.recordingInfo.frames) > BigInt(before.recordingInfo.frames));
    if (source === "file") {
      report.step = "record-wrap";
      // 审批可能耗尽定位预留时间。按实际录音计数等待，并为回绕后的完整块留出余量。
      const period = BigInt(after.playback.duration);
      await expect
        .poll(
          async () => {
            const s = await snapshot(a);
            assert.equal(s.recording, "active");
            assert.equal(s.recordingVersion, after.recordingVersion);
            assert.equal(s.recordingInfo.id, takeId);
            assert.equal(s.recordingInfo.startFrame, start);
            assert.equal(s.recordingInfo.failure, null);
            assert.equal(s.playback.version, after.playback.version);
            assert.equal(s.playback.state, "playing");
            assert.equal(s.playback.loop, true);
            return BigInt(s.recordingInfo.frames) > period + 2048n;
          },
          { timeout: 20000 },
        )
        .toBe(true);
    }
    report.step = `stop-${source}`;
    const stopped = await record(b, false);
    assert.equal(stopped.takeId, takeId);
    assert.equal(stopped.after.recordingInfo.frames, stopped.frames);
    evidence.push({
      source,
      takeId,
      epoch: after.epoch,
      rate: after.rate,
      start,
      patch,
      stop: stopped.at,
      frames: stopped.frames,
      gain: value,
    });
  }

  report.step = "authorize";
  assert.equal(host.pid, undefined);
  for (const page of pages) {
    await page.addLocatorHandler(id(page, "guide-tour-skip"), (button) => button.click());
    await page.goto(origin + "/");
    assert.equal(await page.evaluate(() => window.mediaGuardReady && location.origin), origin);
    await id(page, "open-live").click();
    await id(page, "mode-native").click();
    await approvals.click(page, origin, "authorize", () =>
      observe(page, "authorize", () => id(page, "native-authorize").click()),
    );
    await expect(page.getByText("事件已连接", { exact: true })).toBeVisible({ timeout: 15000 });
    report.pid ??= host.pid;
    assert.ok(Number.isSafeInteger(report.pid) && report.pid > 0 && report.pid !== process.pid);
    const s = await snapshot(page);
    assert.equal(s.playback.state, "empty");
    await expect(id(page, "native-media")).toContainText("隔离诊断模式");
    await expect(id(page, "native-active-output")).toBeVisible();
    await expect(gain(page)).toHaveValue("0");
  }
  report.originVerified = true;
  report.outputSuppressed = true;
  await display("none", "empty", false);
  const demo = await transport(a, "demo", "loadMedia", { source: "demo" });
  const playing = await advance(b, demo, 0.25);
  assert.ok(BigInt(playing.playback.position) > BigInt(demo.playback.position));
  const paused = await transport(a, "pause", "pauseMedia");
  report.step = "freeze";
  const frozen = await advance(b, paused, 0.35);
  assert.equal(frozen.playback.position, paused.playback.position);
  for (const page of pages) await expect(media(page, "seek")).toHaveValue(paused.playback.position);
  report.freeze = { from: paused.frame, to: frozen.frame, position: paused.playback.position };
  const resumed = await transport(b, "play", "playMedia");
  assert.equal(report.transport.at(-1).position, paused.playback.position);
  const continued = await advance(a, resumed, 0.25);
  assert.ok(BigInt(continued.playback.position) > BigInt(paused.playback.position));
  const held = await transport(b, "pause", "pauseMedia");
  const position = String(BigInt(held.playback.duration) / 3n);
  assert.notEqual(position, held.playback.position);
  await transport(a, "seek", "seekMedia", { position });
  for (const page of pages) await expect(media(page, "seek")).toHaveValue(position);
  await transport(b, "play", "playMedia");
  await take("demo", -3);
  await transport(a, "unload", "unloadMedia");
  await transport(b, "file", "loadMedia", { source: "file" });
  assert.equal(report.selections, 1);
  const looping = await transport(a, "loop", "loopMedia", { loop: true });
  assert.equal(looping.playback.duration, "480000");
  report.step = "wrap";
  let previous = looping;
  await expect
    .poll(
      async () => {
        const current = await snapshot(b);
        assert.equal(current.playback.version, looping.playback.version);
        assert.equal(current.playback.state, "playing");
        assert.equal(current.playback.loop, true);
        if (BigInt(current.playback.position) < BigInt(previous.playback.position)) {
          assert.ok(BigInt(current.frame) > BigInt(previous.frame));
          report.wrap = [previous, current].map(({ frame, playback }) => ({ frame, position: playback.position }));
          return true;
        }
        previous = current;
        return false;
      },
      { timeout: 15000, intervals: [100, 150] },
    )
    .toBe(true);
  // 定位建立独立的播放起点，回绕由录音内时钟和落盘样本证明。
  await transport(a, "pause", "pauseMedia");
  await transport(b, "seek", "seekMedia", { position: "456000" });
  await transport(a, "play", "playMedia");
  await take("file", -6);
  report.step = "emergency";
  await observe(a, "emergency", () => id(a, "native-emergency").click());
  for (const page of pages) {
    await expect(id(page, "native-emergency")).toHaveAttribute("aria-pressed", "true");
    await expect(gain(page)).toBeDisabled();
    const muted = await snapshot(page);
    assert.equal(muted.emergency, true);
    assert.equal(muted.recording, "off");
  }
  report.emergency = true;
  return evidence;
}

async function collect(dist, recordDir, report) {
  const approvals = fixture(report, recordDir);
  let host, browser, context, evidence;
  try {
    report.step = "host";
    host = await startHost({
      dist,
      recordDir,
      ipc: false,
      approve: approvals.approve,
      approveRecording: approvals.approveRecording,
      suppressPlayback: true,
      chooseMedia: async () => {
        if (report.step !== "media-file" || report.selections || !report.outputSuppressed) return null;
        report.selections++;
        return wav;
      },
      observe: ({ kind, pid }) => {
        if (["ready", "exit"].includes(kind) && Number.isSafeInteger(pid)) report.processes.push({ kind, pid });
        else report.errors.push("unexpected-process");
      },
    });
    assert.equal(host.ipc, undefined);
    assert.match(host.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    report.step = "browser";
    browser = await chromium.launch({
      channel: report.browser,
      headless: true,
      args: ["--mute-audio", "--disable-background-networking"],
    });
    report.version = browser.version();
    context = await browser.newContext({ permissions: [], serviceWorkers: "block" });
    await guard(context, host.origin, report);
    evidence = await bounded(exercise(context, host, approvals, report), 120000, "exercise");
    report.step = "close";
  } finally {
    // 先关闭引擎，让写盘线程正常封段；浏览器退出卡住时不能让录音继续增长。
    for (const [name, target] of Object.entries({ host, context, browser })) {
      if (!target) continue;
      try {
        const closed = await bounded(target.close(), name === "host" ? 125000 : 10000, `close-${name}`);
        if (name === "host" && closed) {
          assert.equal(closed.state, "idle");
          assert.equal(closed.exitCode, 0);
          report.engineExitCode = 0;
        }
      } catch {
        report.errors.push(`${name}-close`);
      }
    }
  }
  assert.equal(report.engineExitCode, 0);
  assert.deepEqual(
    report.processes,
    ["ready", "exit"].map((kind) => ({ kind, pid: report.pid })),
  );
  assert.deepEqual(report.approvals, ["authorize", "authorize", "startRecording", "startRecording"]);
  assert.deepEqual(report.errors, []);
  assert.equal(report.mediaRequests, 0);
  report.step = "disk";
  assert.equal(hash(wav), report.wavSha256);
  inspect(recordDir, evidence, report);
}

async function main() {
  const start = performance.now();
  const { values } = parseArgs({
    options: { development: { type: "boolean" }, browser: { type: "string" }, dist: { type: "string" } },
  });
  assert.equal(values.development, true);
  assert.ok(["chrome", "msedge"].includes(values.browser));
  const { directory, manifest } = findLatestRun();
  assert.equal(manifest.status, "DEVELOPMENT");
  assert.equal(manifest.candidateId, null);
  mkdirSync(safe(directory, "review"), { recursive: true });
  const out = mkdtempSync(safe(directory, `review/native-media-${values.browser}-`));
  const report = {
    runId: manifest.runId,
    candidateId: null,
    official: false,
    scope:
      "F06/T06/OUT01 局部开发诊断。模拟本机核对码批准及项目 WAV 选择，阻断浏览器采集，原生输出抑制。未证明人工审批、物理出声、同版重放或完整验收。",
    browser: values.browser,
    node: process.version,
    startedUtc: now(),
    step: "preflight",
    status: "FAIL",
    exitCode: 1,
    mediaRequests: 0,
    selections: 0,
    approvals: [],
    processes: [],
    transport: [],
    receipts: [],
    takes: [],
    parameters: [],
    errors: [],
  };
  write(join(out, "START.json"), report);
  // 只追加阶段名和IP时钟。不写令牌、核对码、路径、PCM 或授权信息。
  let stage = report.step;
  Object.defineProperty(report, "step", {
    enumerable: true,
    get: () => stage,
    set(value) {
      if (value === stage) return;
      stage = value;
      appendFileSync(join(out, "progress.ndjson"), JSON.stringify({ utc: now(), step: value }) + "\n");
    },
  });

  try {
    assert.equal(process.platform, "win32");
    assert.equal(process.version, "v22.19.0");
    assert.ok(values.dist?.trim());
    const dist = resolve(values.dist);
    assert.match(dist, /^[A-Za-z]:\\/);
    assert.equal(realpathSync(out).toLowerCase(), out.toLowerCase());
    const recordDir = join(out, "takes");
    mkdirSync(recordDir);
    report.productSha256 = sha(JSON.stringify(inventory(dist)));
    report.demoSha256 = hash(safe(dist, "samples/audiolens-promo.mp4"));
    assert.equal(report.demoSha256, "29361a2dcaace67459e039836b076fef552fb3a0a8f8c39bde37d20adadcb351");
    report.wavSha256 = hash(wav);
    report.engineSha256 = hash(join(root, "native/target/release/audiolens-engine.exe"));
    report.scriptSha256 = hash(join(root, "scripts/live/native-media-browser.mjs"));
    report.checkSha256 = hash(join(root, "scripts/live/native-media-browser-check.mjs"));
    report.alignmentSha256 = hash(join(root, "scripts/live/judges/native-media-alignment.mjs"));
    await collect(dist, recordDir, report);
    assert.equal(hash(safe(dist, "samples/audiolens-promo.mp4")), report.demoSha256);
    report.step = "complete";
    report.status = "DIAGNOSTIC";
    report.exitCode = 0;
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    const match = error?.stack?.match(/native-media-browser(-check)?\.mjs:(\d+):/);
    if (match) report.location = { module: match[1] ? "check" : "browser", line: Number(match[2]) };
  }
  report.endedUtc = now();
  report.elapsedMonotonicMs = performance.now() - start;
  const { status, step, location, exitCode } = report;
  process.exitCode = exitCode;
  const file = exitCode ? "FAILED.json" : "result.json";
  write(join(out, file), report);
  print({
    status,
    step,
    location,
    exitCode,
    official: false,
    review: `review/${basename(out)}/${file}`,
    sha256: hash(join(out, file)),
  });
}

await main().catch(() => {
  process.exitCode = 1;
  print({ status: "FAIL", step: "preflight-or-report", official: false, exitCode: 1 });
});
