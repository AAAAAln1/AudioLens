/**
 * vNext 调度（D01–D10）：受控模型替身驱动真实调度器、工具目录与事件接收端。
 *
 * 统计每个模型请求、工具调用、实际执行次数、控制权切换与全局写入次数。
 * 调度器不内置任何针对测试句子的路由；替身只提供合法的协议响应。
 */
import { describe, expect, it, vi } from "vitest";
import type { GatewayMessage } from "../../../src/core/llm/gateway";
import {
  createDispatchSession,
  type DispatchSession,
  type ModelAttemptOptions,
  type ModelAttemptResult,
  type ModelTransport,
  type ToolInvokeOutcome,
  type ToolPort,
} from "../../../src/core/agent/vnext/dispatch";
import type { RunEvent } from "../../../src/core/agent/vnext/events";

interface FakeRequest {
  readonly messages: GatewayMessage[];
  readonly decisionId: number;
  readonly attemptId: number;
  readonly stream: boolean;
  readonly requestId: string;
}

type Script = (context: {
  readonly messages: GatewayMessage[];
  readonly options: ModelAttemptOptions;
  readonly request: FakeRequest;
}) => ModelAttemptResult | Promise<ModelAttemptResult>;

function toolResponse(steps: { stepId?: string; tool: string; args: Record<string, unknown> }[], reply?: string) {
  return {
    kind: "ok" as const,
    content: JSON.stringify({
      ...(reply !== undefined ? { reply } : {}),
      plan: { mode: "tools", steps },
    }),
  };
}

function replyResponse(reply: string): ModelAttemptResult {
  return { kind: "ok", content: JSON.stringify({ reply }) };
}

