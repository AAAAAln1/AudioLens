import type { AgentTransaction } from "../core/agent/types";
import { AudioLensError } from "../core/errors";
import type { GatewayMessage } from "../core/llm/gateway";

const encoder = new TextEncoder();
const bytes = (messages: readonly GatewayMessage[]) => encoder.encode(JSON.stringify(messages)).byteLength;

// 为网关封装和一次协议修复留出空间。历史只按完整问答裁剪，不截断当前请求。
export function fitMessages(messages: readonly GatewayMessage[], repairing = false): GatewayMessage[] {
  const result = messages.slice();
  const reserve = repairing ? 4 : 2;
  const budget = repairing ? 64000 : 48000;
  while (result.length > reserve && (result.length > 12 + reserve || bytes(result) > budget)) {
    result.splice(1, 2);
  }
  if (bytes(result) > budget)
    throw new AudioLensError("LLM_UNAVAILABLE", "请求内容过长，请缩短本轮问题。", { status: 413 });
  return result;
}

export function safeText(text: string) {
  return text
    .replace(/(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|mnt|tmp)\/)[^\s，。；]+/gi, "[路径]")
    .replace(/\b(?:oc_sk_[\w-]+|sk-[\w-]{6,}|Bearer\s+\S+|(?:api[_-]?key|token)\s*[:=]\s*\S+)/gi, "[已隐藏]");
}

export function createDialogue() {
  let history: GatewayMessage[] = [];
  let owner = "";
  function reset() {
    history = [];
    owner = "";
  }
  function prepare(identity: string, messages: readonly GatewayMessage[]) {
    if (identity !== owner) reset();
    owner = identity;
    return [messages[0]!, ...history, messages[1]!];
  }
  function remember(identity: string, text: string, reply: string, latest?: AgentTransaction) {
    if (owner !== identity) return;
    const summary = latest?.evaluation
      ? {
          changed: latest.changeSet.slice(0, 24).map(({ key }) => key),
          result: latest.evaluation.success,
          after: latest.evaluation.after,
        }
      : undefined;
    history = history.slice(-10);
    history.push(
      { role: "user", content: safeText(text) },
      {
        role: "assistant",
        content: JSON.stringify({ reply: safeText(reply), summary }),
      },
    );
  }
  function entries(identity: string): readonly GatewayMessage[] {
    if (identity !== owner) reset();
    owner = identity;
    return history.slice();
  }
  return { prepare, remember, reset, history: entries };
}

export function providerIssue(message: string | null) {
  const status = message?.match(/HTTP (\d{3})/)?.[1];
  if (message?.includes("截断")) return "模型回复被截断，请提高模型输出上限或简化请求。";
  if (status === "413" || message?.includes("内容过长")) return "上下文过长，请缩短本轮问题。";
  if (status === "429") return "当前模型请求受限（429），请切换模型或稍后重试。";
  if (status === "401" || status === "403") return `模型认证失败（${status}），请检查密钥和订阅权限。`;
  if (status === "404") return "模型或接口不存在（404），请检查地址和模型 ID。";
  if (status === "400" || status === "422") return `模型请求被拒绝（${status}），请检查模型、思考档位与高级设置。`;
  if (status === "504" || message?.includes("超时")) return "等待模型超时，可在助手参数中延长等待时间。";
  return "";
}

export function consultationMessages(text: string): GatewayMessage[] {
  const guidance =
    "你是 AudioLens 音频顾问。当前未导入音频，仅提供中文只读咨询。可以解释原理和操作步骤，" +
    '不得声称已分析或处理音频，不得调用工具或生成操作计划。只返回 JSON 对象 {"reply":"中文回答"}。';
  return [
    { role: "system", content: guidance },
    // 部分上游中转会丢弃 system 消息（2026-12-28 实测），把同一份约束复述到用户消息里。
    { role: "user", content: `${text}\n\n${guidance}` },
  ];
}
