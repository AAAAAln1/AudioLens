import { expect } from "@playwright/test";

// 仅观察界面与请求方法，不保存端点原文、请求头、URL 或凭据。
export async function checkOutput(page, surface) {
  const native = surface === "N";
  const id = (name) => page.getByTestId(name);
  const panel = id("output-diagnostics");
  const control = id(native ? "native-diagnostics" : "live-diagnostics");
  const devices = id("live-devices");
  let writes = 0;
  const inspect = (request) => {
    if (request.method() !== "GET" && request.method() !== "HEAD") writes++;
  };
  const open = async () => {
    await id("diagnostics-preview").click();
    const text = await panel.locator("pre").innerText();
    expect(text).not.toMatch(/(?:[0-9a-f]{32}|Bearer |[a-z]:[\\/]|\.mp4|\.wav|"token"|"pcm")/i);
    const report = JSON.parse(text);
    expect(report.surface).toBe(surface);
    expect(report.hops.map((h) => h.hop)).toEqual(["route", "source", "before", "after", "bus", "endpoint"]);
    expect(report.hops[5].state).toBe("unknown");
    expect(report.issues.map((h) => h.reasonCode)).toContain(native ? "SILENCE_MODE" : "MONITOR_OFF");
    if (!native) expect(report.hops[0].reasonCode).toBe("SYSTEM_UNKNOWN");
    return report;
  };
  const requests = await page.evaluate(() => window.mediaRequests);
  page.on("request", inspect);
  try {
    if (!native && !(await devices.evaluate((el) => el.open))) await devices.locator(":scope > summary").click();
    if (native) {
      const active = await id("native-active-output").innerText();
      const short = active.match(/#[a-f0-9]{8}/)?.[0];
      expect(short).toBeTruthy();
      const names = (await id("native-device").allTextContents()).join(" ");
      expect(names).toContain(short);
      expect(names).not.toMatch(/[a-f0-9]{64}/);
    }
    await control.click();
    await expect(panel).toHaveAttribute("data-surface", surface);
    const before = await open();
    await id("diagnostics-recheck").click();
    await expect(id("diagnostics-summary")).toContainText("重查前首项");
    const after = await open();
    expect(after.observedAt).toBeGreaterThan(before.observedAt);
    expect([after.epoch, after.revision]).toEqual([before.epoch, before.revision]);
    expect(await page.evaluate(() => window.mediaRequests)).toBe(requests);
    expect(writes).toBe(0);
    if (native) await control.click();
    else await devices.locator(":scope > summary").click();
    return { surface, before, after, writes };
  } finally {
    page.off("request", inspect);
  }
}
