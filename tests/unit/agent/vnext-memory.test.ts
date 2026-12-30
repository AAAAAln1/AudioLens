import { describe, expect, it } from "vitest";
import type { PreferenceRecord, TastePreferenceRecord } from "../../../src/core/agent/vnext/preference-records";
import { resolvePreferences } from "../../../src/core/agent/vnext/preference-resolve";
import { createPreferenceStore, type PreferenceStorage } from "../../../src/core/agent/vnext/preference-store";
import { usePreferenceLocks } from "./preference-locks";
usePreferenceLocks();
class MemoryStorage implements PreferenceStorage {
  data = new Map<string, string>();
  failWrites = false;
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.failWrites) throw new Error("quota");
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

const COMMON_VOICE = {
  kind: "taste" as const,
  scope: "common" as const,
  mode: "studio" as const,
  purpose: null,
  deviceKey: null,
  dimension: "voice_position",
  direction: "more" as const,
  strength: "slight" as const,
  comparisons: 0,
};

function tasteRecord(overrides: Partial<TastePreferenceRecord>): TastePreferenceRecord {
  return {
    id: "rec-1",
    revision: 1,
    schemaVersion: 1,
    kind: "taste",
    scope: "common",
    source: "user_confirmed",
    mode: "studio",
    purpose: null,
    deviceKey: null,
    dimension: "voice_position",
    direction: "more",
    strength: "slight",
    comparisons: 0,
    distribution: null,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    ...overrides,
  };
}

describe("P04/M02/M05 本机偏好存储、并发与损坏保护", () => {
  it("确认保存一条方向记录、刷新可读、覆盖需旧修订、失败不误报", async () => {
    const storage = new MemoryStorage();
    const store = createPreferenceStore(storage, { now: () => "2026-12-29T01:00:00.000Z", nextId: () => "pref-1" });
    expect(store.load()).toMatchObject({ ok: true, records: [], storeRevision: 0 });
    const preview = store.preview(COMMON_VOICE);
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.preview.existing).toBeNull();
      expect(preview.preview.next.summary).toBe("人声稍近一点");
      expect(preview.preview.storeRevision).toBe(0);
    }
    const saved = await store.save(COMMON_VOICE, { expectedStoreRevision: 0 });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.record).toMatchObject({ id: "pref-1", revision: 1, comparisons: 0, scope: "common" });
    // 刷新（新实例）仍能读取与删除。
    const reloaded = createPreferenceStore(storage);
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.list()[0]?.id).toBe("pref-1");
    // 覆盖：未声明旧修订返回冲突与旧值；声明后才替换并递增修订。
    const conflict = await reloaded.save({ ...COMMON_VOICE, strength: "clear" });
    expect(conflict).toMatchObject({ ok: false, code: "CONFLICT", existing: { revision: 1 } });
    const replaced = await reloaded.save({ ...COMMON_VOICE, strength: "clear" }, { expectedExistingRevision: 1 });
    expect(replaced.ok).toBe(true);
    if (replaced.ok) {
      expect(replaced.record.id).toBe("pref-1");
      expect(replaced.record.revision).toBe(2);
      expect(replaced.replaced?.revision).toBe(1);
    }
  });

  it("存储失败说本机保存失败且可重试；删除失败不显示已删除", async () => {
    const storage = new MemoryStorage();
    const store = createPreferenceStore(storage, { nextId: () => "pref-x" });
    storage.failWrites = true;
    const failed = await store.save(COMMON_VOICE);
    expect(failed).toMatchObject({ ok: false, code: "STORAGE_FAILED" });
    expect(store.list()).toHaveLength(0);
    storage.failWrites = false;
    const retried = await store.save(COMMON_VOICE);
    expect(retried.ok).toBe(true);
    if (!retried.ok) return;
    storage.failWrites = true;
    expect(await store.remove(retried.record.id)).toMatchObject({ ok: false, code: "STORAGE_FAILED" });
    expect(store.list()).toHaveLength(1);
    storage.failWrites = false;
    expect(await store.remove("missing")).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await store.remove(retried.record.id, { expectedRevision: 99 })).toMatchObject({
      ok: false,
      code: "CONFLICT",
    });
    expect(await store.remove(retried.record.id, { expectedRevision: 1 })).toMatchObject({ ok: true });
    expect(store.list()).toHaveLength(0);
  });

  it("损坏数据不覆盖；同源两标签并发替换不静默覆盖", async () => {
    const storage = new MemoryStorage();
    storage.data.set("audiolens.preferences.v1", "{broken json");
    const corrupt = createPreferenceStore(storage);
    expect(corrupt.load()).toMatchObject({ ok: false, corrupt: true });
    expect(await corrupt.save(COMMON_VOICE)).toMatchObject({ ok: false, code: "CORRUPT" });
    expect(storage.getItem("audiolens.preferences.v1")).toBe("{broken json");
    // 未知版本记录：不采用、不改写。
    storage.data.set("audiolens.preferences.v1", JSON.stringify({ schemaVersion: 2, records: [], revision: 3 }));
    const unknown = createPreferenceStore(storage);
    expect(unknown.load()).toMatchObject({ ok: false, corrupt: true });
    expect(await unknown.save(COMMON_VOICE)).toMatchObject({ ok: false, code: "CORRUPT" });
    // 两标签并发。
    storage.data.clear();
    const tabA = createPreferenceStore(storage);
    const tabB = createPreferenceStore(storage);
    const base = tabA.load();
    expect(base.storeRevision).toBe(0);
    expect((await tabA.save(COMMON_VOICE, { expectedStoreRevision: 0 })).ok).toBe(true);
    const stale = await tabB.save({ ...COMMON_VOICE, strength: "moderate" }, { expectedStoreRevision: 0 });
    expect(stale).toMatchObject({ ok: false, code: "CONFLICT", storeRevision: 1 });
    const fresh = await tabB.save(
      { ...COMMON_VOICE, strength: "moderate" },
      { expectedStoreRevision: 1, expectedExistingRevision: 1 },
    );
    expect(fresh.ok).toBe(true);
  });

  it("交互偏好与本机隔离：独立键不与模型配置混用", async () => {
    const storage = new MemoryStorage();
    const store = createPreferenceStore(storage);
    expect((await store.save({ kind: "interaction", option: "detail", value: "concise" })).ok).toBe(true);
    expect((await store.save({ kind: "interaction", option: "blindLabels", value: "on" })).ok).toBe(true);
    expect(await store.save({ kind: "interaction", option: "detail", value: "verbose" })).toMatchObject({
      ok: false,
      code: "INVALID",
    });
    expect(store.readInteraction("detail", "standard")).toBe("concise");
    expect(store.readInteraction("blindLabels", "off")).toBe("on");
    expect(storage.data.has("audiolens.agent.v1")).toBe(false);
    // 设备范围需要稳定设备标识。
    expect(await store.save({ ...COMMON_VOICE, scope: "device", deviceKey: null })).toMatchObject({
      ok: false,
      code: "INVALID",
    });
  });
});

