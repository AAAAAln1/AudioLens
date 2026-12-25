import { shallowRef } from "vue";
import { shortDeviceId } from "../../core/live/diagnosticsAdapters";
import type { AssistantPort, NativeAssistantOptions } from "./nativeAssistant";
import { saveSoundAs, validatePresetName } from "./nativePresetSave";
import type { NativeSnapshot } from "./nativeProtocol";

type SaveProposal = {
  name: string;
  outputId: string;
  channelId: string;
  sessionId: string;
  epoch: number;
  revision: number;
  device: string;
};

function sameSaveTarget(a: SaveProposal, b: NativeSnapshot) {
  return (
    a.outputId === b.outputId &&
    a.channelId === b.channelId &&
    a.sessionId === b.sessionId &&
    a.epoch === b.epoch &&
    a.revision === b.revision
  );
}

export function assistantSave(
  { snapshot, muting, stopping }: AssistantPort,
  options: NativeAssistantOptions,
  say: (text: string) => void,
) {
  const pendingSave = shallowRef<SaveProposal>();
  function storage() {
    const selected = options.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
    if (!selected) throw Error("本地音效库不可用，未保存。");
    return selected;
  }
  function deviceName(s = snapshot.value) {
    const supplied = options.output?.().trim();
    if (supplied) return supplied;
    return s?.outputId ? `设备 ${shortDeviceId(s.outputId)}` : "当前输出设备";
  }
  function expireSave(current: NativeSnapshot | undefined) {
    const saving = pendingSave.value;
    if (
      saving &&
      (!current || !sameSaveTarget(saving, current) || current.emergency || muting.value || stopping.value)
    ) {
      pendingSave.value = undefined;
      return true;
    }
    return false;
  }
  function proposeSave(name: string) {
    const s = snapshot.value;
    if (!s || !s.outputId) {
      say("当前没有可用的输出设备，无法另存。");
      return;
    }
    const device = deviceName(s);
    try {
      const checked = validatePresetName(storage(), s, name);
      pendingSave.value = {
        name: checked.name,
        outputId: s.outputId,
        channelId: s.channelId,
        sessionId: s.sessionId,
        epoch: s.epoch,
        revision: s.revision,
        device,
      };
      say(`将另存为「${checked.name}」 · 适用设备：${device}。确认后保存，不覆盖内置版或同名副本。`);
    } catch (error) {
      pendingSave.value = undefined;
      say(
        error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "本地音效库不可用，未保存。",
      );
    }
  }
  function confirmSave() {
    const proposal = pendingSave.value;
    const s = snapshot.value;
    if (!proposal) return;
    pendingSave.value = undefined;
    if (!s || !sameSaveTarget(proposal, s) || s.emergency || muting.value || stopping.value) {
      say("当前声音或设备已变化，另存建议已失效，请重新确认。");
      return;
    }
    try {
      const saved = saveSoundAs(storage(), s, proposal.name);
      say(`已另存为「${saved.name}」 · 适用设备：${proposal.device}。未覆盖内置版或已有音效。`);
    } catch (error) {
      say(
        error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "本地音效库不可用，未保存。",
      );
    }
  }
  function cancelSave() {
    if (!pendingSave.value) return;
    pendingSave.value = undefined;
    say("已取消另存。");
  }
  return { pendingSave, deviceName, expireSave, proposeSave, confirmSave, cancelSave };
}
