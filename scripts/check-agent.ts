import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { useAgent } from "../src/app/useAgent";
import { agentDefaults, checkedSettings } from "../src/app/agent-config";
import {
  allowsEffort,
  CUSTOM_EFFORTS,
  isCustomModel,
  type ModelCatalog,
  type ReasoningEffort,
} from "../src/core/llm/models";
import { AUDIO_SKILLS } from "../src/core/agent/skills/registry";
import { SKILL_IDS, type AudioSkillId } from "../src/core/agent/skills/types";
import { decodeWav } from "../src/core/audio/wav";
import { measure } from "../src/core/measure/index";
import { createDefaultState } from "../src/core/params/defaults";
import { processProduct } from "../src/core/process/product-chain";
import { createStudioHost } from "../src/app/studio-host";
import { useParamHistory } from "../src/app/useParamHistory";
import { usePipeline } from "../src/app/usePipeline";
import { MemoryAudioSource } from "../src/core/audio/AudioSource";
import { assessCapacity } from "../src/core/audio/import-budget";
import { planSkillTurn } from "../src/core/agent/skills/registry";

const directory = "artifacts/agent";

function record(name: string, data: object) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    `${directory}/${name}.json`,
    JSON.stringify({ generatedAt: new Date().toISOString(), ...data }, null, 2) + "\n",
  );
}

function localOrigin(port: string) {
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("INVALID_LOCAL_PORT");
  return `http://127.0.0.1:${port}`;
}

function parseOnlineArgs(args: readonly string[]) {
  const { values } = parseArgs({
    args: [...args],
    options: { model: { type: "string", multiple: true }, port: { type: "string", multiple: true } },
  });
  if (values.port && values.port.length !== 1) throw new Error("INVALID_LOCAL_PORT");
  const origin = localOrigin(values.port?.[0] ?? "4175");
  const model = values.model?.[0];
  if (values.model?.length !== 1 || !isCustomModel(model)) throw new Error("INVALID_MODEL_ID");
  return { origin, model };
}

async function registeredModel(origin: string, model: string) {
  const response = await fetch(`${origin}/api/agent/models`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "list" }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  ok(response.ok);
  const { models } = (await response.json()) as ModelCatalog;
  ok(Array.isArray(models));
  const matches = models.filter(({ id }) => id === model);
  return matches.length === 1 ? matches[0] : undefined;
}

async function probeAdvice(origin: string, model: string, effort: ReasoningEffort) {
  const config = checkedSettings({ ...agentDefaults, enabled: true, model, reasoningEffort: effort, maxRetries: 0 });
  const question = "做母带时，为什么要在重采样后复测真峰值？";
  let attempts = 0;
  const statuses: number[] = [];
  const { samples, sampleRate } = controlledSignal(48000);
  const measurement = measure(samples, sampleRate);
  const params = createDefaultState();
  let writes = 0;
  const agent = useAgent({
    chain: "product",
    gateway: config,
    getMeasurement: () => measurement,
    getParams: () => params,
    getResultFingerprint: () => null,
    restoreParams: () => {
      writes++;
    },
    applyParams: async () => {
      writes++;
      throw new Error("在线只读探针禁止修改参数");
    },
    fetchImpl: async (_, init) => {
      // 每档只允许一次网络请求，拒绝隐式重试、修复或换模型。
      if (++attempts !== 1) throw new Error("EXTRA_REQUEST");
      const body = JSON.parse(String(init?.body));
      ok(body.stream === true && body.model === model && body.reasoningEffort === effort);
      const headers = new Headers(init?.headers);
      strictEqual(headers.get("Accept"), "text/event-stream");
      const response = await fetch(origin + config.endpoint, {
        ...init,
        redirect: "error",
        headers: { Origin: origin, "Content-Type": "application/json", Accept: "text/event-stream" },
      });
      statuses.push(response.status);
      // SSE 直接交给生产客户端逐帧校验，旧网关整包响应仍须核对模型。
      if (response.ok && !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
        strictEqual((await response.clone().json()).model, model);
      }
      return response;
    },
  });
  const started = performance.now();
  const local = planSkillTurn(question, measurement, params, "product");
  const localReply =
    !!local && !local.action && local.message.includes("编码余量与采样间峰值") && local.message.includes("仅分析");
  await agent.submit(question);
  const replies = agent.session.value.messages.filter((message) => message.role === "agent");
  const advice = replies.length === 1 && /\p{Script=Han}/u.test(replies[0]!.text);
  const readOnly =
    writes === 0 &&
    !agent.pending.value &&
    !agent.transactions.value.length &&
    !agent.approvals.value.length &&
    !agent.rounds.value.length;
  const pass =
    attempts === 1 &&
    agent.mode.value === "online" &&
    statuses[0] === 200 &&
    !agent.busy.value &&
    !agent.error.value &&
    localReply &&
    readOnly &&
    advice;
  return {
    model,
    statuses,
    latencyMs: Math.round(performance.now() - started),
    mode: agent.mode.value,
    localReply,
    readOnly,
    advice,
    repaired: statuses.length > 1,
    error: pass ? null : "ADVICE_CHECK_FAILED",
    pass,
  };
}

