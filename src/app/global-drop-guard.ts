/**
 * 全局拖拽守卫：阻止浏览器把拖入的文件当作导航目标打开。
 *
 * 浏览器默认行为会在 drop 未被 preventDefault 时直接打开文件（音频/视频会新开窗口播放）。
 * 该守卫只阻止默认行为，不阻止事件冒泡，因此各处的 drop 处理逻辑不受影响。
 */

/** 拖拽数据是否包含文件。 */
function hasFiles(event: DragEvent): boolean {
  const transfer = event.dataTransfer;
  if (!transfer) {
    return false;
  }
  if (transfer.types && Array.prototype.indexOf.call(transfer.types, "Files") >= 0) {
    return true;
  }
  return transfer.files.length > 0;
}

/**
 * 安装全局拖拽守卫。
 *
 * @returns 卸载函数
 */
export function installGlobalDropGuard(): () => void {
  if (typeof window === "undefined") {
    return () => undefined;
  }

  /**
   * 阻止浏览器默认的“打开文件”行为。
   *
   * @param event 拖拽事件
   */
  const block = (event: DragEvent): void => {
    if (hasFiles(event)) {
      event.preventDefault();
    }
  };

  window.addEventListener("dragover", block);
  window.addEventListener("drop", block);

  return () => {
    window.removeEventListener("dragover", block);
    window.removeEventListener("drop", block);
  };
}
