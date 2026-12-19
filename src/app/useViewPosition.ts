import { inject, nextTick, ref, watch } from "vue";
import type { AppView } from "../ui/types";
import type { UiMode } from "./useUiPrefs";
import type { UsePipelineReturn } from "./pipeline-types";
export function useViewPosition(props: { view: AppView; mode: UiMode }) {
  const identity = inject<UsePipelineReturn["identity"] | null>("audioLensIdentity", null);
  const host = ref<HTMLElement | null>(null);
  const positions = new Map<string, number>();
  watch(
    [() => identity?.sessionId.value, () => props.view, () => props.mode],
    async ([file, page, mode], [prior, from, previous], onCleanup) => {
      const node = host.value;
      if (!node) return;
      let cancelled = false;
      let observer: ResizeObserver | undefined;
      let mounting: MutationObserver | undefined;
      const stop = () => {
        if (cancelled) return;
        cancelled = true;
        observer?.disconnect();
        observer = undefined;
        if (!mounting) return;
        mounting.disconnect();
        mounting = undefined;
        node.removeEventListener("wheel", stop);
        node.removeEventListener("pointerdown", stop);
        node.removeEventListener("keydown", stop);
      };
      onCleanup(stop);
      if (file !== prior) positions.clear();
      else positions.set(from + previous, node.scrollTop);
      const returning =
        (from === "verify" && page === "parameter") ||
        (from === "parameter" && page === "diagnosis") ||
        from === "workspace" ||
        page === from;
      const target = returning ? (positions.get(page + mode) ?? 0) : 0;
      await nextTick();
      if (cancelled) return;
      const active = document.activeElement;
      const panel = target > 0 ? node.querySelector(".parameter-panel[data-mounting]") : null;
      const restore = () => {
        observer?.disconnect();
        observer = undefined;
        if (cancelled || node !== host.value) return;
        node.scrollTop = target;
        // 从诊断页一键增强时保留弹窗焦点，也不能抢走用户刚刚选中的控件。
        if (page !== from && active === document.activeElement && !active?.closest('[aria-modal="true"]'))
          node.closest("main")?.querySelector<HTMLElement>(".console__context-title")?.focus({ preventScroll: true });
        if (target > 0 && typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            if (!cancelled && node === host.value) node.scrollTop = target;
            stop();
          });
        } else stop();
      };
      // 等浏览器完成本帧布局再恢复滚动，避免在点击事件内强制排版整个参数页。
      if (typeof ResizeObserver === "undefined") return restore();
      observer = new ResizeObserver(restore);
      // 深滚动返回时，等最后一批控件挂载再观察布局，避免滚动位置被临时高度截断。
      if (panel && typeof MutationObserver !== "undefined") {
        node.addEventListener("wheel", stop, { passive: true });
        node.addEventListener("pointerdown", stop);
        node.addEventListener("keydown", stop);
        mounting = new MutationObserver(() => {
          mounting?.disconnect();
          if (!cancelled && node === host.value) observer?.observe(node);
        });
        mounting.observe(panel, { attributes: true, attributeFilter: ["data-mounting"] });
      } else observer.observe(node);
    },
  );
  return host;
}