export async function onlineReport(all: boolean, args: readonly string[] = []) {
  let selection: ReturnType<typeof parseOnlineArgs>;
  try {
    selection = parseOnlineArgs(args);
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    return {
      pass: false,
      error: ["INVALID_LOCAL_PORT", "INVALID_MODEL_ID"].includes(code) ? code : "INVALID_ARGUMENTS",
    };
  }
  const { origin, model } = selection;
  try {
    const profile = await registeredModel(origin, model);
    if (!profile) return { pass: false, error: "MODEL_NOT_REGISTERED" };
    if (!allowsEffort(profile, profile.effort)) return { pass: false, error: "INVALID_MODEL_EFFORT" };
    if (!all) return await probeAdvice(origin, model, profile.effort);
    // 每档新建会话，串行执行，单档失败仍保留其余档位的诊断结果。
    const checks = [];
    for (const reasoningEffort of Object.keys(CUSTOM_EFFORTS)) {
      if (!allowsEffort(profile, reasoningEffort)) continue;
      const result = await probeAdvice(origin, model, reasoningEffort).catch(() => ({
        pass: false,
        error: "LOCAL_AGENT_CHECK_FAILED",
      }));
      checks.push({ reasoningEffort, ...result });
    }
    return { model, checks, pass: checks.length > 0 && checks.every((check) => check.pass) };
  } catch {
    return { pass: false, error: "LOCAL_AGENT_CHECK_FAILED" };
  }
}

export async function checkOnline(all = false, args: readonly string[] = []) {
  const result = await onlineReport(all, args);
  record(all ? "model-check-all" : "model-check", result);
  process.stdout.write(JSON.stringify(result) + "\n");
  return result.pass;
}

const scenarios: Record<AudioSkillId, string> = {
  "live-space": "优化现场声场，保留观众声",
  "edm-impact": "增强电音 Drop 的底鼓冲击力",
  "dialogue-room": "减轻教室底噪并去混响",
  "split-sibilance": "控制齿音并保留咬字",
  "program-delivery": "对齐广播播出响度",
  "codec-headroom": "为流媒体转码预留真峰值余量",
};

function controlledSignal(sampleRate: number) {
  let seed = 443;
  const tone = Float32Array.from({ length: sampleRate * 4 }, (_, i) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const noise = 0.04 * (seed / 4294967296 - 0.5);
    const t = i / sampleRate;
    if (t % 1 <= 0.3 || t % 1 >= 0.94) return noise;
    return noise + (0.18 * Math.sin(2 * Math.PI * 182 * t) + 0.12 * Math.sin(2 * Math.PI * 912 * t));
  });
  return { samples: [tone], sampleRate };
}

function segmentContrast(signal: Float32Array, sampleRate: number) {
  function meanPower(from: number, to: number) {
    let sum = 0;
    let count = 0;
    for (let second = 0; second < 4; second++) {
      for (let i = Math.round((second + from) * sampleRate); i < Math.round((second + to) * sampleRate); i++) {
        sum += signal[i]! ** 2;
        count++;
      }
    }
    return sum / count;
  }
  return 10 * Math.log10(meanPower(0.4, 0.85) / meanPower(0.08, 0.23));
}

