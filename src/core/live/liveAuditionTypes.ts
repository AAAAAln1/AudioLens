/**
 * Live 试听状态机类型与常量。
 */
/** 设备快照最小视图（由宿主适配）。 */
export interface LiveDeviceSnapshot {
  /** 目标锁标识（设备/通道/模式/输入/输出/采样率等稳定字段组合）。 */
  readonly targetKey: string;
  readonly epoch: number;
  readonly revision: number;
  readonly params: Readonly<Record<string, number>>;
  /** 急停、静音、旁路、不可写等阻断状态。 */
  readonly blocked?: boolean;
}

/** 回执最小视图。 */
export interface LiveReceiptLike {
  readonly requestId: string;
  readonly status: string;
  readonly epoch: number;
  readonly revision: number;
  readonly effectiveValues: Readonly<Record<string, number>>;
}

/** 写入端口。 */
export interface LiveAuditionPort {
  snapshot(): LiveDeviceSnapshot | null;
  /** 发送一次临时写入，返回请求 ID；返回 null 表示未发送。 */
  write(patch: Record<string, number>): string | null;
  now(): number;
  setTimeout(callback: () => void, ms: number): number;
  clearTimeout(handle: number): void;
}

/** 候选（相对同一基线 B 的完整目标值）。 */
export interface LiveAuditionCandidate {
  readonly id: string;
  readonly label?: string;
  /** 触碰键到目标值的映射（相对基线 B）。 */
  readonly patch: Readonly<Record<string, number>>;
}

/** 试听阶段。 */
export type LiveAuditionPhase = "idle" | "waiting" | "preview" | "kept" | "restored" | "invalid" | "unknown";

/** 在途写入。 */
export interface LiveAuditionFlight {
  readonly requestId: string;
  readonly action: "audition" | "restore";
  readonly candidateId: string | null;
  readonly sent: Readonly<Record<string, number>>;
  readonly priorRevision: number;
  readonly expectedRevision: number;
}

/** 对外状态快照。 */
export interface LiveAuditionState {
  readonly phase: LiveAuditionPhase;
  readonly candidates: readonly LiveAuditionCandidate[];
  readonly baseParams: Readonly<Record<string, number>>;
  readonly touchedKeys: readonly string[];
  readonly liveValues: Readonly<Record<string, number>>;
  readonly activeId: string | null;
  readonly pendingSwitchId: string | null;
  readonly flight: LiveAuditionFlight | null;
  readonly warning: boolean;
  readonly expiresAt: number | null;
  readonly ownedKeys: readonly string[];
  readonly message: string;
  readonly keptRecord: LiveKeptRecord | null;
}

/** 保留记录（历史与正式设置）。 */
export interface LiveKeptRecord {
  readonly candidateId: string;
  readonly before: Readonly<Record<string, number>>;
  readonly after: Readonly<Record<string, number>>;
  readonly origin: Readonly<Record<string, number>>;
  readonly keys: readonly string[];
  readonly at: number;
}

export interface LiveAuditionOptions {
  readonly port: LiveAuditionPort;
  readonly candidates: readonly LiveAuditionCandidate[];
  readonly protectedKeys?: readonly string[];
  /** “再轻一半”等沿用的原点值；缺省为基线 B。 */
  readonly origin?: Readonly<Record<string, number>>;
  readonly timeoutMs?: number;
  readonly warningMs?: number;
  readonly onState?: (state: LiveAuditionState) => void;
  readonly onKeep?: (record: LiveKeptRecord) => void;
  readonly onRestore?: (ok: boolean, message: string) => void;
  readonly onInvalidate?: (reason: string, pending: boolean) => void;
}

export const LIVE_PREVIEW_TIMEOUT_MS = 60000;
export const LIVE_PREVIEW_WARNING_MS = 50000;
