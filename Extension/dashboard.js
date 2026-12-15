import { getDashboard } from "./db.js";
import { dateKey, lastDays, summarize, csvExport } from "./stats.js";

const $ = id => document.getElementById(id);
const number = new Intl.NumberFormat("zh-CN");
const shortDate = key => key.slice(5).replace("-", "/");
const timestamp = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false
});
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
});
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

let records = [];
let scope = null;
let state = {};
let summary = summarize([]);
let selected = dateKey();
let today = selected;
let chartRange = 30;
let visibleRows = 25;
let savedStamp = null;
let refreshing = false;
let pendingAction = false;
let phase = "idle";
let retryAt = null;
let hasStatus = false;
let loaded = false;
let autoEnabled = true;
let timer;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notify(message = "") {
  $("notice").textContent = message;
  $("notice").hidden = !message;
}

function overview() {
  for (const key of ["today", "yesterday", "last7", "last30", "all"]) {
    $("stat-" + key).textContent = loaded ? number.format(summary[key]) : "—";
  }
  const days = lastDays(30);
  $("label-today").textContent = shortDate(days.at(-1));
  $("label-yesterday").textContent = shortDate(days.at(-2));
  $("label-last7").textContent = shortDate(days.at(-7)) + " – " + shortDate(days.at(-1));
  $("label-last30").textContent = shortDate(days[0]) + " – " + shortDate(days.at(-1));
  $("heading-all").textContent = loaded && !state.lastFullAt ? "回填中 · 已同步" : "已同步累计";
  $("label-all").textContent = summary.undated ? "含 " + number.format(summary.undated) + " 条日期未知" : "本地已同步";
}

function renderChart() {
  const days = summary.daily.slice(-chartRange);
  const peak = Math.max(0, ...days.map(d => d.count));
  const halfStep = Math.max(1, Math.ceil(peak / 2));
  const max = 2 * halfStep;
  const y = el("div", undefined, "chart-y");
  const grid = el("div", undefined, "guides");
  grid.setAttribute("aria-hidden", "true");
  for (const [position, value] of [[0, max], [50, halfStep], [100, 0]]) {
    const tick = el("span", number.format(value));
    tick.style.top = "calc(" + position + "% - 5px)";
    y.append(tick);
    const line = el("span");
    line.style.top = position + "%";
    grid.append(line);
  }
  const barGrid = el("div", undefined, "bar-grid");
  barGrid.style.gridTemplateColumns = "repeat(" + days.length + ", minmax(0, 1fr))";
  days.forEach(({date, count}, index) => {
    const button = el("button", undefined, "chart-day");
    button.type = "button";
    button.dataset.date = date;
    button.title = date + " · " + number.format(count) + " 条";
    button.setAttribute("aria-label", button.title + "，查看明细");
    button.setAttribute("aria-pressed", String(date === selected));
    const slot = el("span", undefined, "bar-slot");
    const fill = el("span", undefined, "bar-fill");
    fill.style.height = 100 * count / max + "%";
    slot.append(fill);
    const showLabel = chartRange === 7 || index === days.length - 1 || index % 7 === 0 && index < days.length - 2;
    const label = el("span", showLabel ? shortDate(date) : "", "bar-label");
    button.append(slot, label);
    barGrid.append(button);
  });
  const plot = el("div", undefined, "plot");
  plot.append(grid, barGrid);
  const chart = $("chart");
  chart.dataset.range = chartRange;
  chart.replaceChildren(y, plot);
  $("chart-caption").textContent = "点选日期查看明细 · " + timeZone;
  for (const button of document.querySelectorAll(".segmented [data-range]")) {
    button.setAttribute("aria-pressed", String(Number(button.dataset.range) === chartRange));
  }
}

function forDay(key) {
  return records.filter(row => dateKey(row.createdAt ?? null) === key);
}

function renderDay() {
  const list = forDay(selected).sort((a, b) => b.createdAt - a.createdAt);
  const container = $("day-table");
  $("detail-date").value = selected;
  $("detail-date").max = today;
  $("day-count").textContent = selected + " · " + number.format(list.length) + " 条消息";
  $("show-more").hidden = list.length <= visibleRows;
  if (!list.length) {
    container.replaceChildren(el("p", loaded ? "这一天没有已同步的消息。" : "同步后，这里会显示当天的消息记录。", "empty"));
    return;
  }
  const table = el("table");
  table.setAttribute("aria-label", selected + " 消息明细，按时间倒序");
  const header = table.createTHead().insertRow();
  for (const label of ["本地时间", "产品模式", "回复模型", "对话 ID", "消息 ID"]) {
    const th = el("th", label);
    th.scope = "col";
    header.append(th);
  }
  const body = table.createTBody();
  for (const item of list.slice(0, visibleRows)) {
    const tr = body.insertRow();
    tr.append(el("td", clock.format(new Date(item.createdAt))), el("td", item.mode),
      el("td", item.model), el("td", item.conversationId, "identifier"), el("td", item.id, "identifier"));
  }
  container.replaceChildren(table);
}

