//! K 开发对照。由 k-profiles.mjs 将此示例链接为临时 Node-API 模块，逐格同步调用。
use audiolens_engine::{lifecycle::Control, mixer::*};
use serde_json::json;

fn render(packet: &mut [f32]) -> Option<String> {
    // 固定头后为交错源与双声道节目输出，二者不重叠。块长 0 表示变长循环。
    let [graph, rate, channels, block, frames, ..] = *packet else {
        return None;
    };
    let profile = match graph {
        1. => Profile::P1,
        2. => Profile::P2,
        _ => return None,
    };
    if packet[..5].iter().any(|v| v.fract() != 0. || *v < 0.) {
        return None;
    }
    let (rate, channels, frames) = (rate as usize, channels as usize, frames as usize);
    if !matches!(rate, 44100 | 48000 | 96000)
        || !matches!(channels, 1 | 2)
        || !(1..=rate * 60).contains(&frames)
        || packet.len() != 5 + frames * channels + 2 * (frames + LATENCY_FRAMES)
    {
        return None;
    }
    let fixed = [block as usize];
    let blocks: &[usize] = match fixed[0] {
        0 => &[1, 127, 240, 17, 480, 513],
        64 | 128 | 256 | 512 | 1024 => &fixed,
        _ => return None,
    };
    let (src, dst) = packet[5..].split_at_mut(frames * channels);
    let scene = Scene::profile(profile);
    let mut mixer = Mixer::new(&scene.prepare(rate as u32).ok()?).ok()?;
    let control = Control::default();
    let mut left = [0.; 1024];
    let mut right = [0.; 1024];
    let mut at = 0;
    let mut calls = 0;
    let mut sequence = 0_u32;
    let mut last = 0;
    let mut measured = 0;
    let mut peak = 0_f32;
    let mut power = 0.;
    while at < frames + LATENCY_FRAMES {
        let drain = at >= frames;
        let n = if drain {
            LATENCY_FRAMES
        } else {
            blocks[calls % blocks.len()].min(frames - at)
        };
        for i in 0..n {
            let pos = (at + i) * channels;
            left[i] = if drain { 0. } else { src[pos] };
            right[i] = if drain { 0. } else { src[pos + channels - 1] };
        }
        let mut inputs = [Input::Missing; 4];
        inputs[0] = if channels == 1 {
            Input::Mono(&left[..n])
        } else {
            Input::Stereo(&left[..n], &right[..n])
        };
        mixer.process(inputs, n, &control).ok()?;
        if !drain {
            measured = mixer.frame();
            sequence = sequence.wrapping_mul(31).wrapping_add(n as u32);
            calls += 1;
            last = n;
        }
        let tap = mixer.tap(0, Tap::Input)?;
        let out = mixer.output(Bus::Program);
        let meter = mixer.bus_meter(Bus::Program)?;
        if meter.invalid != 0 {
            return None;
        }
        for ch in 0..2 {
            peak = peak.max(meter.peak[ch]);
            power += meter.rms[ch].powi(2) * n as f64;
            for i in 0..n {
                let x = if ch == 0 { left[i] } else { right[i] };
                if tap[ch][i] != if x.is_finite() { x } else { 0. } {
                    return None;
                }
                dst[2 * (at + i) + ch] = out[ch][i];
            }
        }
        at += n;
    }
    Some(
        json!({"frames":measured.to_string(),"calls":calls,"sequence":sequence,"last":last,"latency":LATENCY_FRAMES,
      "invalid":mixer.meter(0,Tap::Input)?.invalid,"patch":scene.channels[0],
      "peak":peak,"rms":(power / dst.len() as f64).sqrt()})
        .to_string(),
    )
}

// Windows 下只解析当前 Node 宿主的稳定 ABI，无需下载头文件或修改 Cargo 依赖。
#[cfg(windows)]
mod addon {
    use std::ffi::c_void;
    use std::ptr::null_mut;
    type Ptr = *mut c_void;
    type Callback = unsafe extern "C" fn(Ptr, Ptr) -> Ptr;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> Ptr;
        fn GetProcAddress(module: Ptr, name: *const u8) -> Ptr;
    }
    macro_rules! api {
        ($name:ident, $ty:ty) => {{
            let addr = GetProcAddress(
                GetModuleHandleW(std::ptr::null()),
                concat!(stringify!($name), "\0").as_ptr(),
            );
            if addr.is_null() {
                return null_mut();
            }
            std::mem::transmute::<Ptr, $ty>(addr)
        }};
    }
    unsafe extern "C" fn run(env: Ptr, info: Ptr) -> Ptr {
        let args = api!(
            napi_get_cb_info,
            unsafe extern "C" fn(Ptr, Ptr, *mut usize, *mut Ptr, Ptr, Ptr) -> i32
        );
        let array = api!(
            napi_get_typedarray_info,
            unsafe extern "C" fn(Ptr, Ptr, *mut i32, *mut usize, *mut Ptr, *mut Ptr, Ptr) -> i32
        );
        let is_buffer = api!(
            napi_is_arraybuffer,
            unsafe extern "C" fn(Ptr, Ptr, *mut bool) -> i32
        );
        let string = api!(
            napi_create_string_utf8,
            unsafe extern "C" fn(Ptr, *const u8, usize, *mut Ptr) -> i32
        );
        let (mut count, mut arg, mut kind, mut len, mut data, mut buffer, mut owned) =
            (1, null_mut(), 0, 0, null_mut(), null_mut(), false);
        // napi_float32_array = 7。仅在同步调用期间借用非共享缓冲，借用期间不回调 JS。
        if args(env, info, &mut count, &mut arg, null_mut(), null_mut()) != 0
            || count != 1
            || array(
                env,
                arg,
                &mut kind,
                &mut len,
                &mut data,
                &mut buffer,
                null_mut(),
            ) != 0
            || kind != 7
            || data.is_null()
            || !data.cast::<f32>().is_aligned()
            || len > 24_000_000
            || is_buffer(env, buffer, &mut owned) != 0
            || !owned
        {
            return null_mut();
        }
        let mut value = null_mut();
        if let Ok(Some(text)) = std::panic::catch_unwind(|| {
            super::render(std::slice::from_raw_parts_mut(data.cast(), len))
        }) {
            if string(env, text.as_ptr(), text.len(), &mut value) == 0 {
                return value;
            }
        }
        null_mut()
    }
    #[no_mangle]
    unsafe extern "C" fn napi_register_module_v1(env: Ptr, _exports: Ptr) -> Ptr {
        let create = api!(
            napi_create_function,
            unsafe extern "C" fn(Ptr, *const u8, usize, Callback, Ptr, *mut Ptr) -> i32
        );
        let mut function = null_mut();
        if create(env, b"render".as_ptr(), 6, run, null_mut(), &mut function) != 0 {
            return null_mut();
        }
        function
    }
}

#[allow(dead_code)]
fn main() {
    eprintln!("请使用 Node 22.19.0 scripts/live/k-profiles.mjs --development");
    std::process::exit(2);
}
