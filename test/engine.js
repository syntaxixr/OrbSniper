/*!
 * OrbSniper - behaviour of the quest engine on a fake Discord.
 * node test/engine.js
 *
 * quest.js runs unmodified on a clock we turn by hand, so a five minute
 * cooldown is really five minutes to the engine and nothing to us.
 * ORB_ENGINE=path runs the same checks on another quest.js.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ENGINE = process.env.ORB_ENGINE || path.join(__dirname, "..", "quest.js");
const SOURCE = fs.readFileSync(ENGINE, "utf8").replace(/\r\n/g, "\n");
const TAG = "__ORBSNIPER__";
const SEC = 1000;
const MIN = 60 * SEC;

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log("  ok   " + name); }
  catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.message ? e.message : e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }
const same = (a, b, msg) => {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  assert(x === y, `${msg}: got ${x}, expected ${y}`);
};

// ---------- a clock turned by hand ----------
function makeClock() {
  const start = Date.parse("2026-12-01T00:00:00Z");
  const timers = new Map();
  let now = start;
  let nextId = 1;
  const add = (fn, ms, every) => {
    const id = nextId++;
    timers.set(id, { at: now + Math.max(1, Number(ms) || 0), fn, every });
    return id;
  };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(now); }
    static now() { return now; }
  }
  // Lets every promise that can settle do so.
  const flush = () => new Promise((r) => setImmediate(r));
  return {
    Date: FakeDate,
    setTimeout: (fn, ms) => add(fn, ms, 0),
    setInterval: (fn, ms) => add(fn, ms, Math.max(1, ms)),
    clear: (id) => { timers.delete(id); },
    elapsed: () => now - start,
    pending: () => timers.size,
    flush,
    async run(ms) {
      const until = now + ms;
      await flush();
      for (;;) {
        let id = null, t = null;
        for (const [k, v] of timers) if (v.at <= until && (!t || v.at < t.at)) { id = k; t = v; }
        if (!t) break;
        now = t.at;
        if (t.every) t.at = now + t.every; else timers.delete(id);
        t.fn();
        await flush();
      }
      now = until;
    }
  };
}

// ---------- quests ----------
function quest(id, task, o) {
  o = o || {};
  return {
    id,
    config: {
      configVersion: 2,
      expiresAt: o.expiresAt || "2099-01-01T00:00:00Z",
      messages: { questName: id, gameTitle: "Game " + id },
      taskConfigV2: { tasks: { [task]: { target: o.target == null ? 5 : o.target, applications: [{ id: "app-" + id }] } } },
      rewardsConfig: {
        platforms: o.platforms || [],
        rewards: [o.orbs == null ? { type: 1 } : { type: 4, orbQuantity: o.orbs }]
      }
    },
    userStatus: o.status || null
  };
}
const video = (id, o) => quest(id, "WATCH_VIDEO", o);
const play = (id, o) => quest(id, "PLAY_ON_DESKTOP", Object.assign({ target: 60 }, o));
const FINISHED = { enrolledAt: "x", completedAt: "x", progress: {} };

// ---------- a Discord that keeps score ----------
// o.answer(call, nth) may take over any request: return a response, a promise,
// or undefined to leave it to the server below. Throwing rejects the call.
function makeDiscord(o) {
  o = Object.assign({ quests: [], loaded: true }, o);
  const clock = makeClock();
  const events = [];
  const calls = [];
  const counts = {};
  const dispatched = [];
  const listeners = new Map();

  let map = new Map(o.quests.map((q) => [q.id, q]));
  const server = new Map(o.quests.map((q) => [q.id, Object.assign({}, q.userStatus)]));
  // Like the real store: a change makes new objects and a new map.
  const setStatus = (id, patch) => {
    const st = Object.assign(server.get(id) || {}, patch);
    server.set(id, st);
    if (o.storeLag || !map.has(id)) return;
    map = new Map(map);
    map.set(id, Object.assign({}, map.get(id), { userStatus: Object.assign({ progress: {} }, st) }));
  };

  function serve(url, body) {
    if (url === "/users/@me") return { status: 200, body: { id: "42" } };
    if (url.startsWith("/applications/public")) {
      return { status: 200, body: [{ name: "Some Game", executables: [{ os: "win32", name: ">game.exe" }] }] };
    }
    const m = /^\/quests\/([^/]+)\/(.+)$/.exec(url);
    const q = m && map.get(m[1]);
    if (!q) throw { status: 404, body: { message: "Unknown Quest" } };
    const st = server.get(q.id);
    const task = Object.keys(q.config.taskConfigV2.tasks)[0];
    const target = q.config.taskConfigV2.tasks[task].target;
    if (m[2] === "enroll") {
      setStatus(q.id, { enrolledAt: "now" });
      return { status: 200, body: { quest_id: q.id, enrolled_at: "now" } };
    }
    if (!st.enrolledAt) throw { status: 400, body: { message: "Not enrolled" } };
    if (m[2] === "video-progress" || m[2] === "heartbeat") {
      const old = (st.seconds || 0);
      const value = m[2] === "heartbeat" ? Math.min(target, old + (body.terminal ? 0 : 20)) : Math.max(old, Math.floor(body.timestamp));
      const patch = { seconds: value, progress: { [task]: { value } } };
      if (value >= target && !o.neverComplete) patch.completedAt = "now";
      setStatus(q.id, patch);
      return { status: 200, body: { completed_at: server.get(q.id).completedAt || null, progress: { [task]: { value } } } };
    }
    if (m[2] === "claim-reward") {
      if (!st.completedAt) throw { status: 400, body: { message: "Quest not completed" } };
      setStatus(q.id, { claimedAt: "now" });
      return { status: 200, body: { claimed_at: "now", entitlements: [], errors: [] } };
    }
    throw { status: 404, body: { message: "Not Found" } };
  }

  const call = (method, a) => {
    const url = a.url;
    const c = { t: clock.elapsed(), method, url, body: a.body };
    calls.push(c);
    const nth = counts[url] = (counts[url] || 0) + 1;
    try {
      const own = o.answer && o.answer(c, nth);
      return Promise.resolve(own === undefined ? serve(url, a.body) : own);
    } catch (e) { return Promise.reject(e); }
  };

  const realGame = { id: "real", name: "Real Game", pid: 7 };
  const store = Object.create({
    getQuest(id) { return map.get(id); },
    get quests() { return map; },
    get hasSucceededFetchingCurrentQuests() { return !o.listLate; }
  });
  const games = Object.create({ getRunningGames() { return [realGame]; }, getGameForPID(p) { return p === 7 ? realGame : null; } });
  const streams = Object.create({ getStreamerActiveStreamMetadata() { return null; } });
  const flux = Object.create({
    dispatch(a) { dispatched.push(a); for (const fn of [...(listeners.get(a.type) || [])]) fn(a); },
    subscribe(t, fn) { if (!listeners.has(t)) listeners.set(t, new Set()); listeners.get(t).add(fn); },
    unsubscribe(t, fn) { if (listeners.has(t)) listeners.get(t).delete(fn); }
  });

  const all = {
    api: { exports: { zZ: { get: (a) => call("get", a), post: (a) => call("post", a), put() {}, patch() {}, del() {} } } },
    flux: { exports: { h: flux } },
    quests: { exports: { A: store } },
    games: { exports: { Ay: games } },
    streams: { exports: { A: streams } },
    dms: { exports: { A: Object.create({ getSortedPrivateChannels() { return o.noChannels ? [] : [{ id: "dm1" }]; } }) } },
    guilds: { exports: { Ay: Object.create({ getAllGuilds() { return {}; } }) } }
  };
  const cache = Object.assign({}, o.extraModules);
  const load = (...names) => { for (const n of names.length ? names : Object.keys(all)) cache[n] = all[n]; };
  if (o.loaded) load();

  const chunk = [];
  const installRuntime = () => {
    chunk.push = (arg) => (typeof arg[2] === "function" ? arg[2]({ c: cache }) : 0);
    chunk.pop = () => {};
  };
  if (!o.noRuntime) installRuntime();

  const sandbox = {
    console: { log(msg) { if (String(msg).startsWith(TAG)) events.push(Object.assign({ t: clock.elapsed() }, JSON.parse(msg.slice(TAG.length)))); }, error() {} },
    setTimeout: clock.setTimeout, setInterval: clock.setInterval, clearTimeout: clock.clear, clearInterval: clock.clear,
    Date: clock.Date, Map, DiscordNative: {}
  };
  sandbox.window = sandbox;
  if (!o.noChunk) sandbox.webpackChunkdiscord_app = chunk;
  const ctx = vm.createContext(sandbox);

  return {
    clock, events, calls, dispatched, sandbox, games, streams, flux, realGame, setStatus, load, installRuntime,
    start(session) {
      vm.runInContext(SOURCE.replace("__ORB_SESSION__", session || "s1"), ctx, { filename: "quest.js" });
      return clock.flush();
    },
    openChunk() { sandbox.webpackChunkdiscord_app = chunk; },
    add(q) { server.set(q.id, Object.assign({}, q.userStatus)); map = new Map(map).set(q.id, q); },
    fetched() { o.listLate = false; },
    run: (ms) => clock.run(ms),
    // Turns the clock until fn holds, so a check does not depend on exact steps.
    async until(fn, ms, what) {
      const end = clock.elapsed() + ms;
      while (!fn()) {
        assert(clock.elapsed() < end, `${what || "condition"} did not happen within ${ms / 1000} s`);
        await clock.run(100);
      }
      return clock.elapsed();
    },
    ev: (name) => events.filter((e) => e.ev === name),
    sent: (part) => calls.filter((c) => c.url.endsWith(part)),
    status: (id) => server.get(id),
    tally: () => events.filter((e) => e.ev === "tally").pop()
  };
}

async function started(o) {
  const d = makeDiscord(o);
  await d.start();
  return d;
}

(async function main() {
  console.log("\nOrbSniper engine\n");

  console.log("waiting for Discord");
  await check("modules that load late are waited for", async () => {
    const d = makeDiscord({ loaded: false, quests: [video("q")] });
    await d.start();
    await d.run(12 * SEC);
    const w = d.ev("modules_wait");
    same(w.map((e) => e.missing), ["api, FluxDispatcher, QuestsStore"], "modules_wait");
    assert(w[0].t >= 5 * SEC && w[0].t <= 7 * SEC, "modules_wait came at " + w[0].t + " ms");
    d.load("api", "flux");
    await d.run(8 * SEC);
    assert(!d.ev("started").length, "started without the quest store");
    d.load();
    await d.run(2 * SEC);
    assert(d.ev("started").length === 1, "never started after the modules arrived");
    await d.run(60 * SEC);
    assert(d.ev("modules_wait").length === 1, "modules_wait was repeated");
    assert(d.status("q").claimedAt, "the quest was not carried through");
  });
  await check("a page whose webpack runtime is not up yet is waited for", async () => {
    const d = makeDiscord({ noChunk: true, noRuntime: true });
    await d.start();
    await d.run(3 * SEC);
    d.openChunk();
    await d.run(3 * SEC);
    assert(!d.sandbox.webpackChunkdiscord_app.length, "our probe was left in Discord's chunk list");
    d.installRuntime();
    await d.run(2 * SEC);
    assert(d.ev("started").length === 1, "never started");
  });
  await check("modules that never come are named after 90 seconds", async () => {
    const d = makeDiscord({ loaded: false });
    d.load("api");
    await d.start();
    await d.run(85 * SEC);
    assert(!d.ev("modules_failed").length, "gave up early");
    assert(d.ev("alive").length >= 2, "went silent while waiting");
    await d.run(10 * SEC);
    const f = d.ev("modules_failed");
    assert(f.length === 1 && f[0].missing === "FluxDispatcher, QuestsStore", "got " + JSON.stringify(f));
    assert(d.sandbox.__ORB__.alive === false, "still claims to be alive");
    assert(d.clock.pending() === 0, d.clock.pending() + " timers left behind");
  });
  await check("signing in late is waited for", async () => {
    let signedIn = false;
    const d = await started({ answer: (c) => { if (!signedIn && c.url === "/users/@me") throw { status: 401, body: { message: "401: Unauthorized", code: 0 } }; } });
    await d.run(30 * SEC);
    assert(!d.ev("api_unusable").length, "gave up on a client nobody had signed in to yet");
    same(d.ev("modules_wait").map((e) => e.missing), ["login"], "modules_wait");
    assert(d.calls.length < 12, d.calls.length + " probes in 30 s is hammering");
    signedIn = true;
    await d.run(6 * SEC);
    assert(d.ev("started").length === 1, "never started after the sign-in");
  });
  await check("a sign-in that never happens ends in api_unusable", async () => {
    const d = await started({ answer: () => { throw { status: 401, body: { message: "401: Unauthorized" } }; } });
    await d.run(80 * SEC);
    assert(!d.ev("api_unusable").length, "gave up early");
    await d.run(20 * SEC);
    const f = d.ev("api_unusable");
    assert(f.length === 1 && f[0].signedOut === true, "got " + JSON.stringify(f));
    assert(d.clock.pending() === 0, "timers left behind");
  });
  await check("a proxy that answers to any name is not taken for a module", async () => {
    const anything = new Proxy({}, { get: () => () => ({}) });
    const d = await started({ quests: [video("q")], extraModules: { a: { exports: { t: anything } } } });
    await d.run(60 * SEC);
    assert(d.ev("started").length && d.status("q").claimedAt, "the proxy got in the way");
    const p = makeDiscord({ quests: [play("g")], extraModules: { a: { exports: { t: anything } } } });
    await p.start();
    await p.run(10 * SEC);
    assert(p.games.getRunningGames()[0].name === "Some Game", "the proxy was used as the game store");
  });
  await check("no 'no quests' before Discord has fetched the list", async () => {
    const d = await started({ listLate: true });
    await d.run(20 * SEC);
    assert(!d.ev("idle").length && !d.ev("tally").length, "spoke about quests it could not know of");
    d.add(video("q"));
    d.fetched();
    await d.run(60 * SEC);
    assert(d.status("q").claimedAt, "the quest was not picked up");
    assert(!d.ev("idle").length, "announced that there were no quests");
  });
  await check("the wait for the list is bounded", async () => {
    const d = await started({ listLate: true });
    await d.run(70 * SEC);
    assert(d.ev("idle").length === 1, "still silent after 70 s");
    assert(d.ev("idle")[0].t > 50 * SEC, "announced after " + d.ev("idle")[0].t + " ms, before the list was there");
  });

  console.log("\nclaiming");
  await check("the platform is the one the quest asks for", async () => {
    for (const [platforms, want] of [[[], 0], [[0], 0], [[1, 4], 1], [[4], 4]]) {
      const d = await started({ quests: [video("q", { platforms, status: FINISHED })] });
      await d.run(5 * SEC);
      const c = d.sent("/claim-reward");
      assert(c.length === 1, c.length + " claims");
      same(c[0].body, { location: 11, platform: want }, "body for platforms " + JSON.stringify(platforms));
    }
  });
  await check("a failed claim is tried again after the cooldown, and succeeds", async () => {
    const d = await started({
      quests: [video("q")],
      answer: (c, nth) => { if (c.url.endsWith("/claim-reward") && nth === 1) throw { status: 500, body: { message: "oops" } }; }
    });
    await d.run(MIN);
    assert(d.ev("claim_retry").length === 1, "the failure was not reported");
    assert(d.tally().manual === 0, "asked for a hand while a retry was still coming");
    assert(!d.ev("all_done").length, "announced the end with a reward outstanding");
    await d.run(6 * MIN);
    const c = d.sent("/claim-reward");
    assert(c.length === 2, c.length + " claims sent, expected 2");
    assert(c[1].t - c[0].t >= 5 * MIN, "retried after only " + (c[1].t - c[0].t) / 1000 + " s");
    assert(d.ev("claimed").length === 1 && d.status("q").claimedAt, "the reward was not collected");
    assert(d.ev("all_done").length === 1, "all_done fired " + d.ev("all_done").length + " times");
  });
  await check("a quest that was already finished gets its retries too", async () => {
    const d = await started({
      quests: [video("q", { status: FINISHED })],
      answer: (c, nth) => { if (c.url.endsWith("/claim-reward") && nth === 1) throw { status: 500, body: {} }; }
    });
    await d.run(7 * MIN);
    assert(d.sent("/claim-reward").length === 2 && d.status("q").claimedAt, "the claim was not retried");
  });
  await check("after three failed claims the reward is handed over, once", async () => {
    const d = await started({
      quests: [video("q")],
      // a 200 that carries errors is a failure as well
      answer: (c, nth) => {
        if (!c.url.endsWith("/claim-reward")) return undefined;
        if (nth === 2) return { status: 200, body: { errors: [{ code: 1, message: "no stock" }] } };
        throw { status: 403, body: { message: "Nope" } };
      }
    });
    await d.run(9 * MIN);
    assert(d.tally().manual === 0, "called manual before the last try");
    await d.run(60 * MIN);
    assert(d.sent("/claim-reward").length === 3, d.sent("/claim-reward").length + " claims sent, expected 3");
    assert(d.ev("claim_retry").length === 2 && d.ev("claim_giveup").length === 1, "wrong reports");
    assert(d.ev("claim_giveup")[0].why === "HTTP 403: Nope", "why: " + d.ev("claim_giveup")[0].why);
    assert(d.tally().manual === 1 && d.tally().done === 0, JSON.stringify(d.tally()));
    assert(d.ev("all_done").length === 1 && d.ev("all_done")[0].manual === 1, "all_done is wrong");
  });
  await check("a captcha on a claim goes to the user at once", async () => {
    const d = await started({
      quests: [video("q", { status: FINISHED })],
      answer: (c) => { if (c.url.endsWith("/claim-reward")) throw { status: 400, body: { captcha_key: ["captcha-required"] } }; }
    });
    await d.run(30 * MIN);
    assert(d.sent("/claim-reward").length === 1, "asked for the captcha " + d.sent("/claim-reward").length + " times");
    assert(d.ev("captcha").length === 1 && d.tally().manual === 1, "not handed over");
    d.setStatus("q", { claimedAt: "now" });
    await d.run(MIN);
    assert(d.tally().manual === 0 && d.tally().done === 1, "still manual after the user claimed it");
  });
  await check("a claim waiting behind Discord's captcha window is not sent twice", async () => {
    let solve;
    const d = await started({
      quests: [video("q", { status: FINISHED })],
      answer: (c) => (c.url.endsWith("/claim-reward") ? new Promise((r) => { solve = r; }) : undefined)
    });
    await d.run(MIN);
    assert(d.ev("claim_retry").length === 1, "the timeout was not reported");
    solve({ status: 200, body: { errors: [] } });
    await d.run(6 * MIN);
    assert(d.sent("/claim-reward").length === 1, "a second claim was sent on top of the first");
    assert(d.ev("claimed").length === 1, "the late answer was lost");
  });
  await check("the server's answer counts even when the store never hears of it", async () => {
    const d = await started({
      storeLag: true, quests: [video("q")],
      answer: (c, nth) => { if (c.url.endsWith("/claim-reward") && nth === 1) throw { status: 500, body: {} }; }
    });
    await d.run(20 * MIN);
    assert(d.ev("quest_start").length === 1, "worked the quest " + d.ev("quest_start").length + " times");
    assert(d.ev("claimed").length === 1, "never claimed");
    assert(d.sent("/enroll").length === 1, "accepted more than once");
    same([d.tally().done, d.tally().left], [1, 0], "done and left");
  });
  await check("a 429 that asks for more than the cooldown gets it", async () => {
    const d = await started({
      quests: [video("q", { status: FINISHED })],
      answer: (c, nth) => { if (c.url.endsWith("/claim-reward") && nth === 1) throw { status: 429, retryAfter: 600, body: { message: "You are being rate limited.", retry_after: 600 } }; }
    });
    await d.run(12 * MIN);
    const c = d.sent("/claim-reward");
    assert(c.length === 2, c.length + " claims sent, expected 2");
    assert(c[1].t - c[0].t >= 10 * MIN, "came back after " + (c[1].t - c[0].t) / 1000 + " s");
  });

  console.log("\nstop, start, skip");
  await check("stop works while waiting for the previous engine", async () => {
    const d = makeDiscord({ quests: [video("q")] });
    const old = d.sandbox.__ORB__ = { session: "old", alive: true, stop: false };
    await d.start("new");
    await d.run(2 * SEC);
    const next = d.sandbox.__ORB_NEXT__;
    assert(old.stop === true, "the old engine was not told to stop");
    assert(next && next.session === "new" && next.alive && !next.ready, "the waiting engine is out of reach");
    next.stop = true;
    await d.run(100);
    assert(next.alive === false, "did not react to stop");
    assert(!d.sandbox.__ORB_NEXT__, "__ORB_NEXT__ was not cleared");
    old.alive = false;
    await d.run(60 * SEC);
    assert(!d.ev("started").length && !d.calls.length, "ran after being stopped");
    assert(d.clock.pending() === 0, "timers left behind");
  });
  await check("an old engine that will not go is reported, not doubled", async () => {
    const d = makeDiscord({ quests: [video("q")] });
    d.sandbox.__ORB__ = { session: "old", alive: true, stop: false };
    await d.start("new");
    await d.run(30 * SEC);
    assert(!d.ev("dup").length, "did not wait for a 1.6 engine to finish its turn");
    await d.run(10 * SEC);
    assert(d.ev("dup").length === 1 && !d.ev("started").length, "no dup");
    assert(d.sandbox.__ORB__.session === "old" && !d.sandbox.__ORB_NEXT__, "the flags are mixed up");
    assert(d.clock.pending() === 0, "timers left behind");
  });
  await check("of two engines waiting in line only the last one runs", async () => {
    const d = makeDiscord({ quests: [video("q")] });
    const old = d.sandbox.__ORB__ = { session: "old", alive: true, stop: false };
    await d.start("a");
    await d.run(SEC);
    await d.start("b");
    await d.run(SEC);
    old.alive = false;
    await d.run(60 * SEC);
    same(d.ev("started").map((e) => e.s), ["b"], "started");
    assert(d.sandbox.__ORB__.session === "b" && !d.sandbox.__ORB_NEXT__, "the wrong engine is in charge");
  });
  for (const [what, o] of [
    ["a video", { quests: [video("q", { target: 600 })] }],
    ["a game", { quests: [play("q", { target: 600 })] }],
    ["an activity", { quests: [quest("q", "PLAY_ACTIVITY", { target: 600 })] }],
    ["a stream", { quests: [quest("q", "STREAM_ON_DESKTOP", { target: 600 })] }],
    ["a request that hangs", { quests: [video("q")], answer: (c) => (c.url.endsWith("/enroll") ? new Promise(() => {}) : undefined) }],
    ["an empty list", {}],
    ["a module wait", { loaded: false }],
    ["a sign-in wait", { answer: () => { throw { status: 401 }; } }]
  ]) {
    await check(`stop during ${what} is immediate and leaves nothing behind`, async () => {
      const d = await started(o);
      await d.run(12.5 * SEC);
      const orb = d.sandbox.__ORB__;
      assert(orb && orb.alive, "not running to begin with");
      const before = d.calls.length;
      orb.stop = true;
      await d.run(100);
      assert(orb.alive === false, "still alive");
      assert(d.clock.pending() === 0, d.clock.pending() + " timers left behind");
      assert(!Object.keys(d.games).length && !Object.keys(d.streams).length, "Discord's stores are still patched");
      await d.run(5 * MIN);
      assert(d.calls.length === before, "kept talking to Discord");
    });
  }
  await check("start right after stop takes over within a second", async () => {
    const d = makeDiscord({ quests: [video("q", { target: 40 })] });
    await d.start("one");
    await d.run(10 * SEC);
    await d.start("two");
    await d.run(SEC);
    assert(d.ev("started").some((e) => e.s === "two"), "the second engine is still waiting");
    assert(d.sandbox.__ORB__.session === "two" && d.sandbox.__ORB__.ready === true, "not in charge");
    await d.run(90 * SEC);
    assert(d.status("q").claimedAt, "the quest was lost on the way");
  });
  await check("skip with nothing running does not drop the next quest", async () => {
    const d = await started();
    await d.run(5 * SEC);
    d.sandbox.__ORB__.skip = true;
    await d.run(5 * SEC);
    d.add(video("q"));
    await d.run(60 * SEC);
    assert(!d.ev("quest_skipped").length, "a stale skip dropped the quest");
    assert(d.status("q").claimedAt, "the quest was not finished");
  });
  await check("skip drops the running quest at once, and only that one", async () => {
    const d = await started({ quests: [play("a", { target: 600 }), video("b")] });
    await d.until(() => d.ev("quest_start").length, 10 * SEC, "quest start");
    await d.run(5 * SEC);
    d.sandbox.__ORB__.skip = true;
    await d.run(100);
    same(d.ev("quest_skipped").map((e) => [e.quest, e.why]), [["a", "skip"]], "skipped");
    await d.run(60 * SEC);
    assert(d.status("b").claimedAt, "the next quest was not finished");
    assert(d.ev("quest_start").length === 2, "the skipped quest came back");
  });

  console.log("\nworking quests");
  await check("quests that pay more Orbs go first", async () => {
    const d = await started({ quests: [video("none"), video("small", { orbs: 200 }), video("big", { orbs: 700 }), video("also", { orbs: 200 })] });
    await d.run(2 * MIN);
    same(d.ev("quest_start").map((e) => e.quest), ["big", "small", "also", "none"], "order");
  });
  await check("a game quest sends these requests and no others", async () => {
    const d = await started({ quests: [play("g", { target: 40 })] });
    await d.run(2 * MIN);
    const bodies = d.calls.filter((c) => c.method === "post").map((c) => [c.url, c.body]);
    same(bodies, [
      ["/quests/g/enroll", { location: 11 }],
      ["/quests/g/heartbeat", { application_id: "app-g", terminal: false }],
      ["/quests/g/heartbeat", { application_id: "app-g", terminal: false }],
      ["/quests/g/heartbeat", { application_id: "app-g", terminal: true }],
      ["/quests/g/claim-reward", { location: 11, platform: 0 }]
    ], "requests");
  });
  await check("the claim waits for the last heartbeat", async () => {
    const d = makeDiscord({
      quests: [play("g", { target: 20 })],
      answer: (c) => (c.body && c.body.terminal ? new Promise((r) => { d.clock.setTimeout(() => r({ status: 200, body: {} }), 3 * SEC); }) : undefined)
    });
    await d.start();
    await d.run(MIN);
    const last = d.sent("/heartbeat").pop(), claim = d.sent("/claim-reward")[0];
    assert(claim && claim.t - last.t >= 3 * SEC, "claimed before the closing heartbeat was answered");
  });
  await check("a quest the user dealt with meanwhile is left alone", async () => {
    const d = await started({ quests: [video("a", { target: 60 }), video("b"), video("c", { expiresAt: "2026-12-01T00:00:30Z" })] });
    await d.run(20 * SEC);
    d.setStatus("b", { enrolledAt: "now", completedAt: "now", claimedAt: "now" });
    await d.run(3 * MIN);
    same(d.ev("quest_start").map((e) => e.quest), ["a"], "worked");
    assert(!d.calls.some((c) => c.url.includes("/b/") || c.url.includes("/c/")), "acted on stale quest data");
  });
  await check("a 429 is waited out and is not a stall", async () => {
    for (const q of [video("q", { target: 20 }), play("q", { target: 40 })]) {
      const d = await started({
        quests: [q],
        answer: (c, nth) => { if (/video-progress|heartbeat/.test(c.url) && nth === 2) throw { status: 429, body: { message: "You are being rate limited.", retry_after: 240 } }; }
      });
      await d.run(6 * MIN);
      const c = d.calls.filter((x) => /video-progress|heartbeat/.test(x.url));
      assert(c[2].t - c[1].t >= 240 * SEC, "called again after " + (c[2].t - c[1].t) / 1000 + " s");
      assert(!d.ev("quest_skipped").length, "counted the wait as a stall");
      assert(d.status("q").claimedAt, "the quest was not finished");
    }
  });
  await check("a video the server never confirms is not called done", async () => {
    const d = await started({ neverComplete: true, quests: [video("q")] });
    await d.run(20 * MIN);
    assert(!d.ev("quest_done").length, "reported as finished");
    assert(!d.sent("/claim-reward").length, "claimed a reward that is not there");
    assert(d.ev("quest_gaveup").length === 1 && d.ev("quest_gaveup")[0].why === "unconfirmed", "not handed back");
    same([d.tally().left, d.tally().manual], [1, 1], "left and manual");
  });
  await check("a captcha on accepting is shown once, then the user's accept is used", async () => {
    const d = await started({
      quests: [video("q")],
      answer: (c) => { if (c.url.endsWith("/enroll")) throw new Error("Captcha cancelled"); }
    });
    await d.run(30 * MIN);
    assert(d.sent("/enroll").length === 1, "the captcha came up " + d.sent("/enroll").length + " times");
    assert(d.ev("captcha").length === 1 && d.tally().manual === 1, "not handed over");
    d.setStatus("q", { enrolledAt: "now" });
    await d.run(MIN);
    assert(d.status("q").claimedAt, "not picked up after the user accepted it");
  });
  await check("a refused accept ends, a network failure does not", async () => {
    const no = await started({ quests: [video("q")], answer: (c) => { if (c.url.endsWith("/enroll")) throw { status: 403, body: { message: "Not eligible" } }; } });
    await no.run(60 * MIN);
    assert(no.sent("/enroll").length === 4, no.sent("/enroll").length + " tries on a refusal");
    assert(no.ev("quest_gaveup").length === 1, "gave up silently");
    let online = false;
    const net = await started({ quests: [video("q")], answer: (c) => { if (!online && c.url.endsWith("/enroll")) throw new Error("ERR_NETWORK"); } });
    await net.run(60 * MIN);
    assert(!net.ev("quest_gaveup").length, "gave up because the network was down");
    online = true;
    await net.run(5 * MIN);
    assert(net.status("q").claimedAt, "did not recover with the network");
  });
  await check("the faked game goes away and the real one comes back", async () => {
    const d = await started({ quests: [play("g", { target: 40 })] });
    await d.until(() => d.ev("quest_start").length, 10 * SEC, "quest start");
    await d.run(SEC);
    assert(d.games.getRunningGames()[0].name === "Some Game", "the game was never faked");
    await d.run(2 * MIN);
    assert(!Object.keys(d.games).length, "our functions stayed on the store");
    const last = d.dispatched.filter((a) => a.type === "RUNNING_GAMES_CHANGE").pop();
    same([last.games.map((g) => g.name), last.added.map((g) => g.name)], [["Real Game"], ["Real Game"]], "what Discord was told");
  });
  await check("a game store that loads after the start is still used", async () => {
    const d = makeDiscord({ loaded: false, quests: [] });
    d.load("api", "flux", "quests");
    await d.start();
    await d.run(5 * SEC);
    d.load();
    d.add(play("g", { target: 40 }));
    await d.until(() => d.ev("quest_start").length, 30 * SEC, "quest start");
    await d.run(SEC);
    assert(d.games.getRunningGames()[0].name === "Some Game", "the late store was not found");
  });
  await check("another quest's stream does not finish this one", async () => {
    const d = await started({ quests: [quest("s", "STREAM_ON_DESKTOP", { target: 60 })] });
    await d.until(() => d.ev("quest_start").length, 10 * SEC, "quest start");
    const beat = (id) => d.flux.dispatch({ type: "QUESTS_SEND_HEARTBEAT_SUCCESS", questId: id, userStatus: { progress: { STREAM_ON_DESKTOP: { value: 60 } } } });
    beat("other");
    await d.run(SEC);
    assert(!d.ev("quest_done").length, "finished on someone else's heartbeat");
    beat("s");
    await d.run(SEC);
    assert(d.ev("quest_done").length === 1, "its own heartbeat was ignored");
    assert(!Object.keys(d.streams).length, "the streaming store is still patched");
  });
  await check("an activity quest needs no direct message channel", async () => {
    const d = await started({ noChannels: true, quests: [quest("p", "PLAY_ACTIVITY", { target: 40 })] });
    await d.run(2 * MIN);
    same(d.sent("/heartbeat")[0].body, { application_id: "app-p", terminal: false }, "heartbeat");
    assert(d.status("p").claimedAt, "the quest was not finished");
  });
  await check("a store that throws costs one quest, not the watcher", async () => {
    const d = makeDiscord({ quests: [quest("s", "STREAM_ON_DESKTOP", { orbs: 100 }), video("v")] });
    d.flux.subscribe = () => { throw new Error("boom"); };
    await d.start();
    await d.run(MIN);
    assert(!d.ev("scan_error").length && !d.ev("crashed").length, "the error escaped the quest");
    assert(!Object.keys(d.streams).length, "the streaming store is still patched");
    assert(d.status("v").claimedAt, "the next quest was not worked");
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})();
