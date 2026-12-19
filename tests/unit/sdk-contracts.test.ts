import { describe, expect, it } from "vitest";
import { MODULE_REGISTRY } from "../../src/core/modules/registry";
import { PRODUCT_STAGE_NAMES } from "../../src/core/process/product-chain";
import {
  SDK_API_VERSION,
  registryModuleToManifest,
  validateAudioModule,
  validatePluginManifest,
  type AudioModule,
} from "../../src/core/sdk/contracts";

describe("SDK 契约 v1", () => {
  it("注册表 19 个模块均可映射为合法清单", () => {
    expect(MODULE_REGISTRY).toHaveLength(19);
    for (const module of MODULE_REGISTRY) {
      const manifest = registryModuleToManifest(module);
      expect(validatePluginManifest(manifest).ok).toBe(true);
      const contract: AudioModule = {
        manifest,
        process: async (block) => block,
      };
      expect(validateAudioModule(contract).ok).toBe(true);
    }
  });

  it("产品链阶段名来自注册表是唯一事实源", () => {
    const names = [...MODULE_REGISTRY].sort((a, b) => a.stage - b.stage).map((module) => module.name);
    expect([...PRODUCT_STAGE_NAMES]).toEqual(names);
  });

  it("拒绝非法 ID、版本、API 版本与权限", () => {
    const base = {
      id: "audiolens.demo",
      name: "Demo",
      version: "1.0.0",
      apiVersion: SDK_API_VERSION,
      entry: "internal:demo",
      capabilities: ["dsp.module"],
      permissions: ["audio.read"],
    };
    expect(validatePluginManifest(base).ok).toBe(true);
    expect(validatePluginManifest({ ...base, id: "Demo" }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, version: "1.0" }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, apiVersion: "2.0" }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, permissions: ["network"] }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, capabilities: [] }).ok).toBe(false);
  });

  it("模块契约要求 process 与确定性声明", () => {
    const manifest = registryModuleToManifest(MODULE_REGISTRY[0]!);
    expect(validateAudioModule({ manifest }).ok).toBe(false);
    expect(
      validateAudioModule({
        manifest: { ...manifest, deterministic: false },
        process: async (block: never) => block,
      }).ok,
    ).toBe(false);
  });

  it("拒绝非对象、空名称、空入口与非法可选字段", () => {
    const base = {
      id: "audiolens.demo",
      name: "Demo",
      version: "1.0.0",
      apiVersion: SDK_API_VERSION,
      entry: "internal:demo",
      capabilities: ["dsp.module"],
      permissions: ["audio.read"],
    };
    expect(validatePluginManifest(null).ok).toBe(false);
    expect(validatePluginManifest("manifest").ok).toBe(false);
    expect(validatePluginManifest({ ...base, name: "   " }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, entry: "" }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, capabilities: ["unknown.capability"] }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, permissions: "audio.read" }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, minAppVersion: "1.0" }).ok).toBe(false);
    expect(validatePluginManifest({ ...base, minAppVersion: "1.0.0" }).ok).toBe(true);
  });

  it("模块契约拒绝非对象、非法 dispose/requires/conflicts/latency", () => {
    const manifest = registryModuleToManifest(MODULE_REGISTRY[0]!);
    expect(validateAudioModule(null).ok).toBe(false);
    expect(validateAudioModule({ manifest, process: "not-a-function" }).ok).toBe(false);
    expect(
      validateAudioModule({
        manifest,
        process: async (block: never) => block,
        dispose: 1,
      }).ok,
    ).toBe(false);
    expect(
      validateAudioModule({
        manifest: { ...manifest, requires: "x" },
        process: async (block: never) => block,
      }).ok,
    ).toBe(false);
    expect(
      validateAudioModule({
        manifest: { ...manifest, conflicts: "x" },
        process: async (block: never) => block,
      }).ok,
    ).toBe(false);
    expect(
      validateAudioModule({
        manifest: { ...manifest, latencySamples: -1 },
        process: async (block: never) => block,
      }).ok,
    ).toBe(false);
  });
});
