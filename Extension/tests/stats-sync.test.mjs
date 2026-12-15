import assert from "node:assert/strict";
import test from "node:test";
import { asMilliseconds, extractMessages, lastDays, summarize, csvExport } from "../stats.js";
import { runSlice, SyncError } from "../sync.js";

const stamp = Date.UTC(2026, 10, 22, 8);
const start = new Date(2026, 10, 22, 21);

function node(role, id, parent, create_time = stamp / 1000, metadata = {}, recipient = "all") {
  return { parent, message: { id, author: { role }, create_time, metadata, recipient, content: { parts: ["private synthetic text"] } } };
}

test("counts all retained user branches by message id, not replies or tool nodes", () => {
  const mapping = {
    root: node("system", "system", null),
    initial: node("user", "user-original", "root"),
    original: node("assistant", "assistant-1", "initial", stamp, { model_slug: "model-a" }),
    regenerated: node("assistant", "assistant-2", "initial", stamp, { model_slug: "model-b" }),
    edit: node("user", "user-edited", "root", stamp + 5000),
    tool: node("tool", "tool-output", "edit"),
    hiddenReply: node("assistant", "assistant-hidden", "tool", stamp, { model_slug: "other" }, "python"),
    reply: node("assistant", "assistant-3", "tool", stamp, { model_slug: "model-a" }),
    invalid: node("user", null, "reply"),
    synthetic: node("user", "user-synthetic", "reply", stamp, { is_user_system_message: true }),
    context: { parent: "root", message: { id: "custom-instructions", author: { role: "user" },
      content: { content_type: "user_editable_context" }, create_time: stamp } },
    duplicate: node("user", "user-edited", "root", stamp + 5000)
  };
  const rows = extractMessages({ id: "conversation", mapping, current_node: "reply" });
  assert.deepEqual(rows.map(row => row.id), ["user-original", "user-edited"]);
  assert.equal(rows[0].model, "Unknown");
  assert.equal(rows[0].modelConflict, true);
  assert.equal(rows[1].model, "model-a");
  assert.equal(rows[1].createdAt, stamp + 5000);
  assert.equal(rows[1].mode, "Unknown");
  assert.ok(!JSON.stringify(rows).includes("private synthetic text"));
});

test("requires explicit product evidence and actual model metadata; handles conflicting evidence", () => {
  const user = node("user", "msg", null, null, { model_slug: "user-selection" });
  const assistant = node("assistant", "reply", "user", stamp, { default_model_slug: "default-selection" });
  const detail = { id: "chat", mapping: { user, assistant } };
  assert.deepEqual(extractMessages(detail)[0], {
    id: "msg", conversationId: "chat", createdAt: null, mode: "Unknown", model: "Unknown",
    modeConflict: false, modelConflict: false
  });
  assert.equal(extractMessages(detail, { id: "chat", conversation_origin: "tpp" })[0].mode, "Work");
  assert.equal(extractMessages({ ...detail, conversation_origin: "flora" })[0].mode, "Work");
  const conflict = extractMessages({ ...detail, conversation_origin: "tpp" }, { id: "chat", chatgpt_mode: "Chat" })[0];
  assert.equal(conflict.mode, "Unknown");
  assert.equal(conflict.modeConflict, true);
});

test("uses local calendar boundaries, with undated messages counted only in lifetime", () => {
  const days = lastDays(30, start);
  const row = (id, day, hour = 12) => ({ id, conversationId: "conv", createdAt: day == null ? null :
    new Date(day[0],day[1],day[2],hour).getTime(), mode: "Chat", model: "model-a" });
  const records = [
    row("today", [2026, 10, 22], 0), row("yesterday", [2026, 10, 21], 23),
    row("week", [2026, 10, 16]), row("outside-week", [2026, 10, 15]),
    row("month", [2026, 9, 24]), row("outside-month", [2026, 9, 23]), row("absent", null)
  ];
  const summary = summarize(records, start);
  assert.equal(days[0], "2026-10-24");
  assert.deepEqual([summary.today, summary.yesterday, summary.last7, summary.last30, summary.all, summary.undated],
    [1, 1, 3, 5, 7, 1]);
  assert.equal(asMilliseconds(String(stamp / 1000)), stamp);
  assert.equal(asMilliseconds("2026-11-22T16:00:00+08:00"), stamp);
  for (const input of [null, undefined, "", false, 0, "0", "2026-11-22", "broken"]) assert.equal(asMilliseconds(input), null);
  const exported = csvExport([...records, { ...records[0], id: "=formula" }]);
  assert.ok(exported.includes('"\'=formula"'));
  assert.ok(exported.includes('"2026-11-22"'));
});

