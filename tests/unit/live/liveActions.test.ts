// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import * as download from "../../../src/app/download";
import { WebGraph } from "../../../src/app/live/graph";
import { Analyzer } from "../../../src/core/live/analysis";
import { eqKey, openEqBook } from "../../../src/core/live/eqDraftStore";
import { preset } from "../../../src/core/live/parameters";
import { errors } from "../../../src/core/live/protocol";
import { header, SegmentSource, type Take } from "../../../src/core/live/segments";
import * as store from "../../../src/workers/live/store";
import { liveText as l } from "../../../src/ui/i18n/catalog/live";
import AutoAdjust from "../../../src/ui/live/AutoAdjust.vue";
import EqualizerPanel from "../../../src/ui/live/EqualizerPanel.vue";
import LiveConsole from "../../../src/ui/live/LiveConsole.vue";
import WebOnline from "../../../src/ui/live/WebOnline.vue";
import TakeTimeline from "../../../src/ui/live/TakeTimeline.vue";

// 仅替代浏览器端点和音频线程回执，保留 Input、LiveSession 和事务验证。
class Context {
  sampleRate = 48000;
  currentTime = 0;
  sinkId = "";
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {});
  async setSinkId(id: string) {
    this.sinkId = id;
  }
  createGain() {
    const gain = {
      value: 0,
      cancelScheduledValues: vi.fn(),
      setValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    };
    return { gain, disconnect: vi.fn() };
  }
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  createMediaElementSource = this.createMediaStreamSource;
}

class Player extends EventTarget {
  paused = true;
  currentTime = 0;
  duration = 25;
  onloadeddata?: () => void;
  set src(value: string) {
    this.url = value;
    this.onloadeddata?.();
  }
  url = "";
  get src() {
    return this.url;
  }
  async play() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
  removeAttribute = vi.fn();
  load = vi.fn();
}

let unmount: (() => void) | undefined;
afterEach(async () => {
  unmount?.();
  unmount = undefined;
  await flushPromises();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const id = (name: string) => `[data-testid="${name}"]`;
const label = (name: string) => `[aria-label="${name}"]`;
const sink = `${id("live-devices")} label:nth-of-type(2) select`;

async function setup() {
  const track = {
    label: "测试输入",
    readyState: "live",
    getSettings: () => ({ deviceId: "input-a" }),
    stop: vi.fn(),
    onended: null as (() => void) | null,
  };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [] };
  const devices = Object.assign(new EventTarget(), {
    enumerateDevices: vi.fn(async () => [
      { deviceId: "input-a", kind: "audioinput", label: track.label },
      { deviceId: "output-a", kind: "audiooutput", label: "耳机甲" },
    ]),
    getUserMedia: vi.fn(async () => stream),
    getDisplayMedia: vi.fn().mockRejectedValue(new DOMException("", "NotAllowedError")),
  });
  const dir = { name: "临时目录", getDirectoryHandle: vi.fn(), removeEntry: vi.fn(), keys: () => [] };
  dir.getDirectoryHandle.mockResolvedValue(dir);
  const picker = vi.fn(async () => dir);
  const estimate = vi.fn(async () => ({ quota: 4 * 1048576, usage: 1 }));
  vi.stubGlobal("navigator", { mediaDevices: devices, storage: { estimate, getDirectory: picker } });
  vi.stubGlobal("showDirectoryPicker", picker);
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal("Audio", Player);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = vi.fn(() => "blob:fixture");
      static override revokeObjectURL = vi.fn();
    },
  );
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Error("禁止联网")));
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const save = vi.spyOn(download, "triggerBrowserDownload").mockImplementation(() => {});
  const graph = WebGraph.prototype;
  vi.spyOn(graph, "open").mockResolvedValue(undefined);
  vi.spyOn(graph, "connect").mockImplementation(() => {});
  vi.spyOn(graph, "calibrate").mockResolvedValue(undefined);
  let frame = 0;
  const receipt = async () => String((frame += 128));
  const control = vi.spyOn(graph, "control").mockImplementation(receipt);
  const scene = vi.spyOn(graph, "scene").mockImplementation(receipt);
  const request = vi.spyOn(graph, "request").mockImplementation(receipt);
  const back = vi.fn(async () => {});
  const ui = mount(LiveConsole, { props: { visible: true, back } });
  unmount = () => ui.unmount();
  await flushPromises();
  const s = ui.getComponent(AutoAdjust).props("session");
  const get = (name: string) => ui.get(id(name));
  async function click(name: string) {
    const button = ui.findAll("button").find((b) => b.text() === name) ?? get(name);
    expect(button.attributes("disabled"), name).toBeUndefined();
    await button.trigger("click");
    await flushPromises();
  }
  async function set(selector: string, value: string) {
    await ui.get(selector).setValue(value);
    await flushPromises();
  }
  async function file() {
    const field = get("live-file");
    Object.defineProperty(field.element, "files", { value: [new File([], "本地.wav")] });
    await field.trigger("change");
    await flushPromises();
    expect(s.state).toBe("running");
  }
  return { ui, s, get, click, set, file, confirm, back, devices, track, control, request, scene, picker, dir, save };
}

