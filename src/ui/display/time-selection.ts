import type { VisualizationState } from "../../core/visual/types";
export function timeSelection(
  state: () => VisualizationState,
  total: () => number,
  span: () => number,
  seek: (n: number) => void,
  select: (a: number, b: number) => void,
) {
  let anchor = -1,
    focus = -1;
  const reset = () => {
    anchor = -1;
    focus = -1;
  };
  function key(event: KeyboardEvent) {
    if (event.isComposing || event.defaultPrevented) return;
    const s = state();
    const k = event.key;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(k)) return;
    event.preventDefault();
    const step = Math.max(1, Math.round(span() / 500));
    const move = (x: number) =>
      k === "Home"
        ? 0
        : k === "End"
          ? total()
          : Math.max(0, Math.min(total(), x + (k === "ArrowRight" ? step : -step)));
    if (!event.shiftKey) {
      reset();
      seek(move(s.playheadSample));
      return;
    }
    if (
      anchor < 0 ||
      Math.min(anchor, focus) !== s.selectionStartSample ||
      Math.max(anchor, focus) !== s.selectionEndSample
    ) {
      anchor = s.playheadSample;
      focus = anchor;
      if (s.selectionEndSample > s.selectionStartSample && s.selectionEndSample - s.selectionStartSample < total()) {
        const right = k === "ArrowRight" || k === "End";
        anchor = right ? s.selectionStartSample : s.selectionEndSample;
        focus = right ? s.selectionEndSample : s.selectionStartSample;
      }
    }
    focus = move(focus);
    select(Math.min(anchor, focus), Math.max(anchor, focus));
  }
  return { reset, key };
}