function memoryDb() {
  const messages = new Map();
  const conversations = new Map();
  let state = {};
  return {
    messages, conversations, getState: async () => structuredClone(state),
    setState: async (_, patch) => { state = { ...state, ...structuredClone(patch) }; },
    getConversation: async (_, id) => conversations.get(id) ?? null,
    async commitPage(scope, records, checks, patch) {
      for (const row of records) messages.set(row.id, row);
      for (const entry of checks) conversations.set(entry.id, entry);
      await this.setState(scope, patch);
    }
  };
}

test("paginates, backfills regular and archived history, and reruns without duplicate counts", async () => {
  const db = memoryDb();
  const scope = "a".repeat(64);
  const normal = Array.from({ length: 57 }, (_, i) => ({ id: "chat-" + i, update_time: stamp - i * 1000 }));
  const archived = [{ id: "archived", update_time: stamp, conversation_origin: "tpp" }];
  let calls = 0;
  let now = stamp + 100;
  const request = async (type, args) => {
    if (type === "projects") return { items: [], cursor: null };
    if (type === "list") {
      const list = args.archived ? archived : normal;
      return { items: list.slice(args.offset, args.offset + args.limit),
        hasMore: args.offset + args.limit < list.length, total: list.length, archiveConfirmed: args.archived };
    }
    calls++;
    const mid = args.id === "archived" ? "shared" : args.id === "chat-0" ? "shared" : "msg-" + args.id;
    return { id: args.id, mapping: { node: node("user", mid, null, stamp - 8 * 86400000) } };
  };
  const inputs = { db, request, scope, now: () => now };
  const first = await runSlice(inputs);
  assert.equal(first.complete, true);
  assert.deepEqual(first.coverage, { normal: true, archived: "included", projects: "included" });
  assert.equal(db.messages.size, 57);
  assert.equal(calls, 58);
  assert.equal((await db.getState()).lastFullAt, now);
  assert.equal((await db.getState()).checkpoint, null);
  now += 5 * 60_000;
  assert.equal((await runSlice(inputs)).complete, true);
  assert.equal(db.messages.size, 57);
  assert.equal(calls, 58);
  assert.equal(db.messages.get("shared").createdAt, stamp - 8 * 86400000);
});

test("incremental sync verifies an empty archive without clearing previous history gaps", async () => {
  const db = memoryDb(), scope = "a".repeat(64);
  await db.setState(scope, {lastFullAt: stamp - 10_000, watermark: stamp - 10_000, lastMissing: 1,
    lastCoverage: {normal: true, archived: "unverified", projects: "included"}});
  const request = async (type, args) => {
    if (type === "projects") return {items: [], cursor: null};
    assert.equal(type, "list");
    return {items: [], hasMore: false, total: 0, archiveEmpty: args.archived};
  };
  const inputs = {db, scope, request, now: () => stamp};
  assert.equal((await runSlice(inputs)).coverage.archived, "empty");
  assert.equal((await db.getState()).lastMissing, 1);
  assert.equal((await runSlice({...inputs, force: true})).coverage.archived, "empty");
  assert.equal((await db.getState()).lastMissing, 0);
});

