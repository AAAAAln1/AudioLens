import { strictEqual } from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { useAgent } from "../src/app/useAgent";
import { planSkillTurn } from "../src/core/agent/skills/registry";
import { createDefaultState } from "../src/core/params/defaults";
import { measurementFixture } from "../tests/unit/agent/measurement-fixture";

const params = createDefaultState();
const measurement = measurementFixture();
const requests = ["增强电音底鼓", "优化现场感", "去掉底噪", "控制齿音", "对齐广播播出响度", "为流媒体预留编码余量"];
const agent = useAgent({
  chain: "product",
  getParams: () => params,
  getMeasurement: () => measurement,
  getResultFingerprint: () => null,
  applyParams: async () => {
    throw new Error("只读测试不允许改写参数");
  },
  restoreParams: () => {
    throw new Error("只读测试不允许恢复参数");
  },
});
const responseMs: number[] = [];
for (const text of ["你好", "技能列表", "怎么增强电音底鼓", "如何预留编码余量"]) {
  const start = performance.now();
  await agent.submit(text);
  responseMs.push(+(performance.now() - start).toFixed(3));
}
strictEqual(agent.transactions.value.length, 0);
strictEqual(agent.session.value.messages.filter((message) => message.role === "agent").length, 4);

const count = 10000;
const start = performance.now();
let planned = 0;
for (let i = 0; i < count; i++) {
  const turn = planSkillTurn(requests[i % requests.length]!, measurement, params, "product");
  if (turn?.action) planned++;
}
const elapsedMs = +(performance.now() - start).toFixed(3);
strictEqual(planned, count);
const pass = elapsedMs <= 1000 && responseMs.every((ms) => ms <= 100);
const result = { generatedAt: new Date().toISOString(), node: process.version, responseMs, planned, elapsedMs, pass };
mkdirSync("artifacts/agent", { recursive: true });
writeFileSync("artifacts/agent/bench.json", JSON.stringify(result, null, 2) + "\n");
process.stdout.write(JSON.stringify(result) + "\n");
if (!pass) process.exitCode = 1;
