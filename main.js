/*!
 * OrbSniper v1.7.0 - Discord Orb farmer (GUI)
 * Copyright (c) 2026 synaps_ss - tg: @synaps_ss
 * Licensed under MIT.
 */

const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net: webNet, screen, shell } = require("electron");

const DONATE_ADDRESS = "TJXGAkovUoA2z9C7mWBiB9SGLVQu6oSsf";
const { execFile, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const net = require("net");
const crypto = require("crypto");
const WebSocket = require("ws");

const VERSION = "1.7.0";

// 9222 is the conventional CDP port, which is exactly why it is so often taken
// by some other Electron app. We try it first and fall back to a free one.
const DEFAULT_PORT = 9222;
const PORT_RANGE_END = 9260;

const EVENT_TAG = "__ORBSNIPER__";
const ALIVE_TIMEOUT_MS = 90 * 1000;       // no engine event for this long -> look into it
const WINDOW_TIMEOUT_MS = 90 * 1000;      // Discord never opened the debug port
const UPDATE_TIMEOUT_MS = 3 * 60 * 1000;  // port is up, Discord still loading or updating
const SIGNIN_TIMEOUT_MS = 10 * 60 * 1000; // the sign-in screen is up, someone is typing
const READY_TIMEOUT_MS = 2 * 60 * 1000;   // page found, Discord's code not loaded yet
const INJECT_TIMEOUT_MS = 45 * 1000;      // the engine may first wait out an older one
const RECONNECT_MS = 60 * 1000;           // Discord restarts (updates) are survivable
const MAX_RETRIES = 10;                   // reloads/reconnects in a row without a live engine

// Both control objects: an engine that is still waiting for an older one to
// finish lives on __ORB_NEXT__ and would otherwise miss the stop.
const STOP_ENGINE = "window.__ORB__ && (window.__ORB__.stop = true);" +
  "window.__ORB_NEXT__ && (window.__ORB_NEXT__.stop = true); true";

let win = null;
let quitting = false;
let runSeq = 0;
const state = {
  running: false,
  run: 0,               // id of the current run, 0 = none
  link: null,           // { ws, nextId, pending, attempt } - the CDP connection
  goodbye: null,        // a connection that is still delivering its stop
  port: 0,
  branch: null,         // the Discord branch this session works with
  session: "",
  injected: false,
  retries: 0,
  watchdog: null,
  lastEventAt: 0,
  silences: 0,
  phase: "",
  tally: null
};

// ---------- UI helpers ----------
function send(channel, payload) {
  // A window that is closing or whose renderer just died throws here.
  try { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); } catch (_) {}
}
function uiLog(msg) { send("sniper:log", msg); }
function say(key, level, ...args) { send("sniper:say", { key, level, args }); }
function phase(p) {
  if (state.phase === p) return;
  state.phase = p;
  send("sniper:phase", p);
}
function setRunning(v) { state.running = v; send("sniper:running", v); }

// ---------- runs ----------
// Every Start and Repair gets its own id. Stop, a failure and quitting clear
// it, and step() throws as soon as the id is no longer current, so a run that
// was cancelled in the middle of an await can never go on to close or launch
// Discord, and two runs can never overlap.
class Cancelled extends Error {}

function beginRun() {
  state.run = ++runSeq;
  state.retries = 0;
  state.phase = "";
  state.tally = null;
  setRunning(true);
  startWatchdog();
  return state.run;
}
function endRun() {
  state.run = 0;
  clearInterval(state.watchdog);
  state.watchdog = null;
  stopEngine();
  setRunning(false);
}
const live = (run) => run !== 0 && state.run === run;
async function step(run, promise) {
  const value = await promise;
  if (!live(run)) throw new Cancelled();
  return value;
}

// Every failure path must go through here. Leaving state.running true was what
// wedged the UI: the Start button stayed disabled and runFlow() returned early
// on its own guard forever after.
function fail(key, level, ...args) {
  if (key) say(key, level || "err", ...args);
  phase("error");
  endRun();
}

function runFailed(run, e) {
  if (e instanceof Cancelled || !live(run)) return;
  uiLog("[!] Fatal: " + ((e && e.message) || e));
  fail(null);
}

// A bug in the launcher itself: show it, and never leave the window stuck on
// "running". Without a window there is nowhere to show it but a message box.
function onBug(e) {
  if (e && e.code === "EPIPE") return;   // our own stderr is gone, logging would loop
  console.error(e);
  if (win || quitting) {
    uiLog("[!] Internal error: " + ((e && e.message) || e));
    if (state.running) fail(null);
    return;
  }
  dialog.showErrorBox("OrbSniper", String((e && e.stack) || e));
  app.exit(1);
}
process.on("uncaughtException", onBug);
process.on("unhandledRejection", onBug);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Windows helpers ----------
// Full paths, because a broken PATH is a real thing on other people's machines
// and "tasklist" alone then resolves to nothing.
const SYS32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const sysExe = (name) => {
  const full = path.join(SYS32, name);
  return fs.existsSync(full) ? full : path.basename(name);
};

