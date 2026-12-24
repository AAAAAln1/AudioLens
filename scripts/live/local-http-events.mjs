import { WebSocketServer, WebSocket } from "ws";

const QUEUE_BYTES = 256 * 1024;

export function createEvents(engine, authenticate) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  const clients = new Map();
  const authorized = new WeakMap();

  function connect(ws) {
    let started = false;
    let unsubscribe;
    let detach;
    let timer = setTimeout(stop, 5000);
    clients.set(ws, stop);

    function stop() {
      if (!clients.delete(ws)) return;
      clearTimeout(timer);
      ws.terminate();
      if (unsubscribe) unsubscribe();
      detach?.();
    }

    ws.on("error", stop).on("close", stop);
    ws.on("message", async (data, binary) => {
      if (started || binary) return stop();
      started = true;
      try {
        const frame = JSON.parse(data.toString());
        let token = frame.token;
        const { after } = frame;
        if (Object.keys(frame).length !== 2 || !Number.isSafeInteger(after) || after < 0) return stop();
        const session = authenticate(token);
        const snapshot = await engine.snapshot();
        if (!clients.has(ws) || snapshot.sessionId !== session.sessionId || authenticate(token) !== session)
          return stop();
        authorized.set(ws, {
          session,
          rotate(next, until) {
            token = next;
            clearTimeout(timer);
            timer = setTimeout(stop, until - Date.now());
          },
        });
        detach = engine.attachController?.(session.sessionId);
        clearTimeout(timer);
        timer = setTimeout(stop, session.until - Date.now());

        // 事件协议不要求携带 sessionId。合并同一批次的快照检查，异步快照也只允许一次在途。
        const queue = [];
        let queuedBytes = 0;
        let flushing = false;
        async function flush() {
          try {
            if (!clients.has(ws)) return;
            // 快照等待期间追加的事件留给下一批，不能用此前的会话状态放行。
            const count = queue.length;
            const bytes = queuedBytes;
            const current = engine.snapshot();
            const published = typeof current?.then === "function" ? await current : current;
            if (!clients.has(ws) || published.sessionId !== session.sessionId || authenticate(token) !== session)
              return stop();
            for (const text of queue.splice(0, count)) {
              if (ws.readyState !== WebSocket.OPEN) return stop();
              ws.send(text, (error) => {
                if (error) stop();
              });
            }
            queuedBytes -= bytes;
            if (queue.length) queueMicrotask(flush);
            else flushing = false;
          } catch {
            stop();
          }
        }

        function send(event) {
          if (!clients.has(ws)) return;
          try {
            if (ws.readyState !== WebSocket.OPEN || session.until <= Date.now()) return stop();
            if (event.sessionId !== undefined && event.sessionId !== session.sessionId) return stop();
            const text = JSON.stringify(event);
            // 不丢弃有序事件。积压超限后由客户端按最后收到的序号重连。
            queuedBytes += Buffer.byteLength(text) + 10;
            if (queue.length >= 2048 || ws.bufferedAmount + queuedBytes > QUEUE_BYTES) return stop();
            queue.push(text);
            if (!flushing) {
              flushing = true;
              queueMicrotask(flush);
            }
          } catch {
            stop();
          }
        }

        unsubscribe = engine.subscribe(after, send);
        // subscribe 可能在返回取消函数前就同步回放并触发断开。
        if (!clients.has(ws)) unsubscribe();
      } catch {
        stop();
      }
    });
  }

  return {
    // 只有仍持有本次审批的活动连接才能续期。更换令牌不拆除采集租约。
    rotate(session, next, until) {
      const owners = [];
      for (const ws of clients.keys()) {
        const owner = authorized.get(ws);
        if (owner?.session === session && ws.readyState === WebSocket.OPEN) owners.push(owner);
      }
      for (const owner of owners) owner.rotate(next, until);
      return owners.length > 0;
    },
    revoke(session) {
      for (const [ws, stop] of clients) if (authorized.get(ws)?.session === session) stop();
    },
    upgrade(req, socket, head) {
      if (clients.size >= 32) return socket.destroy();
      server.handleUpgrade(req, socket, head, connect);
    },
    close() {
      for (const stop of clients.values()) stop();
      server.close();
    },
  };
}
