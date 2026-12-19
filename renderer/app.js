/*!
 * OrbSniper - renderer
 * (c) 2026 synaps_ss - tg: @synaps_ss
 */

const GITHUB_URL = "https://github.com/syntaxixr/OrbSniper";
const TELEGRAM_URL = "https://t.me/synaps_ss";

const $ = (id) => document.getElementById(id);
const LOG_LIMIT = 400;

let lang = "ru";
let running = false;
let live = false;        // a run the user started and has not stopped; it may move the UI
let repairing = false;
let runId = 0;           // bumped by Start, Repair and Stop: answers to older clicks are ignored
let claimed = 0;
let stickToBottom = true;
let tally = { total: 0, done: 0, left: 0, manual: 0 };
let finishedAs = "";     // the result the finish screen was last shown for

// ---------- i18n ----------
function t(key, ...args) {
  let s = (I18N[lang] && I18N[lang][key]) || I18N.ru[key] || key;
  // split/join instead of replace: paths may contain $& patterns
  args.forEach((v, i) => { s = s.split("{" + i + "}").join(String(v)); });
  return s;
}

function applyLang() {
  document.documentElement.lang = lang;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-label]").forEach((el) => {
    el.setAttribute("aria-label", t(el.dataset.i18nLabel));
  });
  const cur = LANGS.find((l) => l.code === lang);
  $("lang-cur").textContent = cur ? cur.tag : lang.toUpperCase();
  $("btn-help").title = t("help_title");
  $("fact-time").title = t("f_elapsed");
  renderLangMenu();
  // Only the words change. Going through setIdle() here used to wipe an error,
  // and a running status kept its old language.
  renderStatus();
  renderFacts();
}

function renderLangMenu() {
  const menu = $("lang-menu");
  menu.replaceChildren();
  for (const l of LANGS) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "option");
    b.setAttribute("aria-selected", String(l.code === lang));
    if (l.code === lang) b.className = "on";
    const name = document.createElement("span");
    name.textContent = l.label;
    const code = document.createElement("span");
    code.className = "lm-code";
    code.textContent = l.tag;
    b.append(code, name);
    b.addEventListener("click", () => {
      lang = l.code;
      try { localStorage.setItem("orbsniper.lang", lang); } catch (_) {}
      closeLangMenu(true);
      applyLang();
    });
    menu.append(b);
  }
}

function openLangMenu() {
  $("lang-menu").hidden = false;
  $("lang-btn").setAttribute("aria-expanded", "true");
  const on = $("lang-menu").querySelector(".on");
  if (on) on.focus();
}

function closeLangMenu(refocus) {
  if ($("lang-menu").hidden) return;
  $("lang-menu").hidden = true;
  $("lang-btn").setAttribute("aria-expanded", "false");
  if (refocus) $("lang-btn").focus();
}

