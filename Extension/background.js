import * as db from "./db.js";
import { FULL_RESCAN_INTERVAL, runSlice, SyncError } from "./sync.js";
import { orderedPublisher, pollNative, publishSnapshot } from "./native-bridge.js";

const DEFAULTS = { autoSync: true, intervalMinutes: 10 };
const POLL = "chatgpt-stats-poll";
const CONTINUE = "chatgpt-stats-continue";
const MAC_POLL = "chatgpt-stats-mac-command";
const TAB_MATCH = "https://chatgpt.com/*";
const HISTORY_PROTOCOL = 3;
const TAB_REPAIR_INTERVAL = 5 * 60 * 1000;
const MIN_REQUEST_SPACING = 1600;
const SLOW_REQUEST_SPACING = 8000;
const SLOW_WINDOW = 30 * 60 * 1000;
const RECENT_INTERVAL = 10 * 60 * 1000;
const MANUAL_RECENT_INTERVAL = 60 * 1000;
const TAB_ERRORS = ["NO_TAB", "TAB_UNAVAILABLE"];

let running = false;
let activeTask = false;
let activeFull = false;
let activeInventory = false;
let progress = null;
let lastRequestAt = 0;
let requestSpacing = MIN_REQUEST_SPACING;
let pollingMac = false;
let initializing = null;
let continuationTail = Promise.resolve();
const tabRepairAttempts = new Map();
const publish = orderedPublisher(() => publishSnapshot({
  runtime: chrome.runtime, storage: chrome.storage.local, db
}));

async function options() {
  const { settings = {} } = await chrome.storage.local.get("settings");
  const interval = Number(settings.intervalMinutes);
  return {
    autoSync: settings.autoSync !== false,
    intervalMinutes: Number.isInteger(interval) ? Math.min(120, Math.max(5, interval)) : DEFAULTS.intervalMinutes
  };
}

async function ensurePoll(settings) {
  const scheduled = await chrome.alarms.get(POLL);
  if (!settings.autoSync) {
    if (scheduled) await chrome.alarms.clear(POLL);
  } else if (scheduled?.periodInMinutes !== settings.intervalMinutes) {
    await chrome.alarms.create(POLL, { periodInMinutes: settings.intervalMinutes });
  }
}

function continuationOperation(operation) {
  const pending = continuationTail.then(operation);
  continuationTail = pending.catch(() => {});
  return pending;
}

function planContinuation(at = 0) {
  return continuationOperation(async () => {
    const { syncStatus = {} } = await chrome.storage.local.get("syncStatus");
    const now = Date.now();
    const earliest = Math.max(at || 0, syncStatus.retryAt || 0);
    const when = Math.max(now + 30_000, earliest);
    const alarm = await chrome.alarms.get(CONTINUE);
    if (alarm?.scheduledTime > now && alarm.scheduledTime >= earliest && alarm.scheduledTime <= when) return;
    await chrome.alarms.create(CONTINUE, { when });
  });
}

function clearContinuation() {
  return continuationOperation(() => chrome.alarms.clear(CONTINUE));
}

function needsContinuation(status) {
  if (status?.waitingForManual || TAB_ERRORS.includes(status?.code)) return false;
  return ["running", "paused"].includes(status?.phase) || Boolean(status?.retryAt);
}

async function recoverContinuation() {
  if (running) return;
  const { syncStatus } = await chrome.storage.local.get("syncStatus");
  if (!running && needsContinuation(syncStatus)) await planContinuation(syncStatus.retryAt);
}

function uiMaySend(sender) {
  return sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL("dashboard.html");
}

async function historyTab() {
  const tabs = (await chrome.tabs.query({ url: TAB_MATCH })).filter(tab => {
    if (tab.discarded || !Number.isInteger(tab.id)) return false;
    try { return new URL(tab.url).origin === "https://chatgpt.com"; }
    catch { return false; }
  });
  tabs.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  if (!tabs.length) throw new SyncError("请在 Chrome 中打开并登录 chatgpt.com，保留该标签页。", "NO_TAB");
  async function ready(id) {
    try {
      const reply = await chrome.tabs.sendMessage(id, { type: "history-ready-v3" }, { frameId: 0 });
      return reply?.ready === true && reply.protocol === HISTORY_PROTOCOL;
    } catch { return false; }
  }
  // Prefer any existing compatible script before touching another matching tab.
  for (const { id } of tabs) if (await ready(id)) return id;
  const candidate = tabs[0];
  const now = Date.now(), attempted = tabRepairAttempts.get(candidate.id);
  if (typeof chrome.scripting?.executeScript === "function" &&
      (attempted === undefined || now - attempted >= TAB_REPAIR_INTERVAL)) {
    tabRepairAttempts.set(candidate.id, now);
    try {
      // Host permissions still enforce the origin if the tab navigates after query.
      await chrome.scripting.executeScript({ target: { tabId: candidate.id }, files: ["history.js"] });
      if (await ready(candidate.id)) return candidate.id;
    } catch { /* A single failed repair must not trigger refreshes or retry churn. */ }
  }
  throw new SyncError("暂时无法连接已打开的 ChatGPT 网页；已保留统计和进度，稍后会再检查连接。", "TAB_UNAVAILABLE");
}

