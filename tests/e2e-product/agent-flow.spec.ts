import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { isCustomModel, type ModelCatalog } from "../../src/core/llm/models";
import { loadFixtureAndDiagnose } from "../e2e/helpers";

const EDM_REQUEST = "增强电音底鼓";

async function openAgent(page: Page): Promise<void> {
  await loadFixtureAndDiagnose(page);
  await expect(page.getByText("诊断结果").first()).toBeVisible({ timeout: 30000 });
  // 宽屏下助手可能已展开，避免再次点击将它收起。
  const toggle = page.getByTestId("agent-toggle");
  if ((await toggle.getAttribute("aria-expanded")) === "false") {
    await toggle.click();
  }
  await expect(page.locator("#agent-input")).toBeVisible();
}

async function send(page: Page, text: string): Promise<void> {
  await page.locator("#agent-input").fill(text);
  await page.getByRole("button", { name: "发送", exact: true }).click();
}

function transactions(page: Page) {
  return page.locator('[data-testid^="agent-transaction-"]');
}

async function expectNoExecution(page: Page): Promise<void> {
  await expect(transactions(page)).toHaveCount(0);
  await expect(page.getByTestId("process-chain")).toHaveCount(0);
}

async function expectEdmExecution(page: Page): Promise<void> {
  const transaction = transactions(page);
  await expect(transaction).toHaveCount(1, { timeout: 120000 });
  await expect(transaction).toBeVisible();
  await expect(transaction).toContainText("transient.attackDb");
  await expect(transaction).toContainText("sub20to90Db", { timeout: 60000 });
  await expect(transaction).toContainText("crestDb");
  await expect(page.getByRole("heading", { name: "处理前后对比", level: 2 })).toBeVisible({ timeout: 60000 });
  await expect(page.getByTestId("process-chain")).toContainText("19");
  await expect(page.getByTestId("agent-pending")).toHaveCount(0);
}

test("agent: 可逆参数直接执行、事务、评估与撤销", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });
  await openAgent(page);
  await send(page, "让声音更清晰一点，别太刺耳");
  await expect(page.locator('[data-testid^="agent-transaction-"]').first()).toBeVisible({ timeout: 120000 });
  await expect(page.getByText("处理前后对比").first()).toBeVisible({ timeout: 60000 });
  await expect(page.getByTestId("process-chain")).toContainText("19");
  const undo = page.getByRole("button", { name: "撤销本次修改" }).first();
  await expect(undo).toBeVisible();
  await undo.click();
  await expect(page.getByText("已撤销本次修改").first()).toBeVisible();
  expect(consoleErrors).toEqual([]);
});

test("agent: 执行前确认模式拒绝后无副作用", async ({ page }) => {
  await openAgent(page);
  await page.getByRole("switch", { name: "执行前确认" }).click();
  await send(page, "让声音更清楚一点");
  await expect(page.getByTestId("agent-pending")).toBeVisible({ timeout: 30000 });
  // 补丁建议条也提供「拒绝」，这里点待确认卡内的按钮（同一处理函数）。
  await page.getByTestId("agent-pending-reject").click();
  await expect(page.getByText("已拒绝本次参数调整").first()).toBeVisible();
  await expect(page.getByTestId("agent-pending")).toHaveCount(0);
  await expectNoExecution(page);
});

test("agent: 技能只读分析提供测量依据，不生成提案或事务", async ({ page }) => {
  await openAgent(page);
  await send(page, "只分析如何增强电音底鼓，不修改参数");
  const reply = page.locator('[data-role="agent"]').filter({ hasText: "本轮仅分析，未修改参数" });
  await expect(reply).toBeVisible();
  await expect(reply).toContainText("「电音瞬态与次低频」");
  await expect(reply).toContainText(/20–90 Hz 相对能量 -?\d+\.\d{2} dB/);
  await expect(page.getByTestId("agent-pending")).toHaveCount(0);
  await expectNoExecution(page);
});

test("agent: 技能按本轮要求等待确认，批准后执行一次", async ({ page }) => {
  await openAgent(page);
  await send(page, `${EDM_REQUEST}，先问我确认`);
  const pending = page.getByTestId("agent-pending");
  await expect(pending).toBeVisible({ timeout: 30000 });
  await expect(pending).toContainText(EDM_REQUEST);
  await expect(pending.getByRole("listitem").first()).toBeVisible();
  await expectNoExecution(page);
  await page.getByTestId("agent-pending-apply").click();
  await expectEdmExecution(page);
});

