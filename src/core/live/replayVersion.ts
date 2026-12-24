import current from "../../../config/live-dsp.json";
import previous from "../../../config/live-legacy-dsp.json";
import type { Take } from "./segments";

/** 仅允许随包锁定的版本。录音工程不得指定自定义 WASM 位置。 */
export function replayVersion(take: Take) {
  if (take.version !== 2 || take.algorithm !== "audiolens-mixer-v2" || take.status !== "complete") return null;
  if (take.dspHash === current.sha256) return "current";
  if (take.dspHash === previous.sha256) return "legacy";
  return null;
}
