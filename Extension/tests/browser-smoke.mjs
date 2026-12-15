import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const extension = fileURLToPath(new URL("../", import.meta.url));
const binary = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profile = await mkdtemp(join(tmpdir(), "chat-stats-smoke-"));
const downloads = join(profile, "test-downloads");
const nativeHost = process.env.STATS_TEST_NATIVE_HOST;
const nativeRoot = join(profile, "native-test-statistics");
if (nativeHost) {
  const { writeFile } = await import("node:fs/promises");
  const hostDirectory = join(profile, "NativeMessagingHosts");
  await mkdir(hostDirectory);
  await writeFile(join(hostDirectory, "com.timtian1.chatgptstats.json"), JSON.stringify({
    name: "com.timtian1.chatgptstats",
    description: "Isolated native bridge test",
    path: nativeHost,
    type: "stdio",
    allowed_origins: ["chrome-extension://cobodbkcggbeeckejomloamffkpodcnd/"]
  }));
}
await mkdir(downloads);

async function launch() {
  const child = spawn(binary, [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-sync",
    "--disable-background-networking", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
    "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--window-size=1280,960",
    "--user-data-dir=" + profile, "about:blank"
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: { ...process.env, STATS_TEST_NATIVE_ROOT: nativeRoot } });
  const closed = once(child, "exit");
  let sequence = 0, buffer = "";
  const pending = new Map(), listeners = new Map();
  child.stdio[4].setEncoding("utf8");
  child.stdio[4].on("data", text => {
    buffer += text;
    let boundary;
    while ((boundary = buffer.indexOf("\0")) !== -1) {
      const message = JSON.parse(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 1);
      if (message.id) pending.get(message.id)?.(message);
      else listeners.get(message.method)?.(message);
    }
  });
  function call(method, params = {}, sessionId) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Chrome did not answer " + method));
      }, 8000);
      pending.set(id, reply => {
        clearTimeout(timeout);
        pending.delete(id);
        reply.error ? reject(new Error(method + ": " + reply.error.message)) : resolve(reply.result);
      });
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }
  async function tab(url) {
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    if (url) {
      await call("Page.navigate", { url }, sessionId);
      await call("Target.activateTarget", { targetId });
    }
    return sessionId;
  }
  async function evalIn(session, expression) {
    const answer = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, session);
    if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description || "Chrome script raised an exception");
    return answer.result.value;
  }
  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await call("Browser.close").catch(() => child.kill("SIGTERM"));
    await closed;
  }
  return { call, tab, evalIn, close, listeners };
}

async function until(fn, message, timeout = 25000) {
  const end = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await wait(250);
  } while (Date.now() < end);
  throw new Error(message);
}

const today = new Date();
const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
const old = new Date(today); old.setDate(today.getDate() - 40);
const seconds = date => Math.floor(date.getTime() / 1000);
const fixture = (id, role, parent, date, metadata = {}) => ({
  parent, children: [], message: { id, author: { role }, recipient:"all", create_time: seconds(date),
    content: { parts: ["SYNTHETIC PRIVATE CONTENT"], content_type: "text" }, metadata }
});

