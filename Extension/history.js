(() => {
  if (location.origin !== "https://chatgpt.com" || globalThis.__chatStatsHistoryProtocol === 3) return;
  globalThis.__chatStatsHistoryProtocol = 3;

  const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
  const modelPattern = /^[a-z0-9][a-z0-9_.:-]{0,79}$/i;
  const recognizedRoles = new Set(["user", "assistant", "system", "developer", "tool"]);
  const modeFields = ["chatgpt_mode", "conversation_mode", "product_mode"];
  const flagFields = ["is_visually_hidden_from_conversation", "is_system_generated", "is_synthetic", "is_automated", "is_user_system_message"];
  const sessionLifetime = 30_000;
  let sessionForRun = null;
  globalThis.addEventListener?.("pagehide", () => { sessionForRun = null; });
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const validId = value => typeof value === "string" && idPattern.test(value);
  const integer = value => Number.isSafeInteger(value) && value >= 0;

  class HistoryError extends Error {
    constructor(code, message, status = null, retryAfterMs = null) {
      super(message);
      Object.assign(this, {code, status, retryAfterMs});
    }
  }

  function retryDelay(response) {
    const value = response.headers.get("Retry-After");
    if (!value) return null;
    const seconds = Number(value);
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
    return Number.isFinite(delay) ? Math.max(0, delay) : null;
  }

  async function readJson(path, headers = {}, route = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(new URL(path, location.origin).href, {
        method: "GET", mode: "same-origin", credentials: "include",
        cache: "no-store", redirect: "error", referrerPolicy: "same-origin",
        headers: {Accept: "application/json", ...headers}, signal: controller.signal
      });
      const status = response.status;
      if (status === 401) throw new HistoryError("AUTH", "请先在此标签页登录 ChatGPT。", status);
      if (status === 403) throw new HistoryError("FORBIDDEN", "ChatGPT 拒绝访问，请在标签页检查登录或验证提示。", status);
      if (status === 429) throw new HistoryError("RATE_LIMIT", "ChatGPT 暂时限制请求，请稍后重试。", status, retryDelay(response));
      if (route === "archive" && [400, 404, 422].includes(status)) {
        throw new HistoryError("ARCHIVE_UNSUPPORTED", "当前接口未接受归档列表请求。", status);
      }
      if ((route === "projects" || route === "projectList") &&
          ([400, 405, 422].includes(status) || (route === "projects" && status === 404))) {
        throw new HistoryError("PROJECTS_UNSUPPORTED", "当前接口未接受项目历史列表请求。", status);
      }
      if (status === 404 || status === 410) throw new HistoryError("NOT_FOUND", "对话已不存在或当前账号无法访问。", status);
      if (!response.ok) throw new HistoryError("HTTP", "ChatGPT 请求失败。", status, retryDelay(response));
      if (response.headers.get("Content-Type")?.includes("text/html")) {
        throw new HistoryError("FORBIDDEN", "请打开 ChatGPT 标签页检查登录或验证提示。", status);
      }
      return await response.json();
    } catch (error) {
      if (error instanceof HistoryError) throw error;
      if (controller.signal.aborted) throw new HistoryError("TIMEOUT", "读取 ChatGPT 数据超时。");
      if (error instanceof SyntaxError) throw new HistoryError("SCHEMA", "ChatGPT 返回了无法识别的数据。");
      throw new HistoryError("NETWORK", "无法连接 ChatGPT，请检查此标签页和网络连接。");
    } finally {
      clearTimeout(timer);
    }
  }

  function tokenAccountId(token) {
    // The public desktop client also resolves the workspace from its ChatGPT session claims.
    // This claim is a routing hint. All data access is authorized by ChatGPT itself.
    try {
      const encoded = token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/");
      const claims = JSON.parse(atob(encoded));
      const auth = claims?.["https://api.openai.com/auth"];
      return auth?.chatgpt_account_id ?? null;
    } catch { return null; }
  }

  async function sessionIdentity(expectedScope) {
    let session;
    try {
      session = await readJson("/api/auth/session");
    } catch (error) {
      if (error instanceof HistoryError) error.stage = "session";
      throw error;
    }
    const token = session?.accessToken;
    if (typeof token !== "string" || !token || session.error || session.workspaceTokenExchangeError) {
      throw new HistoryError("AUTH", "请在此标签页登录 ChatGPT 并选择工作区。");
    }
    const user = session.user?.id;
    const account = session.account?.id;
    const claim = tokenAccountId(token);
    if (account && claim && account !== claim) throw new HistoryError("SCOPE_CHANGED", "ChatGPT 工作区正在切换。");
    const workspace = account ?? claim;
    if (!validId(user) || !validId(workspace)) throw new HistoryError("SCOPE_UNKNOWN", "无法确认当前用户和工作区。");
    const bytes = new TextEncoder().encode(JSON.stringify(["chatgpt.com", user, workspace]));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const scope = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    if (expectedScope !== undefined && expectedScope !== scope) {
      throw new HistoryError("SCOPE_CHANGED", "ChatGPT 账号或工作区已改变，请重新同步。");
    }
    return {scope, headers: {Authorization: "Bearer " + token, "ChatGPT-Account-Id": workspace}};
  }

  function modes(source) {
    const result = {};
    for (const key of modeFields) {
      const value = source?.[key];
      if (typeof value === "string" && /^(chat|work)$/i.test(value)) result[key] = value;
    }
    if (["tpp", "flora"].includes(source?.conversation_origin)) result.conversation_origin = source.conversation_origin;
    return result;
  }

  function timestamp(value) {
    if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
    if (typeof value === "string" && (/^\d{1,16}(\.\d{1,9})?$/.test(value) ||
        (/^\d{4}-\d\d-\d\dT[0-9:.+-]{5,30}Z?$/i.test(value) && Number.isFinite(Date.parse(value))))) return value;
    return null;
  }

  function itemProjection(item) {
    if (!object(item) || !validId(item.id)) throw new HistoryError("SCHEMA", "收到无效的对话标识。");
    return {id: item.id, update_time: timestamp(item.update_time), create_time: timestamp(item.create_time),
      ...modes(item), metadata: modes(item.metadata)};
  }

  async function list(request, headers) {
    const {offset = 0, limit = 50, archived = false} = request;
    if (!integer(offset) || !integer(limit) || limit < 1 || limit > 100 || typeof archived !== "boolean") {
      throw new HistoryError("INVALID_REQUEST", "无效的分页参数。");
    }
    const query = new URLSearchParams({offset: String(offset), limit: String(limit), order: "updated",
      is_archived: String(archived), hide_snorlax: "false"});
    const data = await readJson("/backend-api/conversations?" + query, headers, archived ? "archive" : null);
    const items = [data?.items, data?.conversations, data?.data].find(Array.isArray);
    if (!object(data) || !items) throw new HistoryError("SCHEMA", "无法识别对话列表。");
    const pageOffset = data.offset === undefined ? offset : data.offset;
    const pageLimit = data.limit === undefined ? limit : data.limit;
    if (pageOffset !== offset || !integer(pageLimit) || pageLimit < 1 || pageLimit > limit || items.length > pageLimit) {
      throw new HistoryError("SCHEMA", "对话列表分页与请求不符。");
    }
    if (items.some(item => typeof item?.is_archived === "boolean" && item.is_archived !== archived)) {
      throw new HistoryError(archived ? "ARCHIVE_UNSUPPORTED" : "SCHEMA", "对话列表的归档状态与请求不符。");
    }
    const total = integer(data.total) ? data.total : null;
    if (data.has_more != null && typeof data.has_more !== "boolean") throw new HistoryError("SCHEMA", "无法识别分页标记。");
    const hasMore = data.has_more ?? (total === null ? items.length === pageLimit : pageOffset + items.length < total);
    if (hasMore && !items.length) throw new HistoryError("SCHEMA", "对话列表分页没有进展。");
    const archiveEmpty = archived && pageOffset === 0 && items.length === 0 && !hasMore &&
      (total === 0 || (total === null && data.has_more === false));
    return {items: items.map(itemProjection), total, hasMore, offset: pageOffset, limit: pageLimit,
      archiveConfirmed: archived && items.some(item => item?.is_archived === true), archiveEmpty};
  }

  function validCursor(cursor) {
    return typeof cursor === "string" && cursor.length > 0 && cursor.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(cursor);
  }

  async function projectPage(request, headers) {
    const directory = request.operation === "projects";
    const {id, cursor = null, limit = directory ? 20 : 25} = request;
    if ((!directory && !validId(id)) || (cursor !== null && !validCursor(cursor)) ||
        !integer(limit) || limit < 1 || limit > (directory ? 20 : 50)) {
      throw new HistoryError("INVALID_REQUEST", "无效的项目分页参数。");
    }
    // The sidebar enumerates accessible projects, including shared projects. Within
    // each project only enumerate the current account's own conversations.
    const query = new URLSearchParams({limit: String(limit), owned_only: directory ? "false" : "true"});
    if (directory) query.set("conversations_per_gizmo", "0");
    if (cursor !== null) query.set("cursor", cursor);
    const path = directory ? "/backend-api/gizmos/snorlax/sidebar" :
      "/backend-api/gizmos/" + encodeURIComponent(id) + "/conversations";
    const data = await readJson(path + "?" + query, headers, request.operation);
    if (!object(data) || !Array.isArray(data.items)) throw new HistoryError("SCHEMA", "无法识别项目列表。");
    const next = data.cursor ?? null;
    if (next === null && (data.has_more === true ||
        (cursor === null && !directory && integer(data.total) && data.total > data.items.length))) {
      throw new HistoryError("SCHEMA", "项目列表还有记录，但未返回下一页游标。");
    }
    if (next !== null && (!validCursor(next) || next === cursor)) {
      throw new HistoryError("SCHEMA", "项目列表返回了无效或重复的游标。");
    }
    if (!directory) {
      const result = {items: data.items.map(itemProjection), cursor: next};
      if (integer(data.total)) result.total = data.total;
      return result;
    }
    const items = data.items.map(item => {
      const project = item?.gizmo?.gizmo?.id;
      if (!validId(project)) throw new HistoryError("SCHEMA", "无法识别项目标识。");
      return {id: project};
    });
    return {items, cursor: next};
  }

  function projectMessage(message) {
    if (!object(message)) return null;
    const metadata = modes(message.metadata);
    if (typeof message.metadata?.model_slug === "string" && modelPattern.test(message.metadata.model_slug)) {
      metadata.model_slug = message.metadata.model_slug;
    }
    for (const key of flagFields) {
      if (typeof message.metadata?.[key] === "boolean") metadata[key] = message.metadata[key];
    }
    const type = message.content?.content_type;
    return {id: validId(message.id) ? message.id : null,
      author: {role: recognizedRoles.has(message.author?.role) ? message.author.role : "unknown"},
      create_time: timestamp(message.create_time),
      recipient: message.recipient == null ? null : message.recipient === "all" ? "all" : "other",
      content: {content_type: typeof type === "string" && /^[a-z_]{1,64}$/.test(type) ? type : null}, metadata};
  }

  async function detail(id, headers) {
    if (!validId(id)) throw new HistoryError("INVALID_REQUEST", "无效的对话标识。");
    const data = await readJson("/backend-api/conversation/" + encodeURIComponent(id), headers);
    if (!object(data) || !object(data.mapping) || (data.id ?? data.conversation_id ?? id) !== id) {
      throw new HistoryError("SCHEMA", "无法确认对话详情。");
    }
    const mapping = Object.create(null);
    for (const [key, node] of Object.entries(data.mapping)) {
      if (!validId(key) || !object(node)) throw new HistoryError("SCHEMA", "无法识别对话分支节点。");
      mapping[key] = {id: key, parent: validId(node.parent) ? node.parent : null,
        children: Array.isArray(node.children) ? node.children.filter(validId) : [], message: projectMessage(node.message)};
    }
    return {id, mapping, current_node: validId(data.current_node) ? data.current_node : null,
      ...modes(data), metadata: modes(data.metadata)};
  }

  async function handle(request) {
    const { operation, runId, scope } = request;
    if (!["identity", "list", "detail", "projects", "projectList"].includes(operation)) {
      throw new HistoryError("INVALID_REQUEST", "无效的操作。");
    }
    if (operation !== "identity" && (typeof scope !== "string" || !/^[a-f0-9]{64}$/.test(scope))) {
      throw new HistoryError("INVALID_REQUEST", "请先确认当前登录账号。");
    }
    if (runId !== undefined && !validId(runId)) throw new HistoryError("INVALID_REQUEST", "无效的同步批次。");
    if (operation === "identity") sessionForRun = null;
    try {
      let session;
      if (runId !== undefined && sessionForRun?.id === runId &&
          sessionForRun.session.scope === scope && sessionForRun.expiresAt > Date.now()) {
        session = sessionForRun.session;
      } else {
        session = await sessionIdentity(scope);
        // Only the tab retains these headers, bounded by time and by the worker's current batch.
        if (runId !== undefined) sessionForRun = {id: runId, session, expiresAt: Date.now() + sessionLifetime};
      }
      if (operation === "identity") return {scope: session.scope};
      if (operation === "list") return await list(request, session.headers);
      if (operation === "projects" || operation === "projectList") return await projectPage(request, session.headers);
      return await detail(request.id, session.headers);
    } catch (error) {
      if (["AUTH", "FORBIDDEN", "SCOPE_CHANGED", "SCOPE_UNKNOWN", "RATE_LIMIT"].includes(error.code)) {
        sessionForRun = null;
      }
      throw error;
    }
  }

  chrome.runtime.onMessage.addListener((request, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (request?.type === "history-ready-v3") {
      reply({ready: true, protocol: 3});
      return false;
    }
    if (request?.type !== "history-v3") return false;
    handle(request).then(data => reply({ok: true, data}), error => {
      const safe = error instanceof HistoryError ? error : new HistoryError("INTERNAL", "读取历史时发生错误。");
      reply({ok: false, error: {code: safe.code, message: safe.message, status: safe.status,
        retryAfterMs: safe.retryAfterMs, stage: safe.stage ?? null}});
    });
    return true;
  });
})();
