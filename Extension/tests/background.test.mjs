import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import test from "node:test";
import { pathToFileURL } from "node:url";

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    fire(...args) { for (const listener of listeners) listener(...args); }
  };
}

async function worker(t, { state = {}, stored = {}, send, slice } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "stats-scheduling-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const realSync = JSON.stringify(new URL("../sync.js", import.meta.url).href);
  await Promise.all([
    copyFile(new URL("../background.js", import.meta.url), join(directory, "background.js")),
    writeFile(join(directory, "package.json"), '{"type":"module"}'),
    writeFile(join(directory, "sync.js"), slice ? `
      export { FULL_RESCAN_INTERVAL, SyncError } from ${realSync};
      import * as db from "./db.js";
      export const calls = [];
      export async function runSlice(input) { calls.push({ force: input.force, recent: input.recent }); ${slice} }
    ` : `export * from ${realSync};`),
    writeFile(join(directory, "db.js"), `
      export const state = ${JSON.stringify(state)};
      export async function getState() { return structuredClone(state); }
      export async function setState(scope, patch) { Object.assign(state, structuredClone(patch)); }
      export async function getConversation() { return null; }
    `),
    writeFile(join(directory, "native-bridge.js"), `
      export const commands = [];
      export const accepted = [];
      export const orderedPublisher = publish => publish;
      export async function publishSnapshot() {}
      export async function pollNative(runtime, accept) {
        if (commands.length) accepted.push(await accept(commands[0]));
      }
    `)
  ]);
  const scope = "b".repeat(64);
  const control = {
    now: Date.UTC(2026, 11, 11, 12), stored: { activeScope: scope, ...structuredClone(stored) },
    tabs: [{ id: 7, active: true, url: "https://chatgpt.com/" },
      { id: 8, active: false, url: "https://chatgpt.com/c/second" }], requests: [], probes: [],
    alarms: new Map(), scheduled: [], queryCount: 0, reloadCount: 0,
    failContinuation: false, injections: [], readyByTab: new Map(), scope
  };
  const events = { installed: event(), startup: event(), message: event(), alarm: event() };
  globalThis.chrome = {
    storage: { local: {
      setAccessLevel: async () => {}, get: async () => structuredClone(control.stored),
      set: async patch => Object.assign(control.stored, structuredClone(patch))
    } },
    alarms: {
      onAlarm: events.alarm, get: async name => control.alarms.get(name),
      clear: async name => control.alarms.delete(name),
      create: async (name, spec) => {
        if (name === "chatgpt-stats-continue" && control.failContinuation) throw new Error("alarm unavailable");
        control.scheduled.push({ name, ...spec });
        control.alarms.set(name, { ...spec, scheduledTime: spec.when });
      }
    },
    runtime: { onInstalled: events.installed, onStartup: events.startup, onMessage: events.message,
      id: "test", getURL: file => "chrome-extension://test/" + file },
    action: { onClicked: event() },
    scripting: { executeScript: async spec => {
      control.injections.push(structuredClone(spec));
      if (control.injectionSucceeds) control.readyByTab.set(spec.target.tabId, 3);
      else throw new Error("injection unavailable");
    } },
    tabs: {
      query: async () => { control.queryCount++; return structuredClone(control.tabs); },
      reload: async () => { control.reloadCount++; },
      sendMessage: async (id, request) => {
        if (request.type === "history-ready-v3") {
          control.probes.push(id);
          return { ready: true, protocol: control.readyByTab.get(id) ?? control.readyProtocol ?? 3 };
        }
        control.requests.push({ id, ...request, at: control.now });
        if (send) return send(request, control);
        if (request.operation === "identity") return { ok: true, data: { scope } };
        if (request.operation === "projects") return { ok: true, data: { items: [], cursor: null } };
        return { ok: true, data: { items: [], hasMore: false, total: 0, archiveConfirmed: true } };
      }
    }
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(Date, "now", () => control.now);
  t.mock.method(globalThis, "setTimeout", (callback, ms) => { control.now += ms; queueMicrotask(callback); });
  control.native = await import(pathToFileURL(join(directory, "native-bridge.js")));
  control.db = await import(pathToFileURL(join(directory, "db.js")));
  control.sync = await import(pathToFileURL(join(directory, "sync.js")));
  await import(pathToFileURL(join(directory, "background.js")));
  control.events = events;
  control.message = type => new Promise(resolve => events.message.fire({ type }, {
    id: "test", url: "chrome-extension://test/dashboard.html"
  }, resolve));
  await settle();
  return control;
}

// Run the worker's actual event handlers and sync algorithm. Replace only storage,
// native messaging, Chrome events, and time. A temp ESM tree avoids VM/loader flags.
test("an update preserves Retry-After and refreshes recent chats before resuming the project cursor", async t => {
  const directory = await mkdtemp(join(tmpdir(), "stats-worker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([
    copyFile(new URL("../background.js", import.meta.url), join(directory, "background.js")),
    writeFile(join(directory, "package.json"), '{"type":"module"}'),
    writeFile(join(directory, "sync.js"), 'export * from ' + JSON.stringify(new URL("../sync.js", import.meta.url).href)),
    writeFile(join(directory, "db.js"), `
      export let state = {};
      export async function getState() { return structuredClone(state); }
      export async function setState(scope, patch) { Object.assign(state, structuredClone(patch)); }
      export async function getConversation() { return null; }
    `),
    writeFile(join(directory, "native-bridge.js"), `
      export const orderedPublisher = publish => publish;
      export async function publishSnapshot() {}
      export async function pollNative() {}
    `)
  ]);

  const db = await import(pathToFileURL(join(directory, "db.js")));
  const scope = "a".repeat(64);
  let now = Date.UTC(2026, 10, 23, 12);
  const retryAt = now + 600_000;
  const page = { kind: "full", archived: false, since: null, startedAt: now - 600_000, offset: 0,
    processed: 382, total: null, missing: 0, priorMissing: 0, pageDone: [] };
  const checkpoint = { ...page, project: { queue: ["project-pending"], catalogDone: false,
    conversationsCursor: "previous-thread-page", catalogCursor: "next-catalog-page", incomplete: false },
    resumeGlobal: { ...page, offset: 20, processed: 25 } };
  await db.setState(scope, { checkpoint, lastCoverage: { normal: false, archived: "unverified", projects: "unverified" } });
  const stored = { activeScope: scope, syncStatus: { phase: "error", code: "RATE_LIMIT", retryAt } };
  const operations = [], alarms = new Map(), continuationTimes = [];
  const alarm = event(), onInstalled = event();
  const continuation = "chatgpt-stats-continue";
  const fakeChrome = {
    storage: { local: { setAccessLevel: async () => {},
      get: async () => structuredClone(stored), set: async patch => Object.assign(stored, structuredClone(patch)) } },
    alarms: { onAlarm: alarm, get: async name => alarms.get(name), clear: async name => alarms.delete(name),
      create: async (name, spec) => {
        if (name === continuation) continuationTimes.push(spec.when);
        alarms.set(name, { ...spec, scheduledTime: spec.when });
      } },
    runtime: { onInstalled, onStartup: event(), onMessage: event(), id: "test",
      getURL: file => "chrome-extension://test/" + file },
    action: { onClicked: event() },
    tabs: { query: async () => [{ id: 1, active: true, url: "https://chatgpt.com/" }], sendMessage: async (_, request) => {
      if (request.type === "history-ready-v3") return { ready: true, protocol: 3 };
      operations.push({ operation: request.operation, offset: request.offset, archived: request.archived, at: now });
      if (request.operation === "identity") return { ok: true, data: { scope } };
      if (request.operation === "list") return { ok: true, data: { items: [], hasMore: false, total: 0 } };
      return { ok: false, error: { code: "RATE_LIMIT", status: 429, message: "cooldown" } };
    } }
  };

  globalThis.chrome = fakeChrome;
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback, ms) => { now += ms; queueMicrotask(callback); });
  await import(pathToFileURL(join(directory, "background.js")));
  onInstalled.fire({ reason: "update" });
  await settle();
  assert.ok(alarms.get(continuation)?.when >= retryAt, "a persisted cooldown must rearm continuation on update");
  // Even if a periodic or stale continuation alarm is delivered early, no network work may begin.
  alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  alarm.fire({ name: continuation });
  await settle();
  assert.deepEqual(operations, []);
  assert.ok(continuationTimes.every(time => time >= retryAt));
  assert.deepEqual(db.state.checkpoint, checkpoint);

  now = alarms.get(continuation).when;
  alarms.delete(continuation);
  alarm.fire({ name: continuation });
  await settle();
  assert.deepEqual(operations.map(op => op.operation), ["identity", "list"]);
  assert.equal(operations[1].offset, 0);
  assert.equal(operations[1].archived, false);
  assert.ok(operations.every(op => op.at >= retryAt));
  assert.ok(db.state.lastRecentAt >= retryAt);
  assert.ok(db.state.lastSuccessAt >= retryAt);
  assert.equal(db.state.lastFullAt, undefined);
  assert.equal(stored.syncStatus.phase, "paused");
  assert.ok(alarms.get(continuation)?.when > now, "the suspended backfill should get another turn");
  assert.deepEqual(db.state.checkpoint, checkpoint, "recent success must not erase or restart either backfill cursor");
});

