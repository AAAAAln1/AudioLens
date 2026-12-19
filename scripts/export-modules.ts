/**
 * 导出模块注册表到 config/modules.json。
 *
 * 用法：npm run export:modules
 */
import fs from "node:fs";
import path from "node:path";
import { MODULE_REGISTRY, REGISTRY_VERSION, validateRegistry } from "../src/core/modules/registry";

const OUTPUT = path.resolve("config/modules.json");

/**
 * 主流程。
 */
function main(): void {
  const validation = validateRegistry();
  if (!validation.ok) {
    throw new Error(`模块注册表校验失败：\n${validation.errors.join("\n")}`);
  }
  const payload = {
    registryVersion: REGISTRY_VERSION,
    modules: MODULE_REGISTRY.map((module) => ({
      id: module.id,
      name: module.name,
      stage: module.stage,
      params: [...module.params],
      requires: [...module.requires],
      conflicts: [...module.conflicts],
      cpuCost: module.cpuCost,
      latencySamples: module.latencySamples,
      deterministic: module.deterministic,
      profile: module.profile,
    })),
  };
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  process.stdout.write(`[modules] 已写入 ${payload.modules.length} 个模块 → config/modules.json\n`);
}

main();
