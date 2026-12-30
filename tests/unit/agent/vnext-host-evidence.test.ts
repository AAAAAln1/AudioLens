import { expect, it, vi } from "vitest";
import { effectScope } from "vue";
import * as runtime from "../../../src/app/agent-vnext/agent-runtime";
import { createStudioPreviewService } from "../../../src/app/studio-preview";
import { useAgent } from "../../../src/app/useAgent";
import { MemoryAudioSource } from "../../../src/core/audio/AudioSource";
import { createOfflineAgentConfig } from "../../../src/core/llm/gateway";
import { measure } from "../../../src/core/measure";
import { studioFixture } from "./studio-transaction-fixture";

const request = "如果声场还能安全放宽，给我听一版";
const params = { "stereo.enabled": true, "stereo.midWidth": 105, "stereo.highWidth": 105 };
const fields = ["sideMidDb", "truePeakDbtp"];
const rate = 16000;
type Route = "direct" | "read" | "trial";
type Metrics = { sideMidDb: number; truePeakDbtp: number; clippingCount?: number };
type Receipt = {
  callId: string;
  ok: boolean;
  data: {
    clipId: string;
    metrics?: Metrics;
    codes?: string[];
    present?: boolean;
    candidates?: { ref: string; status: string }[];
    right?: string;
    rightMetrics?: Metrics;
    leftMetrics?: Metrics;
    delta?: Metrics;
  };
};
type Input = { request: string; currentState: { metrics: Metrics; protected: string[] }; toolResults: Receipt[] };
type Step = { tool: string; args: Record<string, unknown> };
function tools(reply: string, ...steps: Step[]) {
  return { reply, plan: { mode: "tools", steps } };
}
function render(present: boolean, ref?: string) {
  return tools(present ? "请听这一版。" : "先试算一版。", {
    tool: "render_preview",
    args: { present, variants: [ref ? { ref } : { params }] },
  });
}

// 只允许从最新一条 user 消息取证，模型拿不到夹具标记或宿主内部状态。
function decide(route: Route, receipts: Receipt[]): { reply: string; plan?: ReturnType<typeof tools>["plan"] } {
  if (!receipts.length) {
    if (route !== "read") return render(route === "direct");
    return tools(
      "先检查片段。",
      { tool: "measure_audio", args: { scope: "clip", fields } },
      { tool: "diagnose_audio", args: { scope: "clip" } },
    );
  }
  const [first, second] = receipts;
  if (receipts.some((r) => !r.ok)) return { reply: "取证失败，暂停。" };
  const data = first!.data;
  if (data.metrics && second?.data.codes) {
    // 这组双声道信号的侧声能量超过中声能量时，合并为单声道会有相消风险。
    if (data.metrics.sideMidDb >= 0) return { reply: "侧声能量偏高，合并单声道有相消风险，先不放宽。" };
    if (data.metrics.truePeakDbtp < -1 && second.data.metrics?.clippingCount === 0) return render(true);
  }
  const candidate = data.candidates?.[0];
  if (data.present === false && candidate?.status === "ready") {
    return tools("核对相对原声的变化。", {
      tool: "compare_metrics",
      args: { left: "clip", right: candidate.ref, fields },
    });
  }
  if (data.right && data.delta && data.delta.sideMidDb > 0 && data.rightMetrics && data.rightMetrics.truePeakDbtp < 0)
    return render(true, data.right);
  return { reply: "证据不足，暂不呈现。" };
}

function summarize({ callId, ok, data }: Receipt) {
  const { metrics, codes, present, candidates, right, leftMetrics, rightMetrics, delta } = data;
  return {
    callId,
    ok,
    sideMidDb: metrics?.sideMidDb,
    truePeakDbtp: metrics?.truePeakDbtp,
    clippingCount: metrics?.clippingCount,
    codes,
    present,
    candidates: candidates?.map(({ ref, status }) => ({ ref, status })),
    right,
    leftMetrics,
    rightMetrics,
    delta,
  };
}