it("W F03 F05 T13 本地播放、定位、循环、暂停和退出确认均不申请麦克风", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { ui, s, file, click, set, get, back, confirm, devices, request } = await setup();
  expect(s.graph).toBeNull();
  await file();
  expect(get("live-source").text()).toBe("本地.wav");
  await set(label(l.locate), "12.5");
  await click(l.loop);
  await click("live-play");
  expect(request).toHaveBeenLastCalledWith("paused", { step: 1 });
  expect(s.current?.media).toMatchObject({ currentTime: 12.5, paused: true, loop: false });
  await click("live-play");
  expect(request).toHaveBeenLastCalledWith("paused", { step: 0 });
  await click("live-trial");
  expect(request).toHaveBeenCalledWith("trial", { step: 0 });
  s.graph!.onRead({ ...new Analyzer(s.rate).snapshot(), selected: 0, progress: 560 }, 0);
  await vi.advanceTimersByTimeAsync(150);
  expect(ui.text()).toContain(l.steps[2]);
  await click(l.back);
  expect(request).toHaveBeenCalledWith("trial", { step: 1 });
  await click(l.cancel);
  expect(request).toHaveBeenCalledWith("trial", { step: -1 });
  confirm.mockReturnValueOnce(false);
  await click("live-back");
  expect(back).not.toHaveBeenCalled();
  expect(s.mask).toBe(1);
  await click("live-back");
  expect(back).toHaveBeenCalledWith();
  expect(s.state).toBe("idle");
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:fixture");
  expect(devices.getUserMedia).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("F11 F15 预设点击即生效无需确认，拒绝余量建议不入栈，手改保留预设及档位草稿，跨通道撤销并重做", async () => {
  const { ui, s, file, click, set, confirm } = await setup();
  await file();
  await set(label(l.preset), "pop");
  expect(confirm).not.toHaveBeenCalled();
  expect(s.params).toMatchObject(preset("pop", 1));
  expect(s.history).toHaveLength(1);
  // 手动大幅抬升低频会超出输入余量，拒绝建议则不写入历史
  confirm.mockReturnValueOnce(false);
  await set(id("live-bass"), "12");
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(s.history).toHaveLength(1);
  expect(s.params.bass).toBe(preset("pop", 1).bass);
  await set(label(l.strength), "1.5");
  const strong = preset("pop", 1.5);
  expect(s.params).toMatchObject(strong);
  expect(s.params["input.gainDb"]).toBe(0);
  expect(confirm).toHaveBeenCalledTimes(1);
  const eq = ui.getComponent(EqualizerPanel);
  await set(id("live-g10.2"), "-3");
  expect(eq.props()).toMatchObject({ presetId: "pop", presetVersion: "v1:1.5", channel: 0 });
  const key = eqKey({ outputId: "", channel: 0, presetId: "pop", presetVersion: "v1:1.5" });
  expect(openEqBook(localStorage, key).book.draft?.current["g10.2"]).toBe(-3);
  const choice = () => ui.get<HTMLSelectElement>(label(l.preset)).element.value;
  expect(choice()).toBe("");
  await set(label(l.channel), "1");
  expect(eq.props("presetId")).toBe("flat");
  await click(l.undo);
  expect(s.selected).toBe(0);
  expect(choice()).toBe("pop");
  expect(s.params["g10.2"]).toBe(strong["g10.2"]);
  await click(l.redo);
  expect(choice()).toBe("");
  expect(s.params["g10.2"]).toBe(-3);
  await click("emergency");
  await click("live-bypass");
  expect(s.params.bypass).toBe(1);
  expect(s.emergency).toBe(true);
  await click("emergency");
  expect(s.params.bypass).toBe(1);
});

it("网页长听衰减不会带进下个预设，撤销和手调输入基准均保留", async () => {
  const { s, set, click, file, confirm } = await setup();
  await file();
  await set(id("live-input.gainDb"), "-3");
  await set(label(l.preset), "rest");
  expect(s.params["input.gainDb"]).toBe(-4.2);
  await set(label(l.strength), "1.5");
  expect(s.params["input.gainDb"]).toBe(-4.8);
  await set(label(l.preset), "electronic");
  expect(s.params["input.gainDb"]).toBe(-3);
  await click(l.undo);
  expect(s.params["input.gainDb"]).toBe(-4.8);
  await set(label(l.preset), "pop");
  expect(s.params["input.gainDb"]).toBe(-3);
  expect(confirm).not.toHaveBeenCalled();
});

it("F18 场景保存与召回整笔预衰减，撤销还原预设，缺失输入只静音对应通道", async () => {
  const { s, ui, click, set, file, confirm, scene, save } = await setup();
  await file();
  await set(label(l.channel), "1");
  await click("live-mic");
  await set(id("live-bass"), "4");
  await set(id("live-input.gainDb"), "0");
  await set(id("live-level"), "-6");
  await set(id("scene-name"), "双路");
  await click("scene-save");
  await click("scene-export");
  expect(save).toHaveBeenCalledWith(expect.any(Blob), "AudioLens-scene.json");
  await set(label(l.preset), "night");
  const before = s.getSnapshot();
  confirm.mockReturnValueOnce(false);
  await click("scene-recall");
  expect(scene).not.toHaveBeenCalled();
  expect(s.getSnapshot()).toEqual(before);
  await click("scene-recall");
  expect(s.params).toMatchObject({ bass: 4, level: -6 });
  expect(s.params["input.gainDb"]).toBeLessThan(0);
  expect(s.getSnapshot().revision).toBe(before.revision + 1);
  await click(l.undo);
  expect(s.params.bass).toBe(before.params.bass);
  expect(s.params.level).toBe(before.params.level);
  expect(ui.get<HTMLSelectElement>(label(l.preset)).element.value).toBe("night");
  await click(l.redo);
  expect(s.params.bass).toBe(4);
  await click(l.stop);
  await click("scene-recall");
  expect(s.channel(1).mute).toBe(1);
  expect(s.channel(0).mute).toBe(0);
});

it("F24 预览与放弃不提交，手改作废旧审批，新审批可追溯且可撤销", async () => {
  const { ui, s, click, file, set } = await setup();
  await file();
  const ask = async () => {
    await set("#live-agent-input", "亮一点但不刺耳");
    await ui.get("#lv-agent .agent-zone__actions button").trigger("click");
    await flushPromises();
  };
  await ask();
  expect(s.params.treble).toBe(0);
  await click(l.reject);
  expect(s.history).toHaveLength(0);
  await ask();
  await click("live-bypass");
  expect(ui.find(id("web-audition-1")).exists()).toBe(false);
  await ask();
  expect(ui.text()).toContain(errors.APPROVAL_REQUIRED);
  expect(s.history).toHaveLength(1);
  await click("live-bypass");
  await ask();
  await click("web-audition-1");
  expect(s.history).toHaveLength(2);
  const revision = s.getSnapshot().revision;
  await click("web-keep");
  expect(s.getSnapshot().revision).toBe(revision);
  expect(s.history).toHaveLength(3);
  expect(s.history.at(-1)).toMatchObject({ source: "已批准的本地建议", after: { treble: 2 } });
  expect(s.params.treble).toBe(2);
  await click(l.undo);
  expect(s.params.treble).toBe(0);
  await click("emergency");
  await ask();
  expect(ui.text()).toContain(errors.APPROVAL_REQUIRED);
  expect(s.listening).toBe(-1);
});

it("Web 草稿同步到单次授权，在线来源随提案、试听、拒绝、还原和本地任务更新", async () => {
  const { ui, s, file, click, get, set } = await setup();
  await file();
  const panel = get("web-agent-panel");
  const badge = () => panel.get(".agent-zone__header .al-pill").text();
  const online = () => ui.getComponent(WebOnline);
  const propose = async () => {
    online().vm.$emit("proposal", [{ speech: 1 }]);
    await flushPromises();
    expect(badge()).toBe(l.webTrial.onlineBadge);
    expect(panel.get(".agent-zone__privacy").text()).toContain(l.webTrial.onlineSource);
    expect(panel.get("summary").text()).not.toContain(l.conversation.offline);
  };
  await set("#live-agent-input", "草稿");
  expect(online().props("query")).toBe("草稿");
  await panel.get('[data-testid="agent-templates"] button').trigger("click");
  expect(online().props("query")).toBe(l.conversation.shortcuts[0].text);
  await propose();
  await click("web-restore");
  expect(badge()).toBe(l.conversation.offline);
  await propose();
  await click("web-audition-1");
  expect(badge()).toBe(l.webTrial.onlineBadge);
  expect(s.params.speech).toBe(1);
  await click("web-restore");
  expect(s.params.speech).toBe(0);
  expect(badge()).toBe(l.conversation.offline);
  await propose();
  await panel.get("textarea").trigger("keydown", { key: "Enter" });
  expect(badge()).toBe(l.conversation.offline);
  expect(get("web-audition-1").exists()).toBe(true);
  await click("web-restore");
  expect(online().props("query")).toBe("");
  expect(panel.get(".agent-messages").text()).toContain(l.webTrial.onlineSource);
  expect(s.history).toHaveLength(0);
});

it("Web 助手快捷填入、多行发送、清空确认与取消保留真实试听状态", async () => {
  const { ui, s, get, file, click, devices } = await setup();
  await file();
  const panel = get("web-agent-panel");
  const input = panel.get<HTMLTextAreaElement>("textarea#live-agent-input");
  await panel.get('[data-testid="agent-templates"] button').trigger("click");
  expect(input.element.value).toBe(l.conversation.shortcuts[0].text);
  await input.trigger("keydown", { key: "Enter", shiftKey: true });
  expect(panel.find('[data-role="user"]').exists()).toBe(false);
  await input.setValue("人声提高\n1 dB");
  await input.trigger("keydown", { key: "Enter" });
  expect(input.element.value).toBe("");
  expect(panel.get('[data-role="user"]').text()).toBe("人声提高\n1 dB");
  await click("web-audition-1");
  expect(s.params.speech).toBe(1);
  await input.setValue("待发送");
  await click("web-agent-clear");
  document.querySelector<HTMLButtonElement>(".agent-zone__dialog-actions button")!.click();
  await flushPromises();
  expect(input.element.value).toBe("待发送");
  expect(s.params.speech).toBe(1);
  await click("web-agent-clear");
  document.querySelector<HTMLButtonElement>(id("agent-clear-confirm"))!.click();
  await flushPromises();
  expect(s.params.speech).toBe(0);
  expect(input.element.value).toBe("");
  expect(panel.find(".agent-messages").exists()).toBe(false);
  expect(s.history).toHaveLength(0);
  await input.setValue("打开麦克风");
  await input.trigger("keydown", { key: "Enter" });
  expect(panel.get('[role="alert"]').text()).toContain(l.webTrial.denied);
  expect(devices.getUserMedia).not.toHaveBeenCalled();
  expect(ui.find(id("web-audition")).exists()).toBe(false);
});

it("L01 L04 普通发送不写入，折叠和切模式均还原，临时值不写历史", async () => {
  const { ui, s, file, set, click, get, control } = await setup();
  await file();
  control.mockClear();
  const ask = async (text: string) => {
    await set("#live-agent-input", text);
    await ui.get("#live-agent-input").trigger("keydown", { key: "Enter" });
    await flushPromises();
  };
  await ask("为什么听不清人声");
  expect(ui.find(id("web-audition-1")).exists()).toBe(false);
  await ask("人声靠前一点，低音别动");
  expect(get("web-audition-1").exists()).toBe(true);
  expect(ui.find(id("web-audition-2")).exists()).toBe(false);
  await ask("想听得舒服一点");
  expect(control).not.toHaveBeenCalled();
  await click("web-audition-2");
  expect(s.params.treble).toBe(-3);
  const panel = get("web-agent-panel");
  (panel.element as HTMLDetailsElement).open = false;
  await panel.trigger("toggle");
  await flushPromises();
  expect(s.params.treble).toBe(0);
  (panel.element as HTMLDetailsElement).open = true;
  await ask("人声提高 1 dB");
  await click("web-audition-1");
  expect(s.params.speech).toBe(1);
  await ui.setProps({ visible: false });
  await flushPromises();
  expect(s.params.speech).toBe(0);
  expect(s.history).toHaveLength(0);
  expect(control).toHaveBeenCalledTimes(4);
});

it("F05 F15 输出确认、校准和热拔插关闭监听，输入轨道结束释放资源", async () => {
  const { ui, s, click, set, get, confirm, devices, track, request } = await setup();
  await set(`${id("live-devices")} select`, "input-a");
  await click("live-mic");
  expect(devices.getUserMedia).toHaveBeenCalledWith(
    expect.objectContaining({ audio: expect.objectContaining({ deviceId: { exact: "input-a" } }) }),
  );
  confirm.mockReturnValueOnce(false);
  await set(sink, "output-a");
  expect(ui.get<HTMLSelectElement>(sink).element.value).toBe("");
  await set(sink, "output-a");
  expect(get("live-active-output").text()).toContain("耳机甲");
  await set(id("calibration-pan"), "0.2");
  await click("calibration-apply");
  expect(s.graph!.calibrate).toHaveBeenCalledWith(expect.objectContaining({ pan: 0.2 }));
  expect(s.params.pan).toBe(0);
  confirm.mockReturnValueOnce(false);
  await click(l.listen);
  expect(s.listening).toBe(-1);
  await click(l.listen);
  expect(s.listening).toBe(1);
  await click(l.disable);
  expect(s.listening).toBe(-1);
  await click(l.listen);
  devices.enumerateDevices.mockResolvedValue([]);
  devices.dispatchEvent(new Event("devicechange"));
  await flushPromises();
  expect(s.listening).toBe(-1);
  expect(s.output).toBe("output-a");
  expect(ui.text()).toContain(errors.DEVICE_LOST);
  track.onended!();
  await flushPromises();
  expect(request).toHaveBeenCalledWith("device", { step: 0 });
  expect(track.stop).toHaveBeenCalledOnce();
  expect(s.state).toBe("degraded");
  expect(s.mask).toBe(0);
});

async function recorded() {
  const fixture = await setup();
  const { s, click, file, request, ui, back, control } = fixture;
  await click(l.folder);
  expect(ui.text()).toContain("3 MiB");
  await file();
  await click("live-record");
  expect(s.recording).toBe("active");
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  await click(l.recPause);
  expect(s.recording).toBe("paused");
  await click("live-back");
  expect(back).not.toHaveBeenCalled();
  expect(ui.text()).toContain(l.stopFirst);
  await click(l.resume);
  const take = (request.mock.calls.find(([kind]) => kind === "arm")![1] as { take: Take }).take;
  expect(take.tracks.map((t) => t.tap)).toEqual([0, 4, 5]);
  s.graph!.saved = { ...take, status: "complete", frames: "2" };
  await click("live-record");
  expect(control.mock.calls.filter(([kind]) => kind === "record").map(([, n]) => n)).toEqual([1, 0, 1, 2]);
  expect(s.saved?.id).toBe(take.id);
  expect(s.recording).toBe("off");
  // 在磁盘回读边界提供分轨样本，使用生产分卷器生成 WAV。
  const reopen = vi.spyOn(store, "reopen").mockImplementation(async (_, __, tap) => {
    const pcm = new Float32Array([tap / 16, -0.25, 0.5, 0]);
    return new SegmentSource([new Blob([header(48000, 2), pcm])], 48000, `tap-${tap}`);
  });
  return { ...fixture, reopen };
}

it.each([0, 4, 5])("F27 录制后导出并确认交接 tap=%i，保留 PCM，先关闭实时图", async (tap) => {
  const { s, click, set, save, back, confirm } = await recorded();
  await set(label(l.track), String(tap));
  await click("live-wav");
  expect(save).toHaveBeenCalledWith(expect.any(File), `tap-${tap}-001.wav`);
  confirm.mockReturnValueOnce(false);
  await click("live-studio");
  expect(back).not.toHaveBeenCalled();
  expect(s.state).toBe("running");
  const close = s.graph!.context.close;
  await click("live-studio");
  expect(close.mock.invocationCallOrder[0]).toBeLessThan(back.mock.invocationCallOrder[0]!);
  const wav = back.mock.calls[0]![0]!;
  expect(wav.name).toBe(`tap-${tap}-001.wav`);
  const reader = new FileReader();
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = reject;
    reader.readAsArrayBuffer(wav);
  });
  expect([...new Float32Array(bytes, 44)]).toEqual([tap / 16, -0.25, 0.5, 0]);
});

