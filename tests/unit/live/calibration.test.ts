// @vitest-environment jsdom
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import {
  calibrationHeadroom,
  calibrationKey,
  calibrationPatch,
  decodeBook,
  editBook,
  emptyBook,
  encodeBook,
  exportCalibration,
  importCalibration,
  neutralCalibration,
} from "../../../src/core/live/calibration";
import { defaults, type Patch } from "../../../src/core/live/parameters";
import DeviceCalibration from "../../../src/ui/live/DeviceCalibration.vue";

enableAutoUnmount(afterEach);
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});
const fixture = {
  model: "合成测试夹具",
  source: "单元测试生成",
  conditions: "无实物测量",
  license: "仅测试，不代表型号授权",
  target: "零参考",
  measuredDb: [1, 0, 0, -3, -3, 0, 0, 0, 0, 0],
  targetDb: Array(10).fill(0),
};
const data = (changes = {}) => JSON.stringify({ version: 1, name: "测试", measurement: { ...fixture, ...changes } });
it.each([44100, 48000, 96000])("按实际采样率 %i 估计相邻段叠加，保留原始读数与手调值", (rate) => {
  const c = importCalibration(data(), rate);
  expect(c.measurement).toEqual(fixture);
  expect(c.bandsDb).toEqual([-1, 0, 0, 3, 3, 0, 0, 0, 0, 0]);
  const { peak } = calibrationHeadroom(c, rate);
  expect(peak).toBeGreaterThan(3);
  expect(peak + c.preampDb).toBeLessThanOrEqual(0);
  expect(peak + c.preampDb).toBeGreaterThan(-0.101);
  c.pan = -0.25;
  c.bandsDb[1] = -2;
  expect(importCalibration(exportCalibration(c), rate)).toEqual(c);
  expect(calibrationPatch(c, rate)).toEqual({
    ...defaults(),
    "input.gainDb": c.preampDb,
    pan: -0.25,
    "g10.0": -1,
    "g10.1": -2,
    "g10.3": 3,
    "g10.4": 3,
  });
});
it("拒绝缺失来源、非法频带、许可缺失、陌生端点和越权字段", () => {
  for (const changes of [
    { source: " " },
    { license: null },
    { target: 1 },
    { model: "" },
    { conditions: "" },
    { measuredDb: [0] },
    { targetDb: Array(10).fill("1") },
    { targetDb: Array(10).fill(14) },
    { extra: true },
  ]) {
    expect(() => importCalibration(data(changes), 48000)).toThrow();
  }
  for (const changes of [
    { version: 2 },
    { name: "" },
    { pan: 1.1 },
    { pan: 0.005 },
    { preampDb: 1 },
    { preampDb: -25 },
    { outputId: "B" },
    { mute: 0 },
    { bandsDb: Array(10).fill(12.1) },
  ]) {
    expect(() =>
      importCalibration(JSON.stringify({ ...neutralCalibration(), name: "X", ...changes }), 48000),
    ).toThrow();
  }
  expect(() => importCalibration(" ".repeat(32769), 48000)).toThrow("TOO_LARGE");
  expect(() => importCalibration(data(), 32000)).toThrow();
  expect(() => calibrationPatch({ ...neutralCalibration(), pan: Infinity }, 48000)).toThrow();
});
it("已保存配置与草稿分离，复制和重命名不覆盖同名配置", () => {
  const original = editBook({ ...emptyBook(), draft: importCalibration(data(), 48000) }, "save", " 甲 ");
  const edited = { ...original, draft: { ...original.draft, pan: 1 } };
  const copied = editBook(edited, "copy", "乙");
  expect(copied.draft.pan).toBe(0);
  expect(copied.saved[0]?.bandsDb).not.toBe(copied.saved[1]?.bandsDb);
  expect(() => editBook(copied, "rename", "甲")).toThrow("DUPLICATE");
  const renamed = editBook(copied, "rename", "丙");
  expect(renamed.saved.map((c) => c.name)).toEqual(["丙", "甲"]);
  expect(editBook(renamed, "delete", "")).toEqual(original);
  expect(editBook(original, "delete", "")).toEqual(emptyBook());
  expect(editBook(edited, "reset", "").draft.measurement).toBeNull();
  expect(editBook(edited, "restore", "")).toEqual(original);
});
it("拒绝逻辑输出、串设备记录及损坏的存储", () => {
  for (const id of ["", " ", "default", "communications", "unknown", "none"]) expect(calibrationKey(id)).toBe("");
  const key = calibrationKey("private-output-A");
  const saved = editBook(emptyBook(), "save", "自定义");
  const raw = encodeBook(key, saved);
  expect(raw).not.toContain("private-output-A");
  expect(decodeBook(key, raw)).toEqual(saved);
  expect(() => decodeBook(calibrationKey("B"), raw)).toThrow();
  expect(() => decodeBook(key, raw.replace("自定义", "被修改"))).toThrow();
  expect(() => decodeBook("", null)).toThrow();
});

