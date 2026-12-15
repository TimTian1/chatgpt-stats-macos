import test from "node:test";
import assert from "node:assert/strict";
import {orderedPublisher, publishSnapshot, pollNative} from "../native-bridge.js";

const workspace = "f".repeat(64);
const commandId = "3b5120bb-9f80-465c-9f6a-a8b3d09ae48d";
const row = i => ({id: "m" + i, conversationId: "c1", createdAt: 1710000000000 + i, mode: "Work", model: "gpt-6"});
function acknowledge(message) {
  if (message.type === "diagnostic") return {ok: true, type: "diagnostic"};
  if (message.type === "poll") return {ok: true, type: "poll", command: {id: commandId, kind: "full"}};
  if (message.type === "ack") return {ok: true, type: "ack", id: message.id};
  return {ok: true, type: "ack", snapshotId: message.snapshotId, stage: message.type, index: message.index};
}
function mockHost(respond = acknowledge) {
  const messages = [];
  const runtime = {
    closed: 0, lastError: undefined,
    connectNative(host) {
      assert.equal(host, "com.timtian1.chatgptstats");
      let message, disconnect;
      return {
        onMessage: {addListener(fn) { message = fn; }},
        onDisconnect: {addListener(fn) { disconnect = fn; }},
        postMessage(next) {
          messages.push(next);
          queueMicrotask(() => {
            const reply = respond(next);
            if (reply) message(reply);
            else { runtime.lastError = {message: "mock failure"}; disconnect(); runtime.lastError = undefined; }
          });
        },
        disconnect() { runtime.closed++; }
      };
    }
  };
  return {runtime, messages};
}
function inputs(runtime, visits, {scope = workspace, status = {phase: "success"}} = {}) {
  return {runtime, storage: {get: async () => ({activeScope: scope, syncStatus: status})},
    db: {getDashboard: async sl => {
      assert.equal(sl, scope);
      return {messages: visits, state: {lastSuccessAt: 1710000000000, lastCoverage: {normal: true, archived: "unverified"},
        checkpoint: {pageDone: ["sensitive text"]}}};
    }}
  };
}

test("native snapshot is sent in bounded chunks and committed only after their acknowledgements", async () => {
  const {runtime, messages} = mockHost();
  const visits = Array.from({length: 503}, (_, i) => ({...row(i), secret: "sensitive text"}));
  await publishSnapshot(inputs(runtime, visits, {status: {phase: "error", code: "RATE_LIMIT", retryAt: 1720000000000,
    lastError: "sensitive text"}}));
  assert.deepEqual(messages.map(m => m.type), ["begin", "chunk", "chunk", "chunk", "commit"]);
  assert.deepEqual(messages.filter(m => m.type === "chunk").map(m => m.records.length), [250, 250, 3]);
  assert.deepEqual(messages.filter(m => m.type === "chunk").map(m => m.index), [0, 1, 2]);
  assert.equal(messages[0].scope, workspace);
  assert.equal(messages[0].count, 503);
  assert.equal(messages[0].state.lastError, "ChatGPT 暂时限制请求，已保存进度。");
  assert.equal(messages.at(-1).count, 503);
  assert.equal(messages.at(-1).chunks, 3);
  assert.equal(new Set(messages.map(m => m.snapshotId)).size, 1);
  assert.doesNotMatch(JSON.stringify(messages), /sensitive text|checkpoint|"secret"/);
  assert.equal(runtime.closed, 1);
});

test("empty verified workspace commits zero rows, while signed out sends diagnostic only", async () => {
  const a = mockHost();
  await publishSnapshot(inputs(a.runtime, []));
  assert.deepEqual(a.messages.map(m => m.type), ["begin", "commit"]);
  assert.equal(a.messages.at(-1).chunks, 0);
  const b = mockHost();
  await publishSnapshot(inputs(b.runtime, [], {scope: null, status: {phase: "error", code: "SCOPE_CHANGED"}}));
  assert.deepEqual(b.messages, [{version: 1, type: "diagnostic", code: "signed_out"}]);
});

test("a mismatched or rejected chunk is never followed by a commit", async () => {
  for (const reply of [{ok: true, stage: "chunk", type: "ack", snapshotId: "unrelated"}, {ok: false, error: "private details"}]) {
    const {runtime, messages} = mockHost(m => m.type === "chunk" ? reply : acknowledge(m));
    await assert.rejects(publishSnapshot(inputs(runtime, [row(1)])), /未接受/);
    assert.deepEqual(messages.map(m => m.type), ["begin", "chunk"]);
    assert.equal(runtime.closed, 1);
  }
});

test("native host absent leaves a recoverable error and later publications run in order", async () => {
  let run = 0;
  const phases = [];
  const later = mockHost();
  const queue = orderedPublisher(async () => {
    const i = ++run;
    phases.push("start" + i);
    try {
      await publishSnapshot(inputs(i === 1 ? mockHost(() => null).runtime : later.runtime, [row(i)]));
    } finally { phases.push("end" + i); }
  });
  const results = await Promise.allSettled([queue(), queue()]);
  assert.equal(results[0].status, "rejected");
  assert.equal(results[1].status, "fulfilled");
  assert.deepEqual(phases, ["start1", "end1", "start2", "end2"]);
  assert.equal(later.messages.at(-1).type, "commit");
});

test("queued Mac command waits when busy and is acknowledged only after acceptance", async () => {
  const host = mockHost();
  const received = [];
  for (const accept of [false, true]) {
    await pollNative(host.runtime, async command => { received.push(command); return accept; });
  }
  assert.equal(received.length, 2);
  assert.equal(received[0].kind, "full");
  assert.deepEqual(host.messages.map(m => m.type), ["poll", "poll", "ack"]);
  assert.equal(host.messages.at(-1).id, commandId);
});

test("unexpected operations from host cannot start a job", async () => {
  const {runtime, messages} = mockHost(() => ({ok: true, type: "poll", command: {kind: "other", id: commandId}}));
  await assert.rejects(pollNative(runtime, () => assert.fail()), /无效/);
  assert.equal(messages.length, 1);
});

test("recent progress and missing detail counts survive native publication", async () => {
  const host = mockHost();
  const args = inputs(host.runtime, []);
  args.db.getDashboard = async () => ({messages: [], state: {
    lastFullAt: 1710000000000, lastRecentCompletedAt: 1710000010000, lastRecentMissing: 2,
    checkpoint: {project: {}, processed: 500},
    recentCheckpoint: {processed: 4, pageDone: [{id: "c1"}, {id: "c2"}]},
    lastCoverage: {normal: false, archived: "unverified", projects: "partial"}
  }});
  await publishSnapshot(args);
  const state = host.messages[0].state;
  assert.deepEqual(state.progress, {list: "recent", processed: 6, total: null});
  assert.equal(state.phase, "paused");
  assert.equal(state.lastRecentCompletedAt, 1710000010000);
  assert.equal(state.lastRecentMissing, 2);
  assert.deepEqual(state.lastCoverage, {normal: false, archived: "unverified", projects: "partial"});
});

test("an unrelated scope cannot lend its running status or cooldown to this snapshot", async () => {
  const host = mockHost();
  await publishSnapshot(inputs(host.runtime, [], {status: {
    scope: "a".repeat(64), phase: "error", code: "RATE_LIMIT", retryAt: 1910000000000
  }}));
  assert.equal(host.messages[0].state.phase, "idle");
  assert.equal(host.messages[0].state.lastError, null);
  assert.equal(host.messages[0].state.retryAt, null);
});
