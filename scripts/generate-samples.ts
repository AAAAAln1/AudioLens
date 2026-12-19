/**
 * 生成三份合成测试夹具（仅测试素材，不属于产品样片）。
 *
 * 用法：npm run samples
 * 输出：tests/fixtures/input/classroom.wav、interview.wav、voice.wav（16-bit PCM、48000 Hz）。
 */
import fs from "node:fs";
import path from "node:path";
import { encodeWav } from "../src/core/audio/wav";
import { FIXTURE_SAMPLE_RATE, syntheticFixture, type FixtureName } from "./synthetic-fixtures";

/** 输出目录。 */
const OUTPUT_DIR = path.resolve("tests/fixtures/input");

/** 需要生成的夹具。 */
const NAMES: readonly FixtureName[] = ["classroom", "interview", "voice"];

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

for (const name of NAMES) {
  const bytes = encodeWav(syntheticFixture(name), {
    sampleRate: FIXTURE_SAMPLE_RATE,
    bitDepth: 16,
    dither: "tpdf",
  });
  fs.writeFileSync(path.join(OUTPUT_DIR, `${name}.wav`), bytes);
}

process.stdout.write(`generated ${NAMES.length} sample fixtures\n`);
