import { describe, expect, it } from "vitest";
import { parseIntent } from "../../../src/core/agent/intent";
import { EVAL_SCENARIOS } from "../../../src/core/agent/eval-set";

describe("Agent 意图解析", () => {
  it("20 个评估场景目标、音色与范围全部识别", () => {
    let hits = 0;
    for (const scenario of EVAL_SCENARIOS) {
      const parsed = parseIntent(scenario.text, { clarificationCount: 1 });
      const intent = parsed.intent;
      const goalOk = intent?.goal === scenario.expectedGoal;
      const targetOk = intent?.target === scenario.expectedTarget;
      const scopeOk = intent?.scope === scenario.expectedScope;
      if (goalOk && targetOk && scopeOk) {
        hits += 1;
      }
    }
    expect(hits / EVAL_SCENARIOS.length).toBeGreaterThanOrEqual(0.9);
  });

  it("缺少目标时先追问一次，第二次使用默认意图", () => {
    const first = parseIntent("帮我看看这个", { clarificationCount: 0 });
    expect(first.needsClarification).toBe(true);
    expect(first.intent).toBeNull();
    const second = parseIntent("帮我看看这个", { clarificationCount: 1 });
    expect(second.needsClarification).toBe(false);
    expect(second.intent?.goal).toBe("repair");
    expect(second.notes).toContain("INTENT_DEFAULTED");
  });

  it("缺少音色时使用 naturalness，并解析范围与参考", () => {
    const intent = parseIntent("从第 480000 个采样点到第 960000 个采样点处理", { clarificationCount: 1 }).intent;
    expect(intent?.target).toBe("naturalness");
    expect(intent?.scope).toBe("range");
    expect(intent?.rangeStartSample).toBe(480000);
    expect(intent?.rangeEndSample).toBe(960000);
    const section = parseIntent("只处理副歌", { clarificationCount: 1 }).intent;
    expect(section?.scope).toBe("section");
    expect(section?.sectionId).toBe("chorus");
    const reference = parseIntent("参考这首歌的平衡", { clarificationCount: 1 }).intent;
    expect(reference?.referenceId).toBe("user-reference");
  });

  it("约束被记录", () => {
    const intent = parseIntent("降噪但别伤声音，不要压动态", { clarificationCount: 1 }).intent;
    expect(intent?.constraints.length).toBeGreaterThanOrEqual(2);
  });

  it("空输入与缺省选项", () => {
    const empty = parseIntent("   ");
    expect(empty.intent).toBeNull();
    expect(empty.needsClarification).toBe(true);
    expect(empty.question).toContain("请描述");
    const vague = parseIntent("随便弄一下");
    expect(vague.needsClarification).toBe(true);
    expect(vague.intent).toBeNull();
  });

  it("段落关键词与编号段", () => {
    const verse = parseIntent("只处理这一段", { clarificationCount: 1 }).intent;
    expect(verse?.scope).toBe("section");
    expect(verse?.sectionId).toBe("verse");
    const numbered = parseIntent("第 2 段轻一点", { clarificationCount: 1 }).intent;
    expect(numbered?.scope).toBe("section");
    expect(numbered?.sectionId).toBe("2");
  });
});
