import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

// 仅用于缺少 x64 as / windres 的构建机。来自 MSYS2 mingw64.db，工具不随程序发布。
const packages = [
  ["binutils-2.47-5", "a5e6de675bcd9d47bdb94f555ab6af9589a4c7dc813ab053c1c9c71f4aa03406"],
  ["gettext-runtime-1.0-1", "be68d7f260633284b910c588c6d82ee304a81c8817a686d2cd9df83f872c27af"],
  ["libiconv-1.19.1-1", "50e915aa36fdbe6c84acc8954e939275609ba051cdb4eeeff3884453c28efde0"],
  ["libwinpthread-14.0.0.r777.g38da246f8-2", "d91352e827624a80a91a11bc164453156ff51ef5628098c33ddb4d5316134d07"],
  ["zlib-1.4-3", "5b9d8501886814d21a621635c28855737218c21dac97701a71b66e4ae8cd5e7e"],
  ["zstd-1.6.0-1", "a923bc374cafd840cc05d7a35cafe84b3a8623469afe47c847ebc77509f82d7d"],
];
const cwd = join(import.meta.dirname, "target");
mkdirSync(cwd, { recursive: true });
const run = promisify(execFile);
async function install() {
  while (packages.length) {
    const [name, hash] = packages.shift();
    const file = `mingw-w64-x86_64-${name}-any.pkg.tar.zst`;
    const valid = () =>
      existsSync(join(cwd, file)) &&
      createHash("sha256")
        .update(readFileSync(join(cwd, file)))
        .digest("hex") === hash;
    if (!valid()) {
      await run(
        "curl.exe",
        [
          "-fsSL",
          "--max-time",
          "120",
          "--retry",
          "2",
          "-o",
          file,
          `https://mirrors.tuna.tsinghua.edu.cn/msys2/mingw/mingw64/${file}`,
        ],
        { cwd },
      );
    }
    if (!valid()) throw Error(`SHA-256 校验失败 ${file}`);
    await run("tar.exe", ["-xf", file, "mingw64/bin"], { cwd });
    process.stdout.write(name + "\n");
  }
}
await Promise.all([install(), install(), install()]);
