// 实时调音助手的纯规则：不依赖 Vue、DOM、存储或网络，供离线助手与单元测试复用。
import { parseLiveNumeric, type LiveNumericParam } from "./liveProposals";

export type ToneDirection = 1 | -1;

export type NativeIntent =
  | { kind: "diagnose" }
  | { kind: "save"; name: string }
  | { kind: "undo" }
  | { kind: "redo" }
  | { kind: "keep" }
  | { kind: "restore" }
  | { kind: "audition"; index?: 1 | 2 }
  | { kind: "half" }
  | { kind: "more" }
  | { kind: "tone"; speech?: ToneDirection; width?: ToneDirection }
  | { kind: "numeric"; param: LiveNumericParam; mode: "relative" | "absolute"; value: number }
  | { kind: "comfort" }
  | { kind: "clarify"; text: string }
  | { kind: "forbidden"; text: string }
  | { kind: "unsupported" };

export interface AssistantSnapshotView {
  mode?: string;
  outputId?: string;
  inputId?: string | null;
  outputSuppressed?: boolean;
  micId?: string | null;
  emergency?: boolean;
  state?: string;
  params?: Record<string, number>;
  levels?: readonly (readonly number[])[] | null;
}

export interface NativeDiagnosisCheck {
  id: string;
  state: "ok" | "fault" | "unknown" | "inactive";
  text: string;
  next: string;
}

export interface NativeDiagnosis {
  checks: NativeDiagnosisCheck[];
  text: string;
  firstIssue: NativeDiagnosisCheck | null;
}

const appKeys = ["applicationLabel", "applicationName", "appName", "application", "targetApp", "app"];

/** 顶部对象标签：区分电脑声音、指定应用与设备，避免与工作室文件对象混淆。 */
export function liveTargetLabel(snapshot: AssistantSnapshotView | null | undefined, output = "") {
  const device = output.trim();
  const suffix = device ? ` · ${device}` : "";
  if (!snapshot) return `正在调 · 电脑声音${suffix}`;
  if (snapshot.mode === "loopback") {
    const record = snapshot as unknown as Record<string, unknown>;
    const app = appKeys
      .map((key) => record[key])
      .find((value): value is string => typeof value === "string" && value.trim().length > 0)
      ?.trim();
    const hasApplication =
      !!app || (typeof record.applicationId === "string" && record.applicationId.trim().length > 0);
    if (hasApplication) return `正在调 · 指定应用${app ? `「${app}」` : ""}${suffix}`;
    return `正在调 · 电脑声音${suffix}`;
  }
  if (snapshot.mode === "monitor" || snapshot.mode === "playback") return `正在调 · 设备${suffix}`;
  return `正在调 · 电脑声音${suffix}`;
}

/** 去掉口语标点、礼貌前缀与句尾语气词，保留中文语义。 */
export function cleanPhrase(text: string) {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/[\s,，。!！?？、;；:：]/g, "")
    .replace(/\.(?!\d)|(?<!\d)\./g, "")
    .replace(/^(请|帮我|麻烦|能不能|可以)+/, "")
    .replace(/[吧好吗呢啊]+$/, "");
}

const diagnosePattern =
  /^(?:怎么|为什么|为啥)?(?:调了|调完|开了|开完|刚调|听)?(?:没|没有)(?:区别|变化|效果|用|声音|声)$|^(?:怎么|为什么|为啥).*(?:没声音|没有声音|听不到声音|听不到|不出声|没声)$/;

const forbiddenPattern =
  /(开麦|打开麦克风|开麦克风|麦克风|话筒|监听|返听|录音|录制|录下来|接管设备|切换设备|换设备|改设备|输出设备|系统路由|改.*路由|路由|系统音量|主音量|解除.*静音|取消静音|关闭静音|关掉静音|静音开关|不要调|别调|不要改|别改|输入增益|调高增益)/;

const undoPattern =
  /^(撤销|撤回|撤消|退回|回退|取消|还原|退到|回到)(上一步|上次调整|上次改动|刚才那步|刚才一步|刚刚那步|刚才的调整|刚才的改动|刚才的修改|刚才那次调整|最后一次调整|这次调整|上一笔|一步|上一个操作|上次操作|上次|这一步)$|^(撤销|撤回|撤消|退回|回退|上一步)$/;

