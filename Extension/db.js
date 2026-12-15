import { asMilliseconds, MODE_FIELDS, UNKNOWN, validId } from "./stats.js";

const DATABASE = "chatgpt-message-stats";
const CACHE_TABLES = ["messages", "conversations", "states"];
let connection;

function openDatabase() {
  if (!connection) {
    connection = new Promise((resolve, reject) => {
      const pending = indexedDB.open(DATABASE, 1);
      pending.onupgradeneeded = () => {
        const db = pending.result;
        const messages = db.createObjectStore("messages", { keyPath: ["scope", "id"] });
        messages.createIndex("scope", "scope");
        db.createObjectStore("conversations", { keyPath: ["scope", "id"] });
        db.createObjectStore("states", { keyPath: "scope" });
      };
      pending.onerror = () => {
        connection = undefined;
        reject(pending.error);
      };
      pending.onsuccess = () => {
        const db = pending.result;
        db.onversionchange = () => {
          connection = undefined;
          db.close();
        };
        db.onclose = () => { connection = undefined; };
        resolve(db);
      };
    });
  }
  return connection;
}

function read(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Only IndexedDB requests are awaited inside the transaction. Waiting for network or
// timer promises there would allow the browser to commit before all writes are queued.
async function transaction(tables, mode, operation) {
  const db = await openDatabase();
  const tx = db.transaction(tables, mode);
  const complete = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
  });
  try {
    const [result] = await Promise.all([operation(tx), complete]);
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* A failed request may already have aborted the transaction. */ }
    throw error;
  }
}

function validateScope(scope) {
  if (typeof scope !== "string" || !/^[a-f0-9]{64}$/.test(scope)) throw new TypeError("Invalid workspace scope");
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? value : null;
}

function messageFields(record) {
  if (!validId(record?.id) || !validId(record.conversationId)) throw new TypeError("Invalid message identifier");
  const mode = ["Chat", "Work"].includes(record.mode) ? record.mode : UNKNOWN;
  const model = typeof record.model === "string" && /^[a-z0-9][a-z0-9_.:-]{0,79}$/i.test(record.model)
    ? record.model : UNKNOWN;
  return {
    id: record.id, conversationId: record.conversationId, createdAt: timestamp(record.createdAt),
    mode: record.modeConflict ? UNKNOWN : mode, model: record.modelConflict ? UNKNOWN : model,
    modeConflict: record.modeConflict === true, modelConflict: record.modelConflict === true
  };
}

function mergeMessage(previous, incoming) {
  if (!previous) return incoming;
  const merged = { ...incoming, conversationId: previous.conversationId, createdAt: previous.createdAt ?? incoming.createdAt };
  for (const field of ["mode", "model"]) {
    const oldValue = previous[field];
    const newValue = incoming[field];
    const conflictField = field + "Conflict";
    const conflict = previous[conflictField] || incoming[conflictField] ||
      (oldValue !== UNKNOWN && newValue !== UNKNOWN && oldValue !== newValue);
    merged[conflictField] = Boolean(conflict);
    merged[field] = conflict ? UNKNOWN : oldValue === UNKNOWN ? newValue : oldValue;
  }
  return merged;
}

function conversationFields(item) {
  if (!validId(item?.id)) throw new TypeError("Invalid conversation identifier");
  return {
    id: item.id, updatedAt: timestamp(item.updatedAt), checkedAt: timestamp(item.checkedAt),
    missing: item.missing === true
  };
}

function publicMessage(row) {
  const { id, conversationId, createdAt, mode, model } = row;
  return { id, conversationId, createdAt, mode, model };
}

function modeFields(source) {
  const result = {};
  for (const field of MODE_FIELDS) {
    const value = source?.[field];
    if (typeof value === "string" && /^(chat|work)$/i.test(value)) result[field] = value;
  }
  if (["tpp", "flora"].includes(source?.conversation_origin)) result.conversation_origin = source.conversation_origin;
  return result;
}

function pendingPageFields(page) {
  if (!Array.isArray(page?.items) || page.items.length > 25 || typeof page.hasMore !== "boolean" ||
      (page.hasMore && page.items.length === 0 && page.cursor == null)) throw new TypeError("Invalid list page");
  const items = page.items.map(item => {
    if (!validId(item?.id)) throw new TypeError("Invalid conversation identifier");
    const ms = asMilliseconds(item.update_time) ?? asMilliseconds(item.create_time);
    return { id: item.id, update_time: ms === null ? null : new Date(ms).toISOString(),
      ...modeFields(item), metadata: modeFields(item.metadata) };
  });
  return { items, hasMore: page.hasMore, total: timestamp(page.total),
    ...(Object.hasOwn(page, "cursor") ? { cursor: page.cursor === null ? null : savedCursor(page.cursor) } : {}),
    archiveConfirmed: page.archiveConfirmed === true, archiveEmpty: page.archiveEmpty === true };
}

function savedCursor(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) {
    throw new TypeError("Invalid project cursor");
  }
  return value;
}

