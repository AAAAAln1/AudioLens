import { provide, shallowRef } from "vue";
import { monitorKey, type Monitor } from "../monitor";
import type { useWorkbenchSession } from "../useWorkbenchSession";
import { liveText } from "../../ui/i18n/catalog/live";

/** 保留原 Studio 实例与导入确认，只在新会话真正接收本次文件时切回。 */
export function studioHandoff(workbench: ReturnType<typeof useWorkbenchSession>) {
  const { pipeline, state, decoding, displayError, handleFile } = workbench;
  const monitor = shallowRef<Monitor | null>(null);
  provide(monitorKey, monitor);
  async function importLiveFile(file: File) {
    const before = pipeline.identity.sessionId.value;
    const replacing = state.value.audioInfo || decoding.value;
    await handleFile(file);
    // 取消替换不会创建新会话，旧会话的错误也不属于本次导入。
    if (replacing && pipeline.identity.sessionId.value === before) return false;
    if (displayError.value) throw Error(displayError.value.message);
    if (!state.value.audioInfo || state.value.fileName !== file.name) throw Error(liveText.studioUnavailable);
    return true;
  }
  return { pause: () => monitor.value?.controller.pause(), handleFile, importLiveFile };
}
