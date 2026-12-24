/**
 * 简体中文文案入口。
 *
 * 全部界面文案集中在本目录；组件只允许通过 t() 读取。
 */
import { STUDIO_MESSAGES } from "./catalog/studio";
import { MESSAGE_TEXT } from "../../core/diagnose/messageKeys";
import { AGENT_MESSAGES } from "./catalog/agent";
import { AGENT_ZONE_MESSAGES } from "./catalog/agent-zone";
import { MODEL_MESSAGES } from "./catalog/agent-models";
import { AUDIO_MESSAGES } from "./catalog/audio";
import { GUIDE_MESSAGES } from "./catalog/guide";
import { SHELL_MESSAGES } from "./catalog/shell";
import { VIEW_MESSAGES } from "./catalog/view";

const catalog: Record<string, string> = {
  "live.title": "实时调音台",
  "live.short": "实时",
  ...STUDIO_MESSAGES,
  ...SHELL_MESSAGES,
  ...AUDIO_MESSAGES,
  ...AGENT_MESSAGES,
  ...GUIDE_MESSAGES,
  ...AGENT_ZONE_MESSAGES,
  ...MODEL_MESSAGES,
  ...VIEW_MESSAGES,
};

for (const [code, text] of Object.entries(MESSAGE_TEXT)) {
  catalog[`diagnosis.${code}.title`] = text.title;
  catalog[`diagnosis.${code}.detail`] = text.detail;
}

/**
 * 读取文案。
 *
 * @param key 消息键
 * @param fallback 缺省回退；未提供时回退到消息键本身
 * @returns 文案
 */
export function t(key: string, fallback?: string): string {
  return catalog[key] ?? fallback ?? key;
}

/**
 * 判断文案是否存在。
 *
 * @param key 消息键
 * @returns 是否存在
 */
export function hasMessage(key: string): boolean {
  return key in catalog;
}

/**
 * 读取全部文案（只读副本）。
 *
 * @returns 文案表
 */
export function messages(): Readonly<Record<string, string>> {
  return catalog;
}
