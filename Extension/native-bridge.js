const HOST = "com.timtian1.chatgptstats";
const CHUNK_SIZE = 250;
const ACK_TIMEOUT = 15_000;
const PHASES = new Set(["idle", "running", "paused", "success", "error"]);
const EXPIRED = "Mac 客户端未确认传输，请稍后重试。";
const OFFLINE = "无法连接 Mac 客户端，请先打开应用并完成 Chrome 连接设置。";

function connection(runtime) {
  let port;
  try { port = runtime.connectNative(HOST); }
  catch { throw new Error(OFFLINE); }
  let pending = null;
  let closed = false;

  function finish(error, result) {
    if (!pending) return;
    const active = pending;
    pending = null;
    clearTimeout(active.timer);
    if (error) active.reject(error);
    else active.resolve(result);
  }
  port.onDisconnect.addListener(() => {
    // Reading lastError handles Chrome's asynchronous "host not installed" notification.
    void runtime.lastError;
    closed = true;
    finish(new Error(OFFLINE));
  });
  port.onMessage.addListener(reply => {
    if (!pending) return;
    if (!reply || reply.ok !== true || !pending.matches(reply)) {
      finish(new Error("Mac 客户端未接受此次统计传输。"));
    } else finish(null, reply);
  });
  return {
    send(message, matches) {
      if (closed || pending) return Promise.reject(new Error(OFFLINE));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(EXPIRED)), ACK_TIMEOUT);
        pending = {resolve, reject, timer, matches};
        try { port.postMessage({version: 1, ...message}); }
        catch { finish(new Error(OFFLINE)); }
      });
    },
    close() {
      if (!closed) port.disconnect();
      closed = true;
    }
  };
}

function friendlyError(status) {
  if (status?.phase !== "error") return null;
  switch (status.code) {
    case "NO_TAB":
    case "AUTH": return "请在 Chrome 中打开并登录 ChatGPT。";
    case "TAB_UNAVAILABLE": return "请打开可用的 ChatGPT 标签页后再同步。";
    case "FORBIDDEN": return "请在 ChatGPT 标签页检查登录或验证提示。";
    case "RATE_LIMIT": return status.waitingForManual
      ? "连续遇到 ChatGPT 限流，已停止自动重试。冷却结束后可手动继续。"
      : "ChatGPT 暂时限制请求，已保存进度。";
    case "PARTIAL": return "本轮有部分对话未能读取，已保存可用数据。";
    case "SCOPE_UNKNOWN":
    case "SCOPE_CHANGED": return "无法确认当前工作区，请重新同步。";
    case "NETWORK":
    case "TIMEOUT": return "同步中断，已保存的进度会保留。";
    default: return "同步未完成，请稍后重试。";
  }
}

function safeNumber(n) {
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function publicState(state, status, scope) {
  if (status.scope && status.scope !== scope) status = {};
  const coverage = state.lastCoverage;
  const recent = state.recentCheckpoint;
  const checkpoint = recent ?? state.checkpoint;
  const phase = PHASES.has(status.phase) ? status.phase : "idle";
  return {
    lastSuccessAt: safeNumber(state.lastSuccessAt),
    lastFullAt: safeNumber(state.lastFullAt),
    lastMissing: safeNumber(state.lastMissing),
    lastRecentCompletedAt: safeNumber(state.lastRecentCompletedAt),
    lastRecentMissing: safeNumber(state.lastRecentMissing),
    lastCoverage: coverage ? {normal: coverage.normal === true,
      archived: ["included", "empty", "unsupported"].includes(coverage.archived) ? coverage.archived : "unverified",
      ...(["included", "partial", "unsupported", "unverified"].includes(coverage.projects) ? {projects: coverage.projects} : {})} : null,
    progress: checkpoint ? {
      list: recent ? "recent" : checkpoint.project ? "projects" : checkpoint.archived ? "archived" : "normal",
      processed: (safeNumber(checkpoint.processed) ?? 0) + (checkpoint.pageDone?.length ?? 0),
      total: null
    } : null,
    phase: checkpoint && phase === "success" ? "paused" : phase,
    lastError: friendlyError(status),
    retryAt: safeNumber(status.retryAt)
  };
}

function diagnostic(status) {
  if (status.code === "NO_TAB") return "no_tab";
  if (["AUTH", "SCOPE_UNKNOWN", "SCOPE_CHANGED"].includes(status.code)) return "signed_out";
  if (status.phase === "error") return "unavailable";
  return "waiting";
}

export async function publishSnapshot({runtime, storage, db}) {
  const channel = connection(runtime);
  try {
    const {activeScope: scope, syncStatus: status = {}} = await storage.get(["activeScope", "syncStatus"]);
    if (!scope) {
      await channel.send({type: "diagnostic", code: diagnostic(status)}, r => r.type === "diagnostic");
      return;
    }
    const {messages, state} = await db.getDashboard(scope);
    const snapshotId = crypto.randomUUID();
    const matches = (stage, index) => reply => reply.type === "ack" && reply.stage === stage &&
      reply.snapshotId === snapshotId && (index === undefined || reply.index === index);
    await channel.send({type: "begin", scope, snapshotId, generatedAt: Date.now(),
      count: messages.length, state: publicState(state, status, scope)}, matches("begin"));
    let chunks = 0;
    for (let i = 0; i < messages.length; i += CHUNK_SIZE) {
      const records = messages.slice(i, i + CHUNK_SIZE).map(({id, conversationId, createdAt, mode, model}) =>
        ({id, conversationId, createdAt, mode, model}));
      await channel.send({type: "chunk", snapshotId, index: chunks, records}, matches("chunk", chunks));
      chunks++;
    }
    await channel.send({type: "commit", snapshotId, count: messages.length, chunks}, matches("commit"));
  } finally {
    channel.close();
  }
}

// One service worker serializes snapshots. If a newer sync finishes during a publish, its
// snapshot reads the database only after the prior native transaction has completed.
export function orderedPublisher(publish) {
  let tail = Promise.resolve();
  return () => {
    const run = tail.then(publish);
    tail = run.catch(() => {});
    return run;
  };
}

export async function pollNative(runtime, startCommand) {
  const channel = connection(runtime);
  try {
    const {command} = await channel.send({type: "poll"}, r => r.type === "poll");
    if (command === null) return;
    if (!command || typeof command.id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(command.id) ||
        !["sync", "full"].includes(command.kind)) throw new Error("Mac 客户端的同步指令无效。");
    if (await startCommand(command)) {
      await channel.send({type: "ack", id: command.id}, r => r.type === "ack" && r.id === command.id);
    }
  } finally {
    channel.close();
  }
}
