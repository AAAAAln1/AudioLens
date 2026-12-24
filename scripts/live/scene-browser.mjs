// node scripts/live/stage.mjs exec L04 node --import tsx scripts/live/scene-browser.mjs --dist <product> --browser chrome
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium, expect } from "@playwright/test";
import { archiveTake, checkTake } from "./archive-take.mjs";
import { instrument, tapSink } from "./first-tap.mjs";
import { hash, now, print, read, runs, safe, write } from "./io.mjs";

const { values } = parseArgs({ options: { dist: { type: "string" }, browser: { type: "string" } } });
const channel = values.browser;
assert.ok(["chrome", "msedge"].includes(channel) && values.dist, "需要 --dist <product> --browser chrome|msedge");
const dist = fs.realpathSync(values.dist);
const { runId, candidateId } = read(safe(runs, "latest.json"));
const review = safe(runs, `${runId}/review`);
fs.mkdirSync(review, { recursive: true });
const out = fs.mkdtempSync(path.join(review, `scene-${channel}-`));
const start = performance.now();
const report = {
  runId,
  candidateId,
  scope: "W F15/F18 四文件场景定向检查",
  channel,
  startedUtc: now(),
  script: hash(new URL(import.meta.url)),
  dist: path.relative(process.cwd(), dist),
  assets: {},
  cases: [],
  status: "FAIL",
};
const hz = [317, 613, 997, 1511];
const saved = hz.map((_, i) => ({ level: -1 - i, send2: 100 }));
const changed = hz.map((_, i) => ({ level: -5 - 2 * i, send2: 80 - 20 * i }));
const types = {
  ".html": "text/html;charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const server = createServer((req, res) => {
  try {
    if (
      req.method !== "GET" ||
      req.headers.host !== server.address().address + ":" + server.address().port ||
      !req.url.startsWith("/local/")
    )
      throw Error("非本地资源");
    const name = decodeURIComponent(req.url.split("?")[0].slice(7)) || "index.html";
    const file = safe(dist, name);
    if (!fs.statSync(file).isFile()) throw Error("非文件");
    report.assets[name] ??= hash(file);
    res.setHeader("Content-Type", types[path.extname(file)] ?? "application/octet-stream");
    res.setHeader("Permissions-Policy", "microphone=(), camera=(), display-capture=()");
    fs.createReadStream(file)
      .on("error", () => res.destroy())
      .pipe(res);
  } catch {
    res.writeHead(404).end();
  }
});

