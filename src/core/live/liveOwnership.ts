/**
 * Live 试调归属标记（控制器层，首次 edit 之前写入）：
 *
 * 标记某个目标当前存在由助手发起的临时试听值；`nativeTuning` 的同步快照观察者
 * 在收到回执前即可看到标记并跳过 `.confirmed` 持久化，避免临时值落进正式记忆。
 */
const temporary = new Set<string>();

/** 目标键：输出/通道/模式（不含设备显示名）。 */
export function liveTargetKey(snapshot: {
  readonly outputId?: string | null;
  readonly channelId?: string | null;
  readonly mode?: string | null;
  readonly sessionId?: string | null;
}): string {
  return JSON.stringify([snapshot.sessionId, snapshot.outputId, snapshot.channelId, snapshot.mode]);
}

/** 标记临时试听归属。 */
export function markLiveTemporary(key: string): void {
  temporary.add(key);
}

/** 清除临时试听归属（保留、还原或会话重置后）。 */
export function clearLiveTemporary(key: string): void {
  temporary.delete(key);
}

/** 是否处于临时试听归属中。 */
export function isLiveTemporary(key: string): boolean {
  return temporary.has(key);
}

/** 清空全部分布（测试隔离/会话重置）。 */
export function resetLiveTemporary(): void {
  temporary.clear();
}
