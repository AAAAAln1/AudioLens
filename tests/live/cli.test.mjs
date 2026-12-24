import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { before, test } from "node:test";
import { build } from "vite";
import { localTools, root } from "../../scripts/live/io.mjs";
import { PublishedSession } from "../../scripts/live/native-bridge.mjs";
import { startIpc } from "../../scripts/live/native-ipc.mjs";

const exe = path.join(root, "native/target/release/audiolens.exe");
const env = localTools();
env.PATH = path.dirname(process.execPath) + path.delimiter + env.PATH;
const pipeName = () => `\\\\.\\pipe\\AudioLens.Test.${randomUUID()}`;
const initial = {
  state: "running",
  sessionId: "fixture",
  epoch: 7,
  revision: 0,
  sequence: 1,
  mode: "silence",
  recording: "off",
  rate: 48000,
  channelId: "main",
  inputId: null,
  outputId: "actual",
  desiredOutput: "preferred",
  routeState: "pending",
  presetRevision: 35,
  callbacks: 2,
  periodFrames: 480,
  bufferFrames: 960,
  emergency: false,
  frame: "960",
  params: { bass: 0, "input.gainDb": 0 },
};
const caps = Object.fromEntries(Object.keys(initial.params).map((id) => [id, { supported: true }]));
const report = { firstFault: "source", nextAction: "检查音源" };
const status = { active: true, snapshot: initial, diagnostics: null };

before(() => {
  const compiled = spawnSync(
    "cargo",
    ["build", "--manifest-path", "native/Cargo.toml", "-p", "audiolens-cli", "--offline", "--locked", "--release"],
    { env, cwd: root, encoding: "utf8", windowsHide: true },
  );
  assert.equal(compiled.status, 0, compiled.error?.message ?? compiled.stderr);
});

