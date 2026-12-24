import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { localTools, root, sha } from "./io.mjs";
import { findLatestRun } from "./candidate.mjs";

const WORKSPACE = path.join(root, "native", "Cargo.toml");
const THRESHOLDS = Object.freeze({ line: 0.95, branch: 0.9 });

export function parseCoverageExport(payload, sourceRoot = path.join(root, "native")) {
  const data = typeof payload === "string" ? JSON.parse(payload) : payload;
  const normalizedRoot = path.resolve(sourceRoot);
  const files = data?.data?.flatMap((entry) => entry.files ?? []) ?? [];
  return files
    .map((file) => {
      const filePath = path.resolve(file.filename);
      const summary = file.summary ?? {};
      return {
        file: filePath,
        inScope:
          (filePath === normalizedRoot || filePath.startsWith(`${normalizedRoot}${path.sep}`)) &&
          !isExcludedSource(filePath, normalizedRoot),
        lines: coverageTotals(summary.lines),
        branches: coverageTotals(summary.branches),
      };
    })
    .filter((file) => file.inScope);
}

function isExcludedSource(filePath, sourceRoot) {
  const relative = path.relative(sourceRoot, filePath);
  return relative.split(path.sep).some((segment) => /^(target|tests?|examples?|fixtures?)$/i.test(segment));
}

function coverageTotals(summary) {
  if (!summary || !Number.isFinite(summary.count) || !Number.isFinite(summary.covered)) return null;
  return { count: summary.count, covered: summary.covered };
}

export function aggregateCoverage(fileResults) {
  const byFile = new Map();
  for (const result of fileResults) {
    const current = byFile.get(result.file) ?? { file: result.file, lines: null, branches: null };
    current.lines = mergeTotals(current.lines, result.lines);
    current.branches = mergeTotals(current.branches, result.branches);
    byFile.set(result.file, current);
  }
  const files = [...byFile.values()].sort((a, b) => a.file.localeCompare(b.file));
  return {
    files,
    lines: sumTotals(files.map((file) => file.lines)),
    branches: sumTotals(files.map((file) => file.branches)),
  };
}

function mergeTotals(left, right) {
  if (!right) return left;
  if (!left) return { ...right };
  return { count: left.count + right.count, covered: left.covered + right.covered };
}

function sumTotals(totals) {
  const present = totals.filter(Boolean);
  if (!present.length) return null;
  return present.reduce((sum, total) => ({ count: sum.count + total.count, covered: sum.covered + total.covered }), {
    count: 0,
    covered: 0,
  });
}

function ratio(total) {
  return total && total.count > 0 ? total.covered / total.count : null;
}

export function makeReport({ runId, commands, packages, binaries, coverage, toolVersions }) {
  const lineRatio = ratio(coverage.lines);
  const branchRatio = ratio(coverage.branches);
  const blockedReasons = [];
  if (!coverage.lines?.count) blockedReasons.push("llvm-cov 未返回行覆盖摘要");
  if (!coverage.branches?.count) blockedReasons.push("llvm-cov 未返回分支覆盖摘要");
  const status = blockedReasons.length
    ? "BLOCKED"
    : lineRatio >= THRESHOLDS.line && branchRatio >= THRESHOLDS.branch
      ? "PASS"
      : "FAIL";
  return {
    runId,
    status,
    scope: {
      workspace: "native/Cargo.toml",
      packages,
      binaries,
      testMode: "cargo test --workspace --locked --tests --no-fail-fast -j 3 -- --test-threads=1",
      audioInput: "未打开，未启动引擎、桌面程序或 WASAPI 采集",
    },
    thresholds: THRESHOLDS,
    totals: {
      lines: coverage.lines ? { ...coverage.lines, ratio: lineRatio } : null,
      branches: coverage.branches ? { ...coverage.branches, ratio: branchRatio } : null,
    },
    measuredFiles: coverage.files.map((file) => ({
      file: path.relative(root, file.file).replaceAll("\\", "/"),
      lines: file.lines,
      branches: file.branches,
    })),
    instrumentedFiles: coverage.files.map((file) => path.relative(root, file.file).replaceAll("\\", "/")),
    commands,
    toolVersions,
    blockedReasons,
    limitation: "范围仅含 native workspace 测试二进制可映射到的 Rust 源文件，不代表全项目 Rust 或音频硬件覆盖率。",
  };
}

