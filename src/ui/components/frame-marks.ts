/**
 * 首帧性能标记：同一组件挂载周期内每个名称只记录一次，供 e2e 读取真实时延。
 */
const marked = new Set<string>();

/**
 * 记录一次性能标记。
 *
 * @param name 标记名
 */
export function markOnce(name: string): void {
  if (marked.has(name)) {
    return;
  }
  marked.add(name);
  if (typeof performance !== "undefined" && typeof performance.mark === "function") {
    performance.mark(name);
  }
}

/**
 * 释放标记，使组件重新挂载时可以再次记录首帧时延。
 *
 * @param name 标记名
 */
export function releaseMark(name: string): void {
  marked.delete(name);
}

/**
 * 批量释放标记。
 *
 * @param names 标记名列表
 */
export function releaseMarks(names: readonly string[]): void {
  for (const name of names) {
    marked.delete(name);
  }
}