// Asynchronous on purpose: tasklist and PowerShell can take seconds on a busy
// machine, and the window would be frozen for all of them.
function runTool(name, args) {
  return new Promise((resolve) => {
    try {
      execFile(sysExe(name), args, {
        encoding: "utf8", windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024
      }, (err, stdout) => resolve({ ok: !err, code: err ? err.code : 0, out: String(stdout || "") }));
    } catch (_) { resolve({ ok: false, code: -1, out: "" }); }
  });
}

// Windows PowerShell answers in the OEM codepage by default, which garbles a
// path with Cyrillic in it.
function powershell(command) {
  return runTool("WindowsPowerShell\\v1.0\\powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " + command
  ]);
}

// Are we elevated? High Mandatory Level means "as administrator".
async function isElevated() {
  return (await runTool("whoami.exe", ["/groups"])).out.includes("S-1-16-12288");
}

// [{ name, pid }], or null when Windows would not tell. That is not the same
// as "nothing is running".
async function processList() {
  const parse = (out) => out.split("\n")
    .map((line) => line.match(/^"?([^",]+)"?,"?(\d+)/))
    .filter(Boolean)
    .map((m) => ({ name: m[1], pid: parseInt(m[2], 10) }));

  let list = parse((await runTool("tasklist.exe", ["/FO", "CSV", "/NH"])).out);
  if (!list.length) {
    list = parse((await powershell("Get-Process | ForEach-Object { $_.Name + '.exe,' + $_.Id }")).out);
  }
  return list.length ? list : null;
}

async function discordPids(branch) {
  const list = await processList();
  return list && list.filter((p) => branchOf(p.name) === branch).map((p) => p.pid);
}

// Name of the program listening on a port, "" if unknown. A listener is told
// by its empty remote address: the word LISTENING is translated on some
// Windows versions.
async function portOwner(port) {
  const { out } = await runTool("netstat.exe", ["-ano", "-p", "TCP"]);
  for (const line of out.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4 || !parts[1].endsWith(":" + port) || !parts[2].endsWith(":0")) continue;
    const pid = parseInt(parts[parts.length - 1], 10);
    const owner = (await processList() || []).find((p) => p.pid === pid);
    return owner ? owner.name : "";
  }
  return "";
}

// ---------- finding Discord ----------
// Each branch is a separate program with its own process name and settings
// folder. Only the one we work with may ever be closed.
const BRANCHES = [
  { name: "Discord", exe: "Discord.exe", settings: "discord" },
  { name: "DiscordPTB", exe: "DiscordPTB.exe", settings: "discordptb" },
  { name: "DiscordCanary", exe: "DiscordCanary.exe", settings: "discordcanary" },
  { name: "DiscordDevelopment", exe: "DiscordDevelopment.exe", settings: "discorddevelopment" }
];
const branchOf = (exeName) =>
  BRANCHES.find((b) => b.exe.toLowerCase() === String(exeName).toLowerCase()) || null;

// Discord keeps every installed build in its own app-<version> folder and does
// not always delete the old ones. The previous version matched /app-(\d+)/,
// which captures "1" out of "app-1.0.9253" for every folder alike, so the
// comparator always returned 0 and the FIRST one alphabetically won - usually
// the oldest build, which then just hands off to the updater and never opens
// the debug port. This compares real version tuples.
function versionTuple(name) {
  const m = String(name).match(/app-([\d.]+)/);
  if (!m) return [0];
  return m[1].split(".").map((n) => parseInt(n, 10) || 0);
}
function compareVersions(a, b) {
  const va = versionTuple(a);
  const vb = versionTuple(b);
  for (let i = 0; i < Math.max(va.length, vb.length); i++) {
    const d = (vb[i] || 0) - (va[i] || 0);
    if (d) return d;
  }
  return 0;
}

// The newest complete app-<version> build in an install folder.
function newestBuild(root, branch) {
  let entries = [];
  try { entries = fs.readdirSync(root); } catch (_) { return null; }
  const builds = entries
    .filter((e) => /^app-\d/.test(e))
    .sort(compareVersions)
    .map((e) => path.join(root, e))
    .filter((dir) => fs.existsSync(path.join(dir, branch.exe)));
  const dir = builds.find((d) => fs.existsSync(path.join(d, "resources"))) || builds[0];
  return dir ? path.join(dir, branch.exe) : null;
}

// Where a running Discord lives: the most reliable answer there is, and it
// covers installs in places we would never guess. Not necessarily the build to
// launch, though. After a background update the running one is already the old
// one; started again, it hands over to the new build and the port is lost.
async function runningDiscordExe(branch) {
  const { out } = await powershell(
    `(Get-Process -Name ${branch.name} -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path)`
  );
  const exe = out.trim();
  if (!exe || !fs.existsSync(exe)) return null;
  const dir = path.dirname(exe);
  const newest = newestBuild(path.dirname(dir), branch) || newestBuild(dir, branch);
  if (newest) return newest;
  // Discord's updater also installs a rewritten client into phoenix-<version>
  // folders. It is laid out differently and OrbSniper was never made for it.
  if (/^phoenix-/i.test(path.basename(dir))) {
    uiLog("[!] Only the new phoenix build of Discord was found, OrbSniper needs the app-* one: " + dir);
    return null;
  }
  return exe;
}

