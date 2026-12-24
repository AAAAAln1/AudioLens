import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { approvalRoute } from "./local-sources.mjs";
import { validEndpoint } from "./native-route.mjs";

const execute = promisify(execFile);
const challengeValid = (code) => typeof code === "string" && /^[A-F0-9]{8}$/.test(code);

export async function readEndpoints(exe, run = execute) {
  try {
    const { stdout } = await run(exe, ["devices", "--names"], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      env: { SystemRoot: process.env.SystemRoot },
    });
    const devices = JSON.parse(stdout);
    if (!Array.isArray(devices)) throw Error();
    return devices.map((d) => {
      if (!validEndpoint(d.id) || !["audiooutput", "audioinput"].includes(d.kind)) throw Error();
      return { ...d, label: typeof d.label === "string" ? d.label : "" };
    });
  } catch (error) {
    throw Error(error.killed ? "TIMEOUT" : "DEVICE_LOST");
  }
}

function operation(route) {
  if (route === undefined) return "control";
  approvalRoute({ challenge: "", route }, true);
  if (route.kind === "apo") return "apo";
  if (route.kind === "monitor") return "mic";
  if (route.kind === "loopback" && route.takeover === true) return "takeover";
  if (route.micId) return route.outputId ? "mix-listen" : "mix";
  return route.outputId ? "listen" : "loopback";
}

// 固定操作名交给本机窗口。关闭页面、超时、异常退出或非唯一的成功回执均不得开流。
export function windowsApproval(exe, run = execute) {
  let asking = false;
  async function ask(action, signal, context = {}) {
    if (asking || signal.aborted) return false;
    asking = true;
    try {
      const { stdout } = await run(exe, ["confirm", action], {
        windowsHide: true,
        signal,
        timeout: 90000,
        maxBuffer: 4096,
        env: { SystemRoot: process.env.SystemRoot, AUDIOLENS_CONFIRM: "1", ...context },
      });
      return !signal.aborted && stdout.trim() === '{"approved":true}';
    } catch {
      return false;
    } finally {
      asking = false;
    }
  }
  return {
    async approve(code, signal, _recovering, route) {
      if (!challengeValid(code)) return false;
      const action = operation(route);
      return ask(action, signal, {
        ...(route && route.kind !== "apo" && { AUDIOLENS_SOURCE_ID: route.inputId }),
        ...(route?.kind === "apo" && route.outputId && { AUDIOLENS_APO_ID: route.outputId }),
        ...(route?.kind !== "apo" && route?.outputId && { AUDIOLENS_LISTEN_ID: route.outputId }),
        ...(route?.micId && { AUDIOLENS_MIX_ID: route.micId }),
        ...(_recovering && { AUDIOLENS_REOPEN: "1" }),
      });
    },
    async approveRecording({ action, challenge, mode, microphone, source, dir }, signal) {
      if (!challengeValid(challenge) || !["silence", "playback", "monitor", "loopback"].includes(mode)) return false;
      if (!["web", "pipe"].includes(source) || typeof dir !== "string" || !/^[A-Za-z]:[\\/]/.test(dir)) return false;
      const verb = action === "startRecording" ? "record" : action === "resumeRecording" ? "resume" : null;
      if (!verb) return false;
      const suffix = mode === "loopback" ? (microphone ? "-mix" : "-system") : mode === "monitor" ? "-mic" : "";
      return ask(verb + suffix, signal, { AUDIOLENS_TAKES: dir, AUDIOLENS_REQUESTER: source });
    },
  };
}

// 快捷模式只对标准无麦接管路由直接放行；其他采集、麦克风与录音仍需本机确认。
function exactTakeover(route) {
  return (
    route !== null &&
    typeof route === "object" &&
    !Array.isArray(route) &&
    Object.keys(route).length === 6 &&
    route.kind === "loopback" &&
    route.takeover === true &&
    validEndpoint(route.inputId) &&
    validEndpoint(route.outputId) &&
    route.inputId !== route.outputId &&
    route.micId === null &&
    route.micGainDb === 0
  );
}

