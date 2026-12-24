//! 独立集成测试进程，只在当前测试线程的实时调用区间计数。
use audiolens_engine::{lifecycle::Control, mixer::*};
use std::alloc::{GlobalAlloc, Layout, System};
use std::hint::black_box;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

struct Counting;

static OWNER: AtomicUsize = AtomicUsize::new(0);
static COUNTS: [AtomicUsize; 2] = [const { AtomicUsize::new(0) }; 2];

fn thread_id() -> usize {
    // Windows GNU 的线程局部存储初始化可能再次分配，分配器内只读系统线程号。
    #[cfg(windows)]
    unsafe {
        windows::Win32::System::Threading::GetCurrentThreadId() as usize
    }
    // 非 Windows 的独立单测试进程保守地统计所有线程。
    #[cfg(not(windows))]
    {
        1
    }
}

fn count(index: usize) {
    if OWNER.load(Relaxed) == thread_id() {
        COUNTS[index].fetch_add(1, Relaxed);
    }
}

fn finish() -> [usize; 2] {
    OWNER.store(0, Relaxed);
    COUNTS.each_ref().map(|n| n.swap(0, Relaxed))
}

// 原样转交 System；默认 realloc 和 alloc_zeroed 也会经过以下入口。
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(0);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        count(1);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

#[test]
fn no_heap_activity_while_rendering() {
    OWNER.store(thread_id(), Relaxed);
    drop(black_box(Box::new(1_u64)));
    assert_eq!(finish(), [1, 1]);
    let plans =
        [Profile::P1, Profile::P2, Profile::P4].map(|p| Scene::profile(p).prepare(48000).unwrap());
    let mut mixer = Mixer::new(&plans[2]).unwrap();
    let control = Control::default();
    let l = [0.25; 2048];
    let r = [-0.15; 2048];
    OWNER.store(thread_id(), Relaxed);
    for i in 0..96 {
        if i % 8 == 0 {
            mixer.apply(&plans[(i / 8) % 3]).unwrap();
        }
        let n = [1, 127, 240, 17, 480, 513, 1024, 2048][i % 8];
        let mut inputs = [Input::Stereo(&l[..n], &r[..n]); 4];
        if i % 7 == 0 {
            inputs[0] = Input::Missing;
        }
        mixer.emergency(i % 11 == 0);
        mixer.process(inputs, n, &control).unwrap();
        black_box(mixer.output(Bus::Program));
        black_box(mixer.meter(1, Tap::Processed));
        black_box(mixer.bus_meter(Bus::Record));
    }
    let counts = finish();
    assert_eq!(counts, [0, 0]);
    println!(
        "96 blocks, {} frames, allocations/deallocations {counts:?}",
        mixer.frame()
    );
}