it("F27 分卷切轨清空选择，隐藏页面后拒绝迟到的交接", async () => {
  const { ui, s, click, set, back } = await recorded();
  const parts = [new File([], "a.wav"), new File([], "b.wav")];
  const files = vi.spyOn(s, "files").mockResolvedValue(parts);
  await click("live-studio");
  await set(label(l.selectVolume), "1");
  await set(label(l.track), "0");
  expect(ui.find(label(l.selectVolume)).exists()).toBe(false);
  let finish!: (files: File[]) => void;
  files.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  await click("live-studio");
  await ui.setProps({ visible: false });
  finish(parts);
  await flushPromises();
  expect(ui.find(label(l.selectVolume)).exists()).toBe(false);
  expect(back).not.toHaveBeenCalled();
  await ui.setProps({ visible: true });
  await click("live-studio");
  await set(label(l.selectVolume), "1");
  await click("live-studio");
  expect(back).toHaveBeenCalledWith(parts[1]);
});

it("F27 重渲染交接失败显示原因，损坏索引提示、工程导出与删除确认", async () => {
  const { ui, s, click, back, dir, confirm } = await recorded();
  const saved = s.saved!;
  const exportProject = vi.spyOn(store, "exportProject").mockResolvedValue(undefined);
  await click(l.project);
  expect(exportProject).toHaveBeenCalledWith(dir, saved, dir);
  const rendered = new File([], "render.wav");
  back.mockRejectedValueOnce(Error("导入失败"));
  await ui.getComponent(TakeTimeline).props("transfer")(rendered);
  expect(back).toHaveBeenCalledWith(rendered);
  expect(ui.text()).toContain(`${l.handoffFailed} 导入失败`);
  vi.spyOn(store, "listTakes").mockResolvedValueOnce({ takes: [saved], damaged: ["take-bad"] });
  await click(l.inspect);
  expect(ui.text()).toContain(`${l.recoverable} · 1`);
  confirm.mockReturnValueOnce(false);
  await click(l.remove);
  expect(dir.removeEntry).not.toHaveBeenCalled();
  await click(l.remove);
  expect(dir.removeEntry).toHaveBeenCalledWith(saved.id, { recursive: true });
  expect(s.saved).toBeNull();
});
