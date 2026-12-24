import fs from "node:fs";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { read, safe, write } from "./io.mjs";
import { check } from "./verify.mjs";

// 同步验证器按块读取，避免把整个录音或构建产物载入内存。
export function evidenceReader(directory) {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  return (relative) => {
    const file = safe(directory, relative);
    check(fs.lstatSync(file).isFile(), "证据必须是普通文件 " + relative);
    const fd = fs.openSync(file, "r");
    try {
      const before = fs.fstatSync(fd, { bigint: true });
      const hash = createHash("sha256");
      let bytes = 0;
      for (;;) {
        const count = fs.readSync(fd, buffer, 0, buffer.length, null);
        if (!count) break;
        hash.update(buffer.subarray(0, count));
        bytes += count;
      }
      const after = fs.lstatSync(file, { bigint: true });
      check(
        after.isFile() &&
          before.dev === after.dev &&
          before.ino === after.ino &&
          before.size === BigInt(bytes) &&
          after.size === before.size &&
          before.mtimeNs === after.mtimeNs,
        "读取时证据发生变化 " + relative,
      );
      return { path: relative, bytes, sha256: hash.digest("hex") };
    } finally {
      fs.closeSync(fd);
    }
  };
}

function snapshot(directory, roots) {
  check(Array.isArray(roots) && roots.length, "请指定 review 或 native-builds 下的证据目录");
  const seen = new Set();
  const files = [];
  function visit(relative) {
    check(!relative.includes("\\") && !/[. ](?:\/|$)/.test(relative), "关联路径无效 " + relative);
    const file = safe(directory, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    check(stat.isDirectory() || stat.isFile(), "关联证据含链接或特殊文件 " + relative);
    // 文件标识同时拦截重叠目录、大小写别名和硬链接重复。
    const key = `${stat.dev}:${stat.ino}`;
    check(!seen.has(key), "重复关联 " + relative);
    seen.add(key);
    if (stat.isFile()) files.push(relative);
    else for (const name of fs.readdirSync(file)) visit(`${relative}/${name}`);
  }
  for (const root of roots) {
    check(typeof root === "string" && /^(review|native-builds)\/.+/.test(root), "关联路径越界");
    check(fs.lstatSync(safe(directory, root)).isDirectory(), "只能关联目录 " + root);
    const count = files.length;
    visit(root);
    check(files.length > count, "关联目录为空 " + root);
  }
  return files.sort().map(evidenceReader(directory));
}

export function linkEvidence(directory, prefix, args, assertWritable) {
  const file = safe(directory, prefix + "LINKS.json");
  check(!fs.lstatSync(file, { throwIfNoEntry: false }), "该尝试已关联证据");
  const roots = args.map((arg) => arg.replaceAll("\\", "/")).sort();
  const evidence = snapshot(directory, roots);
  // 大文件读取期间可能已开启下一轮或结束当前轮。
  assertWritable();
  // 全部目录校验成功后才以 wx 一次写入，禁止覆盖历史清单。
  write(file, { prefix, roots, evidence });
  return evidence.length;
}

export function verifyLinks(directory, prefix) {
  const file = safe(directory, prefix + "LINKS.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  check(stat.isFile(), "关联清单无效");
  const links = read(file);
  check(links.prefix === prefix && equal(links.evidence, snapshot(directory, links.roots)), "关联证据清单或散列不符");
  return links.evidence;
}