function directory(t) {
  const dir = fs.mkdtempSync(path.join(root, "native/cli/.fixture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runner(pipe, binary = exe, cwd = root) {
  return async (args, expected = 0) => {
    const child = spawn(binary, [...args, "--json", "--pipe", pipe], { cwd, env, windowsHide: true, timeout: 30000 });
    let out = "",
      err = "";
    child.stdout.setEncoding("utf8").on("data", (s) => (out += s));
    child.stderr.setEncoding("utf8").on("data", (s) => (err += s));
    const [code, signal] = await once(child, "close");
    assert.equal(code, expected, `${args.join(" ")} ${signal ?? ""} ${err} ${out}`);
    assert.equal(expected ? out : err, "");
    if (expected) return JSON.parse(err).reasonCode;
    if (args[0] === "watch")
      return out
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    return JSON.parse(out);
  };
}

function receipt(command) {
  return {
    status: "applied",
    epoch: command.epoch,
    revision: command.baseRevision + 1,
    requestId: command.requestId,
    appliedFrame: String(2n ** 53n + BigInt(command.baseRevision + 1)),
    effectiveValues: Object.fromEntries(command.args.edits.map((e) => [e.param, e.value])),
  };
}

test("真实管道服务与共享历史：负数、生效、越界不写、撤销重做及只读状态", async (t) => {
  const journal = new PublishedSession(initial);
  const commands = [];
  function submit(command) {
    if (!command) throw Error("REVISION_CONFLICT");
    commands.push(command);
    const r = receipt(command);
    journal.applied(r);
    return {
      status: "accepted",
      requestId: r.requestId,
      epoch: r.epoch,
      baseRevision: command.baseRevision,
      effectiveValues: r.effectiveValues,
    };
  }
  const engine = {
    snapshot: () => journal.snapshot(),
    subscribe: (after, send) => journal.subscribe(after, send),
    command: submit,
    undo: () => submit(journal.undoCommand("u_1")),
    redo: () => submit(journal.redoCommand("r_1")),
    capabilities: () => caps,
    devices: () => [{ id: "actual" }],
    emergency: () => {
      const s = journal.snapshot();
      const r = {
        status: "applied",
        emergency: true,
        epoch: s.epoch,
        revision: s.revision,
        appliedFrame: String(BigInt(s.frame) + 1n),
      };
      journal.mute(r);
      return r;
    },
  };
  const host = { pid: 4321, engine, stopEngine: () => ({ state: "idle", exitCode: 0 }) };
  const server = await startIpc({ pipe: pipeName(), host, diagnose: () => ({ report }) });
  t.after(() => server.close());
  const cli = runner(server.pipe);
  assert.deepEqual(await cli(["capabilities"]), caps);
  assert.deepEqual(await cli(["devices"]), [{ id: "actual" }]);
  const s = await cli(["status"]);
  assert.deepEqual(
    [
      s.epoch,
      s.revision,
      s.routeState,
      s.desiredOutput,
      s.activeOutput,
      s.presetRevision,
      s.muteReasons,
      s.diagnostics,
    ],
    [7, 0, "pending", "preferred", "actual", 35, ["SILENCE_MODE"], report],
  );
  assert.deepEqual(await cli(["route", "status"]), s);
  assert.deepEqual((await cli(["diagnose"])).report, report);
  assert.equal((await cli(["record", "status"])).state, "off");
  assert.equal(await cli(["undo"], 4), "REVISION_CONFLICT");
  const r = await cli(["param", "input.gainDb", "-3.5", "--channel", "main", "--request-id", "gain_1"]);
  assert.equal(r.appliedFrame, "9007199254740993");
  assert.equal(r.status, "applied");
  assert.equal(r.requestId, "gain_1");
  const before = journal.snapshot();
  assert.equal(before.params["input.gainDb"], -3.5);
  for (const val of ["-24.1", "25", "NaN", "inf", "0.05"])
    assert.equal(await cli(["param", "input.gainDb", val], 2), "INVALID_PARAM");
  await cli(["param", "bass", "1", "--channel", "other"], 2);
  assert.deepEqual(journal.snapshot(), before);
  assert.equal(commands.length, 1);
  assert.equal((await cli(["undo"])).effectiveValues["input.gainDb"], 0);
  assert.equal((await cli(["param", "input.gainDb"])).value, 0);
  assert.equal((await cli(["redo"])).effectiveValues["input.gainDb"], -3.5);
  const events = await cli(["watch", "--after", "1", "--count", "3"]);
  assert.deepEqual(
    events.map((e) => e.payload.requestId),
    ["gain_1", "u_1", "r_1"],
  );
  const scene = path.join(directory(t), "场景.json");
  await cli(["scene", "export", scene]);
  await cli(["scene", "export", scene], 2);
  assert.equal((await cli(["preset", "list"])).presets.length, 10);
  const patch = (await cli(["preset", "show", "pop", "strong"])).patch;
  const preset = await cli(["preset", "apply", "pop", "--strength", "strong"]);
  assert.equal(preset.effectiveValues.bass, patch.bass);
  assert.ok(preset.skippedUnsupported.length > 0);
  await cli(["scene", "apply", scene]);
  assert.deepEqual((await cli(["scene", "show"])).params, before.params);
  assert.equal((await cli(["mute"])).emergency, true);
  assert.equal((await cli(["mute", "status"])).emergency, true);
  assert.equal((await cli(["stop"])).state, "idle");
});

// 独立管道可在已写入后丢弃响应、截断传输或注入损坏回执。绝不连接默认宿主。
async function fixture(t, handle, current = () => status) {
  const pipe = pipeName();
  const requests = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => {});
    let text = "";
    socket.setEncoding("utf8").on("data", (chunk) => {
      text += chunk;
      if (!text.includes("\n")) return;
      const req = JSON.parse(text);
      assert.equal(typeof req.id, "string");
      assert.match(req.id, /^[\w-]{1,64}$/);
      requests.push(req);
      const send = (obj) => socket.write(JSON.stringify(obj) + "\n");
      const ok = (data) => send({ id: req.id, ok: true, data });
      if (req.op === "status") return ok(current());
      if (req.op === "capabilities") return ok(caps);
      handle({ req, ok, send, socket });
    });
  });
  server.listen(pipe);
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { cli: runner(pipe), requests, pipe };
}