export function autoTakeoverApproval(approve, enabled = false) {
  if (enabled !== true) return approve;
  return (challenge, signal, recovering, route) =>
    exactTakeover(route) ? Promise.resolve(!signal?.aborted) : approve(challenge, signal, recovering, route);
}

// 固定创建时的音源身份，子进程 ready 必须与此完全吻合。旧双工模式继续禁止同端点。
export function nativeLaunch(sessionId, { outputId, inputId, confirmed, short, playback, loopback, apo }) {
  if (typeof short !== "boolean" || (short && !inputId)) throw Error("INVALID_PARAM");
  if (apo !== undefined) {
    if (confirmed !== true) throw Error("APPROVAL_REQUIRED");
    if (inputId !== undefined || outputId !== undefined || playback || short || loopback || apo?.kind !== "apo")
      throw Error("INVALID_PARAM");
    const route = approvalRoute({ challenge: "", route: apo }, true);
    return {
      // 不打开 WASAPI 流、不安装/注册组件，只持有命名共享块并等待已加载组件回写。
      args: ["host-apo", sessionId, route.outputId],
      env: {},
      matches: (s) =>
        !Object.hasOwn(s, "takeover") &&
        s.mode === "apo" &&
        s.inputId === null &&
        s.outputId === route.outputId &&
        s.playback === undefined &&
        s.micId === undefined &&
        s.micGainDb === undefined &&
        s.outputSuppressed === undefined &&
        s.apo !== undefined,
    };
  }
  if (loopback !== undefined) {
    if (confirmed !== true) throw Error("APPROVAL_REQUIRED");
    if (inputId !== undefined || outputId !== undefined || playback || short || loopback?.kind !== "loopback")
      throw Error("INVALID_PARAM");
    const route = approvalRoute({ challenge: "", route: loopback }, true);
    const { inputId: source, outputId: destination, micId, micGainDb } = route;
    const output = destination ?? source;
    const takeover = route.takeover === true;
    return {
      args: [
        "host-loopback",
        sessionId,
        output,
        source,
        destination ? "listen" : "silent",
        micId ?? "-",
        String(micGainDb),
      ],
      env: {
        AUDIOLENS_CAPTURE: micId ? "system-mic" : "system",
        ...(route.takeover === true ? { AUDIOLENS_TAKEOVER: "1" } : {}),
      },
      matches: (s) =>
        (takeover ? s.takeover === true : !Object.hasOwn(s, "takeover")) &&
        s.mode === "loopback" &&
        s.inputId === source &&
        s.outputId === output &&
        s.micId === micId &&
        s.micGainDb === micGainDb &&
        s.outputSuppressed === !destination &&
        s.playback === undefined,
    };
  }
  if (playback && (inputId || typeof playback.suppressed !== "boolean")) throw Error("INVALID_PARAM");
  if (outputId !== undefined && !validEndpoint(outputId)) throw Error("INVALID_PARAM");
  if (inputId !== undefined) {
    if (confirmed !== true) throw Error("APPROVAL_REQUIRED");
    if (!validEndpoint(inputId) || !validEndpoint(outputId) || inputId === outputId) throw Error("INVALID_PARAM");
  }
  const suppressed = playback?.suppressed;
  return {
    args: inputId
      ? ["host-monitor", sessionId, outputId, inputId, ...(short ? ["--short"] : [])]
      : [playback ? "host-media" : "host-silence", sessionId, ...(outputId ? [outputId] : [])],
    env: playback ? { AUDIOLENS_MEDIA_OUTPUT: suppressed ? "suppressed" : "program" } : {},
    matches: (s) =>
      !Object.hasOwn(s, "takeover") &&
      s.mode === (inputId ? "monitor" : "silence") &&
      s.inputId === (inputId ?? null) &&
      (!outputId || s.outputId === outputId) &&
      s.playback?.outputSuppressed === suppressed,
  };
}