async function run(route: Route, inverted = false) {
  const fixture = await studioFixture();
  // 固定全曲摘要和保护项，片段工具读到的右声道只改变极性。
  const samples = [1, inverted ? -0.75 : 0.75].map((gain) =>
    Float32Array.from({ length: rate * 4 }, (_, i) => {
      const t = (2 * Math.PI * i) / rate;
      return gain * 0.06 * (Math.sin(950 * t) + Math.sin(6100 * t));
    }),
  );
  const source = new MemoryAudioSource(samples, rate, "clip.wav");
  const preview = createStudioPreviewService({
    getSource: () => source,
    getSourceVersion: fixture.deps.getScope,
    getParams: fixture.getParams,
    getChain: () => fixture.pipeline.chain,
  });
  const renders: { dsp: number; hits: number }[] = [];
  const original = preview.renderCandidates;
  // getCandidate 也会计命中，只取每次实际渲染调用内的差值。
  vi.spyOn(preview, "renderCandidates").mockImplementation(async (input) => {
    const before = preview.stats();
    const result = await original(input);
    renders.push({ dsp: result.dsp, hits: preview.stats().hits - before.hits });
    return result;
  });
  const inputs: Input[] = [];
  const outputs: ReturnType<typeof decide>[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = JSON.parse(messages.at(-1)!.content.split("\n\n")[0]!) as Input;
    inputs.push(input);
    const output = decide(route, input.toolResults);
    outputs.push(output);
    return Response.json({
      choices: [{ message: { role: "assistant", content: JSON.stringify(output) }, finish_reason: "stop" }],
    });
  });
  const scope = effectScope();
  const observe = vi.spyOn(runtime, "createAgentRuntime");
  try {
    const agent = scope.run(() =>
      useAgent({
        ...fixture.deps,
        studioPreview: preview,
        getSourceVersion: preview.sourceVersion,
        gateway: {
          ...createOfflineAgentConfig(),
          enabled: true,
          model: "custom:11111111-2222-4333-8444-555555555555",
          maxRetries: 0,
          maxIterations: 4,
          maxToolCalls: 8,
        },
        fetchImpl,
      }),
    )!;
    const { dispatch } = observe.mock.results[0]!.value as ReturnType<typeof runtime.createAgentRuntime>;
    let atWait: number | undefined;
    dispatch.subscribe((event) => {
      if (event.kind === "awaiting.input") atWait = fetchImpl.mock.calls.length;
    });
    await agent.submit(request);
    const beforeIdle = fetchImpl.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const modelRequests = fetchImpl.mock.calls.length;
    const waitingDelta = atWait === undefined ? null : modelRequests - atWait;
    const events = dispatch.events.map(({ seq, kind, payload }) => {
      const { stage, decisionId, tool, callId, ok, cached, code, terminal } = payload;
      return { seq, kind, stage, decisionId, tool, callId, ok, cached, code, terminal };
    });
    const expected = route === "direct" ? 1 : route === "read" ? 2 : 3;
    const dsp = preview.stats().dspTotal;
    expect(modelRequests, JSON.stringify(events)).toBe(expected);
    expect(inputs).toHaveLength(expected);
    expect(inputs.every((i) => i.request === request)).toBe(true);
    expect(inputs[0]!.toolResults).toEqual([]);
    expect(agent.mode.value).toBe("online");
    expect(beforeIdle).toBe(modelRequests);
    expect(dispatch.counters).toMatchObject({
      sends: expected,
      decisions: expected,
      dsp,
      repairsUsed: 0,
      retriesUsed: 0,
    });
    expect(events[0]?.kind).toBe("run.start");
    expect(events.every((e, i) => !i || e.seq > events[i - 1]!.seq)).toBe(true);
    expect(events.filter((e) => e.kind === "run.end")).toHaveLength(1);
    const starts = events.filter((e) => e.kind === "tool.start");
    const ends = events.filter((e) => e.kind === "tool.end");
    const toolsRun = starts.map((e) => e.tool);
    expect(toolsRun).toEqual(outputs.flatMap((o) => o.plan?.steps.map((s) => s.tool) ?? []));
    expect(ends).toHaveLength(starts.length);
    for (const start of starts) {
      const end = ends.find((e) => e.callId === start.callId);
      expect(end).toMatchObject({ tool: start.tool, ok: true });
      expect(end!.seq).toBeGreaterThan(start.seq);
    }
    const receipts = inputs.flatMap((i) => i.toolResults);
    expect(receipts.map((r) => r.callId)).toEqual(starts.slice(0, inverted ? starts.length : -1).map((e) => e.callId));
    expect(receipts.every((r) => r.ok)).toBe(true);
    const terminal = dispatch.events.at(-1)!;
    const finalReceipts = terminal.payload.toolResults as Receipt[];
    const clip = preview.getClip((receipts[0] ?? finalReceipts[0])!.data.clipId)!;
    const { mid, high } = clip.measurement.stereoBand;
    for (const band of [mid, high]) {
      expect(band.phaseRisk).toBe(inverted);
      expect(inverted ? -band.correlation : band.correlation).toBeGreaterThan(0.9);
    }
    if (route === "read") {
      expect(toolsRun.slice(0, 2)).toEqual(["measure_audio", "diagnose_audio"]);
      expect(receipts[0]!.data.metrics?.sideMidDb).toBe(clip.measurement.sideMidDb);
      expect(receipts[1]!.data.codes).toBeInstanceOf(Array);
    }
    let candidateBands;
    if (inverted) {
      expect(outputs[1]?.plan).toBeUndefined();
      expect(outputs[1]?.reply).toContain("相消风险");
      expect(agent.session.value.messages.at(-1)?.text).toContain("相消风险");
      expect(toolsRun).toEqual(["measure_audio", "diagnose_audio"]);
      expect(events.at(-1)).toMatchObject({ kind: "run.end", terminal: "completed" });
      expect(agent.rounds.value).toHaveLength(0);
      expect(renders).toEqual([]);
      expect(dsp).toBe(0);
    } else {
      expect(events.slice(-3).map((e) => e.kind)).toEqual(["candidate.ready", "awaiting.input", "run.end"]);
      expect(terminal.payload.terminal).toBe("waiting");
      expect(dispatch.state).toBe("waiting");
      expect(waitingDelta).toBe(0);
      expect(dsp).toBe(1);
      expect(agent.rounds.value).toHaveLength(1);
      const round = agent.rounds.value[0]!;
      expect(round).toMatchObject({ active: true, canCommit: true, candidates: [{ status: "ready" }] });
      const candidate = round.candidates[0]!;
      expect(finalReceipts).toMatchObject([
        {
          callId: starts.at(-1)!.callId,
          ok: true,
          data: { present: true, candidates: [{ ref: candidate.id, status: "ready" }] },
        },
      ]);
      const pcm = preview.getCandidate(candidate.id)!.pcm!;
      expect(pcm[0]!.length).toBeGreaterThan(0);
      candidateBands = measure(pcm, rate).stereoBand;
      expect(candidateBands.mid.phaseRisk || candidateBands.high.phaseRisk).toBe(false);
      expect(candidate.summary.remeasure!.delta.sideMidDb).toBeGreaterThan(0);
      if (route === "trial") {
        expect(toolsRun).toEqual(["render_preview", "compare_metrics", "render_preview"]);
        const ref = receipts[0]!.data.candidates![0]!.ref;
        expect(receipts[0]!.data.present).toBe(false);
        expect(receipts[1]!.data.right).toBe(ref);
        expect(receipts[1]!.data.delta!.sideMidDb).toBe(candidate.summary.remeasure!.delta.sideMidDb);
        expect(outputs[2]).toEqual(render(true, ref));
        expect(renders).toEqual([
          { dsp: 1, hits: 0 },
          { dsp: 0, hits: 1 },
        ]);
      } else {
        expect(outputs.at(-1)).toEqual(render(true));
        expect(renders).toEqual([{ dsp: 1, hits: 0 }]);
      }
    }
    fixture.expectUnchanged(agent);
    const writes = {
      apply: fixture.applyParams.mock.calls.length,
      commit: fixture.commitChosen.mock.calls.length,
      processFull: fixture.processFull.mock.calls.length,
      history: fixture.record.mock.calls.length,
      restore: fixture.restoreParams.mock.calls.length,
      invalidate: fixture.invalidateResult.mock.calls.length,
      transactions: agent.transactions.value.length,
    };
    const { metrics, protected: protections } = inputs[0]!.currentState;
    expect(metrics).toBeTruthy();
    expect(protections).toBeInstanceOf(Array);
    return {
      initial: inputs[0],
      evidence: {
        route,
        initial: { metrics, protections },
        clipBands: { mid, high },
        candidateBands,
        modelRequests,
        dsp,
        renderHits: renders.reduce((sum, r) => sum + r.hits, 0),
        toolHits: dispatch.counters.cacheHits,
        renders,
        waitingDelta,
        globalWrites: Object.values(writes).reduce((a, b) => a + b, 0),
        writes,
        decisions: outputs.map((output, i) => ({ receipts: inputs[i]!.toolResults.map(summarize), output })),
        terminalReceipts: finalReceipts.map(summarize),
        events,
      },
    };
  } finally {
    observe.mockRestore();
    scope.stop();
    preview.dispose();
    fixture.deps.studioPreview.dispose();
    source.dispose();
  }
}

it("D01 / A03a 同一摘要下真实 Studio 三路径与相消反例", async () => {
  const direct = await run("direct");
  const read = await run("read");
  const trial = await run("trial");
  const risk = await run("read", true);
  for (const result of [read, trial, risk]) expect(result.initial).toEqual(direct.initial);
  expect(risk.evidence.decisions[0]).toEqual(read.evidence.decisions[0]);
  expect(risk.evidence.decisions[1]!.receipts[0]!.sideMidDb).toBeGreaterThan(0);
  expect(read.evidence.decisions[1]!.receipts[0]!.sideMidDb).toBeLessThan(0);
  if (process.env.AUDIOLENS_HOST_EVIDENCE === "1")
    process.stdout.write(
      "HOST_EVIDENCE=" +
        JSON.stringify({
          measuredAt: new Date().toISOString(),
          model: "scripted fetch",
          request,
          postSubmitObservationMs: 100,
          D01: [direct.evidence, read.evidence, trial.evidence],
          A03a: { normal: "D01[1]", risk: risk.evidence },
        }) +
        "\n",
    );
}, 60000);
