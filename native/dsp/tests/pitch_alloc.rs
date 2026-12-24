//! 单独的测试进程，避免并行执行其他用例干扰全局分配计数。
use audiolens_live::pitch;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

static CALLS: AtomicUsize = AtomicUsize::new(0);
struct Counter;
#[global_allocator]
static HEAP: Counter = Counter;

// SAFETY: 原样转交系统分配器，计数本身仅访问静态原子整数。
unsafe impl GlobalAlloc for Counter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        CALLS.fetch_add(1, Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        CALLS.fetch_add(1, Ordering::Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[test]
fn no_heap_after_creation() {
    for rate in [44100, 48000, 96000] {
        let mut p = pitch::Pitch::new(rate).unwrap();
        let mut x: Vec<_> = (0..rate).map(|i| (i as f32 * 0.035).sin()).collect();
        let before = CALLS.load(Ordering::Relaxed);
        for (i, chunk) in x.chunks_mut(513).enumerate() {
            let (s, f) = [(4., 0.9), (-12., 1.35), (12., 0.75), (0., 1.)][i / 16 % 4];
            assert!(p.configure(s, f));
            p.process(chunk);
        }
        p.reset();
        assert_eq!(CALLS.load(Ordering::Relaxed), before);
        assert!(x.iter().all(|s| s.is_finite()));
    }
}
