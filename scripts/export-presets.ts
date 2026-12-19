import { deepStrictEqual, strictEqual } from "node:assert";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUILT_IN_PRESETS,
  PRESET_INTENSITIES,
  buildPresetState,
  validateBuiltInPresets,
} from "../src/core/params/builtin-presets";
import { deserializePreset, serializePreset, toPreset } from "../src/core/params/preset";

const directory = join(process.cwd(), "artifacts", "presets", "library");
deepStrictEqual(validateBuiltInPresets(), []);
mkdirSync(directory, { recursive: true });
const files = new Set<string>();
for (const preset of BUILT_IN_PRESETS) {
  for (const intensity of PRESET_INTENSITIES) {
    const { state, warnings } = buildPresetState(preset, intensity.id);
    deepStrictEqual(warnings, []);
    const name = `${preset.name} · ${intensity.label}档`;
    const payload = toPreset(state, name, preset.description, "default");
    const file = join(directory, `${preset.id}-${intensity.id}.json`);
    writeFileSync(file, serializePreset(payload), "utf8");
    // 用应用的导入逻辑回读磁盘文件，确保没有缺失参数或数值变化。
    const restored = deserializePreset(readFileSync(file, "utf8"));
    deepStrictEqual(restored.filledKeys, []);
    deepStrictEqual(restored.preset, payload);
    files.add(file);
  }
}
strictEqual(files.size, BUILT_IN_PRESETS.length * PRESET_INTENSITIES.length);
process.stdout.write(`[export-presets] 已导出并回读 ${files.size} 份完整预设，目录 ${directory}\n`);
