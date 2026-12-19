import type { InjectionKey, ShallowRef } from "vue";
import type { VisualizationApi } from "./useVisualization";
export type Monitor = Pick<
  VisualizationApi,
  | "transport"
  | "state"
  | "totalSamples"
  | "play"
  | "seek"
  | "switchTrack"
  | "controller"
  | "visualError"
  | "originalPeaks"
>;
export const monitorKey: InjectionKey<ShallowRef<Monitor | null>> = Symbol("monitor");

// 流式 URL 一直保留到最后一个播放器断开。
const uses = new Map<string, number>();
const retired = new Set<string>();
export function retire(url: string) {
  if (uses.has(url)) retired.add(url);
  else if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}
export function retain(urls: { original: string; processed: string | null } | null) {
  const links = [urls?.original, urls?.processed].filter((v): v is string => !!v);
  for (const url of links) uses.set(url, (uses.get(url) ?? 0) + 1);
  return () => {
    for (const url of links) {
      const n = (uses.get(url) ?? 1) - 1;
      if (n) uses.set(url, n);
      else {
        uses.delete(url);
        if (retired.delete(url)) retire(url);
      }
    }
  };
}