async function request(tabId, runId, operation, fields = {}) {
  const delay = requestSpacing - (Date.now() - lastRequestAt);
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  lastRequestAt = Date.now();
  let reply;
  try {
    reply = await chrome.tabs.sendMessage(tabId, { type: "history-v3", operation, ...fields, runId }, { frameId: 0 });
  } catch {
    throw new SyncError("ChatGPT 网页连接已中断；已保留统计和进度，稍后会再检查连接。", "TAB_UNAVAILABLE");
  }
  if (reply?.ok === true) return reply.data;
  const error = reply?.error;
  if (!error) throw new SyncError("ChatGPT 历史读取没有返回结果。", "TAB_UNAVAILABLE");
  const status = Number.isInteger(error.status) ? `（HTTP ${error.status}）` : "";
  const stage = error.stage === "session" ? "登录状态" : fields.archived ? "归档列表" :
    { identity: "登录状态", list: "近期或普通列表", projects: "项目列表", projectList: "项目内列表", detail: "对话详情" }[operation];
  throw new SyncError(`${stage}：${error.message}${status}`, error.code, error.retryAfterMs);
}

async function sync(force, trigger, saved, readyTabId) {
  const { syncStatus = {}, slowHistoryUntil = 0, rateLimitCount = 0 } = saved;
  const now = Date.now();
  let recentOnly = false;
  // Bootstrap slow mode from a rate limit recorded by an older extension.
  requestSpacing = slowHistoryUntil > now || syncStatus.code === "RATE_LIMIT"
    ? SLOW_REQUEST_SPACING : MIN_REQUEST_SPACING;
  try {
    await chrome.storage.local.set({
      syncStatus: { phase: "running", startedAt: now, fullInventoryRequested: activeFull },
      ...(syncStatus.code === "RATE_LIMIT" && !slowHistoryUntil ? { slowHistoryUntil: now + SLOW_WINDOW } : {})
    });
    const tabId = readyTabId ?? await historyTab();
    const runId = crypto.randomUUID();
    const identity = await request(tabId, runId, "identity");
    if (!/^[a-f0-9]{64}$/.test(identity?.scope ?? "")) {
      throw new SyncError("无法确认当前登录账号。", "SCOPE_UNKNOWN");
    }
    const scope = identity.scope;
    await chrome.storage.local.set({ activeScope: scope });
    const observed = await db.getState(scope);
    const recentInterval = trigger === "manual" || trigger === "native" ? MANUAL_RECENT_INTERVAL : RECENT_INTERVAL;
    const lastRecentCompleted = observed.lastRecentCompletedAt ?? observed.lastRecentAt ?? observed.lastSuccessAt ?? 0;
    const fullIsFresh = observed.lastFullAt && now - observed.lastFullAt < FULL_RESCAN_INTERVAL &&
      observed.lastCoverage?.projects;
    const explicit = trigger === "manual" || trigger === "native";
    const recent = !force && Boolean(observed.recentCheckpoint || (observed.checkpoint
      ? now - lastRecentCompleted >= recentInterval : fullIsFresh && !explicit));
    recentOnly = recent;
    activeFull = !recent && (force || ["full", "rescan"].includes(observed.checkpoint?.kind) ||
      (!observed.checkpoint && !fullIsFresh));
    activeInventory = !recent || Boolean(observed.checkpoint);
    const result = await runSlice({
      db, scope, force, recent,
      sliceMs: recent ? 24_000 : requestSpacing === SLOW_REQUEST_SPACING ? 45_000 : undefined,
      request: (operation, fields) => request(tabId, runId, operation, fields),
      onProgress: value => { progress = { ...value }; }
    });
    const missing = Number.isFinite(result.missing) && result.missing > 0;
    const missingMessage = missing ? `${recent ? "近期" : "本次"}扫描已结束，但有 ${result.missing} 个对话暂时无法读取；已保留可读取的数据。` : undefined;
    if (result.complete && !(recent && observed.checkpoint)) {
      await chrome.storage.local.set({ rateLimitCount: 0, syncStatus: {
        phase: missing ? "error" : "success", finishedAt: Date.now(), fullInventoryRequested: activeFull, recentOnly,
        ...(missing ? { code: "PARTIAL", lastError: missingMessage } : {})
      } });
      await clearContinuation();
    } else {
      await chrome.storage.local.set({
        syncStatus: { phase: "paused", finishedAt: Date.now(), fullInventoryRequested: activeFull, recentOnly,
          ...(missing ? { lastError: missingMessage } : {}) }
      });
      await planContinuation();
    }
  } catch (error) {
    const rateLimited = error.code === "RATE_LIMIT";
    const retryCount = Math.min(4, Math.max(0, rateLimitCount) + 1);
    const transient = ["RATE_LIMIT", "NETWORK", "TIMEOUT", "HTTP"].includes(error.code);
    const minimumDelay = rateLimited ? 180_000 * 2 ** (retryCount - 1) : 120_000;
    const proposedRetryAt = transient ? Date.now() + Math.max(
      Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0,
      minimumDelay
    ) : null;
    const { syncStatus: latestStatus = {}, slowHistoryUntil: latestSlowUntil = 0 } =
      await chrome.storage.local.get(["syncStatus", "slowHistoryUntil"]);
    const retryAt = Math.max(proposedRetryAt || 0, latestStatus.retryAt || 0) || null;
    const waitingForManual = rateLimited && retryCount >= 4;
    await chrome.storage.local.set({
      ...(rateLimited ? { slowHistoryUntil: Math.max(latestSlowUntil, retryAt + SLOW_WINDOW), rateLimitCount: retryCount } : {}),
      ...(["AUTH", "SCOPE_CHANGED", "SCOPE_UNKNOWN"].includes(error.code) ? { activeScope: null } : {}),
      syncStatus: {
        phase: "error", code: error instanceof SyncError ? error.code : "INTERNAL", retryAt, finishedAt: Date.now(),
        fullInventoryRequested: activeFull, recentOnly, waitingForManual,
        lastError: (error instanceof SyncError ? error.message : "同步未完成，可能是数据格式变化或本机存储出错。") +
          (waitingForManual ? " 已连续多次被限流，自动重试已暂停；请在重试时间之后手动同步。" : "")
      }
    });
    if (retryAt && !waitingForManual) await planContinuation(retryAt);
    else await clearContinuation();
  }
}

