import { createHash } from "node:crypto";
import { EvidenceError, requireObject, requireFiniteNumber } from "./errors.mjs";
import { metrics } from "./t08-contract.mjs";

const rate = 48000n;
const actions = ["pause", "zero", "mute"];
const identity = "runId candidateId matrixHash specHash budgetHash fingerprint cellId";
const spanFields =
  "action appliedFrame sourceStart sourceEnd graphStart graphEnd busStart busEnd engineId processedFrames inputPeak outputPeak gainMin gainMax";

function need(condition, path) {
  if (!condition) throw new EvidenceError("INVALID_EVIDENCE", "无效的间歇播放证据", `OUT08.${path}`);
}

function record(row, fields, path) {
  requireObject(row, path);
  const names = fields.split(" ");
  for (const name of names) need(Object.hasOwn(row, name), `${path}.${name}`);
  for (const name of Object.keys(row)) need(names.includes(name), `${path}.${name}`);
}

function frame(value, path) {
  need(typeof value === "string" && /^(0|[1-9]\d*)$/.test(value), path);
  return BigInt(value);
}

export function supportsOut08(cell) {
  const tests = "T01+T11+T12+T14";
  return (
    cell?.group === "OUT08" &&
    cell.input === "180cycles" &&
    cell.machine === "H2" &&
    ["W_chrome", "W_msedge", "N_local", "D_webview2"].includes(`${cell.face}_${cell.client}`) &&
    cell.graph === "P2" &&
    cell.layout === "wired" &&
    cell.rate === 48000 &&
    cell.period === "actual" &&
    cell.round === 1 &&
    cell.seconds === 10800 &&
    Array.isArray(cell.tests) &&
    cell.tests.join("+") === tests &&
    cell.cellId === `OUT08_${tests}_intermittent_H2_${cell.face}_${cell.client}_P2_180cycles_wired_48000_actual_1`
  );
}

function peak(values, path) {
  need(Array.isArray(values) && values.length === 2, path);
  for (const value of values) need(requireFiniteNumber(value, path) >= 0, path);
  return Math.max(...values);
}

// 独立录回解码器的无损游程：任一声道丢帧、重复、换号、漏音或未知音均须断开，不允许只报首尾。
function playback(runs, start, end, source, audible, path, errors) {
  need(Array.isArray(runs) && runs.length > 0, path);
  let cursor = start;
  for (const [index, run] of runs.entries()) {
    const key = `${path}.${index}`;
    record(run, "start end left right", key);
    const first = frame(run.start, key);
    const last = frame(run.end, key);
    if (first !== cursor || last <= first || last > end) errors.captureDiscontinuities++;
    for (const channel of ["left", "right"]) {
      // 标识为通道名及唯一的绝对源帧序号；静音必须两声道都无标识或其他信号。
      const marker = audible ? `${channel}:${source + first - start}` : null;
      if (run[channel] !== marker) {
        if (!audible) errors.silenceLeaks++;
        else if (index === 0) errors.firstFrameErrors++;
        else errors.staleBlocks++;
      }
    }
    cursor = last;
  }
  if (cursor !== end) errors.captureDiscontinuities++;
}

/**
 * 仅判 T14 的 OUT08 正常轮子项，不代替 T01、T11、T12。v1 从零起算，48k 同步双声道，
 * 固定整数录回延迟，无重采样、平滑或尾音。播放总线单位增益，mute 独占静音。
 * raw.spans 按 play/(pause|zero|mute)/resume 排列，区间左闭右开；位置、帧数均十进制串。
 * 每段是完整连续 trace 的游程，断点不得合并。processedFrames 为实际 DSP 处理帧数，
 * inputPeak/outputPeak 为输入及延迟对齐的数字总线双声道绝对峰值，gainMin/Max 是整段
 * 总线实际线性增益极值。调用者须独立验证每一段与原始 trace、PCM 一致。
 *
 * witnesses.get(cellId) 仅来自独立认证的现场采集，不从报告生成。sha256 绑定已核验的
 * JSON.stringify(raw) UTF8 字节；engineIds 为完整生命周期启动序列，elapsedMonotonicMs
 * 来自独立实钟，latencyFrames 来自校准，captures[540] 为独立录回解码游程数组。
 * 每游程 start/end 为录回帧，left/right 为首帧通道:源帧，之后逐帧 +1；静音为 null。
 * 无法无损解码或缺少独立认证时不得构造此 Map。示例见 out08.test.mjs（仅内存模拟）。
 */