// Via the environment rather than homedir()+"AppData": a redirected or
// OneDrive-backed profile breaks the hardcoded path and the app then claims
// Discord is not installed.
function installedDiscordExe(branch) {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const roots = [localAppData, process.env.ProgramFiles, process.env["ProgramFiles(x86)"], "C:\\Program Files"];
  for (const root of roots) {
    if (!root) continue;
    const newest = newestBuild(path.join(root, branch.name), branch);
    if (newest) return newest;
    const plain = path.join(root, branch.name, branch.exe);
    // Under AppData that file is only Discord's own launcher, not the client.
    if (root !== localAppData && fs.existsSync(plain)) return plain;
  }
  return null;
}

// Every Discord branch, not just stable. The one already in use in this
// session comes first, then whatever is running, then whatever is installed.
async function findDiscord() {
  const list = await processList() || [];
  const running = BRANCHES.filter((b) => list.some((p) => branchOf(p.name) === b));
  const order = new Set([...(state.branch ? [state.branch] : []), ...running, ...BRANCHES]);
  for (const branch of order) {
    const exe = (running.includes(branch) && await runningDiscordExe(branch)) || installedDiscordExe(branch);
    if (exe) return { exe, branch };
  }
  return null;
}

function manualCommand(exe, port) {
  return `"${exe}" --remote-debugging-port=${port}`;
}

// ---------- Discord settings ----------
function discordSettingsPath(branch) {
  const roaming = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(roaming, branch.settings, "settings.json");
}

// Writes one flag into Discord's settings. If the file cannot be parsed we
// leave it alone instead of replacing the user's whole configuration with a
// single key. The backup is taken only when the file is about to change, so a
// second run does not overwrite the original with our own version, and the new
// file replaces the old one in one move: a crash cannot leave half of it.
function enableDevTools(branch) {
  const FLAG = "DANGEROUS_ENABLE_DEVTOOLS_ONLY_ENABLE_IF_YOU_KNOW_WHAT_YOURE_DOING";
  try {
    const settingsPath = discordSettingsPath(branch);
    let settings = {};
    let raw = null;
    if (fs.existsSync(settingsPath)) {
      raw = fs.readFileSync(settingsPath, "utf8");
      try {
        settings = JSON.parse(raw.replace(/^\uFEFF/, ""));
      } catch (_) {
        say("l_settings_odd", "warn");
        return;
      }
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) return;
    }
    if (settings[FLAG] === true) return;
    settings[FLAG] = true;
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    if (raw !== null) fs.writeFileSync(settingsPath + ".orbsniper.bak", raw);
    const fresh = settingsPath + ".orbsniper.tmp";
    fs.writeFileSync(fresh, JSON.stringify(settings, null, 2));
    fs.renameSync(fresh, settingsPath);
  } catch (e) {
    uiLog("[!] Discord settings were not changed: " + e.message);
  }
}

function settingsWritable(branch) {
  try {
    const dir = path.dirname(discordSettingsPath(branch));
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, ".orbsniper-probe");
    fs.writeFileSync(probe, "1");
    fs.unlinkSync(probe);
    return true;
  } catch (_) { return false; }
}

// ---------- ports ----------
function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

// Remembering the port means a Discord we started earlier is still reachable
// after the launcher is restarted.
function portFile() {
  try { return path.join(app.getPath("userData"), "port.json"); } catch (_) { return null; }
}
function rememberPort(port) {
  try { const f = portFile(); if (f) fs.writeFileSync(f, JSON.stringify({ port })); } catch (_) {}
}
function rememberedPort() {
  try {
    const f = portFile();
    if (!f || !fs.existsSync(f)) return 0;
    const p = JSON.parse(fs.readFileSync(f, "utf8")).port;
    return Number.isInteger(p) ? p : 0;
  } catch (_) { return 0; }
}

// A port held by something that is not Discord is no longer fatal: we simply
// use a different one. That alone fixes a whole class of "works for you, not
// for me" reports, because 9222 is the default for every other Electron app.
// Held by the very Discord we are about to restart, it will be free by then.
async function choosePort(branch) {
  if (await portFree(DEFAULT_PORT)) return DEFAULT_PORT;
  if (branch && branchOf(await portOwner(DEFAULT_PORT)) === branch) return DEFAULT_PORT;
  for (let p = DEFAULT_PORT + 1; p <= PORT_RANGE_END; p++) {
    if (await portFree(p)) return p;
  }
  return 0;
}

// ---------- CDP discovery ----------
async function fetchLocal(port, route, timeoutMs) {
  try {
    // The signal also covers reading the body: a program that answers the
    // headers and then goes quiet must not hang the run.
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok ? await res.json() : null;
  } catch (_) { return null; }
}

// The pages behind a debug port, or null if there is no debug port. Anything
// can be listening there, so only well-formed entries get through.
async function fetchTargets(port, timeoutMs = 2500) {
  const list = await fetchLocal(port, "/json", timeoutMs);
  if (!Array.isArray(list)) return null;
  return list.filter((t) => t && typeof t.url === "string" && typeof t.type === "string");
}

function discordPath(url) {
  try {
    const u = new URL(url);
    return /(^|\.)discord(app)?\.com$/.test(u.hostname) ? u.pathname : "";
  } catch (_) { return ""; }
}

