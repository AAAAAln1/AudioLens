import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire, registerHooks } from "node:module";
import { hash, root } from "./io.mjs";

export function build(directory, log, tools) {
  const env = {
    ...tools,
    CARGO_TARGET_DIR: path.join(directory, "target"),
    CARGO_BUILD_JOBS: "1",
    CARGO_NET_OFFLINE: "true",
    RAYON_NUM_THREADS: "1",
  };
  const bin = path.join(env.RUSTUP_HOME, "toolchains/1.85.1-x86_64-pc-windows-gnu/bin");
  env.PATH = bin + path.delimiter + env.PATH;
  function exec(tool, args) {
    const result = spawnSync(path.join(bin, tool + ".exe"), args, {
      env,
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      timeout: 600000,
      maxBuffer: 16 * 1024 * 1024,
    });
    log.push({ tool, args, exitCode: result.status, stderr: result.stderr });
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error(`${tool}: ${result.stderr} ${result.stdout.slice(-1500)}`);
    return result.stdout.trim();
  }
  for (const tool of ["cargo", "rustc"]) {
    const version = exec(tool, ["--version"]);
    if (!version.startsWith(`${tool} 1.85.1 `)) throw Error(version);
    log.at(-1).version = version;
  }
  const flags = ["--release", "--locked", "--offline", "-j", "1"];
  const engine = ["--manifest-path", "native/engine/Cargo.toml"];
  exec("cargo", ["build", ...flags, "--manifest-path", "native/dsp/Cargo.toml", "--target", "wasm32-unknown-unknown"]);
  const messages = exec("cargo", ["build", ...flags, ...engine, "--lib", "--message-format=json"])
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  // 同一个 Cargo 构建返回的 rlib，避免在项目 target 中误选旧产物。
  const libs = ["audiolens_engine", "serde_json"].flatMap((name) => {
    const lib = messages
      .find((m) => m.reason === "compiler-artifact" && m.target.name === name)
      ?.filenames.find((f) => f.endsWith(".rlib"));
    if (!lib) throw Error(`缺少 ${name}`);
    return ["--extern", `${name}=${lib}`];
  });
  const addon = path.join(directory, "k_profiles.node");
  const wasm = path.join(env.CARGO_TARGET_DIR, "wasm32-unknown-unknown/release/audiolens_live.wasm");
  const links = messages.flatMap((m) => (m.linked_paths ?? []).flatMap((dir) => ["-L", dir]));
  exec("rustc", [
    "native/engine/examples/k_profiles.rs",
    "--edition=2021",
    "--crate-type=cdylib",
    "-Clto=thin",
    "-Copt-level=3",
    "-Ccodegen-units=1",
    "-L",
    `dependency=${env.CARGO_TARGET_DIR}/release/deps`,
    ...links,
    ...libs,
    "-o",
    addon,
  ]);
  return {
    native: createRequire(import.meta.url)(addon),
    module: new WebAssembly.Module(fs.readFileSync(wasm)),
    hashes: { addon: hash(addon), wasm: hash(wasm) },
  };
}

export async function production() {
  // Node 22 原生去类型，限定相对 TS 引用，避免转译服务另开进程。
  const hook = registerHooks({
    resolve(id, context, next) {
      return next(
        id.startsWith(".") && context.parentURL?.endsWith(".ts") && !path.extname(id) ? id + ".ts" : id,
        context,
      );
    },
  });
  try {
    const { Mixer } = await import("../../src/core/live/mix.ts");
    const { prepare } = await import("../../src/core/live/kernel.ts");
    const { defaults } = await import("../../src/core/live/parameters.ts");
    return { Mixer, prepare, defaults };
  } finally {
    hook.deregister();
  }
}
