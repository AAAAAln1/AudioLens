# AudioLens 第三方声明

本页覆盖网页中的 `@ffmpeg/core@0.12.10`（单线程）、`vue@3.5.13` 和本机服务中的 `ws@8.23.1`。分发前仍需完成下方清单，并核对各原生发行物的依赖及许可。

## Vue 与 ws

Vue 提供网页界面。ws 用于本机服务的 WebSocket 事件订阅。两者均按 MIT 许可使用，以下保留安装包内的版权与许可全文。

### vue 3.5.13

```text
The MIT License (MIT)

Copyright (c) 2018-present, Yuxi (Evan) You

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### ws 8.23.1

```text
Copyright (c) 2011 Einar Otto Stangvik <einaros@gmail.com>
Copyright (c) 2013 Arnout Kazemier and contributors
Copyright (c) 2016 Luigi Pinca and contributors

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## 许可与用途

AudioLens 在 `src/core/video/wasm-bridge.ts` 中导入 `@ffmpeg/core` 和 `@ffmpeg/core/wasm?url`，用于浏览器内视频处理。npm 包列明作者为 Jerome Wu，许可为 **GPL-2.0-or-later**。接收者可选择 GNU GPL 第 2 版或任何后续版本。软件按现状提供，在适用法律允许的范围内不提供担保，详见 GPL 第 11、12 条。

[GNU GPL 第 2 版英文全文](licenses/GPL-2.0.txt) 逐字节取自 [FFmpeg n5.1.4 的 COPYING.GPLv2](https://raw.githubusercontent.com/FFmpeg/FFmpeg/n5.1.4/COPYING.GPLv2)，SHA-256 为 `8177f97513213526df2cf6184d8ff986c675afb514d4e68a404010521b880643`。另见 [GNU 官方文本](https://www.gnu.org/licenses/old-licenses/gpl-2.0.txt)。

## 发布包与源码定位

- [npm 版本元数据](https://registry.npmjs.org/@ffmpeg%2fcore/0.12.10) 与 [官方发布包](https://registry.npmjs.org/@ffmpeg/core/-/core-0.12.10.tgz) 的许可和版本与本地锁文件一致。锁文件使用 npmmirror，官方包的 SHA-512 与锁文件一致。包内仅有 `package.json` 及 ESM、UMD 两套 JS 和 WASM，5 个文件均与本地安装逐字节一致。
- [ffmpeg.wasm 的 core 发布提交 71aa99d](https://github.com/ffmpegwasm/ffmpeg.wasm/commit/71aa99d37c02a7b4c435275ca9ef50e612f6efa1) 的 [包清单](https://github.com/ffmpegwasm/ffmpeg.wasm/blob/71aa99d37c02a7b4c435275ca9ef50e612f6efa1/packages/core/package.json) 明确声明 `0.12.10` 和 `GPL-2.0-or-later`。仓库根目录的 MIT 许可不能替代 core 的声明。[仓库标签 v0.12.10](https://github.com/ffmpegwasm/ffmpeg.wasm/blob/v0.12.10/packages/core/package.json) 中的 core 实为 `0.12.6`。
- [Dockerfile](https://github.com/ffmpegwasm/ffmpeg.wasm/blob/71aa99d37c02a7b4c435275ca9ef50e612f6efa1/Dockerfile) 使用 Emscripten 3.1.40 和 [FFmpeg n5.1.4 源码](https://github.com/FFmpeg/FFmpeg/tree/n5.1.4)。[构建脚本](https://github.com/ffmpegwasm/ffmpeg.wasm/tree/71aa99d37c02a7b4c435275ca9ef50e612f6efa1/build) 包含 `ffmpeg.sh` 和 `ffmpeg-wasm.sh`，[适配源码](https://github.com/ffmpegwasm/ffmpeg.wasm/tree/71aa99d37c02a7b4c435275ca9ef50e612f6efa1/src) 包含 `bind`、`fftools`。WASM 内嵌配置与构建脚本均含 `--enable-gpl`、`--enable-libx264`、`--enable-libx265`，参见 [FFmpeg 许可说明](https://github.com/FFmpeg/FFmpeg/blob/n5.1.4/LICENSE.md)。

| 核验对象                            | 摘要                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| npm 压缩包完整性                    | `sha512-dzNplnn2Nxle2c2i2rrDhqcB19q9cglCkWnoMTDN9Q9l3PvdjZWd1HfSPjCNWc/p8Q3CT+Es9fWOR0UhAeYQZA==` |
| `dist/esm/ffmpeg-core.js` SHA-256   | `67a48f11645f85439f3fde4f2119042c16b374b910206b7a7a24f342e28dcae3`                                |
| `dist/esm/ffmpeg-core.wasm` SHA-256 | `9f57947a5bd530d8f00c5b3f2cb2a3492faa7e5d823315342d6a8656d0a6b7b7`                                |

## 分发前待办

以下按 GPL 第 2 版列出。npm 元数据未给出 `gitHead`，发布提交可用于定位源码，尚未通过重建证明与发布二进制完全对应。上述链接本身不足以完成源码交付。

- [ ] **锁定源码。** 核实实际构建使用的依赖提交，尤其是 x264 的 `4-cores` 和 LAME 的 `master` 等可变引用。归档完整对应源码，包括 FFmpeg、链接库、适配代码、接口定义、补丁、编译和安装脚本，记录工具链及重建步骤并验证。
- [ ] **补齐声明。** 逐项核对 Dockerfile 链接清单与最终产物，包括 x264、x265、libvpx、LAME、Ogg、Theora、Vorbis、Opus、zlib、WebP、FreeType、FriBidi、HarfBuzz、libass、zimg 等。保留适用的版权、许可和免责文本，对修改过的文件标明变更及日期。
- [ ] **确认适用范围。** 结合 JS 打包、Worker 与 WASM 的实际组合方式，评估 GPL 对 AudioLens 其他代码的适用范围、许可证兼容性和接收者权利。单文件嵌入与托管下载分别复核。
- [ ] **落实源码交付。** 按第 3 条选择并执行交付方式。网络下载可在提供二进制的同一地点提供等效的完整对应源码下载。若采用第 3(b) 条书面要约，需向任何第三方有效至少三年，收费不得超过实际介质分发成本。
- [ ] **检查最终交付物。** 确认各发行形态随附本声明、许可全文及其他必要声明，实测接收者可获取对应版本源码。记录发行文件摘要、源码地址及验证结果。仓库中新增文档不会自动保证这些内容进入发行包。
