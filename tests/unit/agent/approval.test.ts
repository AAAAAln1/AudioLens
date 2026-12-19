/**
 * 破坏性操作审批：令牌、TTL、参数绑定与摘要。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APPROVAL_TTL_MS,
  createApprovalRequest,
  createApprovalToken,
  describeDestructive,
  hashArgs,
  isApprovalActive,
} from "../../../src/app/agent-approval";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("hashArgs", () => {
  it("键顺序无关且支持数组与嵌套对象", () => {
    expect(hashArgs({ a: 1, b: [1, 2] })).toBe(hashArgs({ b: [1, 2], a: 1 }));
    expect(hashArgs({ nested: { x: true } })).not.toBe(hashArgs({ nested: { x: false } }));
    expect(hashArgs({ list: [1, [2, 3]] })).toMatch(/^[0-9a-f]+$/);
  });

  it("undefined 值稳定序列化为 null", () => {
    expect(hashArgs({ a: undefined })).toBe(hashArgs({ a: null }));
  });
});

describe("createApprovalToken", () => {
  it("优先使用注入生成器", () => {
    expect(createApprovalToken(() => "token-fixed")).toBe("token-fixed");
  });

  it("crypto.randomUUID 缺失时回退高熵随机串", () => {
    vi.stubGlobal("crypto", {});
    const token = createApprovalToken();
    expect(token).toMatch(/^tok-[a-z0-9]+-[a-z0-9]+$/);
    expect(createApprovalToken()).not.toBe(token);
  });
});

describe("createApprovalRequest / isApprovalActive", () => {
  it("记录参数哈希、TTL 与初始状态", () => {
    const now = 1_700_000_000_000;
    const request = createApprovalRequest("export_audio", { format: "wav" }, "导出", now, "token-1");
    expect(request.argsHash).toBe(hashArgs({ format: "wav" }));
    expect(request.requestedAt).toBe(new Date(now).toISOString());
    expect(request.expiresAt).toBe(now + APPROVAL_TTL_MS);
    expect(request.consumed).toBe(false);
    expect(request.decision).toBeNull();
    expect(isApprovalActive(request, now)).toBe(true);
    expect(isApprovalActive(request, request.expiresAt)).toBe(true);
    expect(isApprovalActive(request, request.expiresAt + 1)).toBe(false);
  });

  it("已消费或已决策后不再有效", () => {
    const request = createApprovalRequest("export_audio", {}, "导出", 0, "token-1");
    expect(isApprovalActive({ ...request, consumed: true }, 0)).toBe(false);
    expect(isApprovalActive({ ...request, decision: "rejected" }, 0)).toBe(false);
  });
});

describe("describeDestructive", () => {
  it("已知工具使用说明并拼接基本参数", () => {
    const text = describeDestructive("export_audio", {
      format: "wav",
      bitDepth: 24,
      normalize: true,
      channels: [1, 2],
      meta: { a: 1 },
      approvalToken: "secret",
    });
    expect(text).toContain("format=wav");
    expect(text).toContain("bitDepth=24");
    expect(text).toContain("normalize=true");
    expect(text).toContain("channels=[2]");
    expect(text).toContain("meta={…}");
    expect(text).not.toContain("approvalToken");
  });

  it("未知工具回退工具名，空参数不添加括号", () => {
    expect(describeDestructive("unknown_tool", {})).toBe("unknown_tool");
  });
});
