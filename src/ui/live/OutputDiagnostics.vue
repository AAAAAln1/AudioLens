<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { diagnose, type DiagnosticInput, type Finding } from "../../core/live/diagnostics";
import { outputDiagnosticsText as t } from "../i18n/catalog/outputDiagnostics";

const props = defineProps<{ input: DiagnosticInput }>();
const emit = defineEmits<{ recheck: [] }>();
const report = computed(() => diagnose(props.input));
const emergency = computed(() => report.value.issues.find((row) => row.reasonCode === "EMERGENCY"));
const preview = ref("");
const previous = ref("");
const requestedAt = ref<number | null>(null);
function recheck() {
  const first = report.value.firstIssue;
  previous.value = first ? `${t.hop[first.hop]} · ${first.reason}` : t.empty;
  requestedAt.value = props.input.observedAt;
  preview.value = "";
  emit("recheck");
}
// 必须有更新的观测才结束等待，不把点按钮本身当作复测成功。
watch(
  () => props.input,
  (next, last) => {
    if (next.surface !== last.surface || next.sessionId !== last.sessionId) {
      previous.value = preview.value = "";
      requestedAt.value = null;
    } else if (requestedAt.value !== null && next.observedAt > requestedAt.value) requestedAt.value = null;
  },
);
function evidence(row: Finding) {
  return Object.entries(row.evidence)
    .map(([key, value]) => {
      if (key === "tap") return t.tap[value as keyof typeof t.tap];
      if (key === "bus") return t.bus[Number(value)];
      if (key === "signal") return "−∞ dBFS";
      if (key === "observation") return row.reasonCode;
      const text =
        typeof value === "boolean" ? (value ? t.yes : t.no) : typeof value === "number" ? +value.toFixed(2) : value;
      return `${t.evidence[key]} ${text}`;
    })
    .join(" · ");
}
</script>

<template>
  <section class="diagnostics" data-testid="output-diagnostics" :data-surface="report.surface" :aria-label="t.title">
    <header>
      <h2>{{ t.title }}</h2>
      <button type="button" data-testid="diagnostics-recheck" @click="recheck">{{ t.refresh }}</button>
      <button
        data-testid="diagnostics-preview"
        type="button"
        :aria-expanded="!!preview"
        @click="preview = preview ? '' : JSON.stringify(report, null, 2)"
      >
        {{ preview ? t.close : t.preview }}
      </button>
    </header>
    <p>{{ t.scope[report.surface] }}</p>
    <div
      class="diagnostics__summary"
      role="status"
      data-testid="diagnostics-summary"
      :data-reason="report.firstIssue?.reasonCode"
    >
      <p v-if="emergency && report.firstIssue !== emergency">{{ emergency.reason }} · {{ emergency.nextAction }}</p>
      <p v-if="requestedAt !== null">{{ t.waiting }}</p>
      <p v-else-if="previous">{{ t.previous }} · {{ previous }}</p>
      <template v-if="report.firstIssue">
        <strong>{{ t.first }} · {{ t.hop[report.firstIssue.hop] }} · {{ report.firstIssue.reason }}</strong>
        <p>{{ evidence(report.firstIssue) }} · {{ report.firstIssue.nextAction }}</p>
      </template>
      <strong v-else>{{ t.none }}</strong>
    </div>
    <details v-if="report.issues.length">
      <summary>{{ t.issues }} ({{ report.issues.length }})</summary>
      <p v-for="(issue, i) in report.issues" :key="i">
        {{ t.hop[issue.hop] }} · {{ issue.reason }} · {{ evidence(issue) }} · {{ issue.nextAction }}
      </p>
    </details>
    <p>{{ t.measured }} · {{ report.observedAt?.toFixed(1) ?? t.unknownTime }}</p>
    <details
      v-for="(hop, i) in report.hops"
      :key="hop.hop"
      :data-hop="hop.hop"
      :data-state="hop.state"
      :data-reason="hop.reasonCode"
    >
      <summary>
        {{ i + 1 }}. {{ t.hop[hop.hop] }} · <b>{{ t.state[hop.state] }}</b> · {{ hop.reason }}
      </summary>
      <div v-for="(row, j) in hop.observations" :key="j" class="diagnostics__row">
        <span>{{ evidence(row) }}</span>
        <small>{{ row.observedAt === null ? t.unknownTime : `${row.observedAt.toFixed(1)} ms` }}</small>
        <p v-if="row.reasonCode !== 'OK'">{{ row.reason }} · {{ row.nextAction }}</p>
      </div>
    </details>
    <template v-if="preview">
      <p>{{ t.local }}</p>
      <pre tabindex="0" :aria-label="t.preview">{{ preview }}</pre>
    </template>
  </section>
</template>

<style scoped>
.diagnostics {
  min-width: 0;
  padding: 1rem;
  margin-top: 14px;
  color: var(--lv-ink);
  background: var(--lv-panel-deep);
  border: 1px solid var(--lv-line);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
header,
.diagnostics__row {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  flex-wrap: wrap;
}
h2 {
  margin: 0 auto 0 0;
  font-size: 1.15rem;
}
p {
  margin: 0.4rem 0;
}
button:focus-visible,
summary:focus-visible,
pre:focus-visible {
  outline: 3px solid #ffce85;
  outline-offset: 2px;
}
summary {
  box-sizing: border-box;
  padding: 0.65rem 0;
}
details {
  border-top: 1px solid #55627d;
}
.diagnostics__summary {
  background: #273453;
  padding: 0.8rem;
  margin: 0.8rem 0;
  border-left: 4px solid #ffce85;
}
.diagnostics__row {
  padding: 0.4rem 0.6rem;
}
.diagnostics__row p {
  flex-basis: 100%;
  margin: 0;
}
small {
  color: #c4d2ee;
  margin-left: auto;
}
b {
  color: #ffce85;
}
[data-state="ok"] b {
  color: #87ebcb;
}
[data-state="fault"] b {
  color: #ffaca2;
}
pre {
  max-height: 20rem;
  overflow: auto;
  white-space: pre-wrap;
  background: #101625;
  padding: 0.8rem;
}
</style>
