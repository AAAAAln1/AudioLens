import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { hash, localTools, read, root, safe, sha, write } from "./io.mjs";

const target = "x86_64-pc-windows-gnu";
const registry = "registry+https://github.com/rust-lang/crates.io-index";
const loader = "WebView2Loader.dll";
const licenseName =
  /^(?:licen[cs]es?|unlicense|copying|copyright|notice[s]?|third[-_ ]?party[-_ ]?notices?(?:text)?|patents)(?:[-_. ](?:apache|mit|boost|0bsd|unicode|zlib|libm|third-party|bsd|isc|mpl|gpl|lgpl|ofl|[0-9.]+))*(?:\.(?:txt|md|rst|spdx))?$/i;

function optional(fn) {
  try {
    return fn();
  } catch {
    // 不把本机路径、工具输出或损坏文件内容带进发行物。
    return null;
  }
}

function regular(base, file) {
  const source = safe(base, file);
  if (!fs.lstatSync(source).isFile()) throw Error("非普通文件");
  return source;
}

function declaration(value) {
  return typeof value === "string" && /^[\w()+./ -]{1,256}$/.test(value) && !value.includes("..") ? value : null;
}

function addText(store, item, base, file, source = file) {
  const bytes = optional(() => {
    const input = regular(base, file);
    if (fs.statSync(input).size > 4 * 1024 * 1024) return null;
    const data = fs.readFileSync(input);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    if (!text.trim() || bytesContainSensitiveData(text)) return null;
    return data;
  });
  if (!bytes) {
    item.issues.push(`text-unavailable:${source}`);
    return;
  }
  const sha256 = sha(bytes);
  const output = `texts/${sha256}.txt`;
  store.set(output, bytes);
  item.texts.push({ source, output, sha256, bytes: bytes.length });
}

function bytesContainSensitiveData(text) {
  return (
    text.includes("\0") ||
    /-----BEGIN |[A-Z]:[\\/]Users[\\/]|\/(?:home|Users)\/|(?:password|api[_-]?key|access_token)\s*[:=]/i.test(text)
  );
}