function checkpointFields(progress, location = "main") {
  if (progress === null) return null;
  if (!["full", "incremental", "rescan"].includes(progress?.kind)) throw new TypeError("Invalid scan kind");
  const checkpoint = { kind: progress.kind, archived: progress.archived === true };
  if (progress.recheck === true) checkpoint.recheck = true;
  for (const key of ["since", "startedAt", "offset", "processed", "total", "missing", "priorMissing"]) {
    if (Object.hasOwn(progress, key)) checkpoint[key] = Number.isSafeInteger(progress[key]) ? progress[key] : null;
  }
  if (progress.pageDone !== undefined) {
    checkpoint.pageDone = progress.pageDone.map(item => {
      if (!validId(item?.id)) throw new TypeError("Invalid checkpoint identifier");
      return { id: item.id, updatedAt: timestamp(item.updatedAt), missing: item.missing === true };
    });
  }
  if (progress.missingIds !== undefined) {
    if (!Array.isArray(progress.missingIds) || progress.missingIds.some(id => !validId(id))) {
      throw new TypeError("Invalid missing conversation list");
    }
    checkpoint.missingIds = [...new Set(progress.missingIds)];
  }
  if (progress.project !== undefined) {
    if (location !== "main") throw new TypeError("Unexpected nested project scan");
    const project = progress.project;
    const cursor = value => value === null ? null : savedCursor(value);
    if (!Array.isArray(project.queue) || project.queue.length > 20 || project.queue.some(id => !validId(id))) {
      throw new TypeError("Invalid project checkpoint");
    }
    checkpoint.project = {
      catalogCursor: cursor(project.catalogCursor),
      conversationsCursor: cursor(project.conversationsCursor),
      catalogDone: project.catalogDone === true,
      incomplete: project.incomplete === true,
      queue: project.queue.slice()
    };
  }
  if (progress.resumeGlobal !== undefined) {
    if (location !== "main" || !checkpoint.project || progress.resumeGlobal?.archived || !progress.resumeGlobal) {
      throw new TypeError("Invalid suspended global checkpoint");
    }
    checkpoint.resumeGlobal = checkpointFields(progress.resumeGlobal, "suspended");
  }
  if (progress.recentPage !== undefined) {
    if (location !== "recent") throw new TypeError("Unexpected recent list page");
    checkpoint.recentPage = pendingPageFields(progress.recentPage);
  }
  if (progress.pendingPage !== undefined) checkpoint.pendingPage = pendingPageFields(progress.pendingPage);
  return checkpoint;
}

function stateFields(patch) {
  const result = {};
  for (const key of ["watermark", "lastSuccessAt", "lastRecentAt", "lastRecentCompletedAt", "lastRecentMissing", "lastFullAt", "lastMissing"]) {
    if (patch[key] !== undefined) result[key] = timestamp(patch[key]);
  }
  if (patch.checkpoint !== undefined) result.checkpoint = checkpointFields(patch.checkpoint);
  if (patch.recentCheckpoint !== undefined) result.recentCheckpoint = checkpointFields(patch.recentCheckpoint, "recent");
  if (patch.lastCoverage !== undefined) {
    const { normal, archived, projects } = patch.lastCoverage;
    result.lastCoverage = {
      normal: normal === true,
      archived: ["included", "empty", "unsupported"].includes(archived) ? archived : "unverified",
      ...(["included", "partial", "unsupported", "unverified"].includes(projects) ? { projects } : {})
    };
  }
  return result;
}

async function updateState(store, scope, patch) {
  const row = await read(store.get(scope));
  if (row && Object.keys(patch).length === 0) return row.value;
  const next = { ...row?.value, ...patch };
  await read(store.put({ scope, value: next }));
  return next;
}

export async function getState(scope) {
  validateScope(scope);
  const row = await transaction("states", "readonly", tx => read(tx.objectStore("states").get(scope)));
  return row?.value ?? {};
}

export async function setState(scope, patch) {
  validateScope(scope);
  const projected = stateFields(patch);
  return transaction("states", "readwrite", tx => updateState(tx.objectStore("states"), scope, projected));
}

export async function listScopes() {
  return transaction("states", "readonly", tx => read(tx.objectStore("states").getAllKeys()));
}

export async function getConversation(scope, id) {
  validateScope(scope);
  if (!validId(id)) throw new TypeError("Invalid conversation identifier");
  const row = await transaction("conversations", "readonly", tx => read(tx.objectStore("conversations").get([scope, id])));
  return row ? conversationFields(row) : null;
}

export async function commitPage(scope, records, conversations, statePatch = {}) {
  validateScope(scope);
  const batch = new Map();
  for (const raw of records) {
    const row = messageFields(raw);
    batch.set(row.id, mergeMessage(batch.get(row.id), row));
  }
  const checked = conversations.map(conversationFields);
  const projected = stateFields(statePatch);
  await transaction(CACHE_TABLES, "readwrite", async tx => {
    const messages = tx.objectStore("messages");
    const upserts = Array.from(batch.values(), async row => {
      const previous = await read(messages.get([scope, row.id]));
      await read(messages.put({ scope, ...mergeMessage(previous, row) }));
    });
    const seen = tx.objectStore("conversations");
    const checks = checked.map(row => read(seen.put({ scope, ...row })));
    await Promise.all([...upserts, ...checks, updateState(tx.objectStore("states"), scope, projected)]);
  });
}

export async function getDashboard(scope) {
  validateScope(scope);
  return transaction(["messages", "states"], "readonly", async tx => {
    const [messages, state] = await Promise.all([
      read(tx.objectStore("messages").index("scope").getAll(scope)),
      read(tx.objectStore("states").get(scope))
    ]);
    return { messages: messages.map(publicMessage), state: state?.value ?? {} };
  });
}
