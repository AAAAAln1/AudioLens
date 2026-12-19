import type { ParamState } from "../../core/params/types";
import { PARAM_SCHEMA_MAP } from "../../core/params/schema/index";
import { t } from "../i18n/zh-CN";
export function agentDiff(params: ParamState, patch: Record<string, unknown>) {
  const same: string[] = [];
  const rows = Object.entries(patch).flatMap(([key, value]) => {
    const def = PARAM_SCHEMA_MAP[key],
      old = params[key]?.value;
    if (!def || old === undefined) return [];
    if (JSON.stringify(old) === JSON.stringify(value)) {
      same.push(def.label);
      return [];
    }
    const label = def.label;
    function format(v: unknown) {
      if (typeof v === "boolean") return t(v ? "ink.on" : "ink.off");
      const unit = def?.unit && def.unit !== "—" ? " " + def.unit : "";
      return (Array.isArray(v) ? v.join(" · ") : t(`option.${String(v)}`, String(v))) + unit;
    }
    return [{ key, label, from: format(old), to: format(value) }];
  });
  return { rows, same };
}
