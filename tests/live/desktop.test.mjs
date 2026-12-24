import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import "tsx/esm";
import { buildWeb } from "../../native/desktop/web.mjs";
import { startIpc } from "../../scripts/live/native-ipc.mjs";
import { startHost } from "../../scripts/live/native-host.mjs";
import { root } from "../../scripts/live/io.mjs";

const run = promisify(execFile);
const desktop = join(root, "native/desktop");
const exe = join(desktop, "target/release/audiolens-desktop.exe");
const options = { timeout: 10000, windowsHide: true };

test("F35 版本冒烟不依赖 N，拒绝外部指定源", async () => {
  const { stdout } = await run(exe, ["--version"], options);
  assert.equal(stdout.trim(), "audiolens-desktop 0.2.0");
  await assert.rejects(run(exe, ["--url", "http://127.0.0.1:4173"], options), { code: 2 });
  const config = JSON.parse(await readFile(join(desktop, "tauri.conf.json"), "utf8"));
  assert.deepEqual(config.app.security.capabilities, []);
  assert.deepEqual(config.app.windows, []);
  assert.equal(config.app.withGlobalTauri, false);
});

test("F35 拒绝未持有回环监听端口的管道响应", async (t) => {
  const bridge = await startIpc({ origin: "http://127.0.0.1:5286" });
  t.after(() => bridge.close());
  await assert.rejects(run(exe, ["--check-env"], options), (error) => {
    assert.equal(error.code, 4);
    assert.equal(JSON.parse(error.stdout).origin, null);
    return true;
  });
});