async function preserveFailure() {
  try {
    const { syncStatus = {} } = await chrome.storage.local.get("syncStatus");
    // A failed alarm or native publication must not erase a server cooldown.
    if (syncStatus.retryAt > Date.now()) return;
    await chrome.storage.local.set({ syncStatus: {
      ...syncStatus, phase: "error", code: syncStatus.code ?? "INTERNAL",
      lastError: syncStatus.lastError ?? "无法保存同步状态。"
    } });
  } catch { /* Keep the last durable status when storage itself is unavailable. */ }
}

async function start(force = false, trigger = "manual") {
  if (running) return trigger === "native" && activeTask && activeInventory && (!force || activeFull)
    ? { ok: true, covered: true } : { ok: false, error: "同步正在进行。" };
  // Reserve before the first await so all tabs and alarm/native triggers share one job.
  running = true;
  activeFull = force;
  activeInventory = force;
  let launched = false;
  try {
    const saved = await chrome.storage.local.get(["syncStatus", "slowHistoryUntil", "rateLimitCount"]);
    const syncStatus = saved.syncStatus ?? {};
    activeFull ||= needsContinuation(syncStatus) && syncStatus.fullInventoryRequested === true;
    if ((trigger === "poll" || trigger === "continue") && syncStatus.waitingForManual) {
      await clearContinuation();
      return { ok: false, error: syncStatus.lastError };
    }
    if (syncStatus.retryAt > Date.now()) {
      if (needsContinuation(syncStatus)) await planContinuation(syncStatus.retryAt);
      if (trigger === "native" && needsContinuation(syncStatus) && (!force || syncStatus.fullInventoryRequested)) {
        return { ok: true, covered: true };
      }
      return { ok: false, error: "同步正在退避，请等界面显示的重试时间后再试。", retryAt: syncStatus.retryAt };
    }
    if (trigger === "continue" && !needsContinuation(syncStatus)) return { ok: true, skipped: true };
    let readyTabId;
    if (trigger === "poll" && TAB_ERRORS.includes(syncStatus.code)) {
      await clearContinuation();
      try { readyTabId = await historyTab(); }
      catch { return { ok: false, error: syncStatus.lastError }; }
    }
    const explicit = trigger === "manual" || trigger === "native";
    if ((!force || syncStatus.fullInventoryRequested) && (!explicit || syncStatus.recentOnly !== true) &&
        !needsContinuation(syncStatus) &&
        ["success", "PARTIAL"].includes(syncStatus.code ?? syncStatus.phase) &&
        Date.now() - (syncStatus.finishedAt ?? 0) < MANUAL_RECENT_INTERVAL) {
      return trigger === "native" ? { ok: true, covered: true } : { ok: false, error: "刚刚完成同步，请稍后再试。" };
    }
    launched = true;
    activeTask = true;
    sync(force, trigger, saved, readyTabId).catch(preserveFailure).then(() => publish()).catch(() => {}).finally(() => {
      running = false;
      activeTask = false;
      activeFull = false;
      activeInventory = false;
      progress = null;
    });
    return { ok: true };
  } catch {
    await preserveFailure();
    return { ok: false, error: "无法读取或保存本机同步状态。" };
  } finally {
    if (!launched) { running = false; activeFull = false; activeInventory = false; }
  }
}