test("resumes after an interrupted page, including undated and missing conversations", async () => {
  const db = memoryDb();
  const scope = "b".repeat(64);
  const items = ["undated", "deleted", "newer"].map(id => ({ id, update_time: null }));
  let now = stamp;
  let shouldFail = true;
  const attempts = [];
  const request = async (type, args) => {
    if (type === "projects") return { items: [], cursor: null };
    if (type === "list") {
      if (args.archived) throw new SyncError("Archived filter unavailable", "ARCHIVE_UNSUPPORTED");
      return { items, hasMore: false, total: 3 };
    }
    attempts.push(args.id);
    now += 1;
    if (args.id === "deleted") throw new SyncError("Missing", "NOT_FOUND");
    if (args.id === "newer" && shouldFail) throw new SyncError("server requested a wait", "RATE_LIMIT", 120_000);
    return { id: args.id, mapping: { node: node("user", args.id + "-message", null, null) } };
  };
  const inputs = { db, request, scope, now: () => now };
  await assert.rejects(runSlice(inputs), error => error.code === "RATE_LIMIT");
  assert.equal((await db.getState()).checkpoint.pageDone.length, 2);
  assert.equal((await db.getState()).lastSuccessAt, undefined);
  shouldFail = false;
  const result = await runSlice(inputs);
  assert.deepEqual(attempts, ["undated", "deleted", "newer", "newer"]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.coverage, { normal: true, archived: "unsupported", projects: "included" });
  assert.equal(result.missing, 1);
  assert.equal(db.messages.size, 2);
  assert.ok(Array.from(db.messages.values()).every(row => row.createdAt === null));
});

test("a missing conversation in overlapping pages is counted once per scan and retried after its cooldown", async () => {
  const db = memoryDb();
  const scope = "c".repeat(64);
  const regular = Array.from({ length: 27 }, (_, i) => ({ id: "overlap-" + i, update_time: stamp - i * 1000 }));
  let checks = 0;
  let now = stamp + 1000;
  const request = async (type, args) => {
    if (type === "projects") return { items: [], cursor: null };
    if (type === "list") {
      const items = args.archived ? [] : regular.slice(args.offset, args.offset + args.limit);
      return { items, total: args.archived ? 0 : regular.length, hasMore: !args.archived && args.offset === 0 };
    }
    if (args.id === "overlap-21") {
      checks++;
      throw new SyncError("Conversation missing", "NOT_FOUND");
    }
    return { id: args.id, mapping: {} };
  };
  const inputs = {db, scope, request, now: () => now};
  const first = await runSlice(inputs);
  assert.equal(checks, 1);
  assert.equal(first.missing, 1);
  now += 60_000;
  const second = await runSlice(inputs);
  assert.equal(checks, 1, "a known 404 should not be retried during its six-hour cooldown");
  assert.equal(second.missing, 1);
  now += 6 * 60 * 60_000;
  const third = await runSlice(inputs);
  assert.equal(checks, 2, "an expired 404 should be checked again");
  assert.equal(third.missing, 1);
});

test("project catalogue and conversation cursors backfill project-only history once", async () => {
  const db = memoryDb();
  const scope = "d".repeat(64);
  let now = stamp + 1000;
  let interruption = true;
  const calls = [];
  const entry = id => ({id, update_time: stamp});
  const request = async (type, args) => {
    if (type === "list") return { items: args.archived ? [] : [entry("shared")], total: 1, hasMore: false };
    if (type === "projects") {
      calls.push(["catalog", args.cursor]);
      return args.cursor === null ? { items: [{id:"project-a"}], cursor:"catalog-next" } :
        { items: [{id:"project-b"}], cursor:null };
    }
    if (type === "projectList") {
      calls.push([args.id, args.cursor]);
      if (args.id === "project-b") throw new SyncError("Project not found", "NOT_FOUND");
      if (args.cursor === null) return { items: [entry("shared"), entry("project-only")], cursor:"next-thread" };
      if (interruption) throw new SyncError("Network dropped", "NETWORK");
      return { items: [entry("later-page")], cursor:null };
    }
    calls.push(["detail", args.id]);
    return { id: args.id, mapping: {node:node("user", "message-" + args.id, null)} };
  };
  const inputs = {db, scope, request, now: () => now};
  await assert.rejects(runSlice(inputs), error => error.code === "NETWORK");
  assert.equal((await db.getState()).checkpoint.project.conversationsCursor, "next-thread");
  assert.equal((await db.getState()).lastSuccessAt, undefined);
  assert.equal(db.messages.size, 2);
  interruption = false;
  now += 300;
  const result = await runSlice(inputs);
  assert.equal(result.complete, true);
  assert.equal(result.coverage.projects, "partial");
  assert.equal(db.messages.size, 3);
  assert.equal(calls.filter(pair => pair.join("/") === "detail/shared").length, 1);
  assert.equal(calls.filter(pair => pair.join("/") === "detail/project-only").length, 1);
});

