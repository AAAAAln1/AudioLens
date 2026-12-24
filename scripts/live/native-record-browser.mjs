import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, expect } from "@playwright/test";
import { inventory as productFiles } from "../portable-files.ts";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, read, root, safe, sha, write } from "./io.mjs";
import { inventory, metadata } from "./judges/t06-disk.mjs";
import { inspectNativeTake } from "./judges/t06-native.mjs";
import { startHost } from "./native-host.mjs";
import { checkPaused, checkReceipt, checkSilence } from "./resident-record-check.mjs";

const id = (page, name) => page.getByTestId(name);
const gain = (page) => id(page, "live-input.gainDb");
const panel = (page) => id(page, "native-record");
const frame = (value) => typeof value === "string" && /^(0|[1-9]\d{0,19})$/.test(value);
const labels = { off: "未录音", active: "正在录音", paused: "录音已暂停" };

// 仅为隔离静音宿主模拟审批。每次点击只消费一次当前可见的核对码，拒绝恢复、管道和监听请求。
function fixture(report, recordDir) {
  let pending;
  async function match(action, code, signal) {
    const ticket = pending;
    pending = undefined;
    if (!ticket || ticket.action !== action || signal.aborted || !/^[A-F0-9]{8}$/.test(code)) return false;
    const { page, host, deny } = ticket;
    const control = action === "authorize";
    const challenge = id(page, control ? "native-challenge" : "native-record-challenge");
    await ticket.clicked;
    await challenge.waitFor({ state: "visible", timeout: 3000 });
    if ((await challenge.innerText()) !== (control ? code : `RECORD ${code}`)) return false;
    if (page.url() !== host.origin + "/" || signal.aborted || !ticket.live) return false;
    ticket.matched = true;
    report.approvals.push({ action, denied: deny });
    return !deny;
  }
  return {
    approve: (code, signal, recovering) => !recovering && match("authorize", code, signal),
    approveRecording: ({ action, source, mode, challenge, dir }, signal) =>
      source === "web" &&
      mode === "silence" &&
      dir === recordDir &&
      ["startRecording", "resumeRecording"].includes(action) &&
      match(action, challenge, signal),
    async click(host, page, action, deny = false) {
      const button = id(page, `native-${action}`);
      const control = action === "authorize";
      await expect(button).toBeEnabled();
      await expect(id(page, control ? "native-challenge" : "native-record-challenge")).toHaveCount(0);
      const ticket = { host, page, action, deny, live: true, matched: false };
      pending = ticket;
      try {
        const route = control ? "authorize" : "commands";
        const incoming = page.waitForResponse(`${host.origin}/api/live/v1/${route}`);
        ticket.clicked = button.click();
        const [response] = await Promise.all([incoming, ticket.clicked]);
        assert.ok(ticket.matched);
        assert.equal(response.status(), deny ? 403 : 200);
        return response;
      } finally {
        ticket.live = false;
        pending = undefined;
      }
    },
  };
}

// 只旁观页面操作产生的响应，不发起控制请求，不读取授权响应体或 WebSocket 首个发送帧。
async function observeClick(page, host, route, button) {
  const [response] = await Promise.all([page.waitForResponse(`${host.origin}/api/live/v1/${route}`), button.click()]);
  return response;
}

async function instrument(context, host, report) {
  context.setDefaultTimeout(15000);
  context.on("weberror", () => report.errors.push("page"));
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === host.origin && !url.search) return route.continue();
    report.errors.push("unexpected-request");
    return route.abort();
  });
  // 计数留在测试进程，跨页面和刷新累计；原样转发调用，不伪造权限或媒体流。
  await context.exposeFunction("observeMediaRequest", () => {
    report.mediaRequests++;
  });
  await context.addInitScript(() => {
    for (const [target, keys] of [
      [navigator.mediaDevices, ["getUserMedia", "getDisplayMedia"]],
      [navigator, ["getUserMedia", "webkitGetUserMedia"]],
    ]) {
      for (const key of keys) {
        const original = target?.[key];
        if (typeof original !== "function") continue;
        target[key] = function (...args) {
          void window.observeMediaRequest();
          return Reflect.apply(original, this, args);
        };
      }
    }
  });
}

