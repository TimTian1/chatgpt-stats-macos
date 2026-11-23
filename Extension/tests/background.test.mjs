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
    tabs: { query: async () => [{ id: 1, active: true }], sendMessage: async (_, request) => {
      if (request.type === "history-ready") return { ready: true };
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
