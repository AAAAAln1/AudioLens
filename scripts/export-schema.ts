/**
 * 导出参数 Schema 到 docs/params-schema.json。
 *
 * 结构：{ schemaVersion: 2, generatedFrom: "src/core/params/schema/index.ts", params: [...] }
 * 参数按 key 字典序排序；文件为 2 空格缩进、末尾换行。
 *
 * 用法：npm run export:schema
 */
import fs from "node:fs";
import path from "node:path";
import { PARAM_SCHEMA } from "../src/core/params/schema/index";
import { createDefaultState } from "../src/core/params/defaults";
import { validateState } from "../src/core/params/validate";

const OUTPUT = path.resolve("docs/params-schema.json");
const MAX_BYTES = 1048576;
const MIN_PARAMS = 60;

/**
 * 导出并自校验参数 Schema。
 */
function main(): void {
  const params = [...PARAM_SCHEMA]
    .sort((a, b) => {
      if (a.key < b.key) {
        return -1;
      }
      if (a.key > b.key) {
        return 1;
      }
      return 0;
    })
    .map((definition) => ({
      key: definition.key,
      module: definition.module,
      label: definition.label,
      type: definition.type,
      min: definition.min ?? null,
      max: definition.max ?? null,
      step: definition.step ?? null,
      options: definition.options ? [...definition.options] : null,
      default: definition.default,
      unit: definition.unit,
      tier: definition.tier,
      hint: definition.hint,
      impact: definition.impact,
    }));

  const payload = {
    schemaVersion: 2,
    generatedFrom: "src/core/params/schema/index.ts",
    params,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;

  const parsed = JSON.parse(text) as typeof payload;
  if (parsed.schemaVersion !== 2 || !Array.isArray(parsed.params) || parsed.params.length < MIN_PARAMS) {
    throw new Error(`参数 Schema 自校验失败：需要 schemaVersion=2 且参数 ≥ ${MIN_PARAMS}`);
  }
  const validation = validateState(createDefaultState());
  if (!validation.ok) {
    throw new Error(`默认状态校验失败：${validation.code} ${validation.message}`);
  }

  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, text, "utf8");
  const size = fs.statSync(OUTPUT).size;
  if (size > MAX_BYTES) {
    throw new Error(`参数 Schema 超过 ${MAX_BYTES} 字节：${size}`);
  }
  process.stdout.write(`[schema] 已写入 ${params.length} 个参数，${size} 字节 → docs/params-schema.json\n`);
}

main();
