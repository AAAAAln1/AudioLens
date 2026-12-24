import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { root } from "./io.mjs";
import { serveLocal } from "./local-http.mjs";
import { openNative, defaultEngineExe } from "./native-bridge.mjs";
import { captureLease, validEndpoint, selectPeriod } from "./native-route.mjs";
import { terminalAnswer, terminalRecordApproval } from "./native-recording.mjs";
import { autoTakeoverApproval, readEndpoints, windowsApproval } from "./native-system.mjs";

// 一次审批只对应当前页面的核对码。过期、取消、终端断开均按拒绝处理。
export function terminalApproval(lines, output, timeoutMs = 90000, route = {}) {
  return (challenge, signal, recovering = false) => {
    if (!/^[A-F0-9]{8}$/.test(challenge)) return Promise.resolve(false);
    const expected = route.inputId
      ? `MONITOR${route.background ? " BACKGROUND" : ""}${route.short ? " SHORT" : ""} ${challenge}`
      : challenge;
    return terminalAnswer(lines, signal, timeoutMs, expected, () => {
      if (recovering) output.write("\n原生会话已中断。本次批准会创建新会话，原参数与未确认操作不会恢复。\n");
      if (route.inputId) {
        if (route.short)
          output.write("\n已请求双工 48 kHz 短周期（每端不超过 5 ms），不代表往返延迟。协商失败不回退。\n");
        output.write(
          `\n申请采集并监听。输入 ${route.inputId.slice(0, 12)} → 输出 ${route.outputId.slice(0, 12)}。请先调低音量并戴上耳机。\n${route.background ? "关闭所有网页后仍会采集并监听，输入 stop 结束。" : "最后一个授权窗口断开后停止采集。"}\n核对网页码后输入 ${expected} 批准，其他输入拒绝。\n`,
        );
      } else {
        output.write(
          `\n网页申请控制本机播放，初始为数字静音。授权后可播放宣传片或本机选定的文件，不采集麦克风。请先调低音量。\n请核对两处显示的 ${challenge}。仅当由你发起且一致时，输入此码并按回车。其他输入拒绝。\n`,
        );
      }
    });
  };
}

import { lazyEngine } from "./native-lazy.mjs";
export { lazyEngine };