// T05 整秒周期，单声道 PCM16，峰值 -24 dBFS。文件长度覆盖完整操作，不依靠循环续播。
function marker(freq) {
  const rate = 48000,
    size = rate * 2 * 90;
  const data = Buffer.alloc(44 + size);
  data.write("RIFF");
  data.writeUInt32LE(size + 36, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(size, 40);
  for (let i = 0; i < rate; i++)
    data.writeInt16LE(Math.round(32768 * 10 ** (-24 / 20) * Math.sin((2 * Math.PI * freq * i) / rate)), 44 + i * 2);
  data.fill(data.subarray(44, 44 + 2 * rate), 44 + 2 * rate);
  const name = `marker-${freq}.wav`;
  fs.writeFileSync(path.join(out, name), data, { flag: "wx" });
  return { name, freq, sha256: hash(path.join(out, name)) };
}

// 复用第一取点旁读器。此场景不暂停，单独核对开始、停止及每笔场景的真实回执。
function observe(source) {
  localStorage.setItem(
    "audiolens.ui.v1",
    JSON.stringify({ version: 1, mode: "simple", tourDone: true, dismissedHints: [], dismissedExplainers: [] }),
  );
  window.captures = 0;
  const deny = () => {
    window.captures++;
    throw new DOMException("禁止采集", "NotAllowedError");
  };
  navigator.mediaDevices.getUserMedia = navigator.mediaDevices.getDisplayMedia = deny;
  navigator.getUserMedia = navigator.webkitGetUserMedia = deny;
  const add = Worklet.prototype.addModule;
  Worklet.prototype.addModule = async function (url, options) {
    if (/\/processor-[\w-]+\.js$/.test(String(url))) {
      const hook = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        await add.call(this, hook);
      } finally {
        URL.revokeObjectURL(hook);
      }
    }
    return add.call(this, url, options);
  };
  const receipts = [];
  const done = Promise.withResolvers();
  window.collected = () => done.promise.then(() => receipts);
  window.AudioWorkletNode = class extends AudioWorkletNode {
    constructor(context, name, options) {
      super(context, name, options);
      if (name !== "audiolens-live") return;
      let drain = Promise.resolve();
      this.port.addEventListener("message", (event) => {
        const { kind, frame, ok, index, firstTap, pcm, n, start, failed, done: end } = event.data;
        if (["record", "scene", "emergency"].includes(kind)) receipts.push({ kind, frame, ok, index });
        if (!firstTap) return;
        event.stopImmediatePropagation();
        if (end)
          return done.resolve(
            drain.then(() => {
              if (failed) throw Error("第一取点丢块");
            }),
          );
        drain = drain.then(async () => {
          const reader = new FileReader();
          const b64 = await new Promise((resolve, reject) => {
            reader.onload = () => resolve(reader.result.split(",")[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(new Blob([pcm]));
          });
          await window.storeTap({ b64, start, n });
          this.port.postMessage({ firstTapReturn: pcm }, [pcm.buffer]);
        });
      });
    }
  };
}

async function exercise(page, muted, result) {
  const id = (name) => page.getByTestId(name);
  await page.goto(report.origin + "/local/");
  assert.deepEqual(await page.evaluate(() => [window.captures, crossOriginIsolated, typeof SharedArrayBuffer]), [
    0,
    false,
    "undefined",
  ]);
  await id("open-live").click();
  const select = page.getByLabel("通道", { exact: true });
  const choose = async (i) => {
    await expect(select).toBeEnabled();
    if ((await select.inputValue()) !== String(i)) await select.selectOption(String(i));
    await expect(select).toHaveValue(String(i));
    await expect(select).toBeEnabled();
  };
  for (const [i, { name }] of report.inputs.entries()) {
    await choose(i);
    await expect(id("live-source")).toContainText("先选音源");
    await id("live-file").setInputFiles(path.join(out, name));
    await expect(id("live-source")).toContainText(name, { timeout: 20000 });
  }
  await id("scene-library").locator("xpath=..").locator("summary").first().click();
  await id("scene-library").locator("summary").click();
  let revision = 0;
  const committed = () => expect(id("live-revision")).toContainText(new RegExp(`版本 ${++revision}\\b`));
  async function controls(settings, edit) {
    for (const [i, params] of settings.entries()) {
      await choose(i);
      await expect(id("live-source")).toContainText(report.inputs[i].name);
      for (const [key, value] of Object.entries(params)) {
        const control = id(`live-${key}`);
        await expect(control).toBeEnabled();
        if (edit && (await control.inputValue()) !== String(value)) {
          await control.fill(String(value));
          await committed();
        }
        await expect(control).toHaveValue(String(value));
      }
    }
  }
  await controls(saved, true);
  await id("scene-name").fill("四路标识音");
  await id("scene-save").click();
  await expect(id("scene-select")).toHaveValue("四路标识音");
  await expect(id("scene-library").getByRole("alert")).toHaveCount(0);
  await controls(changed, true);
  await id("live-record").click();
  const hold = async () => {
    const time = async () => parseFloat(await id("record-time").innerText());
    const from = await time();
    await expect.poll(time, { timeout: 10000 }).toBeGreaterThan(from + 1.25);
  };
  await hold();
  if (muted) {
    await id("emergency").click();
    await expect(id("emergency")).toHaveAttribute("aria-pressed", "true");
    await hold();
  }
  for (const [action, params] of [
    ["召回", saved],
    ["撤销", changed],
    ["重做", saved],
  ]) {
    const button =
      action === "召回" ? id("scene-recall") : id("live").getByRole("button", { name: action, exact: true }).first();
    await button.click();
    await committed();
    if (action === "召回") await expect(id("scene-library").getByRole("status")).toHaveText("四路参数已生效。");
    await controls(params, false);
    await expect(id("emergency")).toHaveAttribute("aria-pressed", String(muted));
    result.steps.push({ action, revision, muted });
    await hold();
  }
  if (muted) {
    await id("emergency").click();
    await expect(id("emergency")).toHaveAttribute("aria-pressed", "false");
    await hold();
  }
  await id("live-record").click();
  await id("live-wav").waitFor({ timeout: 30000 });
}

// 在每个实际事件区间尾部取完整一秒，整数 Hz 正交投影不依赖四个播放器的起始相位。
function amplitude(pcm, start, rate, freq, side) {
  let x = 0,
    y = 0;
  for (let i = 0; i < rate; i++) {
    const sample = pcm[2 * (start + i) + side];
    const angle = (2 * Math.PI * freq * i) / rate;
    x += sample * Math.cos(angle);
    y += sample * Math.sin(angle);
  }
  return (2 * Math.hypot(x, y)) / rate;
}

function verify(dir, result) {
  const { muted, archive, receipts } = result;
  result.take = checkTake(dir, archive.id, 15);
  assert.ok(result.take.pass && result.take.firstTapVerified);
  const base = safe(dir, archive.id);
  const { rate, initial, tracks } = read(safe(base, "session.json"));
  const events = fs
    .readFileSync(safe(base, "events.ndjson"), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s));
  const pcm = tracks.map(({ id, segments }) => {
    assert.equal(segments.length, 1);
    const bytes = fs.readFileSync(safe(base, `tracks/${id}/00000000.wav`)).subarray(44);
    const samples = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    assert.ok(samples.every(Number.isFinite));
    return samples;
  });
  assert.deepEqual(
    tracks.map((t) => t.id),
    ["raw1", "raw2", "raw3", "raw4", "voice", "mix"],
  );
  assert.deepEqual(
    initial.map(({ level, send2 }) => ({ level, send2 })),
    changed,
  );
  const actions = [
    "record",
    ...(muted ? ["mute"] : []),
    "recall",
    "undo",
    "redo",
    ...(muted ? ["restore"] : []),
    "stop",
  ];
  assert.equal(receipts.length, actions.length);
  const offsets = receipts.map((r) => r.frame - receipts[0].frame);
  let cursor = 0,
    silent = false,
    settings = changed;
  result.windows = [];
  for (const [i, action] of actions.entries()) {
    const { kind, frame, ok, index } = receipts[i];
    assert.ok(ok && Number.isSafeInteger(frame));
    const group = events.slice(cursor, cursor + (kind === "scene" ? 4 : 1));
    cursor += group.length;
    assert.ok(group.length && group.every((e) => e.frame === String(frame)), `${action} 生效帧与 OPFS 不符`);
    if (action === "record" || action === "stop") {
      assert.equal(kind, "record");
      assert.equal(index, action === "record" ? 1 : 2);
      assert.equal(group[0].kind, action);
      if (action === "stop") break;
    } else if (action === "mute" || action === "restore") {
      silent = action === "mute";
      assert.equal(kind, "emergency");
      assert.equal(index, Number(silent));
      assert.equal(group[0].kind, kind);
      assert.equal(group[0].muted, silent);
    } else {
      assert.equal(kind, "scene");
      settings = action === "undo" ? changed : saved;
      assert.deepEqual(group.map((e) => e.channel).sort(), [0, 1, 2, 3]);
      for (const e of group) {
        assert.equal(e.kind, "patch");
        assert.deepEqual(e.values, { ...initial[e.channel], ...settings[e.channel] });
      }
    }
    const end = offsets[i + 1],
      from = end - rate;
    assert.ok(from >= offsets[i] + rate * 0.2, `${action} 稳态窗口不足`);
    const window = { action, frame, from, end, silent, levels: [] };
    result.windows.push(window);
    if (silent) {
      let peak = 0;
      for (let j = 2 * offsets[i]; j < 2 * end; j++) peak = Math.max(peak, Math.abs(pcm[5][j]));
      window.peak = peak;
      assert.ok(peak <= 10 ** (-90 / 20), `${action} 静音泄漏 ${peak}`);
    }
    for (const side of [0, 1])
      for (const [ch, freq] of hz.entries()) {
        const raw = amplitude(pcm[ch], from, rate, freq, side);
        const mix = amplitude(pcm[5], from, rate, freq, side);
        const expectedDb = settings[ch].level + 20 * Math.log10(settings[ch].send2 / 100);
        const errorDb = silent ? null : 20 * Math.log10(mix / raw) - expectedDb;
        window.levels.push({ side, freq, raw, mix, expectedDb, errorDb });
        assert.ok(Math.abs(20 * Math.log10(raw) + 24) <= 0.3, `${action} 干轨 ${freq} Hz ${raw}`);
        if (!silent) assert.ok(Math.abs(errorDb) <= 0.3, `${action} ${freq} Hz 增益误差 ${errorDb} dB`);
      }
  }
  assert.equal(cursor, events.length);
}

async function run(browser, muted) {
  const dir = path.join(out, muted ? "emergency" : "normal");
  fs.mkdirSync(dir);
  const result = { muted, steps: [], errors: [], status: "FAIL" };
  report.cases.push(result);
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1366, height: 768 } });
  const sink = tapSink(dir, 4);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  try {
    await context.grantPermissions([], { origin: report.origin });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === report.origin) return route.continue();
      result.errors.push("非同源请求");
      return route.abort();
    });
    page.on("pageerror", (e) => result.errors.push(e.message));
    await page.exposeBinding("storeTap", ({ frame }, block) => {
      assert.equal(frame, page.mainFrame());
      sink.append(block);
    });
    await page.addInitScript(observe, `(${instrument.toString()})(globalThis,4)`);
    await exercise(page, muted, result);
    result.receipts = await page.evaluate(() =>
      Promise.race([
        window.collected(),
        new Promise((_, reject) => setTimeout(() => reject(Error("第一取点超时")), 15000)),
      ]),
    );
    sink.close();
    result.archive = await archiveTake(page, dir);
    verify(dir, result);
    result.captures = await page.evaluate(() => window.captures);
    assert.equal(result.captures, 0);
    assert.deepEqual(result.errors, []);
    result.status = "PASS";
  } catch (error) {
    result.error = error.stack;
    process.stderr.write(`${error.stack}\n`);
    result.captures = await page.evaluate(() => window.captures).catch(() => null);
    await page.screenshot({ path: path.join(dir, "failure.png") }).catch(() => {});
  } finally {
    sink.close();
    await context.close();
  }
}

let browser;
try {
  print({ out });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  report.origin = `http://127.0.0.1:${server.address().port}`;
  report.inputs = hz.map(marker);
  report.args = [
    "--mute-audio",
    "--disable-background-networking",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ];
  browser = await chromium.launch({ channel, headless: true, args: report.args });
  report.version = browser.version();
  for (const muted of [false, true]) await run(browser, muted);
  assert.ok(
    report.cases.every((c) => c.status === "PASS"),
    "四通道场景检查失败",
  );
  report.status = "PASS";
} catch (error) {
  report.error = error.stack;
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
  report.elapsedMs = performance.now() - start;
  const file = path.join(out, "report.json");
  write(file, report);
  const summary = report.cases.map(({ status, muted, captures, windows = [] }) => ({
    status,
    muted,
    captures,
    frames: windows.map((w) => [w.action, w.frame]),
    maxErrorDb: windows.length ? Math.max(...windows.flatMap((w) => w.levels.map((l) => Math.abs(l.errorDb)))) : null,
    mutedPeak: muted && windows.length ? Math.max(...windows.filter((w) => w.silent).map((w) => w.peak)) : null,
  }));
  print({ out, channel, status: report.status, sha256: hash(file), summary });
}