function commandResult(command, args, env, cwd, logFile) {
  const started = new Date().toISOString();
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  fs.writeFileSync(logFile, output, "utf8");
  return {
    command: [command, ...args],
    startedUtc: started,
    endedUtc: new Date().toISOString(),
    exitCode: result.status,
    outputFile: path.relative(root, logFile).replaceAll("\\", "/"),
    outputSha256: sha(output),
    error: result.error?.message ?? null,
  };
}

function toolPath(name) {
  const toolchain = process.env.RUSTUP_TOOLCHAIN ?? "1.85.1-x86_64-pc-windows-gnu";
  const rustupHome = process.env.RUSTUP_HOME ?? path.join(root, "artifacts", "live-tools", "rustup");
  return path.join(
    rustupHome,
    "toolchains",
    toolchain,
    "lib",
    "rustlib",
    "x86_64-pc-windows-gnu",
    "bin",
    `${name}.exe`,
  );
}

function findTestBinaries(targetDir) {
  const deps = path.join(targetDir, "debug", "deps");
  if (!fs.existsSync(deps)) return [];
  return fs
    .readdirSync(deps)
    .filter((file) => file.endsWith(".exe") && !file.includes("build_script"))
    .map((file) => path.join(deps, file));
}

function rustSourceInventory() {
  const native = path.join(root, "native");
  const result = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "target" || entry.name === "tests" || entry.name === "examples" || entry.name === "fixtures")
        continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith(".rs")) result.push(path.resolve(file));
    }
  };
  visit(native);
  return result.sort();
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function evidenceDirectory(reviewRoot = path.join(findLatestRun().directory, "review")) {
  const id = `rust-coverage-${new Date().toISOString().replace(/[-:.TZ]/g, "")}-${process.pid}`;
  const directory = path.join(reviewRoot, id);
  fs.mkdirSync(reviewRoot, { recursive: true });
  fs.mkdirSync(directory, { recursive: false });
  return directory;
}