test("路由录制不能自行批准，状态缺测保留 null，退出码与帮助", async (t) => {
  const { cli, requests } = await fixture(t, ({ req, ok }) => {
    assert.equal(req.op, "route");
    ok({ checked: true });
  });
  assert.match((await cli(["--help"])).usage, /render/);
  for (const args of [
    ["route", "set", "id"],
    ["route", "restore"],
    ...["start", "pause", "resume", "stop"].map((a) => ["record", a]),
  ]) {
    assert.equal(await cli([...args, "--confirm-local", "--retries", "3"], 3), "APPROVAL_REQUIRED");
  }
  assert.equal(await cli(["mute", "off"], 3), "PERMISSION_DENIED");
  for (const args of [
    ["stop", "extra"],
    ["status", "--unknown"],
    ["watch", "--count", "0"],
    ["param", "bad", "3"],
  ])
    await cli(args, 2);
  assert.equal(requests.length, 0);
  assert.deepEqual(await cli(["status"]), status);
  assert.equal((await cli(["route", "check"])).checked, true);
  assert.equal(await runner(pipeName())(["status"], 5), "DEVICE_LOST");
});

test("丢失首次响应后原样重放，冲突不重试，版本化历史和停止只发一次", async (t) => {
  let applied;
  const { cli, requests } = await fixture(t, ({ req, ok, socket, send }) => {
    if (req.op !== "command") return socket.destroy();
    if (req.command.requestId === "conflict")
      return send({ id: req.id, ok: false, error: { code: "REVISION_CONFLICT" } });
    if (!applied) {
      applied = receipt(req.command);
      return socket.destroy();
    }
    ok(applied);
  });
  const flags = ["--retries", "2"];
  assert.equal((await cli(["param", "bass", "-2", ...flags])).revision, 1);
  const writes = requests.filter((r) => r.op === "command");
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0].command, writes[1].command);
  assert.equal(await cli(["param", "bass", "2", "--request-id", "conflict", ...flags], 4), "REVISION_CONFLICT");
  assert.equal(requests.filter((r) => r.op === "command").length, 3);
  assert.equal(requests.at(-1).op, "status");
  for (const op of ["undo", "redo", "stop", "mute"]) {
    await cli([op, ...flags], 5);
    const calls = requests.filter((r) => r.op === (op === "mute" ? "emergency" : op));
    assert.equal(calls.length, 1);
    if (["undo", "redo"].includes(op))
      assert.deepEqual([calls[0].sessionId, calls[0].epoch, calls[0].baseRevision], ["fixture", 7, 0]);
  }
});

test("同一版本的两个客户端并发只提交一次，冲突方刷新快照", async (t) => {
  const pending = [];
  let revision = 0;
  const { pipe, requests } = await fixture(
    t,
    ({ req, ok, send }) => {
      assert.equal(req.op, "command");
      pending.push({ req, ok, send });
      if (pending.length === 2) {
        for (const item of pending) {
          if (item.req.command.baseRevision === revision) {
            revision++;
            item.ok(receipt(item.req.command));
          } else item.send({ id: item.req.id, ok: false, error: { code: "REVISION_CONFLICT" } });
        }
      }
    },
    () => ({ ...status, snapshot: { ...initial, revision } }),
  );
  const calls = ["-2", "1"].map(async (value) => {
    const proc = spawn(exe, ["param", "bass", value, "--json", "--pipe", pipe], {
      env,
      cwd: root,
      windowsHide: true,
      timeout: 10000,
    });
    let err = "";
    proc.stderr.setEncoding("utf8").on("data", (s) => (err += s));
    const [code] = await once(proc, "close");
    if (code === 4) assert.match(JSON.parse(err).message, /revision=1/);
    return code;
  });
  assert.deepEqual((await Promise.all(calls)).sort(), [0, 4]);
  assert.equal(revision, 1);
  assert.equal(requests.filter((r) => r.op === "status").length, 3);
});

test("watch 断线只重订阅，按最后已交付序号续传并去重", async (t) => {
  const { cli, requests } = await fixture(t, ({ req, ok, send, socket }) => {
    assert.equal(req.op, "watch");
    ok({ protocol: 1, after: req.after });
    const event = { kind: "applied", epoch: 7, revision: 1, frame: "9007199254740993", sequence: 2, payload: {} };
    send({ event });
    if (req.after === 1) return socket.end();
    send({ event: { ...event, sequence: 3, revision: 2, frame: "9007199254740994" } });
  });
  const events = await cli(["watch", "--after", "1", "--count", "2", "--retries", "1"]);
  assert.deepEqual(
    events.map((e) => e.sequence),
    [2, 3],
  );
  assert.deepEqual(
    requests.map((r) => r.after),
    [1, 2],
  );
});