test("the project pass resumes the exact paused global page without losing earlier counts", async () => {
  const db = memoryDb();
  const scope = "e".repeat(64);
  await db.setState(scope, {
    checkpoint: {kind:"full",since:null,startedAt:stamp,archived:false,offset:20,processed:25,total:26,
      missing:1,priorMissing:0,pageDone:[]}
  });
  const hits = [];
  let blocked = true;
  const request = async (type, args) => {
    hits.push([type, args.id ?? args.offset ?? null]);
    if (type === "projects") return {items:[{id:"project-a"}],cursor:null};
    if (type === "projectList") {
      if (blocked) throw new SyncError("Wait", "RATE_LIMIT");
      return {items:[{id:"project-thread",update_time:stamp}],cursor:null};
    }
    if (type === "list") return {items:[],hasMore:false,total:25};
    return {id:args.id,mapping:{node:node("user","message-project",null)}};
  };
  const inputs = {db, scope, request, now:() => stamp + 100};
  await assert.rejects(runSlice(inputs), error => error.code === "RATE_LIMIT");
  assert.equal((await db.getState()).checkpoint.resumeGlobal.offset, 20);
  blocked = false;
  const result = await runSlice(inputs);
  assert.equal(result.complete, true);
  assert.equal(result.coverage.projects, "included");
  assert.equal(result.missing, 1);
  assert.deepEqual(hits, [["projects",null],["projectList","project-a"],["projectList","project-a"],
    ["detail","project-thread"],["list",20],["list",0]]);
});

test("slow list pages can resume past a cached prefix in both global and project history", async () => {
  for (const slowSource of ["list", "projectList"]) {
    const db = memoryDb();
    const scope = "f".repeat(64);
    const items = ["a", "b", "c"].map(id => ({id, update_time: stamp}));
    const fetched = [];
    let clock = stamp;
    const request = async (type, args) => {
      if (type === "projects") return {items: slowSource === "projectList" ? [{id:"project"}] : [], cursor:null};
      if (type === "list" && (slowSource !== "list" || args.archived)) return {items:[],hasMore:false};
      if (type === slowSource) {
        clock += 25_000;
        return type === "list" ? {items,hasMore:false} : {items,cursor:null};
      }
      assert.equal(type, "detail");
      fetched.push(args.id);
      return {id:args.id,mapping:{q:node("user","msg-" + args.id,null)}};
    };
    let result;
    for (let slices = 0; slices < 8 && !result?.complete; slices++) {
      result = await runSlice({db, scope, request, now: () => clock, sliceMs:24_000});
    }
    assert.equal(result.complete, true, slowSource + " never finished");
    assert.deepEqual(fetched, ["a", "b", "c"]);
    assert.equal(db.messages.size, 3);
  }
});

test("recent history resumes after a 429 without changing the deep project checkpoint or coverage", async () => {
  const db = memoryDb(), scope = "1".repeat(64);
  const deep = {kind:"full", offset:382, project:{queue:["project"],catalogDone:true}, pageDone:[]};
  const initial = {checkpoint:deep, lastCoverage:{normal:false,archived:"unverified",projects:"partial"},
    watermark:stamp-5*86400000,lastFullAt:stamp-8*86400000,lastRecentAt:stamp-60000,lastMissing:2};
  await db.setState(scope, initial);
  const items = [{id:"one",update_time:stamp},{id:"two",update_time:stamp-30000},{id:"old",update_time:stamp-4*86400000}];
  let interrupted = true;
  let clock = stamp;
  const calls = [];
  const request = async (type,args) => {
    if (type === "list") { assert.equal(args.archived,false); return {items,hasMore:false,total:3}; }
    assert.equal(type,"detail");
    calls.push(args.id);
    if (args.id === "two" && interrupted) throw new SyncError("wait","RATE_LIMIT",5000);
    return {id:args.id,mapping:{q:node("user","message-" + args.id,null)}};
  };
  const input = {recent:true,db,scope,request,now:()=>clock};
  await assert.rejects(runSlice(input), error=>error.code==="RATE_LIMIT");
  const paused = await db.getState();
  assert.deepEqual(paused.checkpoint,deep);
  assert.deepEqual(paused.lastCoverage,initial.lastCoverage);
  assert.equal(paused.recentCheckpoint.since,initial.lastRecentAt-48*3600000);
  assert.deepEqual(paused.recentCheckpoint.pageDone.map(item=>item.id),["one"]);
  assert.equal(paused.lastSuccessAt,undefined);
  interrupted = false;
  clock += 10000;
  assert.equal((await runSlice(input)).complete,true);
  const final = await db.getState();
  assert.equal(final.recentCheckpoint,null);
  assert.equal(final.lastRecentAt,stamp);
  assert.equal(final.lastSuccessAt,clock);
  for (const key of ["checkpoint","lastCoverage","watermark","lastFullAt","lastMissing"]) {
    assert.deepEqual(final[key],initial[key]);
  }
  assert.deepEqual(calls,["one","two","two"]);
  assert.equal(db.messages.size,2);
});