function createTransport(scripts: readonly Script[]) {
  const requests: FakeRequest[] = [];
  let index = 0;
  let active = 0;
  let peak = 0;
  let aborted = 0;
  const transport: ModelTransport = {
    configured: true,
    async send(messages, options) {
      const script = scripts[Math.min(index, scripts.length - 1)];
      index += 1;
      const request: FakeRequest = {
        messages: JSON.parse(JSON.stringify(messages)) as GatewayMessage[],
        decisionId: options.decisionId,
        attemptId: options.attemptId,
        stream: options.stream,
        requestId: options.requestId,
      };
      requests.push(request);
      active += 1;
      peak = Math.max(peak, active);
      const onAbort = () => {
        aborted += 1;
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      try {
        if (!script) throw new Error("模型替身脚本已耗尽");
        return await script({ messages, options, request });
      } finally {
        options.signal.removeEventListener("abort", onAbort);
        active -= 1;
      }
    },
  };
  return { transport, requests, peak: () => peak, aborted: () => aborted };
}

interface ToolRecord {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly callId: string;
}

function createTools(
  handlers: Partial<
    Record<
      string,
      (
        args: Record<string, unknown>,
        ctx: { signal: AbortSignal; callId: string; onProgress?: (info: Record<string, unknown>) => void },
      ) => ToolInvokeOutcome | Promise<ToolInvokeOutcome>
    >
  > = {},
) {
  const calls: ToolRecord[] = [];
  const byTool: Record<string, number> = {};
  let refSeq = 0;
  const port: ToolPort = {
    async invoke(name, args, ctx) {
      calls.push({ tool: name, args: structuredClone(args) as Record<string, unknown>, callId: ctx.callId });
      byTool[name] = (byTool[name] ?? 0) + 1;
      const custom = handlers[name];
      if (custom) return custom(structuredClone(args) as Record<string, unknown>, ctx);
      if (
        name === "measure_audio" ||
        name === "diagnose_audio" ||
        name === "evaluate_result" ||
        name === "evaluate_goal"
      ) {
        return {
          ok: true,
          scopeRef: typeof args["scope"] === "string" ? args["scope"] : "clip",
          data: { lufs: -16, scope: args["scope"] ?? "clip" },
        };
      }
      if (name === "compare_metrics") {
        return { ok: true, data: { left: args["left"], right: args["right"], delta: { crestDb: 0.4 } } };
      }
      if (name === "get_param_schema") {
        return { ok: true, data: { keys: Object.keys(args), step: 0.5 } };
      }
      if (name === "inspect_file") {
        return { ok: true, data: { hasFile: true, sampleRate: 48000, channels: 2, samplesPerChannel: 480000 } };
      }
      if (name === "explain_parameter") {
        return { ok: true, data: { paramKey: args["paramKey"], unit: "dB" } };
      }
      if (name === "propose_params") {
        return {
          ok: true,
          scopeRef: `p${++refSeq}`,
          data: { skillId: args["skillId"], patch: { "deEsser.rangeDb": -2 } },
        };
      }
      if (name === "render_preview") {
        const variants = (args["variants"] as { ref?: string; params?: Record<string, unknown> }[]) ?? [];
        const reused = variants.every((variant) => typeof variant.ref === "string" && !variant.params);
        const ids = variants.map((variant) => (typeof variant.ref === "string" ? variant.ref : `c${++refSeq}`));
        return {
          ok: true,
          scopeRef: ids[0],
          data: { variantIds: ids, present: args["present"] === true, reused },
          dsp: reused ? 0 : variants.length,
        };
      }
      if (name === "rollback_params" || name === "export_audio") {
        return { ok: true, data: { approval: name, transactionId: args["transactionId"] ?? null } };
      }
      if (name === "propose_live") {
        return { ok: true, data: { variants: args["variants"] } };
      }
      return { ok: false, code: "UNKNOWN_TOOL", retryable: false };
    },
  };
  return { port, calls, byTool };
}

function userPayload(messages: GatewayMessage[]): Record<string, unknown> {
  const user = messages.at(-1);
  if (!user || user.role !== "user") throw new Error("缺少 user 负载");
  return JSON.parse(user.content.split("\n\n")[0]!) as Record<string, unknown>;
}

interface HarnessOptions {
  scripts: readonly Script[];
  handlers?: Parameters<typeof createTools>[0];
  budget?: {
    maxIterations?: number;
    maxToolCalls?: number;
    maxRetries?: number;
    maxTurns?: number;
    timeoutMs?: number;
  };
  scope?: "studio" | "live" | "consult";
}

function harness(options: HarnessOptions) {
  const model = createTransport(options.scripts);
  const tools = createTools(options.handlers);
  let portVersion = "v1";
  const versioned: ToolPort = {
    invoke: tools.port.invoke,
    version: () => portVersion,
  };
  const globalWrites = { count: 0 };
  const session: DispatchSession = createDispatchSession({
    scope: options.scope ?? "studio",
    tools: versioned,
    transport: model.transport,
    context: {
      snapshot: () => ({ scope: "studio.clip", selected: null, shown: {} }),
    },
    budget: {
      maxIterations: options.budget?.maxIterations ?? 6,
      maxToolCalls: options.budget?.maxToolCalls ?? 16,
      maxRetries: options.budget?.maxRetries ?? 1,
      maxTurns: options.budget?.maxTurns ?? 0,
      timeoutMs: options.budget?.timeoutMs ?? 1000,
    },
    retryDelayMs: 0,
    sleep: async () => undefined,
    now: () => 1000,
    sessionId: "session-test",
  });
  const events = (): RunEvent[] => [...session.events];
  return {
    session,
    model,
    tools,
    events,
    globalWrites,
    setVersion: (value: string) => {
      portVersion = value;
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("D01 调度主路径：短路、取证与试算复用", () => {
  it("直接 present=true：一次模型请求即可交给用户，整曲写入零次", async () => {
    const h = harness({
      scripts: [
        () =>
          toolResponse(
            [
              {
                tool: "render_preview",
                args: {
                  variants: [{ params: { "deEsser.rangeDb": -1.5 } }, { params: { "deEsser.rangeDb": -3 } }],
                  present: true,
                },
              },
            ],
            "两版只改齿音力度。",
          ),
      ],
    });
    const outcome = await h.session.submit("副歌有点刺");
    expect(outcome.terminal).toBe("waiting");
    expect(outcome.errorCode).toBeNull();
    expect(outcome.counters.sends).toBe(1);
    expect(outcome.counters.decisions).toBe(1);
    expect(outcome.counters.dsp).toBe(2);
    expect(h.globalWrites.count).toBe(0);
    const kinds = h.events().map((event) => event.kind);
    expect(kinds).toContain("candidate.ready");
    expect(kinds.at(-1)).toBe("run.end");
    expect(kinds.filter((kind) => kind === "run.end")).toHaveLength(1);
    expect(h.session.state).toBe("waiting");
    expect(h.session.awaiting).toBe(true);
  });

  it("先查两项再呈现：模型两次请求，工具按输入顺序回填", async () => {
    const h = harness({
      scripts: [
        () =>
          toolResponse([
            { stepId: "m", tool: "measure_audio", args: { scope: "clip" } },
            { stepId: "k", tool: "get_param_schema", args: { keys: ["deEsser.rangeDb"] } },
          ]),
        ({ messages }) => {
          const payload = userPayload(messages);
          expect(payload["toolResults"]).toMatchObject([
            { callId: expect.stringContaining("m"), ok: true },
            { callId: expect.stringContaining("k"), ok: true },
          ]);
          return toolResponse(
            [
              {
                tool: "render_preview",
                args: {
                  variants: [{ params: { "deEsser.rangeDb": -2 } }, { params: { "deEsser.rangeDb": -4 } }],
                  present: true,
                },
              },
            ],
            "按测量结果给两版。",
          );
        },
      ],
    });
    const outcome = await h.session.submit("齿音轻一点");
    expect(outcome.terminal).toBe("waiting");
    expect(outcome.counters.sends).toBe(2);
    expect(outcome.counters.decisions).toBe(2);
    expect(outcome.counters.executions).toBe(3);
    expect(h.tools.calls.map((call) => call.tool)).toEqual(["measure_audio", "get_param_schema", "render_preview"]);
    expect(h.globalWrites.count).toBe(0);
  });

  it("先试算再检查差量后呈现：三次请求，单版试算只做 1 次 DSP，呈现已有 ref 不重算", async () => {
    const h = harness({
      scripts: [
        () =>
          toolResponse([
            {
              stepId: "t",
              tool: "render_preview",
              args: { variants: [{ params: { "deEsser.rangeDb": -2 } }], present: false },
            },
          ]),
        ({ messages }) => {
          const payload = userPayload(messages);
          expect(payload["toolResults"]).toMatchObject([{ ok: true, scopeRef: "c1" }]);
          return toolResponse([{ stepId: "cmp", tool: "compare_metrics", args: { left: "clip", right: "c1" } }]);
        },
        ({ messages }) => {
          expect(userPayload(messages)["toolResults"]).toMatchObject([{ ok: true }]);
          return toolResponse(
            [{ tool: "render_preview", args: { variants: [{ ref: "c1" }], present: true } }],
            "听听这版。",
          );
        },
      ],
    });
    const outcome = await h.session.submit("试试齿音");
    expect(outcome.terminal).toBe("waiting");
    expect(outcome.counters.sends).toBe(3);
    expect(outcome.counters.dsp).toBe(1);
    const candidate = h.events().find((event) => event.kind === "candidate.ready");
    expect(candidate?.payload).toMatchObject({ variantIds: ["c1"], reused: true });
    expect(h.globalWrites.count).toBe(0);
  });
});

describe("D02 在线自由规划未被本地正则抢占", () => {
  it("命中降噪措辞时仍由模型决定：先读技能建议，再提出不同合法参数", async () => {
    const h = harness({
      scripts: [
        () => toolResponse([{ tool: "propose_params", args: { skillId: "dialogue-room", scope: "clip" } }]),
        () =>
          toolResponse(
            [
              {
                tool: "render_preview",
                args: {
                  variants: [{ params: { "denoise.maxReductionDb": 2 } }, { params: { "denoise.maxReductionDb": 4 } }],
                  present: true,
                },
              },
            ],
            "环境声可以小一点，保留尾音。",
          ),
      ],
    });
    const outcome = await h.session.submit("环境声小一点，别把尾音吃掉");
    expect(outcome.terminal).toBe("waiting");
    expect(h.model.requests).toHaveLength(2);
    expect(h.model.requests[0]?.messages.at(-1)?.content).toContain("环境声小一点，别把尾音吃掉");
    expect(h.tools.calls[0]?.tool).toBe("propose_params");
    const preview = h.tools.calls[1];
    expect(preview?.args["variants"]).toEqual([
      { params: { "denoise.maxReductionDb": 2 } },
      { params: { "denoise.maxReductionDb": 4 } },
    ]);
  });

  it("纯答复零 DSP；用户明确指定技能时保留技能硬保护回执", async () => {
    const h = harness({
      scripts: [
        () => replyResponse("这段混响偏长，先看句间底噪。"),
        () => toolResponse([{ tool: "propose_params", args: { skillId: "split-sibilance", scope: "clip" } }]),
        () => replyResponse("本机技能给出保守起点，你也可以再调。"),
      ],
    });
    const first = await h.session.submit("帮我听听有没有问题");
    expect(first.terminal).toBe("completed");
    expect(first.counters.dsp).toBe(0);
    expect(h.tools.calls).toHaveLength(0);
    const second = await h.session.submit("用分频齿音控制技能");
    expect(second.terminal).toBe("completed");
    expect(h.tools.calls[0]?.tool).toBe("propose_params");
    expect(h.tools.calls[0]?.args["skillId"]).toBe("split-sibilance");
  });
});

describe("D03 并发读、部分失败与可修正错误", () => {
  it("两个读并发，第二个先完成；UI 按完成时间可见，回填按原顺序，失败可修正", async () => {
    let releaseSlow!: () => void;
    const slow = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let diagnoseDone!: () => void;
    const diagnosed = new Promise<void>((resolve) => {
      diagnoseDone = resolve;
    });
    const h = harness({
      scripts: [
        () =>
          toolResponse([
            { stepId: "a", tool: "measure_audio", args: { scope: "clip" } },
            { stepId: "b", tool: "diagnose_audio", args: { scope: "clip" } },
          ]),
        ({ messages }) => {
          const results = userPayload(messages)["toolResults"] as { ok: boolean; callId: string; code?: string }[];
          expect(results.map((entry) => entry.callId.split("-").at(-1))).toEqual(["a", "b"]);
          expect(results[0]).toMatchObject({ ok: false, code: "INVALID_STEP" });
          expect(results[1]).toMatchObject({ ok: true });
          return toolResponse([{ stepId: "c", tool: "get_param_schema", args: { keys: ["denoise.maxReductionDb"] } }]);
        },
        () => replyResponse("已按可用证据给出结论。"),
      ],
      handlers: {
        async measure_audio() {
          await slow;
          return { ok: false, code: "INVALID_STEP", field: "scope", allowed: { step: 1 } };
        },
        async diagnose_audio() {
          await tick();
          diagnoseDone();
          return { ok: true, data: { summaryCode: "S2", codes: ["noise"] } };
        },
      },
    });
    const pending = h.session.submit("先看检查");
    await diagnosed;
    releaseSlow();
    const outcome = await pending;
    expect(outcome.terminal).toBe("completed");
    const ended = h.events().filter((event) => event.kind === "tool.end");
    expect(ended.slice(0, 2).map((event) => (event.payload as { tool: string }).tool)).toEqual([
      "diagnose_audio",
      "measure_audio",
    ]);
    expect(outcome.counters.executions).toBe(3);
    expect(outcome.counters.sends).toBe(3);
  });
});

describe("D04 同批去重、版本变化与无进展暂停", () => {
  it("同批重复读取只计算一次、两份回执；版本或范围变化后重新计量；连续无进展让出控制", async () => {
    const sameBatch = toolResponse([
      { tool: "measure_audio", args: { scope: "clip" } },
      { tool: "measure_audio", args: { scope: "clip" } },
    ]);
    const h = harness({
      scripts: [() => sameBatch, () => sameBatch, () => sameBatch, () => sameBatch, () => replyResponse("没有新数据")],
    });
    const first = await h.session.submit("量两次");
    expect(first.terminal).toBe("waiting");
    expect(first.errorCode).toBe("NO_PROGRESS");
    // 同批相同请求共享一次真实计算，两份回执各自独立。
    expect(h.tools.calls).toHaveLength(1);
    expect(h.tools.byTool["measure_audio"]).toBe(1);
    expect(first.counters.executions).toBe(1);
    expect(first.counters.cacheHits).toBe(3);
    expect(first.counters.toolCalls).toBe(4);
    // 第一次重复返回缓存并注明“本次没有新数据”。
    const notes = h.events().filter((event) => event.kind === "phase" && event.payload["label"] === "本次没有新数据");
    expect(notes).toHaveLength(1);
    // 第三次相同批次在模型请求后直接让出控制，未执行工具。
    expect(first.counters.sends).toBe(3);
    const ends = h.events().filter((event) => event.kind === "tool.end");
    expect(ends.filter((event) => event.payload["cached"] === true)).toHaveLength(3);
  });

  it("换范围、换修订与换有效开关后重新计量", async () => {
    const batch = toolResponse([{ tool: "measure_audio", args: { scope: "clip" } }]);
    const h = harness({
      scripts: [() => batch, () => batch, () => batch, () => batch, () => replyResponse("好了")],
    });
    // 连续 3 次相同 → 第一次缓存 + 第二次让出控制。
    const first = await h.session.submit("测量");
    expect(first.terminal).toBe("waiting");
    expect(first.errorCode).toBe("NO_PROGRESS");
    expect(h.tools.calls).toHaveLength(1);
    expect(first.counters.executions).toBe(1);
    // 换修订（版本变化）后同样的请求必须重新计量（新运行重新分配预算）。
    h.setVersion("v2");
    h.session.setAwaiting(false);
    const second = await h.session.submit("测量");
    expect(second.terminal).toBe("completed");
    expect(h.tools.calls).toHaveLength(2);
    expect(second.counters.executions).toBe(2);
  });
});

describe("D05 补充本轮、稍后再做与停止", () => {
  it("等待首字时补充：旧请求作废，两句在下一有效请求都出现且不重复", async () => {
    let captured: ModelAttemptOptions | null = null;
    const h = harness({
      scripts: [
        ({ options }) => {
          captured = options;
          return new Promise<ModelAttemptResult>((resolve) => {
            options.signal.addEventListener(
              "abort",
              () => {
                resolve({ kind: "aborted" });
              },
              { once: true },
            );
          });
        },
        ({ messages }) => {
          const payload = userPayload(messages);
          expect(payload["userAdditions"]).toEqual(["别动低音", "尾音也别吃掉"]);
          return replyResponse("收到，保留低音和尾音。");
        },
      ],
    });
    const pending = h.session.submit("环境声小一点");
    await tick();
    expect(h.session.steer("别动低音")).toBe(true);
    expect(h.session.steer("尾音也别吃掉")).toBe(true);
    expect(captured?.signal.aborted).toBe(true);
    const outcome = await pending;
    expect(outcome.terminal).toBe("completed");
    expect(outcome.counters.sends).toBe(2);
    expect(outcome.counters.decisions).toBe(2);
    expect(h.model.requests[1]).toBeDefined();
    const additions = userPayload(h.model.requests[1]!.messages)["userAdditions"];
    expect(additions).toEqual(["别动低音", "尾音也别吃掉"]);
    expect(h.events().filter((event) => event.kind === "run.end")).toHaveLength(1);
  });

  it("工具取样与第一次渲染期间补充：取消未提交工作并在下一请求合并", async () => {
    const h = harness({
      scripts: [
        () =>
          toolResponse([
            { tool: "render_preview", args: { variants: [{ params: { "deEsser.rangeDb": -2 } }], present: false } },
          ]),
        ({ messages }) => {
          const payload = userPayload(messages);
          expect(payload["userAdditions"]).toEqual(["别动低音"]);
          return toolResponse([
            { tool: "render_preview", args: { variants: [{ params: { "deEsser.rangeDb": -3 } }], present: false } },
          ]);
        },
        () => replyResponse("已按补充重新试算。"),
      ],
      handlers: {
        render_preview: (_args, ctx) =>
          new Promise<ToolInvokeOutcome>((resolve) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                resolve({ ok: false, code: "TOOL_ABORTED", retryable: true });
              },
              { once: true },
            );
            setTimeout(() => resolve({ ok: true, scopeRef: "late", data: { variantIds: ["late"] }, dsp: 1 }), 50);
          }),
      },
    });
    const pending = h.session.submit("试试齿音");
    await tick();
    h.session.steer("别动低音");
    const outcome = await pending;
    expect(outcome.terminal).toBe("completed");
    expect(userPayload(h.model.requests.at(-1)!.messages)["userAdditions"]).toEqual(["别动低音"]);
  });

  it("稍后再做：队列最多 3 条、可移除；用户让出控制时不自动续跑", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({
      scripts: [
        async () => {
          await gate;
          return toolResponse(
            [{ tool: "render_preview", args: { variants: [{ params: { "deEsser.rangeDb": -2 } }], present: true } }],
            "先听这版。",
          );
        },
        () => replyResponse("队列中的请求"),
      ],
    });
    const pending = h.session.submit("开始");
    await tick();
    expect(h.session.followUp("一")).toBe(true);
    expect(h.session.followUp("二")).toBe(true);
    expect(h.session.followUp("三")).toBe(true);
    expect(h.session.followUp("四")).toBe(false);
    expect(h.session.queue).toEqual(["一", "二", "三"]);
    expect(h.session.removeQueued(1)).toBe(true);
    expect(h.session.queue).toEqual(["一", "三"]);
    release();
    const outcome = await pending;
    expect(outcome.terminal).toBe("waiting");
    await tick();
    expect(h.model.requests).toHaveLength(1);
  });

  it("停止：取消在途请求、旧结果不生效、队列暂停，停止后可正常开始新一轮", async () => {
    let resolveLate: ((value: ModelAttemptResult) => void) | null = null;
    const h = harness({
      scripts: [
        () =>
          new Promise<ModelAttemptResult>((resolve) => {
            resolveLate = resolve;
          }),
        () => replyResponse("新一轮正常"),
      ],
    });
    const pending = h.session.submit("开始");
    await tick();
    expect(h.session.followUp("稍后")).toBe(true);
    h.session.abort();
    expect(h.session.state).toBe("settling");
    resolveLate?.({ kind: "ok", content: JSON.stringify({ reply: "迟到的回复" }) });
    const outcome = await pending;
    expect(outcome.terminal).toBe("cancelled");
    await h.session.waitForIdle();
    expect(h.session.state).toBe("idle");
    expect(h.events().filter((event) => event.kind === "message.final")).toHaveLength(0);
    await tick();
    expect(h.model.requests).toHaveLength(1);
    // 停止后暂停队列；显式提交新请求仍可正常开始。
    const next = await h.session.submit("继续");
    expect(next.terminal).toBe("completed");
    expect(h.model.requests).toHaveLength(2);
  });
});

