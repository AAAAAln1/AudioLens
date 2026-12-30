import { expect, test, type Locator, type Page } from "@playwright/test";

const forbidden = [
  '[data-testid^="agent-transaction-"]',
  '[data-testid="process-chain"]',
  '[data-testid="agent-pending"]',
  '[data-testid="agent-patch-bar"]',
  ".console__menu-badge",
  ".progress-overlay",
].join(",");

export function transactions(page: Page) {
  return page.locator('[data-testid^="agent-transaction-"]');
}

export async function expectNoExecution(page: Page) {
  await expect(page.locator(forbidden)).toHaveCount(0);
}

export async function evidence(page: Page, area: Locator, label: string, data: object = {}) {
  const info = test.info();
  const at = Date.now();
  // 元素截图会自动滚动到卡片中心，干扰对话跟随。只截取当前视口内的可见区域。
  const visible = await area.evaluate(
    (element) =>
      new Promise<boolean>((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve(Boolean(entry?.isIntersecting));
        });
        observer.observe(element);
      }),
  );
  if (!visible) await area.scrollIntoViewIfNeeded();
  const clip = await area.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const host = element.closest(".agent-zone__scroll")?.getBoundingClientRect();
    const x = Math.max(0, box.left, host?.left ?? 0);
    const y = Math.max(0, box.top, host?.top ?? 0);
    const width = Math.min(innerWidth, box.right, host?.right ?? innerWidth) - x;
    const height = Math.min(innerHeight, box.bottom, host?.bottom ?? innerHeight) - y;
    return { x, y, width, height };
  });
  expect(clip.width).toBeGreaterThan(0);
  expect(clip.height).toBeGreaterThan(0);
  const body = await page.screenshot({
    clip,
    mask: [page.locator('input:not([type="range"]), textarea, [data-testid="model-picker"], .cat-deck')],
  });
  await info.attach(`${label}.png`, { body, contentType: "image/png" });
  await info.attach(`${label}.json`, {
    body: JSON.stringify({ atMs: at, label, ...data }),
    contentType: "application/json",
  });
}

// 从发送前一直观察到确认点击的捕获阶段，记录即使同一帧内被移除的全局控件。
export async function observeIsolation(page: Page) {
  await expectNoExecution(page);
  const probe = await page.evaluateHandle((selector) => {
    const writes: string[] = [];
    const buffers: Array<{ frames: number; rate: number; fingerprint: number; peak: number }> = [];
    const history = '[data-testid="undo-button"], [data-testid="redo-button"], [data-testid="stage-badge"]';
    const inspect = (records: MutationRecord[]) => {
      for (const record of records) {
        const target = record.target instanceof Element ? record.target : record.target.parentElement;
        if (target?.closest(history)) writes.push("history/stage");
        for (const node of record.addedNodes) {
          if (node instanceof Element && (node.matches(selector) || node.querySelector(selector)))
            writes.push("global");
        }
      }
    };
    const observer = new MutationObserver(inspect);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ["disabled", "aria-disabled"],
    });
    // 原样启动浏览器音源，只保留片段长度、峰值与指纹，不保存 PCM。
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args);
      if (!this.buffer) return;
      const samples = this.buffer.getChannelData(0);
      const bits = new Uint32Array(samples.buffer, samples.byteOffset, samples.length);
      let fingerprint = 0;
      let peak = 0;
      for (let i = 0; i < samples.length; i++) {
        fingerprint = Math.imul(fingerprint ^ bits[i]!, 16777619);
        peak = Math.max(peak, Math.abs(samples[i]!));
      }
      buffers.push({ frames: samples.length, rate: this.buffer.sampleRate, fingerprint, peak });
    };
    let confirmed = false;
    document.addEventListener(
      "click",
      (event) => {
        if (!(event.target instanceof Element && event.target.closest('[data-testid="agent-apply-whole"]'))) return;
        inspect(observer.takeRecords());
        observer.disconnect();
        confirmed = true;
      },
      true,
    );
    return () => ({ writes, buffers, confirmed });
  }, forbidden);
  return async (confirmed = false) => {
    const state = await probe.evaluate((read) => read());
    expect(state.writes).toEqual([]);
    expect(state.confirmed).toBe(confirmed);
    if (!confirmed) await expectNoExecution(page);
    return state;
  };
}

