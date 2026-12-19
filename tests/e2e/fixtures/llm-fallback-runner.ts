/**
 * 端到端错误路径辅助：在 Node 侧运行 LLM 降级场景。
 */
import { createContractRequest, runContractScenario } from "../../../src/core/llm/contract";
import { createDefaultState } from "../../../src/core/params/defaults";
import { validateState } from "../../../src/core/params/validate";

/**
 * 运行并输出结果。
 */
async function main(): Promise<void> {
  const request = createContractRequest();
  const { result } = await runContractScenario("network-error", request);
  const state = createDefaultState();
  for (const key of result.changedKeys) {
    state[key] = { value: result.params[key], source: "derived", reason: result.reasons[key] ?? null };
  }
  process.stdout.write(
    JSON.stringify({
      mode: result.mode,
      warnings: result.warnings,
      valid: validateState(state).ok,
    }),
  );
}

void main();