test("multi-page recent history skips projects and archives and reuses rows in the next deep scan", async () => {
  const db = memoryDb(), scope = "2".repeat(64);
  const chats = Array.from({length:31},(_,i)=>({id:"recent-" + i,update_time:stamp-i*1000}));
  let isRecent = true;
  const offsets = [], details = [];
  const request = async (type,args) => {
    if (type === "list") {
      if (isRecent) {assert.equal(args.archived,false); offsets.push(args.offset);}
      const rows = args.archived ? [] : chats;
      return {items:rows.slice(args.offset,args.offset+args.limit),total:rows.length,hasMore:rows.length>args.offset+args.limit};
    }
    if (!isRecent && type === "projects") return {items:[],cursor:null};
    assert.equal(type,"detail");
    details.push(args.id);
    return {id:args.id,mapping:{q:node("user","message-"+args.id,null)}};
  };
  const input = {db,scope,request,now:()=>stamp};
  assert.equal((await runSlice({...input,recent:true})).complete,true);
  assert.deepEqual(offsets,[0,20]);
  const first = await db.getState();
  assert.equal(first.lastFullAt,undefined);
  assert.equal(first.watermark,undefined);
  assert.equal(first.lastCoverage,undefined);
  isRecent = false;
  assert.equal((await runSlice(input)).complete,true);
  assert.equal(details.length,31);
  assert.equal(db.messages.size,31);
});

test("a slow recent page drains once across a 429 and picks up mid-scan edits on the next pass", async () => {
  const db = memoryDb();
  const scope = "3".repeat(64);
  let clock = stamp;
  let hotUpdated = stamp;
  let lists = 0;
  let rateLimit = true;
  const details = [];
  const request = async (type, args) => {
    if (type === "list") {
      lists++;
      clock += 17_000;
      return { items: [{ id: "hot", update_time: hotUpdated }, { id: "second", update_time: stamp }],
        hasMore: false, total: 2 };
    }
    assert.equal(type, "detail");
    details.push(args.id);
    clock += 9000;
    if (args.id === "second" && rateLimit) throw new SyncError("Wait", "RATE_LIMIT", 60_000);
    const id = args.id === "hot" ? "hot-" + hotUpdated : "second-msg";
    return { id: args.id, mapping: { n: node("user", id, null) } };
  };
  const inputs = { db, scope, request, recent: true, now: () => clock, sliceMs: 24_000 };
  assert.equal((await runSlice(inputs)).complete, false);
  hotUpdated = clock;
  await assert.rejects(runSlice(inputs), error => error.code === "RATE_LIMIT");
  assert.deepEqual(details, ["hot", "second"]);
  rateLimit = false;
  clock += 60_000;
  assert.equal((await runSlice(inputs)).complete, true);
  assert.equal(lists, 1);
  assert.deepEqual(details, ["hot", "second", "second"]);
  assert.equal((await db.getState()).recentCheckpoint, null);
  assert.equal((await db.getState()).lastRecentAt, stamp);

  assert.equal((await runSlice({ ...inputs, sliceMs: 90_000 })).complete, true);
  assert.equal(lists, 2);
  assert.deepEqual(details, ["hot", "second", "second", "hot"]);
  assert.equal(db.messages.size, 3);
});

