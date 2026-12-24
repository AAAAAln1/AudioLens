import { createRequire } from "node:module";
import { basename } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

// node scripts/live/stage.mjs exec L07 cargo run --manifest-path native/Cargo.toml --bin audiolens-pipe-guard --offline --locked -- build-addon
const addon = fileURLToPath(new URL("../../native/target/release/audiolens-pipe-guard.node", import.meta.url));
const require = createRequire(import.meta.url);
const slots = 32;
// 限制每轮单连接占用，给并发读写留出内核缓冲余量。
const chunkSize = 16384;

function denied() {
  return Object.assign(new Error("PERMISSION_DENIED"), { code: "PERMISSION_DENIED", ipcCode: "PERMISSION_DENIED" });
}

// startIpc 注册 connection 后调用，替换整个 listen 等待块。退出时调用返回值的 close()。
// server 仅分发事件，不能再调用 listen。打包时 addonPath 必须来自可信安装清单。
export function listenGuardedPipe(server, pipe, addonPath = addon) {
  if (process.platform !== "win32" || server?.listening !== false || typeof pipe !== "string" || pipe.length > 100)
    throw denied();
  let io;
  try {
    if (!/^[a-z]:[\\/]/i.test(addonPath) || basename(addonPath) !== "audiolens-pipe-guard.node") throw denied();
    io = require(addonPath)(Buffer.from(pipe));
    if (typeof io !== "function") throw denied();
  } catch {
    throw denied();
  }

  const clients = new Map();
  const input = Buffer.alloc(chunkSize + 2);
  const output = Buffer.alloc(chunkSize + 2);
  const stop = Buffer.alloc(2);
  let timer;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    try {
      io(stop);
    } finally {
      for (const socket of clients.values()) socket.destroy();
      clients.clear();
    }
  }

  function fail() {
    if (closed) return;
    close();
    server.emit("error", denied());
  }

  function call(frame) {
    try {
      const result = io(frame);
      if (Number.isInteger(result) && result !== -1) return result;
    } catch {
      // 扩展异常和返回值异常均关闭整组句柄。
    }
    fail();
    return -1;
  }

  class PipeSocket extends Duplex {
    blocked = false;
    pending = null;

    constructor(index) {
      super({ allowHalfOpen: false, highWaterMark: 65536 });
      this.index = index;
      this.once("finish", () => this.destroy());
    }

    _read() {
      this.blocked = false;
    }

    _write(data, encoding, done) {
      this.pending = { data, done };
      this.flushPending();
    }

    flushPending() {
      if (!this.pending || this.destroyed || closed) return;
      const { data, done } = this.pending;
      const size = Math.min(chunkSize, data.length);
      output[0] = 2;
      output[1] = this.index;
      data.copy(output, 2, 0, size);
      const n = size ? call(output.subarray(0, size + 2)) : 0;
      if (n < 0) return this.destroy();
      if (n < data.length) {
        this.pending.data = data.subarray(n);
        return;
      }
      this.pending = null;
      done();
    }

    _destroy(error, done) {
      if (clients.get(this.index) === this) {
        clients.delete(this.index);
        if (!closed) call(Buffer.from([3, this.index]));
      }
      const pending = this.pending;
      this.pending = null;
      pending?.done(error ?? denied());
      done(error);
    }
  }

  function pump() {
    for (let i = 0; i < slots && !closed; i++) {
      const socket = clients.get(i);
      socket?.flushPending();
      if (closed || socket?.destroyed || socket?.blocked || socket?.pending) continue;
      input[0] = 1;
      input[1] = i;
      const result = call(input);
      if (result === 1 && !socket) {
        const client = new PipeSocket(i);
        clients.set(i, client);
        server.emit("connection", client);
      } else if (result === 2) {
        clients.delete(i);
        socket?.destroy();
      } else if (result >= 3 && result <= chunkSize + 3 && socket) {
        // 下一次读取会覆盖共享缓冲区，不能向上层泄露其视图。
        socket.blocked = !socket.push(Buffer.from(input.subarray(2, result - 1)));
      } else if (result !== 0) return fail();
    }
    if (!closed) timer = setTimeout(pump, clients.size ? 1 : 10);
  }

  timer = setTimeout(pump, 0);
  return { close };
}
