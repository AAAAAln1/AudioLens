import { liveText as l } from "../i18n/catalog/live";
import { t } from "../i18n/zh-CN";

/** 切换模式前需要确认的原因。 */
export interface ModeGuardReasons {
  recording: boolean;
  task: boolean;
}

/** 切换前记录的媒体播放位置；只用于恢复位置，不用于自动播放。 */
export interface MediaTimeline {
  readonly element: HTMLMediaElement;
  readonly time: number;
}

/**
 * 记录当前模式内的媒体位置并暂停，避免两个模式同时出声。
 *
 * @param root 当前模式根节点
 * @returns 可恢复的时间线
 */
export function pauseTimeline(root: ParentNode | null | undefined): MediaTimeline[] {
  if (!root) return [];
  const timeline: MediaTimeline[] = [];
  for (const element of root.querySelectorAll<HTMLMediaElement>("video, audio")) {
    const time = Number.isFinite(element.currentTime) ? element.currentTime : 0;
    timeline.push({ element, time });
    try {
      element.pause();
    } catch {
      // 已释放的媒体元素没有可暂停的资源。
    }
  }
  return timeline;
}

/**
 * 合并尚未恢复的旧时间线；快速往返时保留首次离开前的位置。
 *
 * @param previous 尚未恢复的时间线
 * @param current 本次暂停采集到的时间线
 * @returns 合并后的时间线
 */
export function mergeTimeline(previous: readonly MediaTimeline[], current: readonly MediaTimeline[]): MediaTimeline[] {
  if (!previous.length) return [...current];
  const saved = new Map(previous.map((entry) => [entry.element, entry.time]));
  return current.map((entry) => {
    const time = saved.get(entry.element);
    return time === undefined ? entry : { element: entry.element, time };
  });
}

/**
 * 恢复媒体位置但不自动播放。
 *
 * @param timeline 切换前记录的时间线
 */
export function restoreTimeline(timeline: readonly MediaTimeline[] | null | undefined): void {
  if (!timeline) return;
  for (const { element, time } of timeline) {
    if (!element.isConnected || !Number.isFinite(time)) continue;
    const duration = element.duration;
    const target =
      Number.isFinite(duration) && duration > 0 ? Math.min(Math.max(time, 0), duration) : Math.max(time, 0);
    if (Math.abs(element.currentTime - target) <= 0.01) continue;
    try {
      element.currentTime = target;
    } catch {
      // 元数据尚未就绪时保留原位置，且不触发播放。
    }
  }
}

/**
 * 判断 Live / Native 是否处于录制、收尾或可恢复状态。
 *
 * @param root Live 或 Native 根节点
 * @returns 是否存在活动录制
 */
export function detectRecording(root: ParentNode | null | undefined): boolean {
  if (!root) return false;
  const record = root.querySelector<HTMLElement>('[data-testid="live-record"]');
  if (record && (record.classList.contains("lv-danger") || record.textContent?.includes(l.end))) return true;
  if (root.querySelector('[data-testid="record-time"], .lv-top strong[role="status"]')) return true;
  const nativeStop = root.querySelector<HTMLButtonElement>('[data-testid="native-stopRecording"]');
  return !!nativeStop && !nativeStop.disabled;
}

/**
 * 判断 Live 是否存在尚未另存的调整（图示均衡草稿或应用记录非空）。
 *
 * @param root Live 根节点
 * @returns 是否存在未保存任务
 */
export function detectLiveTask(root: ParentNode | null | undefined): boolean {
  if (!root) return false;
  for (const status of root.querySelectorAll<HTMLElement>('[role="status"]')) {
    const text = status.textContent ?? "";
    if (text.includes("未保存") || text.includes("另一份草稿")) return true;
  }
  const prefix = `${l.history} ·`;
  for (const summary of root.querySelectorAll<HTMLElement>("summary")) {
    const text = summary.textContent?.trim() ?? "";
    if (!text.startsWith(prefix)) continue;
    const count = Number(text.slice(prefix.length).trim());
    if (Number.isFinite(count) && count > 0) return true;
  }
  return false;
}

/**
 * 读取 Studio 当前文件名（不读取文件内容）。
 *
 * @param root Studio 根节点
 * @returns 已载入文件名，未载入为空串
 */
