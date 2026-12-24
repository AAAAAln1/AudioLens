#pragma once
#include <stdint.h>
#include <stddef.h>

#ifndef AUDIOLENS_APO_LAYOUT_ONLY
#include <audioenginebaseapo.h>
#endif

// ---------------------------------------------------------------------------
// 跨进程控制共享内存布局（Local\AudioLens.ApoControl.v1），与 src/control.rs 的
// SharedBlock 逐字段一致（128 字节，小端）。宿主创建命名映射并清零后，写入
// magic / layout_version，再用 seqlock（desired_seq 奇数=写入中）发布期望命令；
// 组件在非实时阶段挂接，实时侧只读 desired 并回写 actual。布局 v2 起包含锁定代次。
// ---------------------------------------------------------------------------
#define AL_APO_SHM_MAGIC 0x414C4150u          // ASCII "ALAP"
#define AL_APO_SHM_LAYOUT_VERSION 2u
#define AL_APO_SHM_SIZE 128u
#define AL_APO_SHM_NAME L"Local\\AudioLens.ApoControl.v1"
#define AL_APO_SHM_ENV "AUDIOLENS_APO_CONTROL_SHM"

#define AL_APO_MODE_PASSTHROUGH 0u
#define AL_APO_MODE_PEAK_EQ 1u
#define AL_APO_MODE_MUTE 2u
#define AL_APO_GAIN_MIN_DB (-12.0f)
#define AL_APO_GAIN_MAX_DB (12.0f)
#define AL_APO_LEASE_MIN_MS 1u
#define AL_APO_LEASE_MAX_MS 5000u

// desired_flags：显式解除已锁存的紧急静音。普通共享控制（不带此标志）发送模式
// 0/1 无法解除紧急静音；同进程 AudioLensSetControl 发送非静音模式总是可解除。
#define AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE 1u
#define AL_APO_CTRL_FLAG_KNOWN_MASK 1u

// actual_flags 位定义。
#define AL_APO_ACTUAL_FLAG_LEASE_ACTIVE 1u
#define AL_APO_ACTUAL_FLAG_EMERGENCY_LATCHED 2u
#define AL_APO_ACTUAL_FLAG_SHARED_ATTACHED 4u
#define AL_APO_ACTUAL_FLAG_FAULT 8u

typedef struct AudioLensApoControlBlock {
    volatile uint32_t magic;                 //   0：AL_APO_SHM_MAGIC
    volatile uint32_t layout_version;        //   4：AL_APO_SHM_LAYOUT_VERSION
    volatile uint64_t session;               //   8：控制会话号；变化时旧会话租约作废
    volatile uint32_t desired_seq;           //  16：宿主写者 seqlock，奇数=更新中
    volatile uint32_t desired_version;       //  20：严格递增的版本
    volatile uint32_t desired_mode;          //  24：0 直通，1 峰值 EQ，2 静音
    volatile int32_t desired_gain_millidb;   //  28：峰值 EQ 增益（毫 dB，-12000..12000）
    volatile uint32_t lease_ms;              //  32：租约毫秒（1..5000）
    volatile uint32_t desired_flags;         //  36：AL_APO_CTRL_FLAG_*
    volatile uint64_t desired_reserved;      //  40：保留，必须为 0
    volatile uint32_t actual_seq;            //  48：组件写者 seqlock，奇数=更新中
    volatile uint32_t ack_desired_seq;       //  52：产生 actual_version 的 desired_seq
    volatile uint32_t actual_version;        //  56：实际生效版本
    volatile uint32_t actual_mode;           //  60：实际生效模式
    volatile uint64_t actual_frame;          //  64：实际生效帧（相对当前锁定代次，从 0 开始）
    volatile uint64_t actual_processed;      //  72：已处理总帧数（跨锁定单调递增）
    volatile uint64_t actual_generation;     //  80：实例加载代数 (pid << 32 | 实例序号)
    volatile int64_t actual_deadline_qpc;    //  88：租约截止 QPC，0 表示无租约
    volatile int64_t actual_qpc;             //  96：本次回写 QPC 时间戳
    volatile uint32_t actual_flags;          // 104：AL_APO_ACTUAL_FLAG_*
    volatile uint32_t component_pid;         // 108：组件进程 PID
    volatile uint32_t sample_rate;           // 112：锁定采样率
    volatile uint32_t channels;              // 116：锁定声道数
    volatile uint32_t actual_lock_generation;// 120：锁定代次，每次成功 LockForProcess 递增（0=未锁定）
    volatile uint32_t reserved2;             // 124：保留，必须为 0
} AudioLensApoControlBlock;

// 编译期布局断言：字段偏移与 Rust 端 SharedBlock 必须一致。
#define AL_APO_LAYOUT_ASSERT(cond, name) typedef char al_apo_layout_##name[(cond) ? 1 : -1]
AL_APO_LAYOUT_ASSERT(sizeof(AudioLensApoControlBlock) == AL_APO_SHM_SIZE, size);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, magic) == 0, off_magic);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, layout_version) == 4, off_layout_version);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, session) == 8, off_session);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, desired_seq) == 16, off_desired_seq);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, desired_version) == 20, off_desired_version);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, desired_mode) == 24, off_desired_mode);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, desired_gain_millidb) == 28, off_desired_gain);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, lease_ms) == 32, off_lease_ms);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, desired_flags) == 36, off_desired_flags);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, desired_reserved) == 40, off_desired_reserved);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_seq) == 48, off_actual_seq);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, ack_desired_seq) == 52, off_ack_desired_seq);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_version) == 56, off_actual_version);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_mode) == 60, off_actual_mode);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_frame) == 64, off_actual_frame);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_processed) == 72, off_actual_processed);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_generation) == 80, off_actual_generation);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_deadline_qpc) == 88, off_actual_deadline);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_qpc) == 96, off_actual_qpc);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_flags) == 104, off_actual_flags);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, component_pid) == 108, off_component_pid);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, sample_rate) == 112, off_sample_rate);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, channels) == 116, off_channels);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, actual_lock_generation) == 120, off_actual_lock_gen);
AL_APO_LAYOUT_ASSERT(offsetof(AudioLensApoControlBlock, reserved2) == 124, off_reserved2);

#ifndef AUDIOLENS_APO_LAYOUT_ONLY
#ifdef __cplusplus
extern "C" {
#endif
// {A75DDA11-5248-42DC-91CD-0D22BF70B131}
static const CLSID CLSID_AudioLens = {0xa75dda11, 0x5248, 0x42dc, {0x91,0xcd,0x0d,0x22,0xbf,0x70,0xb1,0x31}};
// 同一 DLL 实例，锁定后发送。版本严格递增，续租也用新版本。0 直通，1 峰值 EQ，2 静音。
// gainDb 为 [-12,12]，leaseMs 为 [1,5000]。租约过期后下一块直通。S_OK 只表示已接收。
HRESULT WINAPI AudioLensSetControl(IAudioProcessingObject *apo, uint32_t version, uint32_t mode,
                                    float gainDb, uint32_t leaseMs);
// S_FALSE 表示尚无有效回执。S_OK 返回实际应用的版本、模式及锁定后首个生效帧（从零开始）。
// 帧号相对当前锁定代次；重新锁定后从 0 重新计数，需核对代次时用共享块 actual_lock_generation
// 与跨锁定单调的 actual_processed。
HRESULT WINAPI AudioLensGetReceipt(IAudioProcessingObject *apo, uint32_t *version, uint32_t *mode, uint64_t *frame);
#ifdef __cplusplus
}
#endif
#endif