function langMenuKey(e) {
  const items = [...$("lang-menu").children];
  const at = items.indexOf(document.activeElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
  if (e.key === "Tab") { closeLangMenu(); return; }
  if (to === undefined) return;
  e.preventDefault();
  items[(to + items.length) % items.length].focus();
}

// ---------- engine events ----------
// The engine used to log English sentences that this file matched with ~30
// regexes to work out what had happened, then translated back. Anything that
// depended on the wording broke silently in some languages - the claimed
// counter, for one, never moved on German, French, Polish or Turkish.
// Now the engine sends structured events and the text is built from the key.
const EVENTS = {
  started:       ()  => ["l_watching", "info"],
  takeover:      ()  => ["l_takeover", "info"],
  dup:           ()  => ["l_dup", "warn"],
  accepting:     (e) => ["l_accepting", "info", e.quest],
  accepted:      (e) => ["l_accepted", "ok", e.quest],
  accept_failed: (e) => ["l_acceptfail", "warn", e.quest, e.why],
  captcha:       (e) => [e.at === "accept" ? "l_captcha_accept" : "l_captcha_claim", "warn", e.quest],
  // Only a play/stream task is a game being faked. Saying "pretending to
  // play" while watching a video described the wrong thing entirely.
  quest_start:   (e) => (e.game && /^(PLAY|STREAM)/.test(e.task || "")
                          ? ["l_playing", "info", e.quest, e.game]
                          : ["l_qstart", "info", e.quest]),
  quest_done:    (e) => ["l_completed", "ok", e.quest],
  quest_skipped: (e) => {
    if (e.why === "stalled") return ["l_stalled", "warn", e.quest];
    if (e.why === "unsupported") return ["l_unsupported", "warn", e.quest];
    return ["l_skipped", "warn", e.quest];
  },
  quest_later:   (e) => ["l_later", "warn", e.quest],
  quest_gaveup:  (e) => ["l_gaveup", "err", e.quest, e.tries],
  claiming:      (e) => ["l_claiming", "info", e.quest],
  claimed:       (e) => ["l_claimed", "ok", e.quest],
  claim_retry:   (e) => ["l_claimretry", "warn", e.quest, e.why],
  claim_giveup:  (e) => ["l_claimgiveup", "err", e.quest, e.why],
  unsupported:   (e) => ["l_unsupported", "warn", e.quest],
  idle:          ()  => ["l_noquests", "info"],
  scan_error:    (e) => ["l_scanerror", "err", e.why],
  api_retry:     (e) => ["l_apiretry", "warn", e.quest, e.why],
  modules_wait:  (e) => ["l_modwait", "info", e.missing || "?"],
  modules_failed:(e) => ["l_nomodules", "err", e.missing || "?"],
  api_unusable:  ()  => ["l_noapi", "err"],
  crashed:       (e) => ["l_fatal", "err", e.why],
  stopped:       ()  => ["l_stopped", "info"]
};

function onEngineEvent(e) {
  if (!e || !e.ev) return;

  // The journal tells the truth even after Stop; the rest of the window does not move.
  if (live) applyEvent(e);

  const build = EVENTS[e.ev];
  if (!build) return;
  const [key, level, ...args] = build(e);
  pushLine(t(key, ...args.map((a) => (a === undefined || a === null ? "" : tidy(a)))), level, OWN_LINE_LIMIT);
}

function applyEvent(e) {
  const mine = quest && quest.name === e.quest;
  switch (e.ev) {
    case "claimed":
      claimed++;
      $("f-claimed").textContent = String(claimed);
      $("facts").hidden = false;
      if (mine) endQuest();
      break;
    case "started":
    case "idle":
      endQuest();
      $("facts").hidden = false;
      break;
    case "quest_done":
      // The reward is still being claimed: keep the quest on screen, stop its clock.
      if (mine) { freezeQuest(); setProgress(100); }
      break;
    case "quest_skipped":
      if (mine) endQuest();
      break;
    case "claim_retry":
    case "claim_giveup":
      if (mine && quest.over) endQuest();
      break;
    case "captcha":
      if (mine && quest.over && e.at === "claim") endQuest();
      break;
    case "modules_failed":
    case "api_unusable":
    case "crashed":
      setPhase("error");
      break;
    default:
      break;
  }
}

// ---------- state ----------
function setButtons() {
  $("btn-start").disabled = running;
  $("btn-stop").disabled = !running;
  $("btn-skip").disabled = !running;
}

// The repair button only appears when something actually broke.
function showRepair(show) {
  $("btn-repair").hidden = !show;
  $("btn-repair").disabled = false;
}

function setBeacon(cls) {
  const name = "beacon " + cls;
  if ($("beacon").className !== name) $("beacon").className = name;   // keeps the ripple going
}

// What the status card says, kept as keys rather than finished text so that a
// language switch can say the same thing again.
const VIEWS = {
  idle:     () => ["st_idle", "hint_idle", "", ""],
  starting: () => ["st_starting", PHASE_HINT[phaseNow] || "hint_starting", "run", ""],
  repair:   () => ["st_repair", "hint_repair_run", "run", ""],
  farming:  () => ["st_running", "hint_farming", "run", ""],
  quest:    () => ["st_running", "hint_quest", "run", ""],
  done:     () => ["st_done", tally.manual ? "hint_done_manual" : "hint_done", "ok", "done"],
  stopped:  () => ["st_stopped", "hint_stopped", "", ""],
  error:    () => ["st_err", "hint_repair", "err", "err"]
};
let view = "idle";
let phaseNow = "";

function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

function renderStatus() {
  const [title, hint, beacon, stateCls] = VIEWS[view]();
  setText($("status-text"), t(title));
  setText($("status-hint"), t(hint, quest ? quest.name : ""));
  setBeacon(beacon);
  $("status").className = "status" + (stateCls ? " " + stateCls : "");
}

function setView(name) {
  view = name;
  renderStatus();
  syncOverlays();
}

// Nothing is running: the idle look, or the same with "stopped" words.
function setIdle(name) {
  running = false;
  live = false;
  repairing = false;
  clearQuest();
  setView(name || "idle");
  $("facts").hidden = true;
  $("tally").hidden = true;
  setButtons();
}

function setProgress(pct) {
  $("bar").hidden = false;
  $("bar").value = pct;           // attribute, not inline style (keeps CSP strict)
  // The ring uses pathLength="100", so the offset is simply what is left.
  $("ring-val").setAttribute("stroke-dashoffset", String(100 - pct));
}

// ---------- quest summary ----------
function renderTally(data) {
  tally = data || tally;
  const has = tally.total > 0;
  $("tally").hidden = !has;
  if (!has) return;
  $("tl-done").textContent = String(tally.done);
  $("tl-left").textContent = String(tally.left);
  $("tl-manual-n").textContent = String(tally.manual);
  $("tl-manual").hidden = !tally.manual;
}

// ---------- finish screen ----------
function showFinish() {
  $("fin-done").textContent = String(tally.done);
  $("fin-manual").textContent = String(tally.manual);
  $("fin-manual-box").hidden = !tally.manual;
  $("fin-note").hidden = !tally.manual;
  $("finish-lead").dataset.i18n = tally.manual ? "fin_lead_manual" : "fin_lead";
  $("finish-lead").textContent = t($("finish-lead").dataset.i18n);
  clearTimeout(finishTimer);
  $("finish").classList.remove("closing");
  if ($("finish").hidden) finishFocus = document.activeElement;
  $("finish").hidden = false;
  syncOverlays();
  $("finish-card").focus();
}

let finishTimer = null;
let finishFocus = null;
function closeFinish() {
  const el = $("finish");
  if (el.hidden || el.classList.contains("closing")) return;
  el.classList.add("closing");
  finishTimer = setTimeout(hideFinish, 240);
  syncOverlays();
  giveFocus(finishFocus);
}

function hideFinish() {
  clearTimeout(finishTimer);
  $("finish").hidden = true;
  $("finish").classList.remove("closing");
  syncOverlays();
}

// ---------- console log ----------
function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Last line of defence for the journal. Whatever an engine or Discord hands
// us, a console line stays a console line: no markup, no page-sized dumps.
const LINE_LIMIT = 220;
function tidy(text, limit = LINE_LIMIT) {
  let x = String(text);
  if (/<(!doctype|html)[\s>]/i.test(x)) return t("l_errpage");
  if (/<[a-z][^>]*>/i.test(x)) x = x.replace(/<[^>]*>/g, " ");
  x = x.replace(/\s+/g, " ").trim();
  return x.length > limit ? x.slice(0, limit) + "…" : x;
}

// Our own sentences get more room: 220 used to cut the port off the end of the
// "start Discord by hand" command.
const OWN_LINE_LIMIT = 600;

// One scroll per frame however many lines arrive, instead of a forced layout
// for each of them.
let scrollQueued = false;
function scrollToEnd() {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    if (stickToBottom) $("log").scrollTop = $("log").scrollHeight;
  });
}