test("a 429 on the first recent detail preserves its listing and safe mode evidence for retry", async () => {
  const db = memoryDb();
  const scope = "4".repeat(64);
  let blocked = true;
  let lists = 0;
  const request = async (type, args) => {
    if (type === "list") {
      lists++;
      return { items: [{ id: "chat", update_time: stamp, metadata: { conversation_mode: "work" } }], hasMore: false };
    }
    assert.equal(type, "detail");
    if (blocked) throw new SyncError("Wait", "RATE_LIMIT");
    return { id: args.id, mapping: { n: node("user", "message", null) } };
  };
  const inputs = { db, scope, request, recent: true, now: () => stamp };
  await assert.rejects(runSlice(inputs), error => error.code === "RATE_LIMIT");
  blocked = false;
  assert.equal((await runSlice(inputs)).complete, true);
  assert.equal(lists, 1);
  assert.equal(db.messages.get("message").mode, "Work");
});

test("a recent page paused for minutes catches up once before reporting completion", async () => {
  const db = memoryDb(), scope = "5".repeat(64);
  let clock = stamp;
  let paused = true;
  const lists = [], details = [];
  const request = async (type, args) => {
    if (type === "list") {
      lists.push(args.offset);
      const items = [{ id: "already-read", update_time: stamp }, { id: "waiting", update_time: stamp }];
      if (!paused) items.unshift({ id: "new-during-pause", update_time: clock });
      return { items, hasMore: false };
    }
    assert.equal(type, "detail");
    details.push(args.id);
    if (paused && args.id === "waiting") throw new SyncError("Wait", "RATE_LIMIT");
    return { id: args.id, mapping: { n: node("user", "msg-" + args.id, null) } };
  };
  const input = { db, scope, request, recent: true, now: () => clock };
  await assert.rejects(runSlice(input), error => error.code === "RATE_LIMIT");
  clock += 5 * 60_000;
  paused = false;
  assert.equal((await runSlice(input)).complete, true);
  assert.deepEqual(lists, [0, 0]);
  assert.deepEqual(details, ["already-read", "waiting", "waiting", "new-during-pause"]);
  assert.equal(db.messages.size, 3);
  assert.equal((await db.getState()).lastRecentCompletedAt, clock);
});

for (const source of ["normal", "archived", "project"]) {
  test(`${source} history retains the current list page across a detail 429`, async () => {
    const db = memoryDb(), scope = "5".repeat(64);
    const items = ["saved", "limited", "last"].map(id => ({ id, update_time: stamp }));
    const listingCalls = [], detailCalls = [];
    let blocked = true;
    let clock = stamp + 1000;
    const request = async (type, args) => {
      if (type === "projects") return { items: source === "project" ? [{ id: "project-a" }] : [], cursor: null };
      if (type === "list") {
        const selected = (source === "normal" && !args.archived) || (source === "archived" && args.archived);
        if (!selected) return { items: [], hasMore: false, total: 0 };
        listingCalls.push([args.archived, args.offset]);
        return { items, hasMore: false, total: items.length, archiveConfirmed: args.archived };
      }
      if (type === "projectList") {
        listingCalls.push([args.id, args.cursor]);
        return args.cursor === null ? { items, cursor: "project-tail", total: items.length } :
          { items: [], cursor: null, total: items.length };
      }
      assert.equal(type, "detail");
      detailCalls.push(args.id);
      if (args.id === "limited" && blocked) throw new SyncError("Retry later", "RATE_LIMIT", 120_000);
      return { id: args.id, mapping: { q: node("user", "message-" + args.id, null) } };
    };
    const input = { db, scope, request, now: () => clock };
    await assert.rejects(runSlice(input), error => error.code === "RATE_LIMIT");
    const paused = (await db.getState()).checkpoint;
    assert.deepEqual(paused.pageDone.map(row => row.id), ["saved"]);
    assert.deepEqual(paused.pendingPage.items.map(row => row.id), items.map(row => row.id));
    if (source === "project") assert.equal(paused.pendingPage.cursor, "project-tail");
    if (source === "archived") assert.equal(paused.pendingPage.archiveConfirmed, true);
    blocked = false;
    clock += 120_000;
    const result = await runSlice(input);
    assert.equal(result.complete, true);
    assert.deepEqual(detailCalls, ["saved", "limited", "limited", "last"]);
    assert.deepEqual(listingCalls, source === "project" ? [["project-a", null], ["project-a", "project-tail"]] :
      [[source === "archived", 0]]);
    assert.equal(db.messages.size, 3);
    if (source === "archived") assert.equal(result.coverage.archived, "included");
    if (source === "project") assert.equal(result.coverage.projects, "included");
  });
}