test("two dashboards and overlapping lifecycle, native, and alarm triggers share one sync", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const control = await worker(t, { send: async (request, c) => {
    if (request.operation === "identity") return { ok: true, data: { scope: c.scope } };
    if (request.operation === "list" && !request.archived) await gate;
    if (request.operation === "projects") return { ok: true, data: { items: [], cursor: null } };
    return { ok: true, data: { items: [], hasMore: false, total: 0, archiveConfirmed: true } };
  } });
  control.native.commands.push({ id: "new-command", kind: "sync" });
  const first = control.message("sync-now");
  const duplicate = control.message("force-full-inventory");
  control.events.installed.fire({ reason: "update" });
  control.events.startup.fire();
  for (const name of ["chatgpt-stats-poll", "chatgpt-stats-continue", "chatgpt-stats-mac-command"]) {
    control.events.alarm.fire({ name });
  }
  assert.equal((await first).ok, true);
  assert.equal((await duplicate).ok, false);
  await settle();
  assert.equal(control.requests.length, 2);
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.equal(control.native.accepted.at(-1), true, "a native inventory command is covered once the running inventory is known");
  release();
  await settle();
  assert.deepEqual(control.requests.map(r => r.operation), ["identity", "list", "list", "projects"]);
  assert.deepEqual(new Set(control.requests.map(r => r.id)), new Set([7]));
  assert.equal(new Set(control.requests.map(r => r.runId)).size, 1);
  assert.match(control.requests[0].runId, /^[0-9a-f-]{36}$/);
  assert.equal(control.reloadCount, 0);
  assert.equal(control.stored.syncStatus.phase, "success");
  assert.equal((await control.message("sync-now")).ok, false, "an immediate duplicate after completion should not restart scanning");
  assert.equal(control.requests.length, 4);
});

