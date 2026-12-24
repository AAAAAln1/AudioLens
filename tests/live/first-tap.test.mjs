import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { instrument, tapSink } from "../../scripts/live/first-tap.mjs";

function output(t, channels) {
  const path = mkdtempSync(join(tmpdir(), "audiolens-tap-"));
  const sink = tapSink(path, channels);
  t.after(() => {
    sink.close();
    rmSync(path, { recursive: true, force: true });
  });
  return { path, sink };
}

test("按原生回执对齐首个 PCM，跳过暂停，输入被后续处理覆盖也不影响对照", (t) => {
  const { path, sink } = output(t, 4);
  const commands = new Map([
    [17, 1],
    [8319, 0],
    [8542, 1],
    [9055, 2],
  ]);
  let observed, failed;
  const events = [];
  const scope = {
    registerProcessor: (id, fn) => {
      observed = fn;
    },
  };
  instrument(scope, 4);
  class Processor {
    pool = [{ packet: { block: new Float32Array(2048) } }];
    current = "production";
    offset = 0;
    port = {
      onmessage: () => {},
      postMessage: (message) => {
        if (message.done) failed = message.failed;
        else if (message.firstTap) {
          const { start, n, pcm } = message;
          sink.append({ start, n, b64: Buffer.from(pcm.buffer).toString("base64") });
          this.port.onmessage({ data: { firstTapReturn: pcm } });
        } else events.push({ index: message.index, frame: message.frame });
      },
    };
    process(inputs, outputs) {
      assert.equal(this.pool[0].packet.block.length, 2048);
      assert.equal(this.current, "production");
      const index = commands.get(this.offset);
      if (index !== undefined) this.port.postMessage({ kind: "record", index, frame: this.offset, ok: true });
      inputs[0][0].fill(-999);
      this.offset += outputs[0][0].length;
      return true;
    }
  }
  scope.registerProcessor("audiolens-live", Processor);
  const audio = new observed();
  for (const n of [17, 2048, 2048, 2048, 2048, 110, 223, 513, 127]) {
    const left = Float32Array.from({ length: n }, (_, i) => audio.offset + i);
    const right = new Float32Array(n).fill(-1);
    assert.equal(audio.process([[left, right], [right], [], [left]], [[new Float32Array(n)]]), true);
  }
  const info = sink.finish({ rate: 48000, events, failed });
  assert.equal(info.frames, "8815");
  for (const [i, file] of info.raw.entries()) {
    const bytes = readFileSync(join(path, "first-tap", file.name));
    assert.equal(bytes.length, 8815 * 8);
    for (let j = 0; j < 8815; j++) {
      const source = j < 8302 ? j + 17 : j + 240;
      assert.equal(bytes.readFloatLE(j * 8), [source, -1, 0, source][i]);
      assert.equal(bytes.readFloatLE(j * 8 + 4), [-1, -1, 0, source][i]);
    }
  }
});

test("首个 PCM 采集拒绝重复帧、短块、缺帧及缓存溢出", (t) => {
  const { sink } = output(t, 1);
  const packet = { n: 127, start: 2, b64: Buffer.alloc(65536).toString("base64") };
  assert.throws(() => sink.append({ ...packet, b64: "" }));
  assert.throws(() => sink.append({ ...packet, n: 8193 }));
  sink.append(packet);
  assert.throws(() => sink.append(packet), /倒退/);
  const events = [1, 0, 1, 2].map((index, i) => ({ index, frame: [2, 129, 135, 200][i] }));
  assert.throws(() => sink.finish({ rate: 48000, events, failed: true }), /缓存溢出/);
  assert.throws(() => sink.finish({ rate: 48000, events, failed: false }), /区间不符/);
});
