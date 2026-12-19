import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { ModelCatalog, ModelDraft, ModelProfile } from "../../src/core/llm/models";
import { openApp } from "../e2e/helpers";

async function showAgent(page: Page) {
  const studio = page.getByTestId("open-studio");
  const zone = page.locator(".agent-zone");
  const toggle = page.locator('[data-testid="agent-toggle"]:visible, [data-testid="agent-fab"]:visible');
  await expect(studio.or(toggle).or(zone).first()).toBeVisible();
  if (await studio.isVisible()) await studio.click();
  if (!(await zone.isVisible())) await toggle.first().click();
  await expect(page.getByTestId("model-picker")).toBeVisible();
}

test("六个自定义模型支持搜索、方向键选择、Esc 恢复焦点和刷新保留", async ({ page, baseURL }) => {
  if (!baseURL) throw new Error("需要产品测试的 baseURL");
  const headers = { Origin: new URL(baseURL).origin };
  const run = randomUUID();
  const host = `picker-${run}.invalid`;
  const drafts = Array.from(
    { length: 6 },
    (_, index): ModelDraft => ({
      name: `试听${index + 1}号-${run}`,
      modelId: `lens-${run}-${index + 1}`,
      url: `https://${host}/v1`,
      fullUrl: false,
      jsonMode: false,
      effort: "off",
    }),
  );
  const target = drafts[5]!;

  async function catalog(
    data: { action: "list" } | { action: "save"; draft: ModelDraft; key: string } | { action: "delete"; id: string },
  ) {
    const response = await page.request.post("/api/agent/models", { headers, data });
    expect(response.ok()).toBe(true);
    const result: ModelCatalog = await response.json();
    expect(result.storage).toBe("session");
    return result.models;
  }

  // 浏览器上下文独立，但网关目录共享。仅认领本次运行的完整配置标识。
  const before = new Set((await catalog({ action: "list" })).map(({ id }) => id));
  function owned({ id, url, name, modelId }: ModelProfile) {
    return !before.has(id) && drafts.some((item) => item.url === url && item.name === name && item.modelId === modelId);
  }

  const picker = page.getByTestId("model-picker");
  const popup = page.getByRole("dialog", { name: "选择模型", exact: true });
  const search = popup.getByRole("searchbox", { name: "搜索名称、服务地址或模型 ID" });
  const choices = popup.locator(".model-row__choice");
  const selected = choices.filter({ hasText: target.name });

  try {
    // save 只写入临时目录，不触发上游验证。
    for (const draft of drafts) await catalog({ action: "save", draft, key: "picker-test-only" });
    await openApp(page);
    await showAgent(page);
    await picker.press("ArrowDown");
    await expect(picker).toHaveAttribute("aria-expanded", "true");
    await expect(search).toBeVisible();
    await search.fill(host);
    await expect(choices).toHaveCount(6);
    for (const draft of drafts) await expect(choices.filter({ hasText: draft.name })).toBeVisible();

    await search.fill(`missing-${run}`);
    await expect(choices).toHaveCount(0);
    await expect(popup.getByText("没有匹配的模型", { exact: true })).toBeVisible();
    await search.fill(target.name);
    await expect(choices).toHaveCount(1);
    await expect(selected).toBeVisible();
    await search.press("Escape");
    await expect(popup).toBeHidden();
    await expect(picker).toHaveAttribute("aria-expanded", "false");
    await expect(picker).toBeFocused();

    await page.keyboard.press("ArrowDown");
    await expect(search).toHaveValue("");
    await search.fill(`  ${target.modelId.toUpperCase()}  `);
    await expect(choices).toHaveCount(1);
    await search.press("ArrowDown");
    await expect(selected).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(popup.getByTestId("model-menu")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(selected).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(popup).toBeHidden();
    await expect(picker).toContainText(target.name);

    await page.reload();
    await showAgent(page);
    await expect(picker).toContainText(target.name);
    await picker.press("ArrowDown");
    await expect(selected).toHaveAttribute("aria-pressed", "true");
    await expect(selected).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await expect(picker).toBeFocused();
  } finally {
    // 重新列举可覆盖只完成部分写入或保存响应丢失的情况。
    const models = await catalog({ action: "list" });
    for (const { id } of models.filter(owned)) await catalog({ action: "delete", id });
    expect((await catalog({ action: "list" })).filter(owned)).toHaveLength(0);
  }
});
