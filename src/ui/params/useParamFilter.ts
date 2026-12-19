import { computed, ref, watch } from "vue";
import type { ParamState, ParamDefinition } from "../../core/params/types";
import type { ProcessChain } from "../../core/process/chain-profile";
import { listL1Entries, listExpertDefinitions, listModuleGroups } from "./module-groups";
import { useTarget } from "./module-focus";
import { t } from "../i18n/zh-CN";
export function useParamFilter(props: { chain: ProcessChain; params: ParamState; mode: string }) {
  const term = ref(""),
    changed = ref(false);
  const target = useTarget();
  function clear() {
    term.value = "";
    changed.value = false;
  }
  if (target) watch(target, clear);
  watch(() => props.mode, clear);
  const active = computed(() => changed.value || !!term.value.trim());
  function match(def: ParamDefinition, alias = "") {
    if (!active.value) return true;
    const value = props.params[def.key];
    if (
      changed.value &&
      (!value || (value.source === "default" && JSON.stringify(value.value) === JSON.stringify(def.default)))
    )
      return false;
    return [def.label, def.key, alias, def.unit, def.hint, t(`parameter.module.${def.module}`, def.module)]
      .join(" ")
      .toLowerCase()
      .includes(term.value.trim().toLowerCase());
  }
  const l1Entries = computed(() => listL1Entries(props.chain).filter((e) => match(e.definition, t(e.labelKey))));
  const matchedGroups = computed(() =>
    listModuleGroups(props.chain)
      .map((g) => ({
        ...g,
        definitions: g.definitions.filter((d) =>
          match(d, d.key === "loudness.preserveInput" ? t("parameter.l1.preserve") : ""),
        ),
      }))
      .filter((g) => g.definitions.length),
  );
  // 音量旋钮可见时只在旋钮旁显示开关。单独搜到响度保护时仍可在机架编辑。
  const moduleGroups = computed(() => {
    if (!l1Entries.value.some((entry) => entry.definition.key === "loudness.targetLufs")) return matchedGroups.value;
    return matchedGroups.value
      .map((g) =>
        g.module === "loudness"
          ? { ...g, definitions: g.definitions.filter((d) => d.key !== "loudness.preserveInput") }
          : g,
      )
      .filter((g) => g.definitions.length);
  });
  const expertDefinitions = computed(() => listExpertDefinitions(props.chain).filter((d) => match(d)));
  const matches = computed(() => [
    ...l1Entries.value.map((e) => e.definition.key),
    ...matchedGroups.value.flatMap((g) => g.definitions.map((d) => d.key)),
    ...expertDefinitions.value.map((d) => d.key),
  ]);
  return { term, changed, clear, active, l1Entries, moduleGroups, expertDefinitions, matches };
}
