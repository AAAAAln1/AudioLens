/**
 * 全局模块参数定义。
 */
import type { ParamDefinition } from "../types";

/** 全局参数。 */
export const GLOBAL_PARAMS: readonly ParamDefinition[] = [
  {
    key: "global.processingMode",
    module: "global",
    label: "处理模式",
    type: "enum",
    options: ["preview", "final"],
    default: "final",
    unit: "—",
    tier: 2,
    hint: "预览模式限制迭代轮数",
    impact: "preview 时 eq.iterations ≤ 1",
  },
  {
    key: "global.uiDensity",
    module: "global",
    label: "界面密度",
    type: "enum",
    options: ["comfortable", "compact"],
    default: "comfortable",
    unit: "—",
    tier: 2,
    hint: "参数面板的显示密度",
    impact: "仅影响布局",
  },
  {
    key: "global.showAdvanced",
    module: "global",
    label: "显示高级参数",
    type: "boolean",
    default: false,
    unit: "—",
    tier: 2,
    hint: "是否默认展开 L3 专家区域",
    impact: "仅影响显示",
  },
  {
    key: "global.locale",
    module: "global",
    label: "语言",
    type: "enum",
    options: ["zh-CN"],
    default: "zh-CN",
    unit: "—",
    tier: 2,
    hint: "界面语言",
    impact: "固定中文",
  },
  {
    key: "global.uiTheme",
    module: "global",
    label: "主题",
    type: "enum",
    options: ["light", "dark"],
    default: "light",
    unit: "—",
    tier: 2,
    hint: "明暗主题",
    impact: "仅影响显示",
  },
];