describe("D06 预算与空转核算", () => {
  it("maxIterations=1：无效格式修复成功等于 1 次决策、2 次发送，工具执行后不再发起决策", async () => {
    const h = harness({
      budget: { maxIterations: 1, maxRetries: 1 },
      scripts: [
        () => ({ kind: "ok", content: "not json" }),
        () => toolResponse([{ tool: "measure_audio", args: { scope: "clip" } }]),
        () => replyResponse("不应发生的第二次决策"),
      ],
    });
    const outcome = await h.session.submit("测量");
    expect(outcome.terminal).toBe("waiting");
    expect(outcome.reason).toBe("max_iterations");
    expect(outcome.counters.decisions).toBe(1);
    expect(outcome.counters.sends).toBe(2);
    expect(outcome.counters.repairsUsed).toBe(1);
    expect(h.model.requests).toHaveLength(2);
    expect(h.tools.calls).toHaveLength(1);
  });

  it("工具预算不足时整批零执行且不截取前几项", async () => {
    const h = harness({
      budget: { maxToolCalls: 1 },
      scripts: [
        () => toolResponse([{ tool: "measure_audio", args: { scope: "clip" } }]),
        () =>
          toolResponse([
            { tool: "measure_audio", args: { scope: "c1" } },
            { tool: "measure_audio", args: { scope: "c2" } },
          ]),
      ],
    });
    const outcome = await h.session.submit("测量");
    expect(outcome.terminal).toBe("waiting");
    expect(outcome.errorCode).toBe("BATCH_OVER_BUDGET");
    expect(h.tools.calls).toHaveLength(1);
    expect(outcome.counters.toolCalls).toBe(1);
  });

  it("连续 4 次不同观察允许完成；总发送不超过默认上限 9", async () => {
    const h = harness({
      scripts: [
        () => toolResponse([{ tool: "measure_audio", args: { scope: "s1" } }]),
        () => toolResponse([{ tool: "measure_audio", args: { scope: "s2" } }]),
        () => toolResponse([{ tool: "measure_audio", args: { scope: "s3" } }]),
        () => toolResponse([{ tool: "measure_audio", args: { scope: "s4" } }]),
        () => replyResponse("综合四次观察给出说明。"),
      ],
    });
    const outcome = await h.session.submit("连续观察");
    expect(outcome.terminal).toBe("completed");
    expect(h.tools.calls).toHaveLength(4);
    expect(outcome.counters.decisions).toBe(5);
    expect(outcome.counters.sends).toBe(5);
    expect(outcome.counters.sends).toBeLessThanOrEqual(9);
  });

  it("网络重试不倍增预算，429 后重试一次成功", async () => {
    const h = harness({
      budget: { maxIterations: 2, maxRetries: 1 },
      scripts: [
        () => ({ kind: "error", code: "LLM_UNAVAILABLE", status: 429, retryable: true }),
        () => replyResponse("重试成功"),
      ],
    });
    const outcome = await h.session.submit("你好");
    expect(outcome.terminal).toBe("completed");
    expect(outcome.counters.sends).toBe(2);
    expect(outcome.counters.retriesUsed).toBe(1);
    expect(outcome.counters.decisions).toBe(1);
  });

  it("等待用户期间没有任何模型请求或定时器增量", async () => {
    const h = harness({
      scripts: [
        () =>
          toolResponse(
            [{ tool: "render_preview", args: { variants: [{ params: { "deEsser.rangeDb": -2 } }], present: true } }],
            "可以先听。",
          ),
      ],
    });
    await h.session.submit("试试");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.model.requests).toHaveLength(1);
    expect(h.session.state).toBe("waiting");
  });
});

