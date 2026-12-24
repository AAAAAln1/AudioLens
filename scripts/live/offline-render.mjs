import { parseArgs } from "node:util";
import { renderOffline } from "./offline-render.ts";

export { renderOffline };

const usage = `用法：offline-render.mjs render|export 输入.wav 输出.wav
  [--preset Studio预设ID或中文名] [--strength light|standard|strong]
  [--bit-depth 16|24|32] [--param key=value 可重复] [--params-out 参数.json] [--json]
保留采样率，默认 32 位浮点。目标必须不存在。`;

const errors = new Map([
  ["INVALID_PARAM", [2, "INVALID_PARAM"]],
  ["PRESET_INVALID", [2, "INVALID_PARAM"]],
  ["PARAM_INVALID", [2, "INVALID_PARAM"]],
  ["ENOENT", [2, "INVALID_PARAM", "找不到输入文件或输出目录"]],
  ["ENOTDIR", [2, "INVALID_PARAM", "路径中的目录无效"]],
  ["EACCES", [3, "PERMISSION_DENIED", "文件访问被拒绝，请检查权限"]],
  ["EPERM", [3, "PERMISSION_DENIED", "无权访问文件或创建硬链接"]],
  ["EEXIST", [4, "REVISION_CONFLICT", "目标已存在或路径冲突，请选择新文件名"]],
  ["UNSUPPORTED", [5, "UNSUPPORTED"]],
  ["ENOTSUP", [5, "UNSUPPORTED", "目标文件系统不支持硬链接"]],
  ["EBUSY", [5, "DEVICE_BUSY", "文件正被占用，请稍后重试"]],
  ["ETIMEDOUT", [6, "TIMEOUT", "文件操作超时"]],
  ["ENOSPC", [1, "STORAGE_FULL", "磁盘空间不足，请释放空间后重试"]],
]);

function parse(argv) {
  const string = { type: "string" };
  const options = {
    preset: string,
    strength: string,
    "bit-depth": string,
    "params-out": string,
    param: { ...string, multiple: true },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  };
  function reject(message) {
    throw Object.assign(new Error(`${message}\n${usage}`), { code: "INVALID_PARAM" });
  }
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
  } catch {
    reject("未知选项或缺少选项值");
  }
  const { positionals, values, tokens } = parsed;
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== "option" || token.name === "param") continue;
    if (seen.has(token.name)) reject(`重复选项 --${token.name}`);
    seen.add(token.name);
  }
  if (values.help) return null;
  if (positionals.length !== 3) reject("请指定操作、输入和输出路径");
  const [mode, input, output] = positionals;
  const depth = values["bit-depth"];
  if (depth !== undefined && !["16", "24", "32"].includes(depth)) reject("位深无效");
  return {
    mode,
    input,
    output,
    preset: values.preset,
    strength: values.strength,
    params: values.param,
    paramsOut: values["params-out"],
    bitDepth: depth === undefined ? undefined : Number(depth),
  };
}

async function main(argv) {
  const json = argv.includes("--json");
  try {
    const options = parse(argv);
    if (!options) return process.stdout.write((json ? JSON.stringify({ usage }) : usage) + "\n");
    const report = await renderOffline(options);
    const summary = `离线${report.mode === "export" ? "导出" : "渲染"}完成，${report.output}，${report.sampleRate} Hz，${report.outputFrames} 帧，${report.channels} 声道`;
    process.stdout.write((json ? JSON.stringify(report) : summary) + "\n");
  } catch (error) {
    const [exit, reasonCode, hint] = errors.get(error.code) ?? [1, "INTERNAL"];
    const message = hint ?? `离线任务失败，${error.message}`;
    process.stderr.write((json ? JSON.stringify({ status: "error", reasonCode, message }) : message) + "\n");
    process.exitCode = exit;
  }
}

if (import.meta.main) await main(process.argv.slice(2));
