import { onMounted, onBeforeUnmount } from "vue";
export function useInk(redraw: () => void) {
  let observer: MutationObserver | undefined;
  onMounted(() => {
    if (typeof MutationObserver === "undefined") return;
    observer = new MutationObserver(redraw);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  });
  onBeforeUnmount(() => observer?.disconnect());
}