export function recomputeOut08(raw, cell, witnesses) {
  if (
    !supportsOut08(cell) ||
    raw?.mode !== "physical" ||
    raw.fixture ||
    raw.source === "fixture" ||
    raw.kind === "fixture" ||
    raw.official === false ||
    raw.test !== "T14" ||
    raw.version !== 1 ||
    !(witnesses instanceof Map)
  )
    return null;
  const proof = witnesses.get(cell.cellId);
  if (
    proof?.source !== "physical" ||
    proof.fixture ||
    (proof.mode !== undefined && proof.mode !== "physical") ||
    proof.kind === "fixture" ||
    proof.official === false ||
    proof.sampleRateHz !== 48000 ||
    proof.channels !== 2 ||
    proof.resampling !== false ||
    proof.smoothingFrames !== "0" ||
    proof.tailFrames !== "0" ||
    !proof.sha256 ||
    !proof.runId ||
    !proof.cellId ||
    !proof.latencyFrames ||
    !Array.isArray(proof.engineIds) ||
    !proof.engineIds.length ||
    !Number.isFinite(proof.elapsedMonotonicMs) ||
    !Array.isArray(proof.captures) ||
    proof.captures.length !== 540 ||
    Array.from(proof.captures).some((runs) => !Array.isArray(runs) || !runs.length)
  )
    return null;
  record(raw, `${identity} test version round mode sampleRateHz spans`, "raw");
  for (const key of identity.split(" ")) need(typeof raw[key] === "string" && raw[key].trim(), key);
  need(raw.cellId === cell.cellId && raw.round === cell.round && raw.sampleRateHz === cell.rate, "cell");
  need(proof.cellId === raw.cellId && proof.runId === raw.runId, "witness.identity");
  need(createHash("sha256").update(JSON.stringify(raw)).digest("hex") === proof.sha256, "witness.sha256");
  need(Array.isArray(raw.spans) && raw.spans.length === 540, "spans");
  const latency = frame(proof.latencyFrames, "latencyFrames");
  need(typeof proof.engineIds[0] === "string" && proof.engineIds[0].trim(), "engineIds");
  const errors = {
    commandErrors: 0,
    positionErrors: 0,
    processingErrors: 0,
    inputErrors: 0,
    gainErrors: 0,
    captureDiscontinuities: 0,
    firstFrameErrors: 0,
    staleBlocks: 0,
    silenceLeaks: 0,
  };
  let source = 0n;
  let graph = 0n;
  let silentPeak = 0;
  for (const [i, span] of raw.spans.entries()) {
    const path = `spans.${i}`;
    record(span, spanFields, path);
    const phase = i % 3;
    const action = ["play", actions[Math.floor(i / 3) % 3], "resume"][phase];
    const count = [30n, 10n, 20n][phase] * rate;
    const end = graph + count;
    const next = action === "pause" ? source : source + count;
    const applied = frame(span.appliedFrame, `${path}.appliedFrame`);
    if (span.action !== action || applied !== graph) errors.commandErrors++;
    // 边界来自冻结时序，不以前一行观测修正下一行期望。
    const positions = {
      sourceStart: source,
      sourceEnd: next,
      graphStart: graph,
      graphEnd: end,
      busStart: graph,
      busEnd: end,
    };
    for (const [name, expected] of Object.entries(positions)) {
      if (frame(span[name], `${path}.${name}`) !== expected) errors.positionErrors++;
    }
    if (frame(span.processedFrames, `${path}.processedFrames`) !== count || span.engineId !== proof.engineIds[0])
      errors.processingErrors++;
    const input = peak(span.inputPeak, `${path}.inputPeak`);
    if (action === "pause" || action === "zero" ? input !== 0 : Math.min(...span.inputPeak) <= 0) errors.inputErrors++;
    const gain = action === "mute" ? 0 : 1;
    if (span.gainMin !== gain || span.gainMax !== gain) errors.gainErrors++;
    const output = peak(span.outputPeak, `${path}.outputPeak`);
    if (phase === 1) silentPeak = Math.max(silentPeak, output);
    else if (Math.min(...span.outputPeak) <= 0) errors.firstFrameErrors++;
    playback(proof.captures[i], graph + latency, end + latency, source, phase !== 1, `captures.${i}`, errors);
    graph = end;
    source = next;
  }
  const { checks, check } = metrics();
  check("elapsedMonotonicMs", proof.elapsedMonotonicMs, ">=", 10800000);
  check("engineRestarts", proof.engineIds.length - 1);
  for (const [name, value] of Object.entries(errors)) check(name, value);
  check("silentPeakDbfs", 20 * Math.log10(Math.max(Number.MIN_VALUE, silentPeak)), "<=", -90);
  return { mode: "physical", sampleCount: raw.spans.length / 3, checks, pass: checks.every((item) => item.pass) };
}

// 只核对测试适配器的模拟读写，不提供任何真实时长或正式样本。
export function recomputeOut08BoundarySelftest(raw) {
  if (raw?.mode !== "fixture") return null;
  record(raw, "mode rows", "boundary");
  need(Array.isArray(raw.rows) && raw.rows.length === 9, "boundary.rows");
  for (const [i, row] of raw.rows.entries()) {
    const path = `boundary.rows.${i}`;
    const expected = (1n << [31n, 32n, 53n][Math.floor(i / 3)]) + BigInt(i % 3) - 1n;
    record(row, "read write event json project", path);
    for (const [key, value] of Object.entries(row)) need(frame(value, `${path}.${key}`) === expected, `${path}.${key}`);
  }
  return { mode: "fixture", pass: true };
}