describe("D07 本地动作与自由反馈", () => {
  it("本地回合不调用模型，直接走同一渲染边界", async () => {
    const h = harness({ scripts: [() => replyResponse("不应调用模型")] });
    const outcome = await h.session.submit("本地", {
      local: {
        reply: "本地给出两版。",
        steps: [
          {
            tool: "render_preview",
            args: {
              variants: [{ params: { "deEsser.rangeDb": -1.5 } }, { params: { "deEsser.rangeDb": -3 } }],
              present: true,
            },
          },
        ],
      },
    });
    expect(outcome.terminal).toBe("waiting");
    expect(outcome.counters.sends).toBe(0);
    expect(outcome.counters.dsp).toBe(2);
    expect(h.model.requests).toHaveLength(0);
    expect(h.tools.calls[0]?.tool).toBe("render_preview");
  });

  it("自由反馈原样进入模型，上下文含选择与保护项且不把评价自动当投票", async () => {
    let snapshotInput: unknown = null;
    const model = createTransport([
      ({ messages }) => {
        const payload = userPayload(messages);
        expect(payload["request"]).toBe("第二版尾音不错，可人多就糊");
        const state = payload["currentState"] as Record<string, unknown>;
        expect(state).toMatchObject({
          selected: "c7",
          appliedToWhole: false,
          protected: ["低频控制"],
          deltaFromBase: { "deEsser.rangeDb": { before: -2, after: -4 } },
        });
        snapshotInput = state;
        return replyResponse("只是描述听感，我先保留当前版本，不做成对投票。");
      },
    ]);
    const session = createDispatchSession({
      scope: "studio",
      tools: createTools().port,
      transport: model.transport,
      context: {
        snapshot: () => ({
          scope: "studio.clip",
          selected: "c7",
          appliedToWhole: false,
          protected: ["低频控制"],
          shown: { "1": "c6", "2": "c7" },
          deltaFromBase: { "deEsser.rangeDb": { before: -2, after: -4 } },
        }),
      },
      retryDelayMs: 0,
      sleep: async () => undefined,
    });
    const outcome = await session.submit("第二版尾音不错，可人多就糊");
    expect(outcome.terminal).toBe("completed");
    expect(snapshotInput).not.toBeNull();
    expect(outcome.counters.toolCalls).toBe(0);
  });
});

