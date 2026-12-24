/** Studio 离线任务。命令行和程序调用共用同一套校验、渲染与发布流程。 */
import { createHash } from "node:crypto";
import { buildPresetState, BUILT_IN_PRESETS, type PresetIntensity } from "../../src/core/params/builtin-presets";
import { createDefaultState } from "../../src/core/params/defaults";
import { PARAM_SCHEMA_MAP, PARAM_SCHEMA_VERSION } from "../../src/core/params/schema/index";
import { validateState, validateValue } from "../../src/core/params/validate";
import { processProduct } from "../../src/core/process/product-chain";
import { invalid, openSource, OutputTransaction, wavWriter } from "./offline-render-io";

export interface RenderOptions {
  mode?: "render" | "export";
  input: string;
  output: string;
  preset?: string;
  strength?: PresetIntensity;
  params?: string[];
  paramsOut?: string;
  bitDepth?: 16 | 24 | 32;
}

function parseParam(item: string) {
  if (typeof item !== "string" || item.indexOf("=") < 1) invalid("--param 需要 key=value");
  const key = item.slice(0, item.indexOf("="));
  const raw = item.slice(key.length + 1);
  const definition = Object.hasOwn(PARAM_SCHEMA_MAP, key) ? PARAM_SCHEMA_MAP[key] : undefined;
  if (!definition) invalid(`未知 Studio 参数 ${key}`);
  let value: unknown = raw;
  if (definition.type === "number" && raw.trim()) value = Number(raw);
  if (definition.type === "boolean" && ["true", "false"].includes(raw)) value = raw === "true";
  if (definition.type === "array17") {
    try {
      value = JSON.parse(raw);
    } catch {
      invalid(`参数 ${key} 需要 JSON 数组`);
    }
  }
  const checked = validateValue(definition, value);
  if (!checked.ok) invalid(`参数 ${key} 无效，${checked.message}`);
  return { key, value };
}

function prepare(options: RenderOptions, sampleRate: number) {
  const { strength = "standard", params = [] } = options;
  if (!Array.isArray(params)) invalid("params 必须是 key=value 数组");
  if (!["light", "standard", "strong"].includes(strength)) invalid("强度仅支持 light、standard 或 strong");
  const preset = BUILT_IN_PRESETS.find((p) => p.id === options.preset || p.name === options.preset);
  if (options.preset !== undefined && !preset) invalid(`未知 Studio 预设 ${options.preset}`);
  if (options.strength !== undefined && !preset) invalid("--strength 需要同时指定 --preset");
  const { state, warnings } = preset
    ? buildPresetState(preset, strength)
    : { state: createDefaultState(), warnings: [] };
  const applied = preset ? [`preset:${preset.id}`] : [];
  for (const item of params) {
    const { key, value } = parseParam(item);
    state[key] = { value, source: "user", reason: "离线任务显式指定" };
    applied.push(key);
  }
  const explicitDepth = applied.includes("output.bitDepth") ? Number(state["output.bitDepth"]?.value) : undefined;
  const depth = options.bitDepth ?? explicitDepth ?? 32;
  if (depth !== 16 && depth !== 24 && depth !== 32) invalid("位深仅支持 16、24 或 32");
  if (explicitDepth !== undefined && explicitDepth !== depth) invalid("--bit-depth 与 output.bitDepth 冲突");
  const derived = (value: string) => ({ value, source: "derived" as const, reason: "离线 WAV 输出设置" });
  if (!explicitDepth) state["output.bitDepth"] = derived(String(depth));
  if (!applied.includes("output.dither")) state["output.dither"] = derived(depth === 16 ? "tpdf" : "none");
  if (depth === 24 && state["output.dither"]?.value !== "none") invalid("Studio 仅支持对 16 位 WAV 使用 TPDF");
  if (applied.includes("output.sampleRate") && Number(state["output.sampleRate"]?.value) !== sampleRate) {
    invalid("离线渲染保留输入采样率，不支持重采样");
  }
  // Studio 的输出枚举仅有 44.1/48 kHz，96 kHz 由 WAV 层原速写出。
  if (sampleRate !== 96000 && !applied.includes("output.sampleRate"))
    state["output.sampleRate"] = derived(String(sampleRate));
  const validation = validateState(state);
  if (!validation.ok) invalid(`Studio 参数状态无效，${validation.message}`);
  return { state, warnings, applied, depth, preset: preset?.id ?? null, strength: preset ? strength : null } as const;
}

/** 在调用进程运行 Studio 产品链。CLI 由宿主作为独立 Node 进程启动。 */
export async function renderOffline(options: RenderOptions) {
  const { mode = "render", input, output, paramsOut } = options;
  if (mode !== "render" && mode !== "export") invalid("模式必须为 render 或 export");
  for (const file of [input, output, ...(paramsOut === undefined ? [] : [paramsOut])]) {
    if (typeof file !== "string" || !file.trim() || file.includes("\0")) invalid("请指定有效文件路径");
  }
  const source = openSource(input);
  const transaction = new OutputTransaction();
  try {
    const { channels, sampleRate, totalSamples: inputFrames } = source.meta;
    const { state, applied, depth, preset, strength, warnings } = prepare(options, sampleRate);
    const sidecar = paramsOut ? transaction.create(paramsOut) : undefined;
    const writer = wavWriter(transaction, output, source.meta, depth);
    // 流式模式下产品链的 samples 为空，直接对实际量化前 PCM 逐声道累积摘要。
    const hashes = Array.from({ length: channels }, () => createHash("sha256"));
    const result = await processProduct(source, sampleRate, state, {
      chunkSamples: 96000,
      onOutput(chunk) {
        writer.push(chunk);
        chunk.forEach((samples, index) => hashes[index]!.update(samples));
      },
    });
    const written = writer.finish();
    const deterministicFingerprint = createHash("sha256")
      .update(Buffer.concat(hashes.map((h) => h.digest())))
      .digest("hex");
    const report = {
      status: "ok",
      mode,
      engine: "studio-product-chain",
      input,
      output,
      sampleRate,
      channels,
      inputFrames,
      ...written,
      bitDepth: depth,
      preset,
      strength,
      applied,
      paramsOut: paramsOut ?? null,
      deterministicFingerprint,
      warnings: [...warnings, ...result.warnings],
    };
    if (sidecar) {
      const params = Object.fromEntries(Object.entries(state).map(([key, entry]) => [key, entry.value]));
      // 96 kHz 不在 Studio 枚举内，快照只记录真实采样率，避免误报为默认 48 kHz。
      if (sampleRate === 96000) delete params["output.sampleRate"];
      const snapshot = {
        schemaVersion: PARAM_SCHEMA_VERSION,
        params,
        applied,
        preset,
        strength,
        sampleRate,
        bitDepth: depth,
      };
      sidecar.write(Buffer.from(JSON.stringify(snapshot, null, 2) + "\n"));
    }
    transaction.commit();
    return report;
  } finally {
    try {
      source.dispose();
    } finally {
      transaction.dispose();
    }
  }
}
