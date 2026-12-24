import { LiveApproval } from "./assistant";
import { inputSample } from "./autoSample";
import type { LiveSession } from "./session";
import { dictionary } from "../../core/live/parameters";

export interface AutoScope {
  channel: number;
  parameter: "input.gainDb" | "level";
  limit: number;
  seconds: number;
}

function check(s: LiveSession, scope: AutoScope) {
  const { channel, parameter, limit, seconds } = scope;
  if (
    !s.current ||
    s.selected !== channel ||
    !Number.isInteger(channel) ||
    channel < 0 ||
    channel > 3 ||
    s.state !== "running" ||
    s.emergency ||
    s.params.mute ||
    s.params.auto ||
    s.params.bypass
  )
    throw Error("请选择当前有声通道，检查静音、旁路与音量均衡");
  if (parameter !== "input.gainDb" && parameter !== "level") throw Error("参数未授权");
  if (
    !Number.isInteger(limit * 10) ||
    typeof limit !== "number" ||
    limit < 0.1 ||
    limit > 6 ||
    !Number.isInteger(seconds) ||
    seconds < 1 ||
    seconds > 300
  )
    throw Error("上限或有效期无效");
}

export function previewAuto(s: LiveSession, scope: AutoScope, spent = 0) {
  check(s, scope);
  const sample = inputSample(s);
  if (!sample || sample.rms < -65) throw Error("无当前通道的有效输入采样");
  if (sample.clipped) throw Error("输入削波，请先降低物理增益");
  const key = scope.parameter,
    spec = dictionary.get(key)!;
  const before = s.params[key]!;
  // 输入测点位于增益之前。推子仅按原始电平估计，禁止把静音段补到目标响度。
  const gain = s.params["input.gainDb"]! + (key === "level" ? before : 0);
  const gap = Math.min(-20 - sample.rms, -6 - sample.peak) - gain;
  const remaining = Math.round(scope.limit * 10) - Math.round(spent * 10);
  if (!Number.isFinite(remaining) || spent < 0 || remaining <= 0) throw Error("已达累计上限");
  const step = Math.sign(gap) * Math.min(10, remaining, Math.floor(Math.abs(gap) * 10));
  const after = +(before + step / 10).toFixed(1);
  if (!Number.isFinite(after) || after < spec.min || after > spec.max) throw Error("超出参数范围");
  return { ...sample, before, after, key, channel: scope.channel };
}

interface Grant extends AutoScope {
  epoch: number;
  revision: number;
  session: string;
  target: LiveSession["current"];
  output: string;
  expires: number;
  spent: number;
  frame: number;
}

export interface AutoRecord {
  channel: number;
  key: AutoScope["parameter"];
  before: number;
  after: number;
  source: string;
  frame: string;
  evidence: string;
}

/** 授权只保留在组件实例内。每个采样决策仍须单独绑定并消费一次审批。 */
export class AutoAdjuster {
  private grant: Grant | null = null;
  private approval = new LiveApproval();
  private timer?: ReturnType<typeof setTimeout>;
  private unsubscribe: (() => void) | null = null;
  private pending = false;
  private last: { record: AutoRecord; epoch: number; revision: number; target: LiveSession["current"] } | null = null;
  records: AutoRecord[] = [];
  message = "仅预览";
  constructor(
    private readonly s: LiveSession,
    private readonly update: () => void = () => {},
  ) {}

  get active() {
    this.validate();
    return !!this.grant;
  }
  get spent() {
    return this.grant?.spent ?? 0;
  }
  get busy() {
    return this.pending;
  }
  get canUndo() {
    const last = this.last,
      s = this.s;
    if (!last || this.pending || s.emergency || s.selected !== last.record.channel || s.current !== last.target)
      return false;
    const snap = s.getSnapshot();
    return (
      snap.epoch === last.epoch && snap.revision === last.revision && s.params[last.record.key] === last.record.after
    );
  }

