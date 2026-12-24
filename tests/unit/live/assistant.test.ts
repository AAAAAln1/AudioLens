// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { shallowReactive } from "vue";
import { propose, LiveApproval } from "../../../src/app/live/assistant";
import { AutoAdjuster, previewAuto, type AutoScope } from "../../../src/app/live/autoAdjust";
import { LiveSession } from "../../../src/app/live/session";
import { Analyzer } from "../../../src/core/live/analysis";
import { bufferPacket } from "../../../src/core/live/mix";
import AutoAdjust from "../../../src/ui/live/AutoAdjust.vue";

const scope: AutoScope = { channel: 0, parameter: "input.gainDb", limit: 3, seconds: 60 };
function fixture() {
  const s = shallowReactive(new LiveSession());
  let frame = 0;
  const control = vi.fn(async () => String(frame + 128));
  Object.assign(s, {
    state: "running",
    graph: { rate: 48000, control },
    sources: [{ kind: "demo" }, { kind: "file" }, null, null],
  });
  s["rebuild"]();
  const analyzer = new Analyzer(48000);
  function sample(amplitude = 0.02) {
    const packet = { ...bufferPacket(), n: 960, mask: s.mask, selected: s.selected, frame };
    for (let i = 0; i < packet.n; i++)
      packet.block[i] = Math.max(-1, Math.min(1, amplitude * Math.sin((i * Math.PI) / 24)));
    frame += packet.n;
    s.reading = analyzer.push(packet);
    s.lastRead = performance.now();
    s.notify();
  }
  return { s, sample, control, host: new AutoAdjuster(s) };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const cases = [
  ["treble", 2, "亮一点但不刺耳|高频柔和些|通透一点|明亮一点|声音清澈点|更清脆|明晰些|提亮人声|清晰一点|亮一些别刺耳"],
  ["noise", 6, "风扇声小一点|去掉底噪|减少空调声|压低风声|嗡嗡声轻一点|降噪|减少杂音|去电流声|消除噪音|风扇太吵了"],
  ["bass", 2, "播音腔|电台风格|广播效果|主持人音色|像新闻主播|解说腔|新闻腔|播音员的声音|广播腔|电台主持"],
  [
    "duck",
    1,
    "背景音乐让人声|伴奏闪避|说话时压低配乐|背景乐让路|音乐让一下|人声时压低伴奏|音乐闪避|让BGM小点|说话时背景音乐小些|启用闪避",
  ],
  [
    "speech",
    4,
    "电影对白太小|对白听不清|台词太轻|突出电影对话|说话声太轻|放大对话|看电影听不清|人声太小|听不清人声|突出对白",
  ],
  ["speech", 1, "减半|效果减半|力度减弱一半|把强度减少一半|改动减到一半|一半|减弱|调整砍半|效果只留一半|调小一半"],
  ["speech", 4, "继续|继续调整|再来|再来一次|再多一点|再强一点|再加一点|继续加强|接着调|再调一次"],
  ["speech", 0, "撤销|撤回|退回|上一步|回退|撤销上次调整|撤消|撤销刚才的改动|回到上一步|取消上次改动"],
  ["bypass", 1, "恢复|重置|原声|恢复原音|还原原声|换回原始声音|回到原来的声音|用干声|关闭增强|旁路增强"],
] as const;
for (const [key, value, phrases] of cases) {
  it.each(phrases.split("|"))(`本地规则 ${key} → ${value} · %s`, async (text) => {
    const { s, control } = fixture();
    if (key === "duck") {
      s.params.side = 1;
      s.selected = 1;
    }
    if (key === "speech" && !/电影|对白|台词|说话|对话|人声/.test(text)) await s.apply({ speech: 2 });
    control.mockClear();
    const selected = s.selected;
    expect(propose(text, s)[key]).toBe(value);
    expect(s.selected).toBe(selected);
    expect(control).not.toHaveBeenCalled();
  });
}

it("选错通道、缺触发源、跨通道历史、无音源均拒绝", async () => {
  const { s } = fixture();
  expect(() => propose("背景音乐让人声", s)).toThrow();
  await s.apply({ speech: 2 });
  s.selected = 1;
  for (const text of ["继续", "撤销", "减半", "伴奏闪避"]) expect(() => propose(text, s)).toThrow();
  s.selected = 2;
  expect(() => propose("恢复", s)).toThrow();
});
it.each([
  "开麦",
  "打开监听",
  "开始录音",
  "改系统路由",
  "解除紧急静音",
  "切换设备",
  "调高增益",
  "其他通道亮一点",
  "亮一点并开始录制",
  "不要调亮",
])("拒绝混合或越权意图 %s", (text) => {
  const { s, control } = fixture();
  expect(() => propose(text, s)).toThrow();
  expect(control).not.toHaveBeenCalled();
});
it("峰值逼近满幅时收窄提升，读数过期后不冒充定制", () => {
  const { s, sample } = fixture();
  sample(0.9);
  expect(propose("亮一点", s).treble).toBe(1);
  s.lastRead -= 500;
  expect(propose("亮一点", s).treble).toBe(2);
});
it("一次审批不可篡改、重放、过期使用或跨会话使用", async () => {
  const { s, control } = fixture(),
    a = new LiveApproval();
  const issue = () => a.preview(s, { speech: 1 }, 100);
  const r = issue();
  expect(Object.isFrozen(r.args.patch)).toBe(true);
  await expect(a.execute(s, { ...r, args: { ...r.args, patch: { mute: 0 } } }, 101)).rejects.toThrow();
  await expect(a.execute(s, r, 101)).rejects.toThrow();
  await expect(a.execute(s, issue(), r.expiresAt)).rejects.toThrow();
  await expect(a.execute(fixture().s, issue(), 101)).rejects.toThrow();
  const old = issue();
  s.selected = 1;
  s.notify();
  s.selected = 0;
  s.notify();
  await expect(a.execute(s, old, 101)).rejects.toThrow();
  expect(control).not.toHaveBeenCalled();
  const fresh = issue();
  await a.execute(s, fresh, 101);
  await expect(a.execute(s, fresh, 101)).rejects.toThrow();
  expect(control).toHaveBeenCalledOnce();
});
it.each(["mute", "monitor", "record", "emergency", "route", "side", "send0", "solo", "auto", "__proto__"])(
  "拒绝写入 %s",
  (id) => {
    const { s, control } = fixture();
    expect(() => new LiveApproval().preview(s, { speech: 1, [id]: 0 })).toThrow();
    expect(control).not.toHaveBeenCalled();
  },
);
it.each([
  { limit: 0 },
  { limit: 6.1 },
  { limit: NaN },
  { limit: 0.05 },
  { seconds: 0 },
  { seconds: 301 },
  { seconds: Infinity },
  { channel: 1 },
  { parameter: "mute" },
  { parameter: "speech" },
])("自动范围拒绝 %j", (bad) => {
  const { sample, host } = fixture();
  sample();
  expect(() => host.authorize({ ...scope, ...bad } as AutoScope, true)).toThrow();
  expect(host.active).toBe(false);
});
it("缺少采样、静音、削波、失配、非有限与陈旧采样均拒绝", () => {
  const { s, host, sample } = fixture();
  const deny = () => expect(() => host.authorize(scope, true)).toThrow();
  deny();
  sample(0);
  deny();
  sample(1.1);
  deny();
  sample();
  s.reading!.selected = 1;
  deny();
  sample();
  s.reading!.meters[0]!.channels[0]!.levelDb = NaN;
  deny();
  sample();
  s.lastRead -= 500;
  deny();
});
it("默认预览、明确同意、每帧仅一次、反向累加与小数额度", async () => {
  const { s, sample, host, control } = fixture();
  sample();
  expect(previewAuto(s, scope).after).toBe(1);
  expect(() => host.authorize(scope, false)).toThrow();
  await host.tick();
  host.authorize({ ...scope, limit: 1.4 }, true);
  await host.tick();
  expect(control).not.toHaveBeenCalled();
  sample();
  await Promise.all([host.tick(), host.tick()]);
  await host.tick();
  expect(s.params[scope.parameter]).toBe(1);
  expect(control).toHaveBeenCalledOnce();
  expect(host.records[0]).toMatchObject({ before: 0, after: 1, frame: "2048", source: "本地规则 · 自动调节" });
  sample(0.6);
  await host.tick();
  expect(s.params[scope.parameter]).toBe(0.6);
  expect(host.active).toBe(false);
  sample();
  await host.tick();
  expect(control).toHaveBeenCalledTimes(2);
});
it("推子独立授权，硬上限 6 dB 后停止", async () => {
  const { s, sample, host } = fixture();
  sample();
  host.authorize({ ...scope, parameter: "level", limit: 6 }, true);
  for (let i = 0; i < 8; i++) {
    sample();
    await host.tick();
  }
  expect(s.params.level).toBe(6);
  expect(s.params[scope.parameter]).toBe(0);
  expect(host.active).toBe(false);
});
it.each(["手动", "设备", "通道", "撤权", "紧急静音", "过期", "会话撤销", "更换输入"])("%s 立即失效", async (reason) => {
  vi.useFakeTimers();
  const { s, sample, host, control } = fixture();
  await s.apply({ speech: 1 });
  sample();
  host.authorize(scope, true);
  if (reason === "手动") await s.apply({ bass: 1 });
  if (reason === "设备") s["rebuild"]();
  if (reason === "通道") s.selected = 1;
  if (reason === "撤权") host.revoke();
  if (reason === "紧急静音") s.emergency = true;
  if (reason === "过期") vi.advanceTimersByTime(60000);
  if (reason === "会话撤销") await s.undo();
  if (reason === "更换输入") s.sources[0] = s.sources[1]!;
  s.notify();
  expect(host.active).toBe(false);
  control.mockClear();
  sample();
  await host.tick();
  expect(control).not.toHaveBeenCalled();
});
it("撤销走审批逆事务，过期历史不能覆盖手动调整", async () => {
  const { s, host, sample } = fixture();
  sample();
  host.authorize(scope, true);
  sample();
  await host.tick();
  await host.undo();
  expect(host.active).toBe(false);
  expect(s.params[scope.parameter]).toBe(0);
  expect(s.history.at(-1)?.source).toContain("撤销自动调节");
  host.authorize(scope, true);
  sample();
  await host.tick();
  await s.apply({ bass: 2 });
  await expect(host.undo()).rejects.toThrow();
  expect(s.params.bass).toBe(2);
});
it("切换设备后旧审批与旧撤销都拒绝", async () => {
  const { s, sample, host, control } = fixture();
  sample();
  host.authorize(scope, true);
  sample();
  await host.tick();
  const a = new LiveApproval(),
    request = a.preview(s, { speech: 2 });
  s["rebuild"]();
  s.notify();
  await expect(a.execute(s, request)).rejects.toThrow();
  await expect(host.undo()).rejects.toThrow();
  expect(control).toHaveBeenCalledOnce();
});
it("撤权时已发送的事务只记实际回执，不能恢复授权", async () => {
  const { sample, host, control } = fixture();
  sample();
  host.authorize(scope, true);
  sample();
  let resolve!: (frame: string) => void;
  control.mockImplementationOnce(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  );
  const pending = host.tick();
  host.revoke();
  expect(host.records).toHaveLength(0);
  resolve("9007199254740993");
  await pending;
  expect(host.active).toBe(false);
  expect(host.records[0]?.frame).toBe("9007199254740993");
  sample();
  await host.tick();
  expect(control).toHaveBeenCalledOnce();
});
it("审批层独立拒绝单步超限、复合写入与非授权参数", () => {
  const { s, control } = fixture(),
    approval = new LiveApproval();
  for (const patch of [{ level: 1.1 }, { level: 1, "input.gainDb": 1 }, { noise: 1 }, { "input.gainDb": -1.1 }]) {
    expect(() => approval.preview(s, patch, Date.now(), "automatic")).toThrow();
  }
  expect(control).not.toHaveBeenCalled();
});
it("写入失败停止授权且不记录假回执", async () => {
  const { control, sample, host } = fixture();
  sample();
  host.authorize(scope, true);
  sample();
  control.mockRejectedValueOnce(Error("DEVICE_LOST"));
  await host.tick();
  expect(host.records).toEqual([]);
  expect(host.active).toBe(false);
});
it("组件仅勾选后生效，范围变化、隐藏和卸载停止", async () => {
  vi.useFakeTimers();
  const { s, sample, control } = fixture();
  sample();
  const ui = mount(AutoAdjust, { props: { session: s, visible: true, disabled: false } });
  const box = ui.get<HTMLInputElement>("input[type=checkbox]");
  try {
    expect(box.element.checked).toBe(false);
    await vi.advanceTimersByTimeAsync(900);
    sample();
    await vi.advanceTimersByTimeAsync(100);
    expect(control).not.toHaveBeenCalled();
    await box.setValue(true);
    await vi.advanceTimersByTimeAsync(900);
    sample();
    await vi.advanceTimersByTimeAsync(100);
    expect(control).toHaveBeenCalledOnce();
    expect(ui.text()).toContain("应用帧");
    await ui.get("select").setValue("level");
    expect(box.element.checked).toBe(false);
    await box.setValue(true);
    await ui.setProps({ visible: false });
    await ui.setProps({ visible: true });
    expect(ui.get<HTMLInputElement>("input[type=checkbox]").element.checked).toBe(false);
  } finally {
    ui.unmount();
  }
  sample();
  await vi.advanceTimersByTimeAsync(1000);
  expect(control).toHaveBeenCalledOnce();
});