// The main window is not always on a chat: the client may have been left in
// the shop or on the quests page.
const MAIN_PAGE = /^\/(app|channels|quest-home|shop|store|discovery|guild-discovery|library|activities|message-requests|family-center)(\/|$)/;
const SIGNIN_PAGE = /^\/(login|register|verify|reset|authorize-ip)(\/|$)/;

const mainPageOf = (targets) => (targets || []).find((t) =>
  t.type === "page" &&
  /^ws:\/\/[^/]+\/devtools\//.test(String(t.webSocketDebuggerUrl)) &&
  MAIN_PAGE.test(discordPath(t.url))) || null;
const onSignIn = (targets) =>
  (targets || []).some((t) => t.type === "page" && SIGNIN_PAGE.test(discordPath(t.url)));

// For the log: what is open instead of Discord's window. Host and path only -
// the rest of an address can hold things nobody should paste into a chat.
function pageNames(targets) {
  const names = targets.filter((t) => t.type === "page").map((t) => {
    try {
      const u = new URL(t.url);
      if (u.protocol === "file:") return "file:" + u.pathname.split("/").pop();
      if (!u.host) return u.protocol + (u.protocol === "about:" ? u.pathname : "");
      return (u.host + u.pathname).slice(0, 80);
    } catch (_) { return "?"; }
  });
  return [...new Set(names)].slice(0, 6).join(", ");
}

// An open discord.com tab in a browser with remote debugging on looks just
// like the client from here, but quests do not run in it.
async function isDesktopClient(port, owner) {
  if (!owner || branchOf(owner)) return true;
  const version = await fetchLocal(port, "/json/version", 2500);
  return /electron|discord/i.test(String(version && version["User-Agent"]));
}

// Is a usable Discord already sitting on one of the ports we might have used?
// page is null when it is there but nobody has signed in yet.
async function probeExisting() {
  for (const port of new Set([state.port, rememberedPort(), DEFAULT_PORT])) {
    if (!port) continue;
    const targets = await fetchTargets(port);
    const page = mainPageOf(targets);
    if (!page && !onSignIn(targets)) continue;
    const owner = await portOwner(port);
    if (await isDesktopClient(port, owner)) return { port, page, branch: branchOf(owner) };
  }
  return null;
}

// Waits until Discord's window is there. Resolves to one of
//   { page }        ready to connect
//   { exited }      Discord quit and nothing replaced it
//   { handedOver }  Discord restarted itself without our port
//   { pages }       gave up; what was open instead, "" if the port never answered
async function waitForMainPage(run, port, branch, child) {
  const started = Date.now();
  let sawPort = false;
  let signIn = false;
  let pages = "";
  let lastNotice = 0;
  let gone = 0;
  let replaced = 0;

  for (;;) {
    const targets = await step(run, fetchTargets(port, 2000));
    const waitedMs = Date.now() - started;
    const waited = Math.round(waitedMs / 1000);

    if (targets) {
      gone = replaced = 0;
      if (!sawPort) {
        sawPort = true;
        say("l_portup", "ok", String(targets.filter((t) => t.type === "page").length));
      }
      const page = mainPageOf(targets);
      if (page) return { page };
      signIn = onSignIn(targets);
      pages = pageNames(targets) || pages;
    } else if (child && child.exited) {
      // An update restarts Discord without any arguments: the new one runs but
      // has no port. Give a slow start a few rounds before deciding.
      const pids = await step(run, discordPids(branch));
      if (pids && pids.length) { gone = 0; replaced++; } else { replaced = 0; gone++; }
      if (replaced >= 8) return { handedOver: true };
      if (gone >= 6) return { exited: true };
    }

    if (waitedMs > (signIn ? SIGNIN_TIMEOUT_MS : sawPort ? UPDATE_TIMEOUT_MS : WINDOW_TIMEOUT_MS)) return { pages };
    if (waited - lastNotice >= (signIn ? 30 : 10)) {
      lastNotice = waited;
      if (signIn) say("l_waitlogin", "warn");
      else say("l_waiting", "info", String(waited));
    }
    await step(run, sleep(1500));
  }
}

// ---------- killing / launching ----------
// Returns { ok, denied }.
//
// "denied" used to be decided by matching the words "Access is denied" in
// taskkill's output. On a non-English Windows that output arrives in the OEM
// codepage while it is read as UTF-8, so the match never fired and the hint
// about administrator rights was never shown. Survival of the process after
// several attempts is both language-independent and more honest.
//
// No /T: the tree under Discord includes whatever was opened from it, such as
// the browser a link was clicked into, or OrbSniper itself.
async function killDiscordAndWait(run, branch, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1; Date.now() < deadline; attempt++) {
    const pids = await step(run, discordPids(branch));
    if (pids && !pids.length) return { ok: true, denied: false };

    const res = await step(run, runTool("taskkill.exe", ["/F", "/IM", branch.exe]));
    if (!pids && res.code === 128) return { ok: true, denied: false };   // 128: no such process
    if (attempt > 2) {
      for (const pid of pids || []) await step(run, runTool("taskkill.exe", ["/F", "/PID", String(pid)]));
    }
    await step(run, sleep(700));
  }
  const left = await step(run, discordPids(branch));
  const alive = !left || left.length > 0;
  return { ok: !alive, denied: alive && !(await step(run, isElevated())) };
}