test("拒绝伪生效、错误帧与不匹配参数，未确认和事件不足超时", async (t) => {
  const changes = [
    { requestId: "foreign" },
    { revision: 2 },
    { epoch: 8 },
    { appliedFrame: 12 },
    { effectiveValues: { bass: 1 } },
    { status: "accepted", baseRevision: 0 },
  ];
  const { cli, requests } = await fixture(t, ({ req, ok, send }) => {
    if (req.op === "command") return ok({ ...receipt(req.command), ...changes.shift() });
    if (req.op === "emergency") return ok({ status: "accepted" });
    if (req.op === "stop") return ok({ state: "idle", exitCode: 1 });
    if (req.op === "watch") {
      ok({ protocol: 1, after: req.after });
      if (req.after === 1)
        send({
          event: {
            sequence: 2,
            frame: "2000",
            kind: "applied",
            revision: 1,
            epoch: 7,
            payload: { requestId: "other" },
          },
        });
    }
  });
  const args = ["param", "bass", "-1", "--timeout-ms", "250", "--retries", "1"];
  while (changes.length > 1) assert.equal(await cli(args, 1), "INCOMPLETE_SESSION");
  assert.equal(await cli(args, 6), "TIMEOUT");
  assert.equal(requests.filter((r) => r.op === "command").length, 6);
  await cli(["mute"], 1);
  await cli(["stop"], 1);
  await cli(["watch", "--count", "2", "--timeout-ms", "200"], 6);
  await cli(["devices", "--timeout-ms", "150"], 6);
});

test("独立 Studio 进程渲染与导出合成 WAV，核对帧数、位深和参数，拒绝覆盖", async (t) => {
  const dir = directory(t);
  const input = path.join(dir, "合成 输入.wav");
  const wav = Buffer.alloc(44 + 96000);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(96000, 40);
  for (let i = 0; i < 48000; i++) wav.writeInt16LE(Math.round(4000 * Math.sin((2 * Math.PI * i) / 48)), 44 + 2 * i);
  fs.writeFileSync(input, wav);
  const cli = runner(pipeName());
  for (const [mode, depth] of [
    ["render", 24],
    ["export", 32],
  ]) {
    const output = path.join(dir, `${mode}.wav`),
      sidecar = output + ".json";
    const args = [
      mode,
      input,
      output,
      "--bit-depth",
      String(depth),
      "--params-out",
      sidecar,
      "--preset",
      "general-enhance",
      "--strength",
      "light",
      "--param",
      "output.dither=none",
      "--param",
      `output.bitDepth=${depth}`,
      "--timeout-ms",
      "20000",
    ];
    const result = await cli(args);
    assert.equal(result.engine, "studio-product-chain");
    assert.equal(result.mode, mode);
    const data = fs.readFileSync(output);
    assert.equal(data.readUInt16LE(34), depth);
    assert.equal(data.readUInt32LE(40) / data.readUInt16LE(32), 48000);
    assert.ok(data.subarray(44).some((v) => v !== 0));
    const params = JSON.parse(fs.readFileSync(sidecar, "utf8"));
    assert.equal(params.strength, "light");
    assert.equal(params.params["output.dither"], "none");
    if (mode === "render") {
      assert.equal(await cli(args, 4), "REVISION_CONFLICT");
      assert.deepEqual(fs.readFileSync(output), data);
    }
  }
  assert.deepEqual(fs.readFileSync(input), wav);
  await cli(["export", input, path.join(dir, "timeout.wav"), "--timeout-ms", "1"], 6);
  const bundle = directory(t);
  const binary = path.join(bundle, "audiolens.exe");
  fs.copyFileSync(exe, binary);
  fs.copyFileSync(process.execPath, path.join(bundle, "node.exe"));
  await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: "warn",
    ssr: { noExternal: true },
    build: {
      ssr: path.join(root, "scripts/live/offline-render.mjs"),
      target: "node22",
      outDir: bundle,
      emptyOutDir: false,
      minify: false,
      rollupOptions: { output: { entryFileNames: "offline-render.mjs", inlineDynamicImports: true } },
    },
  });
  const portable = runner(pipeName(), binary, dir);
  const result = await portable(["render", path.basename(input), "portable.wav", "--bit-depth", "16"]);
  assert.equal(result.engine, "studio-product-chain");
  const data = fs.readFileSync(path.join(dir, "portable.wav"));
  assert.equal(data.readUInt16LE(34), 16);
  assert.equal(data.readUInt32LE(40) / data.readUInt16LE(32), 48000);
});
