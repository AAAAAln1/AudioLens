/**
 * 公开部署站点的本机版界面展示数据。
 *
 * 公开域名没有本机 Windows 原生宿主，这里用固定的演示设备、能力与快照渲染本机版调音台 UI；
 * 不发起任何本机请求，也不代表真实接管了系统声音。
 */
import { controls, defaults, type Patch } from "../../core/live/parameters";
import type { Capabilities, NativeSnapshot } from "./nativeProtocol";
import type { NativeDevice } from "./nativeSources";

const SPEAKER = "a".repeat(64);
const PHONES = "b".repeat(64);
const MIC = "c".repeat(64);

const probe = { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } };

/** 非本机回环地址（即公开部署站点）启用本机版界面展示。 */
export function showcaseAvailable(): boolean {
  return (
    typeof location !== "undefined" && !["127.0.0.1", "localhost", "[::1]"].includes(location.hostname)
  );
}

/** 演示设备：虚拟声卡入口、耳机输出、麦克风。 */
export function showcaseDevices(): NativeDevice[] {
  return [
    { id: SPEAKER, kind: "audiooutput", label: "VB-Audio Virtual Cable", roles: ["multimedia"], probe },
    { id: PHONES, kind: "audiooutput", label: "耳机", roles: ["console"], probe },
    { id: MIC, kind: "audioinput", label: "麦克风", roles: ["multimedia"], probe },
  ];
}

/** 演示能力：全部参数可用。 */
export function showcaseCaps(): Capabilities {
  return Object.fromEntries(
    controls.map(({ id, min, max }) => [
      id,
      { supported: true, backend: "native", authorization: "granted", range: [min, max], reasonCode: null },
    ]),
  );
}

/** 演示快照：电脑声音经虚拟声卡回环到耳机，十段均衡带少量示例增益。 */
export function showcaseSnapshot(): NativeSnapshot {
  const params: Patch = {
    ...defaults(),
    speech: 3.5,
    "g10.0": -1,
    "g10.1": -0.5,
    "g10.2": 0,
    "g10.3": -0.5,
    "g10.4": 0.8,
    "g10.5": 1.2,
    "g10.6": 1.5,
    "g10.7": 1.2,
    "g10.8": 0.6,
    "g10.9": 0,
  };
  return {
    sessionId: "showcase",
    epoch: 1,
    revision: 1,
    sequence: 1,
    frame: "4800",
    rate: 48000,
    state: "running",
    recording: "off",
    recordingVersion: 0,
    recordingInfo: null,
    recordFreeBytes: "20000000",
    canRecord: true,
    emergency: false,
    channelId: "main",
    mode: "loopback",
    inputId: SPEAKER,
    inputRate: 48000,
    inputChannels: 2,
    inputPeriodFrames: 480,
    outputId: PHONES,
    outputSuppressed: false,
    micId: null,
    micGainDb: 0,
    callbacks: 10,
    periodFrames: 480,
    bufferFrames: 960,
    takeover: true,
    params,
    levels: [
      [0.12, 0.18, 0.2, 0.35],
      [0.1, 0, 0.18, 0],
      [0, 0, 0, 0],
    ],
  };
}
