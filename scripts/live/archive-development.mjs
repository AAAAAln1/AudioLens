import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { expectedReleaseInputs, findLatestRun, listFiles } from "./candidate.mjs";
import { hash, now, print, read, root, safe, sha, sourceFiles, write } from "./io.mjs";
import { specHash } from "./matrix.mjs";

const product = "AudioLens-Live-0.2.0";
const spec = "AudioLens_Live_全功能开发与验收规范.md";
const relative = (file) => path.relative(root, file).replaceAll("\\", "/");
const start = performance.now();
const startedUtc = now();
const { values } = parseArgs({ options: { assembly: { type: "string", multiple: true } } });
const [assembly] = values.assembly ?? [];
if (process.version !== "v22.19.0" || values.assembly?.length !== 1 || !/^assembly-[A-Za-z0-9]{6}$/.test(assembly))
  throw Error("请使用 Node 22.19.0 并指定一次 --assembly assembly-XXXXXX");

// 脚本固定，文件名和清单仅通过 UTF-8 数据流传入；不让 PowerShell 解析路径表达式。
const zipScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$job = ConvertFrom-Json -InputObject ($reader.ReadToEnd())
$stream = [IO.File]::Open($job.target, 'CreateNew', 'ReadWrite', 'None')
try {
  $writer = [IO.Compression.ZipArchive]::new($stream, 'Create', $true, [Text.Encoding]::UTF8)
  try {
    foreach ($row in $job.rows) {
      $entry = $writer.CreateEntry($row.name, 'Optimal')
      $output = $entry.Open()
      try {
        $inputFile = [IO.File]::OpenRead($row.file)
        try { $inputFile.CopyTo($output) } finally { $inputFile.Dispose() }
      } finally { $output.Dispose() }
    }
  } finally { $writer.Dispose() }
  $stream.Position = 0
  $zip = [IO.Compression.ZipArchive]::new($stream, 'Read', $true, [Text.Encoding]::UTF8)
  $digest = [Security.Cryptography.SHA256]::Create()
  try {
    if ($zip.Entries.Count -ne $job.rows.Count) { throw 'ZIP entry count mismatch' }
    for ($i = 0; $i -lt $zip.Entries.Count; $i++) {
      $entry = $zip.Entries[$i]
      $row = $job.rows[$i]
      if (![String]::Equals($entry.FullName, $row.name, [StringComparison]::Ordinal) -or $entry.Length -ne $row.bytes) {
        throw ('ZIP metadata mismatch: ' + $i)
      }
      $content = $entry.Open()
      try { $actual = [BitConverter]::ToString($digest.ComputeHash($content)).Replace('-', '') }
      finally { $content.Dispose() }
      if ($actual -ne $row.sha256) { throw ('ZIP digest mismatch: ' + $i) }
    }
  } finally { $digest.Dispose(); $zip.Dispose() }
  $stream.Position = 0
  $sum = [Security.Cryptography.SHA256]::Create()
  try { [Console]::Write([BitConverter]::ToString($sum.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()) }
  finally { $sum.Dispose() }
} finally { $stream.Dispose() }
`;

function zip(directory, file, rows) {
  const target = safe(directory, file);
  assert.equal(new Set(rows.map(({ name }) => name.toLowerCase())).size, rows.length, "ZIP 路径冲突");
  const result = spawnSync(
    path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(zipScript, "utf16le").toString("base64")],
    { input: JSON.stringify({ target, rows }), windowsHide: true, encoding: "utf8", timeout: 600000 },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`ZIP 创建或校验失败：${result.stderr.slice(-1500)}`);
  const sha256 = hash(target);
  assert.equal(result.stdout, sha256, "ZIP 落盘摘要不符");
  return { file, bytes: fs.statSync(target).size, verifiedEntries: rows.length, sha256 };
}

function checkPaths(names) {
  for (const name of names) {
    if (
      /(?:^|\/)(?:artifacts|node_modules|\.git|\.runtime|target|release-inputs|coverage|test-results|playwright-report|live-sandboxes)(?:\/|$)/i.test(
        name,
      ) ||
      /(?:^|\/)(?:session\.json|take-.*|\.env(?:\..*)?|.*\.(?:log|pfx|pem|key|zip))$/i.test(name) ||
      name.includes("\\")
    )
      throw Error(`禁止归档运行数据或历史产物：${name}`);
  }
}

function verifyLicenses(directory, sums, inputs) {
  const inventory = read(safe(directory, "licenses/inventory.json"));
  assert.deepEqual(inputs.licensing, { review: inventory.review, ...inventory.summary });
  assert.equal(inventory.review, "PENDING");
  assert.equal(inventory.packages.length, inventory.summary.entries);
  const texts = new Set();
  for (const item of inventory.packages) {
    for (const { output, sha256, bytes } of item.texts) {
      assert.equal(output, `texts/${sha256}.txt`);
      assert.equal(sums[`licenses/${output}`], sha256);
      assert.equal(fs.statSync(safe(directory, `licenses/${output}`)).size, bytes);
      texts.add(output);
    }
  }
  assert.ok(texts.size && texts.size === inventory.summary.uniqueTexts, "许可文本不完整");
  assert.equal(sums["licenses/AudioLens.txt"], hash(safe(root, "LICENSE")));
  assert.equal(sums["licenses/THIRD_PARTY_NOTICES.md"], hash(safe(root, "THIRD_PARTY_NOTICES.md")));
  assert.equal(sums["windows-local/licenses/Node.txt"], sums["licenses/Node.txt"]);
}

function verifyPackage(directory, receipt, inputs, preview) {
  const entries = listFiles(directory);
  const sums = Object.fromEntries(entries.map((row) => [row.path, row.sha256]));
  checkPaths(Object.keys(sums));
  assert.equal(sums["checksums.json"], receipt.checksumsHash);
  delete sums["checksums.json"];
  assert.deepEqual(sums, read(safe(directory, "checksums.json")), "开发包与校验清单不一致");
  const required = expectedReleaseInputs().flatMap(({ id, name, required }) =>
    required.map((file) => `${id === "W" ? "web-preview" : name}/${file}`),
  );
  required.push(
    "README.zh-CN.md",
    "ROLLBACK.md",
    "licenses/Vue.txt",
    "licenses/ws.txt",
    "licenses/Node.txt",
    "licenses/web/GPL-2.0.txt",
  );
  const nonempty = new Set(entries.filter((row) => row.bytes).map((row) => row.path));
  for (const file of required) assert.ok(nonempty.has(file), `缺少必要输入 ${file}`);
  verifyLicenses(directory, sums, inputs);
  const web = listFiles(safe(directory, "web-preview"));
  assert.deepEqual(preview.files, web);
  assert.ok(web.some(({ path }) => /^assets\/NativeConsole-[\w-]+\.js$/.test(path)));
  assert.deepEqual(inputs.artifacts, receipt.produced);
  assert.equal(sha(JSON.stringify(web, null, 2) + "\n"), receipt.produced.web, "网页构建清单不符");
  for (const row of web) {
    assert.equal(sums[`windows-local/${row.path}`], row.sha256);
    if (row.path.startsWith("licenses/")) assert.equal(sums[`licenses/web/${row.path.slice(9)}`], row.sha256);
  }
  for (const [name, digest] of Object.entries({
    "windows-local/AudioLens.exe": inputs.launcherHash,
    "windows-local/audiolens-engine.exe": inputs.engineHash,
    "windows-local/audiolens-pipe-guard.node": inputs.guardHash,
    "windows-desktop/audiolens-desktop.exe": inputs.desktopHash,
    "windows-desktop/WebView2Loader.dll": inputs.loaderHash,
    "cli/audiolens.exe": inputs.cliHash,
    "cli/offline-render.mjs": inputs.artifacts.offlineHelper,
    "windows-local/native-host.mjs": inputs.artifacts.localServer,
    "remote/remote.mjs": inputs.artifacts.remote,
  }))
    assert.equal(sums[name], digest, name);
  assert.equal(sums["cli/node.exe"], sums["windows-local/node.exe"]);
  return entries;
}

// 运行清单锁定的是 L00 初始源码；开发中使用组装开始与完成回执锁定当前源码。
safe(root, "artifacts/run/live/latest.json");
const run = findLatestRun();
assert.equal(run.manifest.status, "DEVELOPMENT");
assert.equal(run.manifest.candidateId, null);
const manifestHash = hash(safe(run.directory, "manifest.json"));
const attempt = safe(run.directory, `review/${assembly}`);
const development = safe(attempt, "development");
const failed = safe(attempt, "FAILED.json");
assert.ok(!fs.existsSync(failed), "组装失败");
const begin = read(safe(attempt, "START.json"));
const receiptFile = safe(attempt, "result.json");
const receiptHash = hash(receiptFile);
const receipt = read(receiptFile);
const inputs = read(safe(development, "build-inputs.json"));
const preview = read(safe(development, "WEB_PREVIEW.json"));
assert.equal(begin.development, true);
assert.equal(receipt.directory, relative(development));
assert.deepEqual(receipt.missing, []);
assert.deepEqual(inputs.missing, []);
assert.equal(inputs.schema, "audiolens-live-build-inputs.v1");
assert.equal(preview.schema, "audiolens-live-web-preview.v1");
const sources = sourceFiles();
const sourceHash = sha(JSON.stringify(sources));
for (const report of [begin, receipt, inputs, preview]) {
  assert.equal(report.sourceHash, sourceHash, "源码指纹不符");
  if (report !== receipt) assert.equal(report.runId, run.runId);
  if (report !== begin) {
    assert.equal(report.status, "UNVERIFIED");
    assert.equal(report.candidateId, null);
  }
}
checkPaths(sources.map(([name]) => name));
const specFile = safe(path.dirname(path.resolve(root)), spec);
assert.equal(hash(specFile), specHash, "规范散列不符");
const sourceRows = sources.map(([name, sha256]) => {
  const file = safe(root, name);
  return { name: `AudioLens/${name}`, sha256, file, bytes: fs.statSync(file).size };
});
sourceRows.push({ name: spec, file: specFile, sha256: specHash, bytes: fs.statSync(specFile).size });
const entries = verifyPackage(development, receipt, inputs, preview);
const directory = safe(root, `artifacts/${product}-local-${sourceHash.slice(0, 12)}`);
fs.mkdirSync(directory);
const rows = entries.map(({ path: name, bytes, sha256 }) => {
  const file = safe(directory, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(safe(development, name), file, fs.constants.COPYFILE_EXCL);
  assert.equal(hash(file), sha256, name);
  return { name, file, bytes, sha256 };
});
const runtime = zip(directory, `${product}-UNVERIFIED.zip`, rows);
const source = zip(directory, `${product}-SOURCE-UNVERIFIED.zip`, sourceRows);
// 最后写入成功标志，任何中断均保留现场且不覆盖同名目录。
assert.equal(sha(JSON.stringify(sourceFiles())), sourceHash, "归档期间源码改变");
assert.equal(hash(specFile), specHash);
assert.equal(hash(safe(findLatestRun().directory, "manifest.json")), manifestHash);
assert.equal(hash(receiptFile), receiptHash);
assert.ok(!fs.existsSync(failed));
assert.deepEqual(listFiles(development), entries);
assert.deepEqual(
  listFiles(directory).filter((row) => ![runtime.file, source.file].includes(row.path)),
  entries,
);
const record = {
  status: "UNVERIFIED",
  official: false,
  candidateId: null,
  assembly,
  runId: run.runId,
  directory: relative(directory),
  inputDirectory: relative(development),
  manifestHash,
  receiptHash,
  checksumsHash: receipt.checksumsHash,
  webHash: receipt.produced.web,
  sourceHash,
  specHash,
  licensing: inputs.licensing,
  ...runtime,
  source,
  startedUtc,
  endedUtc: now(),
  elapsedMonotonicMs: performance.now() - start,
};
write(safe(directory, "archive.json"), record);
print(record);
