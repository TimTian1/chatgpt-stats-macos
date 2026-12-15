import { asMilliseconds, extractMessages, validId } from "./stats.js";

export const PAGE_SIZE = 25;
const OVERLAP = 5;
const UPDATE_LOOKBACK = 48 * 60 * 60 * 1000;
export const FULL_RESCAN_INTERVAL = 24 * 60 * 60 * 1000;
const WORK_SLICE = 24000;
const PAGE_LIMIT = 12;
const PROJECT_PAGE_SIZE = 20;
const MISSING_RETRY_INTERVAL = 6 * 60 * 60 * 1000;
const RECENT_RECHECK_AFTER = 2 * 60 * 1000;

function usableCursor(cursor) {
  return cursor === null || (typeof cursor === "string" && cursor.length >= 1 && cursor.length <= 4096);
}

function freshProjectScan() {
  return { catalogCursor: null, conversationsCursor: null, catalogDone: false, incomplete: false, queue: [] };
}

export class SyncError extends Error {
  constructor(message, code, retryAfterMs = null) {
    super(message);
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

function nextScan(kind, since = null, startedAt = Date.now(), archived = false) {
  return { kind, since, startedAt, archived, offset: 0, processed: 0, total: null, missing: 0, priorMissing: 0, pageDone: [], missingIds: [] };
}

function updated(item) {
  return asMilliseconds(item.update_time) ?? asMilliseconds(item.create_time);
}

function shouldBypass(checkpoint, known, timestamp, now) {
  if (!known) return false;
  if (!known.missing && timestamp !== null && known.updatedAt > timestamp &&
      (checkpoint.kind !== "rescan" || known.checkedAt >= checkpoint.startedAt)) return true;
  if (known.updatedAt !== timestamp) return false;
  if (known.checkedAt >= checkpoint.startedAt) return true;
  if (known.missing) return known.checkedAt !== null && now - known.checkedAt < MISSING_RETRY_INTERVAL;
  return timestamp !== null && checkpoint.kind !== "rescan";
}

export async function runSlice({ db, request, scope, force = false, recent = false, now = Date.now, sliceMs = WORK_SLICE, onProgress = () => {} }) {
  const state = await db.getState(scope);
  const beginning = now();
  let coverage = { normal: false, archived: "unverified", projects: "unverified" };
  const checkpointKey = recent ? "recentCheckpoint" : "checkpoint";
  const existing = state[checkpointKey];
  let checkpoint = force && existing?.kind === "incremental" ? null : existing;
  const track = cursor => recent ? { recentCheckpoint: cursor } : { checkpoint: cursor, lastCoverage: coverage };
  if (checkpoint) coverage = { ...coverage, ...state.lastCoverage };
  if (!checkpoint && recent) {
    const since = (state.lastRecentAt ?? state.watermark ?? beginning) - UPDATE_LOOKBACK;
    checkpoint = nextScan("incremental", since, beginning);
    await db.setState(scope, track(checkpoint));
  } else if (!checkpoint) {
    const previousProjectCoverage = state.lastCoverage?.projects;
    const due = !state.lastFullAt || !previousProjectCoverage ||
      beginning - state.lastFullAt >= FULL_RESCAN_INTERVAL;
    const kind = force ? "rescan" : due ? "full" : "incremental";
    checkpoint = nextScan(kind, kind === "incremental" ? (state.watermark ?? 0) - UPDATE_LOOKBACK : null, beginning);
    await db.setState(scope, { checkpoint, lastCoverage: coverage,
      ...(!previousProjectCoverage && state.lastFullAt ? { lastFullAt: null } : {}) });
  }

  async function finish() {
    const at = now();
    if (recent) {
      const missing = (checkpoint.priorMissing ?? 0) + checkpoint.missing;
      if (!checkpoint.recheck && at - checkpoint.startedAt >= RECENT_RECHECK_AFTER) {
        // A paused list may no longer contain the newest conversations. Recheck the
        // head once, only for changes near or after the original scan started.
        checkpoint = { ...nextScan("incremental", checkpoint.startedAt - RECENT_RECHECK_AFTER, at),
          recheck: true, priorMissing: missing, missingIds: checkpoint.missingIds ?? [] };
        await db.setState(scope, track(checkpoint));
        return null;
      }
      // Keep a start-time watermark so messages arriving mid-scan stay eligible.
      await db.setState(scope, { recentCheckpoint: null, lastRecentAt: checkpoint.startedAt, lastSuccessAt: at,
        lastRecentCompletedAt: at, lastRecentMissing: missing });
      return { complete: true, missing };
    }
    const full = checkpoint.kind !== "incremental";
    const missing = (checkpoint.priorMissing ?? 0) + checkpoint.missing;
    await db.setState(scope, {
      checkpoint: null, lastSuccessAt: at,
      lastFullAt: full ? at : state.lastFullAt,
      watermark: checkpoint.startedAt,
      lastCoverage: coverage,
      // The incremental window cannot establish that older unreadable details were recovered.
      lastMissing: full ? missing : Math.max(state.lastMissing ?? 0, missing)
    });
    return { complete: true, coverage, missing };
  }

  async function completeProjects(result) {
    const resume = checkpoint.resumeGlobal;
    coverage.projects = result;
    if (!resume) return finish();
    checkpoint = { ...resume,
      priorMissing: (resume.priorMissing ?? 0) + checkpoint.missing,
      missingIds: checkpoint.missingIds ?? resume.missingIds ?? [] };
    await db.setState(scope, { checkpoint, lastCoverage: coverage });
    return null;
  }

  async function advance() {
    if (checkpoint.archived) {
      if (coverage.projects !== "unverified") return finish();
      const priorMissing = (checkpoint.priorMissing ?? 0) + checkpoint.missing;
      checkpoint = {
        ...nextScan(checkpoint.kind, checkpoint.since, checkpoint.startedAt),
        priorMissing, missingIds: checkpoint.missingIds ?? [],
        project: freshProjectScan()
      };
      await db.setState(scope, { checkpoint, lastCoverage: coverage });
      return;
    }
    coverage.normal = true;
    const priorMissing = (checkpoint.priorMissing ?? 0) + checkpoint.missing;
    checkpoint = { ...nextScan(checkpoint.kind, checkpoint.since, checkpoint.startedAt, true),
      priorMissing, missingIds: checkpoint.missingIds ?? [] };
    await db.setState(scope, { checkpoint, lastCoverage: coverage });
    return null;
  }

  let pages = 0;
  while (pages < PAGE_LIMIT) {
    pages++;
    if (!recent && !checkpoint.project && !checkpoint.archived && checkpoint.offset > 0 && !checkpoint.pendingPage &&
        coverage.projects === "unverified") {
      // Once recent chats have been sampled, scan projects before deep global history.
      // The exact global checkpoint is resumed after the separate project pass.
      checkpoint = { ...nextScan(checkpoint.kind, checkpoint.since, checkpoint.startedAt),
        missingIds: checkpoint.missingIds ?? [], project: freshProjectScan(), resumeGlobal: checkpoint };
      await db.setState(scope, { checkpoint, lastCoverage: coverage });
    }
    const project = checkpoint.project;
    let page;
    try {
      if (checkpoint.pendingPage || (recent && checkpoint.recentPage)) {
        page = checkpoint.pendingPage ?? checkpoint.recentPage;
      } else if (!project) {
        page = await request("list", { offset: checkpoint.offset, limit: PAGE_SIZE, archived: checkpoint.archived, scope });
      } else if (!project.queue.length) {
        if (project.catalogDone) {
          const complete = await completeProjects(project.incomplete ? "partial" : "included");
          if (complete) return complete;
          continue;
        }
        const catalog = await request("projects", { cursor: project.catalogCursor, limit: PROJECT_PAGE_SIZE, scope });
        if (!Array.isArray(catalog?.items) || catalog.items.some(item => !validId(item?.id)) ||
            !usableCursor(catalog.cursor) || (catalog.cursor !== null && catalog.cursor === project.catalogCursor)) {
          throw new SyncError("项目列表分页没有进展。", "SCHEMA");
        }
        project.queue = [...new Set(catalog.items.map(item => item.id))];
        project.catalogCursor = catalog.cursor;
        project.catalogDone = catalog.cursor === null;
        await db.setState(scope, { checkpoint, lastCoverage: coverage });
        if (now() - beginning >= sliceMs) return { complete: false };
        continue;
      } else {
        const threadPage = await request("projectList", {
          id: project.queue[0], cursor: project.conversationsCursor, limit: PAGE_SIZE, scope
        });
        if (!usableCursor(threadPage?.cursor) ||
            (threadPage.cursor !== null && threadPage.cursor === project.conversationsCursor)) {
          throw new SyncError("项目内对话分页没有进展。", "SCHEMA");
        }
        page = { ...threadPage, hasMore: threadPage.cursor !== null };
      }
    } catch (error) {
      if (checkpoint.archived && error.code === "ARCHIVE_UNSUPPORTED") {
        coverage.archived = "unsupported";
        const complete = await advance();
        if (complete) return complete;
        continue;
      }
      if (project?.queue.length && ["NOT_FOUND", "SCHEMA"].includes(error.code)) {
        project.incomplete = true;
        project.queue.shift();
        project.conversationsCursor = null;
        checkpoint.pageDone = [];
        await db.setState(scope, track(checkpoint));
        continue;
      }
      if (project && ["PROJECTS_UNSUPPORTED", "SCHEMA"].includes(error.code)) {
        const complete = await completeProjects(checkpoint.processed > 0 ? "partial" : "unsupported");
        if (complete) return complete;
        continue;
      }
      throw error;
    }
    if (!Array.isArray(page?.items) || typeof page.hasMore !== "boolean" ||
        (!project && page.hasMore && page.items.length === 0) || page.items.some(item => !validId(item?.id))) {
      throw new SyncError("对话列表格式无法识别。", "SCHEMA");
    }
    if (!checkpoint.pendingPage) {
      // The page and cursor stay stable across a pause, worker restart or 429.
      checkpoint = { ...checkpoint, pendingPage: page };
      delete checkpoint.recentPage;
      await db.setState(scope, track(checkpoint));
    }

    if (checkpoint.archived && page.archiveConfirmed) coverage.archived = "included";
    else if (checkpoint.archived && checkpoint.offset === 0 && page.archiveEmpty) coverage.archived = "empty";
    let entirelyOld = checkpoint.since !== null && page.items.length > 0;
    const pageDone = new Map((checkpoint.pageDone ?? []).map(entry => [entry.id, entry]));
    const liveIds = new Set(page.items.map(entry => entry.id));
    let processedOnPage = 0;
    for (const item of page.items) {
      const timestamp = updated(item);
      if (timestamp === null || timestamp >= checkpoint.since) entirelyOld = false;
      const done = pageDone.get(item.id);
      const known = await db.getConversation(scope, item.id);
      const inWindow = project || checkpoint.since === null || timestamp === null || timestamp >= checkpoint.since;
      const handled = done && done.updatedAt === timestamp;
      const needsDetail = inWindow && !handled && !shouldBypass(checkpoint, known, timestamp, now());
      if (needsDetail) {
        let records = [];
        let missing = false;
        try {
          const detail = await request("detail", { id: item.id, scope });
          records = extractMessages(detail, item);
        } catch (error) {
          if (error.code !== "NOT_FOUND") throw error;
          missing = true;
        }
        pageDone.set(item.id, { id: item.id, updatedAt: timestamp, missing });
        const resume = { ...checkpoint, total: page.total,
          pageDone: [...pageDone.values()].filter(entry => liveIds.has(entry.id)) };
        await db.commitPage(scope, records, [{ id: item.id, updatedAt: timestamp, checkedAt: now(), missing }],
          track(resume));
        checkpoint = resume;
      } else if (inWindow && !handled && known?.missing) {
        pageDone.set(item.id, { id: item.id, updatedAt: timestamp, missing: true });
      }
      processedOnPage++;
      onProgress({ ...checkpoint, total: page.total, processed: checkpoint.processed + processedOnPage });
      // A slow listing can exhaust the slice before the first item. Replaying
      // its cached prefix does not advance the checkpoint, so only pause here
      // after a new detail has been committed. A fully cached page advances below.
      if (needsDetail && now() - beginning >= sliceMs && processedOnPage < page.items.length) {
        return { complete: false };
      }
    }

    const missingIds = new Set(checkpoint.missingIds ?? []);
    const previousMissing = missingIds.size;
    for (const entry of pageDone.values()) if (entry.missing) missingIds.add(entry.id);
    delete checkpoint.pendingPage;
    checkpoint = {
      ...checkpoint, total: page.total, pageDone: [],
      processed: checkpoint.processed + Math.max(0, processedOnPage - Math.min(checkpoint.offset, OVERLAP)),
      missing: checkpoint.missing + missingIds.size - previousMissing, missingIds: [...missingIds]
    };

    if (project) {
      // A project's endpoint uses cursors; unlike the global list its order
      // is not used as proof that all subsequent conversations are older.
      project.conversationsCursor = page.cursor;
      if (!page.hasMore) project.queue.shift();
      await db.setState(scope, { checkpoint, lastCoverage: coverage });
    } else if (!page.hasMore || entirelyOld) {
      const complete = recent ? await finish() : await advance();
      if (complete) return complete;
    } else {
      // Overlap pages because ordering can shift when messages arrive during a scan.
      const advanceBy = Math.max(1, page.items.length - OVERLAP);
      checkpoint.offset += advanceBy;
      await db.setState(scope, track(checkpoint));
    }
    onProgress(checkpoint);
    if (now() - beginning >= sliceMs) break;
  }
  return { complete: false };
}
