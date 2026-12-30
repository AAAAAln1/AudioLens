<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { AGENT_CONFIG, localAgent } from "../../app/agent-config";
import { inputSample } from "../../app/live/autoSample";
import { goals, hasGateway, suggest, modelTimeout } from "../../app/live/modelGateway";
import type { LiveSession } from "../../app/live/session";
import { parseAgentProtocol } from "../../core/agent/protocol";
import { validateToolInput } from "../../core/agent/vnext/catalog";
import { protocolConstraint } from "../../core/agent/vnext/messages";
import { checked, type Patch } from "../../core/live/parameters";
import { requestAgentStream } from "../../core/llm/stream-client";
import { liveText } from "../i18n/catalog/live";
import { webTarget } from "./webAudition";
const props = defineProps<{ session: LiveSession; query: string }>();
const emit = defineEmits<{ proposal: [Patch[]] }>();
const a = liveText.webTrial;
const ready = computed(() => localAgent && AGENT_CONFIG.enabled && !!AGENT_CONFIG.model);
const legacy = hasGateway();
const choices = goals.filter((g) => g[1] !== "input.gainDb");
const choice = ref<string>(choices[0]![0]);
const chat = ref(true);
const notice = ref("");
const sending = ref(false);
const s = props.session;
function target() {
  const { targetKey, epoch, revision, blocked } = webTarget(s);
  return JSON.stringify([targetKey, epoch, revision, blocked]);
}
function preview() {
  const sample = inputSample(s),
    goal = choices.find((g) => g[0] === choice.value);
  if (!ready.value || !goal || !sample || webTarget(s).blocked || sample.rms < -120 || sample.rms > 24) return;
  return Object.freeze({
    goal,
    rmsDb: Math.round(sample.rms * 10) / 10,
    model: AGENT_CONFIG.model,
    chat: chat.value,
    target: target(),
    source: s.current,
    expires: Date.now() + 60000,
  });
}
const consent = shallowRef<ReturnType<typeof preview>>();
let controller: AbortController | undefined;
function cancel() {
  controller?.abort();
  controller = undefined;
  consent.value = undefined;
  sending.value = false;
  notice.value = "";
}
function prepare() {
  cancel();
  consent.value = preview();
  if (!consent.value) notice.value = a.signal;
}
watch([choice, chat, () => props.query, () => AGENT_CONFIG.model, ready, target, () => s.current], cancel, {
  flush: "sync",
});
onBeforeUnmount(cancel);
async function send() {
  const approved = consent.value;
  consent.value = undefined;
  if (
    !approved ||
    !ready.value ||
    sending.value ||
    approved.expires <= Date.now() ||
    approved.target !== target() ||
    approved.source !== s.current
  )
    return;
  const abort = new AbortController();
  controller = abort;
  sending.value = true;
  const { model, rmsDb, goal } = approved;
  const [text, param, sign] = goal;
  const valid = () =>
    !abort.signal.aborted &&
    controller === abort &&
    approved.target === target() &&
    approved.source === s.current &&
    approved.expires > Date.now();
  try {
    let variants: { param: string; deltaDb: number }[];
    if (!approved.chat) {
      const result = await suggest(model, text, rmsDb, abort.signal, fetch);
      variants = [{ param: result.param, deltaDb: result.delta }];
    } else {
      const rules = protocolConstraint("live");
      const result = await requestAgentStream(
        { ...AGENT_CONFIG, maxRetries: 0, timeoutMs: Math.min(modelTimeout, AGENT_CONFIG.timeoutMs) },
        [
          { role: "system", content: rules },
          { role: "user", content: JSON.stringify({ text, rmsDb }) + "\n" + rules },
        ],
        {
          signal: abort.signal,
          onDelta: (delta) => {
            if (valid()) notice.value += delta;
          },
          fetchImpl: (url, init) =>
            fetch(url, {
              ...init,
              credentials: "omit",
              mode: "same-origin",
              cache: "no-store",
              referrerPolicy: "origin",
              redirect: "error",
            }),
        },
      );
      if (!valid()) return;
      const parsed = parseAgentProtocol(result.content);
      if (!parsed.ok || parsed.value.goal) throw Error("INVALID_PARAM");
      const { plan, reply } = parsed.value;
      if (!plan) {
        notice.value = reply;
        return;
      }
      const step = plan.steps[0];
      if (
        plan.mode !== "tools" ||
        plan.steps.length !== 1 ||
        step?.tool !== "propose_live" ||
        !validateToolInput(step.tool, step.args, "live").ok
      )
        throw Error("INVALID_PARAM");
      variants = step.args["variants"] as typeof variants;
    }
    if (!valid()) return;
    const patches = variants.map((v) => {
      if (
        v.param !== param ||
        Math.sign(v.deltaDb) !== sign ||
        Math.abs(v.deltaDb) > 3 ||
        !Number.isInteger(v.deltaDb * 10)
      )
        throw Error("INVALID_PARAM");
      return checked({ [param]: Number((s.params[param]! + v.deltaDb).toFixed(1)) }, s.rate);
    });
    emit("proposal", patches);
  } catch {
    if (valid()) notice.value = a.failure;
  } finally {
    if (controller === abort) {
      controller = undefined;
      sending.value = false;
    }
  }
}
</script>
<template>
  <details v-if="ready" @toggle="!($event.target as HTMLDetailsElement).open && cancel()">
    <summary>{{ a.online }}</summary>
    <div class="lv-line">
      <select v-model="choice" :aria-label="a.online">
        <option v-for="goal in choices" :key="goal[0]">{{ goal[0] }}</option>
      </select>
      <label v-if="legacy"><input v-model="chat" type="checkbox" />{{ a.chat }}</label>
      <button :disabled="sending" @click="prepare">{{ a.preview }}</button>
    </div>
    <div v-if="consent || sending" class="lv-line">
      <template v-if="consent">
        <p>{{ a.privacy }} {{ consent.goal[0] }} · {{ consent.rmsDb }} dBFS · {{ consent.model }}</p>
        <button @click="send">{{ a.send }}</button>
      </template>
      <span v-else>{{ a.sending }}</span>
      <button @click="cancel">{{ liveText.reject }}</button>
    </div>
    <p v-if="notice" role="status">{{ notice }}</p>
  </details>
</template>
