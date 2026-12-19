import { computed, ref, shallowRef } from "vue";
import { AudioLensError } from "../core/errors";
import type { ParamState } from "../core/params/types";
import { cloneParamState } from "./pipeline-params";
import type { PipelineState } from "./pipeline-state";

export function classifyChange(before: ParamState, after: ParamState) {
  let render = false,
    format = false,
    changed = false;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const a = before[key],
      b = after[key];
    if (a === b) continue;
    if (a?.source !== b?.source || a?.reason !== b?.reason) changed = true;
    if (JSON.stringify(a?.value) === JSON.stringify(b?.value)) continue;
    changed = true;
    if (key === "output.bitDepth" || key === "output.sampleRate") format = true;
    else render = true;
  }
  return { changed, render, format };
}

export function createResultIdentity(current: () => PipelineState) {
  const sessionId = ref(0),
    paramsRevision = ref(0),
    resultId = ref(0),
    draft = ref(false);
  let renderRevision = 0,
    formatRevision = 0;
  const seal = () => {
    const s = current();
    return {
      session: sessionId.value,
      renderRevision,
      formatRevision,
      paramsRevision: paramsRevision.value,
      resultId: resultId.value,
      state: { ...s, params: cloneParamState(s.params) },
    };
  };
  const edits = new Set<symbol>();
  const editing = ref(false);
  function trackDraft(key: symbol, active: boolean) {
    if (active) edits.add(key);
    else edits.delete(key);
    editing.value = edits.size > 0;
  }
  const published = shallowRef<ReturnType<typeof seal> | null>(null);
  const canExport = computed(() => {
    const p = published.value,
      s = current();
    return (
      !!p &&
      p.session === sessionId.value &&
      p.renderRevision === renderRevision &&
      p.formatRevision === formatRevision &&
      p.paramsRevision === paramsRevision.value &&
      p.resultId === resultId.value &&
      s.processResult === p.state.processResult &&
      s.verifyReport === p.state.verifyReport &&
      !!s.verifyReport &&
      s.stage === "done" &&
      !s.resultStale &&
      !s.error &&
      !draft.value &&
      !editing.value &&
      !!(s.processResult?.samples[0]?.length || s.processedAudio?.blob.size)
    );
  });
  function snapshot() {
    const entry = published.value;
    if (!entry || !canExport.value || classifyChange(entry.state.params, current().params).changed)
      throw new AudioLensError("EXPORT_FAILED", "请先按当前设置重新生成");
    return entry.state;
  }
  function discard() {
    published.value = null;
  }
  function begin() {
    discard();
    sessionId.value++;
    paramsRevision.value++;
    renderRevision++;
    formatRevision++;
    edits.clear();
    editing.value = false;
    draft.value = false;
  }
  function commit(c: ReturnType<typeof classifyChange>) {
    paramsRevision.value++;
    if (c.render) renderRevision++;
    if (c.format) formatRevision++;
    if (published.value) published.value = seal();
  }
  function publish(preview: boolean) {
    resultId.value++;
    published.value = preview ? null : seal();
  }
  return {
    editing,
    trackDraft,
    sessionId,
    paramsRevision,
    resultId,
    canExport,
    draft,
    snapshot,
    begin,
    commit,
    discard,
    publish,
  };
}
