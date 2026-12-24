import { initialEq, sameEq } from "../../core/live/eqDraft";
import { calibrationKey } from "../../core/live/calibration";
import { filters, frequencies, response, type Patch } from "../../core/live/parameters";
import type { LiveSession } from "./session";
import type { Capability } from "../../core/live/protocol";

export function liveCapabilities(session: LiveSession) {
  const info = (
    supported: boolean,
    backend: string,
    authorization: Capability["authorization"],
    range: number[] = [],
  ): Capability => ({ supported, backend, range, authorization, reasonCode: supported ? null : "UNSUPPORTED" });
  const granted = (kind: string) => (session.sources.some((s) => s?.kind === kind) ? "granted" : "unknown");
  return {
    live: info(typeof AudioWorkletNode !== "undefined", "AudioWorklet", "not-required", [44100, 48000, 96000]),
    microphone: info(!!navigator.mediaDevices?.getUserMedia, "MediaStream", granted("mic")),
    tab: info(!!navigator.mediaDevices?.getDisplayMedia, "MediaStream", granted("tab")),
    output: info(
      typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype,
      "AudioContext",
      "unknown",
    ),
    recording: info(
      !!navigator.storage?.getDirectory || "showDirectoryPicker" in window,
      "OPFS / File System",
      "unknown",
    ),
  };
}

export async function calibrate(session: LiveSession, values: Patch) {
  const { graph, output } = session;
  if (!graph || !calibrationKey(output) || session.recording !== "off") throw Error("DEVICE_BUSY");
  const valid = () =>
    session.graph === graph &&
    output === session.output &&
    (graph.context as AudioContext & { sinkId?: string }).sinkId === output;
  if (!valid()) throw Error("DEVICE_LOST");
  const sections = filters(values, session.rate);
  if (frequencies(session.rate).some((hz) => response(sections, hz, session.rate) + values["input.gainDb"]! > 1e-6))
    throw Error("OVERLOAD");
  await graph.calibrate(values);
  if (!valid()) {
    await session.monitor(-1);
    await graph.clearCalibration();
    throw Error("DEVICE_LOST");
  }
}

// 切换期间监听关闭。设备草稿仍保留在原作用域，回到该输出后需明确恢复。
export async function switchOutput(session: LiveSession, id: string, previous: Patch[]) {
  if (session.recording !== "off") throw Error("DEVICE_BUSY");
  await session.open();
  await session.monitor(-1);
  const graph = session.graph!;
  const ctx = graph.context as AudioContext & { setSinkId?(id: string): Promise<void>; sinkId?: string };
  if (!ctx.setSinkId) throw Error("UNSUPPORTED");
  if (session.output === id && ctx.sinkId === id) return;
  const flat = initialEq().current;
  const next = previous.map((p) => (sameEq(p, flat) ? p : { ...p, ...flat }));
  try {
    await ctx.setSinkId(id);
    if (ctx.sinkId !== id || session.graph !== graph) throw Error("DEVICE_LOST");
    await graph.clearCalibration();
    if (next.some((p, i) => p !== previous[i])) await graph.scene(next);
    return next;
  } catch (failure) {
    if (graph === session.graph) {
      try {
        if (ctx.sinkId !== session.output) await ctx.setSinkId(session.output);
        if (ctx.sinkId !== session.output) throw Error("DEVICE_LOST");
      } catch {
        await session.close();
        throw Error("DEVICE_LOST");
      }
    }
    throw failure;
  }
}
