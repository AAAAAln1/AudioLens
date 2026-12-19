/**
 * 工作台布局状态：左右栏宽度、折叠、显示区高度、传输条高度与持久化。
 *
 * 布局只影响界面尺寸，不得触发音频、处理或 Agent 状态重置。
 */

/** 布局持久化键。 */
export const LAYOUT_STORAGE_KEY = "audiolens.layout.v1";

/** 布局约束。 */
export const LAYOUT_LIMITS = {
  /** 左栏宽度。 */
  left: { min: 200, max: 420, default: 260 },
  /** 右栏宽度。 */
  right: { min: 320, max: 560, default: 380 },
  /** 中央工作区最小宽度。 */
  centerMin: 480,
  /** Agent 输入区高度。 */
  agentInput: { min: 96, max: 240, default: 128 },
  /** 底部传输条高度。 */
  player: { min: 44, max: 72, default: 48 },
  /** 显示坞（波形 / 频谱图）高度。 */
  display: { min: 180, max: 520, default: 280 },
  /** 分隔条宽度。 */
  splitter: 6,
} as const;

/** 进入宽屏三栏的最小视口宽度。 */
export const WIDE_MIN_WIDTH = 900;

/** 布局状态。 */
export interface PanelLayout {
  /** 左栏宽度（px）。 */
  readonly leftWidth: number;
  /** 右栏宽度（px）。 */
  readonly rightWidth: number;
  /** 左栏折叠。 */
  readonly leftCollapsed: boolean;
  /** 右栏折叠。 */
  readonly rightCollapsed: boolean;
  /** Agent 输入区高度（px）。 */
  readonly agentInputHeight: number;
  /** 底部传输条高度（px）。 */
  readonly playerHeight: number;
  /** 显示坞高度（px）。 */
  readonly displayHeight: number;
  /** 更新时间（ISO）。 */
  readonly updatedAt: string;
}

/** 存储接口（测试可注入）。 */
export interface LayoutStorage {
  /**
   * 读取。
   *
   * @param key 键
   * @returns 值或 null
   */
  getItem(key: string): string | null;
  /**
   * 写入。
   *
   * @param key 键
   * @param value 值
   */
  setItem(key: string, value: string): void;
}

/**
 * 限制到区间。
 *
 * @param value 数值
 * @param min 最小
 * @param max 最大
 * @returns 限制后的数值
 */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * 创建默认布局。
 *
 * @param now 时间
 * @returns 默认布局
 */
export function createDefaultLayout(now = new Date()): PanelLayout {
  return {
    leftWidth: LAYOUT_LIMITS.left.default,
    rightWidth: LAYOUT_LIMITS.right.default,
    leftCollapsed: false,
    rightCollapsed: false,
    agentInputHeight: LAYOUT_LIMITS.agentInput.default,
    playerHeight: LAYOUT_LIMITS.player.default,
    displayHeight: LAYOUT_LIMITS.display.default,
    updatedAt: now.toISOString(),
  };
}

/**
 * 读取并规范化布局；损坏数据回退默认值。
 *
 * @param storage 存储
 * @param now 时间
 * @returns 布局
 */
export function loadLayout(storage: LayoutStorage | null = defaultStorage(), now = new Date()): PanelLayout {
  const defaults = createDefaultLayout(now);
  if (!storage) {
    return defaults;
  }
  let raw: string | null;
  try {
    raw = storage.getItem(LAYOUT_STORAGE_KEY);
  } catch {
    return defaults;
  }
  if (!raw) {
    return defaults;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaults;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return defaults;
  }
  const record = parsed as Record<string, unknown>;
  const leftWidth = typeof record["leftWidth"] === "number" ? record["leftWidth"] : defaults.leftWidth;
  const rightWidth = typeof record["rightWidth"] === "number" ? record["rightWidth"] : defaults.rightWidth;
  const agentInputHeight =
    typeof record["agentInputHeight"] === "number" ? record["agentInputHeight"] : defaults.agentInputHeight;
  const playerHeight = typeof record["playerHeight"] === "number" ? record["playerHeight"] : defaults.playerHeight;
  const displayHeight = typeof record["displayHeight"] === "number" ? record["displayHeight"] : defaults.displayHeight;
  return {
    leftWidth: clamp(leftWidth, LAYOUT_LIMITS.left.min, LAYOUT_LIMITS.left.max),
    rightWidth: clamp(rightWidth, LAYOUT_LIMITS.right.min, LAYOUT_LIMITS.right.max),
    leftCollapsed: record["leftCollapsed"] === true,
    rightCollapsed: record["rightCollapsed"] === true,
    agentInputHeight: clamp(agentInputHeight, LAYOUT_LIMITS.agentInput.min, LAYOUT_LIMITS.agentInput.max),
    playerHeight: clamp(playerHeight, LAYOUT_LIMITS.player.min, LAYOUT_LIMITS.player.max),
    displayHeight: clamp(displayHeight, LAYOUT_LIMITS.display.min, LAYOUT_LIMITS.display.max),
    updatedAt: typeof record["updatedAt"] === "string" ? record["updatedAt"] : defaults.updatedAt,
  };
}

