<script setup lang="ts">
import { useModel, type ModelProps } from "../../app/live/model";
import { goals } from "../../app/live/modelGateway";
import { modelText as t } from "../i18n/catalog/modelAssist";

const props = defineProps<ModelProps>();
const {
  enabled,
  choices,
  model,
  text,
  busy,
  status,
  call,
  sample,
  approval,
  submitted,
  confirmed,
  retest,
  load,
  prepare,
  send,
  approve,
  check,
  undo,
  cancel,
} = useModel(props, (url, init) => fetch(url, init));
</script>
<template>
  <section v-if="enabled && snapshot.mode === 'monitor'" class="lv-panel model-assist" data-testid="model-assist">
    <h3>{{ t.title }}</h3>
    <p>{{ t.privacy }}</p>
    <div class="lv-line">
      <button :disabled="disabled || busy" @click="load">{{ t.load }}</button>
      <template v-if="choices.length">
        <label
          >{{ t.model }}
          <select v-model="model" :disabled="disabled || busy">
            <option value="">{{ t.select }}</option>
            <option v-for="item in choices" :key="item.id" :value="item.id">{{ item.label }}</option>
          </select>
        </label>
        <label
          >{{ t.goal }}
          <select v-model="text" :disabled="disabled || busy">
            <option value="">{{ t.select }}</option>
            <option v-for="[phrase] in goals" :key="phrase" :value="phrase">{{ phrase }}</option>
          </select>
        </label>
        <button :disabled="disabled || busy || !text || !model" @click="prepare">{{ t.prepare }}</button>
      </template>
    </div>
    <p v-if="sample">{{ t.payload }} · text = {{ text }} · rmsDb = {{ sample.rmsDb }} dBFS</p>
    <p v-if="call">{{ t.source }} · {{ call }}</p>
    <p v-if="approval">{{ t.preview }} · {{ approval.summary }}</p>
    <p v-if="sample || approval">{{ t.limit }}</p>
    <div class="lv-line">
      <button v-if="sample && !approval && !busy" class="lv-primary" :disabled="disabled" @click="send">
        {{ t.send }}
      </button>
      <button v-if="approval" class="lv-primary" :disabled="disabled" @click="approve(approval)">
        {{ t.approve }}
      </button>
      <button v-if="sample || busy || approval" @click="cancel">{{ t.cancel }}</button>
    </div>
    <p role="status">{{ busy ? t.busy : t.messages[status] }}</p>
    <template v-if="submitted && !busy && !sample && !approval">
      <p>
        {{ confirmed ? t.matched : t.pending }} · {{ submitted.param }} {{ submitted.before }} →
        {{ submitted.after }} dB
      </p>
      <div v-if="confirmed" class="lv-line">
        <button :disabled="disabled" @click="check">{{ t.check }}</button>
        <button v-if="!confirmed.undo" :disabled="disabled" @click="undo">{{ t.undo }}</button>
        <output v-if="retest">{{ t.output }} · {{ confirmed.sample.outputDb }} → {{ retest.outputDb }}</output>
      </div>
    </template>
  </section>
</template>
<style scoped>
.model-assist {
  overflow-wrap: anywhere;
}
.model-assist label,
.model-assist select {
  min-width: 0;
  max-width: 100%;
}
.model-assist select {
  display: block;
}
</style>
