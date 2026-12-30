import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { openApp } from "../e2e/helpers";
import { commitPreview, expectEdmExecution, observeIsolation, undoOnce } from "./agent-audition";

const alpha = { name: "听诊甲", id: "lens-alpha", key: "sk-FAKE-lens-alpha", path: "/alpha/v1" };
const beta = { name: "听诊乙", id: "lens-beta", key: "sk-FAKE-lens-beta", path: "/beta/v1" };
const models = [alpha, beta];
const question = "把响度调到 -14 LUFS";
const consultationRules =
  "你是 AudioLens 音频顾问。当前未导入音频，仅提供中文只读咨询。可以解释原理和操作步骤，" +
  '不得声称已分析或处理音频，不得调用工具或生成操作计划。只返回 JSON 对象 {"reply":"中文回答"}。';
const consultation = [
  { role: "system", content: consultationRules },
  { role: "user", content: `${question}\n\n${consultationRules}` },
];
const followUp = "如何听辨底鼓？";
const followUpReply = "先在低音量下听鼓点。";
const tuning = "增强电音底鼓";
const advice = "请先测量整段节目的综合响度。";
const suggestion = "等响试听底鼓的起音和延音。";

test.beforeEach(async ({ request, baseURL }) => {
  const response = await request.post("/api/agent/models", {
    headers: { Origin: new URL(baseURL!).origin },
    data: { action: "list" },
  });
  expect(response.ok()).toBe(true);
  expect((await response.json()).storage).toBe("session");
});

function containsKey(text: string) {
  return models.some(({ key }) => text.includes(key));
}

async function startUpstream() {
  const calls: Array<{
    path: string;
    model: string;
    authorized: boolean;
    messages: unknown;
    leaked: boolean;
    effort: unknown;
  }> = [];
  const server = createServer(async (request, response) => {
    try {
      const path = request.url ?? "";
      if (request.method === "GET" && path === `${alpha.path}/models`) {
        if (request.headers.authorization !== `Bearer ${alpha.key}`) {
          response.writeHead(401).end();
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: alpha.id }, { id: "lens-alternate" }] }));
        return;
      }
      const target = models.find((model) => path === `${model.path}/chat/completions`);
      if (!target || request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      let raw = "";
      for await (const chunk of request.setEncoding("utf8")) raw += chunk;
      const { model, messages, reasoning_effort: effort } = JSON.parse(raw);
      const { authorization, ...headers } = request.headers;
      const authorized = authorization === `Bearer ${target.key}`;
      calls.push({ path, model, authorized, messages, effort, leaked: containsKey(raw + JSON.stringify(headers)) });
      if (!authorized || model !== target.id) {
        response.writeHead(401).end();
        return;
      }
      // 故意向无音频咨询返回可执行计划，验证应用只采纳文字回复。
      // 连通性探测没有工作室快照，只有真实调音请求才下发片段渲染计划。
      const first = String(messages[1]?.content ?? "").split("\n")[0]!;
      const facts = first.startsWith("{") ? JSON.parse(first) : {};
      // 无音频咨询仅发送问题和只读约束，不附加工作室快照。
      const result =
        first === question
          ? {
              reply: advice,
              goal: {
                type: "loudness",
                target: { lufs: -14, truePeakDbtp: -1 },
                tolerance: { lufs: 0.3, truePeakDbtp: 0.1 },
                constraints: ["no_clipping", "no_nan"],
                measurable: true,
              },
              plan: {
                mode: "direct",
                steps: [
                  {
                    stepId: "adjust",
                    tool: "apply_params",
                    args: { params: { "loudness.targetLufs": -14 } },
                    reason: "调整响度",
                    requiresApproval: false,
                  },
                ],
              },
            }
          : facts.request === tuning && facts.currentState?.hasAudio
            ? {
                reply: suggestion,
                plan: {
                  mode: "tools",
                  steps: [
                    {
                      stepId: "kick",
                      tool: "render_preview",
                      args: {
                        present: true,
                        variants: [{ params: { "transient.enabled": true, "transient.attackDb": 2 } }],
                      },
                    },
                  ],
                },
              }
            : { reply: first === followUp ? followUpReply : suggestion };
      const message = { role: "assistant", content: JSON.stringify(result) };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ model, choices: [{ index: 0, message, finish_reason: "stop" }] }));
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("未取得本地模拟上游端口");
  return { server, calls, origin: `http://127.0.0.1:${address.port}` };
}