test("F35 默认管道、同一 N、WebView2、原生菜单、缩放、隐藏、再启动恢复和真正退出", { timeout: 60000 }, async (t) => {
  const dist = process.env.AUDIOLENS_DESKTOP_DIST ? resolve(process.env.AUDIOLENS_DESKTOP_DIST) : await buildWeb();
  t.diagnostic(dist);
  const approve = t.mock.fn(async () => false);
  const host = await startHost({ dist, ipc: true, approve });
  t.after(() => host.close());
  const probe = async () => {
    const { stdout } = await run(exe, ["--check-env"], options);
    const data = JSON.parse(stdout);
    assert.equal(data.origin, host.origin);
    assert.equal(data.hostPid, process.pid);
    assert.equal(data.enginePid, null);
    assert.match(data.webview2, /^\d+\./);
    t.diagnostic(stdout.trim());
  };
  await probe();
  await assert.rejects(
    run(exe, ["--check-env"], {
      ...options,
      env: { ...process.env, WEBVIEW2_BROWSER_EXECUTABLE_FOLDER: join(desktop, "target/no-runtime") },
    }),
    (error) => {
      const data = JSON.parse(error.stdout);
      assert.equal(error.code, 3);
      assert.equal(data.webview2, null);
      assert.equal(data.origin, host.origin);
      return true;
    },
  );
  // 只记录本轮 WebView 取回的生产资源类型，不采集请求头、正文或授权信息。
  const responses = channel("http.server.response.finish");
  const assets = new Set();
  const observe = ({ request, response }) => {
    if (`http://${request.headers.host}` !== host.origin || response.statusCode !== 200) return;
    if (request.url === "/") assets.add("html");
    if (/^\/assets\/index-[\w-]+\.js$/.test(request.url)) assets.add("js");
  };
  responses.subscribe(observe);
  t.after(() => responses.unsubscribe(observe));
  const profile = await mkdtemp(join(desktop, "target/webview-test-"));
  const env = { ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile, TEMP: profile, TMP: profile };
  const child = spawn(exe, [], { env, stdio: ["ignore", "ignore", "pipe"] });
  const done = once(child, "exit");
  child.stderr.on("data", (b) => t.diagnostic(b.toString()));
  t.after(() => {
    if (child.exitCode === null) child.kill();
  });
  const control = async (mode) => {
    const { stdout } = await run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `
      $ErrorActionPreference='Stop'
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class DesktopTest {
  [DllImport("user32")] public static extern IntPtr GetMenu(IntPtr h);
  [DllImport("user32")] public static extern IntPtr GetSubMenu(IntPtr h, int n);
  [DllImport("user32")] public static extern uint GetMenuItemID(IntPtr h, int n);
  [DllImport("user32")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32")] public static extern bool PostMessage(IntPtr h, uint m, uint w, int l);
  [DllImport("user32", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
}
'@
      function Wait-DesktopCondition([scriptblock]$condition) {
        $deadline = [DateTime]::UtcNow.AddSeconds(8)
        while (-not (& $condition)) {
          if ([DateTime]::UtcNow -gt $deadline) {throw "Timeout $condition"}
          Start-Sleep -Milliseconds 50
        }
      }
      $proc = Get-Process -Id ${child.pid}
      Wait-DesktopCondition { $proc.Refresh(); $proc.MainWindowHandle -ne [IntPtr]::Zero }
      $h = $proc.MainWindowHandle
      $menu = [DesktopTest]::GetMenu($h)
      if ($menu -eq [IntPtr]::Zero) { throw 'Native menu missing' }
      function Invoke-DesktopMenu($group, $index) {
        $id = [DesktopTest]::GetMenuItemID([DesktopTest]::GetSubMenu($menu,$group),$index)
        if ($id -eq [uint32]::MaxValue -or ![DesktopTest]::PostMessage($h,273,$id,0)) {throw 'Menu operation failed'}
      }
      function Get-DesktopTitle {
        $s = New-Object System.Text.StringBuilder 256
        [void][DesktopTest]::GetWindowText($h,$s,256)
        $s.ToString()
      }
      if ('${mode}' -eq 'hide') {
        Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
        $window = [System.Windows.Automation.AutomationElement]::FromHandle($h)
        $desc = [System.Windows.Automation.TreeScope]::Descendants
        $property = [System.Windows.Automation.AutomationElement]::ControlTypeProperty
        $doc = New-Object System.Windows.Automation.PropertyCondition($property,[System.Windows.Automation.ControlType]::Document)
        $button = New-Object System.Windows.Automation.PropertyCondition($property,[System.Windows.Automation.ControlType]::Button)
        Wait-DesktopCondition {
          $page = $window.FindFirst($desc,$doc)
          $null -ne $page -and $null -ne $page.FindFirst($desc,$button)
        }
        foreach ($scale in 110,125,150,175,200) {
          Invoke-DesktopMenu 1 0
          Wait-DesktopCondition { (Get-DesktopTitle).EndsWith("$scale%") }
        }
        Invoke-DesktopMenu 1 2
        Wait-DesktopCondition { (Get-DesktopTitle).EndsWith('100%') }
        if (![DesktopTest]::PostMessage($h,16,0,0)) { throw 'WM_CLOSE failed' }
        Wait-DesktopCondition { ![DesktopTest]::IsWindowVisible($h) }
      } else {
        if (![DesktopTest]::IsWindowVisible($h)) {throw 'Not restored'}
        Invoke-DesktopMenu 0 2
        if (!$proc.WaitForExit(5000)) {throw 'Did not exit'}
      }
      Write-Output '${mode}'
    `,
      ],
      { env, windowsHide: true, timeout: 20000 },
    );
    assert.equal(stdout.trim(), mode);
  };
  await control("hide");
  assert.equal(child.exitCode, null);
  await run(exe, [], { env, timeout: 8000 });
  await control("quit");
  assert.deepEqual(await done, [0, null]);
  assert.deepEqual(assets, new Set(["html", "js"]));
  await probe();
  const response = await fetch(host.origin, { redirect: "error" });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<meta name="audiolens-native" content="1">/);
  assert.equal(approve.mock.callCount(), 0);
  assert.equal(host.pid, undefined);
});
