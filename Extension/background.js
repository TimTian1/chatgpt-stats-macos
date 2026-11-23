import * as db from "./db.js";
import { runSlice, SyncError } from "./sync.js";
import { orderedPublisher, pollNative, publishSnapshot } from "./native-bridge.js";

const DEFAULTS = { autoSync: true, intervalMinutes: 10 };
const POLL = "chatgpt-stats-poll";
const CONTINUE = "chatgpt-stats-continue";
const MAC_POLL = "chatgpt-stats-mac-command";
const TAB_MATCH = "https://chatgpt.com/*";
const MIN_REQUEST_SPACING = 1600;
const SLOW_REQUEST_SPACING = 5500;
const SLOW_WINDOW = 30 * 60 * 1000;

let running = false;
let progress = null;
let lastRequestAt = 0;
let requestSpacing = MIN_REQUEST_SPACING;
let pollingMac = false;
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

async function planContinuation(at = Date.now() + 30_000) {
  await chrome.alarms.create(CONTINUE, { when: Math.max(Date.now() + 30_000, at) });
}

function uiMaySend(sender) {
  return sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL("dashboard.html");
}

async function historyTab() {
  const tabs = (await chrome.tabs.query({ url: TAB_MATCH })).filter(tab => !tab.discarded && Number.isInteger(tab.id));
  tabs.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  if (!tabs.length) throw new SyncError("请在 Chrome 中打开并登录 chatgpt.com，保留该标签页。", "NO_TAB");
  return tabs[0].id;
}

async function request(tabId, operation, fields = {}) {
  const delay = requestSpacing - (Date.now() - lastRequestAt);
  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
  lastRequestAt = Date.now();
  let reply;
  try {
    reply = await chrome.tabs.sendMessage(tabId, { type: "history", operation, ...fields }, { frameId: 0 });
  } catch {
    throw new SyncError("无法连接 ChatGPT 标签页。请刷新该网页后重试。", "TAB_UNAVAILABLE");
  }
  if (reply?.ok === true) return reply.data;
  const error = reply?.error;
  if (!error) throw new SyncError("ChatGPT 历史读取没有返回结果。", "TAB_UNAVAILABLE");
  const status = Number.isInteger(error.status) ? `（HTTP ${error.status}）` : "";
  throw new SyncError(`${error.message}${status}`, error.code, error.retryAfterMs);
}

async function sync(force) {
  let scope = null;
  const { syncStatus = {}, slowHistoryUntil = 0 } = await chrome.storage.local.get(["syncStatus", "slowHistoryUntil"]);
  const now = Date.now();
  // Bootstrap slow mode from a rate limit recorded by an older extension.
  requestSpacing = slowHistoryUntil > now || syncStatus.code === "RATE_LIMIT"
    ? SLOW_REQUEST_SPACING : MIN_REQUEST_SPACING;
  if (syncStatus.retryAt > now) {
    await planContinuation(syncStatus.retryAt);
    return;
  }
  try {
    await chrome.storage.local.set({
      syncStatus: { phase: "running", startedAt: now },
      ...(syncStatus.code === "RATE_LIMIT" && !slowHistoryUntil ? { slowHistoryUntil: now + SLOW_WINDOW } : {})
    });
    const tabId = await historyTab();
    const identity = await request(tabId, "identity");
    if (!/^[a-f0-9]{64}$/.test(identity?.scope ?? "")) {
      throw new SyncError("无法确认当前登录账号。", "SCOPE_UNKNOWN");
    }
    scope = identity.scope;
    await chrome.storage.local.set({ activeScope: scope });
    const result = await runSlice({
      db, scope, force,
      sliceMs: requestSpacing === SLOW_REQUEST_SPACING ? 45_000 : undefined,
      request: (operation, fields) => request(tabId, operation, fields),
      onProgress: value => { progress = { ...value }; }
    });
    if (result.complete) {
      await chrome.alarms.clear(CONTINUE);
      await chrome.storage.local.set({ syncStatus: { phase: "success", finishedAt: Date.now() } });
    } else {
      await chrome.storage.local.set({ syncStatus: { phase: "paused" } });
      await planContinuation();
    }
  } catch (error) {
    const transient = ["RATE_LIMIT", "NETWORK", "TIMEOUT", "HTTP"].includes(error.code);
    const retryAt = transient ? Date.now() + Math.max(
      Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0,
      error.code === "RATE_LIMIT" ? 180_000 : 120_000
    ) : null;
    await chrome.storage.local.set({
      ...(error.code === "RATE_LIMIT" ? { slowHistoryUntil: Date.now() + SLOW_WINDOW } : {}),
      ...(["AUTH", "SCOPE_CHANGED", "SCOPE_UNKNOWN"].includes(error.code) ? { activeScope: null } : {}),
      syncStatus: {
        phase: "error", code: error instanceof SyncError ? error.code : "INTERNAL", retryAt, finishedAt: Date.now(),
        lastError: error instanceof SyncError ? error.message : "同步未完成，可能是数据格式变化或本机存储出错。"
      }
    });
    if (retryAt) await planContinuation(retryAt);
  }
}