describe("M03/M07 读取、冲突与最小摘要", () => {
  const records: PreferenceRecord[] = [
    tasteRecord({
      id: "common-voice",
      scope: "common",
      mode: "studio",
      dimension: "voice_position",
      direction: "more",
      strength: "slight",
      updatedAt: "2026-12-01",
    }),
    tasteRecord({
      id: "purpose-voice",
      scope: "purpose",
      mode: "studio",
      purpose: "podcast",
      dimension: "voice_position",
      direction: "more",
      strength: "moderate",
      updatedAt: "2026-12-02",
      revision: 2,
    }),
    tasteRecord({
      id: "device-voice",
      scope: "device",
      mode: "live",
      deviceKey: "dev-A",
      dimension: "voice_position",
      direction: "less",
      strength: "slight",
      updatedAt: "2026-12-03",
    }),
    tasteRecord({
      id: "device-purpose-comfort",
      scope: "device-purpose",
      mode: "studio",
      purpose: "podcast",
      deviceKey: "dev-A",
      dimension: "comfort",
      direction: "more",
      strength: "clear",
      updatedAt: "2026-12-04",
    }),
    {
      id: "i-detail",
      revision: 1,
      schemaVersion: 1,
      kind: "interaction",
      scope: "common",
      source: "user_confirmed",
      option: "detail",
      value: "concise",
      createdAt: "2026-12-01",
      updatedAt: "2026-12-01",
    },
  ];

  it("同方向只命中具体度最高一条，不同方向可并存，用户可看到命中与忽略原因", async () => {
    const resolved = resolvePreferences({ mode: "studio", purpose: "podcast", deviceKey: "dev-A" }, records);
    const voice = resolved.hints.find((hint) => hint.direction === "voice_position");
    expect(voice?.scope).toBe("purpose"); // studio 不接收 live 设备记录
    expect(voice?.recordId).toBe("purpose-voice");
    const comfort = resolved.hints.find((hint) => hint.direction === "comfort");
    expect(comfort).toBeUndefined();
    expect(resolved.ignored.find((r) => r.recordId === "device-purpose-comfort")?.reason).toBe("studio_ignores_device");
    const scoped = [
      ...records,
      tasteRecord({
        id: "headphones",
        mode: "live",
        scope: "device-purpose",
        deviceKey: "dev-A",
        purpose: "podcast",
        dimension: "comfort",
        strength: "clear",
      }),
    ];
    const live = resolvePreferences({ mode: "live", purpose: "podcast", deviceKey: "dev-A" }, scoped);
    expect(live.hints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ recordId: "headphones", strength: "clear" }),
        expect.objectContaining({ recordId: "device-voice" }),
      ]),
    );
    expect(resolved.ignored.map((entry) => `${entry.recordId}:${entry.reason}`)).toEqual(
      expect.arrayContaining(["common-voice:less_specific", "device-voice:studio_ignores_device"]),
    );
    expect(resolved.interactions.detail).toBe("concise");
    expect(resolved.revisions["purpose-voice"]).toBe(2);
    const noDevice = resolvePreferences({ mode: "studio", purpose: "podcast" }, records);
    expect(noDevice.hints.find((hint) => hint.direction === "voice_position")?.scope).toBe("purpose");
    expect(noDevice.ignored.map((entry) => entry.reason)).toContain("studio_ignores_device");
    expect(
      resolvePreferences({ mode: "live", purpose: "podcast" }, scoped).ignored.map((entry) => entry.reason),
    ).toContain("device_mismatch");
    const otherPurpose = resolvePreferences({ mode: "studio", purpose: "music" }, records);
    expect(otherPurpose.hints.find((hint) => hint.direction === "voice_position")?.scope).toBe("common");
    expect(otherPurpose.ignored.find((entry) => entry.recordId === "purpose-voice")?.reason).toBe("purpose_mismatch");
  });

  it("明确当前要求优先；Live 适配通用方向且不读取 Studio 设备补偿", async () => {
    const blocked = resolvePreferences(
      { mode: "studio", purpose: "podcast", deviceKey: "dev-A", blockedDirections: ["voice_position"] },
      records,
    );
    expect(blocked.hints.some((hint) => hint.direction === "voice_position")).toBe(false);
    expect(blocked.ignored.filter((entry) => entry.reason === "explicit_conflict").length).toBeGreaterThanOrEqual(2);
    const ignoredAll = resolvePreferences({ mode: "studio", ignoreAll: true }, records);
    expect(ignoredAll.hints).toEqual([]);
    expect(ignoredAll.ignored.every((entry) => entry.reason === "ignored_for_this_task")).toBe(true);
    const disabled = resolvePreferences({ mode: "studio", disableForTask: true }, records);
    expect(disabled.hints).toEqual([]);
    const live = resolvePreferences({ mode: "live", deviceKey: "dev-A" }, records);
    // Device-specific Studio 记录不可被 Live 借用；通用人声方向跨模式适配到 speech。
    expect(live.hints.find((hint) => hint.recordId === "device-purpose-comfort")).toBeUndefined();
    const crossMode = resolvePreferences({ mode: "live" }, records);
    expect(crossMode.hints[0]).toMatchObject({ direction: "speech", sign: "more", crossMode: true });
    // Live 自己的设备记录在匹配设备上命中，换设备后舍弃。
    const liveDevice = resolvePreferences({ mode: "live", deviceKey: "dev-A" }, [records[2]!]);
    expect(liveDevice.hints[0]).toMatchObject({ direction: "speech", sign: "less" });
    const liveOther = resolvePreferences({ mode: "live", deviceKey: "dev-B" }, [records[2]!]);
    expect(liveOther.hints).toEqual([]);
    expect(liveOther.ignored[0]?.reason).toBe("device_mismatch");
  });
});
