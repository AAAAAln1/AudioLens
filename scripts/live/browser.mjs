import { chromium, expect } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { now, print, write, safe, read, hash, runs } from "./io.mjs";
import { addInputs, inspectFiles } from "./six-tracks.mjs";
import { recordCycles } from "./record-cycles.mjs";
import { archiveTake, saveExport, verifySource, checkTake } from "./archive-take.mjs";
import { firstTap } from "./first-tap.mjs";
import { checkOutput } from "./diagnostics-browser.mjs";
import { checkVoice } from "./voice-browser.mjs";

const { values: a } = parseArgs({
  options: {
    surface: { type: "string" },
    browser: { type: "string" },
    dist: { type: "string" },
    port: { type: "string" },
    six: { type: "boolean" },
    cycles: { type: "boolean" },
    rendered: { type: "boolean" },
    voice: { type: "boolean" },
  },
});
if (a.surface !== "W" || !["chrome", "msedge", "chromium"].includes(a.browser))
  throw Error("仅可核验 W 的真实浏览器，其他面需要独立运行");
const dir = path.resolve(a.dist ?? "dist");
if (a.cycles && a.six) throw Error("请分开运行重复启停和六轨跨分钟录制");
if (a.cycles && a.voice) throw Error("重复启停不执行变声副本生成");
if (a.cycles && a.rendered) throw Error("重复启停不执行 Studio 交接，请单独运行 --rendered");
const here = fs.existsSync(path.join(runs, "latest.json"))
  ? path.join(runs, read(path.join(runs, "latest.json")).runId, "review")
  : path.resolve("artifacts/live-tests");
fs.mkdirSync(here, { recursive: true });
const out = fs.mkdtempSync(path.join(here, a.browser + "-"));
const startedUtc = now(),
  start = performance.now();