let chrome;
try {
  chrome = await launch();
  const web = await chrome.tab();
  const requests = [];
  let pageLoads = 0;
  const fixtureErrors = [];
  chrome.listeners.set("Fetch.requestPaused", ({ params, sessionId }) => {
    const url = new URL(params.request.url);
    let body = "";
    let mime = "text/html; charset=utf-8";
    let status = 200;
    if (url.hostname !== "chatgpt.com") status = 404;
    else if (url.pathname === "/") {
      pageLoads++;
      body = "<!doctype html><title>Local mock account history</title>";
    }
    else {
      requests.push(url.pathname);
      mime = "application/json";
      if (url.pathname === "/api/auth/session") body = { accessToken:"LOCAL_TEST_SESSION", user:{id:"synthetic-user"}, account:{id:"synthetic-workspace"} };
      else if (url.pathname === "/backend-api/conversations") {
        const archive = url.searchParams.get("is_archived") === "true";
        body = { items: [{ id: archive ? "cloud-work" : "ordinary-chat", is_archived: archive, update_time: today.toISOString(),
          ...(archive ? { conversation_origin:"tpp" } : { conversation_mode:"Chat" }) }],
          total: 1, offset: 0, limit: 25 };
      } else if (url.pathname === "/backend-api/gizmos/snorlax/sidebar") {
        body = { items: [{gizmo:{gizmo:{id:"my-project"}}}], cursor:null };
      } else if (url.pathname === "/backend-api/gizmos/my-project/conversations") {
        assert.equal(url.searchParams.get("owned_only"), "true");
        body = { items: [{id:"project-chat",update_time:today.toISOString()}], cursor:null };
      } else if (url.pathname === "/backend-api/conversation/project-chat") {
        body = { id:"project-chat", mapping: { a:fixture("user-project", "user", null, old) } };
      } else if (url.pathname === "/backend-api/conversation/ordinary-chat") body = {
        id: "ordinary-chat", mapping: {
          a: fixture("user-today", "user", null, today),
          b: fixture("assistant", "assistant", "a", today, { model_slug:"mock-actual" }),
          c: fixture("user-yesterday", "user", "b", yesterday)
        }
      };
      else if (url.pathname === "/backend-api/conversation/cloud-work") body = {
        id: "cloud-work", mapping: {
          a: fixture("user-yesterday", "user", null, yesterday),
          b: fixture("archived-message", "user", "a", old)
        }
      };
      else status = 404;
      body = JSON.stringify(body);
    }
    chrome.call("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: status,
      responseHeaders: [{ name:"Content-Type", value:mime }], body: Buffer.from(body).toString("base64") }, sessionId)
      .catch(error => fixtureErrors.push(error.message));
  });
  await chrome.call("Fetch.enable", { patterns:[{ urlPattern:"https://chatgpt.com/*" }] }, web);
  await chrome.call("Page.navigate", { url:"https://chatgpt.com/" }, web);
  await until(() => chrome.evalIn(web, "document.title === 'Local mock account history'"), "Mock web page did not load.");
  // The tab already exists when the extension is loaded, as it would after an update.
  const { id } = await chrome.call("Extensions.loadUnpacked", { path: extension });
  const dashboardUrl = "chrome-extension://" + id + "/dashboard.html";

  const dash = await chrome.tab(dashboardUrl);
  const evaluate = exp => chrome.evalIn(dash, exp);
  await until(() => evaluate("document.getElementById('sync-badge')?.textContent === '待同步' && !document.getElementById('auto-sync')?.disabled"), "Extension dashboard did not load.");
  const send = payload => evaluate("chrome.runtime.sendMessage(" + JSON.stringify(payload) + ")");
  await send({ type:"update-options", options:{ autoSync:false } });
  await evaluate("document.getElementById('sync-now').click()");
  await until(async () => {
    const result = await send({type:"get-status"});
    if (result.status.phase === "error") throw new Error(result.status.lastError);
    return result.status.phase === "success";
  }, "First local sync did not finish; fixture diagnostics follow.").catch(async error => {
    console.error("Status in test:", await send({type:"get-status"}), "Paths:", requests, fixtureErrors);
    throw error;
  });
  console.log("Chrome initial history synced.");
  await until(() => evaluate("document.getElementById('stat-all').textContent === '4'"), "Dashboard did not show history totals.");
  assert.equal(await evaluate("document.getElementById('stat-today').textContent"), "1");
  assert.equal(await evaluate("document.getElementById('stat-yesterday').textContent"), "1");
  assert.equal(await evaluate("document.getElementById('stat-last30').textContent"), "2");
  assert.equal(await evaluate("document.querySelectorAll('#chart button[data-date]').length"), 30);
  assert.match(await evaluate("document.getElementById('model-counts').textContent"), /mock-actual/);
  assert.equal(await evaluate("document.getElementById('day-table').textContent.includes('user-today')"), true);
  assert.equal(requests.filter(p => p.startsWith("/backend-api/conversation/")).length, 3);
  assert.equal(requests.filter(p => p === "/api/auth/session").length, 1);

  const prior = (await send({type:"get-status"})).state.lastSuccessAt;
  // Repeated clicks right after an inventory must not start the same scan.
  assert.equal((await send({type:"force-full-inventory"})).ok, false);
  assert.equal(requests.filter(p => p.startsWith("/backend-api/conversation/")).length, 3);
  // Age the local test status to exercise a deliberate later rescan without waiting a minute.
  await evaluate("(async () => {const {syncStatus} = await chrome.storage.local.get('syncStatus'); await chrome.storage.local.set({syncStatus: {...syncStatus, finishedAt: Date.now() - 61_000}});})()");
  assert.equal((await send({type:"force-full-inventory"})).ok, true);
  await until(async () => {
    const result = await send({type:"get-status"});
    return result.status.phase === "success" && result.state.lastSuccessAt > prior;
  }, "Manual rescan did not finish.");
  assert.equal(await evaluate("document.getElementById('stat-all').textContent"), "4");
  assert.equal(requests.filter(p => p.startsWith("/backend-api/conversation/")).length, 6);
  assert.equal(pageLoads, 1, "Sync reloaded the existing ChatGPT page");

  await chrome.call("Browser.setDownloadBehavior", { behavior:"allow", downloadPath:downloads });
  await evaluate("document.getElementById('export-json').click(); document.getElementById('export-csv').click()");
  await until(async () => {
    const files = await readdir(downloads);
    return files.some(name => name.endsWith(".csv")) && files.some(name => name.endsWith(".json"));
  }, "Export files were not generated.");
  const files = await readdir(downloads);
  const json = await readFile(join(downloads, files.find(f => f.endsWith(".json"))), "utf8");
  const csv = await readFile(join(downloads, files.find(f => f.endsWith(".csv"))), "utf8");
  assert.equal(JSON.parse(json).messages.length, 4);
  assert.match(csv,/user-today/);
  for (const out of [json, csv]) assert.doesNotMatch(out, /LOCAL_TEST_SESSION|SYNTHETIC PRIVATE CONTENT|synthetic-workspace/);
  assert.deepEqual(fixtureErrors, []);
  if (nativeHost) {
    const status = await send({type:"get-status"});
    const file = join(nativeRoot, "Snapshots", status.scope + ".json");
    const snapshot = await until(async () => {
      try {
        const value = JSON.parse(await readFile(file, "utf8"));
        return value.messages?.length === 4 ? value : null;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return null;
      }
    }, "Chrome native messaging did not produce a snapshot.");
    assert.deepEqual(snapshot.messages.map(row => row.id).sort(), ["archived-message", "user-project", "user-today", "user-yesterday"]);
    assert.equal(snapshot.state.lastCoverage.projects, "included");
    assert.doesNotMatch(JSON.stringify(snapshot), /LOCAL_TEST_SESSION|SYNTHETIC PRIVATE CONTENT|synthetic-workspace/);
    const nativeCommand = join(nativeRoot, "command.json");
    const { writeFile, access } = await import("node:fs/promises");
    await writeFile(nativeCommand, JSON.stringify({
      id: "4ac65de1-e1f5-40f8-821a-bd47caf3ebc4", kind: "sync", createdAt: Date.now()
    }), { mode: 0o600 });
    await evaluate("chrome.alarms.create('chatgpt-stats-mac-command', { when: Date.now() + 500 })");
    await until(async () => {
      try { await access(nativeCommand); return false; }
      catch (error) { if (error.code === "ENOENT") return true; throw error; }
    }, "Chrome did not acknowledge the Mac sync command.", 45_000);
    console.log("Chrome ↔ Swift: metadata snapshot and manual command verified.");
  }
  assert.equal(pageLoads, 1, "Native command reloaded the existing ChatGPT page");
  console.log("Chrome rescan and exports passed.");
  await chrome.close();

  chrome = await launch();
  const installed = await chrome.call("Extensions.getExtensions");
  if (!installed.extensions.some(item => item.id === id)) {
    // DevTools may load an unpacked extension only for its current debugging session.
    // Reuse exactly the same unpacked path so the Chrome extension origin is stable.
    const reloaded = await chrome.call("Extensions.loadUnpacked", { path: extension });
    assert.equal(reloaded.id, id);
  }
  const resumedDash = await chrome.tab(dashboardUrl);
  try {
    await until(() => chrome.evalIn(resumedDash, "document.getElementById('stat-all')?.textContent === '4'"),
      "Stored totals did not survive Chrome restart.", 10_000);
  } catch (error) {
    console.error(await chrome.evalIn(resumedDash, "({ url:location.href, title:document.title, all:document.getElementById('stat-all')?.textContent, error:document.getElementById('sync-error')?.textContent, hasChrome:!!globalThis.chrome?.runtime })"));
    throw error;
  }
  console.log("Chrome: install, mocked tab sync, detail, rescan, CSV/JSON and persistent totals verified.");
} finally {
  if (chrome) await chrome.close().catch(() => {});
  await rm(profile, { recursive:true, force:true, maxRetries:4, retryDelay:200 });
}