function scan(store, item, base, declaredFile) {
  const list = optional(() => fs.readdirSync(base).sort());
  if (!list) return item.issues.push("package-unreadable");
  const names = new Set(list.filter((name) => licenseName.test(name)));
  if (declaredFile) {
    const file = declaredFile.replaceAll("\\", "/").replace(/^\.\//, "");
    if (/^(?:[\w-]+\/)*[\w.-]+$/.test(file) && licenseName.test(path.posix.basename(file))) names.add(file);
    else item.issues.push("declared-file-needs-review");
  }
  for (const file of names) addText(store, item, base, file);
}

// 仅提取 Cargo 生成的 v4 锁定身份和校验和，依赖解析交给 Cargo。
function lockedPackages(data) {
  const [header, ...blocks] = data.toString("utf8").split(/^\[\[package\]\]\s*$/m);
  if (!/^version = 4$/m.test(header) || !blocks.length) throw Error("不支持的 Cargo.lock 格式");
  return blocks.map((block) => {
    const name = /^name = "([\w-]+)"$/m.exec(block)?.[1];
    const version = /^version = "([\w.+-]+)"$/m.exec(block)?.[1];
    const source = /^source = "(.*)"$/m.exec(block)?.[1];
    const checksum = /^checksum = "([a-f0-9]{64})"$/m.exec(block)?.[1];
    if (!name || !version || (source && (source !== registry || !checksum))) throw Error("无法核验 Cargo 锁定来源");
    return { name, version, checksum };
  });
}

function metadata(workspace, env) {
  const args = [
    "metadata",
    "--offline",
    "--locked",
    "--format-version",
    "1",
    "--filter-platform",
    target,
    "--manifest-path",
    `${workspace}/Cargo.toml`,
  ];
  const result = spawnSync("cargo", args, {
    cwd: root,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120000,
    windowsHide: true,
  });
  const graph = result.status === 0 ? optional(() => JSON.parse(result.stdout)) : null;
  const packages = new Map();
  for (const pkg of graph?.packages ?? []) {
    if (graph.workspace_members.includes(pkg.id)) continue;
    if (pkg.source !== registry) throw Error("非预期的 Cargo 依赖来源");
    packages.set(`${pkg.name}@${pkg.version}`, pkg);
  }
  return { command: ["cargo", ...args], exitCode: result.status, available: !!graph?.resolve, packages };
}

function addLoader(report, pkg, base) {
  const file = `x64/${loader}`;
  const binary = `native/desktop/target/release/${loader}`;
  const sourceSha256 = base && optional(() => hash(regular(base, file)));
  const binarySha256 = optional(() => hash(regular(root, binary)));
  const issues = ["verify-microsoft-sdk-redistribution-terms"];
  if (!sourceSha256 || !binarySha256) issues.push("loader-unavailable");
  else if (sourceSha256 !== binarySha256) issues.push("loader-hash-mismatch");
  report.packages.push({
    ecosystem: "binary",
    name: loader,
    version: null,
    license: null,
    texts: [],
    issues,
    provider: pkg ? `${pkg.name}@${pkg.version}` : null,
    source: file,
    sourceSha256,
    binary,
    binarySha256,
  });
}

function cargo(report, store, workspace) {
  const lock = `${workspace}/Cargo.lock`;
  const input = regular(root, lock);
  const data = fs.readFileSync(input);
  const env = { ...localTools(), CARGO_NET_OFFLINE: "true" };
  const { packages, ...status } = metadata(workspace, env);
  if (sha(data) !== hash(input)) throw Error("读取期间 Cargo.lock 已变化");
  report.locks.push({ lock, sha256: sha(data), ...status });
  const src = path.join(env.CARGO_HOME ?? path.join(root, "artifacts/live-tools/cargo"), "registry/src");
  for (const pkg of lockedPackages(data)) {
    if (!pkg.checksum) continue;
    const id = `${pkg.name}@${pkg.version}`;
    const meta = packages.get(id);
    packages.delete(id);
    if (!meta && status.available) {
      report.lockOnly.push({ lock, ...pkg });
      continue;
    }
    const item = { ecosystem: "cargo", lock, ...pkg, license: declaration(meta?.license), texts: [], issues: [] };
    report.packages.push(item);
    const base = meta
      ? optional(() => {
          const relative = path.relative(src, path.dirname(meta.manifest_path));
          if (path.basename(relative) !== `${pkg.name}-${pkg.version}`) return null;
          return safe(src, relative);
        })
      : null;
    if (!meta) item.issues.push("metadata-unavailable");
    else if (!base) item.issues.push("source-unavailable");
    else scan(store, item, base, meta.license_file);
    if (workspace === "native/desktop" && pkg.name === "webview2-com-sys") addLoader(report, pkg, base);
  }
  if (packages.size) throw Error("Cargo 元数据与锁文件不符");
}

function npm(report, store) {
  const lock = "package-lock.json";
  const data = fs.readFileSync(regular(root, lock));
  const { packages } = JSON.parse(data);
  report.locks.push({ lock, sha256: sha(data) });
  for (const location of Object.keys(packages).sort()) {
    const pkg = packages[location];
    if (!location || pkg.dev === true || pkg.devOptional === true) continue;
    if (
      !/^node_modules\/(?:@[\w.-]+\/)?[\w.-]+(?:\/node_modules\/(?:@[\w.-]+\/)?[\w.-]+)*$/.test(location) ||
      typeof pkg.version !== "string" ||
      !/^[\w.+-]+$/.test(pkg.version)
    )
      throw Error("无法核验 npm 锁定路径或版本");
    const name = location.split("node_modules/").at(-1);
    const item = {
      ecosystem: "npm",
      lock,
      location,
      name,
      version: pkg.version,
      integrity: /^sha(?:256|384|512)-[\w+/=]+$/.test(pkg.integrity) ? pkg.integrity : null,
      license: declaration(pkg.license),
      texts: [],
      issues: [],
    };
    report.packages.push(item);
    const manifest = optional(() => read(regular(root, `${location}/package.json`)));
    if (!manifest) item.issues.push("package-unreadable");
    else if (manifest.name !== name || manifest.version !== pkg.version)
      item.issues.push("installed-identity-mismatch");
    else {
      const installed = declaration(manifest.license);
      if (item.license && installed && installed !== item.license) item.issues.push("license-mismatch");
      item.license ??= installed;
      scan(store, item, safe(root, location));
      if (name === "@ffmpeg/core" && item.license === "GPL-2.0-or-later") {
        addText(store, item, root, "licenses/GPL-2.0.txt");
        addText(store, item, root, "THIRD_PARTY_NOTICES.md");
        item.issues.push("verify-corresponding-source-and-distribution");
      }
    }
  }
  const node = {
    ecosystem: "runtime",
    name: "node",
    version: process.versions.node,
    binarySha256: hash(process.execPath),
    license: null,
    texts: [],
    issues: ["review-bundled-notices"],
  };
  addText(store, node, path.dirname(process.execPath), "LICENSE");
  report.packages.push(node);
}

/** 同步写入独占空目录，返回与 inventory.json 相同的对象。采集不构成许可审批。 */
export function collectLicenses(dir) {
  if (!fs.lstatSync(dir).isDirectory() || fs.readdirSync(dir).length) throw Error("许可输出必须为已存在的空目录");
  const report = {
    schemaVersion: 1,
    review: "PENDING",
    target,
    scope: {
      cargo: "按工作区分别列出目标平台的第三方依赖，含构建依赖，不代表实际链接清单。",
      lockOnly: "仅在锁文件中出现，未进入本次目标平台元数据，不计入 entries。",
      npm: "按生产依赖安装路径计数，含传递依赖。",
      texts: "source 相对包根目录、Node 程序目录或项目根目录（GPL 与第三方声明）。相同字节按 SHA-256 去重。",
      review: "所有条目待人工复核。issues 仅列采集发现的缺口及专项核对事项，未验证源码交付和再分发授权。",
    },
    locks: [],
    packages: [],
    lockOnly: [],
  };
  const store = new Map();
  for (const workspace of ["native", "native/desktop"]) cargo(report, store, workspace);
  if (!report.packages.some((pkg) => pkg.name === loader)) addLoader(report, null, null);
  npm(report, store);
  for (const item of report.packages) {
    if (!item.license) item.issues.push("no-license-declaration");
    if (!item.texts.some(({ source }) => !/^(?:copyright|notice|third)/i.test(source)))
      item.issues.push("no-license-text");
  }
  report.summary = {
    entries: report.packages.length,
    uniqueTexts: store.size,
    lockOnly: report.lockOnly.length,
    withIssues: report.packages.filter((item) => item.issues.length).length,
  };
  fs.mkdirSync(path.join(dir, "texts"));
  for (const [file, bytes] of store) fs.writeFileSync(path.join(dir, file), bytes, { flag: "wx" });
  write(path.join(dir, "inventory.json"), report);
  return report;
}
