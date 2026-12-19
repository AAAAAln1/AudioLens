/**
 * 引导层用例：新手引导、模块讲解卡、术语表与模块级 Agent 求助。
 *
 * 从 App.vue 抽出（保证应用壳 ≤500 行）；本用例只持有浮层状态，
 * 不改参数、不触发处理，也不直接操作音频。
 */
import { ref, watch, type Ref } from "vue";
import type { ParamModule } from "../core/params/types";
import { t } from "../ui/i18n/zh-CN";
import { useGuideTour } from "../ui/guide/useGuideTour";

/** 偏好读写依赖（来自 useUiPrefs）。 */
export interface GuidePrefsDeps {
  /** 是否已完成新手引导。 */
  readonly tourDone: Ref<boolean>;
  /** 标记引导完成。 */
  markTourDone(): void;
  /** 已关闭的步骤提示。 */
  readonly dismissedHints: Ref<string[]>;
  /** 关闭某条步骤提示。 */
  dismissHint(id: string): void;
  /** 关闭某模块的自动讲解。 */
  dismissExplainer(module: string): void;
}

/** 引导层依赖。 */
export interface GuideLayerDeps {
  /** 偏好读写。 */
  readonly prefs: GuidePrefsDeps;
  /** 音频是否已就绪（首次解码成功后自动开始引导）。 */
  readonly audioReady: Ref<boolean>;
  /** 是否正在处理（处理中不自动弹出引导，避免打断长任务）。 */
  readonly busy?: Ref<boolean>;
  /** 当前选中的模块。 */
  readonly selectedModule: Ref<ParamModule | null>;
  /** 展开 Agent 区（宽屏展开右栏，窄屏打开抽屉）。 */
  expandAgent(): void;
  /** 向 Agent 输入框填入文本（不发送）。 */
  fillAgentInput(text: string): void;
}

/** 引导层返回值。 */
export interface GuideLayerApi {
  /** 新手引导是否打开。 */
  readonly tourOpen: Ref<boolean>;
  /** 讲解卡模块；为 null 时不渲染。 */
  readonly explainerModule: Ref<ParamModule | null>;
  /** 讲解卡是否打开。 */
  readonly explainerOpen: Ref<boolean>;
  /** 术语表是否打开。 */
  readonly glossaryOpen: Ref<boolean>;
  /** 已关闭的步骤提示。 */
  readonly dismissedHints: Ref<string[]>;
  /** 开始（或重看）新手引导。 */
  startTour(): void;
  /** 完成引导。 */
  finishTour(): void;
  /** 跳过引导。 */
  skipTour(): void;
  /** 打开指定模块讲解。 */
  openExplainer(module: ParamModule): void;
  /** 关闭讲解卡。 */
  closeExplainer(): void;
  /** 帮助菜单「模块讲解」。 */
  openGuide(): void;
  /** 打开术语表。 */
  openGlossary(): void;
  /** 关闭术语表。 */
  closeGlossary(): void;
  /** 关闭某条步骤提示。 */
  dismissHint(id: string): void;
  /** 关闭某模块自动讲解。 */
  dismissExplainer(module: string): void;
  /** 模块级求助：展开 Agent 区并填入提示语。 */
  askAgent(module: ParamModule): void;
}

/**
 * 创建引导层用例。
 *
 * @param deps 依赖
 * @returns 浮层状态与动作
 */
export function useGuideLayer(deps: GuideLayerDeps): GuideLayerApi {
  const tour = useGuideTour({
    tourDone: deps.prefs.tourDone,
    markTourDone: deps.prefs.markTourDone,
    canStart: () => deps.busy === undefined || !deps.busy.value,
  });
  const explainerModule = ref<ParamModule | null>(null);
  const explainerOpen = ref(false);
  const glossaryOpen = ref(false);

  watch(deps.audioReady, (ready) => {
    if (ready) {
      tour.notifyAudioReady();
    }
  });

  /**
   * 打开模块讲解卡。
   *
   * @param module 模块
   */
  function openExplainer(module: ParamModule): void {
    explainerModule.value = module;
    explainerOpen.value = true;
  }

  /**
   * 帮助菜单「模块讲解」：优先当前选中模块，否则打开第一个模块。
   */
  function openGuide(): void {
    openExplainer(deps.selectedModule.value ?? "eq");
  }

  /**
   * 模块级求助：展开 Agent 区并填入提示语（不发送）。
   *
   * @param module 模块
   */
  function askAgent(module: ParamModule): void {
    const label = t(`parameter.module.${module}`, module);
    deps.expandAgent();
    deps.fillAgentInput(t("agent.askModulePrompt").replace("{module}", label));
  }

  return {
    tourOpen: tour.open,
    explainerModule,
    explainerOpen,
    glossaryOpen,
    dismissedHints: deps.prefs.dismissedHints,
    startTour: tour.start,
    finishTour: tour.finish,
    skipTour: tour.skip,
    openExplainer,
    closeExplainer: () => {
      explainerOpen.value = false;
    },
    openGuide,
    openGlossary: () => {
      glossaryOpen.value = true;
    },
    closeGlossary: () => {
      glossaryOpen.value = false;
    },
    dismissHint: deps.prefs.dismissHint,
    dismissExplainer: deps.prefs.dismissExplainer,
    askAgent,
  };
}
