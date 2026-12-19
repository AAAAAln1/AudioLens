import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../../src/core/params/defaults";
import {
  addApproval,
  addEvaluation,
  addPreview,
  addToolTrace,
  appendMessage,
  createSession,
  exportSessionJson,
  restoreSession,
  setDiagnosisDigest,
  setIntent,
  setPlan,
  setStage,
} from "../../../src/core/agent/session";
import { buildPlan } from "../../../src/core/agent/planner";
import { parseIntent } from "../../../src/core/agent/intent";

describe("Agent 会话存储", () => {
  it("会话可导出与恢复，且不含音频数据", () => {
    let session = createSession(createDefaultState(), "session-test");
    const intent = parseIntent("让声音更清晰", { clarificationCount: 1 }).intent;
    if (!intent) {
      throw new Error("意图解析失败");
    }
    session = setIntent(session, intent);
    session = setPlan(session, buildPlan(intent));
    session = setDiagnosisDigest(session, { summaryCode: "REPAIRABLE", codes: ["TONE_MUD"] });
    session = appendMessage(session, { role: "user", text: "让声音更清晰", turnIndex: 1 });
    session = setStage(session, "understanding", { from: "idle", to: "understanding", reason: "开始", turnIndex: 1 });
    session = addToolTrace(session, {
      tool: "measure_audio",
      argsSummary: "fileId=current",
      resultSummary: "LUFS -16",
      ok: true,
      errorCode: null,
    });
    session = addPreview(session, { artifactId: "preview-1", paramsHash: "abc", metricsSummary: "LUFS -16" });
    session = addEvaluation(session, {
      pass: true,
      score: 1,
      issues: [],
      adjustments: [],
      confidence: 0.9,
    });
    session = addApproval(session, { token: "t1", tool: "apply_params", approved: true });
    const json = exportSessionJson(session);
    expect(json.includes("Float32Array")).toBe(false);
    const restored = restoreSession(json);
    expect(restored.sessionId).toBe("session-test");
    expect(restored.messages).toHaveLength(1);
    expect(restored.plan?.steps.length).toBeLessThanOrEqual(8);
    expect(restored.versions.schema).toBe(1);
  });

  it("包含音频数据的会话导出被拒绝", () => {
    const session = createSession(createDefaultState());
    const tampered = { ...session, samples: [new Float32Array(10)] };
    expect(() => exportSessionJson(tampered)).toThrow();
  });
});
