import { describe, expect, it } from "vitest";
import {
  getParamConsumer,
  isParamAvailable,
  listUnavailableParams,
  listUnknownConsumers,
} from "../../src/core/params/consumers";
import { PARAM_KEYS } from "../../src/core/params/schema/index";

describe("参数消费者表", () => {
  it("每个 schema 参数都有消费者登记", () => {
    expect(listUnknownConsumers(PARAM_KEYS)).toEqual([]);
  });

  it("未接入参数在两套链路都不可用", () => {
    const dead = [
      "eq.maskingThresholdDb",
      "loudness.targetMode",
      "peak.oversampling",
      "diagnosis.mudDb",
      "output.format",
      "output.dither",
      "output.metadataPreserve",
      "global.uiTheme",
      "reference.enabled",
    ];
    for (const key of dead) {
      expect(isParamAvailable(key, "competition")).toBe(false);
      expect(isParamAvailable(key, "product")).toBe(false);
    }
  });

  it("核心参数两链可用，产品参数仅产品链可用", () => {
    for (const key of [
      "eq.step",
      "dynamics.maxBoostDb",
      "loudness.targetLufs",
      "filter.highPassHz",
      "output.bitDepth",
      "diagnosis.clippingLevel",
    ]) {
      expect(isParamAvailable(key, "competition")).toBe(true);
      expect(isParamAvailable(key, "product")).toBe(true);
    }
    for (const key of [
      "dynamicEq.enabled",
      "deEsser.enabled",
      "transient.enabled",
      "saturation.enabled",
      "stereo.enabled",
      "denoise.enabled",
      "dereverb.enabled",
      "sections.enabled",
      "automation.enabled",
      "declip.mode",
    ]) {
      expect(isParamAvailable(key, "competition")).toBe(false);
      expect(isParamAvailable(key, "product")).toBe(true);
    }
    expect(isParamAvailable("filter.deEssAmountDb", "competition")).toBe(true);
    expect(isParamAvailable("filter.deEssAmountDb", "product")).toBe(false);
  });

  it("未接入列表随链变化且包含已知死参数", () => {
    const competition = listUnavailableParams(PARAM_KEYS, "competition");
    const product = listUnavailableParams(PARAM_KEYS, "product");
    expect(competition.length).toBeGreaterThan(product.length);
    expect(product).toContain("reference.enabled");
    expect(product).toContain("output.dither");
    expect(product).not.toContain("dynamicEq.enabled");
    expect(competition).toContain("dynamicEq.enabled");
  });

  it("消费者信息可用于审计", () => {
    expect(getParamConsumer("eq.step")?.consumers.length).toBeGreaterThan(0);
    expect(getParamConsumer("reference.enabled")?.availability).toBe("none");
  });
});
