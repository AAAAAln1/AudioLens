import { nativeAvailable } from "./nativeGate";
import { quickAvailable } from "./nativeQuick";

export const api = "/api/live/v1";

// 短期令牌只保存在当前页面闭包内。代次切换时撤销所有在途请求，禁止自动重放写操作。
export function nativeHttp(expire: () => void) {
  let token = "",
    sessionId = "",
    deadline = 0,
    expiry = 0,
    rotation = 0,
    generation = 0;
  let renewing: Promise<void> | undefined;
  const requests = new Set<AbortController>();

  function clear(disconnect = true) {
    if (disconnect && token && Date.now() < deadline && nativeAvailable()) {
      void fetch(location.origin + api + "/disconnect", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: "{}",
        keepalive: true,
        cache: "no-store",
        mode: "same-origin",
        credentials: "omit",
        redirect: "error",
      }).catch(() => undefined);
    }
    generation++;
    token = sessionId = "";
    renewing = undefined;
    window.clearTimeout(expiry);
    window.clearTimeout(rotation);
    for (const controller of requests) controller.abort();
    requests.clear();
  }
  function active() {
    if (!token) return false;
    if (Date.now() < deadline && nativeAvailable()) return true;
    expire();
    return false;
  }
  async function request(path: string, body?: object, waitForUser = false) {
    const auth = path === "/authorize",
      current = generation;
    if (renewing && path !== "/renew" && path !== "/emergency") await renewing;
    if (generation !== current || (auth ? !nativeAvailable() : !active())) throw Error("PERMISSION_DENIED");
    const controller = new AbortController();
    requests.add(controller);
    const timeout = window.setTimeout(() => controller.abort(), auth || waitForUser ? 120000 : 10000);
    const sent = token;
    try {
      const headers: Record<string, string> = {};
      if (!auth) headers.Authorization = `Bearer ${token}`;
      if (body) headers["Content-Type"] = "application/json";
      const response = await fetch(location.origin + api + path, {
        method: body ? "POST" : "GET",
        headers,
        cache: "no-store",
        mode: "same-origin",
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
        ...(body && { body: JSON.stringify(body) }),
      });
      if (
        !auth &&
        current === generation &&
        sent === token &&
        (response.status === 401 || (response.status === 403 && path.startsWith("/sessions/")))
      )
        expire();
      if (!response.ok) throw Error((await response.json()).reasonCode);
      const data = path === "/emergency" || response.status === 202 ? null : await response.json();
      if (generation !== current || controller.signal.aborted) throw Error();
      return { data, status: response.status };
    } finally {
      window.clearTimeout(timeout);
      requests.delete(controller);
    }
  }
  function bind(data: { token: string; sessionId: string; expiresIn: number }) {
    if (
      !data ||
      typeof data.token !== "string" ||
      !data.token ||
      typeof data.sessionId !== "string" ||
      !data.sessionId ||
      /^\.{1,2}$/.test(data.sessionId) ||
      !Number.isFinite(data.expiresIn) ||
      data.expiresIn <= 0 ||
      data.expiresIn > 300 ||
      (sessionId && (data.sessionId !== sessionId || data.token === token))
    )
      throw Error("INVALID_PARAM");
    token = data.token;
    sessionId = data.sessionId;
    deadline = Date.now() + data.expiresIn * 1000;
    window.clearTimeout(expiry);
    window.clearTimeout(rotation);
    expiry = window.setTimeout(expire, data.expiresIn * 1000);
    // 留出后台标签页的定时器调度时间。服务端仅为保持事件连接的同一会话换发。
    if (quickAvailable() && data.expiresIn === 300) rotation = window.setTimeout(renew, 180000);
    return sessionId;
  }
  function renew() {
    if (!active() || !quickAvailable()) return;
    const current = generation;
    renewing = request("/renew", {})
      .then(({ data }) => {
        if (current === generation) bind(data);
      })
      .catch(() => {
        if (current === generation) expire();
      })
      .finally(() => {
        if (current === generation) renewing = undefined;
      });
  }
  return { clear, active, request, bind, subscribe: (after: number) => JSON.stringify({ token, after }) };
}
