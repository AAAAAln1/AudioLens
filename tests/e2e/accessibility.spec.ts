import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { applyAndVerify, enterParameters, openApp } from "./helpers";

test("accessibility: 四个视图无 serious/critical 可访问性违规", async ({ page }) => {
  /**
   * 执行 axe 扫描。
   *
   * @param label 视图名
   */
  async function scan(label: string): Promise<void> {
    const results = await new AxeBuilder({ page }).analyze();
    const blocking = results.violations.filter(
      (violation) => violation.impact === "serious" || violation.impact === "critical",
    );
    expect(
      blocking,
      `${label} 存在违规：${blocking.map((violation) => `${violation.id}(${violation.nodes.length})`).join(", ")}`,
    ).toEqual([]);
  }

  await openApp(page);
  await scan("导入视图");

  await page.setInputFiles("#audiolens-file-input", path.resolve("tests/fixtures/input/classroom.wav"));
  await expect(page.getByRole("heading", { name: "诊断结果", level: 2 }).first()).toBeVisible({ timeout: 60000 });
  await scan("诊断视图");

  await enterParameters(page);
  await scan("参数视图（简单模式）");

  await page.getByRole("button", { name: "展开全部参数" }).first().click();
  await expect(page.locator("#parameter-l3-panel")).toBeVisible();
  const headers = page.locator(".module-accordion__header");
  const count = await headers.count();
  for (let index = 0; index < count; index += 1) {
    const header = headers.nth(index);
    if ((await header.getAttribute("aria-expanded")) === "false") {
      await header.click();
    }
  }
  await scan("参数视图（专业模式全部展开）");

  await applyAndVerify(page);
  await scan("验证视图");
});
