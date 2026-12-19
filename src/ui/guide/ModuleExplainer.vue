<script setup lang="ts">
/**
 * 模块讲解卡：四段说明（它做什么 / 什么时候用 / 怎么调 / 小白提示）。
 *
 * 用 Dialog 原语；勾选「不再自动提示」后点「知道了」额外派发 `dismiss-auto`。
 */
import { computed, ref, watch } from "vue";
import type { ParamModule } from "../../core/params/types";
import GlossaryTerm from "./GlossaryTerm.vue";
import { t } from "../i18n/zh-CN";
import AppButton from "../primitives/AppButton.vue";
import Dialog from "../primitives/Dialog.vue";
import ToggleSwitch from "../primitives/ToggleSwitch.vue";

const props = defineProps<{
  /** 是否打开。 */
  open: boolean;
  /** 模块。 */
  module: ParamModule;
}>();

const emit = defineEmits<{
  close: [];
  "dismiss-auto": [module: string];
}>();

/** 四段小标题。 */
const SECTIONS: readonly { id: string; titleKey: string }[] = [
  { id: "what", titleKey: "guide.explainer.what" },
  { id: "when", titleKey: "guide.explainer.when" },
  { id: "how", titleKey: "guide.explainer.how" },
  { id: "tip", titleKey: "guide.explainer.tip" },
];

const neverAuto = ref<boolean>(false);

const title = computed<string>(() => t(`parameter.module.${props.module}`, props.module));
const subtitle = computed<string>(() => t(`guide.module.${props.module}.what`));

watch(
  () => props.open,
  (open) => {
    if (open) {
      neverAuto.value = false;
    }
  },
);

/**
 * 正文文案键。
 *
 * @param section 段落 id
 * @returns 文案键
 */
function bodyKey(section: string): string {
  return `guide.module.${props.module}.${section}`;
}

/**
 * 关闭：勾选过「不再自动提示」时先派发 dismiss-auto。
 */
function confirm(): void {
  if (neverAuto.value) {
    emit("dismiss-auto", props.module);
  }
  emit("close");
}
</script>

<template>
  <Dialog :open="props.open" :title="title" size="sm" @close="emit('close')">
    <div class="guide-explainer">
      <p class="guide-explainer__subtitle">{{ subtitle }}</p>
      <dl class="guide-explainer__sections" role="group" :aria-label="t('guide.explainer.title')">
        <div v-for="section in SECTIONS" :key="section.id" class="guide-explainer__section">
          <dt class="guide-explainer__heading">{{ t(section.titleKey) }}</dt>
          <dd class="guide-explainer__body">{{ t(bodyKey(section.id)) }}</dd>
        </div>
      </dl>
      <GlossaryTerm
        v-if="['loudness', 'eq', 'dynamics', 'deEsser'].includes(props.module)"
        :term="
          props.module === 'loudness'
            ? 'lufs'
            : props.module === 'eq'
              ? 'eq'
              : props.module === 'deEsser'
                ? 'sibilance'
                : 'dynamics'
        "
      />
    </div>
    <template #footer>
      <div class="guide-explainer__footer">
        <div class="guide-explainer__check">
          <ToggleSwitch
            :model-value="neverAuto"
            :label="t('guide.explainer.neverAuto')"
            size="sm"
            @update:model-value="neverAuto = $event"
          />
          <span>{{ t("guide.explainer.neverAuto") }}</span>
        </div>
        <AppButton variant="primary" @click="confirm">{{ t("guide.explainer.confirm") }}</AppButton>
      </div>
    </template>
  </Dialog>
</template>
