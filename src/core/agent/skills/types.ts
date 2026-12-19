import type { MeasurementResult } from "../../measure/types";
import type { ParamState } from "../../params/types";
import type { PresetIntensity } from "../../params/builtin-presets";
import type { AgentGoalSpec } from "../types";

export const SKILL_IDS = [
  "live-space",
  "edm-impact",
  "dialogue-room",
  "split-sibilance",
  "program-delivery",
  "codec-headroom",
] as const;
export type AudioSkillId = (typeof SKILL_IDS)[number];

export interface SkillInput {
  readonly text: string;
  readonly measurement: MeasurementResult;
  readonly params: ParamState;
  readonly intensity: PresetIntensity;
}

export interface SkillDecision {
  readonly evidence: string;
  readonly patch: Record<string, unknown>;
  readonly target: Record<string, number>;
  readonly tolerance?: Record<string, number>;
}

export interface AudioSkill {
  readonly id: AudioSkillId;
  readonly name: string;
  readonly match: RegExp;
  readonly instruction: string;
  readonly modules: readonly string[];
  readonly decide: (input: SkillInput) => SkillDecision;
}

export interface SkillTurn {
  readonly message: string;
  readonly skill?: AudioSkill;
  readonly action?: { goal: AgentGoalSpec; patch: Record<string, unknown>; confirm: boolean };
}