const result = {
  scope: "网页开发检查",
  browser: a.browser,
  ...(a.rendered ? { handoff: "rendered" } : {}),
  startedUtc,
  index: hash(path.join(dir, "index.html")),
  requests: [],
  errors: [],
  steps: [],
  audio: [],
  sizes: [],
  status: "FAIL",
};
const types = {
  ".html": "text/html;charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
const server = createServer((req, res) => {
  const suffix = req.url.split("?")[0].slice(7);
  try {
    if (!req.url.startsWith("/local/") || req.method !== "GET") throw Error("invalid");
    const file = safe(dir, decodeURIComponent(suffix || "index.html"));
    if (!fs.statSync(file).isFile()) throw Error("invalid");
    res.setHeader("Content-Type", types[path.extname(file)] ?? "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    fs.createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(Number(a.port ?? 0), "127.0.0.1", resolve);
});
const origin = "http://127.0.0.1:" + server.address().port;

async function openRendered(page, name) {
  const timeline = page.getByTestId("timeline");
  await expect(timeline.getByRole("checkbox").first()).toBeChecked();
  await expect(timeline.getByRole("checkbox").last()).not.toBeChecked();
  // 只在交接期间观察整文件解码，原样返回原生 Promise。WAV 头探测读取的是 Blob 切片。
  const probe = await page.evaluateHandle(() => {
    const descriptor = Object.getOwnPropertyDescriptor(File.prototype, "arrayBuffer");
    const read = File.prototype.arrayBuffer;
    const reads = [];
    File.prototype.arrayBuffer = function () {
      const bytes = read.call(this);
      const name = this.name;
      reads.push(
        bytes.then(async (buffer) => {
          const digest = await crypto.subtle.digest("SHA-256", buffer);
          const sha256 = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, "0")).join("");
          return { name, sha256 };
        }),
      );
      return bytes;
    };
    function restore() {
      if (descriptor) Object.defineProperty(File.prototype, "arrayBuffer", descriptor);
      else delete File.prototype.arrayBuffer;
    }
    return { reads, restore };
  });
  try {
    const [dialog] = await Promise.all([
      page.waitForEvent("dialog"),
      timeline.getByRole("button", { name: "精修重渲染结果", exact: true }).click(),
    ]);
    expect(dialog.type()).toBe("confirm");
    expect(dialog.message().split("\n").at(-1)).toBe(name);
    await expect(page.getByTestId("live")).toBeHidden({ timeout: 60000 });
    return await probe.evaluate(({ reads }) => Promise.all(reads));
  } finally {
    await probe.evaluate(({ restore }) => restore());
    await probe.dispose();
  }
}

let browser, context, page;
print({ out, origin });
try {
  const options = {
    ...(a.browser === "chromium" ? {} : { channel: a.browser }),
    headless: true,
    args: ["--mute-audio"],
  };
  // Edge 的下载目标没有浏览器窗口。只调整被测页面，避免对该目标请求窗口尺寸。
  const contextOptions = { acceptDownloads: true, viewport: null };
  if (a.cycles) {
    // 独立临时用户目录使用磁盘 OPFS，由 Playwright 在退出时清理。
    context = await chromium.launchPersistentContext("", { ...options, ...contextOptions });
  } else {
    browser = await chromium.launch(options);
    result.version = browser.version();
    context = await browser.newContext(contextOptions);
  }
  await context.grantPermissions([], { origin });
  page = await context.newPage();
  await page.setViewportSize({ width: 1366, height: 768 });
  page.setDefaultTimeout(12000);
  const id = (k) => page.getByTestId(k),
    button = (name) => page.getByRole("button", { name, exact: true }).first();
  page.on("pageerror", (e) => result.errors.push(e.message));
  page.on("dialog", async (dialog) => {
    if (dialog.type() === "confirm" && /预衰减|释放实时音源/.test(dialog.message())) await dialog.accept();
    else await dialog.dismiss();
  });
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      result.errors.push("非同源请求");
      return route.abort();
    }
    result.requests.push(url.pathname);
    return route.continue();
  });
  await page.addInitScript(() => {
    localStorage.setItem(
      "audiolens.ui.v1",
      JSON.stringify({ version: 1, mode: "simple", tourDone: true, dismissedHints: [], dismissedExplainers: [] }),
    );
    window.mediaRequests = 0;
    const devices = navigator.mediaDevices;
    if (devices) {
      const capture = devices.getUserMedia.bind(devices);
      devices.getUserMedia = (options) => {
        window.mediaRequests++;
        return capture(options);
      };
    }
  });
  const finishTap = !a.cycles && (await firstTap(page, out, a.six ? 4 : 1));
  await page.goto(origin + "/local/");
  await id("open-live").waitFor();
  expect(result.requests.some((n) => /audiolens_live|processor-/.test(n))).toBe(false);
  await id("open-live").click();
  await id("live").waitFor();
  expect(await page.evaluate(() => window.mediaRequests)).toBe(0);
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(false);
  await id("live-mic").click();
  await expect(id("live").getByRole("alert")).toContainText(/授权|断开|麦克风|设备被占用/, { timeout: 15000 });
  expect(await page.evaluate(() => window.mediaRequests)).toBe(1);
  result.steps.push("隔离上下文拒麦");
  await id("live-demo").click();
  await expect(id("live-source")).toContainText("宣传片", { timeout: 45000 });
  await expect(id("meter-0").locator("output").first()).toHaveText(/\d+\.\d dBFS/, { timeout: 25000 });
  await page.screenshot({ path: path.join(out, "live.png") });
  result.steps.push("样片进入 Worklet");
  result.diagnostics = await checkOutput(page, "W");
  if (a.six || a.cycles) result.markers = await addInputs(page, a.cycles ? out : undefined);
  await id("live-speech").first().press("ArrowRight");
  await expect(id("live-revision")).toContainText("版本 1");
  await id("live-bypass").click();
  await expect(id("live-revision")).toContainText("版本 2");
  await id("live-bypass").click();
  await expect(id("live-revision")).toContainText("版本 3");
  await button("撤销").click();
  await expect(id("live-revision")).toContainText("版本 4");
  await button("重做").click();
  await expect(id("live-revision")).toContainText("版本 5");
  result.steps.push("键盘调音、旁路、撤销、重做均已回执");
  if (a.cycles) {
    const disk = fs.statfsSync(tmpdir());
    const webEstimate = await page.evaluate(() => navigator.storage.estimate());
    // Chromium 对网页披露的配额可能量化。仅查询当前隔离源的实际配额，不向浏览器申请覆盖值。
    const session = await context.newCDPSession(page);
    result.version = (await session.send("Browser.getVersion")).product;
    const { quota, usage, overrideActive } = await session.send("Storage.getUsageAndQuota", { origin });
    await session.detach();
    const required = 10 * 1024 ** 3 + 1.5 * 6 * 8 * 96000 * 300;
    result.storage = { disk: disk.bavail * disk.bsize, quota, usage, required, overrideActive, webEstimate };
    if (overrideActive || !(quota - usage >= required && result.storage.disk >= required))
      throw Error("重复录音配额或磁盘空间不足");
    result.cycles = await recordCycles(page, (data) => {
      write(path.join(out, "cycles", `${String(data.cycle).padStart(3, "0")}.json`), data);
      result.completed = data.cycle;
    });
    expect(result.cycles.cycles).toBe(100);
    expect(result.cycles.pausedCycles).toBe(50);
    expect(await page.evaluate(() => window.mediaRequests)).toBe(1);
    result.steps.push("六轨 OPFS 启停 100 次，前 50 次暂停恢复，逐工程校验原始文件");
  } else {
    await id("live-record").click();
    await expect(id("record-time")).toBeVisible();
    await expect(button("暂停录制")).toBeEnabled();
    await expect(id("live-speech").first()).toBeEnabled();
    await id("live-speech").first().press("ArrowRight");
    await expect(id("live-revision")).toContainText("版本 6");
    await expect
      .poll(async () => parseFloat(await id("record-time").innerText()), { timeout: a.six ? 85000 : 12000 })
      .toBeGreaterThan(a.six ? 61.1 : 1.2);
    await button("暂停录制").click();
    await button("继续录制").click();
    await expect(button("暂停录制")).toBeEnabled();
    await expect(id("live-speech").first()).toBeEnabled();
    await id("live-speech").first().press("ArrowRight");
    await expect(id("live-revision")).toContainText("版本 7");
    const resumeTime = parseFloat(await id("record-time").innerText());
    await expect
      .poll(async () => parseFloat(await id("record-time").innerText()), { timeout: 12000 })
      .toBeGreaterThan(Math.max(2.4, resumeTime + 1));
    await id("live-record").click();
    await id("live-wav").waitFor();
    result.firstTap = await finishTap();
    result.archive = await archiveTake(page, out);
    write(path.join(out, "archive.json"), result.archive);
    if (a.six) result.six = await inspectFiles(page);
    const taps = a.six ? ["0", "1", "2", "3", "4", "5"] : ["0", "4", "5"];
    const downloads = new Map();
    for (const tap of taps) {
      await page.getByLabel("选择分轨").selectOption(tap);
      const [download] = await Promise.all([page.waitForEvent("download"), id("live-wav").click()]);
      const file = await saveExport(download, out, result.archive.id, tap);
      downloads.set(Number(tap), file);
      const b = fs.readFileSync(file);
      expect(b.toString("ascii", 0, 4)).toBe("RIFF");
      expect(b.readUInt32LE(40) + 44).toBe(b.length);
      expect(b.readUInt16LE(20)).toBe(3);
      let sum = 0,
        peak = 0;
      for (let i = 44; i < b.length; i += 4) {
        const x = b.readFloatLE(i);
        if (!Number.isFinite(x)) throw Error("非有限 PCM");
        sum += x * x;
        peak = Math.max(peak, Math.abs(x));
      }
      const rms = Math.sqrt((sum * 4) / (b.length - 44));
      expect(rms).toBeGreaterThan(0.0001);
      result.audio.push({ tap, frames: (b.length - 44) / 8, sha256: hash(file), rate: b.readUInt32LE(24), rms, peak });
    }
    expect(new Set(result.audio.map((t) => t.frames)).size).toBe(1);
    expect(new Set(result.audio.map((t) => t.sha256)).size).toBe(taps.length);
    result.project = checkTake(out, result.archive.id, a.six ? 15 : 1, result.audio);
    expect(result.project.firstTapVerified).toBe(true);
    expect(result.project.actualFrames).toBe(result.firstTap.frames);
    expect(result.project.rate).toBe(result.firstTap.rate);
    write(path.join(out, "project.json"), result.project);
    expect(await page.evaluate(() => window.mediaRequests)).toBe(1);
    result.steps.push("分段录制、暂停、继续、分轨 WAV 独立回读");
    await id("emergency").click();
    await expect(id("meter-2").locator("output").first()).toContainText("∞");
    await id("emergency").click();
    await expect(id("meter-2").locator("output").first()).toHaveText(/\d+\.\d dBFS/);
    for (const [width, height] of [
      [360, 800],
      [390, 844],
      [768, 1024],
      [1280, 720],
      [1366, 768],
      [1920, 1080],
      [2560, 1440],
    ]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height]);
      const overflow = await id("live").evaluate((el) => el.scrollWidth - el.clientWidth);
      result.sizes.push({ width, height, overflow });
      if (width === 360) await page.screenshot({ path: path.join(out, "narrow.png") });
      expect(overflow).toBeLessThanOrEqual(0);
    }
    await page.setViewportSize({ width: 1366, height: 768 });
    const audit = await new AxeBuilder({ page }).include(".lv").analyze();
    result.axe = audit.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.map((n) => n.target) }));
    await page.reload();
    await id("open-live").click();
    await button("扫描已保存工程").click();
    await page.getByRole("button", { name: /重开录音/ }).click();
    if (a.voice) result.copies = await checkVoice(page, out, result.project);
    await id("timeline").locator("summary").click();
    await expect(id("timeline").getByRole("checkbox")).toHaveCount(2);
    result.replay = [];
    let handoff;
    for (const tap of [4, 5]) {
      await page.getByLabel("选择分轨").selectOption(String(tap));
      const baseline = fs.readFileSync(downloads.get(tap));
      for (const muted of [false, true]) {
        if (muted) await id("timeline").getByRole("checkbox").last().uncheck();
        await id("live-render").click();
        await id("live-render-download").waitFor();
        const [save] = await Promise.all([page.waitForEvent("download"), id("live-render-download").click()]);
        const file = path.join(out, `render-${tap}-${muted ? "omit" : "all"}.wav`);
        await save.saveAs(file);
        const data = fs.readFileSync(file);
        expect(data.subarray(0, 44)).toEqual(baseline.subarray(0, 44));
        expect(data.length).toBe(baseline.length);
        let max = 0;
        for (let i = 44; i < data.length; i += 4)
          max = Math.max(max, Math.abs(data.readFloatLE(i) - baseline.readFloatLE(i)));
        result.replay.push({ tap, omitLast: muted, max, sha256: hash(file) });
        if (muted) expect(max).toBeGreaterThan(1e-5);
        else expect(max).toBeLessThanOrEqual(1e-5);
        if (a.rendered && tap === 5 && muted) {
          const name = save.suggestedFilename();
          expect(name).toMatch(/-render-5-001\.wav$/);
          const sha256 = result.replay.at(-1).sha256;
          expect(result.audio.map((track) => track.sha256)).not.toContain(sha256);
          expect(result.replay.filter((r) => !r.omitLast).map((r) => r.sha256)).not.toContain(sha256);
          const frames = (data.length - 44) / 8;
          expect(Number.isInteger(frames)).toBe(true);
          handoff = { name, sha256, frames, rate: data.readUInt32LE(24) };
        }
      }
    }
    expect(await page.evaluate(() => window.mediaRequests)).toBe(0);
    result.steps.push("刷新后从 OPFS 重开、双轨干声重放、禁用最后一次改动");
    result.sourceUnchanged = await verifySource(page, result.archive);
    if (a.rendered) {
      // 切换分轨会清空重渲染结果。保持主混音选中，再从工程下载源轨核对未被改写。
      await expect(page.getByLabel("选择分轨")).toHaveValue("5");
      const [source] = await Promise.all([page.waitForEvent("download"), id("live-wav").click()]);
      expect(source.suggestedFilename()).toBe(handoff.name.replace(/-render-5-001\.wav$/, "-mix-001.wav"));
      const sourceHash = hash(await source.path());
      result.studioInput = { sourceHash, expected: handoff };
      expect(sourceHash).toBe(result.audio.find((track) => track.tap === "5").sha256);
      result.studioInput.reads = await openRendered(page, handoff.name);
      expect(result.studioInput.reads).toEqual([{ name: handoff.name, sha256: handoff.sha256 }]);
    } else {
      await page.getByLabel("选择分轨").selectOption("0");
      await id("live-studio").click();
    }
    await expect(page.locator(".diagnosis-summary")).toBeVisible({ timeout: 60000 });
    if (a.rendered) {
      const info = page.locator(".view--diagnosis .view__file-info dd");
      await expect(info).toHaveText([handoff.name, `${handoff.rate} Hz`, "2", String(handoff.frames)]);
      result.studioInput.diagnosis = await info.allTextContents();
      result.steps.push("主混音源轨复核、末次改参禁用版交接、解码 SHA-256 和诊断文件信息一致");
    }
    await button("进入参数").click();
    await button("应用并生成").click();
    const save = button("下载 WAV");
    await save.waitFor({ timeout: 120000 });
    const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
    const rendered = path.join(out, "studio.wav");
    await download.saveAs(rendered);
    expect(fs.statSync(rendered).size).toBeGreaterThan(44);
    result.studioHash = hash(rendered);
    if (a.rendered) {
      expect(download.suggestedFilename()).toBe(handoff.name.replace(/\.wav$/, "-audiolens.wav"));
      const wav = fs.readFileSync(rendered);
      expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
      expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
      expect(wav.readUInt32LE(40) + 44).toBe(wav.length);
      expect(result.studioHash).not.toBe(handoff.sha256);
    }
    result.steps.push(a.rendered ? "重渲染结果送 Studio、诊断、增强、下载" : "原声送 Studio、诊断、增强、下载");
    expect(result.axe.filter((v) => ["critical", "serious"].includes(v.impact))).toEqual([]);
  }
  expect(result.errors).toEqual([]);
  result.status = "PASS";
} catch (e) {
  result.error = String(e).slice(0, 1000);
  if (page) {
    await page.screenshot({ path: path.join(out, "failure.png") }).catch(() => undefined);
    result.message = await page
      .locator(".lv [role=alert]")
      .allTextContents()
      .catch(() => []);
  }
  process.exitCode = 1;
} finally {
  // 先释放本次会话的下载与页面。即使浏览器进程意外终止，也保留未完成的检查记录。
  write(path.join(out, "before-close.json"), { ...result, status: "IN_PROGRESS", closingUtc: now() });
  for (const target of [context, browser]) {
    try {
      await target?.close();
    } catch (error) {
      result.errors.push(String(error));
      result.status = "FAIL";
      process.exitCode = 1;
    }
  }
  server.close();
  result.endedUtc = now();
  result.elapsedMonotonicMs = performance.now() - start;
  write(path.join(out, "result.json"), result);
  print({ ...result, requests: result.requests.length });
}