test("agent: 技能直接执行并复测，撤销后该事务不可重复撤销", async ({ page }) => {
  await openAgent(page);
  await send(page, EDM_REQUEST);
  await expectEdmExecution(page);
  const undo = transactions(page).getByRole("button", { name: "撤销本次修改" });
  await undo.click();
  await expect(page.getByText("已撤销本次修改").first()).toBeVisible();
  await expect(transactions(page)).toHaveCount(1);
  await expect(undo).toHaveCount(0);
});

const online = test.extend<{ model: string }>({
  model: async ({ page, baseURL }, use) => {
    if (!baseURL) throw new Error("需要产品测试的 baseURL");
    const headers = { Origin: new URL(baseURL).origin };
    async function catalog(data: Record<string, unknown>) {
      const response = await page.request.post("/api/agent/models", { headers, data });
      expect(response.ok()).toBe(true);
      const result: ModelCatalog = await response.json();
      expect(result.storage).toBe("session");
      return result.models;
    }
    // 写入前确认是产品测试的临时目录，只清理本次注册的 UUID。
    const before = new Set((await catalog({ action: "list" })).map(({ id }) => id));
    const modelId = `flow-${randomUUID()}`;
    const draft = {
      modelId,
      name: modelId,
      url: "http://127.0.0.1:1/v1",
      fullUrl: false,
      jsonMode: false,
      effort: "off",
    };
    const saved = await catalog({ action: "save", draft, key: "" });
    const profile = saved.find((item) => !before.has(item.id) && item.modelId === modelId && item.url === draft.url);
    if (!profile) throw new Error("测试模型未注册");
    try {
      expect(isCustomModel(profile.id)).toBe(true);
      await openAgent(page);
      const picker = page.getByTestId("model-picker");
      await picker.click();
      await page.locator(".model-popup .model-row__choice").filter({ hasText: modelId }).click();
      await expect(picker).toContainText(modelId);
      await expect(page.locator(".agent-zone")).toHaveAttribute("data-mode", "configured");
      await use(profile.id);
    } finally {
      const remaining = await catalog({ action: "delete", id: profile.id });
      expect(remaining.some(({ id }) => id === profile.id)).toBe(false);
    }
  },
});

online("agent: 问候和技能列表不消耗模型请求，模拟在线建议只发送文字与测量摘要", async ({ page, model }) => {
  let calls = 0;
  await page.route("/api/agent", (route) => {
    calls++;
    return route.fulfill({
      json: {
        choices: [{ message: { role: "assistant", content: JSON.stringify({ reply: "等响试听底鼓的起音和延音。" }) } }],
      },
    });
  });
  const zone = page.locator('[data-tour="agent-zone"]');
  const replies = zone.locator('[data-role="agent"]').filter({ hasText: "编码余量与采样间峰值" });
  await send(page, "你好");
  await expect(replies).toHaveCount(1);
  await send(page, "技能列表");
  await expect(replies).toHaveCount(2);
  expect(calls).toBe(0);
  const pending = page.waitForRequest("/api/agent");
  await send(page, "如何增强电音底鼓？");
  const req = await pending;
  expect(req.headers().authorization).toBeUndefined();
  expect(req.postData()).not.toMatch(/oc_sk_|\.wav|samplesPerChannel|Float32Array|audio\/|fileName/);
  const payload = req.postDataJSON();
  expect(payload.model).toBe(model);
  // 首行是结构化 payload；提示约束附在其后（上游可能丢弃 system 消息）。
  expect(Object.keys(JSON.parse(String(payload.messages[1].content).split("\n")[0]!)).sort()).toEqual([
    "decision",
    "metrics",
    "request",
  ]);
  await expect(zone).toHaveAttribute("data-mode", "online");
  await expect(zone).toContainText("听辨建议 · 等响试听底鼓的起音和延音。");
  expect(calls).toBe(1);
  await expectNoExecution(page);
});

online("agent: 模型返回 503 后降级并继续执行本地技能", async ({ page, model }) => {
  await page.route("/api/agent", (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }));
  const zone = page.locator('[data-tour="agent-zone"]');
  await expect(zone).toHaveAttribute("data-mode", "configured");
  const failure = page.waitForResponse("/api/agent");
  await send(page, EDM_REQUEST);
  const response = await failure;
  expect(response.request().method()).toBe("POST");
  expect(response.request().postDataJSON().model).toBe(model);
  expect(response.status()).toBe(503);
  await expect(zone).toHaveAttribute("data-mode", "degraded");
  await expect(
    zone.getByText("LLM 不可用（LLM_UNAVAILABLE），已降级为离线模板继续处理。", { exact: true }),
  ).toBeVisible();
  await expectEdmExecution(page);
});

