/*!
 * OrbSniper - launcher behaviour checks
 * node test/launcher.js [path to another main.js]
 *
 * Runs main.js against a made-up Windows: its own processes, ports, files,
 * Discord window and clock. Nothing real is started, closed, read or written,
 * and minutes of waiting pass in milliseconds.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");

const MAIN = path.resolve(process.argv[2] || path.join(__dirname, "..", "main.js"));
const SOURCE = fs.readFileSync(MAIN, "utf8");
const win32 = path.win32;

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log("  ok   " + name); }
  catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.message ? e.message : e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

const LOCAL = "C:\\Users\\Вася Пупкин\\AppData\\Local";
const ROAMING = "C:\\Users\\Вася Пупкин\\AppData\\Roaming";
const FLAG = "DANGEROUS_ENABLE_DEVTOOLS_ONLY_ENABLE_IF_YOU_KNOW_WHAT_YOURE_DOING";

// Just enough of quest.js to follow the contract with the launcher: announce
// itself on __ORB_NEXT__, wait for the previous engine, then become __ORB__.
const ENGINE = `(async () => {
  const s = "__ORB_SESSION__";
  const emit = (o) => { o.s = s; console.log("__ORBSNIPER__" + JSON.stringify(o)); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ORB = { session: s, alive: true, stop: false, skip: false };
  window.engines.push(ORB);
  window.__ORB_NEXT__ = ORB;
  const beat = setInterval(() => { if (ORB.alive && !window.mute) emit({ ev: "alive" }); }, 30000);
  const prev = window.__ORB__;
  if (prev && prev.alive) prev.stop = true;
  while (window.__ORB__ && window.__ORB__.alive && !ORB.stop) await sleep(250);
  if (!ORB.stop && !window.stuck) {
    window.__ORB__ = ORB;
    window.__ORB_NEXT__ = null;
    emit({ ev: "started" });
  }
  while (!ORB.stop) await sleep(250);
  await sleep(window.letGoMs);
  ORB.alive = false;
  clearInterval(beat);
})();`;

// ---------- the world ----------
function makeWorld(opts = {}) {
  const w = {
    now: 1e12, timers: new Map(), timerId: 0, uncaught: [],
    procs: [{ name: "explorer.exe", pid: 10 }], nextPid: 1000,
    files: new Map(), ports: new Map(),
    killed: [], spawned: [], calls: [], kills: 0, said: [], sent: [], sockets: [],
    toolMs: 100, netMs: 100, brokenTools: new Set(),
    onSpawn: null, quits: 0, relaunches: 0, boxes: [], opened: [],
    displays: [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }]
  };
  Object.assign(w, opts);

  // ----- clock -----
  const setTimer = (fn, ms, every) => {
    const id = ++w.timerId;
    w.timers.set(id, { at: w.now + Math.max(0, ms || 0), fn, every: every ? Math.max(1, ms) : 0 });
    return id;
  };
  const clock = {
    setTimeout: (fn, ms) => setTimer(fn, ms, false),
    setInterval: (fn, ms) => setTimer(fn, ms, true),
    clearTimeout: (id) => { w.timers.delete(id); },
    clearInterval: (id) => { w.timers.delete(id); }
  };
  const settle = () => new Promise((r) => setImmediate(r));
  w.after = (ms) => new Promise((r) => clock.setTimeout(r, ms));
  w.pass = async (ms) => {
    const end = w.now + ms;
    for (;;) {
      await settle();
      let id = 0;
      let next = null;
      for (const [i, t] of w.timers) if (t.at <= end && (!next || t.at < next.at)) { id = i; next = t; }
      if (!next) break;
      w.now = Math.max(w.now, next.at);
      if (next.every) next.at = w.now + next.every; else w.timers.delete(id);
      try { next.fn(); } catch (e) { w.crash(e); }
    }
    w.now = end;
    await settle();
  };
  const processEvents = new EventEmitter();
  w.crash = (e) => { w.uncaught.push(e); processEvents.emit("uncaughtException", e); };

  // ----- files -----
  const key = (p) => win32.normalize(String(p)).toLowerCase();
  const missing = (p) => Object.assign(new Error("ENOENT: no such file or directory, open '" + p + "'"), { code: "ENOENT" });
  w.write = (p, text) => w.files.set(key(p), { path: win32.normalize(p), text });
  w.read = (p) => { const f = w.files.get(key(p)); return f ? f.text : undefined; };
  const isDir = (p) => [...w.files.keys()].some((k) => k.startsWith(key(p) + "\\"));
  const fakeFs = {
    existsSync: (p) => w.files.has(key(p)) || isDir(p),
    readFileSync: (p) => {
      if (String(p).endsWith("quest.js")) return ENGINE;
      if (!w.files.has(key(p))) throw missing(p);
      return w.read(p);
    },
    writeFileSync: (p, text) => { w.write(p, String(text)); },
    renameSync: (a, b) => { w.write(b, w.read(a)); w.files.delete(key(a)); },
    unlinkSync: (p) => { if (!w.files.delete(key(p))) throw missing(p); },
    mkdirSync: () => {},
    readdirSync: (p) => {
      if (!isDir(p)) throw missing(p);
      const names = [...w.files.values()]
        .filter((f) => f.path.toLowerCase().startsWith(key(p) + "\\"))
        .map((f) => f.path.slice(key(p).length + 1).split("\\")[0]);
      return [...new Set(names)].sort();
    }
  };
  for (const t of ["tasklist", "taskkill", "netstat", "whoami", "WindowsPowerShell\\v1.0\\powershell"]) {
    w.write("C:\\Windows\\System32\\" + t + ".exe", "");
  }

  // ----- programs -----
  w.install = (branch, version, root = LOCAL) => {
    const exe = `${root}\\${branch}\\app-${version}\\${branch}.exe`;
    w.write(exe, "");
    w.write(`${root}\\${branch}\\app-${version}\\resources\\app.asar`, "");
    return exe;
  };
  w.start = (exe) => {
    const p = { name: win32.basename(exe), pid: ++w.nextPid, exe };
    w.procs.push(p);
    return p;
  };
  w.running = (name) => w.procs.filter((p) => p.name === name).length;
  const end = (doomed) => {
    for (const p of doomed) {
      w.procs.splice(w.procs.indexOf(p), 1);
      for (const [port, o] of [...w.ports]) if (o.pid === p.pid) w.ports.delete(port);
      for (const s of w.sockets) if (s.page.pid === p.pid) s.drop();
    }
  };

  const tool = (file, args) => {   // [exit code, output]
    const name = win32.basename(file).replace(/\.exe$/i, "").toLowerCase();
    w.calls.push([name, ...args].join(" "));
    if (w.brokenTools.has(name)) return [1, ""];
    const after = (flag) => args[args.indexOf(flag) + 1];
    if (name === "tasklist") {
      const [, field, value] = (args.includes("/FI") ? after("/FI") : "").match(/^(\S+) eq (.+)$/) || [];
      const rows = w.procs.filter((p) => !field || (field === "PID" ? String(p.pid) === value : p.name === value));
      return [0, rows.map((p) => `"${p.name}","${p.pid}","Console","1","10 K"`).join("\r\n") + "\r\n"];
    }
    if (name === "taskkill") {
      const doomed = w.procs.filter((p) => args.includes("/IM") ? p.name === after("/IM") : String(p.pid) === after("/PID"));
      if (!doomed.length) return [128, ""];
      if (w.unkillable) return [1, ""];
      w.killed.push(...doomed.map((p) => p.name));
      end(doomed);
      return [0, ""];
    }
    if (name === "netstat") {   // in German on purpose: the state column is translated
      return [0, [...w.ports].map(([port, o]) =>
        `  TCP    127.0.0.1:${port}         0.0.0.0:0              ABHÖREN       ${o.pid}\r\n`).join("")];
    }
    if (name === "whoami") return [0, "S-1-16-8192"];
    if (name === "powershell") {
      const script = args[args.length - 1];
      const one = script.match(/Get-Process -Name (\w+)/);
      if (!one) return [0, w.procs.map((p) => `${p.name},${p.pid}`).join("\r\n")];
      const p = w.procs.find((x) => x.name === one[1] + ".exe");
      const exe = (p && p.exe) || "";
      return [0, script.includes("UTF8") ? exe : exe.replace(/[^\x00-\x7f]/g, "\ufffd")];
    }
    return [1, ""];
  };
  const childProcess = {
    execFile: (file, args, _o, cb) => {
      if (/taskkill/.test(file)) w.kills++;   // counted when asked for: it cannot be taken back
      clock.setTimeout(() => {
        const [code, out] = tool(file, args);
        cb(code ? Object.assign(new Error("exit " + code), { code }) : null, out, "");
      }, w.toolMs);
    },
    execFileSync: (file, args) => {
      if (/taskkill/.test(file)) w.kills++;
      const [code, out] = tool(file, args);
      if (code) throw Object.assign(new Error("exit " + code), { status: code });
      return out;
    },
    spawn: (exe, args, o) => {
      const child = new EventEmitter();
      child.unref = () => {};
      const port = Number((args.join(" ").match(/--remote-debugging-port=(\d+)/) || [])[1]) || 0;
      w.spawned.push({ exe, port, cwd: o && o.cwd });
      const n = w.spawned.length;
      clock.setTimeout(() => {
        if (w.spawnError) {
          child.emit("error", Object.assign(new Error("spawn " + exe + " " + w.spawnError), { code: w.spawnError }));
          return;
        }
        const proc = w.start(exe);
        child.quit = (code) => { end([proc]); child.emit("exit", code); };
        child.emit("spawn");
        (w.onSpawn || w.openDiscord)(proc, port, child, n);
      }, 20);
      return child;
    }
  };

  // ----- Discord's window -----
  w.newPage = (url, pid) => {
    const page = { url, pid, sockets: new Set() };
    page.load = (extra) => {
      const inner = page.win = Object.assign({ engines: [], letGoMs: 200, stuck: false, mute: false }, extra);
      const here = (fn) => () => { if (page.win === inner) fn(); };   // timers die with the page
      page.ctx = vm.createContext({
        window: inner,
        setTimeout: (f, ms) => clock.setTimeout(here(f), ms),
        setInterval: (f, ms) => clock.setInterval(here(f), ms),
        clearInterval: clock.clearInterval,
        console: { log: (t) => page.event("Runtime.consoleAPICalled", { args: [{ value: t }] }) },
        webpackChunkdiscord_app: []
      });
      Object.defineProperty(page.ctx, "location", { get: () => ({ pathname: new URL(page.url).pathname }) });
    };
    page.event = (method, params) => { for (const s of [...page.sockets]) s.deliver({ method, params }); };
    page.reload = (extra) => { page.load(extra); page.event("Runtime.executionContextsCleared", {}); };
    page.engine = () => page.win.engines.filter((e) => e.alive);
    page.load();
    return page;
  };
  w.listen = (port, pid, pages, extra) => w.ports.set(port, Object.assign({
    pid, pages, agent: "Chrome/140 discord/1.0.9999 Electron/40",
    body: () => pages.map((p, i) => ({ type: "page", url: p.url, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${i}` }))
  }, extra));
  // A Discord that is up and answering on a port, with its main window open.
  w.openDiscord = (proc, port) => {
    w.page = w.newPage("https://discord.com/channels/@me", proc.pid);
    w.listen(port, proc.pid, [w.page]);
  };

  class FakeSocket extends EventEmitter {
    constructor(url) {
      super();
      const m = /^ws:.*:(\d+)\/devtools\/page\/(\d+)/.exec(url);
      if (!m) throw new SyntaxError("Invalid URL: " + url);
      this.page = w.ports.get(Number(m[1])).pages[Number(m[2])];
      this.readyState = 0;
      w.sockets.push(this);
      clock.setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.page.sockets.add(this);
        this.emit("open");
      }, w.connectMs || 20);
    }
    deliver(msg) {
      clock.setTimeout(() => { if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(msg))); }, 1);
    }
    send(text) {
      const { id, method, params } = JSON.parse(text);
      if (this.page.frozen) return;
      if (method !== "Runtime.evaluate") { this.deliver({ id, result: {} }); return; }
      let result;
      try {
        const value = vm.runInContext(params.expression, this.page.ctx);
        const plain = value === undefined || typeof value.then === "function" ? undefined : JSON.parse(JSON.stringify(value));
        result = { result: { value: plain } };
      } catch (e) { result = { exceptionDetails: { text: String(e) } }; }
      this.deliver({ id, result });
    }
    drop() {
      if (this.readyState === 3) return;
      const early = this.readyState === 0;
      this.readyState = 3;
      this.page.sockets.delete(this);
      clock.setTimeout(() => {
        // The real ws does the same: closing before it opened is an error.
        if (early) this.emit("error", new Error("WebSocket was closed before the connection was established"));
        this.emit("close");
      }, 1);
    }
    close() { this.drop(); }
    terminate() { this.drop(); }
  }
  FakeSocket.OPEN = 1;

  // ----- network -----
  const fakeFetch = (url, o = {}) => new Promise((resolve, reject) => {
    const onAbort = (fn) => { if (o.signal) o.signal.addEventListener("abort", () => fn(new Error("aborted"))); };
    onAbort(reject);
    const u = new URL(url);
    if (u.hostname !== "127.0.0.1") { clock.setTimeout(() => resolve({ ok: true, status: 200 }), w.netMs); return; }
    clock.setTimeout(() => {
      const open = w.ports.get(Number(u.port));
      if (!open) { reject(new Error("ECONNREFUSED")); return; }
      if (open.status) { resolve({ ok: false, status: open.status, json: () => Promise.reject(new SyntaxError("not json")) }); return; }
      resolve({
        ok: true,
        status: 200,
        json: () => open.hangs
          ? new Promise((_r, no) => onAbort(no))
          : Promise.resolve(u.pathname === "/json/version" ? { "User-Agent": open.agent } : open.body())
      });
    }, 5);
  });
  class FakeServer extends EventEmitter {
    listen(port) { clock.setTimeout(() => this.emit(w.ports.has(port) ? "error" : "listening", new Error("EADDRINUSE")), 1); }
    close(cb) { clock.setTimeout(cb, 1); }
  }

  // ----- Electron -----
  class FakeWindow extends EventEmitter {
    constructor(o) {
      super();
      w.window = this;
      this.options = o;
      this.hidden = this.dead = false;
      this.bounds = { x: 570, y: 150, width: o.width, height: o.height };
      const page = this.webContents = new EventEmitter();
      page.send = (channel, payload) => {
        if (this.dead) throw new Error("Object has been destroyed");
        const data = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload));
        w.sent.push([channel, data]);
        if (channel === "sniper:say") w.said.push(data);
      };
      page.setWindowOpenHandler = (f) => { w.openHandler = f; };
      page.session = { setPermissionRequestHandler: () => {} };
    }
    setMenuBarVisibility() {}
    loadFile() { w.loads = (w.loads || 0) + 1; return Promise.resolve(); }
    isDestroyed() { return this.dead; }
    getNormalBounds() { return this.bounds; }
    isMaximized() { return false; }
    isMinimized() { return false; }
    hide() { this.hidden = true; }
    focus() {}
    close() {
      let stay = false;
      this.emit("close", { preventDefault: () => { stay = true; } });
      if (!stay) this.destroy();
    }
    destroy() {
      if (this.dead) return;
      this.dead = true;
      this.emit("closed");
      w.app.emit("window-all-closed");
    }
  }
  const handlers = {};
  w.app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(),
    getPath: () => ROAMING + "\\orbsniper",
    quit: () => { w.quits++; },
    exit: () => { w.quits++; },
    relaunch: () => { w.relaunches++; }
  });
  const electron = {
    app: w.app,
    BrowserWindow: FakeWindow,
    Menu: { setApplicationMenu: (m) => { w.menu = m; } },
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    clipboard: { writeText: () => (w.clipboardBusy ? Promise.reject(new Error("busy")) : Promise.resolve()) },
    shell: { openExternal: (u) => { w.opened.push(u); return Promise.resolve(); } },
    dialog: { showErrorBox: (_t, m) => w.boxes.push(m) },
    net: { fetch: fakeFetch },
    screen: { getAllDisplays: () => w.displays, getPrimaryDisplay: () => w.displays[0] }
  };
  w.ipc = (name, ...args) => handlers[name]({}, ...args);

  // ----- load main.js -----
  w.boot = async () => {
    const modules = {
      electron, fs: fakeFs, path: win32, child_process: childProcess, ws: FakeSocket,
      os: { homedir: () => "C:\\Users\\Вася Пупкин" },
      net: { createServer: () => new FakeServer() },
      crypto: { randomUUID: () => "session-" + (w.sessions = (w.sessions || 0) + 1) }
    };
    vm.runInContext(SOURCE, vm.createContext({
      require: (name) => { assert(modules[name], "unexpected module " + name); return modules[name]; },
      __dirname: "C:\\app",
      process: {
        env: { LOCALAPPDATA: LOCAL, APPDATA: ROAMING, SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" },
        on: (n, f) => processEvents.on(n, f)
      },
      console: { error: () => {}, log: () => {} },
      Date: { now: () => w.now },
      AbortSignal: { timeout: (ms) => { const c = new AbortController(); clock.setTimeout(() => c.abort(), ms); return c.signal; } },
      URL, AbortController, fetch: fakeFetch, ...clock
    }), { filename: MAIN });
    await settle();
    return w;
  };

  // ----- what the window was told -----
  const last = (channel) => w.sent.filter((s) => s[0] === channel).map((s) => s[1]).pop();
  w.saidKey = (k) => w.said.find((s) => s.key === k);
  w.isRunning = () => !!last("sniper:running");
  w.phase = () => last("sniper:phase");
  w.logs = () => w.sent.filter((s) => s[0] === "sniper:log").map((s) => s[1]).join(" | ");
  w.story = () => "said " + w.said.map((s) => s.key).join(", ") + (w.logs() ? " | log " + w.logs() : "");
  return w;
}

// The usual machine: stable Discord installed and open, without a debug port.
async function usual(opts) {
  const w = makeWorld(opts);
  w.exe = w.install("Discord", "1.0.9275");
  w.discord = w.start(w.exe);
  w.write(ROAMING + "\\discord\\settings.json", '{"theme":"dark"}');
  await w.boot();
  return w;
}
// The same with the port already open.
async function ready(opts) {
  const w = await usual(opts);
  w.openDiscord(w.discord, 9222);
  return w;
}
// The same, farming.
async function farming(opts) {
  const w = await usual(opts);
  w.ipc("sniper:start");
  await w.pass(20000);
  assert(w.phase() === "farming" && w.page.engine().length === 1, "never got to farming; " + w.story());
  return w;
}

(async () => {
  console.log("\nOrbSniper launcher checks");

  console.log("\nstarting");
  await check("closes Discord, starts it with a port, injects the engine", async () => {
    const w = await farming();
    assert(w.killed.join() === "Discord.exe", "closed: " + w.killed);
    assert(w.spawned.length === 1 && w.spawned[0].port === 9222, "launched: " + JSON.stringify(w.spawned));
  });
  await check("a Discord that already has the port is not restarted", async () => {
    const w = await ready();
    w.ipc("sniper:start");
    await w.pass(10000);
    assert(w.phase() === "farming", w.story());
    assert(!w.killed.length && !w.spawned.length, "it was restarted");
  });
  await check("a main window left in the shop or on the quests page counts", async () => {
    for (const p of ["/shop", "/quest-home?tab=1", "/discovery/servers"]) {
      const w = await ready();
      w.page.url = "https://discord.com" + p;
      w.ipc("sniper:start");
      await w.pass(10000);
      assert(w.phase() === "farming" && !w.killed.length, p + ": " + w.story());
    }
  });
  await check("an engine that needs 10 s to take over is not a failure", async () => {
    const w = await ready();
    vm.runInContext("window.__ORB__ = { session: 'old', alive: true }; setTimeout(() => { window.__ORB__.alive = false; }, 10000)", w.page.ctx);
    w.ipc("sniper:start");
    await w.pass(9000);
    assert(w.isRunning(), "gave up early; " + w.story());
    await w.pass(10000);
    assert(w.phase() === "farming" && w.saidKey("l_injected_ok"), w.story());
  });
  await check("an engine that never comes up is reported and told to stop", async () => {
    const w = await ready();
    w.page.win.stuck = true;
    w.ipc("sniper:start");
    await w.pass(70000);
    assert(w.saidKey("l_injectdead") && !w.isRunning(), w.story());
    assert(w.page.win.engines.length === 1 && w.page.win.engines[0].stop, "the engine waiting on __ORB_NEXT__ was left running");
  });
  await check("waits for a sign-in instead of giving up after 90 s", async () => {
    const w = await usual();
    w.onSpawn = (proc, port) => { w.openDiscord(proc, port); w.page.url = "https://discord.com/login"; };
    w.ipc("sniper:start");
    await w.pass(5 * 60000);
    assert(w.isRunning() && w.saidKey("l_waitlogin"), w.story());
    assert(!w.page.win.engines.length, "injected into the sign-in screen");
    w.page.url = "https://discord.com/channels/@me";
    await w.pass(10000);
    assert(w.phase() === "farming", w.story());
  });
  await check("Start while someone is signing in does not close Discord", async () => {
    const w = await ready();
    w.page.url = "https://discord.com/login";
    w.ipc("sniper:start");
    await w.pass(20000);
    assert(w.isRunning() && !w.killed.length, w.story());
  });

  console.log("\nstop, repair, quit");
  await check("Stop at any moment: nothing is closed or started afterwards", async () => {
    for (let t = 0; t <= 8000; t += t < 3000 ? 50 : 250) {
      const w = await usual({ netMs: 700 });
      w.ipc("sniper:start");
      await w.pass(t);
      w.ipc("sniper:stop");
      const before = w.kills + "/" + w.spawned.length;
      w.said.length = 0;
      await w.pass(150000);
      const after = w.kills + "/" + w.spawned.length;
      const at = `stopped at ${t} ms: `;
      assert(before === after, at + `closed/started went from ${before} to ${after}`);
      assert(!w.isRunning(), at + "still running");
      assert(!w.page || !w.page.engine().length, at + "an engine is still farming");
      assert(!w.uncaught.length, at + w.uncaught[0]);
      assert(!w.said.length, at + w.story());
    }
  });
  await check("Stop and Start again at any moment leaves exactly one run", async () => {
    for (let t = 0; t <= 6000; t += 250) {
      const w = await usual({ netMs: 2000 });
      w.ipc("sniper:start");
      await w.pass(t);
      const before = w.spawned.length;
      w.ipc("sniper:stop");
      w.ipc("sniper:start");
      await w.pass(60000);
      const at = `restarted at ${t} ms: `;
      assert(w.phase() === "farming", at + w.story());
      assert(w.spawned.length - before <= 1 && w.running("Discord.exe") === 1, at + `Discord started ${w.spawned.length} times`);
      assert(w.page.engine().length === 1 && w.page.sockets.size === 1, at + `${w.page.engine().length} engines, ${w.page.sockets.size} connections`);
    }
  });
  await check("Stop and Start during a slow quest takes over cleanly", async () => {
    const w = await farming();
    w.page.win.letGoMs = 20000;
    w.ipc("sniper:stop");
    w.ipc("sniper:start");
    await w.pass(40000);
    assert(w.isRunning() && w.phase() === "farming" && w.page.engine().length === 1, w.story());
  });
  await check("Stop while the socket is still connecting does not crash", async () => {
    const w = await ready({ connectMs: 500 });
    w.ipc("sniper:start");
    for (let i = 0; i < 100 && !w.sockets.length; i++) await w.pass(20);
    assert(w.sockets.length && w.sockets[0].readyState === 0, "test setup: not connecting");
    w.ipc("sniper:stop");
    await w.pass(5000);
    assert(!w.uncaught.length, "uncaught: " + w.uncaught[0]);
  });
  await check("Repair in the middle of a run leaves exactly one run", async () => {
    for (const t of [0, 500, 1500, 3000, 20000]) {
      const w = await usual({ netMs: 1000 });
      w.ipc("sniper:start");
      await w.pass(t);
      const ok = w.ipc("sniper:repair");
      await w.pass(60000);
      assert(await ok === true, "repair reported a failure");
      assert(w.phase() === "farming" && w.page.engine().length === 1 && w.page.sockets.size === 1, `at ${t} ms: ` + w.story());
      assert(w.running("Discord.exe") === 1, "Discord runs " + w.running("Discord.exe") + " times");
    }
  });
  await check("Stop during Repair does not start Discord again", async () => {
    for (const t of [0, 100, 300, 900, 1200]) {
      const w = await usual();
      w.ipc("sniper:repair");
      await w.pass(t);
      w.ipc("sniper:stop");
      await w.pass(60000);
      assert(!w.spawned.length && !w.isRunning(), `stopped at ${t} ms: ` + w.story());
    }
  });
  await check("closing the window stops the engine, hides at once, then quits", async () => {
    const w = await farming();
    w.ipc("win:close");
    assert(w.window.hidden || w.window.dead, "the window stayed on screen");
    await w.pass(1000);
    assert(w.page.win.engines[0].stop, "the engine was never told to stop");
    assert(w.window.dead && w.quits > 0, "the app did not quit");
    assert(w.running("Discord.exe") === 1, "Discord was closed as well");
  });
  await check("quitting is quick even if Discord does not answer", async () => {
    const w = await farming();
    w.page.frozen = true;
    w.ipc("win:close");
    await w.pass(1500);
    assert(w.window.dead && w.quits > 0, "still there after 1.5 s");
  });
  await check("opening the app again while it is leaving is not lost", async () => {
    const w = await farming();
    w.page.frozen = true;
    w.ipc("win:close");
    w.app.emit("second-instance");
    w.app.emit("second-instance");
    await w.pass(1500);
    assert(w.relaunches === 1, "relaunched " + w.relaunches + " times");
  });
  await check("a fatal engine event stops the engine for good", async () => {
    for (const ev of ["modules_failed", "api_unusable", "crashed"]) {
      const w = await farming();
      w.page.event("Runtime.consoleAPICalled", { args: [{ value: "__ORBSNIPER__" + JSON.stringify({ ev, s: w.page.win.__ORB__.session, missing: "x" }) }] });
      await w.pass(5000);
      assert(!w.isRunning() && w.phase() === "error", ev + ": " + w.story());
      assert(w.page.win.engines[0].stop, ev + ": the engine was left running");
    }
  });

  console.log("\nDiscord branches and builds");
  for (const branch of ["DiscordPTB", "DiscordCanary", "DiscordDevelopment"]) {
    await check(branch + " is closed, configured and started under its own name", async () => {
      const w = makeWorld();
      const exe = w.install(branch, "1.0.500");
      w.start(exe);
      await w.boot();
      w.ipc("sniper:start");
      await w.pass(20000);
      assert(w.phase() === "farming", w.story());
      assert(w.killed.join() === branch + ".exe", "closed: " + w.killed);
      assert(w.spawned[0].exe === exe, "started: " + w.spawned[0].exe);
      const settings = w.read(`${ROAMING}\\${branch.toLowerCase()}\\settings.json`);
      assert(settings && JSON.parse(settings)[FLAG] === true, "settings not written to its own folder");
      assert(!w.read(ROAMING + "\\discord\\settings.json"), "wrote into the stable branch's settings");
    });
  }
  await check("working with Canary never closes a running stable Discord", async () => {
    const w = makeWorld();
    w.start(w.install("Discord", "1.0.9275"));
    const canary = w.start(w.install("DiscordCanary", "1.0.500"));
    await w.boot();
    w.openDiscord(canary, 9222);
    w.page.url = "https://canary.discord.com/channels/@me";
    w.ipc("sniper:start");
    await w.pass(10000);
    assert(w.phase() === "farming", w.story());
    w.ipc("sniper:repair");
    await w.pass(30000);
    assert(w.phase() === "farming", w.story());
    assert(w.killed.join() === "DiscordCanary.exe", "closed: " + w.killed);
    assert(w.spawned.length === 1 && /Canary/.test(w.spawned[0].exe), "started: " + JSON.stringify(w.spawned));
  });
  await check("starts the newest build, not the outdated one that is running", async () => {
    const w = makeWorld();
    w.start(w.install("Discord", "1.0.9274"));
    const fresh = w.install("Discord", "1.0.9275");
    w.write(LOCAL + "\\Discord\\app-1.0.9276\\updater.node", "");   // still unpacking
    w.write(LOCAL + "\\Discord\\phoenix-2.0.101989\\Discord.exe", "");
    w.write(LOCAL + "\\Discord\\Discord.exe", "");
    await w.boot();
    w.ipc("sniper:start");
    await w.pass(20000);
    assert(w.spawned[0] && w.spawned[0].exe === fresh, "started " + (w.spawned[0] && w.spawned[0].exe));
  });
  await check("finds an install in an unusual folder with a Cyrillic name", async () => {
    const w = makeWorld();
    const exe = w.install("Discord", "1.0.9275", "D:\\Мои программы");
    w.start(exe);
    await w.boot();
    w.ipc("sniper:start");
    await w.pass(20000);
    assert(w.spawned[0] && w.spawned[0].exe === exe, w.story());
  });
  await check("Discord that updates itself on start is started again, with the port", async () => {
    const w = makeWorld();
    w.install("Discord", "1.0.9274");
    let fresh;
    w.onSpawn = (proc, port, child, n) => {
      if (n > 1) { w.openDiscord(proc, port); return; }
      w.after(3000).then(() => { child.quit(0); fresh = w.install("Discord", "1.0.9275"); w.start(fresh); });
    };
    await w.boot();
    w.ipc("sniper:start");
    await w.pass(60000);
    assert(w.phase() === "farming", w.story());
    assert(w.spawned.length === 2 && w.spawned[1].exe === fresh && w.spawned[1].port === 9222, JSON.stringify(w.spawned));
  });
  await check("no Discord at all is said plainly", async () => {
    const w = await makeWorld().boot();
    w.ipc("sniper:start");
    await w.pass(20000);
    assert(w.saidKey("chk_discord_missing") && !w.isRunning() && !w.spawned.length, w.story());
  });

  console.log("\nwhen things go wrong");
  await check("Discord.exe that cannot be started is an error with a reason", async () => {
    for (const code of ["ENOENT", "EACCES"]) {
      const w = await usual({ spawnError: code });
      w.ipc("sniper:start");
      await w.pass(20000);
      assert(!w.uncaught.length, "uncaught: " + w.uncaught[0]);
      const s = w.saidKey("l_launchfail");
      assert(s && s.args[0].includes(code) && !w.isRunning() && w.phase() === "error", w.story());
    }
  });
  await check("Discord that quits right away is reported within half a minute", async () => {
    const w = await usual();
    w.onSpawn = (_p, _port, child) => { w.after(1000).then(() => child.quit(3221225781)); };
    w.ipc("sniper:start");
    await w.pass(30000);
    assert(w.saidKey("l_launchfail") && !w.isRunning(), w.story());
  });
  await check("Discord that cannot be closed is not started twice", async () => {
    const w = await usual({ unkillable: true });
    w.ipc("sniper:start");
    await w.pass(60000);
    assert(w.saidKey("l_killdenied") && w.saidKey("l_manualcmd") && !w.spawned.length && !w.isRunning(), w.story());
  });
  await check("says which pages were open instead, without their query strings", async () => {
    const w = await usual();
    w.onSpawn = (proc, port) => w.listen(port, proc.pid, [
      w.newPage("file:///C:/Users/secret/splash/index.html?token=abc", proc.pid),
      w.newPage("https://example.com/path?token=abc", proc.pid)
    ]);
    w.ipc("sniper:start");
    await w.pass(200000);
    const s = w.saidKey("l_pages");
    assert(s && !w.isRunning(), w.story());
    assert(s.args[0] === "file:index.html, example.com/path", s.args[0]);
  });
  await check("another program on 9222 is left alone", async () => {
    const w = await usual();
    w.procs.push({ name: "chrome.exe", pid: 77 });
    w.listen(9222, 77, [], { status: 404 });
    w.ipc("sniper:start");
    await w.pass(20000);
    assert(w.phase() === "farming" && w.spawned[0].port === 9223, w.story());
    assert(!w.killed.includes("chrome.exe"), "it was closed");
  });
  await check("a discord.com tab in a browser is not taken for the client", async () => {
    const w = await usual();
    w.procs.push({ name: "chrome.exe", pid: 77 });
    const tab = w.newPage("https://discord.com/channels/@me", 77);
    w.listen(9222, 77, [tab], { agent: "Mozilla/5.0 Chrome/140 Safari/537.36" });
    w.ipc("sniper:start");
    await w.pass(20000);
    assert(!tab.win.engines.length, "injected into the browser tab");
    assert(w.phase() === "farming" && w.page !== tab, w.story());
  });
  await check("garbage behind the debug port breaks nothing", async () => {
    const page = (url, ws) => [{ type: "page", url, webSocketDebuggerUrl: ws }];
    const answers = [null, 0, "text", {}, { length: 3 }, [null, 1, "x", {}, { type: "page" }, { type: "page", url: 5 }],
      page("https://discord.com/app"), page("https://discord.com/app", "nonsense"),
      page("https://evil.example/?discord.com/app", "ws://127.0.0.1:9222/devtools/page/0")];
    for (const body of answers) {
      const w = await usual();
      w.procs.push({ name: "other.exe", pid: 77 });
      w.listen(9222, 77, [w.newPage("about:blank", 77)], { body: () => body });
      w.ipc("sniper:start");
      await w.pass(20000);
      assert(!w.uncaught.length && w.phase() === "farming" && w.spawned[0].port === 9223, JSON.stringify(body) + ": " + w.story());
    }
  });
  await check("a port that accepts and then goes quiet does not hang the run", async () => {
    const w = await usual();
    w.procs.push({ name: "other.exe", pid: 77 });
    w.listen(9222, 77, [], { hangs: true });
    w.ipc("sniper:start");
    await w.pass(30000);
    assert(w.phase() === "farming", w.story());
  });
  await check("a damaged port.json is ignored", async () => {
    for (const text of ["", "{", "null", '{"port":"9222"}', '{"port":99999999}', '{"port":-1}', "[]"]) {
      const w = await usual();
      w.write(ROAMING + "\\orbsniper\\port.json", text);
      w.ipc("sniper:start");
      await w.pass(20000);
      assert(w.phase() === "farming" && !w.uncaught.length, JSON.stringify(text) + ": " + w.story());
    }
  });
  await check("works without PowerShell, without tasklist, without both", async () => {
    for (const broken of [["powershell"], ["tasklist"], ["tasklist", "powershell"]]) {
      const w = await usual({ brokenTools: new Set(broken) });
      w.ipc("sniper:start");
      await w.pass(30000);
      assert(w.phase() === "farming" && w.running("Discord.exe") === 1 && w.killed.length === 1, broken + ": " + w.story());
    }
  });
  await check("only Discord itself is closed, not what was opened from it", async () => {
    const w = await farming();
    const kills = w.calls.filter((c) => c.startsWith("taskkill"));
    assert(kills.length && kills.every((c) => !/\/T\b/.test(c)), kills.join("; "));
  });
  await check("Discord is started in its own folder, not in ours", async () => {
    const w = await farming();
    assert(w.spawned[0].cwd === win32.dirname(w.exe), "cwd: " + w.spawned[0].cwd);
  });
  await check("a bug in the launcher is shown and clears the running state", async () => {
    const w = await farming();
    w.crash(new Error("boom"));
    await w.pass(1000);
    assert(/boom/.test(w.logs()) && !w.isRunning() && w.phase() === "error", w.story());
    assert(w.page.win.engines[0].stop, "the engine was left running");
  });

  console.log("\nstaying connected");
  await check("a page reload brings the engine back", async () => {
    const w = await farming();
    w.page.reload();
    await w.pass(10000);
    assert(w.saidKey("l_reinject") && w.page.engine().length === 1 && w.isRunning(), w.story());
  });
  await check("a page reload in the middle of the injection does too", async () => {
    const w = await ready();
    w.page.win.stuck = true;
    w.ipc("sniper:start");
    await w.pass(8000);
    assert(w.page.win.engines.length === 1, "test setup: not injected yet");
    w.page.reload();
    await w.pass(10000);
    assert(w.phase() === "farming" && w.page.engine().length === 1, w.story());
  });
  await check("the end of the first page load does not evict a healthy engine", async () => {
    const w = await farming();
    const { session } = w.page.win.__ORB__;
    w.page.event("Page.loadEventFired", {});
    await w.pass(30000);
    assert(w.page.win.__ORB__.session === session && !w.saidKey("l_reinject"), w.story());
  });
  await check("a page that reloads forever is given up on", async () => {
    const w = await farming();
    const again = () => { w.page.reload({ stuck: true }); w.after(3000).then(() => { if (w.isRunning()) again(); }); };
    again();
    await w.pass(120000);
    assert(!w.isRunning() && w.phase() === "error", w.story());
  });
  await check("Discord restarting is survived", async () => {
    const w = await farming();
    const { port } = w.spawned[0];
    w.sockets[0].drop();
    w.ports.delete(port);
    await w.pass(30000);
    assert(w.isRunning(), "gave up after 30 s; " + w.story());
    w.openDiscord(w.procs.find((p) => p.name === "Discord.exe"), port);
    await w.pass(15000);
    assert(w.saidKey("l_reconnected") && w.phase() === "farming" && w.page.engine().length === 1, w.story());
  });
  await check("Stop while reconnecting really stops", async () => {
    const w = await farming();
    w.sockets[0].drop();
    w.ports.clear();
    await w.pass(5000);
    w.ipc("sniper:stop");
    w.openDiscord(w.procs.find((p) => p.name === "Discord.exe"), 9222);
    await w.pass(90000);
    assert(!w.page.win.engines.length && !w.isRunning() && !w.saidKey("l_lost"), w.story());
  });
  await check("a frozen page is noticed and reconnected to", async () => {
    const w = await farming();
    w.page.frozen = true;
    w.page.win.mute = true;
    await w.pass(150000);
    assert(w.saidKey("l_disconnected"), w.story());
    w.page.frozen = false;
    w.page.win.mute = false;
    await w.pass(60000);
    assert(w.phase() === "farming" && w.page.engine().length === 1, w.story());
  });
  await check("another engine's proof of life does not count as ours", async () => {
    const w = await farming();
    w.page.win.mute = true;
    w.page.win.engines[0].alive = false;
    const noise = () => {
      w.page.event("Runtime.consoleAPICalled", { args: [{ value: '__ORBSNIPER__{"ev":"alive","s":"someone else"}' }] });
      w.after(20000).then(noise);
    };
    noise();
    await w.pass(150000);
    assert(w.saidKey("l_reinject"), "a dead engine went unnoticed; " + w.story());
  });
  await check("junk events are ignored", async () => {
    const w = await farming();
    for (const value of ["__ORBSNIPER__null", "__ORBSNIPER__{", "__ORBSNIPER__5", '__ORBSNIPER__{"ev":"crashed"}', null, 7]) {
      w.page.event("Runtime.consoleAPICalled", { args: [{ value }] });
    }
    w.page.event("Runtime.consoleAPICalled", {});
    await w.pass(5000);
    assert(!w.uncaught.length && w.isRunning(), "uncaught: " + w.uncaught[0] + "; " + w.story());
  });

  console.log("\nDiscord settings");
  await check("the backup keeps the original, other settings survive", async () => {
    const w = await farming();
    const file = ROAMING + "\\discord\\settings.json";
    const now = JSON.parse(w.read(file));
    assert(now[FLAG] === true && now.theme === "dark", w.read(file));
    w.ipc("sniper:repair");
    await w.pass(30000);
    assert(w.read(file + ".orbsniper.bak") === '{"theme":"dark"}', "backup is now: " + w.read(file + ".orbsniper.bak"));
    assert(!w.read(file + ".orbsniper.tmp"), "left a temporary file behind");
  });
  await check("a file that cannot be parsed is not touched", async () => {
    const w = await usual();
    const file = ROAMING + "\\discord\\settings.json";
    w.write(file, "{ oops");
    w.ipc("sniper:start");
    await w.pass(20000);
    assert(w.read(file) === "{ oops" && w.saidKey("l_settings_odd") && w.phase() === "farming", w.story());
  });

  console.log("\nthe window");
  const WINDOW_FILE = ROAMING + "\\orbsniper\\window.json";
  const placed = async (saved, opts) => {
    const w = makeWorld(opts);
    if (saved !== undefined) w.write(WINDOW_FILE, typeof saved === "string" ? saved : JSON.stringify(saved));
    await w.boot();
    return w.window.options;
  };
  await check("size and place are remembered", async () => {
    const w = await makeWorld().boot();
    w.window.bounds = { x: 100, y: 50, width: 900, height: 800 };
    w.window.close();
    const o = await placed(w.read(WINDOW_FILE));
    assert(o.x === 100 && o.y === 50 && o.width === 900 && o.height === 800, JSON.stringify(o));
  });
  await check("a place on a screen that is gone is not used", async () => {
    for (const [x, y] of [[-1900, 100], [5000, 100], [100, -700], [100, 1035]]) {
      const o = await placed({ x, y, width: 900, height: 800 });
      assert(o.x === undefined && o.y === undefined, JSON.stringify([x, y, o.x, o.y]));
      assert(o.width === 900, "the size was dropped too");
    }
    const two = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }, { workArea: { x: -1920, y: 0, width: 1920, height: 1040 } }];
    const o = await placed({ x: -1900, y: 100, width: 900, height: 800 }, { displays: two });
    assert(o.x === -1900, "a real second screen was refused");
  });
  await check("damaged window settings fall back to the defaults", async () => {
    for (const text of ["", "null", "[]", '{"x":"a"}', '{"x":1,"y":1,"width":null,"height":5}', "{"]) {
      const o = await placed(text);
      assert(o.width === 780 && o.height === 740, text + ": " + JSON.stringify(o));
    }
  });
  await check("fits on a small, scaled screen", async () => {
    const o = await placed(undefined, { displays: [{ workArea: { x: 0, y: 0, width: 1093, height: 574 } }] });
    assert(o.height <= 574 && o.minHeight <= 574, JSON.stringify(o));
  });
  await check("a page that was loaded again knows it is farming", async () => {
    const w = await farming();
    for (const crash of [true, false]) {
      w.sent.length = 0;
      if (crash) w.window.webContents.emit("render-process-gone", {}, { reason: "crashed" });
      w.window.webContents.emit("did-finish-load");
      assert(w.isRunning() && w.phase() === "farming", (crash ? "after a crash: " : "after a reload: ") + JSON.stringify(w.sent));
    }
    assert(w.loads === 2, "a crashed page was not loaded again");
  });
  await check("the default menu and its Ctrl+R are gone", async () => {
    assert((await makeWorld().boot()).menu === null, "the menu is still there");
  });
  await check("opens https links only, and never navigates away", async () => {
    const w = await makeWorld().boot();
    for (const u of ["http://a.b", "file:///c:/windows", "javascript:alert(1)", "ms-settings:", "", null, "https"]) {
      assert(await w.ipc("app:open", u) === false, "opened " + u);
    }
    assert(await w.ipc("app:open", "https://github.com/syntaxixr/OrbSniper") === true, "refused a good link");
    assert(w.opened.length === 1, w.opened.join());
    assert(w.openHandler && w.openHandler({ url: "https://a.b" }).action === "deny", "new windows are allowed");
    let stopped = false;
    w.window.webContents.emit("will-navigate", { preventDefault: () => { stopped = true; } }, "https://a.b");
    assert(stopped, "navigation is allowed");
  });
  await check("a clipboard another program holds is an answer, not a crash", async () => {
    const w = await makeWorld({ clipboardBusy: true }).boot();
    assert(await w.ipc("app:copy", "x") === false, "claims to have copied");
    w.clipboardBusy = false;
    assert(await w.ipc("app:copy", "x") === true, "did not copy");
  });
  await check("nothing blocks the window while Windows tools run", () => {
    assert(!/execFileSync|execSync|spawnSync/.test(SOURCE), "a synchronous call is back");
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
