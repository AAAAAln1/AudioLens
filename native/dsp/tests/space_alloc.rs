//! 独立进程中统计音频路径的分配与释放，初始化及销毁在计数区间外。
use audiolens_live::space::{Effect, Params, Space};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

struct Meter;
#[global_allocator]
static ALLOCATOR: Meter = Meter;
static EVENTS: AtomicUsize = AtomicUsize::new(0);

// SAFETY: 不改变布局和指针，实际内存操作完全转交系统分配器。
unsafe impl GlobalAlloc for Meter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        EVENTS.fetch_add(1, Relaxed);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        EVENTS.fetch_add(1, Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[test]
fn steady_and_transition_heap_events() {
    use Effect::*;
    for fs in [44100, 48000, 96000] {
        let mut unit = Space::new(fs, Params::default()).unwrap();
        let (mut l, mut r) = ([0.0; 513], [0.0; 513]);
        let before = EVENTS.load(Relaxed);
        for e in [Stage, Robot, Tape, Radio, Phone, Reverb, Bypass] {
            let mut p = Params::preset(e);
            unit.set_params(p).unwrap();
            for i in 0..40 {
                if i == 4 {
                    p.rt60_s = 4.0;
                    p.modulation_hz = 200.0;
                    p.depth = 0.0;
                    unit.set_params(p).unwrap();
                }
                l.fill(0.125);
                r.fill(-0.125);
                unit.process(&mut l, &mut r).unwrap();
                std::hint::black_box((&l, &r));
            }
            unit.drain(&mut l, &mut r).unwrap();
            unit.reset();
        }
        assert_eq!(EVENTS.load(Relaxed) - before, 0);
    }
}
