import type { LiveSession } from "./session";

/** 只读取已接入音源的输入测点，静音声道不参与最大值计算。 */
export function inputSample(s: LiveSession) {
  const r = s.reading,
    source = s.current,
    age = performance.now() - s.lastRead;
  if (
    !r ||
    !source ||
    s.state !== "running" ||
    source.media?.paused ||
    (source.stream && !source.stream.getAudioTracks().some((t) => t.readyState === "live" && !t.muted && t.enabled)) ||
    r.selected !== s.selected ||
    r.mask !== s.mask ||
    !Number.isSafeInteger(r.frame) ||
    r.frame <= 0 ||
    !Number.isFinite(age) ||
    age < 0 ||
    age >= 500
  )
    return null;
  const channels = r.meters[0]?.channels.filter((c) => c.signal !== "silence");
  if (
    !channels?.length ||
    channels.some(
      (c) =>
        c.signal !== "signal" ||
        c.levelDb === null ||
        c.peakDb === null ||
        !Number.isFinite(c.levelDb) ||
        !Number.isFinite(c.peakDb) ||
        c.levelDb > c.peakDb + 1e-6,
    )
  )
    return null;
  return {
    frame: r.frame,
    rms: Math.max(...channels.map((c) => c.levelDb!)),
    peak: Math.max(...channels.map((c) => c.peakDb!)),
    clipped: channels.some((c) => c.clipped),
  };
}
