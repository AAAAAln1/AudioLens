/**
 * 新手引导：7 步定义与开合状态机。
 *
 * 打开 / 关闭由调用方持有（`open` 是裸 Ref），计时器不做全局注册，
 * 卸载清理由调用方负责。
 */
import { ref, type Ref } from "vue";

/** 引导步骤：锚点选择器、标题键与正文键。 */
export interface GuideTourStep {
  /** 步骤 ID。 */
  readonly id: string;
  /** 目标元素选择器；支持逗号分隔的多选择器。 */
  readonly anchor: string;
  /** 标题文案键。 */
  readonly titleKey: string;
  /** 正文文案键。 */
  readonly bodyKey: string;
}

/** 默认自动开始延迟（毫秒）。 */
export const GUIDE_TOUR_DELAY_MS = 800;

/** 7 步引导定义。 */
export const GUIDE_TOUR_STEPS: readonly GuideTourStep[] = [
  {
    id: "import",
    anchor: '.drop-zone, [data-tour="import"]',
    titleKey: "guide.tour.import.title",
    bodyKey: "guide.tour.import.body",
  },
  {
    id: "diagnosis",
    anchor: ".diagnosis-summary",
    titleKey: "guide.tour.diagnosis.title",
    bodyKey: "guide.tour.diagnosis.body",
  },
  {
    id: "preset",
    anchor: '[data-testid="preset-apply-general-enhance"]',
    titleKey: "guide.tour.preset.title",
    bodyKey: "guide.tour.preset.body",
  },
  {
    id: "l1",
    anchor: '[data-tour="l1-strip"]',
    titleKey: "guide.tour.l1.title",
    bodyKey: "guide.tour.l1.body",
  },
  {
    id: "module",
    anchor: ".module-unit",
    titleKey: "guide.tour.module.title",
    bodyKey: "guide.tour.module.body",
  },
  {
    id: "ab",
    anchor: '[data-tour="ab-switch"]',
    titleKey: "guide.tour.ab.title",
    bodyKey: "guide.tour.ab.body",
  },
  {
    id: "agent",
    anchor: '[data-tour="agent-zone"]',
    titleKey: "guide.tour.agent.title",
    bodyKey: "guide.tour.agent.body",
  },
];

/** 选项。 */
export interface UseGuideTourOptions {
  /** 已完成标记；为真时不再自动开始。 */
  readonly tourDone: Ref<boolean>;
  /** 标记完成（完成与跳过都会调用）。 */
  readonly markTourDone: () => void;
  /** 自动开始延迟；缺省 800ms。 */
  readonly delayMs?: number;
  /** 到点时的额外前置判断；返回 false 则延后重试（如处理中不打断）。 */
  readonly canStart?: () => boolean;
}

/** 返回值。 */
export interface UseGuideTourReturn {
  /** 是否打开。 */
  readonly open: Ref<boolean>;
  /** 直接打开（忽略 tourDone，供「重新开始新手引导」）。 */
  start(): void;
  /** 完成：关闭并标记完成。 */
  finish(): void;
  /** 跳过：关闭并标记完成。 */
  skip(): void;
  /** 音频就绪：未完成时延迟自动开始。 */
  notifyAudioReady(): void;
}

/**
 * 创建新手引导状态机。
 *
 * @param options 选项
 * @returns 开合状态与动作
 */
export function useGuideTour(options: UseGuideTourOptions): UseGuideTourReturn {
  const open = ref<boolean>(false);
  const delayMs = options.delayMs ?? GUIDE_TOUR_DELAY_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 取消尚未触发的自动开始。
   */
  function cancelPending(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function start(): void {
    cancelPending();
    open.value = true;
  }

  function finish(): void {
    cancelPending();
    open.value = false;
    options.markTourDone();
  }

  function skip(): void {
    finish();
  }

  function notifyAudioReady(): void {
    if (options.tourDone.value || open.value) {
      return;
    }
    cancelPending();
    timer = setTimeout(() => {
      timer = null;
      if (options.tourDone.value) {
        return;
      }
      if (options.canStart !== undefined && !options.canStart()) {
        // 前置条件不满足（如正在处理 / 有弹层）时延后重试，不打断当前操作。
        notifyAudioReady();
        return;
      }
      open.value = true;
    }, delayMs);
  }

  return { open, start, finish, skip, notifyAudioReady };
}
