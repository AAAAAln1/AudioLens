import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { evidence, observeIsolation } from "./agent-audition";

const first = "先听底鼓的起音。";
const last = "再比较尾音是否自然。";
const reply = first + last;
export type Scenario = "studio" | "live" | "ignored" | "fallback";

function delta(content: string, done = false) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: done ? "stop" : null }] })}\n\n`;
}

export async function startStream(scenario: Scenario) {
  const streaming = scenario === "studio" || scenario === "live";
  const timeline: { event: string; atMs: number }[] = [];
  const mark = (event: string) => timeline.push({ event, atMs: Date.now() });
  const calls: boolean[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let finished = false;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    try {
      let raw = "";
      for await (const chunk of req.setEncoding("utf8")) raw += chunk;
      const body = JSON.parse(raw);
      if (req.headers.authorization || !body.model.startsWith("flow-") || !body.messages.length) {
        res.writeHead(400).end();
        return;
      }
      calls.push(body.stream === true);
      mark(body.stream ? "upstream-stream-request" : "upstream-json-request");
      if (scenario === "fallback" && body.stream) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "stream_unsupported" } }));
        return;
      }
      if (streaming) {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(delta(`{"reply":"${first}`));
        mark("first-frame");
      }
      // 终帧只由浏览器断言放行，不依赖固定延时或网络速度。
      await gate;
      finished = true;
      mark("upstream-end");
      if (streaming) res.end(delta(`${last}"}`, true) + "data: [DONE]\n\n");
      else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ reply }) } }] }));
      }
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("本机上游未监听");
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    scenario,
    streaming,
    calls,
    release,
    mark,
    timeline,
    ended: () => finished,
    async close() {
      release();
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export type Upstream = Awaited<ReturnType<typeof startStream>>;

async function prepareLive(page: Page) {
  await page.getByTestId("open-live").click();
  // 工作室已载入诊断样片，确认切换后才能进入 Live。
  await page.locator(".mode-guard__danger").click({ timeout: 15000 });
  await page.getByTestId("live-demo").click({ timeout: 15000 });
  await expect(page.getByTestId("live-source")).toContainText("Melodic Dubstep");
  const play = page.getByTestId("live-play");
  await expect(play).toBeVisible();
  if ((await play.getAttribute("aria-label")) === "播放") await play.click();
  await expect(play).toHaveAttribute("aria-label", "暂停");
  const panel = page.getByTestId("web-agent-panel");
  await panel.getByText("在线建议", { exact: true }).click();
  const approve = panel.getByRole("button", { name: "仅发送一次" });
  await expect(async () => {
    await panel.getByRole("button", { name: "预览外发内容" }).click();
    expect(await approve.isVisible()).toBe(true);
  }).toPass({ timeout: 15000 });
  await expect(panel).toContainText("dBFS");
  return approve;
}

export async function verifyGateway(page: Page, model: string, upstream: Upstream) {
  const { scenario, streaming, calls, mark, timeline } = upstream;
  const live = scenario === "live";
  const zone = live ? page.getByTestId("web-agent-panel") : page.locator(".agent-zone");
  const message = live
    ? zone.locator('details p[role="status"]')
    : zone.locator('[data-role="agent"] .agent-messages__text');
  const approve = live ? await prepareLive(page) : null;
  const check = await observeIsolation(page);
  const monitor = await page.evaluateHandle(() => {
    let writes = 0;
    let tools = 0;
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (this: MessagePort, message: unknown, ...args: unknown[]) {
      if (
        message &&
        typeof message === "object" &&
        "kind" in message &&
        ["set", "scene", "calibration"].includes(String(message.kind))
      )
        writes++;
      return Reflect.apply(post, this, [message, ...args]);
    } as typeof post;
    const selector = '.agent-tools__item, .agent-round, [data-testid="web-audition"]';
    new MutationObserver((entries) => {
      for (const entry of entries)
        for (const node of entry.addedNodes) {
          if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) tools++;
        }
    }).observe(document.body, { childList: true, subtree: true });
    return () => ({ tools, writes });
  });
  const requests: boolean[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/agent") requests.push(req.postDataJSON().stream === true);
  });
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/agent" && r.ok());
  const expected = scenario === "fallback" ? [true, false] : [true];
  expect(calls).toEqual([]);
  mark("approved");
  if (approve) await approve.click();
  else {
    await page.locator("#agent-input").fill("如何听辨底鼓的起音和尾音？");
    await zone.getByRole("button", { name: "发送", exact: true }).click();
  }
  await expect.poll(() => calls).toEqual(expected);
  if (streaming) {
    await expect(message).toHaveText(first);
    await expect(message).toBeVisible();
    await expect(message).toBeInViewport();
    mark("first-visible");
  } else {
    await expect(zone.locator(".agent-stage")).toBeVisible();
    await expect(zone).not.toContainText(first);
    await expect(zone.locator('[data-stage="answering"]')).toHaveCount(0);
    mark("waiting-without-delta");
  }
  await check();
  const counts = await monitor.evaluate((read) => read());
  expect(counts).toEqual({ tools: 0, writes: 0 });
  await evidence(page, streaming ? message : zone.locator(".agent-stage"), "before-release", counts);
  expect(upstream.ended()).toBe(false);
  mark("release");
  upstream.release();
  const result = await response;
  expect(result.headers()["content-type"]).toContain(streaming ? "text/event-stream" : "application/json");
  const req = result.request();
  expect(req.headers().authorization).toBeUndefined();
  expect(req.postDataJSON().model).toBe(model);
  expect(req.postData()).not.toMatch(/\.wav|samplesPerChannel|Float32Array|audio\/|fileName|Melodic Dubstep/);
  if (live) {
    const facts = JSON.parse(req.postDataJSON().messages[1].content.split("\n")[0]);
    expect(Object.keys(facts).sort()).toEqual(["rmsDb", "text"]);
    expect(Number.isFinite(facts.rmsDb)).toBe(true);
    await expect(zone.getByText("正在等待在线回复")).toHaveCount(0);
  } else await expect(zone).toHaveAttribute("data-mode", "online");
  await expect(message).toHaveCount(1);
  await expect(message).toHaveText(reply);
  await expect(message).toBeVisible();
  await expect(zone).not.toContainText(/\{"reply"|\[DONE\]|"choices"/);
  expect(requests).toEqual(expected);
  expect(calls).toEqual(expected);
  await check();
  expect(await monitor.evaluate((read) => read())).toEqual(counts);
  mark("final-visible");
  await evidence(page, message, "final", { requests, calls, ...counts });
  await test
    .info()
    .attach("A01-timeline.json", { body: JSON.stringify({ scenario, timeline }), contentType: "application/json" });
}
