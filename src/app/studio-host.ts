/**
 * Studio vNext 宿主装配：把隔离试听服务、提交端口与身份快照接到工作台流水线。
 */
import { createStudioCommitPort, type CommitExpectation, type StudioCommitPort } from "./studio-commit";
import { createStudioPreviewService, type StudioPreviewService } from "./studio-preview";
import type { UseParamHistoryReturn } from "./useParamHistory";
import type { UsePipelineReturn } from "./usePipeline";

export interface StudioHostDeps {
  readonly pipeline: UsePipelineReturn;
  readonly paramHistory: UseParamHistoryReturn;
  readonly getSelection: () => { readonly startSample: number; readonly endSample: number } | null;
}

export interface StudioHost {
  readonly studioPreview: StudioPreviewService;
  readonly studioCommit: StudioCommitPort;
  getCommitExpectation(): CommitExpectation;
  getSourceVersion(): string;
  canExportResult(): boolean;
}

/**
 * 装配 Studio 隔离试听与提交端口。
 *
 * @param deps 工作台依赖
 * @returns 宿主接口
 */
export function createStudioHost(deps: StudioHostDeps): StudioHost {
  const { pipeline, paramHistory } = deps;
  const studioPreview = createStudioPreviewService({
    getSource: () => pipeline.getAudioSource(),
    getSourceVersion: () => {
      const identity = pipeline.identity;
      const info = pipeline.state.value.audioInfo;
      return [
        identity.sessionId.value,
        identity.paramsRevision.value,
        identity.resultId.value,
        info ? `${info.sampleRate}:${info.channels}:${info.samplesPerChannel}:${info.mode}` : "none",
      ].join("|");
    },
    getParams: () => pipeline.state.value.params,
    getChain: () => pipeline.chain,
    getSelection: () => deps.getSelection(),
    getPlayhead: () => null,
  });
  const studioCommit = createStudioCommitPort({
    pipeline,
    paramHistory,
    nextId: () => `agtxn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  });
  return {
    studioPreview,
    studioCommit,
    getCommitExpectation: () => ({
      sessionId: pipeline.identity.sessionId.value,
      paramsRevision: pipeline.identity.paramsRevision.value,
      resultId: pipeline.identity.resultId.value,
      sourceVersion: `${pipeline.identity.sessionId.value}/${pipeline.identity.paramsRevision.value}/${pipeline.identity.resultId.value}`,
    }),
    getSourceVersion: () => studioPreview.sourceVersion(),
    canExportResult: () => pipeline.identity.canExport.value,
  };
}