test("all entry points preserve a persisted cooldown including manual full scans", async t => {
  const now = Date.UTC(2026, 11, 11, 12), retryAt = now + 900_000;
  const status = { phase: "error", code: "RATE_LIMIT", retryAt, lastError: "请稍后重试" };
  const control = await worker(t, { stored: { syncStatus: status, slowHistoryUntil: retryAt + 1_800_000, rateLimitCount: 3 } });
  control.native.commands.push({ id: "pending", kind: "full" });
  control.events.installed.fire({ reason: "update" });
  control.events.startup.fire();
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  control.events.alarm.fire({ name: "chatgpt-stats-continue" });
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  const reply = await control.message("force-full-inventory");
  await settle();
  assert.equal(reply.ok, false);
  assert.deepEqual(control.stored.syncStatus, status);
  assert.equal(control.requests.length, 0);
  assert.equal(control.queryCount, 0);
  assert.equal(control.injections.length, 0);
  assert.ok(control.scheduled.filter(a => a.name === "chatgpt-stats-continue").every(a => a.when >= retryAt));
  assert.equal(control.stored.nativeAcceptedId, undefined);
  assert.equal((await control.message("get-status")).status.phase, "error");
});

test("a failed continuation alarm cannot erase a newly recorded Retry-After", async t => {
  const control = await worker(t, { stored: { rateLimitCount: 2 }, send: async (request, c) =>
    request.operation === "identity" ? { ok: true, data: { scope: c.scope } } :
      { ok: false, error: { code: "RATE_LIMIT", status: 429, message: "cooldown", retryAfterMs: 1_200_000 } }
  });
  control.failContinuation = true;
  assert.equal((await control.message("sync-now")).ok, true);
  await settle();
  assert.equal(control.stored.syncStatus.code, "RATE_LIMIT");
  assert.equal(control.stored.syncStatus.phase, "error");
  assert.equal(control.stored.syncStatus.retryAt, control.now + 1_200_000);
  assert.equal(control.stored.rateLimitCount, 3);
  assert.ok(control.stored.slowHistoryUntil >= control.stored.syncStatus.retryAt + 1_800_000);
  const count = control.requests.length;
  assert.equal((await control.message("force-full-inventory")).ok, false);
  assert.equal(control.requests.length, count);
  assert.equal(control.stored.syncStatus.code, "RATE_LIMIT");
});