for (const source of ["normal", "project"]) {
  test(`repeated force resumes an interrupted ${source} rescan without resetting its start or page`, async () => {
    const db = memoryDb(), scope = "6".repeat(64);
    const items = ["saved", "second", "third"].map(id => ({ id, update_time: stamp }));
    let clock = stamp + 1000;
    let phase = 0;
    let listings = 0;
    let catalogues = 0;
    const details = [];
    const request = async (type, args) => {
      if (type === "projects") {
        catalogues++;
        return { items: source === "project" ? [{ id: "project-a" }] : [], cursor: null };
      }
      if (type === "list") {
        if (source === "normal" && !args.archived) {
          listings++;
          return { items, hasMore: false, total: items.length };
        }
        return { items: [], hasMore: false, total: 0 };
      }
      if (type === "projectList") {
        listings++;
        return { items, cursor: null, total: items.length };
      }
      assert.equal(type, "detail");
      details.push(args.id);
      if ((phase === 0 && args.id === "second") || (phase === 1 && args.id === "third")) {
        throw new SyncError("Retry later", "RATE_LIMIT", 120_000);
      }
      return { id: args.id, mapping: { q: node("user", "message-" + args.id, null) } };
    };
    const input = { db, scope, request, force: true, now: () => clock };
    await assert.rejects(runSlice(input), error => error.code === "RATE_LIMIT");
    const original = (await db.getState()).checkpoint;
    assert.equal(original.kind, "rescan");
    assert.deepEqual(original.pageDone.map(row => row.id), ["saved"]);
    phase = 1;
    clock += 120_000;
    await assert.rejects(runSlice(input), error => error.code === "RATE_LIMIT");
    const resumed = (await db.getState()).checkpoint;
    assert.equal(resumed.startedAt, original.startedAt);
    assert.deepEqual(resumed.pageDone.map(row => row.id), ["saved", "second"]);
    assert.deepEqual(resumed.pendingPage, original.pendingPage);
    phase = 2;
    clock += 120_000;
    assert.equal((await runSlice(input)).complete, true);
    assert.equal(listings, 1);
    assert.equal(catalogues, 1);
    assert.deepEqual(details, ["saved", "second", "second", "third", "third"]);
    assert.equal((await db.getState()).watermark, original.startedAt);
    assert.equal(db.messages.size, 3);
  });
}

test("missing undated details remain reported and do not repeat within the six-hour cooldown", async () => {
  const db = memoryDb(), scope = "7".repeat(64);
  let clock = stamp;
  let missingCalls = 0;
  const request = async (type, args) => {
    if (type === "projects") return { items: [], cursor: null };
    if (type === "list") return { items: args.archived ? [] : [{ id: "missing-undated", update_time: null }], hasMore: false };
    assert.equal(type, "detail");
    missingCalls++;
    throw new SyncError("Unavailable", "NOT_FOUND");
  };
  const input = { db, scope, request, now: () => clock };
  assert.equal((await runSlice(input)).missing, 1);
  clock += 60_000;
  const recent = await runSlice({ ...input, recent: true });
  assert.equal(recent.complete, true);
  assert.equal(recent.missing, 1);
  assert.equal(missingCalls, 1);
  const nextScan = await runSlice(input);
  assert.equal(nextScan.complete, true);
  assert.equal(nextScan.missing, 1);
  assert.equal(missingCalls, 1);
  clock += 6 * 60 * 60_000;
  assert.equal((await runSlice(input)).missing, 1);
  assert.equal(missingCalls, 2);
});
