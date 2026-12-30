<script setup lang="ts">
import { ref } from "vue";
import type { UseAgentReturn } from "../../../app/agent-types";
import {
  describePreferenceScope,
  summarizeTaste,
  type PreferenceRecord,
} from "../../../core/agent/vnext/preference-records";
import { studioAgent as s } from "../../i18n/catalog/studioAgent";
import AppButton from "../../primitives/AppButton.vue";
import AgentMemoryCard from "./AgentMemoryCard.vue";
const { agent } = defineProps<{ agent: UseAgentReturn }>();
const { memoryCard, preferenceNotice: notice, lastSavedPreference: last, savedPreferences: records } = agent;
const saving = ref(false);
const failure = ref("");
const options = { detail: ["concise", "standard", "technical"], blindLabels: ["off", "on"] } as const;
type Option = keyof typeof options;
function label(value: string) {
  return [...options.detail, ...options.blindLabels].find((item) => item === value);
}
function describe(record: PreferenceRecord) {
  if (record.kind === "taste") return summarizeTaste(record);
  const key = label(record.value);
  return `${s[record.option]} · ${key ? s[key] : record.value}`;
}
function current(option: Option) {
  const record = records.value.find((entry) => entry.kind === "interaction" && entry.option === option);
  return record?.kind === "interaction" ? record.value : option === "detail" ? "standard" : "off";
}
async function write(action: () => unknown) {
  if (saving.value) return;
  saving.value = true;
  failure.value = "";
  try {
    const result = await action();
    if (result === false) failure.value = s.writeFailed;
    if (result && typeof result === "object" && "ok" in result && !result.ok)
      failure.value = "message" in result ? String(result.message) : s.writeFailed;
  } catch {
    failure.value = s.writeFailed;
  } finally {
    saving.value = false;
  }
}
async function change(option: Option, event: Event) {
  const select = event.target as HTMLSelectElement;
  await write(() => agent.setInteractionPreference(option, select.value));
  select.value = current(option);
}
</script>
<template>
  <div class="agent-prefs">
    <AgentMemoryCard
      v-if="memoryCard"
      :card="memoryCard"
      :saving="saving"
      @update="agent.setMemoryDraft"
      @confirm="write(agent.confirmMemory)"
      @cancel="agent.cancelMemory()"
    />
    <details v-if="notice && (notice.hints.length || notice.ignored.length)" data-testid="agent-preference-notice">
      <summary>{{ s.notice }}（{{ notice.hints.length }}）</summary>
      <ul>
        <li v-for="hint in notice.hints" :key="hint.recordId">
          {{ hint.summary }} · {{ s.matched }}：{{ hint.scope }} · {{ s.revision }} {{ hint.revision
          }}{{ hint.crossMode ? ` · ${s.cross}` : "" }}
        </li>
        <li v-for="ignored in notice.ignored" :key="ignored.recordId">
          {{ s.ignored }}：{{ ignored.summary }}（{{ ignored.reason }}）
        </li>
      </ul>
      <AppButton
        size="sm"
        variant="ghost"
        data-testid="agent-allow-pref-model"
        :disabled="notice.approvedForSend || notice.disabledForTask || !notice.hints.length"
        @click="agent.allowPreferenceForModel()"
      >
        {{ notice.approvedForSend ? s.approved : s.allow }}
      </AppButton>
      <AppButton
        size="sm"
        variant="ghost"
        data-testid="agent-disable-prefs"
        :disabled="notice.disabledForTask"
        @click="agent.disablePreferencesForTask()"
      >
        {{ s.disable }}
      </AppButton>
    </details>
    <p v-if="last" data-testid="agent-saved-undo">
      {{ s.saved }}：{{ last.summary }}
      <AppButton size="sm" variant="ghost" :disabled="saving" @click="write(agent.undoLastSavedPreference)">
        {{ s.undoSave }}
      </AppButton>
    </p>
    <details data-testid="agent-saved-preferences">
      <summary>{{ s.preferences }}（{{ records.length }}）</summary>
      <ul v-if="records.length">
        <li v-for="record in records" :key="record.id">
          {{ describe(record) }} · {{ describePreferenceScope(record) }} · {{ s.revision }} {{ record.revision }}
          <AppButton
            size="sm"
            variant="ghost"
            :disabled="saving"
            @click="write(() => agent.deletePreference(record.id, record.revision))"
          >
            {{ s.delete }}
          </AppButton>
        </li>
      </ul>
      <div class="agent-prefs__controls">
        <label v-for="(values, option) in options" :key="option"
          >{{ s[option] }}
          <select
            :value="current(option)"
            :disabled="saving"
            :data-testid="option === 'detail' ? 'agent-pref-detail' : 'agent-pref-blind'"
            @change="change(option, $event)"
          >
            <option v-for="value in values" :key="value" :value="value">{{ s[value] }}</option>
          </select></label
        >
        <AppButton
          size="sm"
          variant="ghost"
          :disabled="saving || !records.length"
          data-testid="agent-clear-preferences"
          @click="write(agent.clearPreferences)"
        >
          {{ s.clearAll }}
        </AppButton>
      </div>
    </details>
    <p v-if="failure" role="alert">{{ failure }}</p>
  </div>
</template>
<style scoped>
.agent-prefs {
  font-size: 12px;
  margin: 6px 0;
  overflow-wrap: anywhere;
}
.agent-prefs summary {
  cursor: pointer;
}
.agent-prefs ul {
  padding-left: 18px;
}
.agent-prefs__controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.agent-prefs select {
  font: inherit;
  margin-left: 4px;
}
</style>