async function status() {
  const { activeScope = null, syncStatus = {} } = await chrome.storage.local.get(["activeScope", "syncStatus"]);
  const state = activeScope ? await db.getState(activeScope) : {};
  const current = running && !syncStatus.waitingForManual && !(syncStatus.retryAt > Date.now())
    ? { ...syncStatus, phase: "running" } : { ...syncStatus };
  if (!running && current.phase === "running") {
    current.phase = "paused";
    current.lastError = "上次同步中断，已保存的进度会继续使用。";
  }
  return { ok: true, scope: activeScope, status: { phase: "idle", ...current, progress }, state, settings: await options() };
}

async function configure(message) {
  switch (message.type) {
    case "get-status": return status();
    case "publish-to-mac":
      try { await publish(); return { ok: true }; }
      catch (error) { return { ok: false, error: error.message }; }
    case "sync-now":
    case "force-full-inventory":
      return start(message.type === "force-full-inventory");
    case "update-options": {
      const current = await options();
      const input = message.options ?? {};
      const requested = Number(input.intervalMinutes);
      const settings = {
        autoSync: typeof input.autoSync === "boolean" ? input.autoSync : current.autoSync,
        intervalMinutes: Number.isInteger(requested) ? Math.min(120, Math.max(5, requested)) : current.intervalMinutes
      };
      await chrome.storage.local.set({ settings });
      await ensurePoll(settings);
      return { ok: true, settings };
    }
    default: return { ok: false, error: "无效操作。" };
  }
}

async function initialize() {
  await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  await ensurePoll(await options());
  const alarm = await chrome.alarms.get(MAC_POLL);
  if (alarm?.periodInMinutes !== 1) {
    await chrome.alarms.create(MAC_POLL, { delayInMinutes: 0.5, periodInMinutes: 1 });
  }
  await recoverContinuation();
}

async function checkMac() {
  if (pollingMac) return;
  pollingMac = true;
  try {
    await pollNative(chrome.runtime, async command => {
      const { nativeAcceptedId, nativeDeferredId, syncStatus = {} } =
        await chrome.storage.local.get(["nativeAcceptedId", "nativeDeferredId", "syncStatus"]);
      if (nativeAcceptedId === command.id) return true;
      if (syncStatus.waitingForManual && nativeDeferredId === command.id) return false;
      if (!(await start(command.kind === "full", "native")).ok) {
        await chrome.storage.local.set({ nativeDeferredId: command.id });
        return false;
      }
      await chrome.storage.local.set({ nativeAcceptedId: command.id, nativeDeferredId: null });
      return true;
    });
  } catch { /* Chrome-only statistics remain available when the companion is offline. */ }
  finally { pollingMac = false; }
}

function initializeQuietly() {
  if (!initializing) initializing = initialize().catch(() => {}).finally(() => { initializing = null; });
  return initializing;
}

chrome.runtime.onInstalled.addListener(() => {
  initializeQuietly().then(() => checkMac());
  publish().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  initializeQuietly().then(() => checkMac());
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === MAC_POLL) {
    checkMac();
    recoverContinuation().catch(() => {});
  }
  if (alarm.name === POLL) options().then(settings => { if (settings.autoSync) return start(false, "poll"); }).catch(() => {});
  if (alarm.name === CONTINUE) start(false, "continue").catch(() => {});
});
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!uiMaySend(sender) || !message || message.type === "history") return false;
  configure(message).then(reply, () => reply({ ok: false, error: "无法读取或保存本机统计。" }));
  return true;
});

initializeQuietly();