function pushLine(raw, level, limit) {
  const text = tidy(raw, limit);
  if (!text) return;
  const box = $("log");
  $("cn-body").classList.add("live");

  const last = box.lastElementChild;
  if (last && last.dataset.text === text) {
    const n = (parseInt(last.dataset.count || "1", 10) || 1) + 1;
    last.dataset.count = String(n);
    let badge = last.querySelector(".rep");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "rep";
      last.querySelector(".tx").append(badge);
    }
    badge.textContent = "×" + n;
    last.querySelector("time").textContent = nowStamp();
    return;
  }

  const line = document.createElement("div");
  line.className = "line " + (level || "info");
  line.dataset.text = text;
  const time = document.createElement("time");
  time.textContent = nowStamp();
  const tx = document.createElement("span");
  tx.className = "tx";
  tx.textContent = text;
  line.append(time, tx);
  box.append(line);

  while (box.children.length > LOG_LIMIT) box.firstElementChild.remove();

  if (stickToBottom) {
    scrollToEnd();
    $("jump").hidden = true;
  } else {
    $("jump").hidden = false;
  }
}

// Raw launcher diagnostics (WebSocket errors and the like). Everything the user
// is meant to read arrives as an event or a translated key instead.
function addLog(raw) {
  if (!raw) return;
  const s = String(raw).replace(/^\[[!✓i]\]\s*/, "").trim();
  if (!s) return;
  pushLine(s, /^\[!\]/.test(String(raw)) ? "err" : "info");
}

