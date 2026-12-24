import type { NativeDevice, NativeRoute } from "./nativeSources";

export const roles = ["multimedia", "console", "communications"] as const;
type Defaults = Record<(typeof roles)[number], string>;
export type PlaybackPlan = { original: Defaults; source: string; destination: string };
const key = "audiolens.live.playback.v1";

export function inventory(devices: NativeDevice[]) {
  const outputs = devices.filter((device) => device.kind === "audiooutput");
  const usable = outputs.filter((d) => d.probe?.supported && !d.reasonCode && !d.probe.currentError);
  // 名称只用来筛选待确认的候选。连接和恢复始终按用户核对过的端点 ID。
  // VB-CABLE 播放入口在不同系统上可能带或不带 "(VB-Audio ...)" 后缀，其他虚拟设备不会命中。
  const cableLabel = /^CABLE Input(\s*\([^)]*VB-Audio[^)]*\))?$/i;
  const detected = outputs.filter((d) => cableLabel.test((d.label ?? "").trim()));
  const cables = detected.filter((d) => usable.includes(d));
  const destinations = usable.filter((d) => d.label && !/virtual|cable|fxsound|voicemeeter|虚拟/i.test(d.label));
  const current = {} as Defaults;
  for (const role of roles) {
    const matches = outputs.filter((d) => d.roles.includes(role));
    current[role] = matches.length === 1 ? matches[0]!.id : "";
  }
  return { outputs, detected, cables, destinations, current };
}

export function inspectPlayback(devices: NativeDevice[], plan: PlaybackPlan) {
  const { cables, destinations, current } = inventory(devices);
  const restored = roles.every((role) => current[role] === plan.original[role]);
  const assigned = roles.filter((role) => current[role] === plan.source);
  const changed = roles.filter(
    (role) => current[role] && current[role] !== plan.original[role] && !assigned.includes(role),
  );
  let reason = "";
  if (roles.some((r) => !current[r])) reason = "暂时无法核对 Windows 默认设备，请刷新。";
  else if (!destinations.some((d) => d.id === plan.destination))
    reason = "所选耳机或音箱不可用，请重连。不会自动改用其他设备。";
  else if (!cables.some((d) => d.id === plan.source)) reason = "原来的虚拟播放入口不可用，请检查组件或恢复系统播放。";
  else if (changed.length) reason = "Windows 的播放选择已改变。保留你的新选择，请重新核对。";
  else if (current.communications !== plan.original.communications) reason = "通话输出也发生了变化，请先恢复通话设备。";
  else if (current.multimedia !== plan.source || current.console !== plan.source)
    reason = "普通播放还没有全部接入，请检查默认播放设备。";
  const route: NativeRoute | undefined = reason
    ? undefined
    : {
        kind: "loopback",
        inputId: plan.source,
        outputId: plan.destination,
        micId: null,
        micGainDb: 0,
      };
  return { restored, changed, assigned, reason, route };
}

export function readPlayback(): PlaybackPlan | undefined {
  try {
    const p = JSON.parse(localStorage.getItem(key) ?? "null");
    const valid = (id: unknown) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
    if (
      valid(p?.source) &&
      valid(p?.destination) &&
      p.source !== p.destination &&
      roles.every((r) => valid(p.original?.[r]) && p.original[r] !== p.source)
    )
      return p;
  } catch {
    /* 存储不可用时不得自动推断上一次的声音去向。 */
  }
  return undefined;
}

export function savePlayback(plan?: PlaybackPlan) {
  try {
    if (plan) localStorage.setItem(key, JSON.stringify(plan));
    else localStorage.removeItem(key);
    return JSON.stringify(readPlayback()) === JSON.stringify(plan);
  } catch {
    return false;
  }
}
