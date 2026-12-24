/**
 * 将已构建产物整理为 package.mjs 期望的 release-inputs 目录。
 * 开发包单独写入 review，保留已有发行输入和历史构建。
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { build } from "vite";
import { hash, now, print, read, root, safe, sha, sourceFiles, write } from "./io.mjs";
import { findLatestRun, listFiles, runReleaseBuild } from "./candidate.mjs";
import { collectLicenses } from "./license-inventory.mjs";
import { localGuide, localLauncher } from "./package-docs.mjs";
import { isDeepStrictEqual } from "node:util";

const { values } = parseArgs({
  options: { development: { type: "boolean" }, work: { type: "string" } },
});
if (process.version !== "v22.19.0") throw Error("请使用 Node 22.19.0");

const run = findLatestRun();
if (run.manifest.candidateId) throw Error("候选已冻结，不可更换输入");
const attempt = fs.mkdtempSync(path.join(run.directory, "review/assembly-"));
const output = values.development ? path.join(attempt, "development") : path.join(root, "release-inputs");
// 开发目录已通过 mkdtemp 独占。Windows 可能在扫描新 EXE 时锁住目录，最后写入清单作为提交点。
const stage = values.development ? output : path.join(attempt, "pending");
const sources = sourceFiles(),
  sourceHash = sha(JSON.stringify(sources));
const missing = [];
const produced = {};
write(path.join(attempt, "START.json"), {
  runId: run.runId,
  sourceHash,
  startedUtc: now(),
  development: !!values.development,
});

function verifiedDist() {
  let work;
  if (values.work) {
    if (!/^work-[A-Za-z0-9]+$/.test(values.work)) throw Error("请指定当前运行的隔离构建名 work-…");
    work = safe(root, `artifacts/live-sandboxes/${run.runId}/${values.work}`);
  } else {
    const result = runReleaseBuild(path.join(attempt, "build.json"));
    write(path.join(attempt, "build-result.json"), result);
    if (result.exitCode !== 0) throw Error("隔离产品构建失败");
    work = result.dest;
  }
  const runBuild = read(safe(work, "commands.json"));
  const build = runBuild.results.find((result) => result.task === "build:product");
  const inventory = safe(work, "dist-product.json");
  if (runBuild.sourceHash !== sourceHash || build?.exitCode !== 0 || build.inventoryHash !== hash(inventory))
    throw Error("缺失当前源码的产品构建回执，请重新隔离构建");
  const dist = safe(work, "AudioLens/dist-product");
  const files = listFiles(dist);
  if (
    !files.some((f) => /^assets\/NativeConsole-[\w-]+\.js$/.test(f.path)) ||
    !isDeepStrictEqual(files, read(inventory))
  )
    throw Error("网页缺少原生控制入口或构建后发生变化");
  produced.web = build.inventoryHash;
  return dist;
}

function need(relative, label = relative) {
  const source = path.join(root, relative);
  if (!fs.existsSync(source) || !fs.lstatSync(source).isFile() || fs.statSync(source).size === 0) {
    missing.push(label);
    return null;
  }
  return source;
}

function copy(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  if (hash(source) !== hash(destination)) throw Error("复制后文件散列不符 " + path.basename(source));
}

function copyTree(source, destination) {
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    if (entry.isSymbolicLink()) throw Error(`发行输入不能含链接 ${from}`);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) copy(from, to);
  }
}

function text(destination, content) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, content);
}

async function bundle(entry, outDir, fileName) {
  await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    mode: "production",
    logLevel: "warn",
    // 打包目录不携带可选原生扩展。若 Vite 用空替身内联 ws 的 bufferutil，try/catch 不会走纯 JS 回退，
    // WebSocket 收到遮罩帧时会调用不存在的 unmask 导致宿主崩溃。显式关闭原生扩展分支。
    define: {
      "process.env.WS_NO_BUFFER_UTIL": '"1"',
      "process.env.WS_NO_UTF_8_VALIDATE": '"1"',
    },
    ssr: { noExternal: true },
    build: {
      ssr: entry,
      target: "node22",
      outDir,
      emptyOutDir: false,
      minify: false,
      rollupOptions: { output: { entryFileNames: fileName, inlineDynamicImports: true } },
    },
  });
  const target = path.join(outDir, fileName);
  if (!fs.existsSync(target)) throw Error(`离线 bundle 未生成 ${target}`);
  if (/__viteOptionalPeerDep_(?:bufferutil|utf8Validate)/.test(fs.readFileSync(target, "utf8")))
    throw Error(`离线 bundle 仍内联 ws 可选原生依赖替身 ${fileName}`);
  return target;
}

try {
  if (fs.existsSync(output)) throw Error("保留现有输入，拒绝覆盖。使用 --development 生成独立开发包");
  fs.mkdirSync(stage);
  const nodeExe = process.execPath;
  const nodeLicense = path.join(path.dirname(nodeExe), "LICENSE");
  const engine = need("native/target/release/audiolens-engine.exe");
  const launcher = need("native/target/release/audiolens-launcher.exe");
  const guard = need("native/target/release/audiolens-pipe-guard.node");
  const dist = verifiedDist();
  const cli = need("native/target/release/audiolens.exe", "native/target/release/audiolens.exe（先构建 CLI）");
  const offline = need("scripts/live/offline-render.mjs", "scripts/live/offline-render.mjs（离线渲染助手）");
  const remotePage = need("src/remote/index.html", "src/remote/index.html（遥控页面）");
  const remoteHost = need("scripts/live/remote.mjs");
  const loader = need("native/desktop/target/release/WebView2Loader.dll");
  const desktop = need(
    "native/desktop/target/release/audiolens-desktop.exe",
    "windows-desktop/audiolens-desktop.exe（Tauri 2 构建）",
  );

  // N：本地网页 + 独立引擎 + 当前用户命名管道控制面。
  const local = path.join(stage, "windows-local");
  fs.mkdirSync(local, { recursive: true });
  copyTree(dist, local);
  if (launcher) copy(launcher, path.join(local, "AudioLens.exe"));
  if (guard) copy(guard, path.join(local, "audiolens-pipe-guard.node"));
  if (engine) copy(engine, path.join(local, "audiolens-engine.exe"));
  copy(nodeExe, path.join(local, "node.exe"));
  if (fs.existsSync(nodeLicense)) copy(nodeLicense, path.join(local, "licenses/Node.txt"));
  const parameterContract = path.join(root, "contracts/live/parameters.v1.json");
  if (fs.existsSync(parameterContract)) copy(parameterContract, path.join(local, "contracts/live/parameters.v1.json"));
  const serverEntry = path.join(root, "scripts/live/native-host.mjs");
  if (fs.existsSync(serverEntry)) {
    const bundled = await bundle(serverEntry, local, "native-host.mjs");
    produced.localServer = hash(bundled);
  }
  text(path.join(local, "启动AudioLensLive.bat"), localLauncher().replace(/\r?\n/g, "\r\n"));
  text(path.join(local, "使用说明.txt"), localGuide());
  copyTree(path.join(root, "docs/live"), path.join(local, "docs/live"));

  // C：CLI 与离线渲染助手（Studio 引擎独立进程，不打断 Live）。
  const cliDir = path.join(stage, "cli");
  fs.mkdirSync(cliDir, { recursive: true });
  if (cli) copy(cli, path.join(cliDir, "audiolens.exe"));
  copy(nodeExe, path.join(cliDir, "node.exe"));
  if (offline) {
    const bundled = await bundle(offline, cliDir, "offline-render.mjs");
    produced.offlineHelper = hash(bundled);
  }
  text(
    path.join(cliDir, "README.txt"),
    "\ufeffAudioLens CLI\r\n\r\n用法：audiolens.exe --help 或 audiolens.exe status --json\r\n本机控制管道默认 \\\\.\\pipe\\AudioLens.Live.Ipc.v1；需先在本机显式启动并授权原生会话。\r\n离线 render/export 会在独立进程调用原 Studio 引擎；离线助手为同目录 offline-render.mjs，需要同目录 node.exe。\r\n",
  );

  // R：移动端遥控静态页面；服务端 scripts/live/remote.mjs 默认关闭，需可信证书显式启动。
  if (remotePage) {
    fs.mkdirSync(path.join(stage, "remote"), { recursive: true });
    copy(remotePage, path.join(stage, "remote/index.html"));
    copy(parameterContract, path.join(stage, "remote/contracts/live/parameters.v1.json"));
    if (remoteHost) produced.remote = hash(await bundle(remoteHost, path.join(stage, "remote"), "remote.mjs"));
  }

  // D：GNU 构建还依赖同目录加载器，不能只交付 EXE。
  fs.mkdirSync(path.join(stage, "windows-desktop"), { recursive: true });
  if (desktop) copy(desktop, path.join(stage, "windows-desktop/audiolens-desktop.exe"));
  if (loader) copy(loader, path.join(stage, "windows-desktop/WebView2Loader.dll"));

  // 许可与发行说明。
  const licenses = path.join(stage, "licenses");
  fs.mkdirSync(licenses, { recursive: true });
  const licenseReview = collectLicenses(licenses);
  for (const [from, name] of [
    ["LICENSE", "AudioLens.txt"],
    ["THIRD_PARTY_NOTICES.md", "THIRD_PARTY_NOTICES.md"],
  ]) {
    const source = path.join(root, from);
    if (fs.existsSync(source)) copy(source, path.join(licenses, name));
  }
  if (fs.existsSync(nodeLicense)) copy(nodeLicense, path.join(licenses, "Node.txt"));
  const vueLicense = path.join(root, "node_modules/vue/LICENSE");
  if (fs.existsSync(vueLicense)) copy(vueLicense, path.join(licenses, "Vue.txt"));
  copy(path.join(root, "node_modules/ws/LICENSE"), path.join(licenses, "ws.txt"));
  copyTree(path.join(dist, "licenses"), path.join(licenses, "web"));

  for (const doc of ["README.zh-CN.md", "ROLLBACK.md"]) {
    const template = path.join(root, "release-templates", doc);
    if (fs.existsSync(template)) copy(template, path.join(stage, doc));
    else missing.push(doc);
  }
  if (values.development) {
    copyTree(dist, path.join(stage, "web-preview"));
    write(path.join(stage, "WEB_PREVIEW.json"), {
      schema: "audiolens-live-web-preview.v1",
      status: "UNVERIFIED",
      candidateId: null,
      sourceHash,
      runId: run.runId,
      functions: "UNVERIFIED",
      performance: "UNVERIFIED",
      files: listFiles(path.join(stage, "web-preview")),
    });
  }
  if (sha(JSON.stringify(sourceFiles())) !== sourceHash) throw Error("组装期间源码改变，请重新执行");
  {
    const buildInputs = {
      schema: "audiolens-live-build-inputs.v1",
      status: "UNVERIFIED",
      candidateId: null,
      sourceHash,
      runId: run.runId,
      licensing: { review: licenseReview.review, ...licenseReview.summary },
      nativeInputs: Object.fromEntries(
        sources.filter(([name]) => name.endsWith("Cargo.lock") || name.endsWith("rust-toolchain.toml")),
      ),
      desktopHash: desktop && hash(desktop),
      loaderHash: loader && hash(loader),
      launcherHash: launcher && hash(launcher),
      guardHash: guard && hash(guard),
      engineHash: engine ? hash(engine) : null,
      cliHash: cli ? hash(cli) : null,
      artifacts: produced,
      missing: [...missing],
    };
    write(path.join(stage, "build-inputs.json"), buildInputs);
  }
  if (missing.length) throw Error(`发行输入不完整 ${missing.join("、")}`);
  const entries = listFiles(stage);
  if (values.development) {
    const sums = Object.fromEntries(entries.map((f) => [f.path, f.sha256]));
    write(path.join(stage, "checksums.json"), sums);
    if (
      !isDeepStrictEqual(sums, read(path.join(stage, "checksums.json"))) ||
      entries.some((f) => hash(safe(stage, f.path)) !== f.sha256)
    )
      throw Error("开发包回读失败");
  } else {
    // 只新建空目录。正式输入缺少最后写入的 build-inputs.json 时，打包器会拒绝。
    fs.mkdirSync(output);
    const last = "build-inputs.json";
    for (const { path: relative } of entries)
      if (relative !== last) copy(safe(stage, relative), safe(output, relative));
    copy(safe(stage, last), safe(output, last));
  }
  const result = {
    status: "UNVERIFIED",
    candidateId: null,
    directory: output,
    missing,
    produced,
    readme: "来源清单见 build-inputs.json；正式打包仍由 live:package --release 统一计算候选与校验和。",
  };
  write(path.join(attempt, "result.json"), {
    ...result,
    directory: path.relative(root, output).replaceAll("\\", "/"),
    endedUtc: now(),
    sourceHash,
    checksumsHash: values.development ? hash(path.join(output, "checksums.json")) : undefined,
  });
  print(result);
} catch (error) {
  write(path.join(attempt, "FAILED.json"), {
    status: "BLOCKED",
    sourceHash,
    reason: error.message,
    missing,
    endedUtc: now(),
  });
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
