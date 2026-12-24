import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const run = promisify(execFile);
const node = process.execPath;
const script = join(process.cwd(), "scripts/live/web-layout.mjs");

test("T07 判定器脚本通过 Node 语法检查", async () => {
  const result = await run(node, ["--check", script]);
  assert.equal(result.stderr, "");
});

test("T07 缺少 dist 或浏览器时拒绝执行", async () => {
  await assert.rejects(run(node, [script]), /用法/);
});
