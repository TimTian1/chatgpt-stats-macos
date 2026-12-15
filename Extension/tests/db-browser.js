import { commitPage, getConversation, getDashboard, getState, listScopes, setState } from "../db.js";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export async function checkDatabase() {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const msg = { id: "m1", conversationId: "c1", createdAt: 1670000000000, mode: "Unknown", model: "Unknown" };
  const conversation = { id: "c1", updatedAt: 1670000000000, checkedAt: 1680000000000 };
  check(Object.keys(await getState(a)).length === 0, "Empty scope has unexpected progress");
  const checkpoint = { kind: "full", archived: false, since: null, startedAt: 1680000000000, offset: 25,
    processed: 5, total: 33, missing: 1, pageDone: [{ id: "c1", updatedAt: conversation.updatedAt, missing: false }],
    missingIds: ["missing-chat"], pendingPage: { items: [{id: "c1", update_time: conversation.updatedAt,
      title: "SENSITIVE", metadata: { conversation_mode: "Chat", secret: "SENSITIVE" }}],
      hasMore: true, total: 33, cursor: "test-cursor", archiveConfirmed: true } };

  await Promise.all([
    commitPage(a, [msg, { ...msg, mode: "Chat", model: "model-a", content: "SENSITIVE" }], [conversation],
      { checkpoint: { ...checkpoint, secret: "SENSITIVE" }, authorization: "SENSITIVE" }),
    commitPage(a, [{ ...msg, conversationId: "branched" }], [], { lastSuccessAt: 1670000000000 }),
    commitPage(b, [{ ...msg, mode: "Work", model: "model-z" }], [], {})
  ]);

  const dashboard = await getDashboard(a);
  check(dashboard.messages.length === 1, "Duplicate message counted");
  check(dashboard.messages[0].mode === "Chat" && dashboard.messages[0].model === "model-a", "Known metadata was lost");
  check(dashboard.messages[0].conversationId === "c1", "Canonical conversation changed");
  check(dashboard.state.checkpoint.pageDone[0].id === "c1" && dashboard.state.lastSuccessAt === 1670000000000,
    "Independent state patches did not merge");
  const page = dashboard.state.checkpoint.pendingPage;
  check(page.items[0].update_time === new Date(conversation.updatedAt).toISOString() &&
    page.items[0].metadata.conversation_mode === "Chat" && page.cursor === "test-cursor" &&
    page.archiveConfirmed && dashboard.state.checkpoint.missingIds[0] === "missing-chat",
    "Persisted page lost its paging or counting metadata");
  check(!JSON.stringify(dashboard).includes("SENSITIVE"), "Private data leaked into snapshot");
  check(Object.keys(dashboard.messages[0]).length === 5, "Internal metadata exported");
  check((await getConversation(a, "c1")).checkedAt === conversation.checkedAt, "Conversation timestamp missing");
  check((await getConversation(b, "c1")) === null, "Conversation metadata crossed scope");
  check((await getDashboard(b)).messages[0].mode === "Work", "Message metadata crossed scope");
  check((await listScopes()).length === 2, "Scope inventory mismatch");

  await commitPage(a, [{ ...msg, modeConflict: true, model: "model-b" }], [{ ...conversation, missing: true }], {});
  await commitPage(a, [{ ...msg, mode: "Chat", model: "model-a" }], [], {});
  const conflict = (await getDashboard(a)).messages[0];
  check(conflict.mode === "Unknown" && conflict.model === "Unknown", "Conflicting observations became known");
  check((await getConversation(a, "c1")).missing === true, "Missing flag dropped");
  let rejected = false;
  try {
    await commitPage(a, [{ ...msg, id: "m2" }, { ...msg, id: "" }], [{ id: "c2" }], { checkpoint: null });
  } catch { rejected = true; }
  check(rejected && !(await getConversation(a, "c2")), "Invalid batch partially wrote conversations");
  const retained = await getDashboard(a);
  check(retained.messages.length === 1 && retained.state.checkpoint.offset === 25, "Invalid batch partially committed");

  // A checkpoint saved by 1.2.4 still loads, and a new recheck keeps its completion fields.
  await setState(a, { recentCheckpoint: {kind: "incremental", recheck: true, recentPage: {
    items: [], hasMore: false }}, lastRecentCompletedAt: conversation.checkedAt, lastRecentMissing: 1,
    checkpoint: null, lastCoverage: { normal: true, archived: "included" } });
  const complete = await getState(a);
  check(complete.checkpoint === null, "Completed checkpoint retained");
  check(complete.recentCheckpoint.recheck && complete.recentCheckpoint.recentPage.items.length === 0 &&
    complete.lastRecentCompletedAt === conversation.checkedAt && complete.lastRecentMissing === 1,
    "Recent checkpoint or completion metadata was dropped");
  try { await getDashboard("invalid"); } catch { return; }
  throw new Error("Invalid scope accepted");
}