const redoPattern = /^(重做|再做一次|再应用一次|重来|恢复刚才)$/;
const keepPattern = /^(保留|保留当前|确认保留|确认)$/;
const restorePattern = /^(还原|还原刚才的试听|取消试听|放弃试听|恢复原来的|还原到之前|不要了|放弃|取消|算了)$/;
const auditionPattern = /^(试听|试听一下|听一下|听听|预览|试一下|试试)$/;

const halfPattern =
  /^(把|将)?(刚才的|上次的|这个|刚才)?(效果|力度|强度|调整|改动|增加|增强)?(再)?(减半|减一半|减少一半|减到一半|减掉一半|只留一半|留一半|轻一半|弱一半|小一半|降一半|砍半|再轻一半|再轻一点|再轻点|减弱一半)$/;

const morePattern =
  /^(继续(调整|加强|刚才的调整|加一点|上次的调整|调|增强)?|再来(一次|一点|一遍)?|再多(一点|点)?|再强一点|再加一点|再调一次|接着调|加大效果|再明显一点|更多一点)$/;

const saveOnlyPattern = /^(保存|另存|另存为|存起来|留起来|留着|保存一下)$/;
const savePattern =
  /^(?:把|将)?(?:这套|这个|当前|现在)?(?:声音|音效|调音|效果|参数)?(?:也挺好|挺好|不错|可以|满意|听着不错|很好)?(?:保存|另存|存|留)(?:成|为|作|着|住|起来|一下|下)?(.+)$/;

