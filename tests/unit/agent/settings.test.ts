// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import {
  AGENT_CONFIG,
  agentDefaults,
  checkedSettings,
  restoreSettings,
  saveSettings,
} from "../../../src/app/agent-config";
import AgentSettings from "../../../src/ui/components/agent/AgentSettings.vue";
import SettingsDialog from "../../../src/ui/components/SettingsDialog.vue";
import { catalog, chooseModel } from "../../../src/app/agent-models";
import { allowsEffort, CUSTOM_EFFORTS, type ModelProfile } from "../../../src/core/llm/models";

const profile: ModelProfile = {
  id: "custom:11111111-2222-4333-8444-555555555555",
  url: "https://opencode.ai/inference/go/openai/v1",
  fullUrl: false,
  modelId: "deepseek-v4.1-flash",
  name: "手添模型",
  effort: "high",
  hasKey: true,
  jsonMode: false,
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  catalog.models = [];
  saveSettings(agentDefaults);
  localStorage.clear();
});

it("参数保存同时更新对话依赖并可重新加载", () => {
  const updated = {
    ...agentDefaults,
    enabled: true,
    model: profile.id,
    reasoningEffort: "low",
    maxTurns: 2,
    maxToolCalls: 1,
    timeoutMs: 55000,
    maxRetries: 1,
    maxIterations: 2,
  };
  saveSettings(updated);
  expect(AGENT_CONFIG).toEqual(updated);
  expect(restoreSettings().config).toEqual(updated);
});

it.each([
  { key: "private" },
  { endpoint: "//example.com" },
  { endpoint: "/\\example.com" },
  { endpoint: "/other" },
  { enabled: true, model: profile.id, endpoint: "/other" },
  { enabled: true, model: profile.modelId },
  { enabled: true, model: "custom:invalid" },
  { enabled: true, model: [profile.id] },
  { enabled: true, model: "" },
  { enabled: false, model: profile.id },
  { reasoningEffort: "medium" },
  { enabled: true, model: profile.id, reasoningEffort: "constructor" },
  { timeoutMs: 999 },
  { maxRetries: 11 },
  { maxTurns: -1 },
  { maxTurns: 10001 },
  { maxToolCalls: 129 },
  { maxIterations: 1.5 },
])("拒绝无效配置 %#", (patch) => {
  expect(() => checkedSettings({ ...agentDefaults, ...patch })).toThrow();
  expect(localStorage.getItem("audiolens.agent.v1")).toBeNull();
});

it.each([
  { maxRetries: 3, maxTurns: 0, maxToolCalls: 9 },
  { maxRetries: 10, maxTurns: 10000, maxToolCalls: 128 },
])("合法预算原样保留 %#", (budget) => {
  const config = { ...agentDefaults, ...budget };
  expect(checkedSettings(config)).toEqual(config);
});

it("存储损坏时回退离线，写入被拒绝时保留原设置", () => {
  localStorage.setItem("audiolens.agent.v1", "{");
  expect(restoreSettings().config.enabled).toBe(false);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error();
  });
  expect(() => saveSettings({ ...agentDefaults, maxRetries: 1 })).toThrow("浏览器");
  expect(AGENT_CONFIG).toEqual(agentDefaults);
});

it.each([
  { enabled: true, model: profile.modelId },
  { enabled: true, model: profile.id, endpoint: "/legacy" },
  { enabled: false, model: profile.id },
])("旧设置回退离线并保留运行参数 %#", (patch) => {
  localStorage.setItem("audiolens.agent.v1", JSON.stringify({ ...agentDefaults, ...patch, maxTurns: 2 }));
  expect(restoreSettings().config).toEqual({ ...agentDefaults, enabled: false, model: "", maxTurns: 2 });
});

it("离线且没有目录时，仍可打开助手参数并独立保存", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const wrapper = mount(SettingsDialog, { props: { open: true, theme: "dark", start: "params" } });
  const form = wrapper.get("form");
  expect(
    form
      .findAll("input")
      .map((input) => input.attributes("name"))
      .sort(),
  ).toEqual(["maxIterations", "maxRetries", "maxToolCalls", "maxTurns", "timeoutMs"]);
  expect(form.findAll('input[type="number"]')).toHaveLength(5);
  expect(form.find("select").exists()).toBe(false);
  expect(form.findAll("button")).toHaveLength(1);
  await form.get('[name="maxTurns"]').setValue(2);
  await form.trigger("submit");
  expect(restoreSettings().config).toMatchObject({ enabled: false, model: "", maxTurns: 2 });
  expect(fetch).not.toHaveBeenCalled();
  wrapper.unmount();
});

it("保存五项参数不会覆盖期间切换的模型和档位，离线时清空 ID", async () => {
  const wrapper = mount(AgentSettings);
  expect(() => chooseModel(profile.id)).toThrow("MISSING");
  catalog.models = [profile];
  await wrapper.get('[name="timeoutMs"]').setValue(30000);
  chooseModel(profile.id, "low");
  await wrapper.get("form").trigger("submit");
  expect(restoreSettings().config).toMatchObject({ model: profile.id, reasoningEffort: "low", timeoutMs: 30000 });
  chooseModel("");
  expect(restoreSettings().config).toEqual({ ...agentDefaults, model: "", timeoutMs: 30000 });
  wrapper.unmount();
});

it("Go 预设与完整地址限制相同，其他服务的同名模型保留全部档位", () => {
  const levels = (draft: ModelProfile) => Object.keys(CUSTOM_EFFORTS).filter((level) => allowsEffort(draft, level));
  for (const draft of [profile, { ...profile, fullUrl: true, url: `${profile.url}/chat/completions/` }]) {
    expect(levels(draft)).toEqual(["off", "low", "high", "max"]);
    expect(levels({ ...draft, modelId: "deepseek-v4-pro" })).toEqual(["off", "high", "max"]);
  }
  expect(levels({ ...profile, url: "https://example.com/v1" })).toEqual(Object.keys(CUSTOM_EFFORTS));
});

it("本机目录无需 go 字段，忽略非 UUID 条目，删除当前模型后保留参数", async () => {
  const marker = document.createElement("meta");
  marker.name = "audiolens-local-agent";
  document.head.append(marker);
  const presets = { "OpenCode Go": profile.url };
  const response = (models: ModelProfile[]) => Response.json({ models, storage: "session", presets });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response([profile, { ...profile, id: profile.modelId }]))
    .mockResolvedValueOnce(response([]));
  vi.stubGlobal("fetch", fetch);
  vi.resetModules();
  try {
    const models = await import("../../../src/app/agent-models");
    const settings = await import("../../../src/app/agent-config");
    await models.refreshModels();
    expect(models.catalog).toEqual({ models: [profile], storage: "session", presets });
    models.chooseModel(profile.id);
    settings.saveRuntimeParameters({ ...settings.AGENT_CONFIG, maxIterations: 1 });
    await models.deleteModel(profile.id);
    expect(settings.AGENT_CONFIG).toEqual({ ...agentDefaults, maxIterations: 1 });
    expect(settings.restoreSettings().config).toEqual(settings.AGENT_CONFIG);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/agent/models", "/api/agent/models"]);
  } finally {
    marker.remove();
    vi.resetModules();
  }
});
