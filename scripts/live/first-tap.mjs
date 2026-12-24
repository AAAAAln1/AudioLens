import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hash, write } from "./io.mjs";

// 仅在隔离浏览器的开发回归中加载。直接旁读 Web Audio 的 inputs，不读混音器、Writer 或 OPFS。
export function instrument(scope, tracks) {
  const register = scope.registerProcessor.bind(scope);
  const size = 8192;
  scope.registerProcessor = (name, Processor) => {
    if (name !== "audiolens-live") return register(name, Processor);
    class Observed extends Processor {
      // 使用独立私有槽，不能与被测处理器的块池、时钟或方法同名覆盖。
      #keep = false;
      #failed = false;
      #at = 0;
      #used = 0;
      #pool = [];
      #current;
      #deliver;
      constructor(options) {
        super(options);
        const port = this.port;
        const deliver = port.postMessage.bind(port);
        const receive = port.onmessage;
        const recycle = (pcm) =>
          this.#pool.push({ packet: { firstTap: true, pcm, n: 0, start: 0 }, transfer: [pcm.buffer] });
        for (let i = 0; i < 32; i++) recycle(new Float32Array(size * 2 * tracks));
        port.onmessage = (event) => {
          if (event.data?.firstTapReturn) recycle(event.data.firstTapReturn);
          else receive.call(port, event);
        };
        // 只以实际生效回执划定半开区间。事件所在块是开始后的首块或暂停后的首个排除块。
        port.postMessage = (data, transfer) => {
          if (data?.kind === "record" && data.ok) {
            if (data.frame !== this.#at) this.#failed = true;
            this.#keep = data.index === 1;
            if (!this.#keep) this.#sendTap();
            if (data.index === 2) deliver({ firstTap: true, done: true, failed: this.#failed });
          }
          deliver(data, transfer);
        };
        this.#deliver = deliver;
      }
      #sendTap() {
        if (!this.#used) return;
        const slot = this.#current;
        slot.packet.n = this.#used;
        slot.packet.start = this.#at - this.#used;
        this.#deliver(slot.packet, slot.transfer);
        this.#current = undefined;
        this.#used = 0;
      }
      process(inputs, outputs, params) {
        const n = outputs[0][0].length;
        if (this.#used + n > size) this.#sendTap();
        this.#current ??= this.#pool.pop();
        if (n > size || !this.#current) this.#failed = true;
        if (!this.#failed) {
          // 在调用生产处理器前拷贝。单声道按 W 的通道映射等幅复制，无输入保持数字零。
          const pcm = this.#current.packet.pcm;
          for (let ch = 0; ch < tracks; ch++) {
            const left = inputs[ch]?.[0];
            const right = inputs[ch]?.[1] ?? left;
            const base = 2 * (size * ch + this.#used);
            for (let i = 0; i < n; i++) {
              pcm[base + 2 * i] = left?.[i] ?? 0;
              pcm[base + 2 * i + 1] = right?.[i] ?? 0;
            }
          }
        }
        const active = super.process(inputs, outputs, params);
        if (this.#keep && !this.#failed) this.#used += n;
        this.#at += n;
        return active;
      }
    }
    register(name, Observed);
  };
}

function install({ source }) {
  const add = Worklet.prototype.addModule;
  Worklet.prototype.addModule = async function (url, options) {
    if (/\/processor-[\w-]+\.js$/.test(String(url))) {
      const hook = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      try {
        await add.call(this, hook);
      } finally {
        URL.revokeObjectURL(hook);
      }
    }
    return add.call(this, url, options);
  };
  const Node = window.AudioWorkletNode;
  window.AudioWorkletNode = class extends Node {
    constructor(context, name, options) {
      super(context, name, options);
      if (name !== "audiolens-live") return;
      const events = [];
      let drain = Promise.resolve();
      const complete = Promise.withResolvers();
      window.takeEvidence = () => complete.promise;
      this.port.addEventListener("message", (event) => {
        const p = event.data;
        if (p?.kind === "record" && p.ok) events.push({ index: p.index, frame: p.frame });
        if (!p?.firstTap) return;
        event.stopImmediatePropagation();
        if (p.done) {
          // 完成标志先于 stop 回执到达。等主端收到回执再读取 events。
          complete.resolve(drain.then(() => ({ rate: context.sampleRate, events, failed: p.failed })));
          return;
        }
        drain = drain.then(async () => {
          const reader = new FileReader();
          const b64 = await new Promise((resolve, reject) => {
            reader.onload = () => resolve(reader.result.split(",")[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(new Blob([p.pcm]));
          });
          await window.storeFirstTap({ start: p.start, n: p.n, b64 });
          this.port.postMessage({ firstTapReturn: p.pcm }, [p.pcm.buffer]);
        });
        drain.catch(() => {});
      });
    }
  };
}

export function tapSink(out, tracks) {
  assert.ok([1, 4].includes(tracks));
  const folder = join(out, "first-tap");
  mkdirSync(folder);
  const files = [];
  const spans = [];
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    for (const file of files) closeSync(file.fd);
  }
  try {
    for (let i = 0; i < tracks; i++) {
      const name = `raw${i + 1}.f32le`;
      files.push({ name, fd: openSync(join(folder, name), "wx"), digest: createHash("sha256") });
    }
  } catch (error) {
    close();
    throw error;
  }
  return {
    close,
    append({ start, n, b64 }) {
      assert.ok(!closed && Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(start + n));
      assert.ok(Number.isInteger(n) && n > 0 && n <= 8192 && typeof b64 === "string" && b64.length <= 349528);
      const block = Buffer.from(b64, "base64");
      assert.equal(block.length, tracks * 8192 * 8);
      const last = spans.at(-1);
      assert.ok(!last || start >= last.end, "第一取点帧号倒退");
      if (last?.end === start) last.end += n;
      else spans.push({ start, end: start + n });
      for (const [i, file] of files.entries()) {
        const pcm = block.subarray(i * 65536, i * 65536 + n * 8);
        writeFileSync(file.fd, pcm);
        file.digest.update(pcm);
      }
    },
    finish({ rate, events, failed }) {
      close();
      assert.equal(failed, false, "第一取点缓存溢出或帧号失配");
      assert.ok([44100, 48000, 96000].includes(rate));
      assert.deepEqual(
        events.map((e) => e.index),
        [1, 0, 1, 2],
        "缺少录音、暂停、继续或停止的真实回执",
      );
      const expected = [0, 2].map((i) => ({ start: events[i].frame, end: events[i + 1].frame }));
      assert.deepEqual(spans, expected, "取点与录音生效区间不符");
      const frames = String(spans.reduce((sum, s) => sum + s.end - s.start, 0));
      const raw = files.map(({ name, digest }) => ({ name, sha256: digest.digest("hex"), bytes: Number(frames) * 8 }));
      const summary = {
        source: "AudioWorklet.inputs",
        instrumented: true,
        script: hash(new URL(import.meta.url)),
        rate,
        frames,
        spans,
        raw,
      };
      write(join(out, "first-tap.json"), summary);
      return summary;
    },
  };
}

export async function firstTap(page, out, tracks) {
  const sink = tapSink(out, tracks);
  page.once("close", sink.close);
  await page.exposeBinding("storeFirstTap", ({ frame }, block) => {
    assert.equal(frame, page.mainFrame());
    sink.append(block);
  });
  await page.addInitScript(install, { source: `(${instrument.toString()})(globalThis,${tracks})` });
  return async () => {
    const info = await page.evaluate(() => {
      if (!window.takeEvidence) throw Error("未捕获工作线程");
      return Promise.race([
        window.takeEvidence(),
        new Promise((_, reject) => setTimeout(() => reject(Error("第一取点未完成")), 15000)),
      ]);
    });
    return sink.finish(info);
  };
}
