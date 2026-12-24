import { chromium } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { findLatestRun } from "./candidate.mjs";
import { hash, print, safe } from "./io.mjs";

const { values } = parseArgs({
  options: { dist: { type: "string" }, browser: { type: "string" } },
});
if (!values.dist || !["chrome", "msedge"].includes(values.browser))
  throw Error("用法: node scripts/live/web-layout.mjs --dist <绝对路径> --browser chrome|msedge");

const dist = path.resolve(values.dist);
const run = findLatestRun();
const review = fs.mkdtempSync(safe(run.directory, `review/T07-${values.browser}-`));
const start = performance.now();
const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".mp4": "video/mp4",
  ".wasm": "application/wasm",
};
const server = createServer((request, response) => {
  try {
    if (request.method !== "GET" || !request.url.startsWith("/")) throw Error("invalid");
    const file = safe(dist, decodeURIComponent(request.url.split("?")[0].slice(1) || "index.html"));
    if (!file.startsWith(`${dist}${path.sep}`) || !fs.statSync(file).isFile()) throw Error("missing");
    response.setHeader("Content-Type", mime[path.extname(file)] ?? "application/octet-stream");
    fs.createReadStream(file).pipe(response);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const origin = `http://127.0.0.1:${server.address().port}`;
const result = {
  stage: "T07",
  browser: values.browser,
  viewports: [],
  scales: [],
  failures: [],
  untested: ["60 Hz P4 前台拖动 10 分钟与 rAF 分位数", "冷启动 20 次", "8 小时 W 长稳与内存泄漏", "独立复核者视觉复核"],
  screenshots: [],
  axe: [],
  keyboard: {},
  startedUtc: new Date().toISOString(),
};
let browser;
Object.assign(result, { official: false, runId: run.runId, buildIndex: hash(safe(dist, "index.html")) });
result.untested.push("操作系统和浏览器原生缩放，下列比例为 CSS 布局复测");
try {
  browser = await chromium.launch({ channel: values.browser, headless: true, args: ["--mute-audio"] });
  result.version = browser.version();
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, reducedMotion: "reduce" });
  await context.grantPermissions([], { origin });
  const page = await context.newPage();
  page.on("pageerror", (error) => result.failures.push(`pageerror: ${error.message}`));
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.addInitScript(() => {
    localStorage.setItem(
      "audiolens.ui.v1",
      JSON.stringify({ version: 1, mode: "simple", tourDone: true, dismissedHints: [], dismissedExplainers: [] }),
    );
    window.__mediaRequests = 0;
    const mediaDevices = navigator.mediaDevices;
    if (mediaDevices) {
      const getUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
      mediaDevices.getUserMedia = (constraints) => {
        window.__mediaRequests += 1;
        return getUserMedia(constraints);
      };
    }
  });
  await page.goto(`${origin}/`, { waitUntil: "networkidle" });
  const byTest = (id) => page.getByTestId(id);
  await page.screenshot({ path: path.join(review, "home.png") });
  result.screenshots.push("home.png");
  await byTest("open-live").click();
  await byTest("live").waitFor();
  const permission = await page.evaluate(() => ({ requests: window.__mediaRequests, isolated: crossOriginIsolated }));
  await byTest("live-mic").click();
  const alert = byTest("live").getByRole("alert");
  await alert
    .waitFor({ state: "visible", timeout: 15000 })
    .catch(() => result.failures.push("无权限页未出现可见错误提示"));
  result.permission = {
    ...permission,
    afterClickRequests: await page.evaluate(() => window.__mediaRequests),
    errorText: (await alert.allTextContents()).join(" "),
  };
  if (
    permission.requests !== 0 ||
    result.permission.afterClickRequests !== 1 ||
    !/授权|麦克风|设备/.test(result.permission.errorText)
  )
    result.failures.push("授权请求次数或拒绝提示不符");
  await page.screenshot({ path: path.join(review, "permission.png") });
  await byTest("live-demo").click();
  await byTest("live-source")
    .filter({ hasText: /宣传片/ })
    .waitFor({ timeout: 45000 })
    .catch(() => result.failures.push("演示音轨未加载"));
  await byTest("live-devices").locator(":scope > summary").click();
  const professional = page.locator("details.lv-panel").filter({ has: byTest("scene-library") });
  await professional.locator(":scope > summary").click();
  await byTest("scene-library").locator(":scope > summary").click();
  await byTest("scene-save").waitFor({ state: "visible" });
  result.screenshots.push("permission.png", "device-panel.png", "professional.png");
  await byTest("live-devices").screenshot({ path: path.join(review, "device-panel.png") });
  await professional.screenshot({ path: path.join(review, "professional.png") });
  const audit = await new AxeBuilder({ page }).include(".lv").analyze();
  result.axe = audit.violations.map(({ id, impact, nodes }) => ({
    id,
    impact,
    nodes: nodes.map((node) => node.target),
  }));
  const sizes = [
    [360, 800],
    [390, 844],
    [768, 1024],
    [1280, 720],
    [1366, 768],
    [1920, 1080],
    [2560, 1440],
  ];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    const metrics = await byTest("live").evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
      height: element.scrollHeight,
      viewport: innerWidth,
    }));
    const item = { width, height, overflow: metrics.scroll - metrics.client, metrics };
    result.viewports.push(item);
    if (item.overflow > 0) result.failures.push(`${width}x${height} 横向溢出 ${item.overflow}px`);
    await page.screenshot({ path: path.join(review, `viewport-${width}x${height}.png`), fullPage: true });
  }
  for (const scale of [1.25, 1.5, 2]) {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.evaluate((value) => {
      document.documentElement.style.zoom = String(value);
    }, scale);
    const metrics = await byTest("live").evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
    }));
    const actual = await page.evaluate(() => Number(getComputedStyle(document.documentElement).zoom));
    if (actual !== scale) result.failures.push(`CSS 缩放未生效 ${scale}`);
    const item = { scale, actual, overflow: metrics.scroll - metrics.client, metrics };
    result.scales.push(item);
    if (item.overflow > 0) result.failures.push(`${scale * 100}% 缩放横向溢出 ${item.overflow}px`);
    await page.screenshot({ path: path.join(review, `scale-${scale * 100}.png`), fullPage: true });
  }
  await page.evaluate(() => {
    document.documentElement.style.zoom = "";
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const controls = await byTest("live")
    .locator("button, select, input[type=range], summary")
    .evaluateAll((elements) =>
      elements.map((element) => ({
        name: element.textContent?.trim() || element.getAttribute("aria-label") || element.tagName,
        width: element.getBoundingClientRect().width,
        height: element.getBoundingClientRect().height,
      })),
    );
  const visible = controls.filter(({ width, height }) => width > 0 && height > 0);
  result.interaction = {
    minimum: 44,
    measured: visible.length,
    undersized: visible.filter(({ width, height }) => width < 44 || height < 44),
  };
  if (!visible.length) result.failures.push("没有可见交互控件");
  if (result.interaction.undersized.length)
    result.failures.push(`交互尺寸不足 ${result.interaction.undersized.length} 项`);
  await byTest("live").focus();
  await page.keyboard.press("Tab");
  const focusTargets = [];
  for (let i = 0; i < 80; i += 1) {
    focusTargets.push(
      await page.evaluate(() => document.activeElement?.getAttribute("data-testid") || document.activeElement?.tagName),
    );
    if (focusTargets.includes("live-mic") && focusTargets.includes("live-demo")) break;
    await page.keyboard.press("Tab");
  }
  result.keyboard = {
    focusTargets,
    reachedLive: focusTargets.includes("live-mic") && focusTargets.includes("live-demo"),
  };
  if (!result.keyboard.reachedLive) result.failures.push("键盘路径未到达演示源和麦克风入口");
  result.reducedMotion = await page.evaluate(() => ({
    enabled: matchMedia("(prefers-reduced-motion: reduce)").matches,
    transition: getComputedStyle(document.querySelector(".lv") ?? document.body).transitionDuration,
  }));
  if (!result.reducedMotion.enabled) result.failures.push("减少动态偏好未生效");
  result.endedUtc = new Date().toISOString();
  result.status =
    result.failures.length || result.axe.some((entry) => ["critical", "serious"].includes(entry.impact))
      ? "FAIL"
      : "PASS";
  process.exitCode = result.status === "PASS" ? 0 : 1;
} catch (error) {
  result.failures.push(String(error));
  result.status = "FAIL";
  result.endedUtc = new Date().toISOString();
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
  result.elapsedMonotonicMs = performance.now() - start;
  result.screenshots = fs
    .readdirSync(review)
    .filter((f) => f.endsWith(".png"))
    .map((name) => ({ name, sha256: hash(safe(review, name)) }));
  fs.writeFileSync(path.join(review, "result.json"), JSON.stringify(result, null, 2), { flag: "wx" });
  print({
    review,
    status: result.status,
    failures: result.failures,
    controls: result.interaction,
    axe: result.axe.filter((v) => ["serious", "critical"].includes(v.impact)),
  });
}