// Resolves to { ok: false, why } or, once started, to { ok: true, exited, code }
// where the last two are filled in if Discord quits later. spawn() reports a
// missing or blocked file through an event, not by throwing.
function launchDiscord(exe, port) {
  return new Promise((resolve) => {
    const failed = (e) => resolve({ ok: false, why: (e && e.message) || String(e) });
    try {
      // Started in its own folder: Discord would otherwise keep ours (the
      // unpacked build in the cache) locked for as long as it runs.
      const child = spawn(exe, [`--remote-debugging-port=${port}`], {
        cwd: path.dirname(exe), detached: true, stdio: "ignore", windowsHide: false
      });
      const started = { ok: true, exited: false, code: null };
      child.on("error", failed);
      child.on("exit", (code) => { started.exited = true; started.code = code; });
      child.on("spawn", () => { child.unref(); resolve(started); });
    } catch (e) { failed(e); }
  });
}

// ---------- CDP session ----------
// Resolves to the CDP result, or null if there was none: an error, a closed
// socket or no answer in time. It always settles, so nothing can wait forever.
function cdp(link, method, params, timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (!link || link.ws.readyState !== WebSocket.OPEN) { resolve(null); return; }
    const id = ++link.nextId;
    const settle = (result) => {
      clearTimeout(timer);
      link.pending.delete(id);
      resolve(result || null);
    };
    const timer = setTimeout(settle, timeoutMs);
    link.pending.set(id, settle);
    try { link.ws.send(JSON.stringify({ id, method, params: params || {} })); }
    catch (_) { settle(null); }
  });
}
function evalInPage(link, expression, timeoutMs) {
  return cdp(link, "Runtime.evaluate", { expression, returnByValue: true }, timeoutMs);
}
async function valueInPage(link, expression) {
  const r = await evalInPage(link, expression);
  return r && r.result ? r.result.value : undefined;
}
// true / false, or undefined when the page did not answer at all.
const engineAlive = (link, session) => valueInPage(link,
  `!!(window.__ORB__ && window.__ORB__.session === ${JSON.stringify(session)} && window.__ORB__.alive === true)`);

// From "the page exists" to "the engine runs in it". A page reload starts this
// over; the newer attempt makes the older one stop at its next check.
async function bringUp(run, link) {
  const attempt = link.attempt = {};
  const mine = (value) => {
    if (!live(run) || state.link !== link || link.attempt !== attempt) throw new Cancelled();
    return value;
  };
  state.injected = false;
  state.session = "";

  try {
    const started = Date.now();
    for (let lastNotice = 0; ;) {
      const page = mine(await valueInPage(link,
        "({ ready: typeof webpackChunkdiscord_app !== 'undefined', path: location.pathname })")) || {};
      const signIn = SIGNIN_PAGE.test(page.path || "");
      if (page.ready && !signIn) break;
      const waited = Date.now() - started;
      if (waited > (signIn ? SIGNIN_TIMEOUT_MS : READY_TIMEOUT_MS)) { fail("l_notready", "err"); return; }
      if (signIn && waited - lastNotice >= 15000) { lastNotice = waited; say("l_waitlogin", "warn"); }
      mine(await sleep(1000));
    }

    const session = crypto.randomUUID();
    const code = fs.readFileSync(path.join(__dirname, "quest.js"), "utf8").replace("__ORB_SESSION__", session);
    state.session = session;
    say("l_injecting", "info");
    const result = mine(await evalInPage(link, code, 20000));
    const ex = result && result.exceptionDetails;
    if (ex) {
      const why = (ex.exception && ex.exception.description) || ex.text || "unknown";
      fail("l_injectfail", "err", String(why).split("\n")[0]);
      return;
    }

    // Sending the script is not the same as it running. The engine reports its
    // own session id back; anything else means we are not actually farming. An
    // engine from before a quick Stop and Start can take 20 seconds to let go.
    const deadline = Date.now() + INJECT_TIMEOUT_MS;
    while (mine(await engineAlive(link, session)) !== true) {
      if (Date.now() > deadline) { fail("l_injectdead", "err"); return; }
      mine(await sleep(1000));
    }
    state.injected = true;
    state.retries = 0;
    state.silences = 0;
    state.lastEventAt = Date.now();
    phase("farming");
    say("l_injected_ok", "ok");
  } catch (e) {
    if (e instanceof Cancelled) return;
    fail("l_injectfail", "err", String((e && e.message) || e));
  }
}

function reinject(run, link) {
  if (state.injected) say("l_reinject", "warn");
  if (++state.retries > MAX_RETRIES) { fail("l_notready", "err"); return; }
  bringUp(run, link);
}

function handleEngineEvent(e) {
  // Ignore leftovers from an evicted watcher: its proof of life is not ours.
  if (!e || !state.session || e.s !== state.session) return;
  state.lastEventAt = Date.now();
  state.silences = 0;

  switch (e.ev) {
    case "started":
      phase("farming");
      break;
    case "tally":
      state.tally = { total: e.total, done: e.done, left: e.left, manual: e.manual };
      send("sniper:tally", state.tally);
      return;
    case "progress":
      send("sniper:progress", { quest: e.quest, task: e.task, done: e.done, need: e.need, elapsed: e.elapsed });
      return;
    case "all_done":
      send("sniper:done", { done: e.done, manual: e.manual });
      break;
    // All of these mean the engine has stopped for good. Without them the
    // launcher kept believing a run was alive and re-injected on the
    // proof-of-life timeout, forever.
    case "modules_failed":
    case "api_unusable":
    case "crashed":
    case "dup":
      send("sniper:event", e);
      fail(null);
      return;
    case "alive":
      return;
    default:
      break;
  }
  send("sniper:event", e);
}

