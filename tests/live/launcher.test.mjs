import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const release = fileURLToPath(new URL("../../native/target/release/", import.meta.url));
const binary = join(release, "audiolens-launcher.exe");
const ipc = new URL("../../scripts/live/native-ipc.mjs", import.meta.url).href;
const testId = randomBytes(16).toString("hex");

function launch(exe, ...args) {
  const result = spawnSync(exe, args, {
    cwd: release,
    encoding: "utf8",
    windowsHide: true,
    timeout: 18000,
    env: {
      ...process.env,
      AUDIOLENS_LAUNCHER_TEST_ID: testId,
      NODE_OPTIONS: "--invalid-launcher-option",
      NODE_PATH: "Z:\\invalid",
    },
  });
  assert.ifError(result.error);
  return result;
}

test("启动器帮助独立运行，拒绝向宿主透传参数", () => {
  const help = launch(binary, "--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--check-env/);
  assert.match(help.stdout, /--no-open/);
  assert.match(help.stdout, /Ctrl\+Alt\+M/);
  assert.notEqual(launch(binary, "--no-open", "--studio-gateway").status, 0);
});

function fixture(t) {
  assert.equal(process.version, "v22.19.0");
  const dir = mkdtempSync(join(tmpdir(), "AudioLens 启动器 "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const exe = join(dir, "AudioLens.exe");
  copyFileSync(binary, exe);
  copyFileSync(process.execPath, join(dir, "node.exe"));
  // 仅检测文件存在性。此夹具没有音频实现，任何意外执行都会失败。
  writeFileSync(join(dir, "native-host.mjs"), 'throw Error("unexpected launch");');
  writeFileSync(join(dir, "audiolens-engine.exe"), "disabled");
  return { dir, exe };
}

test("--check-env 使用自身目录和隔离的 Node，缺件失败且不创建结果目录", (t) => {
  const { dir, exe } = fixture(t);
  const missing = launch(exe, "--check-env");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /index\.html/);
  writeFileSync(join(dir, "index.html"), "<!doctype html>");
  const check = launch(exe, "--check-env");
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /v22\.19\.0/);
  assert.equal(existsSync(join(dir, "result")), false);
});

// 仅占用随机测试管道，使用真实 IPC 服务及回环监听器，不启动引擎。
async function withHost(dir, mode, verify) {
  const script = `
    import http from 'node:http';
    import { once } from 'node:events';
    import { startIpc } from ${JSON.stringify(ipc)};
    const server = http.createServer((req, res) => res.end('fixture'));
    for (let port = 5292; port >= 5287; port--) {
      try {
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
        break;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' || port === 5287) throw error;
      }
    }
    const origin = 'http://127.0.0.1:' + server.address().port;
    const mode = process.argv[1];
    const pipe = ${JSON.stringify(`\\\\.\\pipe\\AudioLens.Test.${testId}`)};
    const bridge = await startIpc({ pipe, host: {}, origin: mode === 'invalid' ? origin + '/other' : origin });
    if (mode === 'closed') await new Promise(resolve => server.close(resolve));
    process.stdin.resume();
    process.stdout.write(origin);
    await once(process.stdin, 'end');
    await bridge.close();
    server.close();
  `;
  const child = spawn(join(dir, "node.exe"), ["--input-type=module", "-e", script, mode], {
    cwd: dir,
    windowsHide: true,
    stdio: "pipe",
    timeout: 30000,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const closed = once(child, "exit");
  try {
    const ready = await Promise.race([once(child.stdout, "data"), closed.then(() => null)]);
    assert.ok(ready, stderr);
    verify(ready[0].toString());
  } finally {
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, stderr);
  }
}

test("重复启动 20 次定位同一回环地址，拒绝带路径地址及已关闭的监听器", async (t) => {
  const { dir, exe } = fixture(t);
  writeFileSync(join(dir, "index.html"), "<!doctype html>");
  await withHost(dir, "valid", (origin) => {
    for (let i = 0; i < 20; i++) {
      const result = launch(exe, "--no-open");
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.trim().endsWith(`${origin}/`));
    }
  });
  for (const [mode, error] of [
    ["invalid", /地址不合法/],
    ["closed", /进程不一致/],
  ]) {
    await withHost(dir, mode, () => {
      const result = launch(exe, "--no-open");
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, error);
    });
  }
});
