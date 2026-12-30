import {
  createApprovalRequest,
  createApprovalToken,
  isApprovalActive,
  hashArgs,
  type AgentApprovalRequest,
} from "../agent-approval";
import { checked, dictionary, type Patch } from "../../core/live/parameters";
import { buildLiveProposal, deriveHalfTargets } from "../../core/live/liveProposals";
import type { LiveSession } from "./session";
import { inputSample } from "./autoSample";
import { createPreferenceStore } from "../../core/agent/vnext/preference-store";
import { resolvePreferences } from "../../core/agent/vnext/preference-resolve";

export function livePreferences(text: string) {
  const records = createPreferenceStore().list();
  return resolvePreferences({ mode: "live", ignoreAll: /忽略偏好|不用偏好|中性起点/.test(text) }, records);
}

const protectedPattern =
  /(低音炮|低音|低频|高音|高频|人声|歌声|空间感|宽度|其他|别的)(?:都|也)?(?:别动|不要动|别碰|不要碰|别改|不要改|保持不动|保持不变|不动)|(?:别动|不要动|别碰|不要碰|别改|不要改)(?:低音炮|低音|低频|高音|高频|人声|歌声|空间感|宽度)/g;

/** 从连续调整链回溯原始起点，确保“再轻一半”只减半累计增加量。 */
function adjustmentOrigin(session: LiveSession, previous: LiveSession["history"][number], key: string) {
  let value = previous.before[key] ?? previous.after[key]!;
  let cursor = value;
  for (let index = session.history.length - 2; index >= 0; index -= 1) {
    const entry = session.history[index]!;
    if (entry.index !== previous.index) break;
    if (entry.before[key] === undefined || entry.after[key] === undefined || entry.after[key] !== cursor) break;
    value = entry.before[key]!;
    cursor = value;
  }
  return value;
}

function widthDirection(input: string): 1 | -1 {
  if (/不要|取消|关闭|别(?!太宽|那么宽)/.test(input) && !/别太宽|别那么宽|不要太宽/.test(input))
    throw Error("请明确空间感是更宽还是收一点");
  const wide =
    /更宽|宽一点|宽些|宽点|宽阔|打开|展开|放开|拉开|大一点|大些|多一点|多些|增强|立体一点|更立体|更开阔/.test(input);
  const narrow =
    /收一点|收窄|收小|收紧|收|窄一点|窄些|窄点|小一点|小些|紧一点|紧些|轻一点|轻些|弱一点|淡一点|少一点|少些|压一点|降低|减弱|别太宽|别那么宽|不要太宽|太宽|有点空|太空|空旷|发空|别空/.test(
      input,
    );
  if (wide === narrow) throw Error("请明确空间感是更宽还是收一点");
  return wide ? 1 : -1;
}

