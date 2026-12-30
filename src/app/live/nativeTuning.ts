import { ref, watch } from "vue";
import { bookKey, matches, sound } from "../../core/live/nativePresetBook";
import { checked, type Patch } from "../../core/live/parameters";
import { isLiveTemporary, liveTargetKey } from "../../core/live/liveOwnership";
import type { nativeClient } from "./nativeClient";
import type { NativeSnapshot } from "./nativeProtocol";

// 沿用音效库的版本和设备边界。仅保存通道控制与音色，不保存路由、紧急静音、发送或录音状态。
export function tuningKey(outputId: string, channelId: string) {
  return `${bookKey(outputId, channelId)}.confirmed`;
}
function tone(params: Patch, rate: number) {
  const { bypass, level, pan, mute } = params;
  return checked({ ...sound(params), bypass: bypass!, level: level!, pan: pan!, mute: mute! }, rate);
}
function same(a: Patch, b: Patch) {
  return a.bypass === b.bypass && a.level === b.level && a.pan === b.pan && a.mute === b.mute && matches(a, b);
}
function eligible(s: NativeSnapshot) {
  return (
    s.mode === "loopback" &&
    s.micId === null &&
    s.outputSuppressed === false &&
    !s.emergency &&
    s.recording === "off" &&
    (s.state === "running" || s.state === "ready")
  );
}

export function useNativeTuning(client: ReturnType<typeof nativeClient>) {
  const warning = ref("");
  const restored = ref(0);
  let target: Patch | undefined;
  let opening = false;
  watch(
    client.snapshot,
    (next, before) => {
      if (!next || !before || next.sessionId !== before.sessionId) {
        target = undefined;
        warning.value = "";
        opening = true;
      } else if (
        next.epoch !== before.epoch ||
        next.outputId !== before.outputId ||
        next.channelId !== before.channelId
      ) {
        // 运行中重建音频图或切换输出不等于重新授权，不向新图下发旧事务。
        target = undefined;
        warning.value = "";
        opening = false;
        return;
      }
      if (!next) return;
      if (opening && !next.emergency && (next.state === "preparing" || next.state === "idle")) return;
      const restore = opening;
      opening = false;
      if (
        !eligible(next) ||
        client.status.value !== "authorized" ||
        client.stopping.value ||
        client.muting.value ||
        client.recordPending.value
      ) {
        target = undefined;
        return;
      }
      if (isLiveTemporary(liveTargetKey(next))) return;
      if (restore) {
        if (!client.editable.value) return;
        try {
          const raw = localStorage.getItem(tuningKey(next.outputId, next.channelId));
          if (raw === null) return;
          const saved = JSON.parse(raw);
          const values = tone(saved, next.rate);
          if (Object.keys(saved).length !== Object.keys(values).length) throw Error();
          // 新会话已静音时，旧记录不得解除当前静音。
          if (next.params.mute === 1) values.mute = 1;
          if (same(next.params, values)) return;
          const changes = Object.entries(values).filter(([id, value]) => next.params[id] !== value);
          // edit 同步锁定事务并按本次能力、采样率和修订校验，失败由会话错误栏报告。
          void client.edit(Object.fromEntries(changes));
          if (client.pending.value) target = values;
        } catch {
          warning.value = "无法读取上次调音，或参数与当前设备不兼容。已保留当前设置。";
        }
        return;
      }
      if (!before || next.revision <= before.revision) return;
      if (target) {
        // 重新建立音效库基线，避免将恢复回执当作对默认音效的手调。
        restored.value++;
        if (!same(next.params, target)) warning.value = "上次调音未完整恢复，请核对当前参数。";
        target = undefined;
        return;
      }
      if (same(next.params, before.params)) return;
      if (!flushConfirmed()) warning.value = "本次调音已生效，但无法保存到本机，下次可能无法恢复。";
    },
    { flush: "sync" },
  );
  watch(client.pending, (id) => {
    // 失败后下一次手动调音不能被当作恢复回执。轮询先于回执时等待同轮快照更新。
    if (!id) target = undefined;
  });

  /**
   * 保留当前时显式刷写一次已确认快照；存储失败不声称保存成功。
   *
   * @returns 是否写入本机记忆成功
   */
  function flushConfirmed(): boolean {
    const s = client.snapshot.value;
    if (
      !s ||
      !eligible(s) ||
      isLiveTemporary(liveTargetKey(s)) ||
      client.status.value !== "authorized" ||
      client.muting.value ||
      client.stopping.value ||
      client.recordPending.value
    )
      return false;
    try {
      const key = tuningKey(s.outputId, s.channelId);
      const raw = JSON.stringify(tone(s.params, s.rate));
      if (localStorage.getItem(key) !== raw) localStorage.setItem(key, raw);
      warning.value = "";
      return true;
    } catch {
      warning.value = "声音已保留，但本机记忆失败；可再次点击“保留当前”重试保存。";
      return false;
    }
  }
  return { warning, restored, flushConfirmed };
}