function onCdpMessage(run, link, data) {
  let msg;
  try { msg = JSON.parse(data.toString()); } catch (_) { return; }
  if (!msg) return;

  if (msg.id) {
    const settle = link.pending.get(msg.id);
    if (settle) settle(msg.result);
    return;
  }
  if (!live(run) || state.link !== link) return;

  if (msg.method === "Runtime.consoleAPICalled") {
    const first = msg.params && msg.params.args && msg.params.args[0];
    const text = first && first.value;
    if (typeof text !== "string" || !text.startsWith(EVENT_TAG)) return;
    let payload;
    try { payload = JSON.parse(text.slice(EVENT_TAG.length)); } catch (_) { return; }
    handleEngineEvent(payload);
    return;
  }

  // The page reloaded (Discord updated itself, or the user hit Ctrl+R): the
  // engine went with it, so put it back instead of pretending to farm.
  if (msg.method === "Runtime.executionContextsCleared") {
    reinject(run, link);
    return;
  }
  // Also fires at the end of the very first load, with the engine already in.
  if (msg.method === "Page.loadEventFired" && state.injected) {
    engineAlive(link, state.session).then((alive) => {
      if (alive === false && live(run) && state.link === link && state.injected) reinject(run, link);
    });
  }
}

function connect(run, port, target) {
  state.port = port;
  rememberPort(port);

  const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false, handshakeTimeout: 10000 });
  const link = { ws, nextId: 0, pending: new Map(), attempt: null };
  state.link = link;
  state.injected = false;
  state.session = "";

  ws.on("open", () => {
    cdp(link, "Runtime.enable");
    cdp(link, "Page.enable");
    bringUp(run, link);
  });
  ws.on("message", (data) => onCdpMessage(run, link, data));
  ws.on("close", () => {
    for (const settle of [...link.pending.values()]) settle(null);
    if (state.link !== link) return;
    state.link = null;
    state.injected = false;
    if (!live(run)) return;
    say("l_disconnected", "warn");
    reconnect(run);
  });
  ws.on("error", (e) => { if (state.link === link) uiLog("[!] WebSocket error: " + e.message); });
}

// Discord updates itself regularly, and an update restarts the client. That
// used to end the session silently with the UI still showing "farming".
async function reconnect(run) {
  try {
    phase("waiting");
    if (++state.retries > MAX_RETRIES) { fail("l_lost", "err"); return; }
    const last = Date.now() + SIGNIN_TIMEOUT_MS;
    let deadline = Date.now() + RECONNECT_MS;
    while (Date.now() < Math.min(deadline, last)) {
      await step(run, sleep(3000));
      const found = await step(run, probeExisting());
      if (found && found.page) {
        say("l_reconnected", "ok");
        phase("connecting");
        connect(run, found.port, found.page);
        return;
      }
      // Discord is back but still on its splash or sign-in screen.
      if (found || await step(run, fetchTargets(state.port))) deadline = Date.now() + RECONNECT_MS;
    }
    fail("l_lost", "err");
  } catch (e) { runFailed(run, e); }
}

// Catches the case where the socket stays open but the engine is gone, or the
// page behind it no longer answers.
function startWatchdog() {
  clearInterval(state.watchdog);
  state.watchdog = setInterval(async () => {
    const { run, link } = state;
    const quiet = () => Date.now() - state.lastEventAt >= ALIVE_TIMEOUT_MS;
    if (!link || !state.injected || !quiet()) return;
    const alive = await engineAlive(link, state.session);
    if (!live(run) || state.link !== link || !state.injected || !quiet()) return;
    if (alive === undefined) { link.ws.terminate(); return; }   // its "close" reconnects
    // Alive but silent is normal right after the computer wakes up. Once.
    if (alive && ++state.silences < 2) { state.lastEventAt = Date.now() - ALIVE_TIMEOUT_MS / 2; return; }
    reinject(run, link);
  }, 15000);
}

// Tells the engine to stop, then closes the connection. The socket goes only
// after the page has confirmed the flag, or had its chance to.
function stopEngine() {
  const link = state.link;
  state.link = null;
  state.injected = false;
  state.session = "";
  if (!link) return;

  const { ws } = link;
  const bye = evalInPage(link, STOP_ENGINE, 700).then(() => {
    ws.removeAllListeners();
    ws.on("error", () => {});   // closing a half-open socket reports an error
    for (const settle of [...link.pending.values()]) settle(null);
    try { ws.close(); } catch (_) {}
    setTimeout(() => { try { ws.terminate(); } catch (_) {} }, 1000);
    if (state.goodbye === bye) state.goodbye = null;
  });
  state.goodbye = bye;
}

