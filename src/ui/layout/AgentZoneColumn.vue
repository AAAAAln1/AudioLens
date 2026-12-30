<script setup lang="ts">
/**
 * 右侧 Agent 列：分隔条、折叠竖条、Agent 区容器与窄屏抽屉形态。
 *
 * Agent 区始终挂载（`v-show`），折叠只切换 `display`；本组件把 AgentChat 的
 * 对外句柄原样透出，供应用壳驱动补丁建议条与模块级求助。
 */
import { computed, defineAsyncComponent, ref } from "vue";
import type { AgentChatHandle, AgentPatchRow } from "../../app/agent-zone-types";
import type { DiagnosisReport } from "../../core/diagnose/types";
import type { MeasurementResult } from "../../core/measure/types";
import type { ParamState } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import type { ProcessResult } from "../../core/process/types";
import type { StudioPreviewService } from "../../app/studio-preview";
import type { CommitExpectation, StudioCommitPort } from "../../app/studio-commit";
import { LAYOUT_LIMITS } from "../../app/layout";
import { t } from "../i18n/zh-CN";
const AgentChat = defineAsyncComponent(() => import("../components/AgentChat.vue"));
import PanelSeparator from "../components/PanelSeparator.vue";

/** 参数补丁摘要行（对外转出，供应用壳复用）。 */
export type { AgentPatchRow };

const props = withDefaults(
  defineProps<{
    /** 列宽（px）。 */
    width: number;
    /** 是否折叠。 */
    collapsed: boolean;
    /** 是否宽屏。 */
    wide: boolean;
    /** 窄屏抽屉是否打开。 */
    mobileOpen?: boolean;
    loading?: boolean;
    diagnosis?: DiagnosisReport | null;
    measurement?: MeasurementResult | null;
    params: ParamState;
    fileName?: string | null;
    selection?: { readonly startSample: number; readonly endSample: number } | null;
    chain?: ProcessChain;
    preview?:
      | ((patch: Record<string, unknown>) => Promise<{ before: MeasurementResult; after: MeasurementResult }>)
      | undefined;
    applyParams: (params: ParamState, signal?: AbortSignal) => Promise<ProcessResult>;
    restoreParams: (params: ParamState) => void;
    getResultFingerprint: () => string | null;
    exportAudio?: () => void;
    agentInputHeight?: number;
    previewService?: StudioPreviewService | null;
    commitPort?: StudioCommitPort | null;
    getCommitExpectation?: () => CommitExpectation | null;
    getSourceVersion?: () => string;
    getPurpose?: () => string | null;
    getDeviceKey?: () => string | null;
    canExportResult?: () => boolean;
  }>(),
  {
    mobileOpen: false,
    diagnosis: null,
    measurement: null,
    fileName: null,
    selection: null,
    chain: "product",
    agentInputHeight: LAYOUT_LIMITS.agentInput.default,
  },
);

const emit = defineEmits<{
  interact: [];
  "open-settings": [start?: string];
  "import-audio": [];
  sample: [];
  width: [value: number];
  commit: [];
  reset: [];
  expand: [];
  collapse: [];
  "agent-input-height": [height: number];
  "agent-input-height-commit": [];
  "pending-change": [count: number];
}>();

/** Agent 区对外句柄（由 AgentChat 提供）。 */
const chatRef = ref<(AgentChatHandle & { stopAudition(): void }) | null>(null);

/** 列是否可见：宽屏跟随折叠状态，窄屏跟随抽屉开关。 */
const visible = computed<boolean>(() => (props.wide ? !props.collapsed : props.mobileOpen));

/** 只传递宿主实际提供的能力，避免空实现被记为导出成功。 */
const hostAttrs = computed(() => ({
  ...(props.preview ? { preview: props.preview } : {}),
  ...(props.exportAudio ? { exportAudio: props.exportAudio } : {}),
  ...(props.previewService ? { previewService: props.previewService } : {}),
  ...(props.commitPort ? { commitPort: props.commitPort } : {}),
  ...(props.getCommitExpectation ? { getCommitExpectation: props.getCommitExpectation } : {}),
  ...(props.getSourceVersion ? { getSourceVersion: props.getSourceVersion } : {}),
  ...(props.getPurpose ? { getPurpose: props.getPurpose } : {}),
  ...(props.getDeviceKey ? { getDeviceKey: props.getDeviceKey } : {}),
  ...(props.canExportResult ? { canExportResult: props.canExportResult } : {}),
}));

defineExpose({
  stopAudition(): void {
    chatRef.value?.stopAudition();
  },
  get pendingCount(): number {
    return chatRef.value?.pendingCount ?? 0;
  },
  get pendingChanges(): readonly AgentPatchRow[] {
    return chatRef.value?.pendingChanges ?? [];
  },
  focusInput(): void {
    chatRef.value?.focusInput();
  },
  fillInput(text: string): void {
    chatRef.value?.fillInput(text);
  },
  applyPending(): void {
    chatRef.value?.applyPending();
  },
  rejectPending(): void {
    chatRef.value?.rejectPending();
  },
  scrollToPending(): void {
    chatRef.value?.scrollToPending();
  },
});
</script>

<template>
  <PanelSeparator
    v-if="props.wide && !props.collapsed"
    class="right-split"
    orientation="vertical"
    reverse
    :value="props.width"
    :min="LAYOUT_LIMITS.right.min"
    :max="LAYOUT_LIMITS.right.max"
    :default-value="LAYOUT_LIMITS.right.default"
    :label="t('workbench.resizeRight')"
    @update:value="emit('width', $event)"
    @commit="emit('commit')"
    @reset="emit('reset')"
  />
  <div
    v-show="visible"
    class="console__right"
    v-bind="!props.wide && visible ? { role: 'dialog', 'aria-modal': true } : { role: 'complementary' }"
    :class="{ 'console__right--mobile': !props.wide }"
    :style="props.wide ? { width: `${props.width}px` } : undefined"
    :aria-label="t('workbench.agentPanel')"
    @focusin="emit('interact')"
  >
    <AgentChat
      ref="chatRef"
      :loading="!!props.loading"
      v-bind="hostAttrs"
      :class="{ 'agent-zone--drawer': !props.wide }"
      :diagnosis="props.diagnosis"
      :measurement="props.measurement"
      :params="props.params"
      :file-name="props.fileName"
      :selection="props.selection"
      :chain="props.chain"
      :apply-params="props.applyParams"
      :restore-params="props.restoreParams"
      :get-result-fingerprint="props.getResultFingerprint"
      :agent-input-height="props.agentInputHeight"
      :panel-visible="visible"
      @open-settings="emit('open-settings', $event)"
      @import-audio="emit('import-audio')"
      @sample="emit('sample')"
      @agent-input-height="emit('agent-input-height', $event)"
      @agent-input-height-commit="emit('agent-input-height-commit')"
      @collapse="emit('collapse')"
      @pending-change="emit('pending-change', $event)"
    />
  </div>
  <button
    v-if="props.wide && props.collapsed"
    type="button"
    class="console__rail-toggle console__rail-toggle--right"
    :aria-label="t('workbench.expandRight')"
    :title="t('workbench.expandRight')"
    @click="emit('expand')"
  >
    <span aria-hidden="true">⟨</span>
    <span class="visually-hidden">{{ t("workbench.expandRight") }}</span>
  </button>
</template>
