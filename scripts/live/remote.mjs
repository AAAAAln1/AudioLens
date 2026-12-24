import https from "node:https";
import tls from "node:tls";
import { duplexPair } from "node:stream";
import { isIPv4 } from "node:net";
import { randomBytes, randomInt, X509Certificate } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { engine, fail, permissions } from "./remote-engine.mjs";

const errors = {
  INVALID_PARAM: 400,
  EXPIRED: 401,
  PERMISSION_DENIED: 403,
  REVISION_CONFLICT: 409,
  UNSUPPORTED: 422,
  OVERLOAD: 429,
  DEVICE_LOST: 503,
  TIMEOUT: 504,
  INCOMPLETE_SESSION: 502,
};
const privateAddress = (ip) => isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const exact = (obj, keys) =>
  obj &&
  typeof obj === "object" &&
  !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length &&
  keys.every((k) => Object.hasOwn(obj, k));

function resource(local, src) {
  const url = new URL(local, import.meta.url);
  return readFileSync(existsSync(url) ? url : new URL(src, import.meta.url), "utf8");
}

// 在内存中完成 TLS 握手，使用 Node/OpenSSL 校验证书链、用途、有效期及目标 IP。
async function verifyTLS(options, host, ca) {
  const leaf = new X509Certificate(options.cert);
  if (leaf.ca || !leaf.checkIP(host)) fail("INVALID_CERT");
  const [a, b] = duplexPair();
  const server = new tls.TLSSocket(a, { isServer: true, secureContext: tls.createSecureContext(options) });
  const client = tls.connect({
    socket: b,
    host,
    ca: ca ?? [...tls.getCACertificates("system"), ...tls.rootCertificates],
    minVersion: "TLSv1.3",
    rejectUnauthorized: true,
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      client.once("error", reject);
      client.once("secureConnect", resolve);
    });
  } finally {
    client.destroy();
    server.destroy();
    a.destroy();
    b.destroy();
  }
  return leaf.validToDate.getTime();
}

async function json(request) {
  const headers = request.headers;
  if (
    headers["content-type"] !== "application/json" ||
    headers["transfer-encoding"] ||
    headers["content-encoding"] ||
    !/^\d{1,4}$/.test(headers["content-length"]) ||
    Number(headers["content-length"]) > 1024
  )
    fail("INVALID_PARAM");
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    fail("INVALID_PARAM");
  }
}

