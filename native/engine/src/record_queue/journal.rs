//! 实时侧把边界、采集时钟和首个 PCM 写入同一有界环。JSON 及自动化值只在写盘侧组装。
use super::{Acquire, Failure, Relaxed, Ring, Sender, Writer};
use crate::recorder::Event;
use serde_json::{json, Value};
use std::io;
use std::sync::mpsc::Receiver;
use std::time::Duration;

const BEGIN: u32 = 3;
const INPUT: u32 = 4;
pub(super) const PATCH: u32 = 5;
pub(super) const MUTE: u32 = 6;
const MAP: u32 = 7;
pub(super) const MEDIA: u32 = 8;

#[derive(Clone, Copy, Default)]
pub struct Clock {
    pub device_frame: u64,
    pub time_100ns: u64,
    pub flags: u32,
}

impl Sender {
    pub(super) fn mark(&mut self, kind: u32, at: u64, fields: &[u64]) -> Result<(), Failure> {
        let tail = self.reserve(1, 0)?;
        let item = self.ring.slot(tail);
        item.kind.store(kind, Relaxed);
        item.at.store(at, Relaxed);
        for (word, value) in item.samples.chunks_exact(2).zip(fields) {
            word[0].store(*value as u32, Relaxed);
            word[1].store((*value >> 32) as u32, Relaxed);
        }
        self.publish(tail.wrapping_add(1));
        Ok(())
    }

    pub(super) fn begin(&mut self, at: u64) -> Result<(), Failure> {
        self.next = at;
        self.paused = false;
        self.max_depth = 0;
        self.mark(BEGIN, at, &[])
    }

    pub(super) fn mapping(&mut self, offset: u64, ppm: f64, depth: usize) -> Result<(), Failure> {
        self.mark(MAP, self.next, &[offset, ppm.to_bits(), depth as u64])
    }

    pub(super) fn capture(
        &mut self,
        at: u64,
        data: Option<&[f32]>,
        channels: usize,
        n: usize,
        clock: Clock,
    ) -> Result<(), Failure> {
        // 元数据和整个采集包一次发布，原始轨不经过单转双的声像衰减。
        let tail = self.reserve(n + 1, 0)?;
        let header = self.ring.slot(tail);
        header.kind.store(INPUT, Relaxed);
        header.at.store(at, Relaxed);
        for (field, value) in header.samples.iter().zip([
            n as u32,
            clock.device_frame as u32,
            (clock.device_frame >> 32) as u32,
            clock.time_100ns as u32,
            (clock.time_100ns >> 32) as u32,
            clock.flags,
        ]) {
            field.store(value, Relaxed);
        }
        for i in 0..n {
            let row = self.ring.slot(tail.wrapping_add(i + 1));
            for c in 0..2 {
                let v = data.map_or(0., |x| x[i * channels + c % channels]);
                if !v.is_finite() {
                    self.terminate(super::INVALID, 0);
                    return Err(Failure::InvalidPcm);
                }
                row.samples[c].store(v.to_bits(), Relaxed);
            }
        }
        self.publish(tail.wrapping_add(n + 1));
        Ok(())
    }
}

pub(super) struct Journal {
    pub graph: Value,
    pub changes: Receiver<(u64, Value)>,
}

impl Journal {
    pub(super) fn read(
        &mut self,
        writer: &mut Writer,
        ring: &Ring,
        head: usize,
        available: usize,
    ) -> io::Result<usize> {
        let item = ring.slot(head);
        let at = item.at.load(Relaxed);
        let word = |i: usize| {
            item.samples[i].load(Relaxed) as u64
                | ((item.samples[i + 1].load(Relaxed) as u64) << 32)
        };
        let error = || io::Error::other("录制边界或时钟不一致");
        match item.kind.load(Acquire) {
            BEGIN => {
                writer.begin(at)?;
                writer.event(at, Event::Graph, &self.graph)?;
            }
            INPUT => {
                let n = item.samples[0].load(Relaxed) as usize;
                if n == 0 || n >= available {
                    return Err(error());
                }
                writer.event(writer.position().0, Event::Clock, &json!({
                    "inputFrame": at.to_string(), "deviceFrame":word(1).to_string(),
                    "time100ns":word(3).to_string(), "flags":item.samples[5].load(Relaxed), "frames":n,
                }))?;
                writer.capture(at, n, |i| {
                    let sample = ring.slot(head.wrapping_add(i + 1));
                    [
                        sample.samples[0].load(Relaxed),
                        sample.samples[1].load(Relaxed),
                    ]
                })?;
                return Ok(1 + n);
            }
            PATCH => {
                // 生效回执在驱动提交后由控制线程发送，不让音频回调访问字符串、字典或阻塞队列。
                let (frame, values) = self
                    .changes
                    .recv_timeout(Duration::from_secs(2))
                    .map_err(|_| error())?;
                if frame != at {
                    return Err(error());
                }
                writer.event(at, Event::Patch, &values)?;
            }
            MUTE => writer.event(at, Event::Emergency, &json!({"active":true}))?,
            MEDIA => {
                let states = ["empty", "playing", "paused", "ended", "faulted"];
                let state = states.get(word(4) as usize).ok_or_else(error)?;
                writer.event(
                    at,
                    Event::Clock,
                    &json!({
                        "playbackVersion": word(0), "position": word(2).to_string(), "state": state,
                        "cycle": word(6).to_string(), "loop": word(8) == 1,
                    }),
                )?;
            }
            MAP => writer.event(
                at,
                Event::Clock,
                &json!({
                    "readFrame":word(0).to_string(),"ppm":f64::from_bits(word(2)),"depth":word(4),
                }),
            )?,
            _ => return Err(error()),
        }
        Ok(1)
    }
}
