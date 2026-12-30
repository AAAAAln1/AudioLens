import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { isCustomModel, type ModelCatalog } from "../../src/core/llm/models";
import { openApp } from "../e2e/helpers";

test("听诊推荐关联样片问题，遵循确认开关并保留未发送草稿", async ({ page }) => {
  await openApp(page);
  await page.getByTestId("open-studio").click();
  const zone = page.locator(".agent-zone");
  if (!(await zone.isVisible())) await page.getByTestId("agent-toggle").click();
  await zone.getByRole("button", { name: "用内置样片试试" }).click();
  await expect(zone.locator(".cat-level__tip")).toContainText("声音发闷", { timeout: 30000 });
  await expect(zone.locator(".cat-bands")).toContainText("150–400 Hz");
  await expect(zone.locator(".cat-bands i")).toHaveCount(17);
  await expect(zone.locator(".cat-bands i.highlighted").first()).toBeAttached();
  await zone.getByRole("switch", { name: "执行前确认" }).click();
  const draft = zone.locator("textarea");
  await draft.fill("稍后再调整人声");
  const action = zone.getByTestId("agent-recommendation");
  await expect(action).toContainText("查看方案 · 减轻闷感");
  await action.click();
  await expect(zone).toContainText("减轻闷感，让声音更清楚");
  await expect(zone.getByTestId("agent-select-1")).toBeEnabled();
  await expect(zone.locator('[data-testid^="agent-transaction-"]')).toHaveCount(0);
  await expect(draft).toHaveValue("稍后再调整人声");
  await zone.getByTestId("agent-reject-none").click();
  await expect(zone.getByTestId("agent-apply-whole")).toHaveCount(0);
  await expect(zone.locator('[data-testid^="agent-transaction-"]')).toHaveCount(0);
  await expect(draft).toHaveValue("稍后再调整人声");
});

async function showAgent(page: Page) {
  const studio = page.getByTestId("open-studio");
  const zone = page.locator(".agent-zone");
  const toggle = page.locator('[data-testid="agent-toggle"]:visible, [data-testid="agent-fab"]:visible');
  await expect(studio.or(toggle).or(zone).first()).toBeVisible();
  if (await studio.isVisible()) await studio.click();
  if (!(await zone.isVisible())) await toggle.first().click();
  await expect(zone).toBeVisible();
  return zone;
}

async function runtimePanel(page: Page) {
  await page.getByRole("button", { name: "调音助手设置" }).click();
  await page.getByRole("button", { name: "助手参数" }).click();
  const panel = page.getByTestId("agent-status");
  await expect(panel).toBeVisible();
  await expect(panel.locator('input[type="password"], [name="key"], select')).toHaveCount(0);
  await expect(panel.locator("input")).toHaveCount(5);
  return panel;
}

const limits = { timeoutMs: 42000, maxTurns: 0, maxIterations: 32, maxToolCalls: 128, maxRetries: 10 };

async function saveLimits(page: Page) {
  const panel = await runtimePanel(page);
  const save = panel.getByRole("button", { name: "保存参数" });
  const previous = await page.evaluate(() => localStorage.getItem("audiolens.agent.v1"));
  for (const [field, value] of Object.entries(limits)) {
    const input = panel.locator(`input[name="${field}"]`);
    if (field === "maxTurns") await expect(input).toHaveAttribute("min", "0");
    else if (field !== "timeoutMs") await expect(input).toHaveAttribute("max", String(value));
    await input.fill(String(field === "timeoutMs" ? 0 : field === "maxTurns" ? -1 : value + 1));
    await save.click();
    await expect(panel.locator("input:invalid")).toHaveAttribute("name", field);
    expect(await page.evaluate(() => localStorage.getItem("audiolens.agent.v1"))).toBe(previous);
    await input.fill(String(value));
  }
  await save.click();
  await expect(panel.getByRole("status")).toContainText("已保存");
  await page.keyboard.press("Escape");
}

