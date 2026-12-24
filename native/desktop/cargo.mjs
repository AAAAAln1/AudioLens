import { spawnSync } from "node:child_process";
import { mkdirSync, openSync, closeSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { localTools } from "../../scripts/live/io.mjs";

const cwd = import.meta.dirname;
const target = join(cwd, "target");
const env = { ...localTools(), CARGO_TARGET_DIR: target };
const gnu = join(
  env.RUSTUP_HOME,
  "toolchains",
  env.RUSTUP_TOOLCHAIN,
  "lib/rustlib/x86_64-pc-windows-gnu/bin/self-contained",
);
env.PATH = `${join(target, "mingw64/bin")};${gnu};${env.PATH}`;
env.CARGO_TERM_COLOR = "never";
mkdirSync(target, { recursive: true });
const dir = mkdtempSync(join(target, `${Date.now()}-`));
const file = join(dir, "output.log");
const fd = openSync(file, "wx");
const args = process.argv.slice(2);
const startedUtc = new Date().toISOString();
process.stdout.write(file + "\n");
const result = spawnSync("cargo", args, { cwd, env, stdio: ["ignore", fd, fd] });
closeSync(fd);
writeFileSync(
  join(dir, "command.json"),
  JSON.stringify({
    args,
    startedUtc,
    endedUtc: new Date().toISOString(),
    exitCode: result.status,
    error: result.error?.message,
  }),
);
process.stdout.write(readFileSync(file, "utf8").slice(-3500) + "\n");
process.exitCode = result.status ?? 1;
