import { expect, test } from "@playwright/test";
import { enterParameters, loadFixtureAndDiagnose } from "./helpers";

test("窄屏整体音量可切换原响度，展开和收起参数都保留设置", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 650 });
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  const strip = page.locator(".parameter-panel__l1");
  await expect(page.getByRole("radio", { name: /^(简单|专业)$/ })).toHaveCount(0);
  await expect(strip.locator(".parameter-panel__l1-hint")).toHaveCount(0);
  const protection = strip.getByRole("switch", { name: "保持原响度" });
  await expect(protection).toBeChecked();
  await protection.press("Space");
  await expect(protection).not.toBeChecked();
  expect(await strip.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "展开全部参数" }).first().click();
  await expect(protection).not.toBeChecked();
  await page.getByRole("button", { name: "只看常用参数" }).click();
  await expect(protection).not.toBeChecked();
  await protection.click();
  await expect(protection).toBeChecked();
});

test.describe("触屏基础参数", () => {
  test.use({ hasTouch: true });

  test("保持原响度换行时，同排旋钮保持对齐", async ({ page }) => {
    await loadFixtureAndDiagnose(page);
    await enterParameters(page);
    const strip = page.locator(".parameter-panel__l1");
    const knobs = strip.locator(".al-knob");
    await expect(knobs).toHaveCount(4);
    for (const width of [1280, 1101, 430, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const positions = await knobs.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().top));
      const columns = width > 1100 ? 4 : 2;
      for (let i = 0; i < positions.length; i += columns) {
        expect(new Set(positions.slice(i, i + columns)).size).toBe(1);
      }
    }
    const toggle = strip.getByRole("switch", { name: "保持原响度" });
    await toggle.tap();
    await expect(toggle).not.toBeChecked();
    const help = strip.locator("summary");
    await help.first().tap();
    await expect(strip.locator("details").first()).toHaveAttribute("open", "");
    const tops = await help.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().top));
    expect(tops[0]).toBe(tops[1]);
  });
});

test("参数机架：模块、常规参数行与底部按钮对齐，长列表独立滚动", async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 1320 });
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  const units = page.locator(".parameter-panel__rack .module-unit");
  const dynamicEq = units.filter({ has: page.locator(".al-unit__title", { hasText: "动态 EQ" }) });
  const list = dynamicEq.locator(".parameter-panel__grid");
  const showAll = dynamicEq.getByRole("button", { name: "展开全部参数" });
  await expect(units).toHaveCount(15);
  await expect(units.last().locator(".parameter-control").first()).toBeAttached();
  await units.first().evaluate((unit) => unit.scrollIntoView({ block: "start" }));

  // 相对于各自模块比较，换行后的模块也应使用相同的布局。
  const measure = () =>
    units.evaluateAll((elements) =>
      elements.map((unit) => {
        const rect = unit.getBoundingClientRect();
        const offset = (selector: string) =>
          (unit.querySelector(selector)?.getBoundingClientRect().top ?? rect.top) - rect.top;
        return {
          height: rect.height,
          list: offset(".parameter-panel__grid"),
          button: offset(".al-unit__body > .al-button"),
          control: offset(".parameter-control__body"),
          reset: offset(".parameter-control__footer"),
        };
      }),
    );
  const simple = await measure();
  for (const item of simple) expect(item).toEqual(simple[0]);
  await expect(showAll).toBeVisible();
  const buttonBox = await showAll.boundingBox();
  const header = dynamicEq.locator(".al-unit__head");
  const headerBox = await header.boundingBox();
  await list.hover({ position: { x: 10, y: 10 } });
  await page.mouse.wheel(0, 120);
  await expect.poll(() => list.evaluate((grid) => grid.scrollTop)).toBeGreaterThan(0);
  expect(await showAll.boundingBox()).toEqual(buttonBox);
  expect(await header.boundingBox()).toEqual(headerBox);
  expect(await page.locator('[data-module="peak"] .parameter-panel__grid').evaluate((grid) => grid.scrollTop)).toBe(0);

  await showAll.click();
  await expect(list.locator(".parameter-control")).toHaveCount(50);
  const pro = await measure();
  for (const item of pro) expect(item).toEqual(pro[0]);
  const last = list.locator(".parameter-control").last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 0.95 });
  await last.locator("summary").click();
  await expect(last.locator("details")).toHaveAttribute("open", "");
  expect((await measure()).map((item) => item.height)).toEqual(pro.map((item) => item.height));
  const toggle = header.locator(".al-unit__toggle");
  await toggle.click();
  await expect(list).toBeHidden();
  await toggle.click();
  await expect(list).toBeVisible();
});

test("参数机架：手机单列由外层滚动，不截断长列表", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await loadFixtureAndDiagnose(page);
  await enterParameters(page);
  const grid = page.locator('[data-module="dynamicEq"] .parameter-panel__grid');
  await expect(grid.locator(".parameter-control").last()).toBeAttached();
  await grid.scrollIntoViewIfNeeded();
  expect(await grid.evaluate((el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
});
