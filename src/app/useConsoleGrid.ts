import { computed, onMounted, onBeforeUnmount, provide, ref, watch, nextTick, type Ref } from "vue";
import { LAYOUT_LIMITS, type ResolvedLayout, type PanelLayout } from "./layout";
import type { AppView } from "../ui/types";
export function useConsoleGrid(
  resolved: Ref<ResolvedLayout>,
  layout: Ref<PanelLayout>,
  width: Ref<number>,
  view: Ref<AppView>,
  audio: Ref<boolean>,
  mobile: Ref<boolean>,
  mode: Ref<"simple" | "pro">,
  finish?: Ref<boolean>,
) {
  const left = ref(false),
    body = ref<HTMLElement | null>(null),
    gutter = ref(0),
    height = ref(720),
    expanded = ref(false);
  const studio = ref(false);
  const landing = computed(() => view.value === "import" && !audio.value && !studio.value);
  const diagnosisHost = ref<HTMLElement | null>(null);
  const stageTop = computed(
    () => view.value === "diagnosis" && audio.value && resolved.value.wide && height.value >= 620,
  );
  // 首页进入的简单模式先聚焦试听。仅本次会话收起助手，不覆盖用户保存的工作台布局。
  const fullDesk = ref(false);
  const focused = computed(() => stageTop.value && mode.value === "simple" && !fullDesk.value);
  const reviewFocus = computed(
    () =>
      view.value === "verify" &&
      audio.value &&
      resolved.value.wide &&
      mode.value === "simple" &&
      (!fullDesk.value || (!!finish?.value && resolved.value.rightCollapsed)),
  );
  const hideAssistant = computed(() => focused.value || reviewFocus.value);
  provide("focusedDiagnosis", focused);
  provide("focusedReview", reviewFocus);
  const playerVisible = ref(false);
  const toolsOpen = ref(false);
  // 仅在视频试听时临时收起文件栏，保留用户原先的宽度和折叠设置。
  const showRail = ref(false);
  const foldReview = computed(
    () => !!finish?.value && reviewFocus.value && !toolsOpen.value && !showRail.value && !resolved.value.leftCollapsed,
  );
  provide("reviewPlayerVisible", playerVisible);
  // 只移动一份诊断摘要，窄屏与矮窗口回到原先的滚动区域。
  provide(
    "diagnosisHost",
    computed(() => (stageTop.value ? diagnosisHost.value : null)),
  );
  // 首次导入或离开空工作台后，复位演示仍回到首页。
  watch([view, audio], ([active, loaded]) => {
    if (active === "import" && !loaded && !studio.value) fullDesk.value = false;
    if (active !== "import" || loaded) studio.value = false;
  });
  const displayHeight = computed(() => {
    const saved = layout.value.displayHeight;
    if (!reviewFocus.value || saved !== LAYOUT_LIMITS.display.default) return saved;
    return Math.max(saved, Math.min(480, Math.round(height.value * 0.42)));
  });
  const style = computed(() => {
    const r = resolved.value;
    const l = r.wide ? (r.leftCollapsed || foldReview.value ? 18 : r.leftWidth + 6) : 0,
      right = r.wide && !hideAssistant.value ? (r.rightCollapsed ? 18 : r.rightWidth + 6) : 0;
    const min = width.value >= 1280 ? 864 : 572,
      span = !stageTop.value && audio.value && r.wide && width.value - right - 24 - gutter.value < min;
    const plot = r.wide
      ? Math.min(
          displayHeight.value,
          Math.max(130, height.value - (stageTop.value ? 520 : reviewFocus.value ? 450 : 410)),
        )
      : expanded.value
        ? Math.min(300, height.value * 0.35)
        : 116;
    return {
      "--left": l + "px",
      "--right": right + "px",
      "--task-right": span ? "0px" : right + "px",
      "--plot": plot + "px",
      "--mobile-plot": plot + "px",
      "--display-offset": `${layout.value.displayHeight - LAYOUT_LIMITS.display.default}px`,
      "--screen": height.value + "px",
      "--rail-row": audio.value && !reviewFocus.value ? "1" : "1 / 3",
      "--notes-row": span ? "1" : "1 / 3",
      "--upper": audio.value
        ? "calc(var(--context) + var(--toolstrip-h) + var(--plot) + var(--separator))"
        : "var(--context)",
    };
  });
  let ro: ResizeObserver | undefined,
    frame = 0;
  function resize() {
    height.value = window.visualViewport?.height ?? window.innerHeight;
    const el = body.value?.querySelector<HTMLElement>(".console__view");
    if (el) gutter.value = el.offsetWidth - el.clientWidth;
  }
  function request() {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        resize();
      });
  }
  onMounted(() => {
    resize();
    window.visualViewport?.addEventListener("resize", request);
    window.addEventListener("resize", request);
    if (typeof ResizeObserver !== "undefined" && body.value) {
      ro = new ResizeObserver(request);
      ro.observe(body.value.querySelector(".console__view") ?? body.value);
    }
  });
  onBeforeUnmount(() => {
    ro?.disconnect();
    window.visualViewport?.removeEventListener("resize", request);
    window.removeEventListener("resize", request);
    if (frame) cancelAnimationFrame(frame);
  });
  watch(
    () => resolved.value.wide,
    () => {
      mobile.value = false;
      left.value = false;
    },
  );
  watch(view, () => {
    showRail.value = false;
    left.value = false;
    toolsOpen.value = false;
    const center = body.value?.querySelector<HTMLElement>(".console__center");
    if (center) center.scrollTop = 0;
    request();
  });
  let restore: HTMLElement | null = null;
  watch([mobile, left], async ([agent, rail]) => {
    if (!agent && !rail) {
      await nextTick();
      restore?.focus({ preventScroll: true });
      restore = null;
      return;
    }
    restore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await nextTick();
    body.value
      ?.querySelector<HTMLElement>(agent ? ".agent-zone__header button" : ".console__left button")
      ?.focus({ preventScroll: true });
  });
  function closeDrawer() {
    mobile.value = false;
    left.value = false;
  }
  function trap(event: KeyboardEvent) {
    if (!mobile.value && !left.value) return;
    if (document.querySelector("[aria-modal=true]:not(.console__right):not(.console__left)")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      closeDrawer();
      return;
    }
    if (event.key !== "Tab") return;
    const root = body.value?.querySelector(mobile.value ? ".console__right" : ".console__left");
    if (!root) return;
    const list = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not(:disabled),input:not(:disabled):not([type=file]),textarea:not(:disabled),[tabindex="0"]',
      ),
    ).filter((e) => e.offsetWidth && e.tabIndex >= 0);
    const first = list[0],
      last = list[list.length - 1];
    if ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  }
  onMounted(() => window.addEventListener("keydown", trap, true));
  onBeforeUnmount(() => window.removeEventListener("keydown", trap, true));
  function switchScreen() {
    studio.value = landing.value;
    fullDesk.value = studio.value;
    view.value = "import";
    closeDrawer();
    void nextTick(() => body.value?.querySelector<HTMLElement>(".stage-key--select, .drop-zone__choose")?.focus());
  }
  return {
    style,
    body,
    left,
    closeDrawer,
    expanded,
    studio,
    landing,
    stageTop,
    diagnosisHost,
    switchScreen,
    focused,
    reviewFocus,
    foldReview,
    showRail,
    displayHeight,
    playerVisible,
    toolsOpen,
    hideAssistant,
    fullDesk,
  };
}