export function collectRustCoverage({ evidenceDir = evidenceDirectory() } = {}) {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const targetDir = path.join(evidenceDir, "cargo-target");
  const profileDir = path.join(evidenceDir, "profiles");
  const env = {
    ...localTools(),
    CARGO_NET_OFFLINE: "true",
    CARGO_TARGET_DIR: targetDir,
    LLVM_PROFILE_FILE: path.join(profileDir, "%p-%m.profraw"),
    RUSTFLAGS: `${process.env.RUSTFLAGS ?? ""} -C instrument-coverage`.trim(),
  };
  fs.mkdirSync(profileDir, { recursive: true });
  const commands = [];
  const toolVersions = {
    rustc: spawnSync("rustc", ["-Vv"], { cwd: root, env, encoding: "utf8" }).stdout?.trim() ?? null,
    cargo: spawnSync("cargo", ["-V"], { cwd: root, env, encoding: "utf8" }).stdout?.trim() ?? null,
    llvmProfdata: toolPath("llvm-profdata"),
    llvmCov: toolPath("llvm-cov"),
  };
  const cargo = commandResult(
    "cargo",
    [
      "test",
      "--manifest-path",
      WORKSPACE,
      "--workspace",
      "--locked",
      "--tests",
      "--no-fail-fast",
      "-j",
      "3",
      "--",
      "--test-threads=1",
    ],
    env,
    root,
    path.join(evidenceDir, "cargo-test.log"),
  );
  commands.push(cargo);
  if (cargo.exitCode !== 0) {
    const report = makeReport({
      runId: findLatestRun().runId,
      commands,
      packages: [],
      binaries: [],
      coverage: { files: [], lines: null, branches: null },
      toolVersions,
    });
    report.status = "BLOCKED";
    report.blockedReasons = ["cargo workspace 单测失败，未生成可用覆盖率", ...(cargo.error ? [cargo.error] : [])];
    if (fs.readFileSync(path.join(evidenceDir, "cargo-test.log"), "utf8").includes("profiler_builtins"))
      report.blockedReasons = ["锁定工具链未提供 profiler_builtins，插桩编译失败，未采集覆盖率"];
    report.rawFailure = cargo.outputFile;
    report.sourceInventory = {
      candidateRustFiles: rustSourceInventory().map((file) => path.relative(root, file).replaceAll("\\", "/")),
      unmappedRustFiles: rustSourceInventory().map((file) => path.relative(root, file).replaceAll("\\", "/")),
      excludedPathRule: "native 下的 target、tests、examples、fixtures 目录不计入覆盖率",
    };
    writeJson(path.join(evidenceDir, "report.json"), report);
    return report;
  }

  const profraw = fs
    .readdirSync(profileDir)
    .filter((file) => file.endsWith(".profraw"))
    .map((file) => path.join(profileDir, file));
  const profdata = path.join(evidenceDir, "merged.profdata");
  const merge = commandResult(
    toolPath("llvm-profdata"),
    ["merge", "-sparse", ...profraw, "-o", profdata],
    env,
    root,
    path.join(evidenceDir, "llvm-profdata.log"),
  );
  commands.push(merge);
  if (merge.exitCode !== 0 || !fs.existsSync(profdata)) throw Error(`llvm-profdata 合并失败，证据目录 ${evidenceDir}`);

  const binaries = findTestBinaries(targetDir);
  const exportFile = path.join(evidenceDir, "llvm-cov-export.json");
  const exportLog = path.join(evidenceDir, "llvm-cov-export.log");
  const exportArgs = [
    "export",
    "-format=text",
    "-instr-profile",
    profdata,
    ...binaries.flatMap((binary) => ["-object", binary]),
  ];
  const exportResult = commandResult(toolPath("llvm-cov"), exportArgs, env, root, exportLog);
  commands.push(exportResult);
  let exported = [];
  if (exportResult.exitCode === 0) {
    const log = fs.readFileSync(exportLog, "utf8");
    try {
      const jsonStart = log.indexOf("{");
      const jsonEnd = log.lastIndexOf("}");
      const parsed = JSON.parse(log.slice(jsonStart, jsonEnd + 1));
      writeJson(exportFile, parsed);
      exported = parseCoverageExport(parsed);
    } catch {
      // 保留原始 llvm-cov 输出，汇总会按缺少有效 JSON 处理。
    }
  }
  const coverage = aggregateCoverage(exported);
  const instrumented = new Set(coverage.files.map((file) => path.resolve(file.file)));
  const unmappedRustFiles = rustSourceInventory()
    .filter((file) => !instrumented.has(file))
    .map((file) => path.relative(root, file).replaceAll("\\", "/"));
  const report = makeReport({
    runId: findLatestRun().runId,
    commands,
    packages: ["audiolens-live", "audiolens-engine", "audiolens-cli"],
    binaries: binaries.map((file) => path.relative(root, file).replaceAll("\\", "/")),
    coverage,
    toolVersions: { ...toolVersions, node: process.version, platform: `${os.platform()}-${os.arch()}` },
  });
  report.sourceInventory = {
    candidateRustFiles: rustSourceInventory().map((file) => path.relative(root, file).replaceAll("\\", "/")),
    unmappedRustFiles,
    excludedPathRule: "native 下的 target、tests、examples、fixtures 目录不计入覆盖率",
  };
  if (unmappedRustFiles.length) {
    report.blockedReasons.push(`未映射的 Rust 文件 ${unmappedRustFiles.length} 项`);
    if (report.status === "PASS") report.status = "BLOCKED";
  }
  writeJson(path.join(evidenceDir, "report.json"), report);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const evidenceDir = evidenceDirectory();
    const report = collectRustCoverage({ evidenceDir });
    process.stdout.write(
      `${JSON.stringify({ evidenceDir, status: report.status, totals: report.totals, reasons: report.blockedReasons }, null, 2)}\n`,
    );
    process.exitCode = report.status === "PASS" ? 0 : report.status === "BLOCKED" ? 2 : 1;
  } catch (error) {
    process.stderr.write(`${error.stack ?? error}\n`);
    process.exitCode = 2;
  }
}