test("missing ChatGPT tabs recover by local readiness probes without repeated history requests or refreshes", async t => {
  const control = await worker(t);
  control.tabs = [];
  assert.equal((await control.message("sync-now")).ok, true);
  await settle();
  assert.equal(control.stored.syncStatus.code, "NO_TAB");
  assert.equal(control.stored.syncStatus.retryAt, null);
  assert.equal(control.alarms.has("chatgpt-stats-continue"), false);
  const queries = control.queryCount;
  control.now += 600_000;
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  control.events.alarm.fire({ name: "chatgpt-stats-continue" });
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.equal(control.queryCount, queries + 1, "periodic recovery only probes local tab readiness");
  assert.equal(control.requests.length, 0);
  assert.equal(control.reloadCount, 0);
  assert.equal(control.injections.length, 0);
  control.tabs = [{ id: 8, active: true, url: "https://chatgpt.com/" }];
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.equal(control.stored.syncStatus.phase, "success");
});

test("periodic sync only samples recent chats while the full inventory is fresh", async t => {
  const now = Date.UTC(2026, 11, 11, 12);
  const control = await worker(t, { state: { lastFullAt: now - 3_600_000,
    lastCoverage: { normal: true, archived: "included", projects: "included" }, watermark: now - 3_600_000 } });
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.deepEqual(control.requests.map(r => r.operation), ["identity", "list"]);
  assert.equal(control.requests[1].archived, false);
  assert.equal(control.db.state.lastFullAt, now - 3_600_000);
  const firstRun = control.requests[0].runId;
  control.now += 86_400_001;
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.deepEqual(control.requests.slice(2).map(r => r.operation), ["identity", "list", "list", "projects"]);
  assert.notEqual(control.requests[2].runId, firstRun);
  assert.ok(control.db.state.lastFullAt > now);
});

test("manual recent sampling does not starve a pending deep scan or reset rate-limit escalation", async t => {
  const now = Date.UTC(2026, 11, 11, 12);
  const control = await worker(t, { state: { checkpoint: { kind: "full", offset: 75 }, lastRecentCompletedAt: now - 120_000 },
    stored: { rateLimitCount: 3 }, slice: `
      if (input.recent) {
        await db.setState(input.scope, { lastRecentCompletedAt: Date.now(), recentCheckpoint: null });
        return { complete: true, missing: 0 };
      }
      return { complete: false };
    ` });
  assert.equal((await control.message("sync-now")).ok, true);
  await settle();
  assert.deepEqual(control.sync.calls, [{ force: false, recent: true }]);
  assert.equal(control.stored.syncStatus.phase, "paused");
  assert.equal(control.stored.rateLimitCount, 3);
  assert.equal((await control.message("sync-now")).ok, true);
  await settle();
  assert.deepEqual(control.sync.calls[1], { force: false, recent: false });
  control.events.alarm.fire({ name: "chatgpt-stats-continue" });
  await settle();
  assert.deepEqual(control.sync.calls[2], { force: false, recent: false });
  assert.equal((await control.message("force-full-inventory")).ok, true);
  await settle();
  assert.deepEqual(control.sync.calls[3], { force: true, recent: false });
});

