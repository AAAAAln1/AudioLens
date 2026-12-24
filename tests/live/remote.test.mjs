import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, X509Certificate, createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, existsSync, copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import https from "node:https";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import { startRemote } from "../../scripts/live/remote.mjs";
import { startIpc } from "../../scripts/live/native-ipc.mjs";

let dir, cert, key, ca;
before(() => {
  assert(!path.resolve(tmpdir()).toLowerCase().startsWith(path.resolve(".").toLowerCase()));
  dir = mkdtempSync(path.join(tmpdir(), "lens-remote-"));
  const ssl = existsSync("F:/Git/usr/bin/openssl.exe") ? "F:/Git/usr/bin/openssl.exe" : "openssl";
  const run = (args) => execFileSync(ssl, args.split(" "), { cwd: dir, stdio: "pipe" });
  run(
    "req -new -x509 -newkey rsa:2048 -nodes -days 1 -keyout ca.key -out ca.pem -subj /CN=FixtureCA -addext basicConstraints=critical,CA:TRUE",
  );
  run(
    "req -new -newkey rsa:2048 -nodes -keyout leaf.key -out leaf.req -subj /CN=Fixture -addext subjectAltName=IP:127.0.0.1 -addext extendedKeyUsage=serverAuth",
  );
  run("x509 -req -in leaf.req -CA ca.pem -CAkey ca.key -days 1 -copy_extensions copy -out leaf.pem");
  ca = readFileSync(path.join(dir, "ca.pem"));
  cert = path.join(dir, "leaf.pem");
  key = path.join(dir, "leaf.key");
});
after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const endpoint = "127.0.0.1";
const pipeName = () => `\\\\.\\pipe\\AudioLens.Test.${randomUUID()}`;
function options(pipe = pipeName()) {
  return { enable: true, cert, key, bind: endpoint, port: 0, loopback: { pipe, ca } };
}
async function fixture(t, start = startRemote) {
  const pipe = pipeName();
  const events = [],
    commands = [];
  const listeners = new Set();
  const edit = { channelId: "private-music", param: "level", value: -4 };
  const snapshot = {
    sessionId: "private-session",
    epoch: 1,
    revision: 0,
    sequence: 1,
    state: "running",
    emergency: false,
    inputId: "private-device",
    pcm: [9999],
    token: "private-key",
    channels: [
      { channelId: "private-mic", role: "mic", params: { "input.gainDb": 2 }, meter: { levelDb: -12 } },
      { channelId: "private-music", role: "music", params: { level: -2 }, meter: { signal: "silence", levelDb: null } },
      { channelId: "private-monitor", role: "monitor", params: { mute: 0 } },
      { channelId: "main", params: { level: 1 }, meter: { levelDb: -8 } },
    ],
    scenes: [
      { name: "private-scene", edits: [edit] },
      { edits: [edit], route: true },
      { edits: [{ ...edit, param: "bypass" }] },
    ],
  };
  const cap = (range) => ({ supported: true, authorization: "not-required", range });
  const caps = { level: cap([-96, 12, 0.1]), "input.gainDb": cap([-24, 24, 0.1]), mute: cap([0, 1, 1]) };
  const host = {
    pid: 22,
    engine: {
      snapshot: () => snapshot,
      capabilities: () => caps,
      subscribe(after, fn) {
        events.filter((e) => e.sequence > after).forEach(fn);
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      command(c) {
        commands.push(c);
        if (c.baseRevision !== snapshot.revision || f.mode === "conflict") throw Error("REVISION_CONFLICT");
        const { requestId, epoch, baseRevision } = c;
        const effectiveValues = Object.fromEntries(c.args.edits.map((e) => [e.param, e.value]));
        if (f.mode === "invalid") return { status: "applied", requestId, epoch };
        function apply() {
          for (const e of c.args.edits)
            snapshot.channels.find((ch) => ch.channelId === e.channelId).params[e.param] = e.value;
          const payload = {
            status: "applied",
            revision: ++snapshot.revision,
            appliedFrame: "9007199254740993",
            requestId,
            epoch,
            effectiveValues,
          };
          const event = { kind: "applied", sequence: ++snapshot.sequence, payload };
          events.push(event);
          listeners.forEach((fn) => fn(event));
          return payload;
        }
        if (f.mode === "direct") return apply();
        if (f.mode === "delay") f.apply = apply;
        else apply();
        return { status: "accepted", requestId, epoch, baseRevision, effectiveValues };
      },
    },
  };
  const ipc = await startIpc({ pipe, host });
  t.after(() => ipc.close());
  const f = { commands, snapshot, caps, host, mode: "direct", time: 0 };
  const config = options(pipe);
  const remote = await start({
    ...config,
    onRequest: (n) => {
      f.number = n;
    },
    loopback: { pipe, ca, now: () => f.time },
  });
  t.after(() => remote.close());
  const { origin } = remote;
  function post(url, body = {}, headers = {}, tls = {}) {
    const data = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = https.request(
        origin + url,
        {
          ca,
          agent: false,
          servername: "",
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(data),
            ...(f.token && { authorization: `Bearer ${f.token}` }),
            ...headers,
          },
          ...tls,
        },
        (res) => {
          let raw = "";
          res.on("data", (chunk) => (raw += chunk));
          res.on("end", () => {
            try {
              resolve({ status: res.statusCode, ...JSON.parse(raw) });
            } catch {
              reject(Error("响应格式错误"));
            }
          });
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  }
  const pair = async (grants) => {
    const r = await post("/pair", { code: await remote.invite() });
    assert.equal(r.number, f.number);
    f.token = r.token;
    remote.confirm(r.number, grants);
  };
  const state = (active = false) => {
    f.time += 201;
    return post("/state", { active });
  };
  const change = (action, value, revision = snapshot.revision) => post("/change", { action, value, revision });
  return Object.assign(f, { remote, post, pair, state, change });
}

test("默认关闭，CLI 拒绝缺参数、回环和未明确指定的地址", async () => {
  await assert.rejects(startRemote(), /DISABLED/);
  const cli = (...args) => spawnSync(process.execPath, ["scripts/live/remote.mjs", ...args], { encoding: "utf8" });
  assert.match(cli().stderr, /默认关闭/);
  assert.equal(cli("--enable").status, 1);
  for (const bind of [undefined, "0.0.0.0", "127.0.0.1", "172.32.0.1", "8.8.8.8", "localhost", "::"]) {
    await assert.rejects(startRemote({ enable: true, cert, key, bind }), /INVALID_BIND/);
  }
  await assert.rejects(startRemote({ ...options(), cert: path.join(dir, "ca.pem") }), /INVALID_CERT/);
  await assert.rejects(startRemote({ ...options(), loopback: { pipe: pipeName(), ca: [] } }));
});

test("TLS 1.3、Host 与 Origin 精确匹配，禁跨源和通用请求", async (t) => {
  const { post } = await fixture(t);
  await assert.rejects(post("/state", {}, {}, { maxVersion: "TLSv1.2" }));
  assert.equal(
    (await post("/pair", {}, {}, { headers: { "content-type": "application/json", "content-length": 2 } })).status,
    403,
  );
  for (const headers of [{ origin: "null" }, { origin: "" }, { host: "localhost" }, { "sec-fetch-site": "cross-site" }])
    assert.equal((await post("/pair", {}, headers)).status, 403);
  for (const route of [
    "/command",
    "/open",
    "/record",
    "/route",
    "/state?token=x",
    "/devices",
    "/diagnose",
    "/confirm",
    "/emergency",
  ])
    assert.equal((await post(route)).status, 403);
  assert.equal((await post("/pair", { code: "x".repeat(1100) })).status, 400);
  assert.equal((await post("/pair", {}, { "content-type": "text/plain" })).status, 400);
});

test("配对一次、60 秒内本机确认，轮询不续期，撤销后可重配", async (t) => {
  const f = await fixture(t);
  const { remote, post } = f;
  const old = await remote.invite();
  f.time = 60000;
  assert.equal((await post("/pair", { code: old })).status, 403);
  const code = await remote.invite();
  const pending = await post("/pair", { code });
  f.token = pending.token;
  assert.equal((await post("/pair", { code })).status, 403);
  assert.equal((await f.state()).status, "pending");
  assert.equal((await f.change("music", 2)).status, 401);
  assert.throws(() => remote.confirm(pending.number, ["open"]));
  f.time += 60000;
  assert.throws(() => remote.confirm(pending.number, ["music"]));
  await f.pair(["musicMeter"]);
  assert.throws(() => remote.confirm(f.number, ["music"]));
  f.time += 1799500;
  assert.equal((await f.state()).status, "ready");
  f.time += 299;
  assert.equal((await f.state()).status, 401);
  await f.pair(["music"]);
  f.time += 1799000;
  await f.state(true);
  f.time += 2000;
  assert.equal((await f.state()).status, "ready");
  remote.revoke();
  assert.equal((await f.state()).status, 401);
  await f.pair(["music"]);
  f.snapshot.epoch++;
  assert.equal((await f.state()).status, 401);
  assert.equal(f.commands.length, 0);
});

test("最小权限、隐私投影、静音和无数据，主路不能替代独立通道", async (t) => {
  const f = await fixture(t);
  await f.pair(["musicMeter", "monitorMeter", "scene"]);
  const r = await f.state();
  assert.deepEqual(r.meters, { music: { silence: true }, monitor: null });
  assert.deepEqual(r.controls, {});
  assert.deepEqual(r.scenes, []);
  assert.doesNotMatch(JSON.stringify(r), /private|9999|pcm|token/i);
  for (const action of ["music", "mic", "monitor", "musicMeter", "open", "emergency", "route", "record", "undo"])
    assert.ok((await f.change(action, 0)).status >= 400);
  delete f.snapshot.channels;
  Object.assign(f.snapshot, { channelId: "main", role: "mic", params: { level: 0, mute: 0, "input.gainDb": 1 } });
  await f.pair(["mic", "music", "monitor", "mainMeter"]);
  assert.deepEqual((await f.state()).controls, {});
  assert.equal((await f.change("music", 0)).status, 422);
  assert.equal(f.commands.length, 0);
});

test("仅白名单事务，参数、场景、紧急静音、双端冲突与直接 applied", async (t) => {
  const f = await fixture(t);
  await f.pair(["mic", "music", "monitor", "scene", "micMeter"]);
  const r = await f.state();
  assert.deepEqual(r.scenes, [{ music: -4 }]);
  assert.deepEqual(r.meters, { mic: { db: -12 } });
  assert.doesNotMatch(JSON.stringify(r), /private/);
  for (const v of [-25, 0.01, "1", null, {}]) assert.equal((await f.change("mic", v)).status, 400);
  assert.equal((await f.post("/change", { revision: 0, action: "music", value: 1, command: {} })).status, 400);
  f.snapshot.emergency = true;
  assert.equal((await f.change("monitor", 0)).status, 403);
  f.snapshot.emergency = false;
  assert.equal(f.commands.length, 0);
  for (const [action, value] of [
    ["scene", 0],
    ["monitor", 1],
    ["mic", 1.1],
    ["music", -6],
  ])
    assert.equal((await f.change(action, value)).status, "applied");
  assert.deepEqual(
    f.commands.map((c) => c.args.edits[0].param),
    ["level", "mute", "input.gainDb", "level"],
  );
  assert.equal((await f.change("mic", 1, 0)).status, 409);
  f.mode = "conflict";
  assert.equal((await f.change("mic", 1)).status, 409);
  f.mode = "invalid";
  assert.equal((await f.change("mic", 1)).status, 502);
  f.caps.level.supported = false;
  assert.equal((await f.state()).controls.music, undefined);
});

test("accepted 与 applied 分开，补发及迟到事件均按请求匹配", async (t) => {
  const f = await fixture(t);
  await f.pair(["music"]);
  for (const mode of ["delay", "replay"]) {
    f.mode = mode;
    assert.equal((await f.change("music", -7)).status, "accepted");
    if (mode === "delay") {
      const r = await f.state();
      assert.equal(r.receipt.status, "accepted");
      assert.equal(r.controls.music.value, -2);
      assert.equal((await f.change("music", 1)).status, 429);
      f.apply();
    }
    const applied = await f.state();
    assert.equal(applied.receipt.status, "applied");
    assert.equal(applied.controls.music.value, -7);
  }
});

test("撤销正在回读的请求，不向管道排队写入，场景变动需重新核对", async (t) => {
  const f = await fixture(t);
  await f.pair(["music", "scene"]);
  await f.state();
  f.snapshot.scenes[0].edits[0].value = -8;
  assert.equal((await f.change("scene", 0)).status, 409);
  const reading = Promise.withResolvers();
  const gate = Promise.withResolvers();
  f.host.engine.capabilities = () => {
    reading.resolve();
    return gate.promise;
  };
  const request = f.change("music", 1);
  await reading.promise;
  f.remote.revoke();
  gate.resolve(f.caps);
  assert.equal((await request).status, 401);
  assert.equal(f.commands.length, 0);
});

test("引擎中断后重读，跨会话和跨通道拒绝，过期电平不可见", async (t) => {
  const f = await fixture(t);
  await f.pair(["micMeter", "music"]);
  f.snapshot.channels[0].meter.ageMs = 3000;
  assert.equal((await f.state()).meters.mic, null);
  f.host.pid = null;
  assert.equal((await f.state()).status, 503);
  f.host.pid = 22;
  assert.equal((await f.state()).status, "ready");
  f.snapshot.channels[1].channelId = "replacement";
  assert.equal((await f.change("music", 1)).status, 401);
  await f.pair(["music"]);
  f.snapshot.sessionId = "replacement";
  assert.equal((await f.change("music", 1)).status, 401);
  assert.equal(f.commands.length, 0);
});

test("两台独立配对客户端同版本写入仅一笔生效，断开互不影响", async (t) => {
  const f = await fixture(t);
  await f.pair(["music"]);
  const first = { authorization: `Bearer ${f.token}` };
  await f.pair(["music"]);
  const results = await Promise.all([
    f.post("/change", { action: "music", value: 1, revision: 0 }, first),
    f.change("music", 2, 0),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [409, "applied"]);
  assert.equal(f.snapshot.revision, 1);
  const value = results[0].status === "applied" ? 1 : 2;
  assert.equal((await f.post("/state", { active: false }, first)).controls.music.value, value);
  await f.post("/leave", {}, first);
  assert.equal((await f.post("/state", { active: true }, first)).status, 401);
  assert.equal((await f.state()).controls.music.value, value);
});

test("发行目录 Vite SSR 单文件与同目录页面、字典独立启动", async (t) => {
  const outDir = path.join(dir, "bundle");
  await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: "silent",
    ssr: { noExternal: true },
    build: {
      ssr: "scripts/live/remote.mjs",
      target: "node22",
      outDir,
      emptyOutDir: false,
      minify: false,
      rollupOptions: { output: { entryFileNames: "remote.mjs", inlineDynamicImports: true } },
    },
  });
  mkdirSync(path.join(outDir, "contracts/live"), { recursive: true });
  for (const file of ["contracts/live/parameters.v1.json", "index.html"])
    copyFileSync(file === "index.html" ? "src/remote/index.html" : file, path.join(outDir, file));
  const bundle = await import(pathToFileURL(path.join(outDir, "remote.mjs")));
  const f = await fixture(t, bundle.startRemote);
  await f.pair(["music"]);
  assert.equal((await f.state()).controls.music.value, -2);
});

test("Chromium 360px 中文页面配对、调节、断线恢复、撤销，无持久凭据", async (t) => {
  const f = await fixture(t, (config) => startRemote({ ...config, loopback: { ...config.loopback, now: Date.now } }));
  const spki = new X509Certificate(readFileSync(cert)).publicKey.export({ type: "spki", format: "der" });
  const pin = createHash("sha256").update(spki).digest("base64");
  const browser = await chromium.launch({ args: [`--ignore-certificate-errors-spki-list=${pin}`] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(6000);
  const urls = [];
  page.on("request", (request) => urls.push(request.url()));
  await page.goto(f.remote.origin);
  await page.fill("#code", await f.remote.invite());
  await page.tap("#pair button");
  await page.waitForSelector("#number");
  assert.equal(await page.textContent("#number"), f.number);
  f.remote.confirm(f.number, ["music", "musicMeter", "monitor"]);
  await page.waitForSelector("#music:enabled");
  assert.equal(await page.isDisabled("#mic"), true);
  assert(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        !localStorage.length &&
        !sessionStorage.length &&
        !document.cookie,
    ),
  );
  await page.tap("#monitor");
  await page.locator("#monitor").filter({ hasText: "已静音" }).waitFor();
  f.mode = "conflict";
  await page.locator("#music").press("ArrowRight");
  await page.locator("#status").filter({ hasText: "冲突" }).waitFor();
  await page.context().setOffline(true);
  await page.waitForSelector("#desk", { state: "hidden" });
  await page.context().setOffline(false);
  await page.waitForSelector("#desk");
  f.remote.revoke();
  await page.waitForSelector("#pair");
  assert.equal(f.commands.length, 2);
  delete f.snapshot.channels;
  Object.assign(f.snapshot, { channelId: "main", params: { level: 0 } });
  await page.fill("#code", await f.remote.invite());
  await page.tap("#pair button");
  await page.waitForSelector("#number");
  f.remote.confirm(f.number, ["music", "monitor", "mic", "scene"]);
  await page.waitForSelector("#desk");
  assert.equal(await page.locator("#desk :enabled").count(), 0);
  assert.match(await page.textContent("#musicInfo"), /未提供/);
  assert(urls.every((url) => url.startsWith(f.remote.origin + "/") && !url.includes("?")));
});
