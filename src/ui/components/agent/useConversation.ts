import { ref, shallowRef, watch } from "vue";
import type { useAgent } from "../../../app/useAgent";

/** 仅跟随贴近底部的会话。手动展开明细或上翻时保留阅读位置。 */
export function useConversation(agent: ReturnType<typeof useAgent>) {
  const scrollHost = ref<HTMLElement | null>(null);
  const following = ref(true);
  const messages = () => agent.session.value.messages;
  const anchors = new Map<string, number>();
  const results = shallowRef(new Map<number, typeof agent.transactions.value>());

  // 事务和评估消息会在同一轮更新中依次写入，必须同步记录插入点。
  watch(
    agent.transactions,
    (transactions) => {
      const recent = transactions.slice(-3);
      const groups = new Map<number, typeof transactions>();
      for (const id of anchors.keys()) {
        if (!recent.some((item) => item.transactionId === id)) anchors.delete(id);
      }
      for (const item of recent) {
        const anchor = anchors.get(item.transactionId) ?? messages()[messages().length - 1]?.turnIndex;
        if (anchor === undefined) continue;
        anchors.set(item.transactionId, anchor);
        groups.set(anchor, [...(groups.get(anchor) ?? []), item]);
      }
      results.value = groups;
    },
    { flush: "sync" },
  );

  // 本地继续与流式候选可能先于最终回复到达，首次出现时固定它在时间线中的位置。
  const roundAnchors = new Map<string, number>();
  const groups = shallowRef(new Map<number, typeof agent.rounds.value>());
  watch(
    agent.rounds,
    (rounds) => {
      const next = new Map<number, typeof rounds>();
      const ids = new Set(rounds.map((round) => round.roundId));
      for (const id of roundAnchors.keys()) if (!ids.has(id)) roundAnchors.delete(id);
      for (const round of rounds) {
        const index = roundAnchors.get(round.roundId) ?? messages()[messages().length - 1]?.turnIndex;
        if (index === undefined) continue;
        roundAnchors.set(round.roundId, index);
        next.set(index, [...(next.get(index) ?? []), round]);
      }
      groups.value = next;
    },
    { flush: "sync" },
  );

  function trackScroll(): void {
    const host = scrollHost.value;
    if (host) following.value = host.scrollHeight - host.clientHeight - host.scrollTop <= 24;
  }

  function showLatest(): void {
    following.value = true;
    const host = scrollHost.value;
    if (host) host.scrollTop = host.scrollHeight;
  }

  function scrollToPending(): void {
    const host = scrollHost.value;
    const element = host?.querySelector<HTMLElement>('.agent-round[data-active="true"] .agent-round__diff');
    if (host && element) {
      host.scrollTop += element.getBoundingClientRect().top - host.getBoundingClientRect().top - 8;
      element.focus({ preventScroll: true });
    }
  }

  watch(
    [
      messages,
      agent.busy,
      () => agent.session.value.plan,
      agent.toolCards,
      agent.transactions,
      agent.rounds,
      agent.memoryCard,
      agent.pending,
      agent.approvals,
      agent.error,
    ],
    () => {
      if (!messages().length) following.value = true;
      if (!following.value) return;
      if (agent.pending.value) scrollToPending();
      else showLatest();
    },
    { flush: "post" },
  );

  return { scrollHost, following, results, groups, trackScroll, showLatest, scrollToPending };
}