async function showAgent(page: Page) {
  const studio = page.getByTestId("open-studio");
  const zone = page.locator(".agent-zone");
  const toggle = page.locator('[data-testid="agent-toggle"]:visible, [data-testid="agent-fab"]:visible');
  await expect(studio.or(toggle).or(zone).first()).toBeVisible();
  if (await studio.isVisible()) await studio.click();
  if (!(await zone.isVisible())) await toggle.first().click();
  await expect(zone).toBeVisible();
}

async function expectPrivateStorage(page: Page) {
  const state = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.body.innerText]));
  expect(containsKey(state)).toBe(false);
}

function waitForModelAction(page: Page, action: "verifySave" | "save" | "delete") {
  // 打开选择器和设置都会触发 list，不能仅按 URL 等待写操作。
  return page.waitForResponse((response) => {
    const request = response.request();
    return (
      new URL(response.url()).pathname === "/api/agent/models" &&
      request.method() === "POST" &&
      request.postDataJSON()?.action === action
    );
  });
}

test("自定义模型切换与刷新保留独立密钥，无音频只读，样片可调音，支持编辑和删除", async ({ page }) => {
  const { server, origin, calls } = await startUpstream();
  const picker = page.getByTestId("model-picker");
  const add = page.getByTestId("model-add");
  const zone = page.locator(".agent-zone");
  const transactions = page.locator('[data-testid^="agent-transaction-"]');
  const key = page.getByTestId("model-key");
  const name = page.getByTestId("model-name");
  const renamed = "听诊乙改名";
  const created = new Set<string>();

  async function openList() {
    if (!(await add.isVisible())) await picker.click();
    await expect(add).toBeVisible();
  }

  async function save(editing = false) {
    const saved = waitForModelAction(page, "verifySave");
    await page.getByTestId("model-submit").click();
    const response = await saved;
    expect(response.ok()).toBe(true);
    const catalog = await response.json();
    for (const profile of catalog.models) {
      if (models.some(({ path }) => profile.url === origin + path)) created.add(profile.id);
    }
    expect(containsKey(JSON.stringify(catalog))).toBe(false);
    await expect(name).toBeHidden();
    if (!editing) await expect(add).toBeHidden();
    await expectPrivateStorage(page);
  }

  async function select(label: string) {
    await openList();
    await page.locator(".model-popup").getByText(label, { exact: true }).click();
    await expect(add).toBeHidden();
    await expect(picker).toContainText(label);
  }

  async function openMenu(label: string) {
    await openList();
    // 从名称定位同一行的操作菜单，避免依赖模型排序。
    const row = page.getByText(label, { exact: true }).locator('xpath=ancestor::*[.//*[@data-testid="model-menu"]][1]');
    await row.getByTestId("model-menu").click();
  }

  async function send(text: string, target: typeof alpha) {
    const before = calls.length;
    const pending = page.waitForResponse("/api/agent");
    await zone.locator("#agent-input").fill(text);
    await zone.getByRole("button", { name: "发送", exact: true }).click();
    const response = await pending;
    const request = response.request();
    expect(request.headers().authorization).toBeUndefined();
    expect(containsKey(JSON.stringify(request.headers()) + request.postData() + (await response.text()))).toBe(false);
    expect(response.ok()).toBe(true);
    expect(calls).toHaveLength(before + 1);
    const call = calls[before]!;
    expect(call).toMatchObject({
      path: `${target.path}/chat/completions`,
      model: target.id,
      authorized: true,
      leaked: false,
    });
    await expect(zone).toHaveAttribute("data-mode", text === question ? "degraded" : "online");
    return call.messages;
  }

  try {
    await openApp(page);
    await showAgent(page);
    for (const model of models) {
      await openList();
      await add.click();
      await page.getByTestId("model-url").fill(origin + model.path);
      await expect(key).toHaveValue("");
      await key.fill(model.key);
      if (model === alpha) {
        await page.locator(".model-editor__eye").click();
        await expect(key).toHaveAttribute("type", "text");
        await page.evaluate(() => window.dispatchEvent(new Event("blur")));
        await expect(key).toHaveAttribute("type", "password");
        await expect(key).toHaveValue(model.key);
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
        await expect(key).toHaveValue("");
        await key.fill(model.key);
        await page.getByTestId("model-discover").click();
        await expect(page.getByTestId("model-id").locator("option")).toHaveCount(3);
        await page.getByTestId("model-id").selectOption(model.id);
        expect(calls).toHaveLength(0);
      } else {
        await page.getByTestId("model-discover").click();
        await expect(page.locator(".model-form").getByRole("alert")).toContainText("手动填写");
        await page.getByTestId("model-id").fill(model.id);
      }
      await name.fill(model.name);
      await save();
      await expect(picker).toContainText(model.name);
    }

    await select(alpha.name);
    await openList();
    await expect(page.locator(".model-popup").getByRole("button", { name: /听诊甲/, pressed: true })).toBeVisible();
    await page.locator(".model-popup").getByRole("button", { name: "中", exact: true }).click();
    await page.reload();
    await showAgent(page);
    await expect(picker).toContainText(alpha.name);
    await expectPrivateStorage(page);
    expect(await send(question, alpha)).toEqual(consultation);
    await expect(zone).toContainText(advice);
    expect(calls.at(-1)?.effort).toBe("medium");
    await expect(transactions).toHaveCount(0);
    await expect(page.getByTestId("agent-pending")).toHaveCount(0);
    await expect(page.getByTestId("process-chain")).toHaveCount(0);

    // 越权计划被拒绝后，纯文字咨询仍可正常在线回答。
    await send(followUp, alpha);
    await expect(zone).toContainText(followUpReply);
    await openMenu(beta.name);
    await page.getByTestId("model-edit").click();
    await expect(name).toHaveValue(beta.name);
    await expect(key).toHaveValue("");
    await name.fill(renamed);
    await save(true);
    if ((await picker.innerText()).includes(renamed)) await select(alpha.name);
    await select(renamed);
    await expect(picker).toContainText(renamed);
    await zone.getByRole("button", { name: "用内置样片试试" }).click();
    await expect(zone.locator(".cat-deck__wave i")).toHaveCount(56, { timeout: 30000 });
    // 波形先于诊断完成，底鼓评估目标需要全曲测量结果。
    await expect(page.locator(".diagnosis-summary")).toBeVisible({ timeout: 60000 });
    const check = await observeIsolation(page);
    const messages = JSON.stringify(await send(tuning, beta));
    expect(messages).toContain(tuning);
    expect(messages).not.toMatch(/\.wav|\.mp4|samplesPerChannel|Float32Array|audio\/|video\/|fileName/);
    await expect(zone).toContainText(suggestion);
    await commitPreview(page, check);
    await page.getByRole("button", { name: "指标与处理记录" }).click();
    await expect(page.getByTestId("process-chain")).toBeVisible({ timeout: 60000 });
    await page.locator(".stage-log summary").click();
    await expect(page.locator(".stage-log li").first()).toBeVisible();
    await expectEdmExecution(page);
    await undoOnce(page);

    await select(alpha.name);
    await openMenu(renamed);
    await page.getByTestId("model-delete").click();
    const deleted = waitForModelAction(page, "delete");
    await page.getByTestId("model-confirm-delete").click();
    const response = await deleted;
    expect(response.ok()).toBe(true);
    const catalog = await response.json();
    expect(containsKey(JSON.stringify(catalog))).toBe(false);
    expect(catalog.models.map((model: { url: string }) => model.url)).not.toContain(origin + beta.path);
    expect(catalog.models.map((model: { url: string }) => model.url)).toContain(origin + alpha.path);
    for (const id of created) {
      if (!catalog.models.some((model: { id: string }) => model.id === id)) created.delete(id);
    }
    await expect(page.getByTestId("model-confirm-delete")).toBeHidden();
    await page.reload();
    await showAgent(page);
    await expect(picker).toContainText(alpha.name);
    await openList();
    await expect(page.getByText(renamed, { exact: true })).toHaveCount(0);
    await expect(page.getByText(beta.name, { exact: true })).toHaveCount(0);
    await expectPrivateStorage(page);
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
    // 产品预览由多个用例共享，只清除本次回环端口对应的测试模型。
    for (const id of created) {
      const response = await page.request.post("/api/agent/models", {
        headers: { Origin: new URL(page.url()).origin },
        data: { action: "delete", id },
      });
      expect(response.ok()).toBe(true);
    }
  }
});