online("agent: 模型请求挂起时显示实时时长，停止等待中止网络请求", async ({ page, model }) => {
  const zone = page.locator(".agent-zone");
  const stage = zone.locator(".agent-stage");
  const sendButton = zone.getByRole("button", { name: "发送", exact: true });
  const stop = zone.getByRole("button", { name: "停止等待", exact: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("/api/agent", async (route) => {
    await gate;
    await route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  try {
    const pending = page.waitForRequest("/api/agent");
    await send(page, EDM_REQUEST);
    const request = await pending;
    expect(request.postDataJSON().model).toBe(model);
    await expect(stage).toBeVisible();
    await expect(stage).toHaveAttribute("data-stage", "request");
    await expect(stage).toContainText("正在等待模型回复");
    await expect(stop).toBeEnabled();
    const clock = stage.locator("time");
    await expect(clock).toHaveText(/^\d+:[0-5]\d$/);
    await expect(clock).not.toHaveText(await clock.innerText());
    await expect(zone.getByTestId("model-picker")).toBeDisabled();
    await expect(sendButton).toBeHidden();
    await expectNoExecution(page);
    const aborted = page.waitForEvent("requestfailed", (failed) => failed === request);
    await stop.click();
    release();
    expect((await aborted).failure()?.errorText).toContain("ERR_ABORTED");
    await expect(zone).toContainText("已停止等待，不会应用迟到的建议。");
    await expect(stage).toHaveCount(0);
    await expect(stop).toBeHidden();
    await expect(sendButton).toBeVisible();
    await expect(zone.getByTestId("model-picker")).toBeEnabled();
    await expect(zone).not.toContainText("已降级");
    await expectNoExecution(page);
  } finally {
    release();
  }
});

online("agent: 停止后可继续咨询，迟到的调音建议不会覆盖新回复或执行", async ({ page, model }) => {
  const zone = page.locator(".agent-zone");
  const stage = zone.locator(".agent-stage");
  const stop = zone.getByRole("button", { name: "停止等待", exact: true });
  const late = "迟到的底鼓增强建议";
  const next = "新一轮只听起音";
  let calls = 0;
  await page.route("/api/agent", (route) => {
    const content = JSON.stringify({ reply: ++calls === 1 ? late : next });
    return route.fulfill({ json: { choices: [{ message: { role: "assistant", content } }] } });
  });
  // 仅让首个请求的传输层忽略取消，保留实际网关调用和 AbortSignal，强制响应在停止之后交付。
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (input !== "/api/agent") return original(input, init);
      window.fetch = original;
      const root = document.documentElement;
      init?.signal?.addEventListener("abort", () => (root.dataset.cancelled = "yes"), { once: true });
      const release = new Promise<void>((resolve) => {
        window.addEventListener("release-response", () => resolve(), { once: true });
      });
      const response = await original(input, { ...init, signal: null });
      await release;
      // 传输结束与读取正文分开观测。取消后的响应不应再交给协议解析器。
      root.dataset.delivered = "yes";
      const read = response.json.bind(response);
      response.json = async () => {
        root.dataset.staleRead = "yes";
        return read();
      };
      return response;
    };
  });
  const pending = page.waitForRequest("/api/agent");
  await send(page, EDM_REQUEST);
  expect((await pending).postDataJSON().model).toBe(model);
  await expect(stage).toBeVisible();
  await expect(stop).toBeEnabled();
  await expect(zone.getByRole("button", { name: "发送", exact: true })).toBeHidden();
  await expectNoExecution(page);
  await stop.click();
  await expect(page.locator("html")).toHaveAttribute("data-cancelled", "yes");
  await expect(zone).toContainText("已停止等待，不会应用迟到的建议。");
  await expect(stage).toHaveCount(0);
  await expect(stop).toBeHidden();
  await send(page, "如何增强电音底鼓？");
  await expect(zone).toContainText(next);
  await page.evaluate(() => window.dispatchEvent(new Event("release-response")));
  await expect(page.locator("html")).toHaveAttribute("data-delivered", "yes");
  await expect(page.locator("html")).not.toHaveAttribute("data-stale-read", "yes");
  await expect(zone).not.toContainText(late);
  await expect(zone).toContainText(next);
  await expect(zone).toHaveAttribute("data-mode", "online");
  await expect(zone.getByTestId("agent-pending")).toHaveCount(0);
  await expect(stage).toHaveCount(0);
  await expectNoExecution(page);
  expect(calls).toBe(2);
});