function watch(page, host, report) {
  page.on("websocket", (socket) => {
    if (socket.url() !== host.origin.replace("http:", "ws:") + "/api/live/v1/events") {
      report.errors.push("unexpected-socket");
      return;
    }
    socket.on("framereceived", ({ payload }) => {
      try {
        const { kind, sequence, revision, frame: at, payload: data } = JSON.parse(payload.toString());
        assert.ok(["recording", "applied", "emergency", "snapshot"].includes(kind));
        assert.ok(Number.isSafeInteger(sequence) && Number.isSafeInteger(revision) && frame(at));
        const event = { kind, sequence, revision, frame: at };
        if (kind === "recording") {
          assert.ok(["arming", "active", "paused", "finalizing", "off"].includes(data.recording));
          event.state = data.recording;
        }
        report.received.push(event);
      } catch {
        report.errors.push("invalid-event");
      }
    });
  });
}

async function enter(page) {
  await id(page, "open-live").click();
  await id(page, "mode-native").click();
  await expect(id(page, "native-authorize")).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
}

async function state(pages, recording) {
  for (const page of pages) {
    await expect(panel(page).locator("h2")).toHaveText(`本机多轨录音 · ${labels[recording]}`, { timeout: 10000 });
    await expect(panel(page).getByRole("alert")).toHaveCount(0);
  }
}

async function displayed(pages, takeId, frames) {
  for (const page of pages) {
    await expect(panel(page).getByText(new RegExp(`^${takeId} · ${frames} 帧 ·`))).toBeVisible();
  }
}

