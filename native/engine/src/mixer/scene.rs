//! 控制线程构建场景。参数名、范围、步长及滤波器沿用引擎契约。
use crate::{coefficients, transaction, Fault, Result};
use std::collections::BTreeMap;

pub type Params = BTreeMap<String, f64>;

#[derive(Clone, Copy, Debug)]
pub enum Profile {
    P1,
    P2,
    /// 四路路由，第一路只启用共享内核已有的降噪、齿音和 P1 链。
    P4,
}

#[derive(Clone, Debug)]
pub struct Scene {
    /// None 表示不接入。每个参数表在字典默认值上覆盖。
    pub channels: [Option<Params>; 4],
    /// 节目、耳机、录制。耳机须由宿主明确开启。
    pub bus_mute: [bool; 3],
}

impl Default for Scene {
    fn default() -> Self {
        Self {
            channels: Default::default(),
            bus_mute: [false, true, false],
        }
    }
}

fn eq(p: &mut Params, gains: &[f64]) {
    for (i, db) in gains.iter().enumerate() {
        p.insert(format!("p{i}.on"), 1.);
        p.insert(format!("p{i}.db"), *db);
    }
}

fn speech() -> Params {
    let mut p = Params::new();
    for (id, v) in [
        ("hpfOn", 1.),
        ("hpf", 80.),
        ("gateOn", 1.),
        ("gate", -50.),
        ("compOn", 1.),
        ("ratio", 3.),
        ("input.gainDb", 2.),
    ] {
        p.insert(id.into(), v);
    }
    eq(&mut p, &[-2., -1., 1., 2.]);
    p
}

fn music() -> Params {
    let mut p = Params::new();
    for (id, v) in [
        ("graphic31", 1.),
        ("width", 120.),
        ("bass", 2.),
        ("treble", 1.),
        ("auto", 1.),
    ] {
        p.insert(id.into(), v);
    }
    for i in 0..31 {
        p.insert(format!("g31.{i}"), if i % 2 == 0 { 2. } else { -2. });
    }
    eq(&mut p, &[1., -1., 2., -2., 1., -1., 2., -2.]);
    p
}

impl Scene {
    /// 单源场景使用槽 0。P4 顺序为人声、音乐、采访、立体声素材。
    pub fn profile(profile: Profile) -> Self {
        let mut scene = Self::default();
        match profile {
            Profile::P1 => scene.channels[0] = Some(speech()),
            Profile::P2 => scene.channels[0] = Some(music()),
            Profile::P4 => {
                let mut mic = speech();
                mic.insert("noise".into(), 6.);
                mic.insert("essOn".into(), 1.);
                mic.insert("side".into(), 1.);
                let mut bg = music();
                bg.insert("duck".into(), 1.);
                let mut clip = Params::new();
                eq(&mut clip, &[-1., 1.]);
                scene.channels = [mic, bg, speech(), clip].map(Some);
            }
        }
        scene
    }

    /// 整批验证成功才产生可提交的值。此处允许分配，不得在音频线程调用。
    pub fn prepare(&self, rate: u32) -> Result<Prepared> {
        if !matches!(rate, 44100 | 48000 | 96000) {
            return Err(Fault::Unsupported);
        }
        let mut channels = [None; 4];
        for (slot, patch) in channels.iter_mut().zip(&self.channels) {
            if let Some(patch) = patch {
                let mut values = transaction::defaults()?;
                values.extend(patch.clone());
                let checked = transaction::TransactionStore::with_audio_config(
                    "mixer", 0, "main", rate, values,
                )?;
                *slot = Some(Channel::prepare(checked.values(), rate)?);
            }
        }
        Ok(Prepared {
            rate,
            channels,
            bus_mute: self.bus_mute,
        })
    }
}

/// 只持有定长数据，提交时不转移堆对象所有权。
pub struct Prepared {
    pub(super) rate: u32,
    pub(super) channels: [Option<Channel>; 4],
    pub(super) bus_mute: [bool; 3],
}

#[derive(Clone, Copy)]
pub(crate) struct Channel {
    pub sections: [[f64; 5]; 48],
    pub count: usize,
    pub dynamics: [f32; 8],
    pub strip: [f32; 4],
    pub muted: bool,
    pub bypass: bool,
    pub solo: bool,
    pub pre: bool,
    pub sends: [f32; 3],
    pub side: bool,
    pub duck: bool,
    pub threshold: f32,
    pub floor: f64,
    pub attack: f64,
    pub release: f64,
    pub hold: u32,
    pub auto: bool,
    pub target: f64,
}

impl Channel {
    pub(crate) fn prepare(values: &Params, rate: u32) -> Result<Self> {
        let filters = coefficients::sections(values, rate)?;
        let mut sections = [[0.; 5]; 48];
        sections
            .get_mut(..filters.len())
            .ok_or(Fault::InvalidParam)?
            .copy_from_slice(&filters);
        let p = |id: &str| values[id] as f32;
        let on = |id: &str| p(id) > 0.5;
        if on("side") && on("duck") {
            return Err(Fault::RouteCycle);
        }
        let rate = f64::from(rate);
        let coefficient = |id: &str| 1. - (-1000. / (rate * values[id])).exp();
        Ok(Self {
            sections,
            count: filters.len(),
            dynamics: [
                if on("gateOn") { p("gate") } else { 0. },
                p("threshold"),
                if on("compOn") { p("ratio") } else { 1. },
                p("attack"),
                p("release"),
                p("noise"),
                if on("essOn") { p("ess") } else { 0. },
                if on("compOn") { p("makeup") } else { 0. },
            ],
            strip: ["input.gainDb", "level", "width", "pan"].map(p),
            muted: on("mute"),
            bypass: on("bypass"),
            solo: on("solo"),
            pre: on("pre"),
            sends: ["send0", "send1", "send2"].map(|id| p(id) / 100.),
            side: on("side"),
            duck: on("duck"),
            threshold: 10_f32.powf(p("duckThreshold") / 20.),
            floor: 10_f64.powf(-values["duckDepth"] / 20.),
            attack: coefficient("duckAttack"),
            release: coefficient("duckRelease"),
            hold: (rate * values["hold"] / 1000.).round() as u32,
            auto: on("auto"),
            target: 10_f64.powf(values["target"] / 20.),
        })
    }
}
