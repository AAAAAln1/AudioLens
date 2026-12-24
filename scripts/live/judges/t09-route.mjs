import { isDeepStrictEqual as equal } from "node:util";
import { array, need, record, text, time, uint } from "./t09-contract.mjs";

export const branches = [
  "deviceFirst",
  "sessionFirst",
  "duplicate",
  "lateOld",
  "openFailed",
  "usb",
  "bluetooth",
  "hdmi",
  "format",
  "mutedSwitch",
];

function format(x, path) {
  record(x, "rate channels", path);
  need([44100, 48000, 96000].includes(x.rate) && [1, 2].includes(x.channels), path);
}

// 试验为单总线、固定块长；PCM 逐样本无损游程编码，回录是各物理端点独立同步采集的探针通道。
function samples(runs, n, path) {
  need(array(runs), path);
  let offset = 0,
    first = -1;
  for (const run of runs) {
    need(array(run, 2) && uint(run[0]) && run[0] > 0 && Number.isFinite(run[1]), path);
    if (first === -1 && run[1] !== 0) first = offset;
    offset += run[0];
  }
  need(offset === n, path);
  return first;
}

// 只支持每个 epoch 有独立标定的线性时钟。以硬件帧差和单调时间差推导实际速率，
// 不信任自报 ppm，也不允许用漂移解释缺帧。采样位置从连续时间向下取整。
function clocks(row, t, commit) {
  const { anchors, blocks, period } = row.route;
  need(array(anchors, 2), row.id);
  return anchors.map((a, i) => {
    record(a, "epoch startMs endMs startPosition endPosition", row.id);
    const { epoch, startMs, endMs, startPosition, endPosition } = a;
    need(
      epoch === (i ? commit.epoch : t.start.epoch) &&
        time(startMs) &&
        time(endMs) &&
        endMs > startMs &&
        uint(startPosition) &&
        uint(endPosition) &&
        endPosition > startPosition,
      row.id,
    );
    const hz = ((endPosition - startPosition) * 1000) / (endMs - startMs);
    need(Number.isFinite(hz) && hz > 0, row.id);
    const epochBlocks = blocks.filter((b) => b?.epoch === epoch);
    need(
      epochBlocks.length &&
        startMs === epochBlocks[0].at &&
        startMs === (i ? commit.at : 0) &&
        endMs === (i ? t.end.at : commit.at) &&
        epochBlocks.at(-1).hardware + period === endPosition,
      row.id,
    );
    for (const b of epochBlocks) {
      const position =
        startPosition + Math.floor(((b.at - startMs) * (endPosition - startPosition)) / (endMs - startMs));
      need(position === b.hardware, `${row.id}.drift`);
    }
    return hz;
  });
}

function callbacks(row, t, origin, ready, commit) {
  const { start, end, check } = t;
  const { period, devices, blocks, initial, target } = row.route;
  const p = row.id;
  need(uint(period) && period > 0 && array(blocks), p);
  const [, recoveredHz] = clocks(row, t, commit);
  let muted,
    valid,
    previous,
    protection = false,
    baseline = false,
    leak = 0,
    rebound = 0,
    missing = 0;
  let graph = start.frame;
  const old = start.value.output;
  const silence = start.value.mute;
  for (const [i, b] of blocks.entries()) {
    record(b, "at epoch graph hardware output pcm taps", p);
    need(time(b.at) && b.at < end.at && uint(b.hardware) && uint(b.graph) && b.graph === graph, p);
    const opened = b.at >= commit.at;
    const device = opened ? target : old;
    const f = opened ? commit.value.format : initial;
    need(b.output === device && b.epoch === (opened ? commit.epoch : start.epoch), p);
    if (!previous) need(b.at === 0, p);
    else {
      need(b.at > previous.at, p);
      if (previous.epoch === b.epoch) need(b.hardware === previous.hardware + period, p);
      else {
        need(
          commit.frame === b.graph &&
            commit.value.position === b.hardware &&
            previous.hardware + period === ready.oldPosition,
          p,
        );
      }
    }
    const digital = samples(b.pcm, period * f.channels, p);
    need(array(b.taps, devices.length), p);
    let audible = -1;
    for (const [j, tap] of b.taps.entries()) {
      const first = samples(tap, period, p);
      if (devices[j].id === device) audible = first;
      else if (first !== -1) leak++;
    }
    if (silence && (digital !== -1 || audible !== -1)) leak++;
    if (b.at < origin.at) {
      if (silence || (digital !== -1 && audible !== -1)) baseline = true;
    } else if (!opened) {
      if (!muted && digital === -1) muted = { ...b, index: i };
      if (muted && (digital !== -1 || audible !== -1)) rebound++;
      protection = true;
    } else {
      const active = silence ? digital === -1 && audible === -1 : digital !== -1 && audible !== -1;
      if (active && !valid) {
        const offset = silence ? 0 : Math.max(Math.floor(digital / f.channels), audible);
        valid = b.at + (offset * 1000) / recoveredHz;
      }
      if (valid && !active) missing++;
    }
    graph += period;
    previous = b;
  }
  need(baseline && protection && muted && valid !== undefined && valid <= end.at && end.frame === graph, p);
  // 不能靠跳过回调或延后“故障”事件来缩短保护时延。用硬件位置和单调时钟分别复算。
  let cursor = 0;
  for (const [, at, epoch, frame] of row.events) {
    while (cursor + 1 < blocks.length && blocks[cursor + 1].at <= at) cursor++;
    const block = blocks[cursor];
    need(
      frame >= block.graph && frame <= block.graph + period && epoch === (at < commit.at ? start.epoch : commit.epoch),
      `${p}.clock`,
    );
  }
  const first = blocks.findIndex((b) => b.at >= origin.at);
  check("firstMutedPeriod", muted.index - first + 1, 2);
  check("muteMs", muted.at - origin.at, (2000 * period) / initial.rate);
  check("recoveryMs", valid - ready.at, 3000);
  check("wrongOrMutedSound", leak);
  check("protectionInterrupted", rebound);
  check("lostAfterRecovery", missing);
}