test("recent scans with unreadable conversations report partial completion without a retry loop", async t => {
  const now = Date.UTC(2026, 11, 11, 12);
  const control = await worker(t, { state: { lastFullAt: now - 3_600_000, lastCoverage: { projects: "included" } },
    slice: "return { complete: true, missing: 2 };" });
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.equal(control.sync.calls[0].recent, true);
  assert.equal(control.stored.syncStatus.phase, "error");
  assert.equal(control.stored.syncStatus.code, "PARTIAL");
  assert.match(control.stored.syncStatus.lastError, /2 个对话/);
  assert.equal(control.alarms.has("chatgpt-stats-continue"), false);
  control.events.alarm.fire({ name: "chatgpt-stats-continue" });
  await settle();
  assert.equal(control.sync.calls.length, 1);
});

test("recovery keeps a valid earlier continuation but never precedes a newer cooldown", async t => {
  const control = await worker(t, { stored: { syncStatus: { phase: "paused" } } });
  const name = "chatgpt-stats-continue", original = control.alarms.get(name).when;
  control.now += 10_000;
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.equal(control.alarms.get(name).when, original);
  const retryAt = control.now + 900_000;
  control.stored.syncStatus = { phase: "error", code: "RATE_LIMIT", retryAt };
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.equal(control.alarms.get(name).when, retryAt);
  assert.equal(control.requests.length, 0);
});

test("old content-script protocols cannot issue requests and recover on a natural compatible visit", async t => {
  const control = await worker(t);
  control.readyProtocol = 1;
  await control.message("sync-now");
  await settle();
  assert.equal(control.stored.syncStatus.code, "TAB_UNAVAILABLE");
  assert.equal(control.requests.length, 0);
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.equal(control.requests.length, 0);
  control.readyProtocol = 3;
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.equal(control.stored.syncStatus.phase, "success");
  assert.equal(control.reloadCount, 0);
});

test("one authorized script reinjection reconnects a stale tab without page reload or navigation", async t => {
  const control = await worker(t);
  control.readyProtocol = 2;
  control.injectionSucceeds = true;
  assert.equal((await control.message("sync-now")).ok, true);
  await settle();
  assert.deepEqual(control.probes, [7, 8, 7]);
  assert.deepEqual(control.injections, [{ target: { tabId: 7 }, files: ["history.js"] }]);
  assert.equal(control.stored.syncStatus.phase, "success");
  assert.ok(control.requests.every(r => r.type === "history-v3" && r.id === 7));
  assert.equal(control.reloadCount, 0);
});

test("a ready tab is selected before attempting to repair any other tab", async t => {
  const control = await worker(t);
  control.readyByTab.set(7, 2);
  control.readyByTab.set(8, 3);
  control.injectionSucceeds = true;
  await control.message("sync-now");
  await settle();
  assert.deepEqual(control.probes, [7, 8]);
  assert.equal(control.injections.length, 0);
  assert.ok(control.requests.every(r => r.id === 8));
  assert.equal(control.reloadCount, 0);
});

test("failed reinjection is bounded per tab and never sends history requests or reloads", async t => {
  const control = await worker(t);
  control.readyProtocol = 2;
  await control.message("sync-now");
  await settle();
  assert.equal(control.injections.length, 1);
  assert.equal(control.stored.syncStatus.code, "TAB_UNAVAILABLE");
  assert.doesNotMatch(control.stored.syncStatus.lastError, /刷新/);
  await control.message("sync-now");
  await settle();
  control.now += 4 * 60_000;
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.equal(control.injections.length, 1);
  control.now += 60_001;
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.equal(control.injections.length, 2);
  assert.equal(control.requests.length, 0);
  assert.equal(control.reloadCount, 0);
});

