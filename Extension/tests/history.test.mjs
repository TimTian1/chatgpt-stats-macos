import assert from "node:assert/strict";
import {webcrypto} from "node:crypto";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../history.js", import.meta.url), "utf8");
const origin = "https://chatgpt.com";

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: {"Content-Type": "application/json", ...headers}
  });
}

function client() {
  const identity = {user: {id: "user-one"}, account: {id: "space-one"}, accessToken: "fixture-only"};
  const calls = [];
  const pending = [];
  let time = Date.now();
  let listener;
  const runtime = {id: "test-extension", onMessage: {addListener(fn) { listener = fn; }}};
  async function fetch(url, options) {
    const parsed = new URL(url);
    calls.push({url: parsed, options});
    assert.equal(parsed.origin, origin);
    assert.equal(options.method, "GET");
    assert.equal(options.mode, "same-origin");
    if (parsed.pathname === "/api/auth/session") return json(identity);
    assert.ok(pending.length, "unexpected history request");
    return pending.shift();
  }
  vm.runInNewContext(source, {
    chrome: {runtime}, location: {origin}, TextEncoder, atob, URL, URLSearchParams,
    AbortController, setTimeout, clearTimeout, crypto: webcrypto, fetch,
    Date: class extends Date { static now() { return time; } }
  });
  function request(operation, fields = {}) {
    return new Promise(resolve => {
      assert.equal(listener({type: "history-v3", operation, ...fields}, {id: runtime.id}, resolve), true);
    });
  }
  async function scope(runId) {
    const result = await request("identity", {runId});
    assert.equal(result.ok, true);
    assert.match(result.data.scope, /^[a-f\d]{64}$/);
    assert.deepEqual(Object.keys(result.data), ["scope"]);
    return result.data.scope;
  }
  return {identity, calls, pending, listener, request, scope, advance: ms => { time += ms; }};
}

test("only the installed extension can invoke the transport", () => {
  const c = client();
  assert.equal(c.listener({type: "history", operation: "identity"}, {id: "different"}, () => assert.fail()), false);
  assert.equal(c.calls.length, 0);
});

test("workspace and user switches invalidate scope before history is requested", async () => {
  const c = client();
  const first = await c.scope();
  for (const [field, value] of [["account", "space-two"], ["user", "user-two"]]) {
    const before = await c.scope();
    c.identity[field].id = value;
    const {ok, error} = await c.request("list", {scope: before});
    assert.equal(ok, false);
    assert.equal(error.code, "SCOPE_CHANGED");
  }
  assert.notEqual(await c.scope(), first);
  assert.ok(c.calls.every(call => call.url.pathname === "/api/auth/session"));
});

test("one batch reuses the scoped session, then checks again after expiry", async () => {
  const c = client(), runId = "batch-one", scope = await c.scope(runId);
  c.pending.push(json({items: [], total: 0}), json({id: "c1", mapping: {}}));
  assert.equal((await c.request("list", {scope, runId})).ok, true);
  assert.equal((await c.request("detail", {scope, runId, id: "c1"})).ok, true);
  assert.equal(c.calls.filter(call => call.url.pathname === "/api/auth/session").length, 1);
  c.advance(31_000);
  c.identity.account.id = "workspace-changed";
  const reply = await c.request("detail", {scope, runId, id: "c1"});
  assert.equal(reply.error.code, "SCOPE_CHANGED");
  assert.equal(c.calls.at(-1).url.pathname, "/api/auth/session");
});

test("a failed authenticated request discards the session and does not retry internally", async () => {
  const c = client(), runId = "batch-one", scope = await c.scope(runId);
  c.pending.push(json({}, 401));
  assert.equal((await c.request("list", {scope, runId})).error.code, "AUTH");
  assert.equal(c.calls.length, 2);
  c.pending.push(json({items: [], total: 0}));
  assert.equal((await c.request("list", {scope, runId})).ok, true);
  assert.equal(c.calls.filter(call => call.url.pathname === "/api/auth/session").length, 2);
});

