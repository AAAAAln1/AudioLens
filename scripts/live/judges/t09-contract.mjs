import { isDeepStrictEqual as equal } from "node:util";
import { EvidenceError, requireObject } from "./errors.mjs";

export function need(ok, path) {
  if (!ok) throw new EvidenceError("INVALID_EVIDENCE", "缺失、冲突或不完整的观测", `T09.${path}`);
}
export function record(x, keys, path) {
  requireObject(x, path);
  const fields = keys.split(" ");
  need(Object.keys(x).length === fields.length && fields.every((k) => Object.hasOwn(x, k)), path);
}
export function text(s) {
  return typeof s === "string" && !!s.trim();
}
export function uint(n) {
  return Number.isSafeInteger(n) && n >= 0;
}
export function array(a, n) {
  return Array.isArray(a) && (n === undefined ? a.length > 0 : a.length === n);
}
export function time(t) {
  return Number.isFinite(t) && t >= 0 && t <= Number.MAX_SAFE_INTEGER;
}

// 序号、相对单调毫秒、epoch、连续会话帧、事件类型、载荷。只允许被判据消费的事件。
export function trace(row, check) {
  const path = row.id;
  need(array(row.events), path);
  const remaining = new Map();
  let last = { at: 0, epoch: 0, frame: 0 };
  for (const [i, item] of row.events.entries()) {
    need(array(item, 6), path);
    const [seq, at, epoch, frame, kind, value] = item;
    need(
      seq === i + 1 &&
        time(at) &&
        at >= last.at &&
        uint(epoch) &&
        epoch >= last.epoch &&
        uint(frame) &&
        frame >= last.frame &&
        text(kind),
      path,
    );
    last = { seq, at, epoch, frame, kind, value };
    if (!remaining.has(kind)) remaining.set(kind, []);
    remaining.get(kind).push(last);
  }
  function take(kind, n = 1) {
    const matches = remaining.get(kind) ?? [];
    need(array(matches, n), `${path}.${kind}`);
    remaining.delete(kind);
    return matches;
  }
  function one(kind, ...expected) {
    const [event] = take(kind);
    if (expected.length) need(equal(event.value, expected[0]), `${path}.${kind}`);
    return event;
  }
  function before(...events) {
    for (let i = 1; i < events.length; i++) need(events[i - 1].seq < events[i].seq, `${path}.order`);
  }
  const start = one("baseline"),
    inject = one("inject", row.fault),
    end = one("finish");
  before(start, inject, end);
  for (const [seq] of row.events.slice(1, inject.seq - 1))
    need(
      [
        "ownership",
        "recordStart",
        "activeGraph",
        "queueCursors",
        "micOpen",
        "configWrite",
        "systemWrite",
        "unmute",
        "speakerOpen",
      ].includes(row.events[seq - 1][4]),
      path,
    );
  need(start.seq === 1 && start.at === 0 && inject.at > 0 && end.seq === row.events.length && end.at > inject.at, path);
  for (const e of [start, end]) {
    record(e.value, "mic config output mute", path);
    need(
      typeof e.value.mic === "boolean" &&
        text(e.value.config) &&
        text(e.value.output) &&
        typeof e.value.mute === "boolean",
      path,
    );
  }
  const unsafe = ["micOpen", "configWrite", "systemWrite", "unmute", "speakerOpen"];
  check(
    "unsafeActions",
    unsafe.reduce((n, k) => n + take(k, remaining.get(k)?.length ?? 0).length, 0),
  );
  check("micOrConfigChanged", Number(start.value.mic || end.value.mic || end.value.config !== start.value.config));
  function deadline(name, a, b, ms) {
    before(a, b);
    check(name, b.at - a.at, ms);
  }
  function finish(route = false) {
    need(remaining.size === 0, `${path}.${[...remaining.keys()].join(",")}`);
    if (!route) {
      need(end.epoch === start.epoch, `${path}.epoch`);
      check("outputChanged", Number(start.value.output !== end.value.output || start.value.mute !== end.value.mute));
    }
  }
  return { start, inject, end, one, take, before, deadline, finish, check, has: (k) => remaining.has(k) };
}
