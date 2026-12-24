//! 控制侧按 W 的 live/parameters.ts 顺序预计算，音频线程只接收归一化系数。
use crate::Fault::InvalidParam;
use std::f64::consts::{FRAC_1_SQRT_2, TAU};

const CENTERS_10: [f64; 10] = [
    31.5, 63., 125., 250., 500., 1000., 2000., 4000., 8000., 16000.,
];
const CENTERS_31: [f64; 31] = [
    20., 25., 31.5, 40., 50., 63., 80., 100., 125., 160., 200., 250., 315., 400., 500., 630., 800.,
    1000., 1250., 1600., 2000., 2500., 3150., 4000., 5000., 6300., 8000., 10000., 12500., 16000.,
    20000.,
];
const PARAM_BANDS: usize = 8;
// 与 native/dsp/src/filter.rs 的 Bank 容量一致。
const MAX_SECTIONS: usize = 48;

use Kind::*;
enum Kind {
    Peak,
    LowShelf,
    HighShelf,
    HighPass,
    LowPass,
}

pub(crate) fn sections(
    values: &std::collections::BTreeMap<String, f64>,
    rate: u32,
) -> crate::Result<Vec<[f64; 5]>> {
    if rate < 8000 {
        return Err(InvalidParam);
    }
    let rate = f64::from(rate);
    let max_hz = (0.45 * rate).min(20000.);
    let get = |key: &str| {
        values
            .get(key)
            .copied()
            .filter(|v| v.is_finite())
            .ok_or(InvalidParam)
    };
    let mut out = Vec::new();
    let mut push = |kind, hz, q, db| {
        if out.len() >= MAX_SECTIONS {
            return Err(InvalidParam);
        }
        out.push(biquad(kind, rate, hz, q, db)?);
        Ok(())
    };

    if get("hpfOn")? != 0. {
        push(HighPass, get("hpf")?, FRAC_1_SQRT_2, 0.)?;
    }
    for (key, kind, hz, q) in [
        ("bass", LowShelf, 160., FRAC_1_SQRT_2),
        ("speech", Peak, 2500., 0.8),
        ("treble", HighShelf, 5500., FRAC_1_SQRT_2),
    ] {
        let db = get(key)?;
        if db != 0. {
            push(kind, hz, q, db)?;
        }
    }
    if get("eqOff")? == 0. {
        // W 的十段 Q 是字面量 1.414，不取精确的 sqrt(2)。
        #[allow(clippy::approx_constant)]
        let (centers, q): (&[f64], f64) = if get("graphic31")? != 0. {
            (&CENTERS_31, 4.32)
        } else {
            (&CENTERS_10, 1.414)
        };
        for (i, &hz) in centers.iter().enumerate() {
            if hz > max_hz {
                break;
            }
            let db = get(&format!("g{}.{i}", centers.len()))?;
            if db != 0. {
                push(Peak, hz, q, db)?;
            }
        }
    }
    if get("peOff")? == 0. {
        for i in 0..PARAM_BANDS {
            let band = |field: &str| get(&format!("p{i}.{field}"));
            if band("on")? == 0. {
                continue;
            }
            let kind = match band("type")? {
                0. => Peak,
                1. => LowShelf,
                2. => HighShelf,
                3. => HighPass,
                4. => LowPass,
                _ => return Err(InvalidParam),
            };
            let hz = band("hz")?;
            if !(20.0..=max_hz).contains(&hz) {
                return Err(InvalidParam);
            }
            // 参数段由 on 决定是否占用一级，包括零增益和不使用增益的高低通。
            push(kind, hz, band("q")?, band("db")?)?;
        }
    }
    Ok(out)
}

