import type { AppView } from "../types";
import { t } from "../i18n/zh-CN";
export function steps(): { view: AppView; label: string }[] {
  return [
    { view: "import", label: t("step.import") },
    { view: "diagnosis", label: t("step.diagnosis") },
    { view: "parameter", label: t("step.parameter") },
    { view: "verify", label: t("step.verify") },
    { view: "workspace", label: t("workspace.title") },
  ];
}