// ---------- preflight ----------
// Through Chromium's network stack, so that a system proxy (how many VPN
// clients work) is used here the same way Discord uses it.
async function canReachDiscord() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await webNet.fetch("https://discord.com/api/v9/gateway", { signal: AbortSignal.timeout(7000) });
      if (res.status < 500) return true;
    } catch (_) {}
  }
  return false;
}

async function preflight(run) {
  say("chk_start", "info");
  let fatal = false;

  const found = await step(run, findDiscord());
  if (found) say("chk_discord_ok", "ok", found.exe);
  else { say("chk_discord_missing", "err"); fatal = true; }

  if (await step(run, isElevated())) say("chk_elevated", "ok");
  if (found) {
    if (settingsWritable(found.branch)) say("chk_settings_ok", "ok");
    else { say("chk_settings_fail", "err"); fatal = true; }
  }

  const port = await step(run, choosePort(found && found.branch));
  if (!port) { say("chk_port_none", "err"); fatal = true; }
  else if (port === DEFAULT_PORT) say("chk_port_free", "ok", String(port));
  else say("chk_port_alt", "ok", String(port));   // taken by someone else: not our problem any more

  if (await step(run, canReachDiscord())) say("chk_net_ok", "ok");
  else { say("chk_net_fail", "err"); fatal = true; }

  if (fatal) { say("chk_stop", "err"); return null; }
  say("chk_pass", "ok");
  return { exe: found.exe, branch: found.branch, port };
}

// ---------- main flow ----------
async function closeDiscord(run, branch, timeoutMs) {
  const closed = await killDiscordAndWait(run, branch, timeoutMs);
  if (!closed.ok) say(closed.denied ? "l_killdenied" : "l_killfail", "err");
  return closed.ok;
}

function failWithCommand(exe, port) {
  say("l_manualcmd", "warn", manualCommand(exe, port));
  fail(null);
}

async function farm(run) {
  // Fast path first: a Discord already listening on a port we know needs no
  // restart at all, which skips every failure mode below.
  const existing = await step(run, probeExisting());
  if (existing) {
    if (existing.branch) state.branch = existing.branch;
    say("l_already", "ok");
    let { page } = existing;
    if (!page) {
      phase("waiting");
      page = (await waitForMainPage(run, existing.port, existing.branch, null)).page;
      if (!page) { fail("l_nowindow_help", "err"); return; }
    }
    phase("connecting");
    connect(run, existing.port, page);
    return;
  }

  const pre = await preflight(run);
  if (!pre) { fail(null); return; }
  const { branch, port } = pre;
  let { exe } = pre;
  state.branch = branch;

  for (let launches = 1; ; launches++) {
    // Only close Discord when it is actually running. If it is not we just
    // start it, and nothing has to be killed.
    const pids = await step(run, discordPids(branch));
    if (!pids || pids.length) {
      phase("closing");
      say("l_closing", "info");
      if (!(await closeDiscord(run, branch))) { failWithCommand(exe, port); return; }
      say("l_closed", "ok");
    }

    enableDevTools(branch);

    phase("launching");
    say("l_launching", "info");
    const child = await step(run, launchDiscord(exe, port));
    if (!child.ok) { say("l_launchfail", "err", child.why); failWithCommand(exe, port); return; }

    phase("waiting");
    const seen = await waitForMainPage(run, port, branch, child);
    if (seen.page) {
      phase("connecting");
      connect(run, port, seen.page);
      return;
    }
    if (seen.exited) {
      say("l_launchfail", "err", `${branch.exe}: exit code ${child.code}`);
      failWithCommand(exe, port);
      return;
    }
    // It updated itself while starting: start the new build instead, once.
    if (seen.handedOver && launches === 1) {
      const fresh = await step(run, findDiscord());
      if (fresh && fresh.branch === branch) exe = fresh.exe;
      continue;
    }
    if (seen.pages) say("l_pages", "warn", seen.pages);
    say("l_nowindow_help", "err");
    failWithCommand(exe, port);
    return;
  }
}

function runFlow() {
  if (state.running || quitting) return;
  const run = beginRun();
  farm(run).catch((e) => runFailed(run, e));
}

// ---------- stop / repair ----------
function stopFlow() { endRun(); }

ipcMain.handle("sniper:start", () => { runFlow(); return true; });

ipcMain.handle("sniper:repair", async () => {
  if (quitting) return false;
  stopFlow();
  const run = beginRun();
  say("l_repair_start", "info");
  try {
    const found = await step(run, findDiscord());
    if (found) {
      state.branch = found.branch;
      if (!(await closeDiscord(run, found.branch, 20000))) {
        failWithCommand(found.exe, state.port || rememberedPort() || DEFAULT_PORT);
        return false;
      }
    }
    say("l_repair_done", "ok");
    await step(run, sleep(800));
  } catch (e) {
    runFailed(run, e);
    return e instanceof Cancelled;   // stopped by the user is not a failure
  }
  farm(run).catch((e) => runFailed(run, e));
  return true;
});