export async function startHost({
  dist,
  approve,
  outputId,
  inputId,
  recordDir,
  approveRecording,
  quick = false,
  autoTakeover = false,
  suppressPlayback = false,
  chooseMedia,
  short = false,
  background = false,
  port = 0,
  studioGateway = false,
  exportDir = null,
  observe,
  quitHost,
  ipc = false,
  pipe = "\\\\.\\pipe\\AudioLens.Live.Ipc.v1",
}) {
  if (
    typeof quick !== "boolean" ||
    (quick && (inputId !== undefined || outputId !== undefined || background || short)) ||
    typeof background !== "boolean" ||
    typeof suppressPlayback !== "boolean" ||
    (chooseMedia !== undefined && (!suppressPlayback || typeof chooseMedia !== "function")) ||
    (suppressPlayback && inputId) ||
    typeof short !== "boolean" ||
    ((background || short) && !inputId) ||
    (inputId !== undefined && (!validEndpoint(inputId) || !validEndpoint(outputId) || inputId === outputId))
  ) {
    throw Error("需为监听指定不同的完整输入、输出标识，并在本机确认");
  }
  if (typeof autoTakeover !== "boolean" || (autoTakeover && !quick)) throw Error("自动接管仅用于快捷本机模式");
  const { inventory, assetType } = await import("../portable-files.ts");
  const directory = resolve(dist);
  const files = inventory(directory);
  if (!Object.keys(files).some((file) => /^assets\/NativeConsole-[\w-]+\.js$/.test(file)))
    throw Error("缺少原生控制界面，请使用本版 build:product 产物");
  if (
    recordDir &&
    (!/^[A-Za-z]:[\\/]/.test(recordDir) ||
      [...recordDir].some((c) => c.charCodeAt(0) < 32) ||
      typeof approveRecording !== "function")
  )
    throw Error("录制需要专属的本地目录和本机确认入口");
  const host = lazyEngine(
    async (route) => {
      if (route && (!quick || suppressPlayback)) throw Error("PERMISSION_DENIED");
      if (route?.kind === "loopback")
        return openNative({ loopback: route, confirmed: true, observe, recordDir, approveRecording });
      if (route?.kind === "apo") {
        // 全局 APO 调音不打开 WASAPI 流、不录音，也不自动安装或探测组件。
        return openNative({ apo: route, confirmed: true, observe });
      }
      const input = route?.inputId ?? inputId;
      const output = route?.outputId ?? outputId;
      if (short) {
        const { stdout } = await promisify(execFile)(defaultEngineExe(), ["devices"], {
          windowsHide: true,
          timeout: 5000,
          env: { SystemRoot: process.env.SystemRoot },
        });
        selectPeriod({ short, inputId, outputId }, JSON.parse(stdout));
      }
      const playback = input
        ? undefined
        : {
            demoPath: join(directory, "samples", "audiolens-promo.mp4"),
            choose: chooseMedia,
            suppressed: suppressPlayback,
          };
      return openNative({
        outputId: output,
        inputId: input,
        confirmed: !!input,
        observe,
        recordDir,
        approveRecording,
        short,
        playback,
      });
    },
    autoTakeoverApproval(approve, autoTakeover),
    !inputId,
  );
  const lease = (quick || inputId) && !background ? captureLease((id) => host.stopCapture(id)) : null;
  if (lease) host.engine.attachController = lease.attach;
  let studio;
  if (studioGateway || exportDir) {
    const { createLocalMiddleware } = await import("../agent-local.ts");
    const middleware = await createLocalMiddleware({ exportDir, ...(!studioGateway && { modelStore: null }) });
    studio = { middleware, gateway: studioGateway, export: !!exportDir };
  }
  const service = await serveLocal({
    engine: host.engine,
    root: directory,
    files,
    sources: quick ? () => readEndpoints(defaultEngineExe()) : undefined,
    async approve(challenge, signal, route) {
      const approved = await host.approve(challenge, signal, route);
      if (approved && lease && (route || inputId)) lease.arm(host.engine.snapshot().sessionId);
      return approved;
    },
    port,
    assetType,
    studio,
  });
  let bridge;
  if (ipc) {
    try {
      const { startIpc } = await import("./native-ipc.mjs");
      const { diagnose, fromNativeSnapshot, diagnosticPreview } = await import("../../src/core/live/diagnostics.ts");
      bridge = await startIpc({
        host,
        origin: service.origin,
        pipe,
        quitHost,
        diagnose(snapshot) {
          const input = fromNativeSnapshot(snapshot, performance.now());
          return { report: diagnose(input), preview: diagnosticPreview(input) };
        },
      });
    } catch (reason) {
      lease?.close();
      await Promise.allSettled([service.close(), host.close()]);
      throw reason;
    }
  }
  let stopped;
  return {
    origin: service.origin,
    ...(bridge && { ipc: bridge.pipe }),
    get pid() {
      return host.pid;
    },
    stop: host.stopEngine,
    mute: () => Promise.resolve().then(() => host.engine.emergency()),
    close() {
      lease?.close();
      stopped ??= Promise.all([bridge?.close().catch(() => undefined), service.close(), host.close()]).then(
        ([, , state]) => state,
      );
      return stopped;
    },
  };
}