function panel(outputId = "A") {
  const applyCalibration = vi.fn<(values: Patch) => Promise<void>>().mockResolvedValue(undefined);
  const wrapper = mount(DeviceCalibration, { props: { outputId, rate: 48000, disabled: false, applyCalibration } });
  const field = (id: string) => wrapper.get(`[data-testid="calibration-${id}"]`);
  const click = async (label: string) =>
    wrapper
      .findAll("button")
      .find((b) => b.text().startsWith(label))!
      .trigger("click");
  return { wrapper, field, applyCalibration, click };
}
it("切换 A/B/A 和重新打开只恢复草稿，显式确认才提交完整 patch", async () => {
  const { wrapper, field, applyCalibration, click } = panel();
  await field("name").setValue("个人");
  await field("pan").setValue("-0.5");
  await field("save").trigger("click");
  await field("g10.0").setValue("3");
  expect(field("apply").attributes("disabled")).toBeDefined();
  await click("采用建议");
  await wrapper.setProps({ outputId: "B" });
  expect(wrapper.find("select").exists()).toBe(false);
  expect(field("undo").attributes("disabled")).toBeDefined();
  await field("pan").setValue("1");
  await wrapper.setProps({ outputId: "A" });
  expect(wrapper.get("option").text()).toContain("个人");
  expect(applyCalibration).not.toHaveBeenCalled();
  await field("apply").trigger("click");
  expect(applyCalibration).toHaveBeenCalledTimes(1);
  expect(applyCalibration.mock.calls[0]?.[0]).toEqual({
    ...defaults(),
    pan: -0.5,
    "g10.0": 3,
    "input.gainDb": expect.any(Number),
  });
  expect(applyCalibration.mock.calls[0]?.[0]["input.gainDb"]).toBeLessThanOrEqual(-3);
  const reopened = panel("B");
  expect((reopened.field("pan").element as HTMLInputElement).value).toBe("1");
  expect(reopened.applyCalibration).not.toHaveBeenCalled();
});
it("删除后撤销恢复存储，默认输出禁用编辑", async () => {
  const { wrapper, field, click, applyCalibration } = panel("default");
  expect(wrapper.find("fieldset").exists()).toBe(false);
  await wrapper.setProps({ outputId: "A" });
  await field("name").setValue("一");
  await field("save").trigger("click");
  const raw = localStorage.getItem(calibrationKey("A"));
  await click("删除所选");
  await click("确认删除");
  expect(wrapper.find("select").exists()).toBe(false);
  await field("undo").trigger("click");
  expect(localStorage.getItem(calibrationKey("A"))).toBe(raw);
  expect(applyCalibration).not.toHaveBeenCalled();
});
it("导入只生成草稿，监听拒绝后可重试", async () => {
  const { wrapper, field, applyCalibration } = panel();
  const input = wrapper.get('input[type="file"]');
  Object.defineProperty(input.element, "files", { value: [{ size: 512, text: async () => data() }] });
  await input.trigger("change");
  await flushPromises();
  expect(wrapper.text()).toContain(fixture.license);
  expect(wrapper.find("select").exists()).toBe(false);
  expect(applyCalibration).not.toHaveBeenCalled();
  applyCalibration.mockRejectedValueOnce(Error("DEVICE_LOST"));
  await field("apply").trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain("重试");
  await field("apply").trigger("click");
  await flushPromises();
  expect(wrapper.get('[role="status"]').text()).toContain("已应用");
  expect(applyCalibration).toHaveBeenLastCalledWith(calibrationPatch(importCalibration(data(), 48000), 48000));
});
it("拒绝迟到导入和旧设备回执，禁用期间不能应用", async () => {
  const { wrapper, field, applyCalibration } = panel();
  let finish!: (s: string) => void;
  const input = wrapper.get('input[type="file"]');
  const text = () =>
    new Promise<string>((resolve) => {
      finish = resolve;
    });
  Object.defineProperty(input.element, "files", { value: [{ size: 100, text }] });
  await input.trigger("change");
  await wrapper.setProps({ outputId: "B" });
  finish(data());
  await flushPromises();
  expect(localStorage.length).toBe(0);
  let done!: () => void;
  applyCalibration.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        done = resolve;
      }),
  );
  await field("apply").trigger("click");
  await wrapper.setProps({ outputId: "A", disabled: true });
  done();
  await flushPromises();
  expect(wrapper.get('[role="status"]').text()).toBe("");
  await field("apply").trigger("click");
  expect(applyCalibration).toHaveBeenCalledTimes(1);
});
it("窗口冲突及写入失败不覆盖已有记录", async () => {
  const a = panel(),
    b = panel();
  await a.field("pan").setValue("0.5");
  const raw = localStorage.getItem(calibrationKey("A"));
  await b.field("pan").setValue("-1");
  expect(b.wrapper.get('[role="alert"]').text()).toContain("其他窗口");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error("quota");
  });
  await a.field("pan").setValue("-1");
  expect(a.wrapper.get('[role="alert"]').text()).toContain("保存失败");
  expect(localStorage.getItem(calibrationKey("A"))).toBe(raw);
});