function start(force = false) {
  if (running) return { ok: false, error: "同步正在进行。" };
  running = true;
  sync(force).catch(async () => {
    await chrome.storage.local.set({ syncStatus: { phase: "error", lastError: "无法保存同步状态。" } }).catch(() => {});
  }).then(() => publish()).catch(() => {}).finally(() => {
    running = false;
    progress = null;
  });
  return { ok: true };
}

async function status() {
  const { activeScope = null, syncStatus = {} } = await chrome.storage.local.get(["activeScope", "syncStatus"]);
  const state = activeScope ? await db.getState(activeScope) : {};
  const current = running ? { ...syncStatus, phase: "running" } : { ...syncStatus };
  if (!running && current.phase === "running") {
    current.phase = "paused";
    current.lastError = "上次同步中断，已保存的进度会继续使用。";
  }
  return { ok: true, scope: activeScope, status: { phase: "idle", ...current, progress }, state, settings: await options() };
}

async function configure(message) {
  const { syncStatus = {} } = await chrome.storage.local.get("syncStatus");
  switch (message.type) {
    case "get-status": return status();
    case "publish-to-mac":
      try { await publish(); return { ok: true }; }
      catch (error) { return { ok: false, error: error.message }; }
    case "sync-now":
    case "force-full-inventory":
      if (syncStatus.retryAt > Date.now()) {
        return { ok: false, error: "同步正在退避，请等界面显示的重试时间后再试。" };
      }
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
}

async function checkMac() {
  if (pollingMac) return;
  pollingMac = true;
  try {
    await pollNative(chrome.runtime, async command => {
      const { nativeAcceptedId, syncStatus = {} } = await chrome.storage.local.get(["nativeAcceptedId", "syncStatus"]);
      if (nativeAcceptedId === command.id) return true;
      if (syncStatus.retryAt > Date.now() || !start(command.kind === "full").ok) return false;
      await chrome.storage.local.set({ nativeAcceptedId: command.id });
      return true;
    });
  } catch { /* Chrome-only statistics remain available when the companion is offline. */ }
  finally { pollingMac = false; }
}

function initializeQuietly() {
  initialize().catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
  initializeQuietly();
  publish().catch(() => {});
  checkMac();
});
chrome.runtime.onStartup.addListener(() => {
  initializeQuietly();
  checkMac();
  chrome.storage.local.get("syncStatus").then(({ syncStatus }) => {
    if (["running", "paused"].includes(syncStatus?.phase) || syncStatus?.retryAt) {
      return planContinuation(syncStatus?.retryAt ?? Date.now());
    }
  }).catch(() => {});
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === MAC_POLL) checkMac();
  if (alarm.name === POLL) options().then(settings => { if (settings.autoSync) start(); }).catch(() => {});
  if (alarm.name === CONTINUE) start();
});
chrome.action.onClicked.addListener(() => chrome.runtime.openOptionsPage());
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!uiMaySend(sender) || !message || message.type === "history") return false;
  configure(message).then(reply, () => reply({ ok: false, error: "无法读取或保存本机统计。" }));
  return true;
});

initializeQuietly();