export async function startRemote({ enable = false, cert, key, bind, port = 8443, loopback, onRequest } = {}) {
  if (enable !== true) fail("DISABLED");
  if (!cert || !key || !Number.isInteger(port) || port > 65535 || port < (loopback ? 0 : 1)) fail("INVALID_PARAM");
  if (loopback ? bind !== "127.0.0.1" || !loopback.ca || !loopback.pipe : !privateAddress(bind)) fail("INVALID_BIND");
  const options = {
    cert: readFileSync(cert),
    key: readFileSync(key),
    minVersion: "TLSv1.3",
    handshakeTimeout: 5000,
    maxHeaderSize: 8192,
    requestTimeout: 6000,
    headersTimeout: 5000,
    keepAliveTimeout: 3000,
  };
  const expires = await verifyTLS(options, bind, loopback?.ca);
  const page = resource("./index.html", "../../src/remote/index.html");
  const native = engine(
    JSON.parse(resource("./contracts/live/parameters.v1.json", "../../contracts/live/parameters.v1.json")),
    loopback?.pipe,
  );
  const now = loopback?.now ?? Date.now;
  let invitation, pending;
  const sessions = new Map();
  let generation = 0;
  function revoke() {
    generation++;
    invitation = pending = undefined;
    sessions.clear();
  }
  function cleanup() {
    if (invitation?.until <= now()) invitation = undefined;
    if (pending?.until <= now()) pending = undefined;
    for (const [token, session] of sessions) if (session.until <= now()) sessions.delete(token);
  }
  async function invite() {
    invitation = pending = undefined;
    const ticket = ++generation;
    const { identity } = await native.read();
    if (generation !== ticket) fail("EXPIRED");
    const code = String(randomInt(10000000, 100000000));
    invitation = { code, identity, until: now() + 60000, attempts: 5 };
    return code;
  }
  function confirm(number, grants) {
    cleanup();
    if (
      !pending ||
      pending.number !== number ||
      !Array.isArray(grants) ||
      !grants.length ||
      !grants.every((g) => permissions.includes(g))
    )
      fail("PERMISSION_DENIED");
    const { token, identity } = pending;
    pending = undefined;
    sessions.set(token, { identity, grants: [...new Set(grants)], until: now() + 1800000, nextRead: 0 });
  }
  function pair(body) {
    if (!invitation || !exact(body, ["code"]) || body.code !== invitation.code) {
      if (invitation && --invitation.attempts <= 0) invitation = undefined;
      fail("PERMISSION_DENIED");
    }
    if (sessions.size >= 4) fail("OVERLOAD");
    const token = randomBytes(32).toString("base64url");
    const number = String(randomInt(100000, 1000000));
    pending = { identity: invitation.identity, until: invitation.until, token, number };
    invitation = undefined;
    onRequest?.(number);
    return { token, number };
  }

  async function handle(req, res) {
    const { headers: h, url } = req;
    const peer = req.socket.remoteAddress;
    if (
      (loopback ? peer !== bind : !privateAddress(peer)) ||
      Date.now() >= expires ||
      h.host !== host ||
      (h.origin !== undefined && h.origin !== origin) ||
      (h["sec-fetch-site"] && !["same-origin", "none"].includes(h["sec-fetch-site"])) ||
      Object.values(req.headersDistinct).some((values) => values.length !== 1)
    )
      fail("PERMISSION_DENIED");
    if (req.method === "GET" && url === "/") {
      const nonce = randomBytes(18).toString("base64");
      res.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      );
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(page.replaceAll("REMOTE_NONCE", nonce));
      return;
    }
    if (req.method !== "POST" || h.origin !== origin || !["/pair", "/state", "/change", "/leave"].includes(url))
      fail("PERMISSION_DENIED");
    const body = await json(req);
    cleanup();
    if (url === "/pair") return pair(body);
    const token = /^Bearer ([\w-]{43})$/.exec(h.authorization)?.[1];
    if (!token) fail("EXPIRED");
    if (url === "/leave") {
      if (pending?.token === token) pending = undefined;
      sessions.delete(token);
      return { status: "closed" };
    }
    if (pending?.token === token && url === "/state") return { status: "pending" };
    const session = sessions.get(token);
    if (!session) fail("EXPIRED");
    const current = () => sessions.get(token) === session && session.until > now() && !res.destroyed;
    if (session.busy) fail("OVERLOAD");
    session.busy = true;
    try {
      let result;
      if (url === "/state") {
        if (!exact(body, ["active"]) || typeof body.active !== "boolean") fail("INVALID_PARAM");
        if (now() < session.nextRead) fail("OVERLOAD");
        session.nextRead = now() + 200;
        const { view } = await native.inspect(session);
        session.scenes = JSON.stringify(view.scenes);
        result = { ...view, grants: session.grants, receipt: session.pending, status: "ready" };
      } else {
        if (
          !exact(body, ["action", "revision", "value"]) ||
          !Number.isSafeInteger(body.revision) ||
          !Number.isFinite(body.value)
        )
          fail("INVALID_PARAM");
        if (session.pending?.status === "accepted") fail("OVERLOAD");
        result = await native.change(session, body, current);
        session.pending = result.status === "accepted" ? session.pending : result;
      }
      if (!current()) fail("EXPIRED");
      if (body.active || url === "/change") session.until = now() + 1800000;
      return result;
    } catch (error) {
      if (error.message === "EXPIRED") sessions.delete(token);
      throw error;
    } finally {
      session.busy = false;
    }
  }
  const server = https.createServer(options, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Permissions-Policy", "microphone=(), camera=(), geolocation=()");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    handle(req, res)
      .then((data) => {
        if (data) {
          res.statusCode = data.status === "accepted" ? 202 : 200;
          res.end(JSON.stringify(data));
        }
      })
      .catch((error) => {
        const code = Object.hasOwn(errors, error?.message) ? error.message : "DEVICE_LOST";
        res.statusCode = errors[code];
        res.end(JSON.stringify({ code }));
      });
  });
  server.maxConnections = 32;
  server.setTimeout(8000);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, resolve);
  });
  const host = bind + (server.address().port === 443 ? "" : `:${server.address().port}`);
  const origin = `https://${host}`;
  const sweep = setInterval(cleanup, 1000);
  return {
    origin,
    invite,
    confirm,
    revoke,
    close() {
      clearInterval(sweep);
      revoke();
      return new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}

async function cli() {
  const { values } = parseArgs({
    options: {
      enable: { type: "boolean" },
      cert: { type: "string" },
      key: { type: "string" },
      bind: { type: "string" },
      port: { type: "string" },
    },
  });
  if (!values.enable) {
    process.stderr.write("手机遥控默认关闭。需要 --enable --cert --key --bind 私网IPv4。\n");
    return;
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) fail("PERMISSION_DENIED");
  const show = (msg) => process.stderr.write(msg + "\n");
  const remote = await startRemote({
    ...values,
    port: Number(values.port ?? 8443),
    onRequest(number) {
      show(`请核对手机上的 ${number}，一致时输入 confirm ${number} 权限列表（空格分隔）`);
    },
  });
  show(`手机打开 ${remote.origin}，输入 pair 生成配对码，revoke 撤销全部，quit 退出。`);
  show("mic 麦克风增益 / music 音乐推子 / monitor 监听静音 / scene 已授权参数场景");
  show("独立电平权限 micMeter musicMeter monitorMeter mainMeter，空闲 30 分钟失效。");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  rl.on("close", () => void remote.close());
  rl.on("line", async (line) => {
    const [op, number, ...grants] = line.trim().split(/\s+/);
    try {
      if (op === "pair") show(`一次性配对码 ${await remote.invite()}，60 秒内完成确认。`);
      else if (op === "confirm") {
        remote.confirm(number, grants);
        show("授权成功。");
      } else if (op === "revoke") {
        remote.revoke();
        show("已全部撤销。");
      } else if (op === "quit") rl.close();
      else show("请输入 pair、confirm、revoke 或 quit。");
    } catch {
      show("操作失败，请检查本机引擎、确认数字、时限和权限名称。");
    }
  });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  cli().catch(() => {
    process.stderr.write("未开启遥控。请使用交互终端，检查私网地址、端口和受信任证书链、IP SAN 及密钥。\n");
    process.exitCode = 1;
  });
}