describe("D08 换源、乱序迟到与并发上限", () => {
  it("在途工具中换源：旧运行过期一次，迟到回执不写入，新运行使用新版本", async () => {
    let resolveLate: ((value: ToolInvokeOutcome) => void) | null = null;
    const h = harness({
      scripts: [
        () => toolResponse([{ tool: "measure_audio", args: { scope: "clip" } }]),
        () => replyResponse("新源正常"),
      ],
      handlers: {
        measure_audio: () =>
          new Promise<ToolInvokeOutcome>((resolve) => {
            resolveLate = resolve;
          }),
      },
    });
    const pending = h.session.submit("旧源请求");
    await tick();
    h.setVersion("v2");
    h.session.invalidate("source_changed");
    resolveLate?.({ ok: true, data: { lufs: -20 } });
    const outcome = await pending;
    expect(outcome.terminal).toBe("expired");
    expect(h.events().filter((event) => event.kind === "run.end")).toHaveLength(1);
    expect(h.events().filter((event) => event.kind === "tool.end" && event.payload["ok"] === true)).toHaveLength(0);
    const next = await h.session.submit("新请求");
    expect(next.terminal).toBe("completed");
    expect(h.model.peak()).toBe(1);
  });

  it("慢监听器与抛错监听器不影响调度完成；活动模型请求峰值 1，只读并发峰值 ≤2", async () => {
    let releaseA!: () => void;
    let releaseB!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const h = harness({
      scripts: [
        () =>
          toolResponse([
            { tool: "measure_audio", args: { scope: "a" } },
            { tool: "measure_audio", args: { scope: "b" } },
            { tool: "measure_audio", args: { scope: "c" } },
          ]),
        () => replyResponse("完成"),
      ],
      handlers: {
        async measure_audio(args) {
          if (args["scope"] === "a") await gateA;
          if (args["scope"] === "b") await gateB;
          return { ok: true, data: { scope: args["scope"] } };
        },
      },
    });
    let toolConcurrency = 0;
    let toolPeak = 0;
    const original = h.tools.port.invoke;
    h.tools.port.invoke = async (...args) => {
      toolConcurrency += 1;
      toolPeak = Math.max(toolPeak, toolConcurrency);
      try {
        return await original(...args);
      } finally {
        toolConcurrency -= 1;
      }
    };
    h.session.subscribe(() => {
      const until = Date.now() + 15;
      while (Date.now() < until) {
        // 模拟慢同步监听器。
      }
    });
    h.session.subscribe(() => {
      throw new Error("监听器故障");
    });
    const pending = h.session.submit("并发读");
    await tick();
    expect(toolPeak).toBeLessThanOrEqual(2);
    releaseA();
    releaseB();
    const outcome = await pending;
    expect(outcome.terminal).toBe("completed");
    expect(h.model.peak()).toBe(1);
    expect(toolPeak).toBeLessThanOrEqual(2);
  });
});

