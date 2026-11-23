export const UNKNOWN = "Unknown";
export const MODE_FIELDS = ["chatgpt_mode", "conversation_mode", "product_mode"];
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function validId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

export function asMilliseconds(value) {
  if (typeof value === "string") {
    const text = value.trim();
    if (/^\d+(\.\d+)?$/.test(text)) return asMilliseconds(Number(text));
    if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
      const ms = Date.parse(text);
      return ms > 0 ? ms : null;
    }
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const ms = Math.floor(value < 1e11 ? value * 1000 : value);
  return Number.isFinite(new Date(ms).getTime()) ? ms : null;
}

function productMode(...objects) {
  const values = new Set();
  for (const object of objects) {
    if (["tpp", "flora"].includes(object?.conversation_origin)) values.add("Work");
    for (const field of MODE_FIELDS) {
      const value = typeof object?.[field] === "string" ? object[field].trim().toLowerCase() : "";
      if (value === "chat") values.add("Chat");
      if (value === "work") values.add("Work");
    }
  }
  return { mode: values.size === 1 ? values.values().next().value : UNKNOWN,
    modeConflict: values.size > 1 };
}

function isGenerated(message) {
  const flags = message?.metadata;
  return message?.content?.content_type === "user_editable_context" ||
    flags?.is_visually_hidden_from_conversation === true ||
    flags?.is_system_generated === true || flags?.is_synthetic === true ||
    flags?.is_automated === true || flags?.is_user_system_message === true;
}

function reportedModel(message) {
  const value = message?.metadata?.model_slug;
  if (message?.author?.role !== "assistant" || isGenerated(message) ||
      (message.recipient != null && message.recipient !== "all")) return null;
  if (["thoughts", "reasoning_recap", "execution_output", "code"].includes(message.content?.content_type)) {
    return null;
  }
  return typeof value === "string" && /^[a-z0-9][a-z0-9_.:-]{0,79}$/i.test(value) &&
    !/^(auto|default|unknown|none|chatgpt|router)$/i.test(value) ? value : null;
}

function responseModels(mapping) {
  const result = new Map();
  for (const node of Object.values(mapping)) {
    const model = reportedModel(node?.message);
    if (!model) continue;
    let parent = node.parent;
    const visited = new Set();
    while (typeof parent === "string" && Object.hasOwn(mapping, parent) && !visited.has(parent)) {
      visited.add(parent);
      const ancestor = mapping[parent];
      if (ancestor?.message?.author?.role === "user" && !isGenerated(ancestor.message)) {
        const id = ancestor.message.id;
        if (!validId(id)) break;
        if (!result.has(id)) result.set(id, new Set());
        result.get(id).add(model);
        break;
      }
      parent = ancestor?.parent;
    }
  }
  return result;
}

export function extractMessages(detail, item) {
  const conversationId = item?.id ?? detail?.id;
  const mapping = detail?.mapping;
  if (!validId(conversationId) || (detail?.id && detail.id !== conversationId) ||
      !mapping || typeof mapping !== "object" || Array.isArray(mapping)) {
    throw new Error("对话详情结构无法识别。");
  }
  const models = responseModels(mapping);
  const records = new Map();
  for (const node of Object.values(mapping)) {
    const message = node?.message;
    if (message?.author?.role !== "user" || !validId(message.id) || isGenerated(message)) continue;
    const candidates = models.get(message.id);
    const record = {
      id: message.id,
      conversationId,
      createdAt: asMilliseconds(message.create_time),
      ...productMode(item, item?.metadata, detail, detail?.metadata, message.metadata),
      modelConflict: (candidates?.size ?? 0) > 1,
      model: candidates?.size === 1 ? candidates.values().next().value : UNKNOWN
    };
    const prior = records.get(record.id);
    records.set(record.id, prior ? {
      ...prior,
      createdAt: prior.createdAt ?? record.createdAt,
      mode: prior.mode === UNKNOWN ? record.mode : (record.mode === UNKNOWN ? prior.mode :
        (prior.mode === record.mode ? prior.mode : UNKNOWN)),
      modeConflict: prior.modeConflict || record.modeConflict ||
        (prior.mode !== UNKNOWN && record.mode !== UNKNOWN && prior.mode !== record.mode)
    } : record);
  }
  return [...records.values()];
}

export function dateKey(date = new Date()) {
  if (date === null) return null;
  const day = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(day.getTime())) return null;
  const pad = number => String(number).padStart(2, "0");
  return [day.getFullYear(), pad(day.getMonth() + 1), pad(day.getDate())].join("-");
}

export function lastDays(n, now = new Date()) {
  const day = new Date(now);
  day.setHours(12, 0, 0, 0);
  day.setDate(day.getDate() - n + 1);
  return Array.from({ length: n }, () => {
    const key = dateKey(day);
    day.setDate(day.getDate() + 1);
    return key;
  });
}

function frequencies(records, field) {
  const counts = new Map();
  for (const row of records) {
    const key = row[field] ?? UNKNOWN;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export function summarize(records, now = new Date()) {
  const days = lastDays(30, now);
  const counts = new Map(days.map(day => [day, 0]));
  let undated = 0;
  for (const row of records) {
    const day = dateKey(row.createdAt ?? null);
    if (!day) undated++;
    if (counts.has(day)) counts.set(day, counts.get(day) + 1);
  }
  const daily = Array.from(counts, ([date, count]) => ({ date, count }));
  return {
    today: daily.at(-1).count,
    yesterday: daily.at(-2).count,
    last7: daily.slice(-7).reduce((sum, day) => sum + day.count, 0),
    last30: daily.reduce((sum, day) => sum + day.count, 0),
    all: records.length,
    undated,
    daily,
    modes: frequencies(records, "mode"),
    models: frequencies(records, "model")
  };
}

export function csvExport(records) {
  const escape = value => {
    let s = String(value ?? "");
    if (/^[=+\-@\r\n\t]/.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  };
  const lines = [["消息 ID", "对话 ID", "创建时间 (UTC)", "本地日期", "模式", "模型"]];
  for (const item of records) {
    const date = dateKey(item.createdAt ?? null);
    lines.push([item.id, item.conversationId, date ? new Date(item.createdAt).toISOString() : "",
      date, item.mode, item.model]);
  }
  return "\uFEFF" + lines.map(line => line.map(escape).join(",")).join("\r\n");
}