test("无密钥连接测试、运行参数校验和刷新恢复，轮数为 0 时连续咨询超过四轮", async ({ page, baseURL }) => {
  if (!baseURL) throw new Error("需要产品测试的 baseURL");
  const headers = { Origin: new URL(baseURL).origin };
  async function catalog(data: { action: "list" } | { action: "delete"; id: string }) {
    const result = await page.request.post("/api/agent/models", { headers, data });
    expect(result.ok()).toBe(true);
    const body: ModelCatalog = await result.json();
    expect(body.storage).toBe("session");
    return body.models;
  }
  const before = new Set((await catalog({ action: "list" })).map(({ id }) => id));
  const modelId = `settings-${randomUUID()}`;
  const histories: Array<Array<{ role: string; content: string }>> = [];
  const calls: Array<{ model: string; reasoning_effort: string; privateData: boolean; probe: boolean }> = [];
  // 仅在运行本用例时提供本机上游，让连接测试与对话经过同一个产品网关。
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      let raw = "";
      for await (const chunk of request.setEncoding("utf8")) raw += chunk;
      const { model, reasoning_effort, messages } = JSON.parse(raw);
      const privateData =
        !!request.headers.authorization ||
        /oc_sk_|\.wav|\.mp4|samplesPerChannel|Float32Array|audio\/|video\/|fileName/.test(raw);
      const probe = messages[1]?.content === "测试连接";
      if (!probe) histories.push(messages);
      calls.push({ model, reasoning_effort, privateData, probe });
      const reply = probe ? "连接成功" : `第${calls.length - 1}轮听一听底鼓起音。`;
      const message = { role: "assistant", content: JSON.stringify({ reply }) };
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ model, choices: [{ index: 0, message, finish_reason: "stop" }] }));
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("未取得测试上游端口");
  const url = `http://127.0.0.1:${address.port}/v1`;
  const owned = async () =>
    (await catalog({ action: "list" })).filter(
      (item) => !before.has(item.id) && item.modelId === modelId && item.url === url,
    );
  try {
    await openApp(page);
    const zone = await showAgent(page);
    const picker = page.getByTestId("model-picker");
    await picker.click();
    await page.getByTestId("model-add").click();
    await page.getByTestId("model-url").fill(url);
    await expect(page.getByTestId("model-key")).toHaveValue("");
    await page.getByTestId("model-id").fill(modelId);
    await page.getByTestId("model-name").fill("运行参数测试");
    await page.getByRole("button", { name: "高级设置", exact: true }).click();
    await page.getByRole("button", { name: "最大", exact: true }).click();
    await page.getByTestId("model-submit").click();
    await expect(picker).toContainText("运行参数测试");
    const profiles = await owned();
    expect(profiles).toHaveLength(1);
    const profile = profiles[0]!;
    expect(isCustomModel(profile.id)).toBe(true);
    expect(profile).toMatchObject({ hasKey: false, effort: "max" });
    expect(calls).toEqual([{ model: modelId, reasoning_effort: "max", privateData: false, probe: true }]);
    await expect(zone).toHaveAttribute("data-mode", "configured");
    await saveLimits(page);
    const config = await page.evaluate(() => JSON.parse(localStorage.getItem("audiolens.agent.v1") ?? "null"));
    expect(config).toEqual({
      ...limits,
      schemaVersion: 1,
      enabled: true,
      endpoint: "/api/agent",
      model: profile.id,
      reasoningEffort: "max",
    });
    const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    expect(stored).not.toMatch(/oc_sk_|apiKey|authorization/i);
    expect(stored).not.toContain(url);
    await page.reload();
    await showAgent(page);
    await expect(picker).toContainText("运行参数测试");
    await expect(picker).toContainText("最大");
    const panel = await runtimePanel(page);
    for (const [field, value] of Object.entries(limits)) {
      await expect(panel.locator(`input[name="${field}"]`)).toHaveValue(String(value));
    }
    await page.keyboard.press("Escape");
    await zone.getByRole("button", { name: "用内置样片试试" }).click();
    await expect(zone.locator(".cat-deck__wave i")).toHaveCount(56, { timeout: 30000 });
    await zone.getByText("试听原声").click();
    await zone.getByText("暂停原声").click();
    await zone.getByTestId("agent-templates").getByText("别太刺耳").click();
    await expect(zone.locator("textarea")).toHaveValue("别太刺耳");
    expect(calls).toHaveLength(1);
    for (let turn = 1; turn <= 5; turn++) {
      const pending = page.waitForRequest("/api/agent");
      await zone.locator("textarea").fill("如何增强电音底鼓？");
      await zone.getByRole("button", { name: "发送", exact: true }).click();
      const request = await pending;
      expect(request.headers().authorization).toBeUndefined();
      expect(request.postData()).not.toMatch(
        /oc_sk_|\.wav|\.mp4|samplesPerChannel|Float32Array|audio\/|video\/|fileName/,
      );
      expect(request.postDataJSON()).toMatchObject({ model: profile.id, reasoningEffort: "max" });
      await expect(zone).toContainText(`第${turn}轮听一听底鼓起音。`);
      await expect(zone).toHaveAttribute("data-mode", "online");
      expect(calls).toHaveLength(turn + 1);
      const history = histories[turn - 1]!;
      expect(history).toHaveLength(2 * turn);
      expect(history[0]?.role).toBe("system");
      for (let index = 1; index < turn; index++) {
        expect(history[index * 2 - 1]?.role).toBe("user");
        expect(history[index * 2]?.role).toBe("assistant");
        expect(JSON.parse(history[index * 2]!.content).reply).toBe(`第${index}轮听一听底鼓起音。`);
      }
      expect(history.at(-1)?.role).toBe("user");
      expect(calls[turn]).toEqual({ model: modelId, reasoning_effort: "max", privateData: false, probe: false });
    }
    await expect(zone.locator('[data-testid^="agent-transaction-"]')).toHaveCount(0);
    await expect(zone.getByTestId("agent-pending")).toHaveCount(0);
  } finally {
    server.close();
    for (const { id } of await owned()) await catalog({ action: "delete", id });
  }
});