export function route(row, t) {
  const { start, inject, end, one, take, before, has, check, deadline } = t;
  const { fault, id: p } = row;
  record(row.route, "period devices blocks initial target anchors", p);
  const { initial, devices, target } = row.route;
  format(initial, p);
  const old = start.value.output;
  need(array(devices) && devices.length >= 2, p);
  const ids = new Set();
  for (const d of devices) {
    record(d, "id name transport", p);
    need(
      text(d.id) && text(d.name) && !ids.has(d.id) && ["usb", "bluetooth", "hdmi", "internal"].includes(d.transport),
      p,
    );
    ids.add(d.id);
  }
  need(ids.has(old) && ids.has(target) && devices.some((d) => d.transport === "internal"), p);
  if (["usb", "bluetooth", "hdmi"].includes(fault))
    need(devices.find((d) => d.id === old).transport === fault && old === target, p);
  if (fault === "format") need(old === target, p);
  need(start.value.mute === (fault === "mutedSwitch"), p);
  if (fault === "mutedSwitch") need(old !== target, p);
  if (fault === "duplicate")
    need(old !== target && devices.find((d) => d.id === old).name === devices.find((d) => d.id === target).name, p);
  const [device, extra] = take("device", fault === "duplicate" || fault === "lateOld" ? 2 : 1);
  const session = one("session");
  const gen = device.value?.generation;
  need(uint(gen) && gen > 0, p);
  for (const e of [device, session, ...(extra ? [extra] : [])]) {
    before(inject, e);
    need(
      equal(e.value, {
        generation: e === extra && fault === "lateOld" ? gen - 1 : gen,
        id: old,
        thread: "notify",
        action: "enqueue",
      }),
      p,
    );
  }
  if (fault === "deviceFirst") before(device, session);
  if (fault === "sessionFirst") before(session, device);
  const notices = [device, session];
  if (has("ioFailure")) {
    const io = one("ioFailure", old);
    before(inject, io);
    notices.push(io);
  }
  const origin = notices.sort((a, b) => a.seq - b.seq)[0];
  const first = one("firstFault", { at: origin.at, frame: origin.frame });
  before(origin, first);
  const ui = one("prompt", fault);
  deadline("promptMs", origin, ui, 1000);
  const available = one("available"),
    confirm = one("localConfirm", target);
  const scan = one("enumerate"),
    opened = one("negotiated"),
    commit = one("commit");
  const state = available.value;
  record(state, "generation id role format oldPosition mute", p);
  format(state.format, p);
  need(
    state.generation === gen &&
      state.id === target &&
      text(state.role) &&
      uint(state.oldPosition) &&
      state.mute === start.value.mute,
    p,
  );
  if (fault === "format") need(!equal(initial, state.format), p);
  before(first, available, scan, opened, commit, end);
  before(origin, confirm, opened);
  before(device, scan);
  before(session, scan);
  if (extra) {
    if (fault === "lateOld") before(commit, extra);
    else before(device, extra, scan);
  }
  if (fault === "openFailed") before(origin, one("openError", { id: target, generation: gen }), available);
  if (fault === "hdmi" || fault === "wakeDevice") before(inject, one("sleep", old), one("wake", old), available);
  if (fault === "defaultChanged") {
    need(old !== target, p);
    before(inject, one("default", { from: old, to: target }), available);
  }
  if (["usb", "bluetooth"].includes(fault)) before(inject, one("removed", old), available);
  need(equal(scan.value, { ...state, thread: "control" }) && equal(opened.value, state), p);
  record(commit.value, "id generation format mute position", p);
  format(commit.value.format, p);
  need(uint(commit.value.position), p);
  check(
    "invalidCommit",
    Number(
      commit.value.id !== target ||
        commit.value.generation !== gen ||
        !equal(commit.value.format, state.format) ||
        commit.value.mute !== start.value.mute,
    ),
  );
  check("finalRoute", Number(end.value.output !== target || end.value.mute !== start.value.mute));
  need(commit.epoch === start.epoch + 1 && end.epoch === commit.epoch, p);
  const mapping = one("epochMap", {
    from: start.epoch,
    to: commit.epoch,
    graph: commit.frame,
    oldPosition: state.oldPosition,
    newPosition: commit.value.position,
  });
  before(opened, mapping, commit);
  need(mapping.frame === commit.frame, p);
  callbacks(row, t, origin, { at: Math.max(available.at, confirm.at), oldPosition: state.oldPosition }, commit);
  t.finish(true);
}