type Isolation = Awaited<ReturnType<typeof observeIsolation>>;

export async function audition(page: Page, check: Isolation) {
  const round = page.locator('.agent-round[data-active="true"]');
  await expect(round.getByTestId("agent-select-1")).toBeEnabled({ timeout: 30000 });
  await check();
  const slider = round.getByRole("slider");
  const frames = Number(await slider.getAttribute("max"));
  expect(frames).toBeGreaterThan(0);
  await round.getByTestId("agent-loop").click();
  for (const track of ["original", "1"]) {
    const button = round.getByTestId(`agent-track-${track}`);
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    const position = Number(await slider.inputValue());
    await expect.poll(async () => Number(await slider.inputValue())).toBeGreaterThan(position);
    await check();
  }
  await round.getByTestId("agent-play").click();
  const state = await check();
  const [original, variant] = state.buffers;
  expect(original?.frames).toBe(frames);
  expect(variant?.frames).toBe(frames);
  expect(original!.rate).toBe(variant!.rate);
  expect(original!.peak).toBeGreaterThan(0);
  expect(variant!.peak).toBeGreaterThan(0);
  expect(original!.fingerprint).not.toBe(variant!.fingerprint);
  await evidence(page, round.locator(".agent-round__controls"), "audition", state);
  return round;
}

export async function commitPreview(page: Page, check: Isolation, edm = true) {
  const round = await audition(page, check);
  await round.getByTestId("agent-select-1").click();
  const diff = round.getByRole("listitem");
  await expect(diff.first()).toBeVisible();
  if (edm) await expect(diff.filter({ hasText: "transient.attackDb" })).toHaveCount(1);
  const apply = round.getByTestId("agent-apply-whole");
  await expect(apply).toBeEnabled();
  await apply.scrollIntoViewIfNeeded();
  await expect(apply).toBeInViewport();
  await evidence(page, apply, "before-commit", await check());
  await apply.click();
  await check(true);
  await expect(transactions(page)).toHaveCount(1, { timeout: 120000 });
  await expect(transactions(page)).toBeVisible();
  await evidence(page, transactions(page), "committed", { transactions: await transactions(page).count() });
}

export async function expectEdmExecution(page: Page) {
  const transaction = transactions(page);
  await expect(transaction).toHaveCount(1);
  await expect(transaction).toContainText("transient.attackDb");
  for (const key of ["sub20to90Db", "crestDb"]) {
    const metric = transaction.locator(".agent-txn__metric").filter({ hasText: key });
    await expect(metric).toHaveCount(1, { timeout: 60000 });
    for (const side of ["old", "new"]) {
      await expect(metric.locator(`.agent-txn__${side}`)).toHaveText(/^-?\d+\.\d{2}$/);
    }
  }
  await expect(page.getByRole("heading", { name: "处理前后对比", level: 2 })).toBeVisible({ timeout: 60000 });
  await expect(page.getByTestId("process-chain")).toContainText("19");
  await expect(page.getByTestId("agent-pending")).toHaveCount(0);
}

export async function undoOnce(page: Page) {
  const undo = transactions(page).getByRole("button", { name: "撤销本次修改" });
  await expect(undo).toBeVisible();
  await undo.click();
  await expect(page.getByText(/已撤销本次(全曲)?修改/).first()).toBeVisible();
  await expect(transactions(page)).toHaveCount(1);
  await expect(undo).toHaveCount(0);
  await evidence(page, transactions(page), "undone");
}
