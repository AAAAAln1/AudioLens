import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { test } from "node:test";
import { listenGuardedPipe } from "../../scripts/live/pipe-guard.mjs";

const name = () => `\\\\.\\pipe\\AudioLens.Test.${randomBytes(8).toString("hex")}`;
const denied = { code: "PERMISSION_DENIED" };
// 允许单独核验尚未替换默认产物的本地构建。
const addon = process.argv.find((arg) => arg.startsWith("--addon="))?.slice(8);

test("拒绝非产品名称、路径嵌套和缺失扩展", () => {
  const server = net.createServer();
  const pipe = name();
  for (const invalid of [null, "", "other", `${pipe}\\child`, `${pipe}\0`, `${pipe}\n`, pipe.slice(1)]) {
    assert.throws(() => listenGuardedPipe(server, invalid, addon), denied);
  }
  assert.throws(() => listenGuardedPipe(server, pipe, "./missing-pipe-guard.node"), denied);
  assert.equal(server.listening, false);
});

function echo(t, pipe) {
  const server = net.createServer((socket) => socket.on("data", (data) => socket.write(data)));
  const binding = listenGuardedPipe(server, pipe, addon);
  t.after(() => binding.close());
  return binding;
}

async function roundTrip(pipe, bytes, stride = bytes.length) {
  const client = net.connect(pipe);
  let received = 0;
  client.setTimeout(2000, () => client.destroy(new Error(`收包超时 ${received}/${bytes.length}`)));
  try {
    await once(client, "connect");
    for (let offset = 0; offset < bytes.length; offset += stride) {
      client.write(bytes.subarray(offset, offset + stride));
    }
    const parts = [];
    for await (const chunk of client) {
      parts.push(chunk);
      received += chunk.length;
      if (received >= bytes.length) break;
    }
    assert.deepEqual(Buffer.concat(parts), bytes);
  } finally {
    client.destroy();
  }
}

test("独占绑定，冲突后首实例仍可用，关闭后可重新绑定", { timeout: 5000 }, async (t) => {
  const pipe = name();
  const binding = echo(t, pipe);
  assert.throws(() => listenGuardedPipe(net.createServer(), pipe, addon), denied);
  await roundTrip(pipe, Buffer.from("hello\n"));
  binding.close();
  binding.close();
  echo(t, pipe);
  await roundTrip(pipe, Buffer.from("again\n"));
});

test("并发分块回写互不混流，断开后复用实例", { timeout: 10000 }, async (t) => {
  const pipe = name();
  echo(t, pipe);
  for (let i = 0; i < 6; i++) {
    await Promise.all(Array.from({ length: 8 }, () => roundTrip(pipe, randomBytes(131073), i % 2 ? 16384 : undefined)));
  }
});

test("关闭后既有连接终止，新连接不可用", { timeout: 5000 }, async (t) => {
  const pipe = name();
  const binding = echo(t, pipe);
  const client = net.connect(pipe);
  t.after(() => client.destroy());
  await once(client, "connect");
  client.write("ok");
  await once(client, "data");
  const end = new Promise((resolve) => client.once("close", resolve));
  client.on("error", () => {});
  binding.close();
  await end;
  const next = net.connect(pipe);
  t.after(() => next.destroy());
  await assert.rejects(once(next, "connect"), { code: "ENOENT" });
});
