import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { frame } from "./native-recording.mjs";

// 只观察服务器发往每个授权页面的事件。HTTP 和 WebSocket 到达先后不固定。
export function watchApplied(page, origin, errors, timeout = 10000) {
  const cache = new Map();
  const waiting = new Map();
  const url = origin.replace("http:", "ws:") + "/api/live/v1/events";
  let sockets = 0;
  page.on("websocket", (socket) => {
    if (socket.url() !== url) {
      errors.push("unexpected-socket");
      return;
    }
    sockets++;
    if (sockets > 1) errors.push("duplicate-socket");
    socket.on("framereceived", ({ payload }) => {
      try {
        const event = JSON.parse(payload.toString());
        if (event.kind !== "applied") return;
        const receipt = event.payload;
        assert.ok(receipt?.status === "applied" && typeof receipt.requestId === "string");
        assert.match(receipt.requestId, /^[a-zA-Z0-9_-]{1,80}$/);
        assert.ok(Number.isSafeInteger(event.sequence) && event.sequence > 0);
        assert.equal(receipt.epoch, event.epoch);
        assert.equal(receipt.revision, event.revision);
        assert.ok(frame(event.frame) && receipt.appliedFrame === event.frame);
        const old = cache.get(receipt.requestId);
        if (old) assert.deepEqual(event, old);
        else {
          if (cache.size >= 32) cache.delete(cache.keys().next().value);
          cache.set(receipt.requestId, event);
        }
        waiting.get(receipt.requestId)?.(event);
      } catch {
        errors.push("invalid-applied-event");
      }
    });
  });
  return (id) => {
    if (cache.has(id)) return Promise.resolve(cache.get(id));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(Error("APPLIED_TIMEOUT"));
      }, timeout);
      waiting.set(id, (event) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(event);
      });
    });
  };
}

export async function parameterReceipt(listeners, request, before, status, body) {
  const { requestId, epoch, baseRevision, args } = request;
  const effectiveValues = Object.fromEntries(args.edits.map(({ param, value }) => [param, value]));
  assert.ok((listeners.length === 2 && status === 202) || (listeners.length === 2 && status === 200));
  if (status === 202) assert.equal(body, undefined);
  const [a, b] = await Promise.all(listeners.map((listen) => listen(requestId)));
  assert.ok(isDeepStrictEqual(a, b), "两个页面的生效事件不一致");
  assert.ok(a.sequence > before.sequence && BigInt(a.frame) >= BigInt(before.frame));
  const receipt = {
    status: "applied",
    requestId,
    epoch,
    revision: baseRevision + 1,
    appliedFrame: a.frame,
    effectiveValues,
  };
  assert.deepEqual(a.payload, receipt);
  if (status === 200) assert.deepEqual(body, receipt);
  return receipt;
}