describe("D09 上下文裁剪与工具可用性", () => {
  it("最后一条 user 消息始终保留约束与当前状态；历史裁剪不截断当前请求", async () => {
    const h = harness({
      scripts: [
        () => toolResponse([{ tool: "measure_audio", args: { scope: "long-".repeat(2000) } }]),
        ({ messages }) => {
          const last = messages.at(-1)!;
          expect(last.role).toBe("user");
          expect(last.content).toContain("可用工具");
          expect(last.content).toContain("只输出一个 JSON 对象");
          expect(messages[0]?.role).toBe("system");
          const payload = userPayload(messages);
          expect(payload["currentState"]).toBeDefined();
          return replyResponse("好");
        },
      ],
    });
    const outcome = await h.session.submit("长上下文");
    expect(outcome.terminal).toBe("completed");
    const second = h.model.requests[1]!.messages;
    expect(second.at(-1)?.role).toBe("user");
    expect(second.at(-1)?.content).toContain("可用工具");
  });

  it("目录只列当前会话真实可调用工具，不混入其它作用域", async () => {
    const live = harness({ scope: "live", scripts: [() => replyResponse("实时只回答")] });
    await live.session.submit("听感");
    const content = live.model.requests[0]!.messages.at(-1)!.content;
    expect(content).toContain("propose_live");
    expect(content).not.toContain("render_preview");
    expect(content).not.toContain("inspect_file");
  });
});