test("390×844 添加模型：401 不保存，仅保存不访问上游，切换保留咨询草稿，删除当前模型回退离线", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  await showAgent(page);
  const picker = page.getByTestId("model-picker");
  const popup = page.locator(".model-popup");
  const dialog = page.locator(".settings-dialog");
  const key = dialog.getByTestId("model-key");
  const submit = dialog.getByTestId("model-submit");
  const zone = page.locator(".agent-zone");
  const input = zone.locator("#agent-input");
  const { server, origin, calls } = await startUpstream();
  const headers = { Origin: new URL(page.url()).origin };
  const route = "/api/agent/models";
  // 也统计未命中 chat/completions 的请求，避免漏掉额外的连通性探测。
  let upstreamRequests = 0;
  server.on("request", () => upstreamRequests++);

  async function listOwnModels() {
    const response = await page.request.post(route, { headers, data: { action: "list" } });
    expect(response.ok()).toBe(true);
    const catalog: { models: Array<{ id: string; url: string; name: string }> } = await response.json();
    expect(containsKey(JSON.stringify(catalog))).toBe(false);
    return catalog.models.filter((item) => models.some(({ path }) => item.url === origin + path));
  }

  async function addModel(model: typeof alpha, token: string) {
    await picker.click();
    await popup.getByTestId("model-add").click();
    await dialog.getByTestId("model-url").fill(origin + model.path);
    await dialog.getByTestId("model-id").fill(model.id);
    await dialog.getByTestId("model-name").fill(model.name);
    await key.fill(token);
    await expect(dialog).toBeInViewport({ ratio: 0.99 });
    await expect(submit).toBeInViewport({ ratio: 0.99 });
  }

  try {
    // 故意用乙的测试密钥验证甲，检查真实上游拒绝后目录仍为空。
    await addModel(alpha, beta.key);
    const rejected = waitForModelAction(page, "verifySave");
    await submit.click();
    const failure = await rejected;
    expect(failure.status()).toBe(401);
    expect(await failure.json()).toEqual({ error: "UPSTREAM" });
    await expect(dialog.getByRole("alert")).toContainText(/认证失败.*401/);
    await expect(dialog.getByTestId("model-name")).toHaveValue(alpha.name);
    expect(calls).toMatchObject([
      { path: `${alpha.path}/chat/completions`, model: alpha.id, authorized: false, leaked: false },
    ]);
    expect(await listOwnModels()).toEqual([]);
    await expectPrivateStorage(page);

    await key.fill(alpha.key);
    const verified = waitForModelAction(page, "verifySave");
    await submit.click();
    expect((await verified).ok()).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(picker).toContainText(alpha.name);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ model: alpha.id, authorized: true, leaked: false });

    await addModel(beta, beta.key);
    const beforeSave = upstreamRequests;
    const saved = waitForModelAction(page, "save");
    await dialog.getByRole("button", { name: "仅保存", exact: true }).click();
    expect((await saved).ok()).toBe(true);
    await expect(dialog.getByText(beta.name, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: /听诊甲/, pressed: true })).toBeVisible();
    const savedUrls = (await listOwnModels()).map(({ url }) => url);
    expect(savedUrls.sort()).toEqual(models.map(({ path }) => origin + path).sort());
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(picker).toContainText(alpha.name);
    expect(upstreamRequests).toBe(beforeSave);

    await input.fill(question);
    await picker.click();
    await popup.getByText(beta.name, { exact: true }).click();
    await expect(picker).toContainText(beta.name);
    await expect(input).toHaveValue(question);
    expect(upstreamRequests).toBe(beforeSave);
    expect(calls).toHaveLength(2);

    // 直接发送保留的草稿，避免重新填充掩盖切换时丢失输入的问题。
    const pending = page.waitForResponse("/api/agent");
    await zone.getByRole("button", { name: "发送", exact: true }).click();
    const reply = await pending;
    expect(reply.ok()).toBe(true);
    const request = reply.request();
    expect(request.headers().authorization).toBeUndefined();
    expect(containsKey(JSON.stringify(request.headers()) + request.postData() + (await reply.text()))).toBe(false);
    await expect(zone).toContainText(advice);
    await expect(zone).toHaveAttribute("data-mode", "degraded");
    await expect(input).toHaveValue("");
    expect(calls).toHaveLength(3);
    expect(calls[2]).toMatchObject({
      path: `${beta.path}/chat/completions`,
      model: beta.id,
      authorized: true,
      leaked: false,
    });
    expect(calls[2]?.messages).toEqual(consultation);
    await expect(page.locator('[data-testid^="agent-transaction-"]')).toHaveCount(0);
    await expect(page.getByTestId("agent-pending")).toHaveCount(0);

    await input.fill(followUp);
    await zone.getByRole("button", { name: "发送", exact: true }).click();
    await expect(zone).toHaveAttribute("data-mode", "online");
    await expect(zone).toContainText(followUpReply);
    expect(calls).toHaveLength(4);
    expect(calls[3]).toMatchObject({ model: beta.id, authorized: true, leaked: false });
    const beforeDelete = upstreamRequests;
    await picker.click();
    const current = popup.locator(".model-row").filter({ has: page.getByText(beta.name, { exact: true }) });
    await expect(current.getByRole("button", { pressed: true })).toBeVisible();
    await current.getByTestId("model-menu").click();
    await current.getByTestId("model-delete").click();
    const deleted = waitForModelAction(page, "delete");
    await current.getByTestId("model-confirm-delete").click();
    expect((await deleted).ok()).toBe(true);
    await expect(current).toHaveCount(0);
    await expect(zone).toHaveAttribute("data-mode", "offline");
    await expect(input).toBeDisabled();
    await expect(picker).toHaveAttribute("title", "选择模型");
    expect(await listOwnModels()).toMatchObject([{ name: alpha.name, url: origin + alpha.path }]);
    await page.reload();
    await showAgent(page);
    await picker.click();
    await expect(popup.getByText(alpha.name, { exact: true })).toBeVisible();
    await expect(popup.getByText(beta.name, { exact: true })).toHaveCount(0);
    await expect(popup.getByText("当前离线，仅在本机调音")).toBeVisible();
    await expect(popup.getByRole("button", { pressed: true })).toHaveCount(0);
    await expect(zone).toHaveAttribute("data-mode", "offline");
    expect(upstreamRequests).toBe(beforeDelete);
    await expectPrivateStorage(page);
  } finally {
    // 即使验证失败时发生意外写入，也仅清理本次隔离上游对应的记录。
    try {
      for (const { id } of await listOwnModels()) {
        const response = await page.request.post(route, { headers, data: { action: "delete", id } });
        expect(response.ok()).toBe(true);
      }
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  }
});
