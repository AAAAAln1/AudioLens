import { recomputeResources, recomputeT01, recomputeT02, recomputeT12 } from "./judges/index.mjs";
import { EvidenceError, rejectDerivedFields, requireObject } from "./judges/errors.mjs";

export function selectCells(cells, mode, args) {
  const kind = {
    hardware: (c) => c.group === "RTL" && c.tests.includes("T02"),
    bench: (c) => c.group === "S" && c.tests.includes("T01"),
    soak: (c) => c.group === "X" && c.input === "loop" && c.tests.includes("T12"),
  };
  if (!Object.hasOwn(kind, mode) || !["H1", "H2"].includes(args.machine)) throw Error("需指定测量类型与物理机");
  const validKeys = { hardware: ["test"], bench: ["matrix"], soak: ["surface", "hours"] }[mode];
  const allowed = ["machine", ...(args.cell !== undefined ? ["cell"] : validKeys)];
  if (Object.keys(args).some((key) => !allowed.includes(key))) throw Error("测量模式或格子筛选参数冲突");
  if (
    args.cell === undefined &&
    !{
      hardware: args.test === "T02",
      bench: args.matrix === "S",
      soak: ["W", "N", "D"].includes(args.surface) && ["8", "24"].includes(args.hours),
    }[mode]
  )
    throw Error("请使用 --test T02、--matrix S、--surface W/N/D --hours 8/24 或唯一 --cell");
  const selected = cells.filter(
    (c) =>
      c.machine === args.machine &&
      kind[mode](c) &&
      (args.cell !== undefined
        ? c.cellId === args.cell
        : mode !== "soak" || (c.face === args.surface && c.seconds === Number(args.hours) * 3600)),
  );
  if (!selected.length || (args.cell !== undefined && selected.length !== 1)) throw Error("未匹配冻结矩阵中的唯一配置");
  return selected;
}

export function requiredSpace(cell) {
  // P4 六轨。P1 长稳保留干轨、处理人声和混音，按立体声 float32 预算。
  const tracks = cell.graph === "P4" ? 6 : cell.input === "loop" ? 3 : 0;
  return Math.ceil(1.5 * tracks * cell.rate * 8 * (cell.seconds ?? 0) + 10 * 1024 ** 3);
}

export function setupGaps(cell, devices, freeBytes) {
  const missing = [];
  const required = requiredSpace(cell);
  if (!(freeBytes >= required)) missing.push(`本机测试盘需 ${required} 字节，实际可用 ${freeBytes ?? "未知"}`);
  for (const kind of ["audioinput", "audiooutput"]) {
    const matches = devices.filter((d) => d.kind === kind && d.probe?.supported && d.probe.mix.rate === cell.rate);
    if (!matches.length) missing.push(`${kind} 缺少 ${cell.rate} Hz 设备读回`);
    else if (
      cell.period === "short" &&
      !matches.some((d) => d.probe.periods?.minimum > 0 && d.probe.periods.minimum <= cell.rate / 200)
    )
      missing.push(`${kind} 没有支持 ≤5 ms 周期的端点`);
  }
  if (cell.group === "RTL")
    missing.push("A2 先直连校准双通道偏差，再以低电平分线录回，每轮至少 1000 个独立标记，使用假负载");
  else if (cell.group === "S")
    missing.push("按冻结顺序冷启动对应宿主，实际流预热 60 秒后连续 600 秒，保留外部连续性和进程树记录");
  else missing.push(`连续 ${cell.seconds / 3600} 小时授权循环录制、每分钟改参、每十分钟切同负载预设及窗口状态记录`);
  return missing;
}

export function t02Path(cell) {
  const web = cell.face === "W";
  if (cell.graph === "P0" || cell.graph === "P1") return web ? "wP0P1" : "ndShortP0P1";
  if (cell.graph === "P2") return web ? "wP2" : "ndP2";
  return web ? "wP3P4" : "ndP3P4";
}

// 独立原始文件由实际采集器落盘。只复算当前格，不接受任意可执行文件或外部输入路径。
export function recomputeCapture(raw, cell, test, manifest) {
  const invalid = (key) => {
    throw new EvidenceError("INVALID_EVIDENCE", "采集来源、配置或时序不符", `${cell.cellId}.${test}.${key}`);
  };
  requireObject(raw, test);
  rejectDerivedFields(raw, test);
  if (raw.test !== undefined && raw.test !== test) invalid("test");
  if (raw.official === false || [raw.source, raw.kind].some((v) => ["fixture", "simulation"].includes(v)))
    invalid("source");
  for (const key of ["runId", "candidateId", "matrixHash", "specHash", "budgetHash"]) {
    if (!manifest[key] || raw[key] !== manifest[key]) invalid(key);
  }
  if (
    raw.mode !== "physical" ||
    raw.fixture ||
    raw.cellId !== cell.cellId ||
    raw.fingerprint !== manifest.machine.fingerprint ||
    !raw.fingerprint
  )
    invalid("identity");
  if (
    raw.profile !== cell.graph ||
    raw.sampleRateHz !== cell.rate ||
    raw.round !== cell.round ||
    raw.client !== cell.client
  )
    invalid("profile");
  if (
    cell.period === "short" &&
    ![raw.inputPeriodFrames, raw.outputPeriodFrames].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n <= cell.rate / 200,
    )
  )
    invalid("period");
  if (!cell.tests.includes(test)) invalid("test");
  if (test === "T02" && cell.group === "RTL" && [1, 2, 3].includes(cell.round)) {
    if (raw.path !== t02Path(cell) || raw.calibration?.sampleRateHz !== cell.rate) invalid("path");
    return recomputeT02(raw);
  }
  if (["S", "X", "OUT08"].includes(cell.group) && cell.seconds > 0) {
    if (test === "T01") return recomputeT01(raw, cell);
    if (test === "T11") return recomputeResources(raw, cell);
    if (test === "T12" && cell.group === "X" && cell.input === "loop") return recomputeT12(raw, cell);
  }
  invalid("test");
}
