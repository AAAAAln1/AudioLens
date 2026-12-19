import { nextTick, ref, provide, inject, type InjectionKey, type Ref } from "vue";
import type { ParamModule } from "../../core/params/types";
import type { AppView } from "../types";
const key: InjectionKey<Ref<ParamModule | null>> = Symbol("moduleTarget");
export const useTarget = () => inject(key, null);
export function useModuleFocus(view: Ref<AppView>, selected: Ref<ParamModule | null>) {
  const target = ref<ParamModule | null>(null);
  provide(key, target);
  let ticket = 0;
  return async (module: ParamModule) => {
    const current = ++ticket;
    target.value = null;
    await nextTick();
    selected.value = module;
    view.value = "parameter";
    target.value = module;
    await nextTick();
    await nextTick();
    if (current !== ticket || view.value !== "parameter") return;
    const host = document.querySelector<HTMLElement>(".console__view");
    const btn = host?.querySelector<HTMLElement>('[data-module="' + module + '"] .al-unit__toggle');
    if (!host || !btn) return;
    if (btn.getAttribute("aria-expanded") === "false") btn.click();
    await nextTick();
    if (current !== ticket) return;
    host.scrollTop += btn.getBoundingClientRect().top - host.getBoundingClientRect().top - 12;
    btn.focus({ preventScroll: true });
  };
}