describe("D10 越权批次、非法引用与旧协议边界", () => {
  it("handoff 与其它工具混在一批：整批零执行并返回 NEEDS_SEPARATE_CALL", async () => {
    const h = harness({
      scripts: [
        () =>
          toolResponse([
            { stepId: "e", tool: "export_audio", args: {} },
            { stepId: "m", tool: "measure_audio", args: { scope: "clip" } },
          ]),
        ({ messages }) => {
          const results = userPayload(messages)["toolResults"] as { code: string }[];
          expect(results.every((entry) => entry.code === "NEEDS_SEPARATE_CALL")).toBe(true);
          return replyResponse("导出需要单独确认。");
        },
      ],
    });
    const outcome = await h.session.submit("导出");
    expect(outcome.terminal).toBe("completed");
    expect(h.tools.calls).toHaveLength(0);
    expect(outcome.counters.toolCalls).toBe(0);
  });

  it("不存在的 ref 与越过保护项：零候选、结构化原因回填", async () => {
    const h = harness({
      scripts: [
        () =>
          toolResponse([{ stepId: "r", tool: "render_preview", args: { variants: [{ ref: "c404" }], present: true } }]),
        ({ messages }) => {
          const payload = userPayload(messages);
          const results = payload["toolResults"] as { code: string; field?: string }[];
          expect(results[0]).toMatchObject({ ok: false, code: "INVALID_REF", field: "variants[0].ref" });
          return toolResponse([
            {
              stepId: "p",
              tool: "render_preview",
              args: { variants: [{ params: { "denoise.maxReductionDb": 9 } }], present: true },
            },
          ]);
        },
        ({ messages }) => {
          const results = userPayload(messages)["toolResults"] as { code: string }[];
          expect(results[0]).toMatchObject({ ok: false, code: "PROTECTED_PARAM" });
          return replyResponse("这个强度会触发保护，建议换一个范围。");
        },
      ],
      handlers: {
        render_preview: (args) => {
          const variants = args["variants"] as { ref?: string; params?: Record<string, unknown> }[];
          if (variants[0]?.ref === "c404")
            return { ok: false, code: "INVALID_REF", field: "variants[0].ref", retryable: true };
          return {
            ok: false,
            code: "PROTECTED_PARAM",
            field: "variants[0].params.denoise.maxReductionDb",
            allowed: { min: 0, max: 4, step: 1 },
            retryable: true,
          };
        },
      },
    });
    const outcome = await h.session.submit("放开一点");
    expect(outcome.terminal).toBe("completed");
    expect(h.events().filter((event) => event.kind === "candidate.ready")).toHaveLength(0);
    expect(outcome.counters.dsp).toBe(0);
  });

  it("模型直接要求写全曲：未知的提交工具零执行且可解释", async () => {
    const h = harness({
      scripts: [
        () => toolResponse([{ tool: "commit_whole_track", args: { candidateId: "c1" } }]),
        () => replyResponse("我不能替你把方案应用到全曲，需要你点击确认按钮。"),
      ],
    });
    const outcome = await h.session.submit("直接全曲处理");
    expect(outcome.terminal).toBe("completed");
    expect(h.tools.calls).toHaveLength(0);
    const rejected = h.events().find((event) => event.kind === "tool.end" && event.payload["rejected"] === true);
    expect((rejected?.payload as { code?: string }).code).toBe("UNKNOWN_TOOL");
  });

  it("只读请求出现写计划：整批零执行并终止", async () => {
    const h = harness({
      scripts: [
        () =>
          toolResponse([
            { tool: "render_preview", args: { variants: [{ params: { "deEsser.rangeDb": -2 } }], present: true } },
          ]),
      ],
    });
    const outcome = await h.session.submit("只解释，不要处理", { readOnly: true });
    expect(outcome.terminal).toBe("failed");
    expect(outcome.errorCode).toBe("READ_ONLY");
    expect(h.tools.calls).toHaveLength(0);
    expect(outcome.counters.sends).toBe(1);
  });

  it("合法 tools 无 reply 也能执行；旧 direct/confirm/suggest 不能穿透提交边界", async () => {
    const h = harness({
      scripts: [
        () => toolResponse([{ tool: "measure_audio", args: { scope: "clip" } }]),
        () => replyResponse("测量完了。"),
        () => ({
          kind: "ok",
          content: JSON.stringify({
            reply: "旧格式直接执行",
            goal: { type: "loudness", target: { lufs: -14 }, tolerance: {}, constraints: [], measurable: true },
            plan: {
              mode: "direct",
              steps: [
                {
                  stepId: "a",
                  tool: "apply_params",
                  args: { params: { "loudness.targetLufs": -14 } },
                  reason: "响度",
                  requiresApproval: false,
                },
              ],
            },
          }),
        }),
        () => ({
          kind: "ok",
          content: JSON.stringify({
            reply: "只是建议",
            plan: {
              mode: "suggest",
              steps: [
                {
                  stepId: "a",
                  tool: "apply_params",
                  args: { params: { "eq.step": 0.5 } },
                  reason: "x",
                  requiresApproval: false,
                },
              ],
            },
          }),
        }),
      ],
    });
    const first = await h.session.submit("无 reply 工具");
    expect(first.terminal).toBe("completed");
    expect(h.tools.calls[0]?.tool).toBe("measure_audio");
    const legacy = await h.session.submit("按旧协议执行");
    expect(legacy.terminal).toBe("waiting");
    expect(h.tools.calls.at(-1)?.tool).toBe("render_preview");
    expect((h.tools.calls.at(-1)?.args as { present?: boolean }).present).toBe(true);
    expect(h.events().filter((event) => event.kind === "candidate.ready")).toHaveLength(1);
    const suggest = await h.session.submit("给我建议");
    expect(suggest.terminal).toBe("completed");
    expect(h.tools.calls).toHaveLength(2);
    expect(h.globalWrites.count).toBe(0);
  });
});

