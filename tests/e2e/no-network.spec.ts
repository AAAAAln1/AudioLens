import path from "node:path";
import { expect, test } from "@playwright/test";
import { enterParameters, openApp } from "./helpers";

test.setTimeout(240000);

test("no-network: 全流程零外部请求", async ({ page, baseURL }) => {
  if (!baseURL) throw new Error("缺少本机测试地址");
  const origin = new URL(baseURL).origin;
  const externalRequests: string[] = [];
  const videoRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/\/ffmpeg(?:-core|\.worker)-/.test(path)) videoRequests.push(path);
  });
  // 在连接建立前拦截，覆盖同一上下文的所有页面和工作线程。
  await page.context().routeWebSocket("**/*", (socket) => {
    externalRequests.push(new URL(socket.url()).origin);
    return socket.close();
  });
  await page.context().route("**/*", (route) => {
    const url = route.request().url();
    if (new URL(url).origin !== origin) {
      externalRequests.push(url);
      return route.abort();
    }
    return route.continue();
  });
  await page.addInitScript({
    content: `
      window.__networkAudit = { fetch: [], xhr: [], websocket: [] };
      const originalFetch = window.fetch.bind(window);
      window.fetch = function (input, init) {
        const url = new URL(input instanceof Request ? input.url : input, document.baseURI);
        if (url.origin !== location.origin) {
          window.__networkAudit.fetch.push(url.href);
        }
        return originalFetch(input, init);
      };
      const originalOpen = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (method, url) {
        const target = new URL(url, document.baseURI);
        if (target.origin !== location.origin) {
          window.__networkAudit.xhr.push(target.href);
        }
        return originalOpen.apply(this, arguments);
      };
      const OriginalWebSocket = window.WebSocket;
      window.WebSocket = function (url, protocols) {
        const target = new URL(url, document.baseURI);
        if (target.origin.replace(/^ws/, "http") !== location.origin) {
          window.__networkAudit.websocket.push(target.href);
        }
        return new OriginalWebSocket(url, protocols);
      };
      window.WebSocket.prototype = OriginalWebSocket.prototype;
    `,
  });

  await openApp(page);
  await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await enterParameters(page);
  await page.getByTestId("preset-card-vocal-clarity").click();
  await page.getByRole("radio", { name: "强", exact: true }).click();
  await page.getByRole("button", { name: "一键增强", exact: true }).click();
  await expect(page.getByRole("heading", { name: "处理前后对比", level: 2 })).toBeVisible();
  const download = page.getByRole("button", { name: "下载 WAV", exact: true }).first();
  await expect(download).toBeVisible();
  await expect(download).toBeEnabled();

  const audit = await page.evaluate(() => {
    const value = (window as unknown as { __networkAudit?: { fetch: string[]; xhr: string[]; websocket: string[] } })
      .__networkAudit;
    if (!value) throw new Error("未启用网络记录");
    return value;
  });
  expect(audit.fetch).toEqual([]);
  expect(audit.xhr).toEqual([]);
  expect(audit.websocket).toEqual([]);
  expect(externalRequests).toEqual([]);
  expect(videoRequests).toEqual([]);
});
