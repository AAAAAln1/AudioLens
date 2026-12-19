import { shallowRef } from "vue";

export interface Confirmation {
  readonly kind: "replace" | "reset" | "overwrite";
  readonly name: string;
  readonly previousName?: string;
}

/** 每个工作台只允许一个待确认操作，关闭和卸载均按取消处理。 */
export function useConfirmation() {
  const pending = shallowRef<Confirmation | null>(null);
  let resolve: ((confirmed: boolean) => void) | undefined;

  function ask(request: Confirmation): Promise<boolean> {
    if (pending.value) return Promise.resolve(false);
    return new Promise((accept) => {
      resolve = accept;
      pending.value = request;
    });
  }

  function settle(confirmed: boolean): void {
    const accept = resolve;
    resolve = undefined;
    pending.value = null;
    accept?.(confirmed);
  }

  return { pending, ask, settle };
}
