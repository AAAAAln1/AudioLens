/**
 * 流水线导出：WAV 与参数 JSON，统一错误码与下载注入。
 */
import { AudioLensError, toAudioLensError } from "../core/errors";
import { buildParamsExport } from "../core/export/params";
import { buildWavExport } from "../core/export/wav";
import type { DownloadFn } from "./download";
import type { PipelineState } from "./pipeline-state";

/** 导出器依赖。 */
export interface PipelineExportInput {
  /** 读取当前状态。 */
  readonly getState: () => PipelineState;
  /** 下载实现。 */
  readonly download: DownloadFn;
  /** 流式模式已渲染的音频；优先直接下载。 */
  readonly getRenderedAudio?: () => { readonly blob: Blob; readonly fileName: string } | null;
}

/** 导出器。 */
export interface PipelineExports {
  /** 导出 WAV。 */
  exportWav(): void;
  /** 导出参数 JSON。 */
  exportParams(): void;
}

/**
 * 创建导出器。
 *
 * @param input 依赖
 * @returns 导出方法
 */
export function createPipelineExports(input: PipelineExportInput): PipelineExports {
  const exportWav = (): void => {
    const current = input.getState();
    const result = current.processResult;
    if (!result) {
      throw new AudioLensError("EXPORT_FAILED", "尚未生成处理结果");
    }
    try {
      const rendered = input.getRenderedAudio?.();
      if (rendered) {
        input.download(rendered.blob, rendered.fileName);
        return;
      }
      const exported = buildWavExport(result, current.params, current.fileName);
      input.download(new Blob([exported.bytes], { type: "audio/wav" }), exported.fileName);
    } catch (error) {
      throw toAudioLensError(error, "EXPORT_FAILED");
    }
  };

  const exportParams = (): void => {
    try {
      const current = input.getState();
      const exported = buildParamsExport(current.params, current.fileName);
      input.download(new Blob([exported.text], { type: "application/json" }), exported.fileName);
    } catch (error) {
      throw toAudioLensError(error, "EXPORT_FAILED");
    }
  };

  return { exportWav, exportParams };
}
