/**
 * 运行 Agent 评估集并写入 artifacts/agent/eval-report.json。
 *
 * 用法：npm run eval:agent
 */
import fs from "node:fs";
import path from "node:path";
import { runEvalSet } from "../src/core/agent/eval-set";

const OUTPUT = path.resolve("artifacts/agent/eval-report.json");

/**
 * 主流程。
 */
async function main(): Promise<void> {
  const report = await runEvalSet();
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(
    [
      `intentAccuracy=${report.metrics.intentAccuracy.toFixed(3)}`,
      `schemaValidity=${report.metrics.schemaValidity.toFixed(3)}`,
      `maxPlanSteps=${report.metrics.maxPlanSteps}`,
      `convergenceRate=${report.metrics.convergenceRate.toFixed(3)}`,
      `regressionRate=${report.metrics.regressionRate.toFixed(3)}`,
      `explanationFidelity=${report.metrics.explanationFidelity.toFixed(3)}`,
      `approvalInterception=${report.metrics.approvalInterception.toFixed(3)}`,
      `pass=${report.pass}`,
    ].join("\n"),
  );
  process.stdout.write("\n");
  if (!report.pass) {
    process.exit(1);
  }
}

void main();
