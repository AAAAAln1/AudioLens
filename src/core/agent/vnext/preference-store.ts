import {
  PREFERENCE_STORAGE_KEY,
  isValidPreferenceRecord,
  preferenceRecordKey,
  summarizeTaste,
  type InteractionPreferenceRecord,
  type PreferenceDistribution,
  type PreferenceRecord,
  type TastePreferenceRecord,
} from "./preference-records";

export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}
export type PreferenceStoreErrorCode = "CORRUPT" | "CONFLICT" | "STORAGE_FAILED" | "NOT_FOUND" | "INVALID";
type Failure = {
  readonly ok: false;
  readonly code: PreferenceStoreErrorCode;
  readonly message: string;
  readonly existing?: PreferenceRecord;
  readonly storeRevision?: number;
};
export type PreferenceWriteResult<T = PreferenceRecord> =
  | Failure
  | {
      readonly ok: true;
      readonly record: T;
      readonly replaced: PreferenceRecord | null;
      readonly storeRevision: number;
    };
export interface PreferenceLoadResult {
  readonly ok: boolean;
  readonly corrupt: boolean;
  readonly records: readonly PreferenceRecord[];
  readonly invalidCount: number;
  readonly storeRevision: number;
}
type Metadata = "id" | "schemaVersion" | "revision" | "createdAt" | "updatedAt";
export type TasteInput = Omit<TastePreferenceRecord, Metadata | "distribution" | "source"> & {
  readonly distribution?: PreferenceDistribution | null;
  readonly source?: TastePreferenceRecord["source"];
};
export type InteractionInput = Pick<InteractionPreferenceRecord, "kind" | "option" | "value">;
export type PreferenceInput = TasteInput | InteractionInput;
interface TransactionOptions {
  readonly expectedStoreRevision?: number;
  readonly valid?: () => boolean;
}
export interface SaveOptions extends TransactionOptions {
  readonly expectedExistingRevision?: number;
  readonly expectedId?: string;
}
export type PreferencePreviewFields = (
  | Omit<TastePreferenceRecord, Metadata>
  | Omit<InteractionPreferenceRecord, Metadata>
) & { readonly summary: string };
export interface SavePreview {
  readonly next: PreferencePreviewFields;
  readonly existing: PreferenceRecord | null;
  readonly storeRevision: number;
}
type Change<T> = { records: readonly PreferenceRecord[]; result: T } | Failure;
const MAX_SIZE = 512 * 1024;
const MAX_RECORDS = 256;
const corrupt: Failure = { ok: false, code: "CORRUPT", message: "偏好表无法读取，原数据未覆盖。" };
const unavailable: Failure = { ok: false, code: "STORAGE_FAILED", message: "无法安全写入本机偏好表。" };
const invalid: Failure = { ok: false, code: "INVALID", message: "请核对听感方向、范围和比较依据。" };
function conflict(storeRevision: number, existing?: PreferenceRecord): Failure {
  return {
    ok: false,
    code: "CONFLICT",
    message: "偏好或选择已变化，请核对最新内容后重新确认。",
    storeRevision,
    ...(existing ? { existing } : {}),
  };
}
function validDocument(value: unknown): value is { schemaVersion: 1; revision: number; records: PreferenceRecord[] } {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) return false;
  const { schemaVersion, revision, records } = value as { schemaVersion: unknown; revision: number; records: unknown };
  if (
    schemaVersion !== 1 ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !Array.isArray(records) ||
    records.length > MAX_RECORDS
  )
    return false;
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const record of records) {
    if (!isValidPreferenceRecord(record) || record.revision > revision || ids.has(record.id)) return false;
    const key = preferenceRecordKey(record);
    if (keys.has(key)) return false;
    keys.add(key);
    ids.add(record.id);
  }
  return true;
}
function fields(input: PreferenceInput) {
  if (input.kind === "interaction")
    return {
      kind: input.kind,
      scope: "common" as const,
      source: "user_confirmed" as const,
      option: input.option,
      value: input.value,
    };
  const {
    kind,
    scope,
    mode,
    purpose,
    deviceKey,
    dimension,
    direction,
    strength,
    comparisons,
    source = "user_confirmed",
    distribution = null,
  } = input;
  return { kind, scope, mode, purpose, deviceKey, dimension, direction, strength, comparisons, source, distribution };
}
function browserStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** 默认所有持久化操作共享同源 Web Lock，测试可注入隔离的锁管理器。 */
export function createPreferenceStore(
  storage: PreferenceStorage | null = browserStorage(),
  options: {
    key?: string;
    now?: () => string;
    nextId?: () => string;
    locks?: Pick<LockManager, "request"> | null;
  } = {},
) {
  const key = options.key ?? PREFERENCE_STORAGE_KEY;
  const now = options.now ?? (() => new Date().toISOString());
  const nextId = options.nextId ?? (() => `pref-${globalThis.crypto.getRandomValues(new Uint32Array(4)).join("-")}`);
  function load(): PreferenceLoadResult {
    const bad = { ok: false, corrupt: true, records: [], invalidCount: 1, storeRevision: 0 };
    if (!storage) return bad;
    try {
      const raw = storage.getItem(key);
      if (raw === null) return { ok: true, corrupt: false, records: [], invalidCount: 0, storeRevision: 0 };
      if (raw.length > MAX_SIZE) return bad;
      const doc: unknown = JSON.parse(raw);
      if (!validDocument(doc)) return bad;
      return { ok: true, corrupt: false, records: doc.records, invalidCount: 0, storeRevision: doc.revision };
    } catch {
      return bad;
    }
  }
  function preview(input: PreferenceInput, state = load()): { ok: true; preview: SavePreview } | Failure {
    const data = fields(input);
    const stamp = "2000-01-01T00:00:00.000Z";
    if (
      !isValidPreferenceRecord({
        ...data,
        id: "preview",
        schemaVersion: 1,
        revision: 1,
        createdAt: stamp,
        updatedAt: stamp,
      })
    )
      return invalid;
    if (!state.ok) return corrupt;
    const recordKey = preferenceRecordKey(input);
    const existing = state.records.find((r) => preferenceRecordKey(r) === recordKey) ?? null;
    const summary =
      input.kind === "taste"
        ? summarizeTaste(input)
        : `${input.option === "detail" ? "说明详细程度" : "盲听标签"} · ${input.value}`;
    return { ok: true, preview: { next: { ...data, summary }, existing, storeRevision: state.storeRevision } };
  }
  // 等锁期间可能换源、改票或取消。读取、校验、写入和回读必须全部在锁内完成。
  async function transact<T extends object>(
    guard: TransactionOptions,
    change: (state: PreferenceLoadResult) => Change<T>,
  ): Promise<Failure | ({ ok: true; storeRevision: number } & T)> {
    try {
      const locks = options.locks === undefined ? globalThis.navigator?.locks : options.locks;
      if (!storage || !locks) return unavailable;
      return await locks.request(key, { mode: "exclusive" }, () => {
        const state = load();
        if (!state.ok) return corrupt;
        if (
          guard.valid?.() === false ||
          (guard.expectedStoreRevision !== undefined && guard.expectedStoreRevision !== state.storeRevision)
        )
          return conflict(state.storeRevision);
        const update = change(state);
        if ("code" in update) return update;
        const revision = state.storeRevision + 1;
        const doc = { schemaVersion: 1, revision, records: update.records };
        if (!validDocument(doc)) return invalid;
        const raw = JSON.stringify(doc);
        if (raw.length > MAX_SIZE || !validDocument(JSON.parse(raw))) return invalid;
        storage.setItem(key, raw);
        if (storage.getItem(key) !== raw) return unavailable;
        return { ...update.result, ok: true as const, storeRevision: revision };
      });
    } catch {
      return unavailable;
    }
  }
  function save(input: PreferenceInput, guard: SaveOptions = {}): Promise<PreferenceWriteResult> {
    return transact<{ record: PreferenceRecord; replaced: PreferenceRecord | null }>(guard, (state) => {
      const check = preview(input, state);
      if (!check.ok) return check;
      const { existing } = check.preview;
      if (
        existing?.revision !== guard.expectedExistingRevision ||
        (guard.expectedId !== undefined && existing?.id !== guard.expectedId)
      )
        return conflict(state.storeRevision, existing ?? undefined);
      const stamp = now();
      const record: PreferenceRecord = {
        ...fields(input),
        schemaVersion: 1,
        id: existing?.id ?? nextId(),
        createdAt: existing?.createdAt ?? stamp,
        updatedAt: stamp,
        revision: (existing?.revision ?? 0) + 1,
      };
      const records = existing ? state.records.map((r) => (r === existing ? record : r)) : [...state.records, record];
      return { records, result: { record, replaced: existing } };
    });
  }
  function remove(id: string, guard: TransactionOptions & { expectedRevision?: number } = {}) {
    return transact(guard, (state) => {
      const found = state.records.find((r) => r.id === id);
      if (!found) return { ok: false, code: "NOT_FOUND", message: "没有找到该偏好。" };
      if (guard.expectedRevision !== undefined && guard.expectedRevision !== found.revision)
        return conflict(state.storeRevision, found);
      return { records: state.records.filter((r) => r !== found), result: {} };
    });
  }
  function clear(guard: TransactionOptions = {}) {
    return transact(guard, () => ({ records: [], result: {} }));
  }
  const list = () => load().records;
  function readInteraction<T extends string>(option: InteractionInput["option"], fallback: T): T {
    const record = list().find((r) => r.kind === "interaction" && r.option === option);
    return record?.kind === "interaction" ? (record.value as T) : fallback;
  }
  return {
    key,
    load,
    list,
    preview,
    save,
    remove,
    clear,
    readInteraction,
    revision: () => load().storeRevision,
    get: (id: string) => list().find((r) => r.id === id) ?? null,
    summarize: summarizeTaste,
  };
}
export type PreferenceStore = ReturnType<typeof createPreferenceStore>;
export function distributionOf(record: TastePreferenceRecord): PreferenceDistribution | null {
  return isValidPreferenceRecord(record) ? record.distribution : null;
}