/**
 * 保存布局；存储不可用时静默跳过（布局不是关键数据）。
 *
 * @param layout 布局
 * @param storage 存储
 * @param now 时间
 * @returns 写入的布局
 */
export function saveLayout(
  layout: PanelLayout,
  storage: LayoutStorage | null = defaultStorage(),
  now = new Date(),
): PanelLayout {
  const next: PanelLayout = { ...normalizeLayout(layout), updatedAt: now.toISOString() };
  if (!storage) {
    return next;
  }
  try {
    storage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    return next;
  }
  return next;
}

/**
 * 规范化布局：限制宽度与高度。
 *
 * @param layout 布局
 * @returns 规范化布局
 */
export function normalizeLayout(layout: PanelLayout): PanelLayout {
  return {
    ...layout,
    leftWidth: clamp(layout.leftWidth, LAYOUT_LIMITS.left.min, LAYOUT_LIMITS.left.max),
    rightWidth: clamp(layout.rightWidth, LAYOUT_LIMITS.right.min, LAYOUT_LIMITS.right.max),
    agentInputHeight: clamp(layout.agentInputHeight, LAYOUT_LIMITS.agentInput.min, LAYOUT_LIMITS.agentInput.max),
    playerHeight: clamp(layout.playerHeight, LAYOUT_LIMITS.player.min, LAYOUT_LIMITS.player.max),
    displayHeight: clamp(layout.displayHeight, LAYOUT_LIMITS.display.min, LAYOUT_LIMITS.display.max),
  };
}

/**
 * 默认浏览器存储。
 *
 * @returns localStorage 或 null
 */
function defaultStorage(): LayoutStorage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** 视口解析结果。 */
export interface ResolvedLayout {
  /** 是否宽屏三栏。 */
  readonly wide: boolean;
  /** 生效的左栏宽度。 */
  readonly leftWidth: number;
  /** 生效的右栏宽度。 */
  readonly rightWidth: number;
  /** 左栏是否折叠。 */
  readonly leftCollapsed: boolean;
  /** 右栏是否折叠。 */
  readonly rightCollapsed: boolean;
}

/**
 * 按视口宽度解析生效布局。
 *
 * 中央工作区不得小于 480px；空间不足时先折叠左栏，再折叠右栏；
 * 视口 <900px 时进入单栏堆叠（左右栏均折叠）。
 *
 * @param layout 布局
 * @param viewportWidth 视口宽度
 * @returns 生效布局
 */
export function resolveLayout(layout: PanelLayout, viewportWidth: number): ResolvedLayout {
  if (!Number.isFinite(viewportWidth) || viewportWidth < WIDE_MIN_WIDTH) {
    return {
      wide: false,
      leftWidth: layout.leftWidth,
      rightWidth: layout.rightWidth,
      leftCollapsed: true,
      rightCollapsed: true,
    };
  }
  const splitter = LAYOUT_LIMITS.splitter;
  const centerMin = LAYOUT_LIMITS.centerMin;
  let leftCollapsed = layout.leftCollapsed;
  let rightCollapsed = layout.rightCollapsed;
  let leftWidth = clamp(layout.leftWidth, LAYOUT_LIMITS.left.min, LAYOUT_LIMITS.left.max);
  let rightWidth = clamp(layout.rightWidth, LAYOUT_LIMITS.right.min, LAYOUT_LIMITS.right.max);
  if (viewportWidth < 1280) {
    if (leftWidth === LAYOUT_LIMITS.left.default) leftWidth = 240;
    if (rightWidth === LAYOUT_LIMITS.right.default) rightWidth = 320;
  }
  const total = (): number =>
    (leftCollapsed ? 18 : leftWidth + splitter) + (rightCollapsed ? 18 : rightWidth + splitter);
  if (total() + centerMin > viewportWidth && !leftCollapsed) {
    leftCollapsed = true;
  }
  if (total() + centerMin > viewportWidth && !rightCollapsed) {
    rightCollapsed = true;
  }
  const available = viewportWidth - centerMin - (rightCollapsed ? 18 : splitter) - (leftCollapsed ? 18 : splitter);
  if (!leftCollapsed && !rightCollapsed) {
    const allowed = Math.max(LAYOUT_LIMITS.left.min + LAYOUT_LIMITS.right.min, available);
    if (leftWidth + rightWidth > allowed) {
      const overflow = leftWidth + rightWidth - allowed;
      const rightCut = Math.min(overflow, Math.max(0, rightWidth - LAYOUT_LIMITS.right.min));
      rightWidth -= rightCut;
      const remain = overflow - rightCut;
      leftWidth = Math.max(LAYOUT_LIMITS.left.min, leftWidth - Math.max(0, remain));
    }
  } else if (!leftCollapsed) {
    leftWidth = Math.min(leftWidth, Math.max(LAYOUT_LIMITS.left.min, available));
  } else if (!rightCollapsed) {
    rightWidth = Math.min(rightWidth, Math.max(LAYOUT_LIMITS.right.min, available));
  }
  return { wide: true, leftWidth, rightWidth, leftCollapsed, rightCollapsed };
}
