# 算法与参数来源

## FFT

- radix-2 Cooley-Tukey，长度必须为 2 的幂。
- 频谱分析默认 FFT 长度 4096；STFT 默认 4096，hop 1024，支持 2048/4096/8192。
- 窗函数：分析窗与合成窗均为 sqrt-Hann；合成按窗平方和归一化。
- 单声道基准：`mono = (left + right) / 2`。

## K 加权与 LUFS

- ITU-R BS.1770-4：一级高 shelf + 一级高通，48kHz 系数来自标准。
- 积分响度：400ms 块（19200 采样点），步长 100ms（4800 采样点）。
- 门限：绝对 -70 LUFS，相对 -10 LU。
- 公式：`LUFS = -0.691 + 10 * log10(sum(G_i * meanSquare_i))`。
- 非 48kHz 输入先重采样到 48kHz。

## LRA

- 短时响度窗口 3s（144000 采样点），步长 1s（48000 采样点）。
- LRA = 短时响度 95% 分位数 - 10% 分位数。

## True Peak

- 4 倍过采样。
- 32 阶 Kaiser 窗 sinc 插值，beta = 8.6。
- 取过采样信号绝对值最大值的 dBTP。
- 双声道取两声道最大值。

## 17 段频段

- 边界：20, 40, 60, 90, 120, 160, 220, 300, 420, 600, 900, 1300, 1900, 2800, 4200, 6200, 9000, 20000。
- 段能量为段内 FFT 幅度平方和；相对总能量转 dB，总能量为 0 时输出 -120 dB。
- 跨帧聚合使用能量加权；禁止算术平均与丢弃低能量帧。
- `bandDeviationDb` 返回按参考曲线均值对齐后的实测曲线，与目标曲线同尺度。

## 闭环 EQ

- `deviation = bandDeviationDb(current, target)`。
- `correction[i] = clamp(target[i] - deviation[i], -maxCut[i], +maxBoost[i])`。
- 17 点修正按频段中心频率转换为 PCHIP 曲线，再做 `smoothingBins` 宽度移动平均。
- STFT 域施加增益曲线，ISTFT 重构。
- 迭代：`correction[i] = clamp(correction[i] + eq.step * residual[i], -maxCut[i], +maxBoost[i])`。
- 撞顶且残差 > 1.5 dB 时告警 `EQ_CAP_HIT_<i>`。

## 四分频动态（向上压缩）

- 4 阶 Linkwitz-Riley 在 200Hz、2000Hz、8000Hz 分频。
- 包络：`attackCoef = exp(-1 / attackSamples)`，`releaseCoef = exp(-1 / releaseSamples)`。
- 低于 threshold 时 `gainDb = min(maxBoostDb, (thresholdDb - envDb) * (1 - 1 / ratio))`。
- 增益逐采样平滑；`stereoLink` 控制左右共用包络。
- 合峰超过 1.0 时等比例衰减并写 `DYNAMICS_SUM_OVER`。

## 软削波

- knee `k`，ceiling `c`；`abs(x) <= k` 时直通。
- 超过 knee：`t = (abs(x) - k) / (1 - k)`，按 tanh / atan / cubic 整形。
- `y = sign(x) * (k + (c - k) * shaped)`，输出单调、连续、无 NaN。

## 峰值收敛

- 目标真峰值 `targetTp = loudness.targetTruePeakDbtp`。
- 每轮 `gainDb = targetTp - currentTp - peak.limiterMarginDb`，施加后重新软削波。
- 最多 `peak.peakIterations` 轮；最终真峰值 ≤ `targetTp + 0.1 dB`。

## 确定性指纹

- FNV-1a 64-bit，对输出采样点 IEEE-754 位模式（小端字节序）计算。
- 指纹为 16 位十六进制字符串；同一输入、同一参数、同一版本必须一致。
