/**
 * 公开部署站点的网页体验版实时调音台元数据。
 *
 * 公开域名没有本机 Windows 原生宿主，改用浏览器本地 DSP 引擎处理 Melodic Dubstep 模拟系统音源；
 * 这里提供与界面一致的设备、能力与输入/输出端点标识，不发起任何本机请求。
 */
import { controls } from "../../core/live/parameters";
import type { Capabilities } from "./nativeProtocol";
import type { NativeDevice } from "./nativeSources";

/** 模拟系统音源端点标识（64 位十六进制，与协议端点格式一致）。 */
export const WEB_INPUT_ID = "e".repeat(64);
/** 浏览器默认输出端点标识。 */
export const WEB_OUTPUT_ID = "d".repeat(64);
/** 模拟系统音源显示名。 */
export const WEB_SOURCE_NAME = "Melodic Dubstep.mp3";

const probe = { supported: true, mix: { rate: 48000, channels: 2, float32: true, bits: 32 } };

/** 非本机回环地址（即公开部署站点）启用网页体验版。 */
export function webPreviewAvailable(): boolean {
  return typeof location !== "undefined" && !["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
}

/** 网页体验版设备：模拟系统音源输入与浏览器默认输出。 */
export function webPreviewDevices(): NativeDevice[] {
  return [
    { id: WEB_INPUT_ID, kind: "audioinput", label: "Melodic Dubstep · 模拟系统音源", roles: ["multimedia"], probe },
    { id: WEB_OUTPUT_ID, kind: "audiooutput", label: "浏览器默认输出", roles: ["multimedia", "console"], probe },
  ];
}

/** 网页体验版能力：浏览器引擎支持全部参数。 */
export function webPreviewCaps(): Capabilities {
  return Object.fromEntries(
    controls.map(({ id, min, max }) => [
      id,
      { supported: true, backend: "web", authorization: "granted", range: [min, max], reasonCode: null },
    ]),
  );
}
