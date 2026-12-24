// 路由已在上游校验。默认播放与显式采集互斥，比较时不依赖属性顺序。
function requireSameRoute(left, right) {
  if (left === right) return;
  if (!left || !right || left.kind !== right.kind || left.inputId !== right.inputId || left.outputId !== right.outputId)
    throw Error("DEVICE_BUSY");
  if (
    left.kind === "loopback" &&
    (left.micId !== right.micId ||
      left.micGainDb !== right.micGainDb ||
      (left.takeover === true) !== (right.takeover === true))
  )
    throw Error("DEVICE_BUSY");
}

export function lazyEngine(open, approve, directAllowed = true) {
  let active, opening, stopping, closing;
  let activeRoute, openingRoute;
  let generation = 0;
  let incomplete = false;
  function current() {
    if (!active || opening || stopping || closing) throw Error("DEVICE_LOST");
    return active;
  }
  async function closeSession(session, route) {
    if (!route?.takeover) return session.close();
    const result = await Promise.resolve()
      .then(() => session.close())
      .catch(() => null);
    incomplete = result?.exitCode !== 0 || result.state !== "idle" || result.restored !== true;
    if (incomplete) throw Error("INCOMPLETE_SESSION");
    return result;
  }
  function start(previous, signal, route) {
    openingRoute = route;
    const requested = generation;
    opening = Promise.resolve()
      .then(async () => {
        if (previous) {
          await closeSession(previous, activeRoute);
          active = undefined;
          activeRoute = undefined;
        }
        if (requested !== generation || signal?.aborted) return;
        const next = await (route === undefined ? open() : open(route));
        if (route?.takeover && next.snapshot().takeover !== true) {
          await closeSession(next, route);
          throw Error("INCOMPLETE_SESSION");
        }
        if (requested !== generation || signal?.aborted) {
          await closeSession(next, route);
          return;
        }
        active = next;
        activeRoute = route;
        return next;
      })
      .catch((error) => {
        if (route?.takeover && error.message === "INCOMPLETE_SESSION") incomplete = true;
        throw error;
      })
      .finally(() => {
        opening = undefined;
        openingRoute = undefined;
      });
    return opening;
  }
  function shutdown() {
    if (stopping) return stopping;
    generation++;
    stopping = Promise.resolve(opening)
      .catch((error) => {
        if (error.message === "INCOMPLETE_SESSION") throw error;
      })
      .then(async () => {
        const previous = active;
        const route = activeRoute;
        active = undefined;
        activeRoute = undefined;
        if (previous) return closeSession(previous, route);
        if (incomplete) throw Error("INCOMPLETE_SESSION");
        return { exitCode: 0, state: "idle" };
      })
      .finally(() => {
        stopping = undefined;
      });
    return stopping;
  }
  async function stopEngine() {
    if (closing) throw Error("DEVICE_LOST");
    return shutdown();
  }
  // 托盘显式退出必须能够结束进程。历史上未完成的接管记录不应把应用锁死在后台。
  async function quit() {
    const previous = active;
    incomplete = false;
    let result;
    let timer;
    try {
      result = await Promise.race([
        shutdown(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 2500);
        }),
      ]);
    } catch {
      result = undefined;
    } finally {
      clearTimeout(timer);
    }
    if (!result || result.state !== "idle" || result.exitCode !== 0) {
      try {
        previous?.terminate?.();
      } catch {
        /* 退出路径不因回收失败再次阻塞 */
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    incomplete = false;
    return { state: "idle", exitCode: 0 };
  }
  return {
    async approve(challenge, signal, route = undefined) {
      if (closing || stopping || signal.aborted) return false;
      // 在审批前固定本次请求，撤销或拒绝时不改变已发布的路由。
      if (route !== undefined) route = Object.freeze({ ...route });
      if (opening) {
        requireSameRoute(openingRoute, route);
        return false;
      }
      const previous = active;
      const requested = generation;
      const recovering = !!previous && previous.snapshot().state !== "running";
      if (previous && !recovering) requireSameRoute(activeRoute, route);
      const approved = await (route === undefined
        ? approve(challenge, signal, recovering)
        : approve(challenge, signal, recovering, route));
      if (approved !== true || signal.aborted || requested !== generation) return false;
      // 审批对应用户看到的会话。审批过程中失效时，不能把控制旧图的授权用于新建图。
      if (opening) requireSameRoute(openingRoute, route);
      if (active && active !== previous) requireSameRoute(activeRoute, route);
      if (active !== previous || opening || (active && recovering !== (active.snapshot().state !== "running")))
        throw Error("DEVICE_LOST");
      if (active && !recovering) return true;
      const next = await start(previous, signal, route);
      if (!next || next !== active || requested !== generation) return false;
      // 开流完成到审批返回之间仍可能撤销。只回收本次新建且尚未换代的实例。
      if (signal.aborted) {
        await stopEngine();
        return false;
      }
      return true;
    },
    // 仅限通过当前用户专属管道发起的显式本地请求；不替代网页授权挑战码。
    async openDirect() {
      if (closing || stopping) throw Error("DEVICE_LOST");
      if (opening) requireSameRoute(openingRoute, undefined);
      if (active) {
        requireSameRoute(activeRoute, undefined);
        if (active.snapshot().state !== "running") throw Error("APPROVAL_REQUIRED");
        return active;
      }
      if (!directAllowed) throw Error("APPROVAL_REQUIRED");
      const next = await (opening ?? start());
      if (!next || next !== active || closing || stopping) throw Error("DEVICE_LOST");
      return next;
    },
    stopEngine,
    quit,
    stopCapture(id) {
      // 旧页面的租约过期时，不能关掉从托盘重新打开的文件播放图。
      if (!active || closing || opening || stopping || active.snapshot().sessionId !== id) return;
      return shutdown().catch(() => undefined);
    },
    engine: {
      async stop(sessionId, epoch) {
        // 校验到占用停机入口之间不能让出执行权，避免旧请求停掉下一代。
        const snapshot = current().snapshot();
        if (!sessionId || sessionId !== snapshot.sessionId) throw Error("PERMISSION_DENIED");
        if (snapshot.state !== "running") throw Error(activeRoute?.takeover ? "INCOMPLETE_SESSION" : "DEVICE_LOST");
        if (
          epoch !== snapshot.epoch ||
          !Number.isSafeInteger(epoch) ||
          epoch < 1 ||
          ["arming", "active", "paused", "finalizing"].includes(snapshot.recording)
        )
          throw Error("REVISION_CONFLICT");
        const result = await stopEngine();
        if (result?.exitCode !== 0 || result.state !== "idle") throw Error("INCOMPLETE_SESSION");
        return { state: "idle" };
      },
      snapshot: () => current().snapshot(),
      capabilities: () => current().capabilities(),
      devices: () => current().devices(),
      subscribe: (after, send) => current().subscribe(after, send),
      command: (command) => current().command(command),
      media: (command, signal, source) => current().media(command, signal, source),
      record: (command, signal, source) => current().record(command, signal, source),
      emergency: () => current().emergency(),
      clearEmergencyMute: (confirm) => {
        if (confirm !== true) throw Error("INVALID_PARAM");
        return current().clearEmergencyMute(true);
      },
      undo: () => current().undo(),
      redo: () => current().redo(),
    },
    get pid() {
      return active?.pid;
    },
    close() {
      closing ??= shutdown();
      return closing;
    },
  };
}