ipcMain.handle("sniper:stop", () => { stopFlow(); return true; });
ipcMain.handle("sniper:skip", () => {
  evalInPage(state.link, "window.__ORB__ && (window.__ORB__.skip = true)");
  return true;
});
ipcMain.handle("app:copy", async (_e, text) => {
  // Another program can be holding the clipboard.
  try { await clipboard.writeText(String(text || "")); return true; } catch (_) { return false; }
});
ipcMain.handle("app:version", () => VERSION);
ipcMain.handle("app:donateAddress", () => DONATE_ADDRESS);
ipcMain.handle("app:open", async (_e, url) => {
  let u;
  try { u = new URL(String(url || "")); } catch (_) { return false; }
  if (u.protocol !== "https:") return false;   // https only
  try { await shell.openExternal(u.href); return true; } catch (_) { return false; }
});
ipcMain.handle("win:minimize", () => { if (win) win.minimize(); });
ipcMain.handle("win:close", () => { if (win) win.close(); });

// ---------- window placement ----------
// Adapted from OrbMiner (c) 2026 supertrio17, MIT - see NOTICE
const DEFAULT_WIDTH = 780;
const DEFAULT_HEIGHT = 740;
const MIN_SIZE = 600;

const windowFile = () => path.join(app.getPath("userData"), "window.json");

function readWindowState() {
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(windowFile(), "utf8")); } catch (_) {}
  if (!saved || ![saved.x, saved.y, saved.width, saved.height].every(Number.isFinite)) saved = null;

  // Enough of the title bar has to be on a screen that is still connected.
  const area = saved && screen.getAllDisplays().map((d) => d.workArea).find((a) =>
    saved.x < a.x + a.width - 80 && saved.x + saved.width > a.x + 80 &&
    saved.y < a.y + a.height - 40 && saved.y >= a.y - 8);
  const { width, height } = area || screen.getPrimaryDisplay().workArea;

  // Never larger than the screen: at 150% scaling a small laptop has less
  // room than our usual minimum, and the buttons would end up below the edge.
  const fit = (want, room) => Math.round(Math.min(Math.max(want, MIN_SIZE), room));
  const bounds = {
    width: fit(saved ? saved.width : DEFAULT_WIDTH, width),
    height: fit(saved ? saved.height : DEFAULT_HEIGHT, height),
    minWidth: Math.min(MIN_SIZE, width),
    minHeight: Math.min(MIN_SIZE, height)
  };
  if (area) { bounds.x = Math.round(saved.x); bounds.y = Math.round(saved.y); }
  return { bounds, maximized: !!area && saved.maximized === true };
}

function saveWindowState() {
  try {
    const { x, y, width, height } = win.getNormalBounds();
    fs.writeFileSync(windowFile(), JSON.stringify({ x, y, width, height, maximized: win.isMaximized() }));
  } catch (_) {}
}

// ---------- window ----------
function createWindow() {
  const placement = readWindowState();
  win = new BrowserWindow({
    ...placement.bounds,
    frame: false,
    resizable: true,
    // Shown straight away instead of on ready-to-show: the window is up a
    // good part of a second sooner, and painting it in the page's own
    // background colour means there is no white flash before the UI arrives.
    backgroundColor: "#06070a",
    icon: path.join(__dirname, "icon.ico"),
    show: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });
  if (placement.maximized) win.maximize();

  // The window shows one local page and nothing else.
  const page = win.webContents;
  page.setWindowOpenHandler(() => ({ action: "deny" }));
  page.on("will-navigate", (e) => e.preventDefault());
  page.session.setPermissionRequestHandler((_wc, _permission, done) => done(false));

  const loadPage = () => win.loadFile(path.join(__dirname, "renderer", "index.html")).catch(() => {});

  // However the page came to be loaded again, tell it where things stand.
  page.on("did-finish-load", () => {
    if (!state.running) return;
    send("sniper:running", true);
    if (state.phase) send("sniper:phase", state.phase);
    if (state.tally) send("sniper:tally", state.tally);
  });

  // A crashed page must not take the run down with it.
  let crashes = 0;
  page.on("render-process-gone", (_e, details) => {
    if (quitting || details.reason === "clean-exit") return;
    if (++crashes > 3) {
      dialog.showErrorBox("OrbSniper", "The window keeps crashing: " + details.reason);
      if (win) win.close();
      return;
    }
    page.once("did-finish-load", () => uiLog("[!] The window crashed and was reloaded: " + details.reason));
    loadPage();
  });
  loadPage();

  // Adapted from OrbMiner (c) 2026 supertrio17, MIT - see NOTICE
  // Closing the window ends the farming inside Discord too. The window goes
  // at once; the process stays for the moment it takes to deliver the stop.
  win.on("close", (e) => {
    if (!quitting) {
      quitting = true;
      saveWindowState();
      endRun();
      if (state.goodbye) state.goodbye.then(() => { if (win) win.destroy(); });
    }
    if (!state.goodbye) return;
    e.preventDefault();
    win.hide();
  });
  win.on("closed", () => { win = null; });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let reopen = false;
  app.on("second-instance", () => {
    if (quitting) {   // opened again in the moment it takes us to leave
      if (!reopen) { reopen = true; app.relaunch(); }
      return;
    }
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  // Electron's default menu is invisible here, but its shortcuts are not:
  // Ctrl+R would reload the window in the middle of a run.
  Menu.setApplicationMenu(null);
  app.whenReady().then(createWindow);
  app.on("window-all-closed", () => app.quit());
}