export function studioFileTitle(root: ParentNode | null | undefined): string {
  const label = root?.querySelector<HTMLElement>(".console__menu-file");
  if (!label) return "";
  const title = label.getAttribute("title")?.trim();
  if (title) return title;
  const text = label.textContent?.trim() ?? "";
  return text && text !== t("workbench.noFile") ? text : "";
}

/**
 * 判断 Studio 是否存在活动任务：未保存的编辑、待确认助手改动或尚未导出的已载入文件。
 *
 * @param root Studio 根节点
 * @param savedTitle 刚从 Live 交接进入 Studio 的文件名
 * @returns 是否存在需要确认的任务
 */
export function detectStudioTask(root: ParentNode | null | undefined, savedTitle = ""): boolean {
  if (!root) return false;
  const studio = root.querySelector<HTMLElement>(".console");
  if (!studio || studio.classList.contains("console--landing")) return false;
  const undo = studio.querySelector<HTMLButtonElement>('[data-testid="undo-button"]');
  const redo = studio.querySelector<HTMLButtonElement>('[data-testid="redo-button"]');
  if ((undo && !undo.disabled) || (redo && !redo.disabled)) return true;
  if (studio.querySelector('[data-testid="agent-patch-bar"]')) return true;
  const title = studioFileTitle(studio);
  const loaded = studio.classList.contains("console--audio") || studio.classList.contains("console--video") || !!title;
  if (!loaded) return false;
  return title ? title !== savedTitle : true;
}

/**
 * 汇总 Live / Native 的切换守卫原因。
 *
 * @param root Live 或 Native 根节点
 * @returns 录制与未保存任务状态
 */
export function inspectLiveGuard(root: ParentNode | null | undefined): ModeGuardReasons {
  return { recording: detectRecording(root), task: detectLiveTask(root) };
}

/**
 * 等待条件成立，支持中止与超时。
 *
 * @param predicate 条件
 * @param signal 中止信号
 * @param timeoutMs 超时毫秒
 * @returns 是否在超时前成立
 */
export function waitFor(predicate: () => boolean, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
  if (predicate()) return Promise.resolve(true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    function onAbort() {
      finish(false);
    }
    function finish(value: boolean) {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }
    const timer = setInterval(() => {
      if (predicate()) finish(true);
    }, 30);
    const timeout = setTimeout(() => finish(false), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 通过已有界面动作结束并保存录制，等待校验回到非录制状态。
 *
 * @param root Live 或 Native 根节点
 * @param signal 中止信号
 * @param timeoutMs 等待停止完成的上限
 * @returns 是否已结束录制并保存
 */
export async function stopRecording(root: ParentNode, signal: AbortSignal, timeoutMs = 12000): Promise<boolean> {
  if (!detectRecording(root)) return true;
  const nativeStop = root.querySelector<HTMLButtonElement>('[data-testid="native-stopRecording"]');
  if (nativeStop) {
    if (nativeStop.disabled) {
      const ready = await waitFor(() => !detectRecording(root) || !nativeStop.disabled, signal, timeoutMs);
      if (!ready) return false;
      if (!detectRecording(root)) return true;
    }
    if (nativeStop.disabled || !nativeStop.isConnected) return false;
    nativeStop.click();
    return waitFor(() => !detectRecording(root), signal, timeoutMs);
  }
  const status = root.querySelector<HTMLElement>(".lv-top strong")?.textContent ?? "";
  if (status.includes(l.recoverable) || status.includes("不完整")) return false;
  let button = root.querySelector<HTMLButtonElement>('[data-testid="live-record"]');
  if (!button) return false;
  if (button.disabled) {
    const ready = await waitFor(
      () => {
        const current = root.querySelector<HTMLButtonElement>('[data-testid="live-record"]');
        return !detectRecording(root) || (!!current && !current.disabled);
      },
      signal,
      timeoutMs,
    );
    if (!ready) return false;
    if (!detectRecording(root)) return true;
    button = root.querySelector<HTMLButtonElement>('[data-testid="live-record"]');
    if (!button || button.disabled) return false;
  }
  button.click();
  return waitFor(() => !detectRecording(root), signal, timeoutMs);
}