  authorize(scope: AutoScope, consent: boolean) {
    this.revoke();
    if (consent !== true || this.pending) throw Error("请明确勾选授权");
    const s = this.s,
      sample = previewAuto(s, scope),
      snap = s.getSnapshot();
    this.grant = {
      ...scope,
      epoch: snap.epoch,
      revision: snap.revision,
      session: snap.sessionId,
      output: s.output,
      target: s.current,
      expires: Date.now() + scope.seconds * 1000,
      frame: sample.frame,
      spent: 0,
    };
    this.unsubscribe = s.subscribe(() => this.validate());
    this.timer = setTimeout(() => this.revoke("授权已过期"), scope.seconds * 1000);
    this.message = "已授权，等待下一次采样";
    this.update();
  }

  revoke(reason = "授权已撤销") {
    clearTimeout(this.timer);
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.approval.cancel();
    this.grant = null;
    this.message = reason;
    this.update();
  }

  private validate() {
    const g = this.grant,
      s = this.s;
    if (!g) return;
    const snap = s.getSnapshot();
    if (Date.now() >= g.expires) return this.revoke("授权已过期");
    // applyTransaction 在历史入栈前通知一次。写入期间只允许待核对的下一版本。
    if (
      snap.sessionId !== g.session ||
      s.selected !== g.channel ||
      s.current !== g.target ||
      s.output !== g.output ||
      snap.epoch !== g.epoch ||
      snap.emergency ||
      snap.state !== "running" ||
      (snap.revision !== g.revision && !(this.pending && snap.revision === g.revision + 1))
    )
      this.revoke("通道、设备或参数变化，授权已失效");
  }

  async tick() {
    this.validate();
    const g = this.grant,
      s = this.s;
    if (!g || this.pending) return;
    try {
      const p = previewAuto(s, g, g.spent);
      if (p.frame <= g.frame) return;
      g.frame = p.frame;
      if (p.before === p.after) {
        this.message = "当前无需调整";
        this.update();
        return;
      }
      const amount = Math.abs(Math.round(p.after * 10) - Math.round(p.before * 10));
      if (amount > 10 || Math.round(g.spent * 10) + amount > Math.round(g.limit * 10)) throw Error("拒绝越限调整");
      const request = this.approval.preview(s, { [g.parameter]: p.after }, Date.now(), "automatic");
      this.validate();
      if (this.grant !== g) return;
      this.pending = true;
      const receipt = await this.approval.execute(s, request);
      if (
        receipt.status !== "applied" ||
        receipt.epoch !== g.epoch ||
        receipt.revision !== g.revision + 1 ||
        receipt.effectiveValues[p.key] !== p.after
      )
        throw Error("应用回执不一致");
      const record = {
        channel: g.channel,
        key: p.key,
        before: p.before,
        after: p.after,
        source: request.args.source as string,
        frame: receipt.appliedFrame,
        evidence: `输入帧 ${p.frame} · RMS ${p.rms.toFixed(1)} / 峰值 ${p.peak.toFixed(1)} dBFS`,
      };
      this.records = [record, ...this.records.slice(0, 31)];
      this.last = { record, target: g.target, epoch: g.epoch, revision: receipt.revision };
      if (g !== this.grant) return;
      g.revision = receipt.revision;
      g.spent = +(g.spent + amount / 10).toFixed(1);
      this.message = `已用 ${g.spent} / ${g.limit} dB`;
      if (g.spent >= g.limit) this.revoke(`已达累计上限 ${g.limit} dB，停止自动调节`);
    } catch (error) {
      this.revoke((error as Error).message);
    } finally {
      this.pending = false;
      this.validate();
      this.update();
    }
  }

  async undo() {
    this.revoke();
    if (!this.canUndo || !this.last) throw Error("调整已失效，请检查通道与历史");
    const { record } = this.last;
    this.pending = true;
    try {
      const request = this.approval.preview(this.s, { [record.key]: record.before }, Date.now(), "undo");
      const receipt = await this.approval.execute(this.s, request);
      this.last = null;
      this.records = [
        {
          ...record,
          before: record.after,
          after: record.before,
          source: request.args.source as string,
          evidence: `撤销帧 ${record.frame}`,
          frame: receipt.appliedFrame,
        },
        ...this.records.slice(0, 31),
      ];
      this.message = "已撤销，自动调节已停止";
    } finally {
      this.pending = false;
      this.update();
    }
  }
}
