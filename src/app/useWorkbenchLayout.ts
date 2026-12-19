/**
 * 工作台布局用例：左右栏宽度、折叠、播放器/输入区高度、持久化与视口解析。
 *
 * 布局只影响界面尺寸，不得触发音频、处理或 Agent 状态重置。
 */
import { computed, ref, type ComputedRef, type Ref } from "vue";
import {
  LAYOUT_LIMITS,
  createDefaultLayout,
  loadLayout,
  normalizeLayout,
  resolveLayout,
  saveLayout,
  type PanelLayout,
  type ResolvedLayout,
} from "./layout";

/** 布局用例返回值。 */
export interface WorkbenchLayoutApi {
  /** 布局状态。 */
  readonly layout: Ref<PanelLayout>;
  /** 视口宽度。 */
  readonly viewportWidth: Ref<number>;
  /** 生效布局。 */
  readonly resolved: ComputedRef<ResolvedLayout>;
  /** 更新左栏宽度。 */
  setLeftWidth(width: number): void;
  /** 更新右栏宽度。 */
  setRightWidth(width: number): void;
  /** 更新传输条高度。 */
  setPlayerHeight(height: number): void;
  /** 更新显示坞高度。 */
  setDisplayHeight(height: number): void;
  /** 更新 Agent 输入区高度。 */
  setAgentInputHeight(height: number): void;
  /** 持久化布局。 */
  commitLayout(): void;
  /** 折叠左栏。 */
  collapseLeft(): void;
  /** 展开左栏。 */
  expandLeft(): void;
  /** 折叠右栏。 */
  collapseRight(): void;
  /** 展开右栏。 */
  expandRight(): void;
  /** 恢复默认布局。 */
  restoreLayout(): void;
  /** 左栏恢复默认宽度并持久化。 */
  resetLeftWidth(): void;
  /** 右栏恢复默认宽度并持久化。 */
  resetRightWidth(): void;
  /** 显示坞恢复默认高度并持久化。 */
  resetDisplayHeight(): void;
  /** 视口尺寸变化。 */
  onResize(): void;
}

/**
 * 创建布局用例。
 *
 * @returns 布局状态与动作
 */
export function useWorkbenchLayout(): WorkbenchLayoutApi {
  const layout = ref<PanelLayout>(loadLayout());
  const viewportWidth = ref<number>(typeof window === "undefined" ? 1280 : window.innerWidth);
  const resolved = computed(() => resolveLayout(layout.value, viewportWidth.value));

  const setLeftWidth = (width: number): void => {
    layout.value = normalizeLayout({ ...layout.value, leftWidth: width });
  };

  const setRightWidth = (width: number): void => {
    layout.value = normalizeLayout({ ...layout.value, rightWidth: width });
  };

  const setPlayerHeight = (height: number): void => {
    layout.value = normalizeLayout({ ...layout.value, playerHeight: height });
  };

  const setDisplayHeight = (height: number): void => {
    layout.value = normalizeLayout({ ...layout.value, displayHeight: height });
  };

  const setAgentInputHeight = (height: number): void => {
    layout.value = normalizeLayout({ ...layout.value, agentInputHeight: height });
  };

  const commitLayout = (): void => {
    layout.value = saveLayout(layout.value);
  };

  const collapseLeft = (): void => {
    layout.value = saveLayout({ ...layout.value, leftCollapsed: true });
  };

  const expandLeft = (): void => {
    layout.value = saveLayout({ ...layout.value, leftCollapsed: false });
  };

  const collapseRight = (): void => {
    layout.value = saveLayout({ ...layout.value, rightCollapsed: true });
  };

  const expandRight = (): void => {
    layout.value = saveLayout({ ...layout.value, rightCollapsed: false });
  };

  const restoreLayout = (): void => {
    layout.value = saveLayout(createDefaultLayout());
  };

  const resetLeftWidth = (): void => {
    setLeftWidth(LAYOUT_LIMITS.left.default);
    commitLayout();
  };

  const resetRightWidth = (): void => {
    setRightWidth(LAYOUT_LIMITS.right.default);
    commitLayout();
  };

  const resetDisplayHeight = (): void => {
    setDisplayHeight(LAYOUT_LIMITS.display.default);
    commitLayout();
  };

  const onResize = (): void => {
    if (typeof window !== "undefined") {
      viewportWidth.value = window.innerWidth;
    }
  };

  return {
    layout,
    viewportWidth,
    resolved,
    setLeftWidth,
    setRightWidth,
    setPlayerHeight,
    setDisplayHeight,
    setAgentInputHeight,
    commitLayout,
    collapseLeft,
    expandLeft,
    collapseRight,
    expandRight,
    restoreLayout,
    resetLeftWidth,
    resetRightWidth,
    resetDisplayHeight,
    onResize,
  };
}