function renderBreakdown() {
  const range = $("breakdown-range").value;
  let counts = summary;
  if (range !== "all") {
    const active = new Set(range === "selected" ? [selected] : lastDays(Number(range)));
    counts = summarize(records.filter(row => active.has(dateKey(row.createdAt ?? null))));
  }
  const modes = new Map(counts.modes.map(item => [item.name, item.count]));
  const tiles = ["Chat", "Work", "Unknown"].map(name => {
    const tile = el("div", undefined, "mode-tile");
    tile.append(el("span", name), el("strong", number.format(modes.get(name) ?? 0)));
    return tile;
  });
  $("mode-counts").replaceChildren(...tiles);
  const models = counts.models.map(({name, count}) => {
    const row = el("div", undefined, "model-line");
    row.append(el("span", name), el("span", number.format(count)));
    return row;
  });
  $("model-counts").replaceChildren(...(models.length ? models : [el("p", "此范围内暂无记录。", "muted")]));
}

function selectDay(key) {
  if (!key || key > today || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
  selected = key;
  visibleRows = 25;
  renderDay();
  for (const button of $("chart").querySelectorAll("button[data-date]")) {
    button.setAttribute("aria-pressed", String(button.dataset.date === selected));
  }
  if ($("breakdown-range").value === "selected") renderBreakdown();
}

function renderData() {
  summary = summarize(records);
  overview();
  renderChart();
  renderDay();
  renderBreakdown();
}

function controls() {
  const busy = phase === "running" || pendingAction || retryAt > Date.now();
  $("sync-now").disabled = busy;
  $("sync-full").disabled = busy;
  $("publish-native").disabled = pendingAction || phase === "running" || !loaded;
  $("sync-now").textContent = phase === "running" ? "同步中…" : "立即同步";
  $("auto-sync").disabled = pendingAction || !hasStatus;
  $("sync-interval").disabled = pendingAction || !hasStatus || !autoEnabled;
  $("export-json").disabled = !loaded;
  $("export-csv").disabled = !loaded;
}

function renderStatus(reply) {
  const status = reply.status?.scope && reply.status.scope !== reply.scope ? {} : reply.status || {};
  phase = status.phase || "idle";
  if (phase === "success" && (state.recentCheckpoint || state.checkpoint)) phase = "paused";
  retryAt = status.retryAt ?? null;
  $("retry-row").hidden = !(retryAt > Date.now());
  $("retry-at").textContent = retryAt > Date.now() ? timestamp.format(retryAt) : "";
  const names = {idle:"待同步", running:"同步中", paused:"等待继续", error:"同步异常", success:"本轮扫描结束"};
  $("sync-badge").textContent = phase === "idle" && state.lastSuccessAt ? "就绪" : names[phase] || "待同步";
  $("sync-badge").dataset.phase = phase;
  $("last-success").textContent = state.lastSuccessAt ? timestamp.format(state.lastSuccessAt) : "尚无成功记录";
  $("last-full").textContent = state.lastFullAt ? timestamp.format(state.lastFullAt) : "尚未完成";
  const coverage = state.lastCoverage;
  const archive = {included:"含已归档对话", empty:"归档列表已检查，暂无条目", unsupported:"归档列表不可用", unverified:"归档范围待核实"};
  const coverageText = coverage ? (coverage.normal === true ? "未归档对话已检查" : "未归档范围待完成") + " · " + (archive[coverage.archived] || archive.unverified) : "历史范围待核实";
  const project = {included:"自己的项目对话", partial:"部分项目可读", unsupported:"项目列表不可用", unverified:"项目待核实"};
  $("coverage").textContent = coverageText + " · " + (project[coverage?.projects] || project.unverified) +
    (state.lastMissing ? " · " + number.format(state.lastMissing) + " 个历史对话不可读取" : "") +
    (state.lastRecentMissing ? " · 近期有 " + number.format(state.lastRecentMissing) + " 个对话未能读取" : "") +
    (state.lastRecentCompletedAt ? " · 近期扫描结束于 " + timestamp.format(state.lastRecentCompletedAt) : "");
  const checkpoint = state.recentCheckpoint ?? status.progress ?? state.checkpoint;
  $("checkpoint-row").hidden = !checkpoint;
  if (checkpoint) {
    const label = state.recentCheckpoint ? "近期列表" : checkpoint.project ? "项目列表" : checkpoint.archived ? "归档列表" : "未归档列表";
    const processed = (checkpoint.processed ?? 0) + (checkpoint === status.progress ? 0 : checkpoint.pageDone?.length ?? 0);
    const progress = Number.isFinite(processed) ? " · 已处理 " + number.format(processed) + " 个对话" : "";
    $("checkpoint").textContent = label + progress;
  }
  const error = status.lastError?.message ?? status.lastError;
  $("sync-error-row").hidden = !error;
  $("sync-error").textContent = typeof error === "string" ? error : "";
  const settings = reply.settings || {};
  autoEnabled = settings.autoSync !== false;
  if (!pendingAction) {
    $("auto-sync").checked = autoEnabled;
    const interval = String(settings.intervalMinutes ?? 10);
    if (!Array.from($("sync-interval").options).some(o => o.value === interval)) {
      $("sync-interval").add(new Option(interval + " 分钟", interval));
    }
    $("sync-interval").value = interval;
  }
  controls();
}

function scheduleRefresh() {
  clearTimeout(timer);
  if (!document.hidden) timer = setTimeout(() => refresh(), phase === "running" ? 2500 : 9000);
}

async function refresh(force = false) {
  if (refreshing) return;
  refreshing = true;
  try {
    const reply = await chrome.runtime.sendMessage({type:"get-status"});
    if (!reply?.ok) throw new Error(reply?.error || "暂时无法读取同步状态。");
    hasStatus = true;
    const currentScope = reply.scope || null;
    const latest = reply.state || {};
    const stamp = JSON.stringify([currentScope, latest.lastSuccessAt, latest.lastRecentCompletedAt,
      latest.checkpoint, latest.recentCheckpoint, latest.lastCoverage, latest.lastMissing,
      latest.lastRecentMissing, reply.status?.phase]);
    const currentDay = dateKey();
    if (currentDay !== today && selected === today) selected = currentDay;
    const dayChanged = currentDay !== today;
    today = currentDay;
    if (scope !== currentScope) {
      scope = currentScope;
      records = [];
      loaded = false;
      savedStamp = null;
      renderData();
    }
    if (currentScope && (force || stamp !== savedStamp)) {
      const data = await getDashboard(currentScope);
      state = {...data.state, ...latest};
      records = data.messages;
      loaded = true;
      savedStamp = stamp;
      renderData();
    } else {
      state = latest;
      if (dayChanged) renderData();
    }
    renderStatus(reply);
    $("account-hint").hidden = !!scope;
  } catch (error) {
    hasStatus = false;
    $("sync-badge").dataset.phase = "error";
    $("sync-badge").textContent = "读取失败";
    $("sync-error-row").hidden = false;
    $("sync-error").textContent = error.message;
    controls();
  } finally {
    refreshing = false;
    scheduleRefresh();
  }
}

async function act(type, options) {
  if (pendingAction) return;
  pendingAction = true;
  controls();
  notify();
  try {
    const reply = await chrome.runtime.sendMessage(options ? {type, options} : {type});
    if (!reply?.ok) throw new Error(reply?.error?.message || reply?.error || "操作未完成，请查看同步状态。");
    if (type === "publish-to-mac") notify("统计已发送到 Mac 客户端。");
  } catch (error) {
    notify(error.message);
  } finally {
    pendingAction = false;
    controls();
    await refresh(true);
  }
}

function exportFile(format) {
  if (!loaded) return;
  const items = records.map(({id, conversationId, createdAt, mode, model}) => ({id, conversationId, createdAt, mode, model}));
  const contents = format === "csv" ? csvExport(items) : JSON.stringify({
    schemaVersion: 1, exportedAt: new Date().toISOString(), timeZone,
    lastSuccessAt: state.lastSuccessAt || null, coverage: state.lastCoverage || null, messages: items
  }, null, 2);
  const type = format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8";
  const url = URL.createObjectURL(new Blob([contents], {type}));
  const a = el("a");
  a.href = url;
  a.download = "ChatGPT消息统计-" + dateKey() + "." + format;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  document.querySelector(".export-menu").open = false;
}

for (const button of document.querySelectorAll(".segmented [data-range]")) {
  button.addEventListener("click", () => {
    chartRange = Number(button.dataset.range);
    renderChart();
  });
}
$("chart").addEventListener("click", event => {
  const bar = event.target.closest("button[data-date]");
  if (bar) selectDay(bar.dataset.date);
});
$("detail-date").addEventListener("change", event => {
  if (event.target.validity.valid) selectDay(event.target.value);
});
$("show-more").addEventListener("click", () => { visibleRows += 50; renderDay(); });
$("breakdown-range").addEventListener("change", renderBreakdown);
$("sync-now").addEventListener("click", () => act("sync-now"));
$("sync-full").addEventListener("click", () => act("force-full-inventory"));
$("publish-native").addEventListener("click", () => act("publish-to-mac"));
$("auto-sync").addEventListener("change", event => act("update-options", {autoSync:event.target.checked}));
$("sync-interval").addEventListener("change", event => act("update-options", {intervalMinutes:Number(event.target.value)}));
$("export-json").addEventListener("click", () => exportFile("json"));
$("export-csv").addEventListener("click", () => exportFile("csv"));
document.addEventListener("click", event => {
  if (!event.target.closest(".export-menu")) document.querySelector(".export-menu").open = false;
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") document.querySelector(".export-menu").open = false;
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearTimeout(timer);
  else refresh(true);
});
renderData();
controls();
refresh(true);