export function propose(text: string, session: LiveSession): Patch {
  if (!session.current) throw Error("请先选择目标音源");
  const normalized = text
    .normalize("NFKC")
    .replace(/[\s,。!?、]/g, "")
    .replace(/^(请|帮我|麻烦|能不能)+/, "")
    .replace(/[吧好吗]+$/, "");
  // “低音别动”等保护性从句不算否定整条指令，也不改变对应节点。
  const input = normalized.replace(protectedPattern, "");
  const previous = session.history.at(-1);
  if (
    text.length > 250 ||
    /开麦|麦克风|话筒|监听|返听|录音|录制|路由|静音|设备|通道|系统|切换|增益|取消授权|不要调|别调|\d|db/i.test(input)
  )
    throw Error("请仅描述当前音源的一项音色调整");
  const more =
    /^(继续(调整|加强|刚才的调整|加一点|上次的调整|调|增强)?|再来(一次|一点|一遍)?|再多(一点|点)?|再强一点|再加一点|再调一次|接着调|加大效果)$/u.test(
      input,
    );
  const half =
    /^(把)?(刚才的|上次的|这个)?(效果|力度|强度|调整|改动|幅度)?(再轻一半|再轻一点|再轻点|减半|减弱|减弱一半|减小一半|减到一半|减少一半|只留一半|一半|调小一半|降一半|砍半|减一半|减掉一半|降低一半)$/u.test(
      input,
    );
  const undo =
    /^(撤销|撤回|撤消|退回|回退|取消|还原|退到|回到)(上一步|上次调整|上次改动|刚才那步|刚才一步|刚刚那步|刚才的调整|刚才的改动|刚才的修改|刚才那次调整|最后一次调整|这次调整|上一笔|一步|上一个操作|上次操作|上次|这一步)$|^(撤销|撤回|撤消|退回|回退|上一步)$/u.test(
      input,
    );
  if (half || more || undo) {
    if (!previous || previous.index !== session.selected) throw Error("当前通道没有上一次调整");
    if (Object.keys(previous.after).some((key) => !allow.has(key) || session.params[key] !== previous.after[key]))
      throw Error("上次调整已改变或超出权限，请用调音台撤销");
    if (undo) return checked(previous.before, session.rate);
    const result: Patch = {};
    for (const [id, to] of Object.entries(previous.after)) {
      const spec = dictionary.get(id)!;
      const origin = adjustmentOrigin(session, previous, id);
      if ((spec.max === 1 && spec.min === 0) || to === origin) continue;
      const delta = to - origin;
      if (!delta) continue;
      const raw = to + (more ? delta : -delta * 0.5);
      const target = Number(
        ((Math.round(Math.min(spec.max, Math.max(spec.min, raw)) / spec.step) * spec.step) as number).toFixed(3),
      );
      if (target === to) continue;
      result[id] = target;
    }
    if (!Object.keys(result).length) throw Error("上次调整没有可调幅度");
    return checked(result, session.rate);
  }
  if (
    /^(恢复|还原|回到|重置|切回|换回|返回|用|我要|听|播放)?(原声|原音|原始声音|原来的声音|干声|未经处理的声音)$|^(恢复|重置|关闭增强|旁路增强)$/.test(
      input,
    )
  )
    return { bypass: 1 };
  if (/背景音乐|音乐让|伴奏|配乐|闪避|bgm|背景乐|说话时.*音乐|音乐.*人声/i.test(input)) {
    if (/别|不要|取消|关闭|调高|大一点|人声让/.test(input)) throw Error("请明确闪避方向");
    if (session.selected !== 1 || !session.sources[0]) throw Error("请接入人声并选中音乐通道");
    if (!session.channel(0).side || session.params.side) throw Error("请仅在人声通道打开触发闪避");
    return { duck: 1, duckDepth: 12 };
  }
  if (/音乐|采访|共享|其他音源|另一路/.test(input)) throw Error("请先选择目标音源，再描述当前音源的调整");
  const sample = inputSample(session);
  const shift = (key: string, amount: number) => {
    const spec = dictionary.get(key)!;
    const current = session.params[key] ?? spec.default;
    const value = Math.min(spec.max, Math.max(spec.min, current + amount));
    return Number((Math.round(value / spec.step) * spec.step).toFixed(3));
  };
  // 仅以当前通道实测峰值收窄提升幅度，固定音色规则不冒充试音结果。
  const boost = (key: string, amount: number) => shift(key, sample && sample.peak > -6 ? amount / 2 : amount);
  const speechTopic = /歌声|人声|主唱|对白|台词|对话|说话声?|讲话声?|语音/.test(input);
  const brightTopic = /亮|明晰|通透|清澈|清脆|透亮|高频/.test(input);
  const speechOnly = speechTopic && !brightTopic;
  const spaceTopic = /空间感|声场|宽度|有点空|太空|空旷|发空|回声|环绕|立体声/.test(input);
  if (speechOnly || spaceTopic) {
    const patch: Patch = {};
    if (speechOnly) {
      const strongNegative = /太靠前|太响|太突出|太亮/.test(input);
      const positive =
        /(靠前|前面|近一点|近些|清晰|清楚|突出|增强|加强|放大|调亮|调高|大一点|大些|多一点|明显|提亮|往前|前一点|听不清|太小|太轻|太远|更清楚)/.test(
          input,
        );
      const negative =
        strongNegative ||
        /(靠后|后面|远一点|远些|轻一点|轻些|弱一点|弱些|小一点|小些|少一点|少些|淡一点|降低|减弱|退一点|往后退|太突出|太亮|太靠前|太响|更靠后)/.test(
          input,
        );
      if (!positive && !negative) throw Error("请明确歌声或人声是更靠前还是更靠后");
      if (positive && negative) throw Error("请明确歌声或人声是更靠前还是更靠后");
      const current = session.params.speech ?? 0;
      const target = shift("speech", positive ? (sample && sample.peak > -6 ? 2 : 4) : -4);
      if (target === current) throw Error("当前范围或步进内没有可用的调整");
      patch.speech = target;
    }
    if (spaceTopic) {
      const spec = dictionary.get("width")!;
      const direction = widthDirection(input);
      const current = session.params.width ?? 100;
      const target = Number(((Math.round((current + direction * 10) / spec.step) * spec.step) as number).toFixed(3));
      if (target === current) throw Error("当前范围或步进内没有可用的调整");
      patch.width = target;
    }
    return checked(patch, session.rate);
  }
  if (/不要(?!刺耳)|别(?!刺耳)|取消|撤销|关闭|太亮|对白太大|调暗|降低高频|减弱高频/.test(input))
    throw Error("请明确调整方向");
  if (/风扇|噪|空调|嗡嗡|杂音|电流声|风声/.test(input))
    return { noise: Math.min(18, session.params.noise! + 6), hpfOn: 1, hpf: 80 };
  if (/播音|电台|广播|主持|新闻腔|主播|解说腔/.test(input))
    return { bass: boost("bass", 2), speech: boost("speech", 2), compOn: 1, threshold: -22, ratio: 3 };
  if (/对白|电影|说话|台词|对话|人声太小|听不清人声/.test(input))
    return { speech: boost("speech", 4), compOn: 1, threshold: -24, ratio: 2.5 };
  if (/亮|明晰|通透|清澈|清脆|透亮|高频|清晰/.test(input))
    return { treble: boost("treble", 2), speech: boost("speech", 1), essOn: 1, ess: 6500 };
  throw Error("未识别调整目标，请描述音色、噪声、对白或闪避");
}
const allow = new Set([
  "speech",
  "bass",
  "treble",
  "width",
  "noise",
  "hpf",
  "hpfOn",
  "essOn",
  "ess",
  "compOn",
  "ratio",
  "threshold",
  "duck",
  "duckDepth",
  "bypass",
  "input.gainDb",
  "level",
]);
export function webProposals(text: string, session: LiveSession, origin?: Patch) {
  const raw = text.normalize("NFKC").replace(/\s/g, "");
  if (raw.length > 250 || /开麦|麦克风|录音|路由|静音|设备|通道|系统|增益|不要调|别调|不要提高|别提高/.test(raw))
    throw Error("APPROVAL_REQUIRED");
  const locks = raw.match(protectedPattern)?.join("") ?? "";
  const input = raw.replace(protectedPattern, "");
  const protectedKeys = Object.entries({
    speech: /人声|歌声/,
    bass: /低音|低频/,
    treble: /高音|高频/,
    width: /空间感|宽度/,
  })
    .filter(([, pattern]) => pattern.test(locks))
    .map(([key]) => key);
  const control = (key: string) => {
    const spec = dictionary.get(key);
    return spec && allow.has(key)
      ? { ...spec, label: spec.name, current: session.params[key]!, editable: !protectedKeys.includes(key) }
      : null;
  };
  const half = /^(再轻一半|减半|减轻一半|再减一半)[,。!?]*$/.test(input);
  const preferences = livePreferences(input);
  const plan = buildLiveProposal({ text: input, control, preferences });
  let patches: readonly Patch[];
  if (half && origin) patches = [deriveHalfTargets({ current: session.params, origin, control, protectedKeys }).patch];
  else if (plan.kind !== "none" && !/亮一点但不刺耳|亮一些别刺耳/.test(input))
    patches = plan.candidates.map((c) => c.patch);
  else if (plan.kind === "none" && plan.message) throw Error(plan.message);
  else patches = [propose(text, session)];
  for (const patch of patches) {
    if (
      !Object.keys(patch).length ||
      Object.keys(patch).some((key) => protectedKeys.includes(key) || ["bypass", "level", "input.gainDb"].includes(key))
    )
      throw Error("APPROVAL_REQUIRED");
  }
  const labels =
    patches.length === 2 &&
    !/技术细节|详细参数/.test(input) &&
    (preferences.interactions.blindLabels === "on" || preferences.interactions.detail === "concise")
      ? plan.candidates.map((item) => item.label)
      : undefined;
  return { patches, origin: half ? origin : undefined, labels, message: patches.length === 2 ? plan.message : "" };
}

