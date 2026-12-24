import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { createEvents } from "./local-http-events.mjs";
import { approvalRoute, createSourceReader, stopSession } from "./local-sources.mjs";
import { isMediaOperation, validateMediaCommand } from "./native-media.mjs";

const HOST = "127.0.0.1";
const API = "/api/live/v1";
const TTL = 300;
const MAX_BODY = 64 * 1024;
const recordingOperations = new Set(["startRecording", "pauseRecording", "resumeRecording", "stopRecording"]);
const statuses = new Map(
  Object.entries({
    INVALID_PARAM: 400,
    PERMISSION_DENIED: 403,
    APPROVAL_REQUIRED: 403,
    REVISION_CONFLICT: 409,
    DEVICE_BUSY: 409,
    DEVICE_LOST: 409,
    INCOMPLETE_SESSION: 409,
    UNSUPPORTED: 422,
    ROUTE_CYCLE: 422,
    OVERLOAD: 429,
    STORAGE_FULL: 507,
    WRITE_STALL: 503,
    MODEL_TIMEOUT: 504,
    TIMEOUT: 504,
    INTERNAL: 500,
  }),
);

function fail(status, reasonCode = "INVALID_PARAM") {
  throw Object.assign(new Error(reasonCode), { status });
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(body);
}

function checkSource(req, origin, mode) {
  const headers = req.headersDistinct;
  for (const key of ["host", "origin", "authorization", "sec-fetch-site", "content-type"]) {
    if (headers[key]?.length > 1) fail(403, "PERMISSION_DENIED");
  }
  const site = req.headers["sec-fetch-site"];
  const from = req.headers.origin;
  if (req.headers.host !== `${HOST}:${req.socket.localPort}`) fail(403, "PERMISSION_DENIED");
  // Chromium 的 HTTP → WS 握手也可能标为 same-site，仍须精确匹配 Origin。
  if (mode === "ws") {
    if (from !== origin || ![undefined, "same-site", "same-origin"].includes(site)) fail(403, "PERMISSION_DENIED");
    return;
  }
  const direct = mode === "static" && (site === "none" || site === undefined);
  if (site !== undefined && site !== "same-origin" && !direct) fail(403, "PERMISSION_DENIED");
  // 浏览器同源 GET 可能省略 Origin。仅静态入口允许直接导航。
  if (from === undefined && req.method === "GET" && (direct || site === "same-origin")) return;
  if (mode === "static" && req.method === "HEAD" && from === undefined) return;
  if (from !== origin) fail(403, "PERMISSION_DENIED");
}

async function readJson(req) {
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"]) ||
    req.headers["content-encoding"]
  )
    fail(415);
  if (Number(req.headers["content-length"]) > MAX_BODY) fail(413);
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BODY) fail(413);
    chunks.push(chunk);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    const body = JSON.parse(text, (_, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) fail(400);
      return value;
    });
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.hasOwn(body, "token")) fail(400);
    return body;
  } catch {
    fail(400);
  }
}

