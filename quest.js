/*!
 * OrbSniper v1.7.0 - Discord Orb farmer (quest engine)
 * Copyright (c) 2026 synaps_ss - tg: @synaps_ss
 * Licensed under MIT.
 */

// Injected into the Discord desktop client over CDP.
//
// It talks to the launcher through exactly one channel: JSON events written to
// console.log with a tag prefix. Nothing is polled, nothing is scraped out of
// human-readable text. Control flags live on window.__ORB__ (window.__ORB_NEXT__
// until the previous engine has let go) and are written by the launcher.

(async function () {
  "use strict";

  const TAG = "__ORBSNIPER__";
  const SESSION = "__ORB_SESSION__"; // the launcher substitutes a unique id here

  const STALL_TIMEOUT_MS = 3 * 60 * 1000;   // auto-skip a quest with no progress
  const SCAN_INTERVAL_MS = 20 * 1000;       // scan cycle
  const ENROLL_COOLDOWN_MS = 3 * 60 * 1000; // wait before re-trying a failed accept
  const CLAIM_COOLDOWN_MS = 5 * 60 * 1000;  // wait before re-trying a failed claim
  const ALIVE_INTERVAL_MS = 30 * 1000;      // proof-of-life for the launcher
  const API_TIMEOUT_MS = 15000;
  const API_RETRY_MS = 5000;                // wait after a failed progress call
  const QUEST_RETRY_MS = 60 * 1000;         // wait before re-working a stalled quest
  const MAX_QUEST_TRIES = 4;                // then stop and say so
  const MAX_ENROLL_TRIES = 4;               // refusals by the server, not network trouble
  const MAX_CLAIM_TRIES = 3;
  const TAKEOVER_WAIT_MS = 35 * 1000;       // a 1.6 engine can sit in a wait this long
  const MODULE_WAIT_MS = 90 * 1000;         // for Discord to load, and for the sign-in
  const MODULE_NOTICE_MS = 5 * 1000;        // say what is missing after this
  const MODULE_POLL_MS = 1000;
  const PROBE_POLL_MS = 5 * 1000;
  const LIST_WAIT_MS = 60 * 1000;           // for Discord's first fetch of the quest list

  const emit = (o) => {
    try { o.s = SESSION; console.log(TAG + JSON.stringify(o)); } catch (_) {}
  };

  // ---------- control object ----------
  // stop and skip are setters, so writing one ends whatever wait the engine is
  // in right now. They used to be read only between waits, and Stop could go
  // unnoticed for twenty seconds.
  const wakers = new Set();
  const wake = () => { for (const fn of [...wakers]) { try { fn(); } catch (_) {} } };
  let stopFlag = false;
  let skipFlag = false;
  let questRunning = false;

  const ORB = {
    session: SESSION,
    alive: true,
    ready: false,
    get stop() { return stopFlag; },
    set stop(v) { stopFlag = !!v; if (stopFlag) wake(); },
    get skip() { return skipFlag; },
    // With no quest running there is nothing to skip. The flag used to stay
    // armed and drop whichever quest came next.
    set skip(v) { skipFlag = !!v && questRunning; if (skipFlag) wake(); }
  };

  // Ends early on stop or skip, so every caller re-checks its flags afterwards.
  const sleep = (ms) => new Promise((resolve) => {
    if (ORB.stop) { resolve(); return; }
    const end = () => { clearTimeout(timer); wakers.delete(end); resolve(); };
    const timer = setTimeout(end, ms);
    wakers.add(end);
  });

  // Waits for work, but not longer than ms and not past a stop.
  const bounded = (work, ms, what) => new Promise((resolve, reject) => {
    const end = (fn, v) => { clearTimeout(timer); wakers.delete(onWake); fn(v); };
    const onWake = () => { if (ORB.stop) end(reject, new Error("stopped")); };
    const timer = setTimeout(() => {
      const e = new Error(what + " timed out");
      e.timedOut = true;
      end(reject, e);
    }, ms);
    wakers.add(onWake);
    Promise.resolve(work).then((v) => end(resolve, v), (e) => end(reject, e));
  });

  const queued = window.__ORB_NEXT__;
  window.__ORB_NEXT__ = ORB;
  const leaveQueue = () => { if (window.__ORB_NEXT__ === ORB) window.__ORB_NEXT__ = null; };

  // The launcher re-injects us if these stop arriving, so they must keep coming
  // even while a quest is running or Discord is still loading.
  const aliveTimer = setInterval(() => emit({ ev: "alive" }), ALIVE_INTERVAL_MS);

  // The one way out. Nothing of ours may keep ticking in the page afterwards.
  const finish = (o) => {
    if (!ORB.alive) return;
    ORB.alive = false;
    ORB.ready = false;
    clearInterval(aliveTimer);
    leaveQueue();
    ORB.stop = true;
    emit(o);
  };
  const die = (ev, extra) => finish(Object.assign({ ev }, extra || {}));

  try {
    // ---------- take over from a previous watcher ----------
    // Start after Stop used to race: the old watcher was still finishing a quest
    // while the new injection bailed out on the "already running" guard, and the
    // launcher was told everything was fine. Now the new one evicts the old one
    // and only gives up if it refuses to die.
    const older = [window.__ORB__, queued].filter((o) => o && o !== ORB && o.alive);
    if (older.length) {
      for (const o of older) o.stop = true;
      emit({ ev: "takeover" });
      const until = Date.now() + TAKEOVER_WAIT_MS;
      while (!ORB.stop && Date.now() < until && older.some((o) => o.alive)) await sleep(200);
      if (ORB.stop) { die("stopped"); return; }
      if (older.some((o) => o.alive)) { finish({ ev: "dup" }); return; }
    }
    window.__ORB__ = ORB;
    leaveQueue();

    // ---------- locate Discord internals ----------
    // Find modules by SHAPE, never by minified export name.
    //
    // The old code looked for exports.Bo.get, exports.Ay.getRunningGames and
    // friends. Those two-letter names are minifier output: they change whenever
    // Discord ships a new build, and they differ between stable, PTB and
    // Canary. That is why the engine worked on one machine and died on another
    // with "Failed to locate Discord modules".
    //
    // Method names survive minification, because Discord calls them by name
    // internally. So we look for an object carrying the right set of methods,
    // wherever it happens to live.
    const need = {
      api: ["get", "post", "put", "patch"],
      FluxDispatcher: ["dispatch", "subscribe", "unsubscribe"],
      QuestsStore: ["getQuest"],
      RunningGameStore: ["getRunningGames", "getGameForPID"],
      ApplicationStreamingStore: ["getStreamerActiveStreamMetadata"],
      ChannelStore: ["getSortedPrivateChannels"],
      GuildChannelStore: ["getAllGuilds"]
    };
    const found = {};

    const hasAll = (obj, names) => {
      if (!obj || (typeof obj !== "object" && typeof obj !== "function")) return false;
      for (const n of names) {
        // typeof reaches through the prototype chain, so Flux stores (whose
        // methods live on the prototype) match without touching __proto__.
        let fn;
        try { fn = obj[n]; } catch (_) { return false; }
        if (typeof fn !== "function") return false;
      }
      return true;
    };

    // Several stores expose getQuest; the one we want also holds the quest map.
    const holdsQuests = (c) => {
      try { return c.quests instanceof Map; } catch (_) { return false; }
    };

    // Many Discord modules carry get/post/put/patch, so every match is kept
    // and the real API client is picked later by asking it a question.
    const apiCandidates = [];

    const consider = (obj) => {
      if (!obj) return;
      for (const key in need) {
        if (key !== "api" && found[key]) continue;
        if (!hasAll(obj, need[key])) continue;
        if (key === "QuestsStore" && !holdsQuests(obj)) continue;
        // A proxy that answers every name with a function fits every shape.
        if (hasAll(obj, ["__no_such_method__"])) return;
        if (key === "api" && !apiCandidates.includes(obj)) apiCandidates.push(obj);
        if (!found[key]) found[key] = obj;
      }
    };

    // One pass over every module, checking every shape against the export and
    // its first-level properties. Property access is wrapped because some
    // Discord exports are getters that throw when touched out of context.
    // Modules already looked at are passed over, so a rescan costs next to
    // nothing and can be repeated while Discord is still loading.
    let wpRequire = null;
    const scanned = new Map();

    function scanModules() {
      if (!wpRequire) {
        if (typeof webpackChunkdiscord_app === "undefined") return;
        const r = webpackChunkdiscord_app.push([[Symbol()], {}, (x) => x]);
        webpackChunkdiscord_app.pop();
        // Before Discord's runtime is up, push is the plain array method and
        // answers with a number.
        if (!r || !r.c) return;
        wpRequire = r;
      }
      for (const id of Object.keys(wpRequire.c)) {
        let exp;
        try { exp = wpRequire.c[id] && wpRequire.c[id].exports; } catch (_) { continue; }
        if (!exp || scanned.get(id) === exp) continue;
        scanned.set(id, exp);
        consider(exp);
        let keys = [];
        try { keys = Object.keys(exp); } catch (_) { continue; }
        for (const k of keys) {
          let sub;
          try { sub = exp[k]; } catch (_) { continue; }
          consider(sub);
        }
      }
    }

    // Only these three are required for any quest at all. The rest gate
    // individual quest types and are reported per quest instead of killing the
    // whole run.
    let looks = 0;
    const missingModules = () => {
      // Now and then look at everything again, in case a module was caught
      // half loaded the first time.
      if (++looks % 10 === 0) scanned.clear();
      try { scanModules(); } catch (_) {}
      return wpRequire ? ["api", "FluxDispatcher", "QuestsStore"].filter((k) => !found[k]) : ["webpack"];
    };

    // For the stores that are not required: they may load after we started.
    const store = (name) => {
      if (!found[name]) { try { scanModules(); } catch (_) {} }
      return found[name] || null;
    };

    // Discord registers its chunks well before it runs them, and while the
    // login screen is up it never runs the ones we need. One look at that
    // moment finds nothing, so keep looking for a while.
    const waitSince = Date.now();
    const waitedOut = () => ORB.stop || Date.now() - waitSince >= MODULE_WAIT_MS;
    let noticeSent = false;
    const notice = (missing) => {
      if (noticeSent || Date.now() - waitSince < MODULE_NOTICE_MS) return;
      noticeSent = true;
      emit({ ev: "modules_wait", missing });
    };

    let missing = missingModules();
    while (missing.length && !waitedOut()) {
      notice(missing.join(", "));
      await sleep(MODULE_POLL_MS);
      missing = missingModules();
    }
    if (missing.length) {
      // Also when it was stopped here: what never turned up is the one thing
      // worth knowing about such a run.
      die("modules_failed", { missing: missing.join(", ") });
      return;
    }

    // Shape alone cannot identify the API client. Several modules expose the
    // same four verbs but send the request to discord.com itself, where the
    // web app answers with a page: a 404 for an unknown path, a 200 HTML
    // document for a known one. That second case is the dangerous one - it
    // reads as success, so quests looked accepted and rewards looked claimed
    // while nothing at all reached the account.
    //
    // So each candidate is asked a harmless question, and only one that
    // answers the way the API answers is kept. The same probe settles the
    // call shape, which also differs between client builds: older ones take
    // ({url, body}), newer ones (url, {body}).
    const answersLikeApi = (res) =>
      !!res && res.status === 200 && !!res.body &&
      typeof res.body === "object" && typeof res.body.id === "string";

    let api = null;
    let apiStyle = null;
    let signedOut = false;

    async function probeApi() {
      signedOut = false;
      for (const cand of apiCandidates.slice()) {
        for (const style of ["object", "positional"]) {
          if (ORB.stop) return;
          let res;
          try {
            res = await bounded(
              style === "object" ? cand.get({ url: "/users/@me" }) : cand.get("/users/@me"),
              API_TIMEOUT_MS, "API probe");
          } catch (e) {
            // The right client, only nobody has signed in yet.
            if (e && e.status === 401) { signedOut = true; break; }
            if (e && e.timedOut) break;
            continue;
          }
          if (!answersLikeApi(res)) continue;
          api = cand;
          apiStyle = style;
          return;
        }
      }
    }

    await probeApi();
    while (!api && !waitedOut()) {
      notice(signedOut ? "login" : "api");
      await sleep(PROBE_POLL_MS);
      missingModules();   // the real client may have loaded after its lookalikes
      await probeApi();
    }
    if (!api) {
      die("api_unusable", { tried: apiCandidates.length, signedOut });
      return;
    }

    async function send(method, url, body) {
      if (ORB.stop) throw new Error("stopped");
      return apiStyle === "object"
        ? api[method]({ url, body })
        : api[method](url, body === undefined ? undefined : { body });
    }
    const request = (method, url, body) =>
      bounded(send(method, url, body), API_TIMEOUT_MS, method.toUpperCase() + " " + url);

    const apiPost = (url, body) => request("post", url, body);
    const apiGet = (url) => request("get", url);
    const FluxDispatcher = found.FluxDispatcher;
    const QuestsStore = found.QuestsStore;

    const SUPPORTED = ["WATCH_VIDEO", "PLAY_ON_DESKTOP", "PLAY_ON_DESKTOP_V2", "STREAM_ON_DESKTOP", "PLAY_ACTIVITY", "WATCH_VIDEO_ON_MOBILE"];
    const isApp = typeof DiscordNative !== "undefined";
    const LOC_QUEST_HOME = 11;
    const PLATFORM_CROSS = 0;

    const taskOf = (quest) => {
      const tc = quest && quest.config && (quest.config.taskConfig || quest.config.taskConfigV2);
      return SUPPORTED.find((t) => tc && tc.tasks && tc.tasks[t] != null);
    };
    const nameOf = (quest) => quest?.config?.messages?.questName ?? "quest";

    // The same choice Discord's own client makes. Sending "PC" every time got
    // a 403 for each quest whose reward is not tied to the PC.
    const platformOf = (quest) => {
      const p = quest?.config?.rewardsConfig?.platforms;
      return p && p.length > 0 ? p[0] : PLATFORM_CROSS;
    };

    // Adapted from OrbMiner (c) 2026 supertrio17, MIT - see NOTICE
    const orbsOf = (quest) => {
      const rewards = quest?.config?.rewardsConfig?.rewards;
      let orbs = 0;
      for (const r of Array.isArray(rewards) ? rewards : []) {
        const n = Number(r?.orbQuantity ?? 0);
        if (n > 0) orbs += n;
      }
      return orbs;
    };

    // Discord answers with plain objects, not Errors.
    // An error page is thousands of characters of markup. Never let it reach
    // the console: report what it means instead of what it says.
    const clean = (t) => {
      const x = String(t);
      if (/<(!doctype|html)/i.test(x)) return "HTTP 404";
      const flat = x.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      return flat.length > 160 ? flat.slice(0, 160) + "…" : flat;
    };

    function describe(e) {
      if (!e) return "unknown";
      if (typeof e === "string") return clean(e);
      if (e.message) return clean(e.message);
      const status = e.status ?? e.statusCode;
      const body = e.body ?? e.response?.body;
      const detail =
        body?.message ||
        body?.errors?.[0]?.message ||
        (body && typeof body === "object" ? JSON.stringify(body).slice(0, 160) : body);
      if (status && detail) return `HTTP ${status}: ${clean(detail)}`;
      if (status) return `HTTP ${status}`;
      if (detail) return clean(detail);
      try { return clean(JSON.stringify(e)); } catch (_) { return clean(e); }
    }
    const isCaptcha = (x) => /captcha/i.test(String(x || ""));
    const isOk = (res) => res?.status >= 200 && res?.status < 300;

    // How long a 429 asks us to stay quiet. Discord's client holds back every
    // further call to that address for as long, so calling earlier only ends
    // in our own timeout.
    const quietMs = (e) => {
      const sec = Number(e?.retryAfter ?? e?.body?.retry_after);
      return sec > 0 ? Math.ceil(sec * 1000) : 0;
    };

    // Accepting and claiming must not be sent twice. When Discord wants a
    // captcha it shows its own window and leaves our call pending until that
    // is answered: well past our timeout. The next try picks up the pending
    // call instead of opening a second captcha on top of the first.
    const pendingPosts = new Map();
    async function postOnce(url, body) {
      let job = pendingPosts.get(url);
      if (!job) {
        job = { work: send("post", url, body), late: false };
        pendingPosts.set(url, job);
        job.work.catch((e) => {
          // An ordinary failure nobody waited for: the next try asks anew.
          if (job.late && !isCaptcha(describe(e))) pendingPosts.delete(url);
        });
      }
      try {
        const res = await bounded(job.work, API_TIMEOUT_MS, "POST " + url);
        pendingPosts.delete(url);
        return res;
      } catch (e) {
        if (e && e.timedOut) job.late = true;
        else pendingPosts.delete(url);
        throw e;
      }
    }

    // ---------- what we know about the account ----------
    // Quest objects are replaced, not updated, every time Discord hears from
    // the server. They are looked up again for each decision, never kept.
    // The sets hold what the server told us directly, in case the store is late.
    const enrolledIds = new Set();
    const completedIds = new Set();
    const claimedIds = new Set();
    const fresh = (quest) => {
      try { return QuestsStore.quests.get(quest.id) ?? quest; } catch (_) { return quest; }
    };
    const isEnrolled = (q) => fresh(q).userStatus?.enrolledAt != null || enrolledIds.has(q.id);
    const isCompleted = (q) => fresh(q).userStatus?.completedAt != null || completedIds.has(q.id);
    const isClaimed = (q) => fresh(q).userStatus?.claimedAt != null || claimedIds.has(q.id);

    // Best paid first.
    const currentQuests = () => {
      const now = Date.now();
      return [...QuestsStore.quests.values()]
        .filter((q) => { try { return new Date(q.config.expiresAt).getTime() > now; } catch (_) { return false; } })
        .sort((a, b) => orbsOf(b) - orbsOf(a));
    };

    // Until Discord has fetched the list once, an empty one means nothing.
    const listLoaded = () => {
      try { return QuestsStore.quests.size > 0 || QuestsStore.hasSucceededFetchingCurrentQuests !== false; }
      catch (_) { return true; }
    };

    const manualClaim = new Set();    // rewards only the user can collect
    const needsHand = new Set();      // quests we could not finish ourselves

    // ---------- accepting ----------
    const enrollTries = new Map();
    const enrollAt = new Map();       // quest id -> when it may be tried again

    async function enroll(quest) {
      const name = nameOf(quest);
      let why;
      let refused = false;
      let quiet = 0;
      emit({ ev: "accepting", quest: name });
      try {
        const res = await postOnce(`/quests/${quest.id}/enroll`, { location: LOC_QUEST_HOME });
        const t = res?.body?.type;
        const jsonBody = res?.body && typeof res.body === "object";
        if (t === "success" || t === "previous_in_flight_request" || (isOk(res) && jsonBody && !t)) {
          enrolledIds.add(quest.id);
          emit({ ev: "accepted", quest: name });
          await sleep(2000);
          return true;
        }
        why = clean(t || res?.status || describe(res));
        refused = true;
      } catch (e) {
        if (ORB.stop) return false;
        why = describe(e);
        quiet = quietMs(e);
        refused = e?.status >= 400 && e.status < 500 && e.status !== 429;
      }
      if (isEnrolled(quest)) return true;   // accepted by hand in the meantime

      // Asking again would only bring the captcha window back every few
      // minutes. Once the user has accepted the quest, it is worked as usual.
      if (isCaptcha(why)) {
        needsHand.add(quest.id);
        emit({ ev: "captcha", quest: name, at: "accept" });
        return false;
      }
      const tries = (enrollTries.get(quest.id) ?? 0) + (refused ? 1 : 0);
      enrollTries.set(quest.id, tries);
      if (tries >= MAX_ENROLL_TRIES) {
        needsHand.add(quest.id);
        emit({ ev: "quest_gaveup", quest: name, why, tries });
        return false;
      }
      enrollAt.set(quest.id, Date.now() + Math.max(ENROLL_COOLDOWN_MS, quiet));
      emit({ ev: "accept_failed", quest: name, why });
      return false;
    }

    // ---------- claiming ----------
    const claimTries = new Map();
    const claimAt = new Map();        // quest id -> when it may be tried again

    const noteClaimed = (quest) => {
      claimedIds.add(quest.id);
      manualClaim.delete(quest.id);
      emit({ ev: "claimed", quest: nameOf(quest) });
    };

    // One try. What happens next is recorded here too: another one after the
    // cooldown, or handing the reward over to the user.
    async function claimReward(quest) {
      const name = nameOf(quest);
      const tries = (claimTries.get(quest.id) ?? 0) + 1;
      claimTries.set(quest.id, tries);

      let why;
      let quiet = 0;
      emit({ ev: "claiming", quest: name });
      try {
        const res = await postOnce(
          `/quests/${quest.id}/claim-reward`,
          { location: LOC_QUEST_HOME, platform: platformOf(fresh(quest)) }
        );
        const errs = res?.body?.errors;
        if (isOk(res) && typeof res.body !== "string" && (!errs || errs.length === 0)) {
          noteClaimed(quest);
          return;
        }
        why = clean(errs?.[0]?.message || res?.body?.message || `status ${res?.status}`);
      } catch (e) {
        if (ORB.stop) return;
        why = describe(e);
        quiet = quietMs(e);
      }
      if (isClaimed(quest)) { noteClaimed(quest); return; }   // by hand, or the answer got lost

      if (isCaptcha(why)) {
        manualClaim.add(quest.id);
        emit({ ev: "captcha", quest: name, at: "claim" });
      } else if (tries >= MAX_CLAIM_TRIES) {
        manualClaim.add(quest.id);
        emit({ ev: "claim_giveup", quest: name, why });
      } else {
        claimAt.set(quest.id, Date.now() + Math.max(CLAIM_COOLDOWN_MS, quiet));
        emit({ ev: "claim_retry", quest: name, why });
      }
    }

    // Puts our own function on a Discord store and returns the way back. Their
    // methods live on the prototype, so going back means removing ours.
    function override(target, name, fn) {
      const own = Object.prototype.hasOwnProperty.call(target, name);
      const real = target[name];
      target[name] = fn;
      return () => { if (own) target[name] = real; else delete target[name]; };
    }

    // ---------- one quest ----------
    // The contract of this function is that it ALWAYS resolves. Every branch
    // funnels through settle(), there is a hard time limit on top, and no await
    // is left without a catch. A single unhandled rejection in here used to
    // wedge the whole watcher forever while the UI kept showing "farming".
    function processQuest(quest) {
      return new Promise((resolve) => {
        const questName = nameOf(quest);
        const tc = quest.config.taskConfig || quest.config.taskConfigV2;
        const taskName = taskOf(quest);
        const taskData = tc && tc.tasks && tc.tasks[taskName];
        const secondsNeeded = Number(taskData?.target);
        // Without a target the time limits below would come out as NaN.
        if (!taskData || !Number.isFinite(secondsNeeded)) {
          emit({ ev: "quest_skipped", quest: questName, why: "unsupported" });
          resolve("unsupported");
          return;
        }

        const pid = Math.floor(Math.random() * 30000) + 1000;
        const gameName = quest.config.application?.name ?? quest.config.messages?.gameTitle ?? "";
        const applicationId = quest.config.application?.id ?? taskData.applications?.[0]?.id;
        let secondsDone = quest.userStatus?.progress?.[taskName]?.value ?? 0;

        const startedAt = Date.now();
        let lastProgressAt = startedAt;
        let settled = false;
        const cleanups = [];

        // Belt and braces: even if every other guard fails, one quest cannot
        // hold the watcher for longer than this.
        const hardLimit = Math.max(10 * 60 * 1000, (secondsNeeded - secondsDone) * 3000 + 10 * 60 * 1000);
        const guard = setTimeout(() => settle("timeout"), hardLimit);
        cleanups.push(() => clearTimeout(guard));

        function settle(reason) {
          if (settled) return;
          settled = true;
          for (const fn of cleanups) { try { fn(); } catch (_) {} }
          ORB.skip = false;
          // Claiming used to run on every outcome. A quest that stalled has no
          // reward waiting, so those calls only burned the three claim tries
          // and ended up telling the user to collect a prize that is not there.
          if (reason !== "done") {
            emit({ ev: "quest_skipped", quest: questName, why: reason });
            resolve(reason);
            return;
          }
          completedIds.add(quest.id);
          emit({ ev: "quest_done", quest: questName });
          claimReward(quest).catch(() => {}).then(() => resolve(reason));
        }

        // These three used to collapse into one word, so the caller could not
        // tell "the user pressed skip" from "this quest went nowhere".
        const stopped = () => {
          if (ORB.stop) return "stop";
          if (ORB.skip) return "skip";
          if (Date.now() - lastProgressAt > STALL_TIMEOUT_MS) return "stalled";
          return null;
        };
        const checkFlags = () => { const why = stopped(); if (why) settle(why); };
        const report = () => emit({
          ev: "progress", quest: questName, task: taskName,
          done: Math.round(secondsDone), need: secondsNeeded, elapsed: Date.now() - startedAt
        });
        const progress = (value) => {
          if (settled || typeof value !== "number" || !(value > secondsDone)) return;
          secondsDone = value;
          lastProgressAt = Date.now();
          report();
        };
        // The server's word that the quest is complete.
        const confirmed = (res) => res?.body?.completed_at != null || isCompleted(quest);

        // A failed call: say so, then wait as long as Discord asks. Being told
        // to wait is not a stall.
        const backOff = async (e) => {
          if (settled) return;
          emit({ ev: "api_retry", quest: questName, why: describe(e) });
          const quiet = quietMs(e);
          lastProgressAt += quiet;
          await sleep(Math.max(API_RETRY_MS, quiet));
        };
        const crashed = (e) => {
          if (settled) return;
          emit({ ev: "api_retry", quest: questName, why: describe(e) });
          settle("error");
        };

        emit({ ev: "quest_start", quest: questName, task: taskName, game: gameName, done: Math.round(secondsDone), need: secondsNeeded });
        report();

        // Stop and Skip act at once, whatever the quest is waiting for.
        wakers.add(checkFlags);
        const flagTimer = setInterval(checkFlags, 2000);
        cleanups.push(() => { wakers.delete(checkFlags); clearInterval(flagTimer); });
        checkFlags();
        if (settled) return;

        try {
          // ----- video -----
          if (taskName === "WATCH_VIDEO" || taskName === "WATCH_VIDEO_ON_MOBILE") {
            const speed = 7;
            (async () => {
              while (!settled) {
                const remaining = Math.max(0, Math.min(speed, secondsNeeded - secondsDone));
                await sleep(remaining * 1000);
                checkFlags();
                if (settled) return;

                const timestamp = secondsDone + speed;
                let res;
                try {
                  res = await apiPost(
                    `/quests/${quest.id}/video-progress`,
                    { timestamp: Math.min(secondsNeeded, timestamp + Math.random()) }
                  );
                } catch (e) {
                  // This used to reject out of the IIFE and hang the watcher.
                  await backOff(e);
                  continue;
                }
                progress(Math.min(secondsNeeded, timestamp));
                if (confirmed(res)) { settle("done"); return; }
                if (timestamp >= secondsNeeded) break;
              }

              // Our own clock has run out, but only the server decides whether
              // the video counts as watched. This used to be taken for granted.
              for (let i = 0; i < 3 && !settled; i++) {
                try {
                  const res = await apiPost(`/quests/${quest.id}/video-progress`, { timestamp: secondsNeeded });
                  if (confirmed(res)) { settle("done"); return; }
                } catch (e) { await backOff(e); }
                await sleep(2000);
                if (!settled && isCompleted(quest)) settle("done");
              }
              settle("unconfirmed");
            })().catch(crashed);

          // ----- desktop game -----
          } else if (taskName === "PLAY_ON_DESKTOP" || taskName === "PLAY_ON_DESKTOP_V2") {
            if (!isApp) { settle("no desktop client"); return; }

            // The spoof only makes the Discord UI show the game as running.
            // Heartbeats do the real work, so a missing store is not fatal here.
            const games = store("RunningGameStore");
            if (games) {
              apiGet(`/applications/public?application_ids=${applicationId}`).then((res) => {
                if (settled || !res?.body?.[0]) return;
                const appData = res.body[0];
                const exeName = appData.executables?.find((x) => x.os === "win32")?.name?.replace(">", "")
                  ?? String(appData.name || "game").replace(/[\/\\:*?"<>|]/g, "");
                const fakeGame = {
                  cmdLine: `C:\\Program Files\\${appData.name}\\${exeName}`, exeName,
                  exePath: `c:/program files/${String(appData.name).toLowerCase()}/${exeName}`,
                  hidden: false, isLauncher: false, id: applicationId, name: appData.name,
                  pid, pidPath: [pid], processName: appData.name, start: Date.now()
                };
                const realGames = games.getRunningGames();
                const undo = [
                  override(games, "getRunningGames", () => [fakeGame]),
                  override(games, "getGameForPID", (p) => (p === pid ? fakeGame : undefined))
                ];
                cleanups.push(() => {
                  for (const fn of undo) fn();
                  // Whatever is really running has to come back too, or Discord
                  // forgets the user's own game.
                  const now = games.getRunningGames();
                  FluxDispatcher.dispatch({ type: "RUNNING_GAMES_CHANGE", removed: [fakeGame], added: now, games: now });
                });
                FluxDispatcher.dispatch({ type: "RUNNING_GAMES_CHANGE", removed: realGames, added: [fakeGame], games: [fakeGame] });
              }).catch(() => {});
            }

            (async () => {
              while (!settled) {
                await sleep(20 * 1000);
                checkFlags();
                if (settled) return;
                let res;
                try {
                  res = await apiPost(`/quests/${quest.id}/heartbeat`, { application_id: applicationId, terminal: false });
                } catch (e) {
                  await backOff(e);
                  continue;
                }
                progress(res?.body?.progress?.[taskName]?.value);
                if (secondsDone >= secondsNeeded || confirmed(res)) {
                  // Waited for: the claim that follows must not overtake it.
                  try { await apiPost(`/quests/${quest.id}/heartbeat`, { application_id: applicationId, terminal: true }); } catch (_) {}
                  settle("done");
                  return;
                }
              }
            })().catch(crashed);

          // ----- stream -----
          } else if (taskName === "STREAM_ON_DESKTOP") {
            if (!isApp) { settle("no desktop client"); return; }
            const streams = store("ApplicationStreamingStore");
            if (!streams) { settle("module missing"); return; }

            const listener = (data) => {
              try {
                // Discord reports every quest here, not only this one.
                if (data?.questId != null && data.questId !== quest.id) return;
                const value = quest.config.configVersion === 1
                  ? data?.userStatus?.streamProgressSeconds
                  : Math.floor(data?.userStatus?.progress?.STREAM_ON_DESKTOP?.value ?? 0);
                progress(value);
                if (secondsDone >= secondsNeeded || data?.userStatus?.completedAt != null) settle("done");
              } catch (_) {}
            };
            cleanups.push(override(streams, "getStreamerActiveStreamMetadata", () => ({ id: applicationId, pid, sourceName: null })));
            cleanups.push(() => FluxDispatcher.unsubscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", listener));
            FluxDispatcher.subscribe("QUESTS_SEND_HEARTBEAT_SUCCESS", listener);

          // ----- activity -----
          } else if (taskName === "PLAY_ACTIVITY") {
            let channelId = null;
            try {
              channelId = store("ChannelStore")?.getSortedPrivateChannels?.()?.[0]?.id ??
                Object.values(store("GuildChannelStore")?.getAllGuilds?.() ?? {}).find((x) => x?.VOCAL?.length > 0)?.VOCAL?.[0]?.channel?.id;
            } catch (_) {}
            if (!channelId && !applicationId) { settle("no voice channel"); return; }
            // Discord's own client names the activity by application_id now;
            // stream_key is what it used to send. No channel is needed for the
            // first one, so its absence no longer rules the quest out.
            const who = { application_id: applicationId };
            if (channelId) who.stream_key = `call:${channelId}:1`;

            (async () => {
              while (!settled) {
                checkFlags();
                if (settled) return;
                let res;
                try {
                  res = await apiPost(`/quests/${quest.id}/heartbeat`, { ...who, terminal: false });
                } catch (e) {
                  await backOff(e);
                  continue;
                }
                // This was res.body.progress.PLAY_ACTIVITY.value with no guards:
                // one odd response wedged the watcher for good.
                progress(res?.body?.progress?.PLAY_ACTIVITY?.value);
                if (secondsDone >= secondsNeeded || confirmed(res)) {
                  try { await apiPost(`/quests/${quest.id}/heartbeat`, { ...who, terminal: true }); } catch (_) {}
                  settle("done");
                  return;
                }
                await sleep(20 * 1000);
              }
            })().catch(crashed);

          } else {
            settle("unsupported");
          }
        } catch (e) {
          // A store that throws must not take the watcher with it.
          crashed(e);
        }
      });
    }

    // ---------- watcher loop ----------
    const processed = new Set();    // quests we will not work again
    const retryAt = new Map();      // quest id -> when it may be tried again
    const questTries = new Map();   // quest id -> how often we have tried
    const notifiedUnsupported = new Set();
    let workedThisSession = false;
    let announcedIdle = false;
    let announcedDone = false;

    // Counts describe the account, never our own bookkeeping. "left" used to
    // subtract everything we had filed away, so a quest we abandoned vanished
    // from the count and the app announced that everything was finished.
    function tally() {
      const all = currentQuests();
      const doable = all.filter((q) => taskOf(q));
      return {
        total: doable.length,
        done: doable.filter(isClaimed).length,
        left: doable.filter((q) => !isCompleted(q)).length,
        manual: doable.filter((q) => !isClaimed(q) && (manualClaim.has(q.id) || needsHand.has(q.id))).length,
        // rewards we still mean to collect; not part of the event
        claiming: all.filter((q) => isCompleted(q) && !isClaimed(q) && !manualClaim.has(q.id)).length
      };
    }
    let lastTally = "";
    function sendTally(always) {
      const c = tally();
      const line = [c.total, c.done, c.left, c.manual].join();
      if (always || line !== lastTally) emit({ ev: "tally", total: c.total, done: c.done, left: c.left, manual: c.manual });
      lastTally = line;
      return c;
    }

    async function claimFinished() {
      for (const q of currentQuests()) {
        if (ORB.stop) return;
        if (!isCompleted(q) || manualClaim.has(q.id) || claimedIds.has(q.id)) continue;
        if (isClaimed(q)) {
          // Went through after we had stopped waiting for the answer.
          if (claimTries.has(q.id)) noteClaimed(q);
          continue;
        }
        if (Date.now() < (claimAt.get(q.id) ?? 0)) continue;
        workedThisSession = true;
        announcedDone = false;
        await claimReward(q);
      }
    }

    // The next quest worth starting now. One that has failed before waits for
    // those that have not had their turn.
    function nextQuest() {
      const now = Date.now();
      let best = null;
      for (const q of currentQuests()) {
        if (processed.has(q.id) || isCompleted(q)) continue;
        if (!taskOf(q)) {
          if (!notifiedUnsupported.has(q.id)) {
            notifiedUnsupported.add(q.id);
            emit({ ev: "unsupported", quest: nameOf(q) });
          }
          continue;
        }
        if (now < (retryAt.get(q.id) ?? 0)) continue;
        if (!isEnrolled(q) && (needsHand.has(q.id) || now < (enrollAt.get(q.id) ?? 0))) continue;
        if (!best || (questTries.get(q.id) ?? 0) < (questTries.get(best.id) ?? 0)) best = q;
      }
      return best;
    }

    async function workQuest(q) {
      if (!isEnrolled(q) && !(await enroll(q))) return;
      if (ORB.stop) return;

      const quest = fresh(q);
      needsHand.delete(quest.id);
      workedThisSession = true;
      announcedDone = false;
      const outcome = await processQuest(quest);

      if (ORB.stop || outcome === "stop") return;

      if (outcome === "done" || outcome === "skip" || outcome === "unsupported") {
        // Finished, or the user asked us to move past it.
        processed.add(quest.id);
      } else {
        // Stalled, timed out or errored. The quest is not finished, so
        // filing it away would strand it for the rest of the session -
        // which is exactly how unfinished quests used to pile up while the
        // app sat there looking busy.
        const tries = (questTries.get(quest.id) ?? 0) + 1;
        questTries.set(quest.id, tries);
        if (tries >= MAX_QUEST_TRIES) {
          processed.add(quest.id);
          needsHand.add(quest.id);
          emit({ ev: "quest_gaveup", quest: nameOf(quest), why: outcome, tries });
        } else {
          retryAt.set(quest.id, Date.now() + QUEST_RETRY_MS);
          emit({ ev: "quest_later", quest: nameOf(quest), why: outcome, tries });
        }
      }
    }

    // A quest can take a quarter of an hour, so the list is read again before
    // each one instead of being walked from a copy made at the start.
    async function scanOnce() {
      while (!ORB.stop) {
        await claimFinished();
        if (ORB.stop) return;
        sendTally(false);
        const quest = nextQuest();
        if (!quest) return;
        questRunning = true;
        try { await workQuest(quest); }
        finally { ORB.skip = false; questRunning = false; }
      }
    }

    ORB.ready = true;
    emit({ ev: "started" });

    const listSince = Date.now();
    while (!ORB.stop && !listLoaded() && Date.now() - listSince < LIST_WAIT_MS) await sleep(1000);

    while (!ORB.stop) {
      try {
        await scanOnce();
        if (ORB.stop) break;
        const counts = sendTally(true);

        // "Everything is done" is a real event now, instead of a flag that only
        // ever meant "the engine crashed". The watcher keeps running: new
        // quests are still picked up, exactly as the README promises.
        if (counts.left > 0) {
          announcedIdle = false;
        } else if (workedThisSession) {
          // Not while a reward is still waiting for its next try.
          if (!announcedDone && counts.claiming === 0) {
            announcedDone = true;
            announcedIdle = false;
            emit({ ev: "all_done", done: counts.done, manual: counts.manual });
          }
        } else if (!announcedIdle) {
          announcedIdle = true;
          emit({ ev: "idle" });
        }
      } catch (e) {
        emit({ ev: "scan_error", why: describe(e) });
      }

      await sleep(SCAN_INTERVAL_MS);
    }

    die("stopped");
  } catch (e) {
    const why = (e && (e.stack || e.message)) ? String(e.stack || e.message).split("\n")[0] : String(e);
    die("crashed", { why });
  }
})();