async function checkSkills() {
  deepStrictEqual(AUDIO_SKILLS.errors, []);
  deepStrictEqual(
    AUDIO_SKILLS.skills.map((entry) => entry.id),
    SKILL_IDS,
  );
  const melodic = decodeWav(readFileSync("tests/fixtures/input/melodic.wav"));
  const speech = decodeWav(readFileSync("tests/fixtures/input/classroom.wav"));
  const musicMetrics = measure(melodic.samples, melodic.sampleRate);
  const speechMetrics = measure(speech.samples, speech.sampleRate);
  const checks = [];
  const cases = [
    ...SKILL_IDS.map((id) => ({ id, controlledRate: 0 })),
    ...[44100, 48000].map((controlledRate) => ({ id: "dialogue-room" as const, controlledRate })),
  ];
  for (const { id, controlledRate } of cases) {
    const music = id === "live-space" || id === "edm-impact";
    const { samples, sampleRate } = controlledRate ? controlledSignal(controlledRate) : music ? melodic : speech;
    const metricsBefore = controlledRate ? measure(samples, sampleRate) : music ? musicMetrics : speechMetrics;
    const text = controlledRate ? "去掉底噪" : scenarios[id];
    let segmentGainDb: number | undefined;
    const totalSamples = samples[0]!.length;
    const channels = samples.length;
    let calls = 0;
    const pipeline = usePipeline({
      decodeFile: async () => ({
        samples,
        sampleRate,
        channels,
        samplesPerChannel: totalSamples,
        source: new MemoryAudioSource(samples, sampleRate, "signal.wav"),
        mode: "memory",
        longAudio: false,
        verdict: assessCapacity({
          totalSamples,
          channels,
          sampleRate,
          fileBytes: totalSamples * channels * 4,
          streamingAvailable: false,
        }),
      }),
      measure: async () => metricsBefore,
      process: async (input, rate, state, options) => {
        calls++;
        strictEqual(rate, sampleRate);
        const result = await processProduct(input, rate, state, { ...options, metricsBefore });
        strictEqual(result.samples.length, samples.length);
        deepStrictEqual(
          result.samples.map((ch) => ch.length),
          samples.map((ch) => ch.length),
        );
        strictEqual(result.metricsAfter.clipping.count, 0);
        ok(result.samples.every((channel) => channel.every((x) => Number.isFinite(x) && Math.abs(x) <= 1)));
        if (controlledRate) {
          strictEqual(state["dereverb.enabled"]?.value, false);
          segmentGainDb = segmentContrast(result.samples[0]!, sampleRate) - segmentContrast(samples[0]!, sampleRate);
          ok(Number.isFinite(segmentGainDb) && segmentGainDb > 0.5, "已知纯噪声段相对有效段降幅不足");
        }
        return result;
      },
    });
    await pipeline.loadFile(new File([], "signal.wav"));
    const getParams = () => pipeline.state.value.params;
    const initial = getParams();
    const paramHistory = useParamHistory({
      getParams,
      setParams: pipeline.setParamState,
      invalidateResult: pipeline.invalidateResult,
    });
    const host = createStudioHost({ pipeline, paramHistory, getSelection: () => null });
    const agent = useAgent({
      ...host,
      chain: pipeline.chain,
      getMeasurement: () => pipeline.state.value.measurement,
      getParams,
      getResultFingerprint: () => pipeline.state.value.processResult?.deterministicFingerprint ?? null,
      restoreParams: pipeline.setParamState,
      applyParams: async () => {
        throw new Error("禁止绕过试听直接写入");
      },
    });
    agent.setExecutionMode("confirm");
    const start = performance.now();
    await agent.submit(text);
    const planningMs = +(performance.now() - start).toFixed(2);
    strictEqual(agent.goal.value?.skillId, id);
    strictEqual(agent.pending.value, null);
    const round = agent.rounds.value.at(-1);
    ok(round?.active && round.canCommit);
    const candidate = round.candidates.find((entry) => entry.status === "ready");
    ok(candidate?.summary.remeasure && host.studioPreview.getCandidate(candidate.id)?.pcm?.[0]?.length);
    strictEqual(calls, 0);
    strictEqual(getParams(), initial);
    strictEqual(agent.transactions.value.length, 0);
    agent.chooseCandidate(candidate.id);
    ok((await agent.commitCandidate(candidate.id)).ok);
    strictEqual(calls, 1);
    strictEqual(agent.error.value, null);
    const tx = agent.transactions.value[0];
    ok(tx?.evaluation && tx.evaluation.metrics.length && tx.evaluation.guardrails.every((rule) => rule.passed));
    strictEqual(agent.transactions.value.length, 1);
    if (controlledRate) strictEqual(tx.evaluation.success, "met");
    strictEqual(paramHistory.peekUndoId(), tx.transactionId);
    strictEqual(tx.afterResultFingerprint, pipeline.state.value.processResult?.deterministicFingerprint);
    ok(host.canExportResult());
    ok(agent.undoCommitted(tx.transactionId).ok);
    deepStrictEqual(getParams(), initial);
    strictEqual(agent.transactions.value[0]?.undoAvailable, false);
    const check = {
      id,
      text,
      source: controlledRate ? "controlled-seed443" : music ? "melodic" : "classroom-fixture",
      segmentGainDb,
      sampleRate,
      samples: samples[0]?.length,
      planningMs,
      totalMs: Math.round(performance.now() - start),
      fingerprint: tx.afterResultFingerprint,
      changes: tx.changeSet.length,
      restored: true,
      quality: tx.evaluation.success,
      metrics: tx.evaluation.metrics,
      guardrails: tx.evaluation.guardrails,
    };
    checks.push(check);
    process.stdout.write(`${id} · ${check.changes} 项变更 · 已复测并撤销 · 音频指标 ${check.quality}\n`);
  }
  const qualityPass = checks.every((check) => check.quality === "met");
  record("skills-check", { executionPass: true, qualityPass, checks });
  if (!qualityPass) {
    process.stdout.write("存在部分达标或未达标的音质目标，详见 skills-check.json。\n");
    if (process.argv.includes("--strict-quality")) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const flag = args.findIndex((arg) => arg === "--online" || arg === "--online-all");
  if (flag >= 0) {
    const [mode] = args.splice(flag, 1);
    process.exitCode = (await checkOnline(mode === "--online-all", args)) ? 0 : 1;
  } else await checkSkills();
}