function say(key) { pushLine(t(key), "info"); }

function logText() {
  return [...$("log").children].map((l) => {
    const rep = l.dataset.count && l.dataset.count !== "1" ? ` (x${l.dataset.count})` : "";
    return `${l.querySelector("time").textContent}  ${l.querySelector(".tx").textContent}${rep}`;
  }).join("\n");
}

// ---------- phases ----------
const PHASE_HINT = {
  closing: "hint_closing",
  launching: "hint_launching",
  waiting: "hint_waiting",
  connecting: "hint_connecting"
};

function setPhase(phase) {
  // Anything still in flight when the user pressed Stop is about the old run.
  if (!live) return;
  if (phase === "error") {
    running = false;
    live = false;
    repairing = false;
    freezeQuest();
    setView("error");
    renderFacts();
    setButtons();
    showRepair(true);
    return;
  }
  running = true;
  showRepair(false);
  setButtons();
  phaseNow = phase;
  if (phase === "farming") {
    // Confirmation of the launch can come after the first quest has started.
    if (view !== "quest" && view !== "done") setView("farming");
    return;
  }
  // Discord is going down or coming back, so the quest on screen is gone.
  clearQuest();
  setView("starting");
}

// ---------- current quest ----------
const fmtTime = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return h ? `${h}:${p(m)}:${p(s % 60)}` : `${m}:${p(s % 60)}`;
};

let quest = null;       // { name, done, need, elapsed, at, first, over }
let ticker = null;

// Adapted from OrbMiner (c) 2026 supertrio17, MIT - see NOTICE
// The engine reports every 7-20 seconds; between reports the window counts on
// its own. The pace is measured from the first credited second, because the
// wait for that one says nothing about the rest.
const QUIET_MS = 45000;  // no news for this long: the estimate stops counting down
function questTimes(q, now) {
  const since = q.over ? 0 : Math.max(0, now - q.at);
  const elapsed = q.elapsed + since;
  if (!(q.need > q.done)) return { elapsed, eta: 0 };
  const spent = q.first ? q.elapsed - q.first.elapsed : 0;
  const gained = q.first ? q.done - q.first.done : 0;
  const rate = spent >= 3000 && gained > 0 ? Math.max(0.1, Math.min(3, gained / (spent / 1000))) : 1;
  const eta = ((q.need - q.done) / rate) * 1000 - Math.min(since, QUIET_MS);
  return { elapsed, eta: Math.max(0, eta) };
}

function renderFacts() {
  $("f-target").textContent = quest ? quest.name : t("f_searching");
  $("fact-quest").hidden = !quest && view === "error";   // nobody is looking for quests then
  $("fact-time").hidden = !quest;
  $("fact-eta").hidden = !quest || quest.over || !quest.need;
  if (!quest) return;
  const { elapsed, eta } = questTimes(quest, Date.now());
  $("f-time").textContent = fmtTime(elapsed);
  $("f-eta").textContent = t("f_eta", fmtTime(eta));
}

