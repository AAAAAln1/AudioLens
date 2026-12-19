/**
 * 显示坞冷却：处理中与处理结束后的短暂冷却期内暂停频谱图与分析器。
 *
 * 处理结束后延迟恢复，让验证视图先完成首帧，避免主线程长任务。
 */
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from "vue";

/** 冷却时长（毫秒）。 */
const COOLDOWN_MS = 400;

/** useDisplayCooldown 返回值。 */
export interface DisplayCooldownApi {
  /** 是否暂停频谱图与分析器。 */
  readonly suspended: ComputedRef<boolean>;
  /** 冷却标记。 */
  readonly cooling: Ref<boolean>;
}

/**
 * 创建显示坞冷却状态。
 *
 * @param processing 处理中标记
 * @returns 暂停状态
 */
export function useDisplayCooldown(processing: Ref<boolean>): DisplayCooldownApi {
  const cooling = ref(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  watch(
    processing,
    (value) => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (value) {
        cooling.value = true;
        return;
      }
      timer = setTimeout(() => {
        cooling.value = false;
        timer = null;
      }, COOLDOWN_MS);
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });

  const suspended = computed<boolean>(() => processing.value || cooling.value);

  return { suspended, cooling };
}