const origins = {
  suggestion: "已批准的本地建议",
  automatic: "本地规则 · 自动调节",
  undo: "本地规则 · 撤销自动调节",
} as const;
export class LiveApproval {
  private current: AgentApprovalRequest | null = null;
  private unsubscribe: (() => void) | null = null;
  preview(session: LiveSession, patch: Patch, now = Date.now(), mode: keyof typeof origins = "suggestion") {
    this.cancel();
    const snap = session.getSnapshot();
    const target = session.current;
    const values = Object.freeze(checked({ ...patch }, session.rate));
    if (mode !== "suggestion") {
      const keys = Object.keys(values),
        id = keys[0]!;
      if (
        (mode !== "automatic" && mode !== "undo") ||
        keys.length !== 1 ||
        (id !== "input.gainDb" && id !== "level") ||
        Math.abs(values[id]! - snap.params[id]!) > 1.000001
      )
        throw Error("APPROVAL_REQUIRED");
    }
    if (!target || snap.emergency || Object.keys(values).some((id) => !allow.has(id))) throw Error("APPROVAL_REQUIRED");
    if (
      values.duck &&
      (session.selected !== 1 || !session.sources[0] || !session.channel(0).side || session.params.side)
    )
      throw Error("APPROVAL_REQUIRED");
    const args = Object.freeze({
      patch: values,
      channel: session.selected,
      epoch: snap.epoch,
      revision: snap.revision,
      session: snap.sessionId,
      source: origins[mode],
    });
    const sample = inputSample(session);
    const evidence = sample ? `输入帧 ${sample.frame} · 峰值 ${sample.peak.toFixed(1)} dBFS` : "无最新输入测量";
    const summary =
      `本地规则 · 通道 ${args.channel + 1} · ${evidence} · ` +
      Object.entries(values)
        .map(([id, v]) => `${dictionary.get(id)!.name} ${snap.params[id]} → ${v} ${dictionary.get(id)!.unit}`)
        .join(" · ");
    this.current = Object.freeze(createApprovalRequest("live.adjust", args, summary, now, createApprovalToken()));
    this.unsubscribe = session.subscribe((s) => {
      if (
        session.current !== target ||
        session.selected !== args.channel ||
        s.emergency ||
        s.epoch !== args.epoch ||
        s.revision !== args.revision
      )
        this.cancel();
    });
    return this.current;
  }
  cancel() {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.current = null;
  }
  async execute(session: LiveSession, request: AgentApprovalRequest, now = Date.now(), temporaryId?: string) {
    const current = this.current;
    this.cancel();
    const s = session.getSnapshot();
    if (
      !current ||
      !session.current ||
      s.emergency ||
      request.tool !== current.tool ||
      now >= current.expiresAt ||
      now < Date.parse(current.requestedAt) ||
      request.token !== current.token ||
      !isApprovalActive(current, now) ||
      current.argsHash !== hashArgs(request.args)
    )
      throw Error("APPROVAL_REQUIRED");
    if (
      current.args.session !== s.sessionId ||
      current.args.channel !== session.selected ||
      current.args.epoch !== s.epoch ||
      current.args.revision !== s.revision
    )
      throw Error("REVISION_CONFLICT");
    if (temporaryId) {
      if (s.params.mute || s.params.bypass || s.recording !== "off" || s.state !== "running")
        throw Error("APPROVAL_REQUIRED");
      return session.applyWithId(current.args.patch as Patch, temporaryId, current.args.source as string, false);
    }
    return session.apply(current.args.patch as Patch, current.args.source as string);
  }
}
export function diagnose(s: LiveSession, now = performance.now()) {
  const observedAt = new Date().toISOString(),
    rows: { state: string; observedAt: string; reasonCode: string; evidence: string; nextAction: string }[] = [];
  const add = (state: string, reasonCode: string, evidence: string, nextAction: string) =>
    rows.push({ state, observedAt, reasonCode, evidence, nextAction });
  const source = s.current;
  if (!source) add("inactive", "MISSING_SOURCE", "当前通道未接入音源", "选择本地文件、演示或授权输入");
  else if (source.media?.paused) add("fault", "PAUSED", "播放器已暂停", "继续播放");
  else if (source.stream && !source.stream.getAudioTracks().some((t) => t.readyState === "live"))
    add("fault", "DEVICE_LOST", "音轨已结束", "重新选择输入");
  else add("ok", "SOURCE", "页面音源已接入", "查看输入电平");
  const fresh = s.reading && now - s.lastRead < 500 && s.reading.selected === s.selected;
  for (const [i, label] of ["输入", "处理后", "节目"].entries()) {
    const row = fresh ? s.reading?.meters[i] : null;
    if (!row) add("unknown", "NO_DATA", label + "无最新测量", "启动音源后复测");
    else if (row.channels.every((c) => c.signal === "silence"))
      add("fault", "SILENCE", label + "为数字零", "检查上游电平与发送");
    else add("ok", "SIGNAL", label + "有有效样本", "继续检查下游");
  }
  if (s.params.mute || s.emergency)
    add("fault", "MUTED", s.emergency ? "紧急静音已开启" : "当前通道已静音", "核对音量后在本机手动解除");
  if (s.listening < 0) add("inactive", "MONITOR_OFF", "监听关闭", "佩戴耳机后开启监听");
  if (s.graph?.context.state === "suspended") add("fault", "SUSPENDED", "浏览器暂停音频", "点击播放恢复");
  add("unknown", "OS_UNOBSERVABLE", "系统路径、其他增强器及实际可听状态未确认", "检查系统输出、音量和设备接线");
  return rows;
}