fn biquad(kind: Kind, rate: f64, hz: f64, q: f64, db: f64) -> crate::Result<[f64; 5]> {
    if !(hz > 0. && hz < rate / 2. && q > 0.) {
        return Err(InvalidParam);
    }
    let omega = TAU * hz / rate;
    let alpha = omega.sin() / (2. * q);
    let c = omega.cos();
    let a = 10_f64.powf(db / 40.);
    let raw = match kind {
        Peak => [
            1. + alpha * a,
            -2. * c,
            1. - alpha * a,
            1. + alpha / a,
            -2. * c,
            1. - alpha / a,
        ],
        LowShelf | HighShelf => {
            let t = 2. * a.sqrt() * alpha;
            let plus = a + 1.;
            let minus = a - 1.;
            let low = plus - minus * c;
            let high = plus + minus * c;
            if matches!(kind, LowShelf) {
                [
                    a * (low + t),
                    2. * a * (minus - plus * c),
                    a * (low - t),
                    high + t,
                    -2. * (minus + plus * c),
                    high - t,
                ]
            } else {
                [
                    a * (high + t),
                    -2. * a * (minus + plus * c),
                    a * (high - t),
                    low + t,
                    2. * (minus - plus * c),
                    low - t,
                ]
            }
        }
        HighPass => [
            (1. + c) / 2.,
            -(1. + c),
            (1. + c) / 2.,
            1. + alpha,
            -2. * c,
            1. - alpha,
        ],
        LowPass => [
            (1. - c) / 2.,
            1. - c,
            (1. - c) / 2.,
            1. + alpha,
            -2. * c,
            1. - alpha,
        ],
    };
    normalize(raw)
}

