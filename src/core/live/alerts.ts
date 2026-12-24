export const alerts = [
  "输入过载，降低物理增益",
  "无有效声，检查选定音源",
  "设备掉线，重新选择并确认",
  "底噪升高，重新试音",
  "人声过小，靠近麦克风",
  "处理链削波，减少增益",
  "音频中断，检查媒体和队列",
];
const seconds = [0, 10, 0, 3, 5, 0, 0];
export const recovery = [
  "输入无削波",
  "输入 ≥ −65 dBFS",
  "重新确认设备且读流正常",
  "底噪回落",
  "人声恢复正常",
  "保护前无削波",
  "帧序连续",
];

export interface Alarm {
  id: number;
  frame: string;
  end: string | null;
  message: string;
  evidence: string;
  notify?: boolean;
  recovered?: string;
  channel?: number;
  sequence?: number;
}

export class Watcher {
  history: Alarm[] = [];
  active = new Map<number, Alarm>();
  private since = new Map<number, number>();
  private clear = new Map<number, number>();
  private notified = new Map<number, number>();
  private changed = new Set<Alarm>();
  channel = -1;
  constructor(readonly rate: number) {}

  drainChanges() {
    const changes = [...this.changed];
    this.changed.clear();
    return changes;
  }

  window(start: number, end: number, level: number, speech: boolean, noise: number | null) {
    const evidence = `${level.toFixed(2)} dBFS`;
    const voice = speech && (noise === null || level > noise + 6);
    this.update(1, level < -65, start, evidence, false, end);
    if (noise !== null)
      this.update(3, !speech && level >= noise + 6, start, `${evidence}，参考 ${noise.toFixed(2)} dBFS`, false, end);
    else this.interrupt([3], start);
    this.update(4, voice && level < -35, start, evidence, false, end);
  }

  // 未观测区间不能算入触发或恢复时长。
  interrupt(ids: number[], frame: number, detached = false) {
    for (const id of ids) {
      this.since.delete(id);
      this.clear.delete(id);
      const alarm = this.active.get(id);
      if (alarm?.end === null) {
        alarm.end = String(frame);
        this.changed.add(alarm);
      }
      if (detached) this.active.delete(id);
    }
  }

  // 使用半开区间 [frame, until)，兼容旧的单时间点调用。
  update(id: number, observed: boolean, frame: number, evidence: string, confirmed = false, until = frame) {
    const alarm = this.active.get(id);
    if (observed) {
      this.clear.delete(id);
      if (!this.since.has(id)) this.since.set(id, frame);
      const start = this.since.get(id)!;
      if (alarm?.end === null || (!alarm && until - start < seconds[id]! * this.rate)) return;
      const key = this.channel * 10 + id;
      const notify = until - (this.notified.get(key) ?? -Infinity) >= 10 * this.rate;
      if (notify) this.notified.set(key, until);
      const item = {
        id,
        frame: String(start),
        end: null,
        message: alerts[id]!,
        evidence,
        notify,
        channel: this.channel,
        sequence: this.history.length,
      };
      this.active.set(id, item);
      this.history.push(item);
      return;
    }
    this.since.delete(id);
    if (!alarm) return;
    if (id === 2 && !confirmed) {
      this.clear.delete(id);
      return;
    }
    if (alarm.end === null) {
      alarm.end = String(frame);
      this.changed.add(alarm);
    }
    if (!this.clear.has(id)) this.clear.set(id, frame);
    const recovered = this.clear.get(id)! + 2 * this.rate;
    if (until >= recovered) {
      alarm.recovered = String(recovered);
      this.changed.add(alarm);
      this.active.delete(id);
      this.clear.delete(id);
    }
  }
}

/** 两个声道独立累计连续峰值。仅将合并后的异常段和干净段交给状态机。 */
export class ClipDetector {
  private left = 0;
  private right = 0;
  private clipping = false;
  private pending = 0;
  constructor(private readonly id: 0 | 5) {}

  push(w: Watcher, frame: number, l: Float32Array, r: Float32Array) {
    const evidence = `${this.id === 0 ? "原始输入" : "保护前"}连续 3 帧 ≥ 0.999`;
    let from = frame - this.pending;
    for (let i = 0; i < l.length; i++) {
      this.left = Math.abs(l[i]!) >= 0.999 ? this.left + 1 : 0;
      this.right = Math.abs(r[i]!) >= 0.999 ? this.right + 1 : 0;
      const hit = Math.max(this.left, this.right) >= 3;
      if (hit === this.clipping) continue;
      const at = frame + i - (hit ? 2 : 0);
      if (at > from) w.update(this.id, this.clipping, from, evidence, false, at);
      from = at;
      this.clipping = hit;
    }
    // 未达到三帧的尾部可能是下一次削波的开头，不能提前解除警报。
    this.pending = this.clipping ? 0 : Math.max(this.left, this.right);
    const until = frame + l.length - this.pending;
    if (until > from) w.update(this.id, this.clipping, from, evidence, false, until);
  }
}