function startTicking() { if (!ticker) ticker = setInterval(renderFacts, 1000); }
function stopTicking() { clearInterval(ticker); ticker = null; }

// The quest stays on screen, its clock does not move any more.
function freezeQuest() {
  stopTicking();
  if (!quest || quest.over) return;
  quest.elapsed = questTimes(quest, Date.now()).elapsed;
  quest.over = true;
  renderFacts();
}

function clearQuest() {
  quest = null;
  stopTicking();
  $("bar").hidden = true;
  renderFacts();
}

function endQuest() {
  clearQuest();
  if (view === "quest") setView("farming");
}

function updateQuest(p) {
  if (!live || !p || !p.quest) return;
  const done = Math.max(0, Number(p.done) || 0);
  const need = Math.max(0, Number(p.need) || 0);
  const elapsed = Math.max(0, Number(p.elapsed) || 0);
  // A second try at the same quest starts its clock over.
  const same = quest && !quest.over && quest.name === p.quest && elapsed >= quest.elapsed;
  let first = same ? quest.first : null;
  if (same && !first && done > quest.done) first = { done, elapsed };
  quest = { name: p.quest, done, need, elapsed, at: Date.now(), first, over: false };

  const pct = need > 0 ? Math.min(100, Math.round((done / need) * 100)) : 0;
  setProgress(pct);
  $("f-pct").textContent = pct + "%";
  $("facts").hidden = false;
  renderFacts();
  startTicking();
  setView("quest");
}

// ---------- toast & modals ----------
let toastTimer = null;
function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
}

let openModal = null;
let modalFocus = null;
function giveFocus(el) { if (el && el.isConnected && el.focus) el.focus(); }

// Whatever lies under an open layer is inert: Tab stays inside, and screen
// readers do not wander off behind it.
function syncOverlays() {
  const finish = finishOpen();
  const covered = finish || !!openModal;
  // The star screen steps aside for anything more important, and comes back after it.
  const ask = star.due && !openModal && $("finish").hidden && view !== "error";
  const turned = ask === $("star").hidden;
  $("star").hidden = !ask;
  $("titlebar").inert = covered;
  for (const el of document.querySelectorAll("body > main, body > footer")) el.inert = covered || ask;
  if (openModal) openModal.inert = finish;
  if (turned) onStarTurned(ask);
}
function finishOpen() { return !$("finish").hidden && !$("finish").classList.contains("closing"); }

function showModal(id) {
  const from = openModal ? modalFocus : document.activeElement;
  if (openModal) openModal.hidden = true;
  modalFocus = from;
  openModal = $(id);
  openModal.hidden = false;
  $("scrim").hidden = false;
  syncOverlays();
  openModal.focus();
}
function closeModal() {
  if (!openModal) return;
  openModal.hidden = true;
  openModal = null;
  $("scrim").hidden = true;
  syncOverlays();
  if ($("star").hidden) giveFocus(modalFocus);
  else starFocus = modalFocus;
}

// Escape closes one layer at a time, the top one first.
function onEscape() {
  if (finishOpen()) closeFinish();
  else if (openModal) closeModal();
  else if (!$("lang-menu").hidden) closeLangMenu(true);
  else closeStar();
}

// ---------- star screen ----------
// Covers the window below the title bar; the quests go on behind it. Twice per
// run of the app at most, and never again for someone who went to the repository.
const STAR_FIRST_MS = 30 * 1000;
const STAR_AGAIN_MS = 15 * 60 * 1000;
const STAR_MAX = 2;
const STAR_KEY = "orbsniper.starred";
const star = { due: false, counted: false, shown: 0, over: false };
let starFocus = null;

function initStar() {
  try { star.over = localStorage.getItem(STAR_KEY) === "1"; } catch (_) {}
  if (!star.over) setTimeout(askStar, STAR_FIRST_MS);
}

function askStar() {
  if (star.over || star.shown >= STAR_MAX) return;
  star.due = true;
  syncOverlays();
}