test("repair rejects nonauthorized origins even if a tab query returns them", async t => {
  const control = await worker(t);
  control.tabs = [
    { id: 7, active: true, url: "https://example.com/" },
    { id: 8, url: "https://chatgpt.com.example.com/" },
    { id: 9, url: "http://chatgpt.com/" }
  ];
  control.injectionSucceeds = true;
  await control.message("sync-now");
  await settle();
  assert.equal(control.stored.syncStatus.code, "NO_TAB");
  assert.equal(control.probes.length, 0);
  assert.equal(control.injections.length, 0);
  assert.equal(control.requests.length, 0);
  assert.equal(control.reloadCount, 0);
});

test("four consecutive rate limits stop automatic retries and stale native commands cannot resume them", async t => {
  let release, limited = true;
  const gate = new Promise(resolve => { release = resolve; });
  const control = await worker(t, { stored: { rateLimitCount: 3 }, send: async (request, c) => {
    if (request.operation === "identity") { await gate; return { ok: true, data: { scope: c.scope } }; }
    if (limited) return { ok: false, error: { code: "RATE_LIMIT", status: 429, message: "cooldown", retryAfterMs: 2_000_000 } };
    return request.operation === "projects" ? { ok: true, data: { items: [], cursor: null } } :
      { ok: true, data: { items: [], hasMore: false, total: 0 } };
  } });
  assert.equal((await control.message("sync-now")).ok, true);
  control.native.commands.push({ id: "queued-full-before-hold", kind: "full" });
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.equal(control.stored.nativeDeferredId, "queued-full-before-hold");
  release();
  await settle();
  const held = structuredClone(control.stored.syncStatus);
  assert.equal(held.waitingForManual, true);
  assert.equal(held.retryAt, control.now + 2_000_000);
  assert.match(held.lastError, /自动重试已暂停/);
  assert.equal(control.alarms.has("chatgpt-stats-continue"), false);
  assert.equal((await control.message("force-full-inventory")).ok, false);
  const requests = control.requests.length;
  control.now = held.retryAt + 1;
  for (const name of ["chatgpt-stats-poll", "chatgpt-stats-continue", "chatgpt-stats-mac-command"]) {
    control.events.alarm.fire({ name });
  }
  await settle();
  assert.equal(control.requests.length, requests);
  assert.deepEqual(control.stored.syncStatus, held);
  assert.equal(control.stored.nativeAcceptedId, undefined);
  limited = false;
  control.native.commands[0] = { id: "explicit-new-request-after-cooldown", kind: "sync" };
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.equal(control.stored.nativeAcceptedId, "explicit-new-request-after-cooldown");
  assert.ok(control.requests.length > requests);
  assert.notEqual(control.stored.syncStatus.waitingForManual, true);
});

test("explicit inventory includes archive and project sources; covered native commands acknowledge without new requests", async t => {
  const now = Date.UTC(2026, 11, 11, 12);
  const control = await worker(t, { state: { lastFullAt: now - 3_600_000, watermark: now - 3_600_000,
    lastCoverage: { normal: true, archived: "included", projects: "included" } } });
  control.events.alarm.fire({ name: "chatgpt-stats-poll" });
  await settle();
  assert.deepEqual(control.requests.map(r => r.operation), ["identity", "list"]);
  assert.equal((await control.message("sync-now")).ok, true, "a recent-only poll does not cover explicit inventory");
  await settle();
  assert.deepEqual(control.requests.slice(2).map(r => r.operation), ["identity", "list", "list", "projects"]);
  control.native.commands.push({ id: "new-full", kind: "full" });
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.deepEqual(control.requests.slice(6).map(r => r.operation), ["identity", "list", "list", "projects"]);
  assert.equal(control.stored.nativeAcceptedId, "new-full");
  control.native.commands[0] = { id: "covered-full", kind: "full" };
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.equal(control.stored.nativeAcceptedId, "covered-full");
  assert.equal(control.requests.length, 10);
  control.events.alarm.fire({ name: "chatgpt-stats-mac-command" });
  await settle();
  assert.equal(control.requests.length, 10);
});