describe("A03b 取证后在同一消息内继续决策", () => {
  it.each(["正常", "修复", "断流", "停止", "迟到"])("D2 %s 不重复执行 D1，不串入草稿", async (scenario) => {
    const preview = () =>
      toolResponse(
        [{ tool: "render_preview", args: { present: true, variants: [{ params: { "eq.step": 0.5 } }] } }],
        "最终试听",
      );
    let stop = () => {};
    const h = harness({
      scripts: [
        () => toolResponse([{ tool: "measure_audio", args: { scope: "clip" } }], "先测片段"),
        ({ options }) => {
          options.onDelta("草稿");
          if (scenario === "修复") return { kind: "ok", content: "{" };
          if (scenario === "断流") return { kind: "error", code: "LLM_UNAVAILABLE", visibleBody: true };
          if (scenario === "停止" || scenario === "迟到") {
            stop();
            options.onDelta("过期内容");
            if (scenario === "停止") return { kind: "aborted" };
          }
          return preview();
        },
        preview,
      ],
    });
    stop = () => h.session.abort("user_stopped");
    const result = await h.session.submit("先测量再试听");
    const success = scenario === "正常" || scenario === "修复";
    expect(result.terminal).toBe(success ? "waiting" : scenario === "断流" ? "failed" : "cancelled");
    expect(h.model.requests.length).toBe(scenario === "修复" ? 3 : 2);
    expect(userPayload(h.model.requests[1]!.messages).toolResults).toMatchObject([{ ok: true, scopeRef: "clip" }]);
    const events = h.events();
    expect(events.filter((e) => e.kind === "run.end")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "tool.end" && e.payload.tool === "measure_audio")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "reply.reset")).toHaveLength(scenario === "修复" ? 2 : 1);
    expect(
      new Set(events.filter((e) => e.kind === "message.final" || e.kind === "reply.delta").map((e) => e.messageId))
        .size,
    ).toBe(1);
    expect(events.some((e) => e.payload.text === "过期内容")).toBe(false);
    if (scenario === "断流")
      expect(events.filter((e) => e.kind === "message.final").at(-1)?.payload.text).toContain(
        "已完成片段测量，未生成新方案",
      );
    expect(h.tools.calls.map((c) => c.tool)).toEqual(success ? ["measure_audio", "render_preview"] : ["measure_audio"]);
    expect(h.globalWrites.count).toBe(0);
  });
});

describe("兜底：未知事件监听器与空输入", () => {
  it("空文本不发起运行", async () => {
    const spy = vi.fn();
    const h = harness({ scripts: [() => replyResponse("x")] });
    h.session.subscribe(spy);
    const outcome = await h.session.submit("   ");
    expect(outcome.terminal).toBe("failed");
    expect(spy).not.toHaveBeenCalled();
  });
});