// The focus goes to the screen itself, not to a button: a key pressed at that
// very moment must not open the browser.
function onStarTurned(shown) {
  if (!shown) { giveFocus(starFocus); return; }
  if (!star.counted) { star.shown++; star.counted = true; }
  starFocus = document.activeElement;
  if ($("lang-menu").hidden) $("star").focus();
}

function closeStar() {
  if (!star.due) return;
  star.due = false;
  star.counted = false;
  syncOverlays();
  if (!star.over && star.shown < STAR_MAX) setTimeout(askStar, STAR_AGAIN_MS);
}

function starVisited() {
  star.over = true;
  try { localStorage.setItem(STAR_KEY, "1"); } catch (_) {}
  closeStar();
}

function flash(btn, labelEl, key) {
  labelEl.textContent = t("copied");
  btn.classList.add("done");
  setTimeout(() => {
    labelEl.textContent = t(key);
    btn.classList.remove("done");
  }, 1600);
}

// ---------- boot ----------
document.addEventListener("DOMContentLoaded", () => {
  try {
    const saved = localStorage.getItem("orbsniper.lang");
    if (saved && I18N[saved]) lang = saved;
    else {
      const nav = (navigator.language || "ru").slice(0, 2).toLowerCase();
      if (I18N[nav]) lang = nav;
    }
  } catch (_) {}

  applyLang();
  setIdle();
  initStar();

  window.sniper.getVersion().then((v) => { if (v) $("tb-ver").textContent = "v" + v; }).catch(() => {});

  $("btn-min").addEventListener("click", () => window.sniper.minimize());
  $("btn-close").addEventListener("click", () => window.sniper.close());

  $("lang-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    if ($("lang-menu").hidden) openLangMenu(); else closeLangMenu();
  });
  $("lang-menu").addEventListener("keydown", langMenuKey);
  document.addEventListener("click", (e) => {
    if (!$("lang-wrap").contains(e.target)) closeLangMenu();
  });

  const beginRun = (name) => {
    running = true;
    live = true;
    runId++;
    phaseNow = "";
    finishedAs = "";
    claimed = 0;
    tally = { total: 0, done: 0, left: 0, manual: 0 };
    clearQuest();
    $("facts").hidden = true;
    $("tally").hidden = true;
    hideFinish();
    $("f-claimed").textContent = "0";
    showRepair(false);
    setButtons();
    setView(name);
  };

  $("btn-start").addEventListener("click", async () => {
    if (running) return;          // a double click is one start
    beginRun("starting");
    const mine = runId;
    say("l_begin");
    try { await window.sniper.start(); }
    catch (e) {
      if (mine !== runId) return;
      addLog("[!] " + ((e && e.message) || e));
      setPhase("error");
    }
  });

  // The window answers at once: whatever the launcher still has in flight
  // belongs to the run that has just been stopped.
  $("btn-stop").addEventListener("click", () => {
    if (!running) return;
    runId++;
    setIdle("stopped");
    say("l_userstop");
    toast(t("st_stopped"));
    Promise.resolve(window.sniper.stop()).catch((e) => addLog("[!] " + ((e && e.message) || e)));
  });

  $("btn-skip").addEventListener("click", () => {
    window.sniper.skip();
    say("l_userskip");
  });

  $("btn-repair").addEventListener("click", async () => {
    if (running) return;
    beginRun("repair");
    repairing = true;
    const mine = runId;
    let ok = false;
    try { ok = await window.sniper.repair(); }
    catch (e) { addLog("[!] " + ((e && e.message) || e)); }
    if (mine !== runId) return;   // stopped meanwhile
    repairing = false;
    if (!ok) setPhase("error");
  });

  document.querySelectorAll(".f").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".f").forEach((b) => {
        b.classList.toggle("on", b === btn);
        b.setAttribute("aria-pressed", String(b === btn));
      });
      const body = $("cn-body");
      body.classList.remove("f-ok", "f-err");
      if (btn.dataset.filter !== "all") body.classList.add("f-" + btn.dataset.filter);
      if (stickToBottom) scrollToEnd();
    });
  });

  // Our own scrolling reports here too, and by then the log may have grown
  // again. Only going up, with no scroll of ours under way, is the user's.
  let lastTop = 0;
  $("log").addEventListener("scroll", () => {
    const box = $("log");
    const top = box.scrollTop;
    if (box.scrollHeight - top - box.clientHeight < 24) {
      stickToBottom = true;
      $("jump").hidden = true;
    } else if (top < lastTop && !scrollQueued) stickToBottom = false;
    lastTop = top;
  }, { passive: true });

  // The status card grows and shrinks, and the log with it: keep the newest line in view.
  new ResizeObserver(() => { if (stickToBottom) scrollToEnd(); }).observe($("log"));

  $("jump").addEventListener("click", () => {
    const box = $("log");
    box.scrollTop = box.scrollHeight;
    stickToBottom = true;
    $("jump").hidden = true;
  });

  $("btn-copylog").addEventListener("click", async () => {
    const text = logText();
    if (!text) { toast(t("m_empty")); return; }
    if (!(await window.sniper.copyText(text))) { toast(t("copy_failed")); return; }
    flash($("btn-copylog"), $("copylog-label"), "copy");
  });

  $("btn-clearlog").addEventListener("click", () => {
    $("log").replaceChildren();
    $("cn-body").classList.remove("live");
    $("jump").hidden = true;
    stickToBottom = true;         // an empty log sends no scroll event to say so
  });

  const openTg = () => window.sniper.openExternal(TELEGRAM_URL);
  const openGh = () => { window.sniper.openExternal(GITHUB_URL); starVisited(); };
  $("lnk-tg").addEventListener("click", openTg);
  $("lnk-tg2").addEventListener("click", openTg);
  $("lnk-gh").addEventListener("click", openGh);
  $("lnk-gh2").addEventListener("click", openGh);
  $("star-open").addEventListener("click", openGh);
  $("star-close").addEventListener("click", closeStar);
  $("gh-handle").textContent = GITHUB_URL.replace(/^https:\/\/github\.com\//, "");

  $("btn-help").addEventListener("click", () => showModal("modal-help"));
  $("btn-donate").addEventListener("click", () => showModal("modal-donate"));
  $("scrim").addEventListener("click", closeModal);
  document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", closeModal));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") onEscape();
  });

  $("btn-copyaddr").addEventListener("click", async () => {
    if (!(await window.sniper.copyText($("cr-addr").textContent.trim()))) { toast(t("copy_failed")); return; }
    flash($("btn-copyaddr"), $("copyaddr-label"), "copy");
  });

  window.sniper.onLog(addLog);
  window.sniper.onSay(({ key, level, args }) => pushLine(t(key, ...(args || [])), level || "info", OWN_LINE_LIMIT));
  window.sniper.onEvent(onEngineEvent);
  window.sniper.onPhase(setPhase);
  window.sniper.onProgress(updateQuest);
  window.sniper.onTally((data) => { if (live) renderTally(data); });
  window.sniper.onRunning((isRunning) => {
    // Repair stops the old run before it starts a new one. Believing that
    // "not running" would offer Start in the middle of it.
    if (repairing && !isRunning) return;
    running = isRunning;
    // The window itself was reloaded in the middle of a run: pick it up again.
    if (isRunning && runId === 0 && !live) { live = true; setView("starting"); }
    setButtons();
  });

  // "Everything is done" no longer means the session ended: the watcher keeps
  // looking for new quests, so Stop stays available and the status stays live.
  window.sniper.onDone((summary) => {
    if (!live) return;
    if (summary) tally = Object.assign({}, tally, summary);
    clearQuest();
    setProgress(100);
    $("f-pct").textContent = "100%";
    setView("done");
    setButtons();
    // After Discord reloads the fresh engine announces the same result again.
    const result = tally.done + "/" + tally.manual;
    if (result === finishedAs) return;
    finishedAs = result;
    say(tally.manual ? "l_alldone_manual" : "l_alldone");
    showFinish();
  });

  $("btn-fin-ok").addEventListener("click", closeFinish);
  $("btn-fin-donate").addEventListener("click", () => { closeFinish(); showModal("modal-donate"); });
});
