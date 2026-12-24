import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hash, localTools, read, root, runs, write, print, now } from "./io.mjs";

if (process.version !== "v22.19.0" || !process.argv.includes("--release"))
  throw Error("请使用 Node 22.19.0 和 --release");
const env = { ...localTools(), CARGO_TERM_COLOR: "never" };
const base = path.join(runs, read(path.join(runs, "latest.json")).runId, "native-builds");
fs.mkdirSync(base, { recursive: true });
const out = fs.mkdtempSync(path.join(base, "build-"));
const commands = [
  "fmt --manifest-path native/Cargo.toml --all -- --check",
  "clippy --manifest-path native/Cargo.toml --workspace --all-targets --locked -- -D warnings",
  "build --manifest-path native/Cargo.toml -p audiolens-apo --locked --release",
  "test --manifest-path native/Cargo.toml --workspace --locked --release",
  "build --manifest-path native/Cargo.toml --workspace --locked --release",
  "build --manifest-path native/dsp/Cargo.toml --target wasm32-unknown-unknown --release --locked",
  "run --manifest-path native/Cargo.toml --release --offline --locked --bin audiolens-pipe-guard -- build-addon",
];
const results = [];
for (const [i, command] of commands.entries()) {
  const startedUtc = now(),
    start = performance.now();
  const r = spawnSync("cargo", command.split(" "), { env, cwd: root, encoding: "utf8", maxBuffer: 16777216 });
  const log = [r.stdout, r.stderr, r.error?.message].filter(Boolean).join("\n");
  write(path.join(out, `${i}.log`), log);
  results.push({
    command: "cargo " + command,
    exitCode: r.status,
    startedUtc,
    endedUtc: now(),
    elapsedMonotonicMs: performance.now() - start,
    logSha256: hash(path.join(out, `${i}.log`)),
  });
  write(path.join(out, "commands.json"), results, true);
  if (r.status !== 0) {
    process.stderr.write(log.slice(-2500));
    process.exitCode = 1;
  }
}
if (!process.exitCode) {
  const outputs = {};
  for (const sub of ["release", "wasm32-unknown-unknown/release"]) {
    const dest = path.join("native/target", sub);
    for (const file of fs.readdirSync(dest).filter((f) => /\.(exe|dll|rlib|wasm|node)$/.test(f))) {
      const src = path.join(dest, file);
      // 两个目标均有 libaudiolens_live.rlib，必须按目标分开留证。
      fs.mkdirSync(path.join(out, sub), { recursive: true });
      fs.copyFileSync(src, path.join(out, sub, file), fs.constants.COPYFILE_EXCL);
      outputs[`${sub}/${file}`] = hash(src);
    }
  }
  const wasm = "wasm32-unknown-unknown/release/audiolens_live.wasm";
  if (
    !outputs[wasm] ||
    !outputs["release/libaudiolens_live.rlib"] ||
    !outputs["release/audiolens-engine.exe"] ||
    !outputs["release/audiolens.exe"] ||
    !outputs["release/audiolens-launcher.exe"] ||
    !outputs["release/audiolens-pipe-guard.node"]
  )
    throw Error("原生引擎或核心输出不完整");
  write(path.join(out, "outputs.json"), outputs);
  fs.mkdirSync("src/workers/live", { recursive: true });
  const target = path.join("src/workers/live", path.basename(wasm));
  if (process.argv.includes("--sync-wasm")) {
    fs.copyFileSync(path.join(out, wasm), target);
    write("config/live-dsp.json", `{ "sha256": "${outputs[wasm]}" }\n`, true);
  }
  if (!fs.existsSync(target) || hash(target) !== outputs[wasm] || read("config/live-dsp.json").sha256 !== outputs[wasm])
    throw Error("WASM 与源码不符，请审查后执行 --sync-wasm");
  print({ out, outputs, scope: "native-workspace + wasm" });
}
