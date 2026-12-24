import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, expect } from "@playwright/test";
import { startHost } from "./native-host.mjs";
import { checkOutput } from "./diagnostics-browser.mjs";
import { findLatestRun } from "./candidate.mjs";
import { hash, now, print, safe, write } from "./io.mjs";

const { values } = parseArgs({
  options: { browser: { type: "string" }, dist: { type: "string" }, cycles: { type: "boolean" } },
});
const { manifest, directory } = findLatestRun();
assert.equal(manifest.status, "DEVELOPMENT");
assert.equal(manifest.candidateId, null);
assert.equal(process.version, "v22.19.0");
assert.ok(["chrome", "msedge"].includes(values.browser));
const dist = resolve(values.dist ?? "dist-product");
const out = mkdtempSync(safe(directory, `review/native-${values.browser}-`));
const start = performance.now();
const result = {
  runId: manifest.runId,
  candidateId: null,
  official: false,
  startedUtc: now(),
  scope: "N 本机回环与真实静音 WASAPI。审批由隔离测试页面的核对码夹具完成，不代表人工审批实测。",
  browser: values.browser,
  node: process.version,
  cycles: 0,
  requests: 0,
  mediaRequests: 0,
  engine: hash("native/target/release/audiolens-engine.exe"),
  index: hash(join(dist, "index.html")),
  hashes: Object.fromEntries(
    ["native-browser", "native-host", "native-bridge", "local-http", "local-http-events", "diagnostics-browser"].map(
      (name) => [name, hash(`scripts/live/${name}.mjs`)],
    ),
  ),
  steps: [],
  processes: [],
  received: [],
  errors: [],
  status: "FAIL",
  exitCode: 1,
};
write(join(out, "START.json"), result);
let service,
  browser,
  context,
  requesting,
  denied = false;
const id = (page, name) => page.getByTestId(name);
const gain = (page) => id(page, "live-input.gainDb");
const at = (page) => page.getByText(/^快照帧 \d+$/);
const frame = async (page) => BigInt((await at(page).innerText()).split(" ").at(-1));
const revision = (page, n) =>
  expect(page.locator('[data-testid="native-console"] h3').first()).toContainText(` / ${n} ·`);
const step = (name, data = {}) => result.steps.push({ name, ms: performance.now() - start, ...data });