fn normalize([b0, b1, b2, a0, a1, a2]: [f64; 6]) -> crate::Result<[f64; 5]> {
    if !a0.is_finite() || a0 == 0. {
        return Err(InvalidParam);
    }
    let coeff = [b0, b1, b2, a1, a2].map(|x| x / a0);
    // 同时满足 W assertStable 和 N Bank::stage 的系数幅度限制。
    if coeff.iter().all(|x| x.abs() <= 16.) && coeff[4].abs() < 1. && coeff[3].abs() < 1. + coeff[4]
    {
        Ok(coeff)
    } else {
        Err(InvalidParam)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn defaults() -> BTreeMap<String, f64> {
        let dict: serde_json::Value =
            serde_json::from_str(include_str!("../../../contracts/live/parameters.v1.json"))
                .unwrap();
        dict["parameters"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                (
                    p["id"].as_str().unwrap().to_owned(),
                    p["default"].as_f64().unwrap(),
                )
            })
            .collect()
    }

    fn compare(actual: &[[f64; 5]], expected: &[[f64; 5]]) {
        assert_eq!(actual.len(), expected.len());
        for (i, (a, b)) in actual.iter().zip(expected).enumerate() {
            for j in 0..5 {
                assert!(
                    (a[j] - b[j]).abs() <= 1e-12,
                    "section {i}, coefficient {j}: {} vs {}",
                    a[j],
                    b[j]
                );
            }
        }
    }

    // 参考值由 Node 22.19.0 直接运行 parameters.ts 的 filters(checked(p, rate), rate) 得到。
    #[test]
    fn matches_web_tone_graphic_and_all_parametric_types() {
        let mut p = defaults();
        for (key, value) in [
            ("hpfOn", 1.),
            ("bass", 5.),
            ("speech", 3.),
            ("treble", -4.),
            ("g10.0", -2.),
            ("g10.9", 6.),
        ] {
            p.insert(key.into(), value);
        }
        for (i, (hz, q, db)) in [
            (1234., 1.2, -3.),
            (180., 0.7, 4.),
            (6200., 2., -5.),
            (95., 0.9, 6.),
            (14000., 1.5, -6.),
        ]
        .into_iter()
        .enumerate()
        {
            for (field, value) in [
                ("on", 1.),
                ("type", i as f64),
                ("hz", hz),
                ("q", q),
                ("db", db),
            ] {
                p.insert(format!("p{i}.{field}"), value);
            }
        }
        #[rustfmt::skip]
        let expected = [
            [0.9926225427561189,-1.9852450855122379,0.9926225427561189,-1.9851906578962613,0.9852995131282146],
            [1.0042861175698279,-1.9742255756585065,0.9705169943749704,-1.974351957541363,0.974676730061942],
            [1.059650598759933,-1.620018762891443,0.6511606981149718,-1.620018762891443,0.7108112968749045],
            [0.7059626347992507,-0.6533895274434568,0.23105244276130674,-1.1184979408062838,0.40212349092338434],
            [0.999664081963194,-1.9967164808711915,0.9970693730508605,-1.9967164808711915,0.9967334550140546],
            [1.1773254293683508,0.8218304594664615,0.46633548956457305,0.8218304594664615,0.6436609189329238],
            [0.9784555574770263,-1.828347980006379,0.8740071609429599,-1.828347980006379,0.8524627184199861],
            [1.0038896999575402,-1.9698842445257687,0.9666831161037482,-1.9700113006597606,0.9704457599272964],
            [0.6344242721278693,-0.6401510666266412,0.4237724644552431,-1.301045629788135,0.7190912997446063],
            [0.9931005873840669,-1.9862011747681338,0.9931005873840669,-1.9861243857863304,0.9862779637499368],
            [0.47611293058917437,0.9522258611783487,0.47611293058917437,0.3915641236457999,0.5128875987108974],
        ];
        compare(&sections(&p, 48000).unwrap(), &expected);
    }

    #[test]
    fn matches_web_third_octave_with_frequency_limit() {
        let mut p = defaults();
        for (key, value) in [
            ("graphic31", 1.),
            ("g31.2", 12.),
            ("g31.29", -12.),
            ("g31.30", 4.),
        ] {
            p.insert(key.into(), value);
        }
        #[rustfmt::skip]
        let expected = [
            [1.0007758825891397,-1.9994593238594676,0.9987035780439613,-1.9994593238594676,0.999479460633101],
            [0.8883074728445659,1.1076858747816878,0.8133729941146152,1.1076858747816878,0.7016804669591811],
        ];
        compare(&sections(&p, 44100).unwrap(), &expected);
    }

    #[test]
    fn full_chain_and_independent_bypass() {
        let mut p = defaults();
        assert!(sections(&p, 48000).unwrap().is_empty());
        for key in ["hpfOn", "bass", "speech", "treble", "graphic31"] {
            p.insert(key.into(), 1.);
        }
        for i in 0..31 {
            p.insert(format!("g31.{i}"), 12.);
        }
        for i in 0..8 {
            p.insert(format!("p{i}.on"), 1.);
        }
        for (eq, pe, n) in [(0., 0., 43), (1., 0., 12), (0., 1., 35), (1., 1., 4)] {
            p.insert("eqOff".into(), eq);
            p.insert("peOff".into(), pe);
            assert_eq!(sections(&p, 48000).unwrap().len(), n);
        }
    }

    #[test]
    fn rejects_missing_or_invalid_inputs() {
        let mut p = defaults();
        assert_eq!(sections(&p, 0), Err(InvalidParam));
        p.insert("p0.on".into(), 1.);
        for (hz, q) in [(20., 0.2), (19845., 12.)] {
            p.insert("p0.hz".into(), hz);
            p.insert("p0.q".into(), q);
            assert_eq!(sections(&p, 44100).unwrap().len(), 1);
        }
        for (key, value) in [
            ("p0.hz", 19846.),
            ("p0.type", 5.),
            ("p0.q", 0.),
            ("p0.db", f64::NAN),
        ] {
            let old = p.insert(key.into(), value).unwrap();
            assert_eq!(sections(&p, 44100), Err(InvalidParam));
            p.insert(key.into(), old);
        }
        p.remove("p0.q");
        assert_eq!(sections(&p, 44100), Err(InvalidParam));
        assert_eq!(sections(&BTreeMap::new(), 48000), Err(InvalidParam));
    }

    #[test]
    fn rejects_unstable_nonfinite_or_oversized_sections() {
        for raw in [
            [1., 0., 0., 0., 0., 0.],
            [1., 0., 0., f64::INFINITY, 0., 0.],
            [f64::NAN, 0., 0., 1., 0., 0.],
            [17., 0., 0., 1., 0., 0.],
            [1., 0., 0., 1., 0., 1.],
            [1., 0., 0., 1., -0.5, -0.5],
        ] {
            assert_eq!(normalize(raw), Err(InvalidParam));
        }
    }
}