test("short pages and missing project cursors cannot silently mark the list complete", async () => {
  const c = client(), scope = await c.scope();
  c.pending.push(json({items: [{id: "first"}], total: 4, offset: 0, limit: 25}));
  const global = await c.request("list", {scope, limit: 25});
  assert.equal(global.data.hasMore, true);
  c.pending.push(json({items: [{id: "first"}], total: 4}));
  const project = await c.request("projectList", {scope, id: "project"});
  assert.equal(project.error.code, "SCHEMA");
});

test("archived list preserves paging and mode and drops private properties", async () => {
  const c = client(), scope = await c.scope();
  c.pending.push(json({items: [{id: "c1", title: "private title", is_archived: true,
    update_time: "2026-11-22T12:34:56Z", conversation_origin: "tpp",
    metadata: {sensitive: "private value", chatgpt_mode: "Work"}}],
    total: 3, offset: 1, limit: 1}));
  const {ok, data} = await c.request("list", {scope, offset: 1, limit: 1, archived: true});
  assert.equal(ok, true);
  assert.equal(data.hasMore, true);
  assert.equal(data.total, 3);
  assert.equal(data.items[0].update_time, "2026-11-22T12:34:56Z");
  assert.equal(data.items[0].metadata.chatgpt_mode, "Work");
  assert.equal(data.items[0].conversation_origin, "tpp");
  assert.doesNotMatch(JSON.stringify(data), /private|title|fixture-only|space-one|user-one/);
  const {url, options} = c.calls.at(-1);
  assert.equal(url.pathname, "/backend-api/conversations");
  assert.equal(url.searchParams.get("is_archived"), "true");
  assert.equal(url.searchParams.get("hide_snorlax"), "false");
  assert.equal(url.searchParams.get("order"), "updated");
  assert.equal(options.headers["ChatGPT-Account-Id"], c.identity.account.id);
});

test("detail keeps graph branches and relevant model flags and omits all text", async () => {
  const c = client(), scope = await c.scope();
  c.pending.push(json({id: "c1", current_node: "answer-two", title: "private title", mapping: {
    q: {parent: null, children: ["answer-one", "answer-two"], message: {id: "m1", author: {role: "user"},
      create_time: 1721130012, content: {content_type: "text", parts: ["private question"]}}},
    "answer-one": {parent: "q", children: [], message: {id: "a1", author: {role: "assistant"},
      recipient: "all", metadata: {model_slug: "gpt-6", is_synthetic: false, unsafe: "private value"},
      content: {content_type: "text", parts: ["private answer"]}}},
    "answer-two": {parent: "q", children: [], message: {id: "a2", author: {role: "assistant"},
      recipient: "private-tool-name", metadata: {model_slug: "gpt-6.1"}, content: {content_type: "code"}}}
  }}));
  const {ok, data} = await c.request("detail", {scope, id: "c1"});
  assert.equal(ok, true);
  assert.equal(data.current_node, "answer-two");
  assert.deepEqual(Array.from(data.mapping.q.children), ["answer-one", "answer-two"]);
  assert.equal(data.mapping["answer-one"].message.metadata.model_slug, "gpt-6");
  assert.equal(data.mapping["answer-one"].message.metadata.is_synthetic, false);
  assert.equal(data.mapping["answer-two"].parent, "q");
  assert.equal(data.mapping["answer-two"].message.recipient, "other");
  assert.doesNotMatch(JSON.stringify(data), /private|title|fixture-only|space-one|user-one/);
});

test("an archive filter rejected by HTTP or ignored is reported as unsupported", async () => {
  const c = client(), scope = await c.scope();
  for (const response of [json({}, 422), json({items: [{id: "c1", is_archived: false}], total: 1})]) {
    c.pending.push(response);
    const {ok, error} = await c.request("list", {scope, archived: true});
    assert.equal(ok, false);
    assert.equal(error.code, "ARCHIVE_UNSUPPORTED");
  }
});

