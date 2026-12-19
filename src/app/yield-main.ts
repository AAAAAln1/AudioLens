/**
 * 主线程让出控制权：把长任务切成多个短任务，避免阻塞交互。
 */

/**
 * 让出一次事件循环。
 *
 * 使用 `setTimeout(0)` 而非微任务，确保浏览器有机会执行渲染与输入处理。
 *
 * @returns 恢复执行的 Promise
 */
export function yieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
