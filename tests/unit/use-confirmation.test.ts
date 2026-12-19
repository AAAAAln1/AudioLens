import { describe, expect, it, vi } from "vitest";
import { useConfirmation, type Confirmation } from "../../src/app/useConfirmation";

const replace: Confirmation = { kind: "replace", previousName: "classroom.wav", name: "voice.wav" };
const reset: Confirmation = { kind: "reset", name: "classroom.wav" };

describe("useConfirmation", () => {
  it("并发请求立即返回 false，不覆盖或提前结束首个请求", async () => {
    const { pending, ask, settle } = useConfirmation();
    expect(pending.value).toBeNull();
    const answered = vi.fn();
    const first = ask(replace);
    void first.then(answered);

    await expect(Promise.all([ask(reset), ask(replace)])).resolves.toEqual([false, false]);
    expect(pending.value).toEqual(replace);
    expect(answered).not.toHaveBeenCalled();

    settle(true);
    await expect(first).resolves.toBe(true);
    expect(pending.value).toBeNull();
  });

  it.each([true, false])("settle(%s) 清空待办，重复应答不影响下一轮", async (answer) => {
    const { pending, ask, settle } = useConfirmation();
    const first = ask(reset);
    expect(pending.value).toEqual(reset);
    settle(answer);
    expect(pending.value).toBeNull();
    settle(!answer);
    await expect(first).resolves.toBe(answer);

    const overwrite: Confirmation = { kind: "overwrite", name: "人声预设" };
    const next = ask(overwrite);
    expect(pending.value).toEqual(overwrite);
    settle(!answer);
    await expect(next).resolves.toBe(!answer);
    expect(pending.value).toBeNull();
  });
});
