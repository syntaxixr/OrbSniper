/*!
 * OrbSniper - behaviour of the window, without Electron or a browser.
 * The real index.html, i18n.js and app.js run against a small DOM stand-in
 * and a clock the test moves by hand.
 * node test/ui.js
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8").replace(/\r\n/g, "\n");

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log("  ok   " + name); }
  catch (e) { failed++; console.log("  FAIL " + name + "\n       " + (e && e.message ? e.message : e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }
function same(got, want, what) {
  assert(got === want, `${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
}

// ---------- DOM stand-in ----------
const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

class El {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase();
    this.doc = doc;
    this.parent = null;
    this.children = [];
    this.attrs = {};
    this.dataset = {};
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.inert = false;
    this.text = "";
    this.on = {};
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0;
    const el = this;
    const names = () => el.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (c) => names().includes(c),
      add: (...c) => { el.className = [...new Set([...names(), ...c])].join(" "); },
      remove: (...c) => { el.className = names().filter((x) => !c.includes(x)).join(" "); },
      toggle: (c, on) => { if (on) el.classList.add(c); else el.classList.remove(c); }
    };
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === "class") this.className = String(v);
    if (k === "hidden" || k === "disabled") this[k] = true;
    if (k.startsWith("data-")) this.dataset[camel(k.slice(5))] = String(v);
  }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  get textContent() { return this.text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this.replaceChildren(); this.text = String(v); }
  append(...list) { for (const c of list) { c.parent = this; this.children.push(c); } }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  replaceChildren() { for (const c of this.children) c.parent = null; this.children = []; this.text = ""; }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get isConnected() { return this === this.doc.root || !!(this.parent && this.parent.isConnected); }
  contains(x) { for (; x; x = x.parent) if (x === this) return true; return false; }
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  matches(sel) {
    return sel.split(",").some((one) => {
      const [own, up] = one.split(">").map((x) => x.trim()).reverse();
      if (up && !(this.parent && this.parent.matches(up))) return false;
      const [, tag, rest] = own.match(/^([a-z0-9]*)(.*)$/);
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return (rest.match(/\.[\w-]+|\[[\w-]+\]/g) || []).every((p) =>
        p[0] === "." ? this.classList.contains(p.slice(1)) : p.slice(1, -1) in this.attrs);
    });
  }
  querySelectorAll(sel) { return [...this.walk()].filter((e) => e.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn) { (this.on[type] = this.on[type] || []).push(fn); }
  focus() { this.doc.activeElement = this; }
  // A disabled button swallows the click, as it does in a browser.
  click() { if (!this.disabled) this.fire("click"); }
  fire(type, extra) {
    const e = Object.assign({ type, target: this, preventDefault() {}, stopPropagation() { e.stopped = true; } }, extra);
    for (let x = this; x && !e.stopped; x = x.parent) for (const fn of x.on[type] || []) fn(e);
    if (!e.stopped) for (const fn of this.doc.on[type] || []) fn(e);
  }
}

function parse(html) {
  const doc = { on: {}, activeElement: null };
  doc.root = new El("#root", doc);
  let at = doc.root;
  for (const m of html.replace(/<!--[^]*?-->|<!doctype[^>]*>/gi, "").matchAll(/<(\/?)([a-zA-Z0-9]+)([^>]*?)(\/?)>|([^<]+)/g)) {
    if (m[5]) { if (m[5].trim() && !at.children.length) at.text = m[5].trim(); continue; }
    if (m[1]) { at = at.parent || at; continue; }
    const el = new El(m[2], doc);
    for (const a of m[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) el.setAttribute(a[1], a[2] || "");
    at.append(el);
    if (!m[4] && !/^(meta|link|img|br|input)$/.test(m[2])) at = el;
  }
  assert(at === doc.root, "index.html: unbalanced tags");
  doc.querySelectorAll = (s) => doc.root.querySelectorAll(s);
  doc.getElementById = (id) => doc.root.querySelectorAll("[id]").find((e) => e.attrs.id === id) || null;
  doc.createElement = (t) => new El(t, doc);
  doc.addEventListener = (t, fn) => (doc.on[t] = doc.on[t] || []).push(fn);
  doc.documentElement = doc.querySelectorAll("html")[0];
  doc.activeElement = doc.querySelectorAll("body")[0];
  return doc;
}

// ---------- the window under test ----------
const flush = async () => { for (let i = 0; i < 10; i++) await null; };
const opened = [];

async function open(opts = {}) {
  const doc = parse(read("renderer/index.html"));
  let now = 1.8e12;
  let nextId = 1;
  const timers = new Map();
  const add = (fn, ms, every) => { timers.set(nextId, { at: now + (ms || 0), fn, every }); return nextId++; };
  const calls = [];
  const cbs = {};
  const sniper = { getVersion: async () => "1.7.0", minimize() {}, close() {} };
  for (const m of ["start", "stop", "repair", "skip", "copyText", "openExternal"]) {
    sniper[m] = (...a) => { calls.push([m, ...a]); return opts[m] ? opts[m](...a) : Promise.resolve(true); };
  }
  for (const c of ["Log", "Say", "Event", "Progress", "Tally", "Phase", "Done", "Running"]) {
    sniper["on" + c] = (cb) => { cbs[c.toLowerCase()] = cb; };
  }
  const store = opts.store || {};
  class FakeDate extends Date {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  }
  const ctx = vm.createContext({
    document: doc, window: { sniper }, navigator: { language: opts.lang || "ru" }, console, Date: FakeDate,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
    setTimeout: (fn, ms) => add(fn, ms), setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: (id) => timers.delete(id), clearInterval: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => add(fn, 16),
    ResizeObserver: class { observe() {} }
  });
  vm.runInContext(read("renderer/i18n.js") + "\n" + read("renderer/app.js") +
    "\nthis.X = { I18N, questTimes, fmtTime, t };", ctx);
  for (const fn of doc.on.DOMContentLoaded) fn();
  await flush();

  const $ = (id) => { const e = doc.getElementById(id); assert(e, "no #" + id); return e; };
  const ui = {
    doc, $, calls, store, X: ctx.X,
    text: (id) => $(id).textContent,
    shown: (id) => !$(id).hidden,
    click: async (id) => { $(id).click(); await flush(); },
    key: async (key) => { (doc.activeElement || doc.root).fire("keydown", { key }); await flush(); },
    send: (ch, p) => cbs[ch](p),
    lang: async (code) => {
      $("lang-btn").click();
      const tag = { ru: "RU", en: "EN", de: "DE" }[code];
      $("lang-menu").children.find((b) => b.children[0].textContent === tag).click();
      await flush();
    },
    log: () => $("log").children.map((l) => l.querySelector(".tx").textContent),
    count: (m) => calls.filter((c) => c[0] === m).length,
    intervals: () => [...timers.values()].filter((x) => x.every).length,
    tick: async (ms) => {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, x] = due;
        now = Math.max(now, x.at);
        if (x.every) x.at += x.every; else timers.delete(id);
        x.fn();
      }
      now = end;
      await flush();
    },
    start: async () => {
      await ui.click("btn-start");
      ui.send("running", true);
      ui.send("phase", "farming");
      ui.send("event", { ev: "started" });
    },
    progress: (quest, done, need, elapsed) => ui.send("progress", { quest, task: "WATCH_VIDEO", done, need, elapsed }),
    fail: () => { ui.send("phase", "error"); ui.send("running", false); }
  };
  opened.push(ui);
  return ui;
}

const MIN = 60 * 1000;

(async function main() {
  console.log("\nOrbSniper window\n");

  console.log("texts");
  const src = read("renderer/i18n.js");
  const { I18N } = (await open()).X;
  await check("no language defines a key twice", () => {
    // An object literal silently keeps the last one, so this reads the source.
    for (const block of src.split(/\n  (?=[a-z]{2}: \{\n)/).slice(1)) {
      const seen = new Set();
      const bare = block.slice(block.indexOf("{") + 1).replace(/"(?:[^"\\]|\\.)*"/g, '""');
      for (const [, k] of bare.matchAll(/(\w+):\s*""/g)) {
        assert(!seen.has(k), `${block.slice(0, 2)}.${k} is defined twice`);
        seen.add(k);
      }
      same(seen.size, Object.keys(I18N[block.slice(0, 2)]).length, "keys read from " + block.slice(0, 2));
    }
  });
  await check("ten languages with the same keys", () => {
    same(Object.keys(I18N).length, 10, "languages");
    const ref = Object.keys(I18N.ru).sort().join();
    for (const c of Object.keys(I18N)) same(Object.keys(I18N[c]).sort().join(), ref, "keys of " + c);
  });
  await check("no inline styles or scripts (the CSP would drop them)", () => {
    const html = read("renderer/index.html");
    assert(!/\sstyle=|\son[a-z]+=|<style|<script(?![^>]*\ssrc=)/i.test(html), "inline style, script or handler in index.html");
    assert(!/\.style\b|innerHTML|setAttribute\("style/.test(read("renderer/app.js")), "app.js writes inline styles or markup");
  });

  console.log("\nstar screen");
  await check("appears at 30 s, not before, over the page but not the title bar", async () => {
    const w = await open();
    const [header, main, footer] = ["header", "main", "footer"].map((x) => w.doc.querySelectorAll(x)[0]);
    w.$("btn-start").focus();
    await w.tick(29900);
    assert(!w.shown("star"), "shown too early");
    await w.tick(200);
    assert(w.shown("star"), "not shown after 30 s");
    assert(main.inert && footer.inert, "the page behind can still be tabbed into");
    assert(!header.inert, "the window can no longer be minimized or closed");
    assert(w.doc.activeElement === w.$("star"), "the focus is not on the screen itself");
    await w.key("Escape");
    assert(!w.shown("star") && !main.inert && !footer.inert, "Escape did not close it");
    assert(w.doc.activeElement === w.$("btn-start"), "the focus did not come back");
  });
  await check("second time 15 min after closing, never a third", async () => {
    const w = await open();
    await w.tick(10 * MIN);               // left open for a while first
    await w.click("star-close");
    assert(!w.shown("star"), "the close button does nothing");
    await w.tick(15 * MIN - 1000);
    assert(!w.shown("star"), "came back sooner than 15 min after closing");
    await w.tick(2000);
    assert(w.shown("star"), "no second showing");
    await w.click("star-close");
    await w.tick(24 * 60 * MIN);
    assert(!w.shown("star"), "shown a third time");
  });
  await check("waits for a modal, the finish screen and an error", async () => {
    const w = await open();
    await w.click("btn-help");
    await w.tick(MIN);
    assert(!w.shown("star"), "shown over a modal");
    await w.key("Escape");
    assert(w.shown("star"), "did not come after the modal closed");

    const f = await open();
    await f.start();
    f.send("done", { done: 2, manual: 0 });
    await f.tick(MIN);
    assert(!f.shown("star"), "shown over the finish screen");
    await f.click("btn-fin-ok");
    await f.tick(1000);
    assert(f.shown("star"), "did not come after the finish screen");

    const e = await open();
    await e.start();
    e.fail();
    await e.tick(MIN);
    assert(!e.shown("star"), "shown next to an error");
    await e.start();
    assert(e.shown("star"), "did not come after the error cleared");
  });
  await check("stepping aside for an error is not a second showing", async () => {
    const w = await open();
    await w.start();
    await w.tick(31000);
    w.fail();
    assert(!w.shown("star"), "stayed next to an error");
    await w.start();
    assert(w.shown("star"), "did not come back");
    await w.click("star-close");
    await w.tick(16 * MIN);
    assert(w.shown("star"), "the second showing was used up");
  });
  await check("opening the repository ends it, in this run and the next", async () => {
    const store = {};
    const w = await open({ store });
    await w.tick(31000);
    await w.click("star-open");
    same(w.calls.filter((c) => c[0] === "openExternal").map((c) => c[1]).join(), "https://github.com/syntaxixr/OrbSniper", "opened");
    assert(!w.shown("star"), "stayed after the visit");
    await w.tick(60 * MIN);
    assert(!w.shown("star"), "asked again in the same run");
    const next = await open({ store });
    await next.tick(60 * MIN);
    assert(!next.shown("star"), "asked again after a restart");
  });
  await check("works when localStorage is not available", async () => {
    const store = new Proxy({}, { has() { throw new Error("denied"); }, set() { throw new Error("denied"); } });
    const w = await open({ store });
    await w.tick(31000);
    await w.click("star-open");
    await w.tick(60 * MIN);
    assert(!w.shown("star"), "asked again");
  });

  console.log("\nlanguage switch");
  await check("idle, starting, running, done, error and stopped survive it", async () => {
    const w = await open();
    const is = async (title, hint, beacon, what) => {
      for (const l of ["en", "ru"]) {
        await w.lang(l);
        same(w.text("status-text"), I18N[l][title], `${what} title in ${l}`);
        same(w.text("status-hint"), I18N[l][hint].replace("{0}", "Q1"), `${what} hint in ${l}`);
        same(w.$("beacon").className.trim(), ("beacon " + beacon).trim(), what + " beacon");
      }
    };
    await is("st_idle", "hint_idle", "", "idle");
    await w.click("btn-start");
    w.send("running", true);
    w.send("phase", "waiting");
    await is("st_starting", "hint_waiting", "run", "starting");
    w.send("phase", "farming");
    await is("st_running", "hint_farming", "run", "running");
    w.progress("Q1", 7, 70, 7000);
    await is("st_running", "hint_quest", "run", "quest");
    assert(w.shown("bar") && w.shown("facts"), "the progress was wiped");
    w.send("done", { done: 1, manual: 1 });
    await is("st_done", "hint_done_manual", "ok", "done");
    same(w.text("finish-lead"), I18N.ru.fin_lead_manual, "finish screen");
    w.fail();
    await is("st_err", "hint_repair", "err", "error");
    assert(w.shown("btn-repair"), "the repair button disappeared");
    await w.click("btn-start");
    w.send("running", true);
    await w.click("btn-stop");
    await is("st_stopped", "hint_stopped", "", "stopped");
  });

  console.log("\nclock and estimate");
  await check("time is written as m:ss and h:mm:ss", () => {
    const { fmtTime } = opened[0].X;
    for (const [ms, want] of [[0, "0:00"], [59999, "0:59"], [61000, "1:01"], [3599000, "59:59"], [3600000, "1:00:00"], [36610000, "10:10:10"]]) {
      same(fmtTime(ms), want, ms + " ms");
    }
  });
  await check("the estimate follows the measured pace", () => {
    const { questTimes } = opened[0].X;
    const q = (o) => Object.assign({ done: 0, need: 900, elapsed: 0, at: 0, first: null, over: false }, o);
    same(questTimes(q({}), 0).eta, 900000, "before any credit");
    same(questTimes(q({ done: 20, elapsed: 60000, first: { done: 20, elapsed: 60000 } }), 0).eta, 880000, "a late first credit is not a slow pace");
    same(questTimes(q({ done: 60, elapsed: 120000, first: { done: 20, elapsed: 40000 } }), 0).eta, 1680000, "half speed");
    same(questTimes(q({}), 10000).eta, 890000, "counts down between reports");
    same(questTimes(q({}), 10 * MIN).eta, 855000, "stops promising when nothing arrives");
    same(questTimes(q({ done: 895 }), 20000).eta, 0, "never negative");
    same(questTimes(q({ done: 900 }), 0).eta, 0, "finished");
  });
  await check("ticks every second between reports", async () => {
    const w = await open({ lang: "en" });
    await w.start();
    same(w.intervals(), 0, "timers with no quest");
    w.progress("Q1", 0, 900, 0);
    await w.tick(5000);
    same(w.text("f-time"), "0:05", "elapsed");
    same(w.text("f-eta"), "14:55 left", "eta");
    w.progress("Q1", 7, 900, 7000);
    w.progress("Q1", 14, 900, 14000);
    same(w.text("f-time"), "0:14", "elapsed after a report");
    same(w.intervals(), 1, "one timer whatever the number of reports");
  });
  await check("the clock stops with no quest, when done, stopped or failed", async () => {
    const ends = {
      skipped: (w) => w.send("event", { ev: "quest_skipped", quest: "Q1", why: "skip" }),
      completed: (w) => w.send("event", { ev: "quest_done", quest: "Q1" }),
      idle: (w) => w.send("event", { ev: "idle" }),
      done: (w) => w.send("done", { done: 1, manual: 0 }),
      failed: (w) => w.fail(),
      reconnecting: (w) => w.send("phase", "waiting"),
      stopped: (w) => w.click("btn-stop"),
      restarted: async (w) => { w.fail(); await w.click("btn-start"); }
    };
    for (const [name, end] of Object.entries(ends)) {
      const w = await open();
      await w.start();
      w.progress("Q1", 7, 70, 7000);
      same(w.intervals(), 1, "running timer");
      await end(w);
      same(w.intervals(), 0, "timers after " + name);
      const before = w.text("f-time");
      await w.tick(10000);
      same(w.text("f-time"), before, "clock after " + name);
      assert(!w.shown("fact-eta"), "an estimate is left after " + name);
    }
  });
  await check("a finished quest leaves the screen once its reward is settled", async () => {
    for (const ev of ["claimed", "claim_retry", "claim_giveup"]) {
      const w = await open({ lang: "en" });
      await w.start();
      w.progress("Q1", 70, 70, 70000);
      w.send("event", { ev: "quest_done", quest: "Q1" });
      same(w.text("f-target"), "Q1", "while claiming");
      w.send("event", { ev, quest: "Q1", why: "x" });
      same(w.text("f-target"), I18N.en.f_searching, "after " + ev);
      same(w.text("status-hint"), I18N.en.hint_farming, "hint after " + ev);
      assert(!w.shown("bar"), "bar after " + ev);
    }
  });
  await check("a late 'farming' does not push the quest off the status card", async () => {
    const w = await open({ lang: "en" });
    await w.start();
    w.progress("Q1", 7, 70, 7000);
    w.send("phase", "farming");
    same(w.text("status-hint"), I18N.en.hint_quest.replace("{0}", "Q1"), "hint");
  });

  console.log("\nbuttons");
  await check("a double click starts once", async () => {
    const w = await open();
    w.$("btn-start").click();
    w.$("btn-start").click();
    w.$("btn-start").fire("click");
    same(w.count("start"), 1, "starts");
  });
  await check("nothing late moves the window after Stop", async () => {
    const w = await open({ lang: "en" });
    await w.start();
    w.progress("Q1", 7, 70, 7000);
    await w.click("btn-stop");
    w.progress("Q1", 14, 70, 14000);
    w.send("tally", { total: 4, done: 1, left: 3, manual: 0 });
    for (const p of ["closing", "launching", "waiting", "connecting", "farming", "error"]) w.send("phase", p);
    w.send("event", { ev: "started" });
    w.send("event", { ev: "crashed", why: "gone" });
    w.send("done", { done: 4, manual: 0 });
    w.send("running", false);
    same(w.text("status-text"), "Stopped", "title");
    for (const id of ["bar", "facts", "tally", "finish", "btn-repair"]) assert(!w.shown(id), "#" + id + " came back");
    assert(!w.$("btn-start").disabled && w.$("btn-stop").disabled, "wrong buttons");
    same(w.intervals(), 0, "timers");
  });
  await check("Start stays locked while Repair is closing Discord", async () => {
    let finish;
    const w = await open({ repair: () => new Promise((r) => { finish = r; }) });
    await w.start();
    w.fail();
    await w.click("btn-repair");
    w.send("running", false);             // the old run being stopped
    assert(w.$("btn-start").disabled, "Start is offered in the middle of a repair");
    finish(false);
    await flush();
    same(w.$("beacon").className, "beacon err", "a failed repair");
    assert(w.shown("btn-repair") && !w.$("btn-start").disabled, "no way out of a failed repair");
  });
  await check("a repair stopped half way does not come back as an error", async () => {
    let finish;
    const w = await open({ lang: "en", repair: () => new Promise((r) => { finish = r; }) });
    await w.start();
    w.fail();
    await w.click("btn-repair");
    await w.click("btn-stop");
    const late = finish;
    same(w.text("status-text"), "Stopped", "title");
    await w.start();
    late(false);
    await flush();
    same(w.text("status-text"), "Working", "title of the run started since");
  });
  await check("a window reloaded in the middle of a run picks it up", async () => {
    const w = await open({ lang: "en" });
    w.send("running", true);              // the launcher repeats its state to a fresh page
    w.send("phase", "farming");
    w.send("tally", { total: 4, done: 1, left: 3, manual: 0 });
    w.progress("Q1", 7, 70, 7000);
    same(w.text("status-text"), "Working", "title");
    assert(w.shown("tally") && w.shown("bar") && !w.$("btn-stop").disabled, "the run is not on screen");
    await w.click("btn-stop");
    same(w.count("stop"), 1, "stops");
    w.send("running", true);              // a straggler must not revive it
    w.send("phase", "farming");
    same(w.text("status-text"), "Stopped", "title after Stop");
  });
  await check("a launcher that throws on Start ends in an error, not in a hang", async () => {
    const w = await open({ start: () => Promise.reject(new Error("boom")) });
    await w.click("btn-start");
    same(w.$("beacon").className, "beacon err", "beacon");
    assert(!w.$("btn-start").disabled, "Start is locked");
  });
  await check("the finish screen is not repeated for the same result", async () => {
    const w = await open();
    await w.start();
    w.send("done", { done: 2, manual: 0 });
    assert(w.shown("finish"), "no finish screen");
    await w.click("btn-fin-ok");
    await w.tick(1000);
    w.send("phase", "farming");
    w.send("done", { done: 2, manual: 0 });   // the engine was put back after a reload
    assert(!w.shown("finish"), "shown again for nothing");
    w.send("done", { done: 3, manual: 0 });
    assert(w.shown("finish"), "a new result is not announced");
  });

  console.log("\nkeyboard");
  await check("a modal takes the focus, isolates the page and gives both back", async () => {
    const w = await open();
    const main = w.doc.querySelectorAll("main")[0];
    w.$("btn-help").focus();
    await w.click("btn-help");
    assert(w.doc.activeElement === w.$("modal-help"), "the modal has no focus");
    assert(main.inert, "the page behind can still be tabbed into");
    await w.key("Escape");
    assert(!w.shown("modal-help") && !main.inert, "Escape did not close it");
    assert(w.doc.activeElement === w.$("btn-help"), "the focus was lost");
  });
  await check("Escape closes one layer at a time", async () => {
    const w = await open();
    await w.start();
    await w.click("btn-donate");
    w.send("done", { done: 1, manual: 0 });
    assert(w.$("modal-donate").inert, "the modal under the finish screen is reachable");
    await w.key("Escape");
    await w.tick(300);
    assert(!w.shown("finish") && w.shown("modal-donate"), "closed the wrong layer");
    await w.key("Escape");
    assert(!w.shown("modal-donate"), "the modal stayed");
  });
  await check("the language list works with arrows and Escape", async () => {
    const w = await open({ lang: "ru" });
    await w.click("lang-btn");
    const items = w.$("lang-menu").children;
    assert(w.doc.activeElement === items[0], "the current language is not focused");
    await w.key("ArrowUp");
    assert(w.doc.activeElement === items[items.length - 1], "no wrap-around");
    await w.key("Escape");
    assert(!w.shown("lang-menu") && w.doc.activeElement === w.$("lang-btn"), "Escape");
  });
  await check("icon buttons are named in the chosen language", async () => {
    const w = await open();
    await w.lang("en");
    for (const [id, name] of [["btn-close", "Close"], ["btn-min", "Minimize"], ["btn-help", "How it works"]]) {
      same(w.$(id).getAttribute("aria-label"), name, id);
    }
  });

  console.log("\njournal");
  await check("missing modules are named, while waiting and at the end", async () => {
    const w = await open();
    await w.start();
    w.send("event", { ev: "modules_wait", missing: "QuestStore, FluxDispatcher" });
    same(w.$("beacon").className, "beacon run", "waiting is not an error");
    w.send("event", { ev: "modules_failed", missing: "QuestStore, FluxDispatcher" });
    const [wait, dead] = w.log().slice(-2);
    for (const line of [wait, dead]) assert(line.includes("QuestStore, FluxDispatcher"), "no names in: " + line);
    same(w.$("beacon").className, "beacon err", "beacon");
  });
  await check("the manual command is never cut short", async () => {
    const w = await open();
    const cmd = `"C:\\Users\\${"n".repeat(60)}\\AppData\\Local\\Discord\\app-1.0.9224\\Discord.exe" --remote-debugging-port=9222`;
    for (const l of Object.keys(I18N)) assert(I18N[l].l_manualcmd.length + cmd.length < 600, l + " is too long");
    w.send("say", { key: "l_manualcmd", level: "warn", args: [cmd] });
    assert(w.log().pop().endsWith(cmd), "the port was cut off");
  });
  await check("the log stays bounded and scrolls once per frame", async () => {
    const w = await open();
    let writes = 0;
    const log = w.$("log");
    Object.defineProperty(log, "scrollTop", { get: () => 0, set: () => { writes++; } });
    for (let i = 0; i < 1000; i++) w.send("log", "line " + i);
    await w.tick(100);
    same(log.children.length, 400, "lines kept");
    same(w.log().pop(), "line 999", "last line");
    same(writes, 1, "scrolls");
  });
  await check("only the user's own scrolling up lets go of the newest line", async () => {
    const w = await open();
    const log = w.$("log");
    const at = (top, height) => { log.scrollTop = top; log.scrollHeight = height; log.clientHeight = 200; log.fire("scroll"); };
    at(300, 500);                       // at the end
    at(300, 660);                       // our own scroll, reported after the log grew
    w.send("log", "a new line");
    assert(!w.shown("jump"), "the log let go by itself");
    await w.tick(100);
    at(460, 660);
    at(200, 660);                       // scrolled up to read something
    w.send("log", "another line");
    assert(w.shown("jump"), "no hint about new lines");
    await w.tick(100);
    same(log.scrollTop, 200, "the log jumped away from the reader");
    at(460, 660);                       // and back down
    assert(!w.shown("jump"), "the hint stayed");
  });
  await check("repeats collapse into one line with a counter", async () => {
    const w = await open();
    for (let i = 0; i < 3; i++) w.send("log", "same");
    same(w.$("log").children.length, 1, "lines");
    assert(w.log()[0].endsWith("×3"), "counter: " + w.log()[0]);
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