test("only an explicitly empty first archive page confirms an empty archive", async () => {
  const c = client(), scope = await c.scope();
  for (const [fixture, offset, expected] of [
    [{items: [], total: 0}, 0, true],
    [{items: [], has_more: false}, 0, true],
    [{items: []}, 0, false],
    [{items: [], has_more: false, total: 1}, 0, false],
    [{items: [], has_more: false}, 20, false]
  ]) {
    c.pending.push(json(fixture));
    const reply = await c.request("list", {scope, archived: true, offset});
    assert.equal(reply.ok, true);
    assert.equal(reply.data.archiveEmpty, expected);
  }
});

test("429 preserves Retry-After and never relays private error body", async () => {
  const c = client(), scope = await c.scope();
  c.pending.push(json({error: "private content"}, 429, {"Retry-After": "17"}));
  const reply = await c.request("detail", {scope, id: "c1"});
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, "RATE_LIMIT");
  assert.equal(reply.error.status, 429);
  assert.equal(reply.error.retryAfterMs, 17000);
  assert.doesNotMatch(JSON.stringify(reply), /private/);
});

test("project directory follows opaque cursors and returns only project IDs", async () => {
  const c = client(), scope = await c.scope();
  const cursor = "k+g=/#";
  c.pending.push(json({items: [{gizmo: {gizmo: {id: "g-p-one", name: "sensitive name"}}, conversations: []}], cursor}));
  const first = await c.request("projects", {scope, cursor: null, limit: 20});
  assert.equal(first.ok, true);
  assert.equal(first.data.cursor, cursor);
  assert.equal(first.data.items[0].id, "g-p-one");
  assert.equal(Object.keys(first.data.items[0]).length, 1);
  const firstUrl = c.calls.at(-1).url;
  assert.equal(firstUrl.pathname, "/backend-api/gizmos/snorlax/sidebar");
  assert.equal(firstUrl.searchParams.get("owned_only"), "false");
  assert.equal(firstUrl.searchParams.get("conversations_per_gizmo"), "0");
  assert.equal(firstUrl.searchParams.has("cursor"), false);
  c.pending.push(json({items: [], cursor: null}));
  const last = await c.request("projects", {scope, cursor});
  assert.equal(c.calls.at(-1).url.searchParams.get("cursor"), cursor);
  assert.equal(last.data.cursor, null);
});

test("project conversation listing requests only owned conversations and drops private fields", async () => {
  const c = client(), scope = await c.scope();
  c.pending.push(json({items: [{id: "c1", title: "private chat", update_time: 123, conversation_origin: "tpp"}], cursor: "next", total: 20}));
  const {ok, data} = await c.request("projectList", {scope, id: "g-p-test", cursor: "opaque", limit: 25});
  assert.equal(ok, true);
  assert.equal(data.items[0].id, "c1");
  assert.equal(data.items[0].conversation_origin, "tpp");
  assert.equal(data.cursor, "next");
  assert.equal(data.total, 20);
  assert.doesNotMatch(JSON.stringify(data), /private|title/);
  const u = c.calls.at(-1).url;
  assert.equal(u.pathname, "/backend-api/gizmos/g-p-test/conversations");
  assert.equal(u.searchParams.get("limit"), "25");
  assert.equal(u.searchParams.get("cursor"), "opaque");
  assert.equal(u.searchParams.get("owned_only"), "true");
});

test("unsupported project API, disappeared projects, shape changes and rate limits remain distinguishable", async () => {
  const c = client(), scope = await c.scope();
  for (const [operation, response, code] of [
    ["projects", json({}, 404), "PROJECTS_UNSUPPORTED"],
    ["projectList", json({}, 405), "PROJECTS_UNSUPPORTED"],
    ["projectList", json({}, 404), "NOT_FOUND"],
    ["projectList", json({}, 403), "FORBIDDEN"],
    ["projects", json({}, 429, {"Retry-After":"5"}), "RATE_LIMIT"],
    ["projects", json({items: [{gizmo: {title:"unexpected shape"}}], cursor:null}), "SCHEMA"],
    ["projects", json({items: [], cursor:"old"}), "SCHEMA"]
  ]) {
    c.pending.push(response);
    const result = await c.request(operation, {scope, id:"g-p-one", cursor:"old"});
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
    if (code === "RATE_LIMIT") assert.equal(result.error.retryAfterMs, 5000);
  }
});