async function main() {
  if (process.version !== "v22.19.0") throw Error("请使用 Node 22.19.0");
  const { values } = parseArgs({
    options: {
      dist: { type: "string", default: join(root, "dist-product") },
      output: { type: "string" },
      input: { type: "string" },
      "background-capture": { type: "boolean" },
      short: { type: "boolean" },
      "record-dir": { type: "string" },
      "no-open": { type: "boolean" },
      "studio-gateway": { type: "boolean" },
      "result-dir": { type: "string" },
      pipe: { type: "string" },
      "no-ipc": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    process.stdout.write(
      "live:native [--dist 生产网页目录] [--result-dir 导出目录] [--no-open] [--output 输出ID] [--input 输入ID] [--short] [--record-dir 本机录制目录] [--background-capture] [--studio-gateway] [--pipe 管道名] [--no-ipc]\n默认打开实时调音台；检测到 VB-CABLE 时自动记住原输出、切到 CABLE Input 并回环到原耳机，停止或退出时恢复。其他音源及麦克风仍需 Windows 确认。开始或恢复录音须另行确认。--studio-gateway 显式启用工作室本机模型配置。\n",
    );
    return;
  }
  if (process.platform !== "win32") throw Error("需要 Windows 本机音频服务");
  const quick = values.input === undefined && values.output === undefined;
  const interactive = !!process.stdin.isTTY && !!process.stderr.isTTY;
  if (!interactive && (!quick || values["no-ipc"])) throw Error("指定端点或停用托盘控制时需要交互式终端");
  const lines = interactive ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  const approval = quick
    ? windowsApproval(defaultEngineExe())
    : {
        approveRecording: terminalRecordApproval(lines, process.stderr, !!values["background-capture"]),
        approve: terminalApproval(lines, process.stderr, 90000, {
          inputId: values.input,
          outputId: values.output,
          background: !!values["background-capture"],
          short: !!values.short,
        }),
      };
  const recordDir = values["record-dir"]
    ? resolve(values["record-dir"])
    : process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "AudioLens", "Recordings");
  const quit = Promise.withResolvers();
  let service;
  const stop = () => quit.resolve();
  process.once("SIGINT", stop).once("SIGTERM", stop).once("SIGHUP", stop);
  lines
    ?.once("SIGINT", stop)
    .once("close", stop)
    .on("line", (line) => {
      const action = line.trim().toLowerCase();
      if (action === "quit") stop();
      if (service && ["mute", "stop"].includes(action)) {
        void service[action]()
          .then((r) => {
            if (action === "stop" ? r?.state !== "idle" || r.exitCode !== 0 : r?.emergency !== true) throw Error();
            process.stderr.write(action === "stop" ? "已停止原生会话。\n" : "紧急静音已生效。\n");
          })
          .catch(() => process.stderr.write("无法确认执行结果，请检查本机状态。\n"));
      }
    });
  try {
    // 固定优先端口可重开同源 OPFS。冲突时保留原进程，明确提示存储作用域变化。
    for (let port = 5286; port <= 5292; port++) {
      try {
        service = await startHost({
          dist: values.dist,
          outputId: values.output,
          inputId: values.input,
          background: !!values["background-capture"],
          short: !!values.short,
          recordDir,
          quick,
          autoTakeover: quick,
          ...approval,
          port,
          studioGateway: !!values["studio-gateway"],
          exportDir: values["result-dir"] ? resolve(values["result-dir"]) : join(root, "result"),
          ipc: !values["no-ipc"],
          quitHost: stop,
          ...(values.pipe && { pipe: values.pipe }),
        });
        if (port !== 5286) process.stderr.write("首选端口已占用。当前端口的网页暂存工程与原端口隔离。\n");
        break;
      } catch (error) {
        if (!["EADDRINUSE", "EACCES"].includes(error.code)) throw error;
      }
    }
    if (!service) throw Error("本机网页端口 5286 至 5292 均不可用");
    process.stdout.write(
      `AudioLens Live 本机网页 ${service.origin}/\n${service.ipc ? `本机控制管道 ${service.ipc}\n` : ""}${quick ? "检测到 VB-CABLE 时自动架桥到原耳机，停止或退出时恢复原输出。" : "指定端点需在本机核对并批准。"}${interactive ? "输入 mute 紧急静音，stop 停流，quit 或 Ctrl+C 退出。" : "可从托盘退出。"}\n`,
    );
    if (!values["no-open"])
      execFile(join(process.env.SystemRoot, "explorer.exe"), [service.origin + "/"], { windowsHide: true }, () => {});
    await quit.promise;
  } finally {
    lines?.close();
    process.off("SIGINT", stop).off("SIGTERM", stop).off("SIGHUP", stop);
    const state = await service?.close();
    if (state && (state.exitCode !== 0 || state.state !== "idle")) throw Error("原生音频流未正常结束");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`AudioLens Live 启动或关闭失败。${error.message}\n`);
    process.exitCode = 1;
  });
}
