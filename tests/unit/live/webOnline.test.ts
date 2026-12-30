// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, vi, afterEach } from "vitest";
import { shallowReactive } from "vue";
import { LiveSession } from "../../../src/app/live/session";
import WebOnline from "../../../src/ui/live/WebOnline.vue";
import { requestAgentStream } from "../../../src/core/llm/stream-client";
import { suggest } from "../../../src/app/live/modelGateway";
vi.mock("../../../src/app/agent-config", () => ({
  localAgent: true,
  AGENT_CONFIG: { enabled: true, model: "test", timeoutMs: 1000 },
}));
vi.mock("../../../src/app/live/autoSample", () => ({ inputSample: () => ({ rms: -20.14 }) }));
vi.mock("../../../src/core/llm/stream-client", () => ({ requestAgentStream: vi.fn() }));
vi.mock("../../../src/app/live/modelGateway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/app/live/modelGateway")>()),
  hasGateway: () => true,
  suggest: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());
function setup() {
  const session = shallowReactive(new LiveSession());
  Object.assign(session, { graph: { rate: 48000 }, sources: [{ name: "secret-file" }], state: "running" });
  const view = mount(WebOnline, { props: { session, query: "private prompt" } });
  return { view, session };
}
it("L05 拒绝零请求，聊天只发一次许可字段，返回单独试调提案", async () => {
  const { view, session } = setup();
  await view.get("button").trigger("click");
  await view.findAll("button")[2]!.trigger("click");
  expect(requestAgentStream).not.toHaveBeenCalled();
  expect(suggest).not.toHaveBeenCalled();
  const content = JSON.stringify({
    plan: { mode: "tools", steps: [{ tool: "propose_live", args: { variants: [{ param: "speech", deltaDb: 1 }] } }] },
  });
  vi.mocked(requestAgentStream).mockResolvedValue({ content } as Awaited<ReturnType<typeof requestAgentStream>>);
  await view.get("button").trigger("click");
  const send = view.findAll("button")[1]!;
  await Promise.all([send.trigger("click"), send.trigger("click")]);
  await flushPromises();
  expect(requestAgentStream).toHaveBeenCalledTimes(1);
  const payload = JSON.stringify(vi.mocked(requestAgentStream).mock.calls[0]![1]);
  expect(payload).toContain("-20.1");
  expect(payload).not.toMatch(/secret-file|private prompt/);
  expect(view.emitted("proposal")).toEqual([[[{ speech: 1 }]]]);
  expect(session.params.speech).toBe(0);
  view.unmount();
});
it("L05 旧双字段接口独立，目标变化丢弃晚到建议", async () => {
  const { view, session } = setup();
  await view.get("input").setValue(false);
  vi.mocked(suggest).mockResolvedValue({ param: "speech", delta: 1, requestId: "test" });
  await view.get("button").trigger("click");
  const sent = view.findAll("button")[1]!.trigger("click");
  session.output = "changed";
  await sent;
  await flushPromises();
  expect(suggest).toHaveBeenCalledTimes(1);
  expect(requestAgentStream).not.toHaveBeenCalled();
  expect(view.emitted("proposal")).toBeUndefined();
  view.unmount();
});