async function serveAsset(req, res, root, files, assetType, studio, quick) {
  if (req.method !== "GET" && req.method !== "HEAD") fail(405);
  const name = req.url === "/" ? "index.html" : req.url.slice(1);
  if (
    !req.url.startsWith("/") ||
    !files.has(name) ||
    !/^[\w.-]+(?:\/[\w.-]+)*$/.test(name) ||
    name.split("/").some((part) => /^\.+$/.test(part))
  )
    fail(404);
  const html = name === "index.html";
  const type = html ? "text/html; charset=utf-8" : assetType(name);
  if (!type) fail(404);
  const path = join(root, name);
  if ((await realpath(path).catch(() => null)) !== path) fail(404);
  let data = await readFile(path);
  // 校验与发送共用同一份字节，标记只注入响应，不改 dist。
  if (createHash("sha256").update(data).digest("hex") !== files.get(name)) fail(500, "INCOMPLETE_SESSION");
  if (html) {
    const page = data.toString();
    const marker =
      '<meta name="audiolens-native" content="1">' +
      (quick ? '<meta name="audiolens-quick" content="1">' : "") +
      (studio?.gateway ? '<meta name="audiolens-local-agent" content="1">' : "") +
      (studio?.export ? '<meta name="audiolens-local-export" content="1">' : "");
    data = /<head\b[^>]*>/i.test(page) ? page.replace(/<head\b[^>]*>/i, `$&${marker}`) : marker + page;
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": Buffer.byteLength(data) }).end(data);
}

export async function serveLocal({ engine, root, files, approve, port = 0, assetType, studio, sources }) {
  if (sources !== undefined && typeof sources !== "function") fail(400);
  const readSources = sources && createSourceReader(sources);
  if (!isAbsolute(root) || !Number.isInteger(port) || port < 0 || port > 65535) fail(400);
  root = await realpath(root);
  assetType ??= (await import("../portable-files.ts")).assetType;
  const manifest = new Map(Object.entries(files));
  const sessions = new Map();
  const pendingCommands = new Map();
  const challenges = new Map();
  let pending = false;
  let failures = [];
  let closing;

  function authenticate(token) {
    const session = sessions.get(token);
    if (!session || session.until <= Date.now()) fail(401, "PERMISSION_DENIED");
    return session;
  }

  function revoke(token, session) {
    sessions.delete(token);
    for (const [cancel, owner] of pendingCommands) if (owner === session) cancel();
  }

  async function controlled(method, body, res, session) {
    if (typeof engine[method] !== "function") fail(422, "UNSUPPORTED");
    if (method === "media") validateMediaCommand(body);
    if (res.destroyed || closing) fail(403, "PERMISSION_DENIED");
    // 即使同一连接流水发送命令，也限制待审批请求数量。
    if (pendingCommands.size >= 64) fail(429, "OVERLOAD");
    const remaining = session.until - Date.now();
    if (remaining <= 0) fail(401, "PERMISSION_DENIED");
    const controller = new AbortController();
    const cancelled = Promise.withResolvers();
    const cancel = () => {
      cancelled.resolve();
      controller.abort();
    };
    pendingCommands.set(cancel, session);
    res.once("close", cancel);
    // 图形窗口续期后，已确认的在途操作仍要受新期限和显式撤销保护。
    function checkDeadline() {
      const left = session.until - Date.now();
      if (left <= 0) cancel();
      else timer = setTimeout(checkDeadline, left);
    }
    let timer = setTimeout(checkDeadline, remaining);
    try {
      // 不依赖引擎在取消后及时返回，撤销时也不能回送迟到的成功回执。
      const result = await Promise.race([engine[method](body, controller.signal, "web"), cancelled.promise]);
      if (controller.signal.aborted || session.until <= Date.now()) fail(401, "PERMISSION_DENIED");
      return result;
    } finally {
      clearTimeout(timer);
      res.off("close", cancel);
      pendingCommands.delete(cancel);
    }
  }

  async function authorize(req, res) {
    const now = Date.now();
    failures = failures.filter((time) => time > now - 60000);
    if (pending || failures.length >= 5) fail(429, "OVERLOAD");
    for (const [key, session] of sessions) if (session.until <= now) revoke(key, session);
    for (const [key, entry] of challenges) if (entry.until <= now) challenges.delete(key);
    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      if (failures.length < 5) failures.push(Date.now());
      throw error;
    }
    // 读取请求体会让出执行权，审批锁必须在最后一次 await 后检查。
    if (pending || failures.length >= 5 || sessions.size >= 256 || challenges.size >= 512) fail(429, "OVERLOAD");
    if (res.destroyed || closing) return;
    pending = true;
    const approval = new AbortController();
    const cancel = () => approval.abort();
    res.once("close", cancel);
    try {
      const { challenge } = body;
      if (typeof challenge !== "string" || !/^[A-F0-9]{8}$/.test(challenge)) fail(400);
      const route = approvalRoute(body, !!readSources);
      if (challenges.has(challenge)) fail(403, "PERMISSION_DENIED");
      challenges.set(challenge, { until: Date.now() + TTL * 1000 });
      const approved = route
        ? await approve(challenge, approval.signal, route)
        : await approve(challenge, approval.signal);
      if (approved !== true || approval.signal.aborted) fail(403, "PERMISSION_DENIED");
      const { sessionId } = await engine.snapshot();
      if (!sessionId || typeof sessionId !== "string") fail(409, "INCOMPLETE_SESSION");
      if (closing || res.destroyed) return;
      const token = randomBytes(32).toString("base64url");
      const until = Date.now() + TTL * 1000;
      challenges.set(challenge, { until });
      sessions.set(token, { sessionId, until });
      json(res, 200, { token, expiresIn: TTL, sessionId });
    } catch (error) {
      failures.push(Date.now());
      throw error;
    } finally {
      res.off("close", cancel);
      pending = false;
    }
  }

  async function handle(req, res) {
    const api = req.url.startsWith(`${API}/`);
    const studioRoute =
      (studio?.export && req.url.split("?")[0] === "/api/local/export") ||
      (studio?.gateway && ["/api/agent", "/api/agent/models"].includes(req.url));
    checkSource(req, origin, api || studioRoute ? "api" : "static");
    if (studioRoute) {
      if (req.method !== "POST" || req.headers.authorization || req.url.includes("#")) fail(403, "PERMISSION_DENIED");
      return studio.middleware(req, res, () => json(res, 404, { reasonCode: "UNSUPPORTED" }));
    }
    if (/[?#]/.test(req.url)) fail(400);
    if (req.method !== "POST" && (req.headers["transfer-encoding"] || Number(req.headers["content-length"]) > 0))
      fail(400);
    if (!api) return serveAsset(req, res, root, manifest, assetType, studio, !!readSources);
    const route = req.url.slice(API.length);
    const post = req.method === "POST";
    if (post && route === "/authorize") return authorize(req, res);
    if (post && ["/sources", "/stop", "/renew"].includes(route) && !readSources) fail(404);
    if (post && route === "/sources") {
      const body = await readJson(req);
      if (closing || res.destroyed) return;
      return json(res, 200, await readSources(body));
    }
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization)?.[1];
    const session = authenticate(token);
    const body = post ? await readJson(req) : null;
    const emergency = post && route === "/emergency";
    if (emergency && Object.keys(body).length) fail(400);
    // N 只读已发布快照。同步校验后立即调用紧急通道，不排队查询设备或等待普通命令。
    const current = engine.snapshot();
    const snapshot = typeof current?.then === "function" ? await current : current;
    if (authenticate(token).sessionId !== snapshot.sessionId) fail(403, "PERMISSION_DENIED");
    if (post && route === "/renew") {
      if (Object.keys(body).length) fail(400);
      if (snapshot.state !== "running" || closing || res.destroyed) fail(409, "DEVICE_LOST");
      const next = randomBytes(32).toString("base64url");
      const until = Date.now() + TTL * 1000;
      if (!events.rotate(session, next, until)) fail(403, "PERMISSION_DENIED");
      sessions.delete(token);
      session.until = until;
      sessions.set(next, session);
      return json(res, 200, { token: next, expiresIn: TTL, sessionId: session.sessionId });
    }
    if (post && route === "/stop") {
      await stopSession(engine, body, snapshot);
      // 停机期间可能已开启另一会话，只回收此次停机对应的控制权和订阅。
      for (const [key, owner] of sessions) {
        if (owner.sessionId !== session.sessionId) continue;
        revoke(key, owner);
        events.revoke(owner);
      }
      return json(res, 200, { state: "idle" });
    }
    if (post && route === "/disconnect") {
      if (Object.keys(body).length) fail(400);
      revoke(token, session);
      events.revoke(session);
      return json(res, 200, { status: "disconnected" });
    }
    if (emergency) return json(res, 200, (await engine.emergency()) ?? {});
    if (post && route === "/apo/clear-emergency") {
      // 解除紧急静音只接受显式确认动作；不经过 applyTransaction/预设/助手路径。
      if (
        !body ||
        typeof body !== "object" ||
        Object.keys(body).length !== 2 ||
        !Object.hasOwn(body, "sessionId") ||
        typeof body.confirm !== "boolean" ||
        body.confirm !== true
      )
        fail(400);
      if (body.sessionId !== session.sessionId) fail(403, "PERMISSION_DENIED");
      if (typeof engine.clearEmergencyMute !== "function") fail(422, "UNSUPPORTED");
      const result = await engine.clearEmergencyMute({ confirm: true });
      if (result?.status === "applied") return json(res, 200, result);
      if (result?.status === "rejected" && statuses.has(result.reasonCode))
        return json(res, statuses.get(result.reasonCode), result);
      fail(500, "INCOMPLETE_SESSION");
    }
    if (req.method === "GET") {
      if (route === "/capabilities") return json(res, 200, await engine.capabilities());
      if (route === "/devices") return json(res, 200, await engine.devices());
      if (/^\/sessions\/[^/]+$/.test(route)) {
        if (route !== `/sessions/${encodeURIComponent(session.sessionId)}`) fail(403, "PERMISSION_DENIED");
        return json(res, 200, snapshot);
      }
    }
    if (post && route === "/commands") {
      if (body.sessionId !== session.sessionId) fail(403, "PERMISSION_DENIED");
      const method = recordingOperations.has(body.operation)
        ? "record"
        : isMediaOperation(body.operation)
          ? "media"
          : null;
      const result = method ? await controlled(method, body, res, session) : await engine.command(body);
      if (!method && result.status === "accepted") return json(res, 202, result);
      if (result.status === "applied") return json(res, 200, result);
      if (result.status === "rejected" && statuses.has(result.reasonCode))
        return json(res, statuses.get(result.reasonCode), result);
      fail(500, "INCOMPLETE_SESSION");
    }
    fail(404);
  }

  const events = createEvents(engine, authenticate);
  const server = createServer({ requestTimeout: 15000, headersTimeout: 5000, maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    handle(req, res).catch((error) => {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!req.complete) res.setHeader("Connection", "close");
      const known = statuses.has(error?.message);
      const reasonCode = known ? error.message : "INCOMPLETE_SESSION";
      json(res, known ? (error.status ?? statuses.get(reasonCode)) : 500, { reasonCode });
    });
  });
  server.maxConnections = 128;
  // 由 maxHeaderSize 限制总字节，避免截掉末尾的重复身份头。
  server.maxHeadersCount = 0;
  server.on("upgrade", (req, socket, head) => {
    try {
      checkSource(req, origin, "ws");
      if (
        req.url !== `${API}/events` ||
        req.headers["sec-websocket-protocol"] !== undefined ||
        req.headers.authorization !== undefined
      )
        fail(403);
      events.upgrade(req, socket, head);
    } catch {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n{"reasonCode":"PERMISSION_DENIED"}',
      );
    }
  });
  server.listen(port, HOST);
  await once(server, "listening");
  const origin = `http://${HOST}:${server.address().port}`;
  return {
    origin,
    async close() {
      closing ??= new Promise((resolve) => {
        server.close(resolve);
        sessions.clear();
        for (const cancel of pendingCommands.keys()) cancel();
        challenges.clear();
        events.close();
        server.closeAllConnections();
      });
      await closing;
    },
  };
}