async function exercise(context, host, approvals, recordDir, report) {
  const a = await context.newPage();
  const b = await context.newPage();
  const pages = [a, b];
  watch(b, host, report);
  async function authorize(page) {
    await enter(page);
    await approvals.click(host, page, "authorize");
    await expect(page.getByText("事件已连接", { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText("当前输入 · 未采集", { exact: true })).toBeVisible();
    await expect(panel(page)).toContainText("仅录制数字静音，不采集麦克风。");
    report.pid ??= host.pid;
    assert.ok(report.pid > 0 && report.pid !== process.pid);
    assert.equal(host.pid, report.pid);
  }
  async function snapshot(page = a) {
    const button = page.getByRole("button", { name: "刷新状态", exact: true });
    const response = await observeClick(page, host, "sessions/*", button);
    assert.equal(response.status(), 200);
    const s = await response.json();
    assert.equal(host.pid, report.pid);
    assert.equal(s.mode, "silence");
    assert.equal(s.inputId, null);
    assert.equal(s.state, "running");
    assert.equal(s.canRecord, true);
    assert.ok(frame(s.frame) && Number.isSafeInteger(s.callbacks));
    return s;
  }
  async function record(before, action, target) {
    const response = ["startRecording", "resumeRecording"].includes(action)
      ? await approvals.click(host, a, action)
      : await observeClick(a, host, "commands", id(a, `native-${action}`));
    assert.equal(response.status(), 200);
    const receipt = await response.json();
    await state(pages, target);
    const after = await snapshot();
    checkReceipt(before, after, receipt, response.request().postDataJSON().requestId, target);
    const { takeId, frames } = receipt.effectiveValues;
    if (target !== "active") await displayed(pages, takeId, frames);
    report.receipts.push({ action, frame: receipt.appliedFrame, frames });
    return after;
  }
  async function advance(before) {
    let next;
    await expect
      .poll(async () => {
        next = await snapshot();
        return BigInt(next.recordingInfo.frames) > BigInt(before.recordingInfo.frames);
      })
      .toBe(true);
    assert.equal(next.recording, "active");
    assert.equal(next.recordingInfo.id, before.recordingInfo.id);
    return next;
  }

  report.step = "authorize-two-pages";
  assert.equal(host.pid, undefined);
  for (const page of pages) {
    await page.addLocatorHandler(id(page, "guide-tour-skip"), (button) => button.click());
    await page.goto(host.origin + "/");
    await authorize(page);
    await expect(gain(page)).toHaveValue("0");
  }
  await state(pages, "off");
  const initial = await snapshot();
  report.step = "deny-recording";
  await approvals.click(host, a, "startRecording", true);
  await expect(panel(a).getByRole("alert")).toContainText("PERMISSION_DENIED");
  await expect(id(a, "native-startRecording")).toBeEnabled();
  const denied = await snapshot();
  assert.equal(denied.recording, "off");
  assert.equal(denied.recordingVersion, initial.recordingVersion);
  inventory(recordDir, []);
  report.step = "start";
  const active = await record(denied, "startRecording", "active");
  await advance(active);
  report.step = "gain-from-second-page";
  await gain(b).press("ArrowLeft");
  for (const page of pages) await expect(gain(page)).toHaveValue("-0.1");
  await expect(b.getByText(/^回执生效帧 \d+$/)).toBeVisible();
  const edited = await snapshot();
  assert.equal(edited.params["input.gainDb"], -0.1);
  assert.equal(edited.revision, initial.revision + 1);
  assert.equal(edited.recordingVersion, active.recordingVersion);
  report.step = "pause";
  const paused = await record(edited, "pauseRecording", "paused");
  const { frames, id: takeId } = paused.recordingInfo;
  report.step = "reload-and-reauthorize";
  await a.reload();
  await authorize(a);
  await state(pages, "paused");
  await expect(gain(a)).toHaveValue("-0.1");
  await displayed(pages, takeId, frames);
  const frozen = await snapshot();
  checkPaused(paused, frozen);
  checkPaused(paused, await snapshot(b));
  report.freeze = { before: paused.frame, after: frozen.frame, frames };
  report.step = "resume";
  const resumed = await record(frozen, "resumeRecording", "active");
  assert.equal(report.receipts.at(-1).frames, frames);
  const continued = await advance(resumed);
  report.step = "stop";
  const stopped = await record(continued, "stopRecording", "off");
  assert.equal(stopped.recordingInfo.frames, report.receipts.at(-1).frames);
  report.step = "emergency";
  await id(a, "native-emergency").click();
  for (const page of pages) {
    await expect(id(page, "native-emergency")).toHaveAttribute("aria-pressed", "true");
    await expect(gain(page)).toBeDisabled();
  }
  const muted = await snapshot();
  assert.equal(muted.emergency, true);
  assert.equal(muted.recording, "off");
  assert.equal(muted.recordingVersion, stopped.recordingVersion);
  assert.equal(report.approvals.length, 6);
  report.step = "events";
  const events = report.received.filter((e) => e.kind !== "snapshot");
  assert.deepEqual(
    events.map((e) => e.state ?? e.kind),
    ["arming", "active", "applied", "paused", "active", "finalizing", "off", "emergency"],
  );
  for (const [i, event] of events.entries()) {
    assert.equal(event.sequence, initial.sequence + i + 1);
    assert.equal(event.revision, i < 2 ? initial.revision : edited.revision);
  }
  return { takeId, rate: initial.rate, epoch: initial.epoch, patch: events[2].frame };
}

function inspect(recordDir, { takeId, rate, epoch, patch }, report) {
  inventory(recordDir, [takeId]);
  const dir = safe(recordDir, takeId);
  const take = inspectNativeTake(dir);
  const [start, pause, resume, stop] = report.receipts;
  checkSilence(take, rate, stop.frames);
  const index = join(dir, "session.json");
  assert.equal(read(index).epoch, epoch);
  const log = metadata(join(dir, "events.ndjson")).toString("utf8");
  assert.doesNotMatch(log, /bearer |"(?:token|authorization|challenge)"/i);
  const rows = log
    .trim()
    .split("\n")
    .map(JSON.parse)
    .filter((e) => !["graph", "clock"].includes(e.kind));
  assert.deepEqual(
    rows.map((e) => e.kind),
    ["record", "patch", "pause", "resume", "stop"],
  );
  assert.deepEqual(
    rows.map((e) => e.frame),
    [start.frame, patch, pause.frame, resume.frame, stop.frame],
  );
  assert.deepEqual(
    rows.map((e) => e.sessionFrame),
    ["0", String(BigInt(patch) - BigInt(start.frame)), pause.frames, resume.frames, stop.frames],
  );
  const data = rows[1].data;
  assert.equal((data.effectiveValues ?? data.patch ?? data.values ?? data)["input.gainDb"], -0.1);
  report.take = {
    ...take,
    events: rows.map(({ kind, frame, sessionFrame }) => ({ kind, frame, sessionFrame })),
    eventsSha256: sha(log),
    sessionSha256: hash(index),
  };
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
      observe: ({ kind, pid }) => report.processes.push({ kind, pid }),
    });
    assert.equal(host.ipc, undefined);
    assert.match(host.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    report.step = "browser";
    browser = await chromium.launch({ channel: report.browser, headless: true, args: ["--mute-audio"] });
    report.version = browser.version();
    context = await browser.newContext({ permissions: [], serviceWorkers: "block" });
    await instrument(context, host, report);
    evidence = await exercise(context, host, approvals, recordDir, report);
    report.step = "close";
  } finally {
    for (const [name, target] of Object.entries({ context, browser, host })) {
      try {
        const closed = await target?.close();
        if (name === "host" && closed) {
          report.engineExitCode = closed.exitCode;
          assert.equal(closed.state, "idle");
          assert.equal(closed.exitCode, 0);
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
  assert.deepEqual(report.errors, []);
  assert.equal(report.mediaRequests, 0);
  report.step = "disk";
  inspect(recordDir, evidence, report);
}

async function main() {
  const start = performance.now();
  const { values } = parseArgs({ options: { browser: { type: "string" }, dist: { type: "string" } } });
  assert.ok(["chrome", "msedge"].includes(values.browser));
  const { directory, manifest } = findLatestRun();
  assert.equal(manifest.status, "DEVELOPMENT");
  assert.equal(manifest.candidateId, null);
  mkdirSync(safe(directory, "review"), { recursive: true });
  const out = mkdtempSync(safe(directory, `review/native-take-${values.browser}-`));
  const report = {
    runId: manifest.runId,
    candidateId: null,
    official: false,
    scope: "开发诊断：双页数字静音、无 IPC、模拟核对码审批；不证明人工授权或真实输入。",
    browser: values.browser,
    node: process.version,
    startedUtc: now(),
    step: "preflight",
    status: "FAIL",
    exitCode: 1,
    mediaRequests: 0,
    approvals: [],
    processes: [],
    received: [],
    receipts: [],
    errors: [],
  };
  write(join(out, "START.json"), report);
  try {
    assert.equal(process.platform, "win32");
    assert.equal(process.version, "v22.19.0");
    assert.ok(values.dist?.trim());
    const dist = resolve(values.dist);
    const recordDir = join(out, "takes");
    mkdirSync(recordDir);
    report.productSha256 = sha(JSON.stringify(productFiles(dist)));
    report.engineSha256 = hash(join(root, "native/target/release/audiolens-engine.exe"));
    report.scriptSha256 = hash(join(root, "scripts/live/native-record-browser.mjs"));
    await collect(dist, recordDir, report);
    report.step = "complete";
    report.status = "DIAGNOSTIC";
    report.exitCode = 0;
  } catch (error) {
    report.line = error.stack?.match(/native-record-browser\.mjs:(\d+):/)?.[1];
  }
  report.endedUtc = now();
  report.elapsedMonotonicMs = performance.now() - start;
  const { status, step, line, exitCode } = report;
  process.exitCode = exitCode;
  const file = exitCode ? "FAILED.json" : "result.json";
  write(join(out, file), report);
  print({
    status,
    step,
    line,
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