// 只批准自己启动的隔离测试页面、当前一次点击产生的核对码。产品入口不读取自动批准开关。
async function approve(code, signal) {
  const page = requesting;
  requesting = undefined;
  if (!page || signal.aborted || page.url() !== service.origin + "/") return false;
  await id(page, "native-challenge").waitFor({ timeout: 3000 });
  return !denied && !signal.aborted && (await id(page, "native-challenge").innerText()) === code;
}
async function enter(page) {
  await id(page, "open-live").click();
  await id(page, "mode-native").click();
  await expect(id(page, "native-authorize")).toBeVisible();
}
async function authorize(page) {
  requesting = page;
  await id(page, "native-authorize").click();
  if (denied) {
    await expect(page.getByRole("alert")).toContainText("PERMISSION_DENIED");
    return;
  }
  await expect(page.getByText("事件已连接", { exact: true })).toBeVisible({ timeout: 12000 });
  await expect(gain(page)).toBeVisible();
  assert.ok((await frame(page)) > 0n);
  assert.equal(await page.evaluate(() => window.mediaRequests), 0);
  assert.equal(
    await page.evaluate(() =>
      [localStorage, sessionStorage].some((store) => Object.values(store).some((v) => /Bearer |"token"\s*:/.test(v))),
    ),
    false,
  );
}
async function open(width = 1366, watch = false) {
  const page = await context.newPage();
  let connection = 0;
  await page.setViewportSize({ width, height: 768 });
  page.on("pageerror", (error) => result.errors.push(error.name));
  page.on("websocket", (socket) => {
    if (socket.url() !== service.origin.replace("http:", "ws:") + "/api/live/v1/events")
      result.errors.push("未预期的订阅地址");
    if (!watch) return;
    const index = ++connection;
    // 只读接收帧的版本和位置，不读取携带令牌的发送首帧。
    socket.on("framereceived", ({ payload }) => {
      try {
        const { kind, sequence, revision, frame } = JSON.parse(payload.toString());
        if (
          !["snapshot", "applied", "error", "emergency", "state"].includes(kind) ||
          !Number.isSafeInteger(sequence) ||
          !Number.isSafeInteger(revision) ||
          !/^\d{1,20}$/.test(frame)
        )
          throw Error();
        result.received.push({ index, kind, sequence, revision, frame, ms: performance.now() - start });
      } catch {
        result.errors.push("无效事件帧");
      }
    });
  });
  await page.goto(service.origin + "/");
  await enter(page);
  return page;
}
async function disconnect(page) {
  const response = page.waitForResponse((r) => r.url() === service.origin + "/api/live/v1/disconnect");
  await page.getByRole("button", { name: "断开控制", exact: true }).click();
  assert.equal((await response).status(), 200);
  await expect(id(page, "native-authorize")).toBeVisible();
}
async function run() {
  service = await startHost({
    dist,
    approve,
    observe: (info) => result.processes.push({ ...info, ms: performance.now() - start }),
  });
  browser = await chromium.launch({ channel: values.browser, headless: true, args: ["--mute-audio"] });
  result.version = browser.version();
  context = await browser.newContext({ viewport: { width: 1366, height: 768 }, permissions: [] });
  context.setDefaultTimeout(10000);
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== service.origin || url.search) {
      result.errors.push("非预期的资源请求");
      return route.abort();
    }
    if (!service.pid && /audiolens_live-|processor-/.test(url.pathname)) result.errors.push("冷启动提前加载音频模块");
    result.requests++;
    return route.continue();
  });
  await context.addInitScript(() => {
    localStorage.setItem(
      "audiolens.ui.v1",
      JSON.stringify({ version: 1, mode: "simple", tourDone: true, dismissedHints: [], dismissedExplainers: [] }),
    );
    window.mediaRequests = 0;
    for (const name of ["getUserMedia", "getDisplayMedia"])
      if (navigator.mediaDevices?.[name]) {
        const call = navigator.mediaDevices[name].bind(navigator.mediaDevices);
        navigator.mediaDevices[name] = (...args) => {
          window.mediaRequests++;
          return call(...args);
        };
      }
    // 保留原生连接对象，断线测试只调用该窗口实际建立的连接的 close。
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(...args) {
        super(...args);
        window.controlSocket = this;
      }
    };
  });
  const a = await open();
  assert.equal(service.pid, undefined);
  denied = true;
  await authorize(a);
  assert.equal(service.pid, undefined);
  denied = false;
  step("冷启动与拒绝授权均未打开引擎");
  await authorize(a);
  const pid = service.pid;
  assert.ok(pid > 0);
  result.pid = pid;
  const b = await open(390, true);
  await authorize(b);
  assert.equal(service.pid, pid);
  await revision(a, 0);
  await revision(b, 0);
  const initialFrame = String(await frame(a));
  await gain(a).press("ArrowLeft");
  await Promise.all([revision(a, 1), revision(b, 1)]);
  await expect(gain(b)).toHaveValue("-0.1");
  await expect(a.getByText(/^回执生效帧 \d+$/)).toBeVisible();
  step("双窗口同步真实增益回执", { initialFrame, receipt: await a.getByText(/^回执生效帧 \d+$/).innerText() });
  await a.screenshot({ path: join(out, "console.png") });
  await b.screenshot({ path: join(out, "mobile-width.png") });
  result.overflow = await b.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(result.overflow <= 0, "窄屏页面横向溢出");
  const before = performance.now();
  await b.evaluate(() => window.controlSocket.close());
  await expect(b.getByText(/事件连接中/)).toBeVisible();
  await gain(a).press("ArrowLeft");
  await expect(b.getByText("事件已连接", { exact: true })).toBeVisible();
  await revision(b, 2);
  await expect(gain(b)).toHaveValue("-0.2");
  const recoveryMs = performance.now() - before;
  assert.ok(recoveryMs <= 2000, "断线恢复超过 2 秒");
  for (const revision of [1, 2])
    assert.ok(
      result.received.some(
        (e) => e.index === revision && e.kind === "applied" && e.sequence === revision + 1 && e.revision === revision,
      ),
      `缺少实际订阅回执 ${revision}`,
    );
  step("断线后重新订阅并同步参数", { recoveryMs });
  await disconnect(a);
  await gain(b).press("ArrowRight");
  await revision(b, 3);
  await a.reload();
  await enter(a);
  await authorize(a);
  await revision(a, 3);
  await expect(gain(a)).toHaveValue("-0.1");
  assert.ok((await frame(a)) > BigInt(initialFrame));
  assert.equal(service.pid, pid);
  step("单窗口撤销、另一个窗口调参、刷新后重新授权");
  result.diagnostics = await checkOutput(b, "N");
  await disconnect(b);
  await b.close();
  if (values.cycles) {
    let last = 0n;
    for (let i = 0; i < 100; i++) {
      const p = await open();
      await authorize(p);
      assert.equal(service.pid, pid, `第 ${i + 1} 次打开时进程发生变化`);
      await revision(p, 3);
      const actual = await frame(p);
      assert.ok(actual > last);
      assert.equal(service.pid, pid);
      last = actual;
      await disconnect(p);
      await p.close();
      result.cycles++;
      step("重新开关控制页", { index: i + 1, pid, frame: String(actual) });
    }
  }
  await id(a, "native-emergency").click();
  await expect(id(a, "native-emergency")).toHaveAttribute("aria-pressed", "true");
  await expect(gain(a)).toBeDisabled();
  result.mediaRequests = await a.evaluate(() => window.mediaRequests);
  assert.equal(result.mediaRequests, 0);
  assert.deepEqual(result.errors, []);
  step("紧急静音锁存", { frame: String(await frame(a)) });
  await disconnect(a);
  await a.close();
}
try {
  try {
    await run();
  } finally {
    for (const [name, target] of Object.entries({ context, browser, service })) {
      try {
        const state = await target?.close();
        if (name === "service") result.closed = state;
      } catch {
        result.errors.push(`${name} 关闭异常`);
      }
    }
  }
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    result.processes.map((e) => e.kind),
    ["ready", "exit"],
  );
  assert.ok(result.processes.every((e) => e.pid === result.pid));
  assert.equal(result.closed?.state, "idle");
  assert.equal(result.closed.exitCode, 0);
  result.status = "DIAGNOSTIC";
  result.exitCode = 0;
} catch (error) {
  result.failure = error.stack?.slice(0, 1800).replace(/[A-Za-z0-9_-]{43,}/g, "[已隐藏]");
} finally {
  Object.assign(result, { endedUtc: now(), elapsedMonotonicMs: performance.now() - start });
  write(join(out, "result.json"), result);
  print({ ...result, steps: result.steps.slice(-5), out });
  process.exitCode = result.exitCode;
}