export function parsePresetName(text: string) {
  const input = cleanPhrase(text);
  const match = savePattern.exec(input);
  return match?.[1]?.replace(/^[《「“"']+|[》」”"']+$/g, "").trim();
}

/** 识别实时助手的一句中文指令。含义不清时先问，越权操作直接拒绝。 */
export function parseNativeIntent(text: string): NativeIntent {
  const input = cleanPhrase(text);
  if (!input) return { kind: "clarify", text: "请描述想调整的听感，例如“歌声靠前一点，低音别动”。" };
  if (diagnosePattern.test(input) || /没听出|听不出|为什么|为啥|什么原因|问原因/.test(input))
    return { kind: "diagnose" };
  if (forbiddenPattern.test(input))
    return { kind: "forbidden", text: "助手不能开麦、录音、接管设备、改系统路由或解除紧急静音，也不会调整系统音量。" };
  if (/(人声|歌声|对白|空间感|宽度)(别动|不变|保持原样|还是原样)/.test(input) && !/\d/.test(input))
    return { kind: "clarify", text: "已保留你指定的控制，请单独描述需要调整的频段。" };
  if (undoPattern.test(input)) return { kind: "undo" };
  if (redoPattern.test(input)) return { kind: "redo" };
  if (keepPattern.test(input)) return { kind: "keep" };
  if (restorePattern.test(input)) return { kind: "restore" };
  if (/^(都不喜欢|调前)$/.test(input)) return { kind: "restore" };
  const auditionChoice = /^试听(?:第)?([12一二])(?:套|版)?$/.exec(input);
  if (auditionChoice)
    return { kind: "audition", index: auditionChoice[1] === "2" || auditionChoice[1] === "二" ? 2 : 1 };
  if (auditionPattern.test(input)) return { kind: "audition" };
  if (halfPattern.test(input)) return { kind: "half" };
  if (morePattern.test(input)) return { kind: "more" };
  const numeric = parseLiveNumeric(input);
  if (numeric && "error" in numeric) return { kind: "clarify", text: numeric.error };
  if (numeric) return { kind: "numeric", ...numeric };
  if (saveOnlyPattern.test(input))
    return { kind: "clarify", text: "请告诉我保存名称和适用设备，例如“保存成晚上听歌”。" };
  const saveName = parsePresetName(text);
  if (saveName !== undefined && /保存|另存|存|留/.test(input)) {
    if (!saveName) return { kind: "clarify", text: "请告诉我保存名称，例如“保存成晚上听歌”。" };
    if (saveName.length > 48 || /[\r\n\t]/.test(saveName))
      return { kind: "clarify", text: "音效名称需为 1 至 48 个字符。" };
    return { kind: "save", name: saveName };
  }

  const hasSpeech = /(歌声|人声|对白|台词|说话声|讲话声)/.test(input);
  const speechPositive =
    /(靠前|前面|近一点|近些|清晰|清楚|突出|增强|加强|调亮|调高|大一点|大些|多一点|明显|提亮|提一点|往前|前一点|听不清|太小|太轻|太远)/.test(
      input,
    );
  const speechNegative =
    /(靠后|后面|远一点|远些|轻一点|轻些|弱一点|弱些|小一点|小些|少一点|少些|淡一点|降低|减弱|退一点|往后退|太突出|太亮|太靠前|太响)/.test(
      input,
    );
  const hasWidth = /(空间感|空间|声场|宽度|有点空|太空|空旷|发空|回声|环绕|立体声)/.test(input);
  const widthPositive =
    /(更宽|宽一点|宽些|宽点|宽阔|打开|展开|放开|拉开|大一点|大些|多一点|多些|增强|立体一点|更立体|更开阔)/.test(input);
  const widthNegative =
    /(收一点|收窄|收小|收紧|收|窄一点|窄些|窄点|小一点|小些|紧一点|紧些|轻一点|轻些|弱一点|淡一点|少一点|少些|压一点|降低|减弱|别太宽|别那么宽|不要太宽|太宽|有点空|太空|空旷|发空|别空)/.test(
      input,
    );

  if ((hasSpeech && speechPositive && speechNegative) || (hasWidth && widthPositive && widthNegative))
    return { kind: "clarify", text: "请明确想调得更强还是更弱，例如“歌声靠前一点”或“空间感收一点”。" };
  if (hasSpeech && !speechPositive && !speechNegative)
    return { kind: "clarify", text: "你希望歌声更靠前还是更靠后一点？" };
  if (hasWidth && !widthPositive && !widthNegative) return { kind: "clarify", text: "空间感想更宽还是收一点？" };
  if (hasSpeech || hasWidth) {
    const intent: Extract<NativeIntent, { kind: "tone" }> = { kind: "tone" };
    if (hasSpeech) intent.speech = speechPositive ? 1 : -1;
    if (hasWidth) intent.width = widthPositive ? 1 : -1;
    return intent;
  }
  if (/耐听|听着舒服|想听.*舒服|舒服一点|柔和一点|不那么刺耳|不刺耳/.test(input)) {
    return { kind: "comfort" };
  }
  return { kind: "unsupported" };
}

/** 判断音色参数是否都在原位，用于“没区别”的只读解释。 */
export function neutralTone(params: Record<string, number> = {}) {
  if (
    (params.speech ?? 0) !== 0 ||
    (params.bass ?? 0) !== 0 ||
    (params.treble ?? 0) !== 0 ||
    (params.width ?? 100) !== 100 ||
    (params.compOn ?? 0) !== 0 ||
    (params.noise ?? 0) !== 0 ||
    (params.essOn ?? 0) !== 0 ||
    (params.hpfOn ?? 0) !== 0 ||
    (params.auto ?? 0) !== 0
  )
    return false;
  return !Object.entries(params).some(([key, value]) => {
    if (key.startsWith("g10.") || key.startsWith("g31.")) return value !== 0;
    if (/^p\d+\./.test(key)) return key.endsWith(".on") ? value !== 0 : key.endsWith(".db") ? value !== 0 : false;
    return false;
  });
}

/** 只读诊断：查增强、静音、设备、信号与路径；未知如实说明，不修改任何参数或系统路由。 */
export function diagnoseNative(
  snapshot: AssistantSnapshotView | null | undefined,
  levels: readonly (readonly number[])[] | null | undefined,
  options: { muting?: boolean; output?: string } = {},
): NativeDiagnosis {
  const checks: NativeDiagnosisCheck[] = [];
  const add = (id: string, state: NativeDiagnosisCheck["state"], text: string, next: string) =>
    checks.push({ id, state, text, next });
  const finish = (): NativeDiagnosis => {
    const firstIssue =
      checks.find((check) => check.state === "fault") ?? checks.find((check) => check.state === "unknown") ?? null;
    const body = checks.map((check) => check.text).join("；");
    return {
      checks,
      text: `只读检查（未改动任何参数）：${body}。${firstIssue?.next ? `下一步：${firstIssue.next}。` : ""}助手不会自动改系统路由、解除紧急静音或盲目放大。`,
      firstIssue,
    };
  };
  const s = snapshot;
  if (!s) {
    add("connection", "unknown", "尚未连接电脑声音", "请先在本机手动启动电脑声音并选择输出设备");
    return finish();
  }
  const params = s.params ?? {};
  if (s.mode !== "loopback")
    add(
      "mode",
      "fault",
      s.mode === "monitor" ? "当前是麦克风监听，不是电脑声音回环" : "当前不是电脑声音回环",
      "请在 Live 界面手动选择电脑声音后复测",
    );
  if (options.muting || s.emergency)
    add("emergency", "fault", "紧急静音已开启", "确认输出安全后由本机手动解除，助手不会解除紧急静音");
  else if (params.mute) add("mute", "fault", "当前通道静音已开启", "请在调音台手动关闭静音后复测");
  else add("mute", "ok", "没有通道静音或紧急静音", "");
  if (s.state !== "running") add("state", "fault", `引擎未运行（${s.state ?? "未知"}）`, "请先在本机手动启动电脑声音");
  else add("state", "ok", "引擎正在运行", "");
  if (params.bypass)
    add("enhance", "fault", "当前是原声，增强已关闭（旁路），调节听不出区别", "请在调音台手动开启增强后再试听");
  else add("enhance", "ok", "增强已开启", "");
  if (s.outputSuppressed || !s.outputId)
    add("output", "fault", "处理结果没有送到输出设备（仅分析或输出被抑制）", "请在调音台手动选择可用的输出设备后复测");
  else add("output", "ok", `输出设备已设置${options.output ? `（${options.output}）` : ""}`, "");
  if (s.micId) add("mic", "unknown", "当前混入了麦克风，无法确认只是电脑声音", "请在调音台手动移除麦克风混入后复测");

  const rows = levels ?? s.levels;
  const validRows =
    Array.isArray(rows) &&
    rows.length === 3 &&
    rows.every(
      (row) => Array.isArray(row) && row.length === 4 && row.every((value) => Number.isFinite(value) && value >= 0),
    );
  if (!validRows) add("signal", "unknown", "无最新输入读数，信号未知", "请播放有声内容并等待最新读数后复测");
  else {
    const input = rows[0]!;
    const rmsLeft = input[0]!;
    const rmsRight = input[1]!;
    const peak = Math.max(input[2]!, input[3]!);
    if (rmsLeft === 0 && rmsRight === 0)
      add(
        "signal",
        "inactive",
        "输入为数字静音（可能是播放器暂停、系统音量或应用未路由到 AudioLens）",
        "请确认播放器正在播放、系统未静音，并核对应用实际输出",
      );
    else if (peak > 0)
      add("signal", "ok", `已检测到电脑输入信号（峰值 ${(20 * Math.log10(peak)).toFixed(1)} dBFS）`, "");
    else add("signal", "unknown", "输入读数无法判断信号", "请播放有声内容后复测");
    const output = rows[2]!;
    if (output[0] === 0 && output[1] === 0 && (rmsLeft > 0 || rmsRight > 0) && !params.mute && !s.emergency)
      add("program", "fault", "处理后主输出为数字零", "请核对推子、发送与静音状态后复测");
  }
  if (!params.bypass && neutralTone(params))
    add("tone", "unknown", "当前音色参数接近原位，听感差异可能很小", "可在调音台或让助手做一项调整后再对比");
  add(
    "path",
    "unknown",
    "系统路由、其他增强器及耳机实际出声未确认",
    "请在本机核对系统输出设备、音量和接线；助手不会自动改系统路由或盲目放大",
  );
  return finish();
}
