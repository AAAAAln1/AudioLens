import { checked, controls, type Patch } from "./parameters";

export const sceneBytes = 65536;
export const sceneLimit = 32;
const buses = ["program", "monitor", "record"] as const;
const kinds = ["demo", "file", "mic", "tab"] as const;
type Kind = (typeof kinds)[number];
type Endpoint = { kind: Kind; ref: string | null } | null;
export interface SceneSession {
  readonly rate: number;
  readonly selected: number;
  readonly output: string;
  readonly graph?: { readonly context: object } | null;
  readonly sources: readonly ({
    kind: Kind;
    settings: { deviceId?: string };
    media?: { src: string };
    stream?: { getAudioTracks(): { id: string; readyState: string }[] };
  } | null)[];
  channel(index: number): Patch;
}
export interface WebScene {
  version: 1;
  name: string;
  rate: number;
  selected: number;
  output: string | null;
  buses: typeof buses;
  channels: { input: Endpoint; params: Patch }[];
}

function requireValid(ok: unknown, code = "INVALID_SCENE"): asserts ok {
  if (!ok) throw Error(code);
}
function exact(value: unknown, keys: readonly string[]) {
  requireValid(value && typeof value === "object" && !Array.isArray(value));
  requireValid(Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)));
}

// 端点只保留不透明的本地比对值，不保存名称、文件路径或系统 ID。此值不充当授权。
function reference(scope: string, id?: string) {
  if (!id?.trim()) return null;
  let hash = 0xcbf29ce484222325n;
  const key = `${scope}/${id}`;
  for (let i = 0; i < key.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(key.charCodeAt(i))) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0");
}
function outputRef(session: SceneSession) {
  // 部分浏览器没有 sinkId，只能确认默认逻辑输出。可读时必须与会话选择一致。
  const context = session.graph?.context;
  if (context && "sinkId" in context && context.sinkId !== session.output) return null;
  return session.output === "" ? reference("logical", "default") : reference("output", session.output);
}
function inputRef(source: SceneSession["sources"][number]): Endpoint {
  if (!source) return null;
  const { kind } = source;
  let id: string | undefined;
  if (kind === "demo") id = "promo";
  else if (kind === "file") id = source.media?.src;
  else {
    const track = source.stream?.getAudioTracks()[0];
    if (track?.readyState === "live") {
      const device = source.settings.deviceId;
      id = kind === "tab" || device === "default" || device === "communications" ? track.id : device;
    }
  }
  return { kind, ref: reference(kind, id) };
}
function validRef(value: unknown) {
  return value === null || (typeof value === "string" && /^[a-f0-9]{16}$/.test(value));
}
const ids = controls.map((c) => c.id);
export function validateScene(scene: WebScene, rate = scene?.rate): WebScene {
  requireValid(scene && typeof scene === "object");
  requireValid(scene.version === 1, "UNSUPPORTED");
  exact(scene, ["version", "name", "rate", "selected", "output", "buses", "channels"]);
  requireValid(
    typeof scene.name === "string" &&
      scene.name.trim() &&
      scene.name.length <= 48 &&
      !/[\p{Cc}\p{Cf}]/u.test(scene.name),
    "INVALID_NAME",
  );
  requireValid(Number.isInteger(scene.rate) && scene.rate >= 8000 && scene.rate <= 384000);
  requireValid(Number.isInteger(scene.selected) && scene.selected >= 0 && scene.selected < 4);
  requireValid(validRef(scene.output));
  requireValid(Array.isArray(scene.buses) && scene.buses.length === 3 && buses.every((b, i) => scene.buses[i] === b));
  requireValid(Array.isArray(scene.channels) && scene.channels.length === 4);
  const channels = Array.from(scene.channels, (channel) => {
    exact(channel, ["input", "params"]);
    const { input, params } = channel;
    if (input !== null) {
      exact(input, ["kind", "ref"]);
      requireValid(kinds.includes(input.kind) && validRef(input.ref));
    }
    exact(params, ids);
    const values = checked(params, scene.rate);
    if (rate !== scene.rate) checked(values, rate);
    return { input: input && { ...input }, params: values };
  });
  return { ...scene, name: scene.name.trim(), buses: [...buses], channels };
}

export function captureScene(session: SceneSession, name: string): WebScene {
  return validateScene({
    version: 1,
    name,
    rate: session.rate,
    selected: session.selected,
    output: outputRef(session),
    buses,
    channels: session.sources.map((source, i) => ({ input: inputRef(source), params: session.channel(i) })),
  });
}

/** 始终按物理槽位返回四份独立补丁，选中通道只作场景标记。 */
export function planScene(scene: WebScene, session: SceneSession) {
  const { channels, output } = validateScene(scene, session.rate);
  requireValid(session.sources.length === 4);
  const missingOutput = !output || output !== outputRef(session);
  const missingInputs: number[] = [];
  const patches = channels.map(({ input, params }, i) => {
    const current = inputRef(session.sources[i]!);
    const missing = !!(input || current) && (!input?.ref || input.kind !== current?.kind || input.ref !== current.ref);
    if (missing) missingInputs.push(i);
    // 缺失的独听通道不能压掉其他正常监听路径。静音同时覆盖推子前发送。
    if (missing || missingOutput) return { ...params, mute: 1, solo: 0 };
    return params;
  });
  return { patches, missingInputs, missingOutput };
}

export function exportScene(scene: WebScene) {
  return JSON.stringify(validateScene(scene), null, 2);
}
export function importScene(raw: string): WebScene {
  requireValid(raw.length <= sceneBytes && new TextEncoder().encode(raw).length <= sceneBytes, "TOO_LARGE");
  return validateScene(JSON.parse(raw));
}
export function parseLibrary(raw: string | null): WebScene[] {
  if (raw === null) return [];
  requireValid(raw.length <= sceneBytes * sceneLimit);
  const items: unknown = JSON.parse(raw);
  requireValid(Array.isArray(items) && items.length <= sceneLimit);
  const scenes = items.map((item) => validateScene(item));
  requireValid(new Set(scenes.map((item) => item.name)).size === scenes.length);
  return scenes;
}
