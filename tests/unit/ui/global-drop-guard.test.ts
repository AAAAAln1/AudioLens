// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { installGlobalDropGuard } from "../../../src/app/global-drop-guard";

/**
 * 构造带指定类型的拖拽事件。
 *
 * @param type 事件类型
 * @param types 拖拽类型
 * @returns 事件
 */
function dragEvent(type: string, types: string[]): DragEvent {
  const event = new Event(type, { cancelable: true, bubbles: true }) as DragEvent;
  Object.defineProperty(event, "dataTransfer", {
    value: { types, files: types.includes("Files") ? [{ name: "a.mp3" }] : [] },
  });
  return event;
}

describe("全局拖拽守卫", () => {
  let dispose: (() => void) | null = null;

  afterEach(() => {
    dispose?.();
    dispose = null;
  });

  it("拖入文件时阻止 dragover 与 drop 的默认行为", () => {
    dispose = installGlobalDropGuard();
    const over = dragEvent("dragover", ["Files"]);
    window.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    const drop = dragEvent("drop", ["Files"]);
    window.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
  });

  it("非文件拖拽不阻止默认行为", () => {
    dispose = installGlobalDropGuard();
    const event = dragEvent("drop", ["text/plain"]);
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("卸载后不再拦截", () => {
    dispose = installGlobalDropGuard();
    dispose();
    dispose = null;
    const event = dragEvent("drop", ["Files"]);
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});
